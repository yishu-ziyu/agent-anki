use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Utc;

use crate::agent::{critique_covered_sentence, CardCritique, curate_with_agent_loop, preview_material_map, run_tutor_with_agent};
use crate::anki_import::import_from_anki_collection;
use crate::db::{default_anki_path, DeletedCardSnapshot, StateDb};
use crate::kimi::{extract_text_from_pdf_bytes, test_kimi_connection};
use crate::markdown::{
    append_cards_to_deck, remove_card_block_from_deck, resolve_safe_deck_path,
    restore_card_block_to_deck, scan_decks_dir, sha256_text, split_card_in_deck,
    update_card_in_deck, write_file_atomic, NewCardInput, ParsedDeckFile,
};
use crate::media::{store_image_bytes, store_media_bytes, MediaKind};
use crate::models::{
    AnkiImportResult, AppSettingsInternal, CardKind, CardMeta, CardWithState, CoreError,
    CoreResult, CurateLoopResult, DeckCard, DeckSummary, DraftCard, FsrsOptimizationReport,
    ImageOcclusionMeta, KimiTestResult, MaterialMapResult, OcclusionMask, ParseWarning,
    PluginSummary, PublicSettings,
    RawDeckPayload, ReviewRating, SaveRawResult, SearchHit, SettingsPatch, SplitCardInput,
    SplitCardResult, StoredMediaRef, StudyStatsPayload, SyncReport, TutorMessage, TutorResponse,
    UndoResult, WorkspaceOverview,
};
use crate::optimizer::{load_anki_revlog_for_stats, optimize_fsrs7};
use crate::plugins::{
    ensure_example_plugin, resolve_profile, scan_plugins, to_plugin_summaries, ResolvedProfile,
};
use crate::scheduler::{
    create_initial_schedule, get_locked_prereqs, is_due_now, preview_intervals,
};
use crate::stats::compute_study_stats;
use crate::sync::run_bidirectional_sync;

#[derive(Debug, Clone)]
pub struct BatchCardInput {
    pub deck_id: String,
    pub deck_title: Option<String>,
    pub question: String,
    pub answer: String,
    pub hint: Option<String>,
    pub source: Option<String>,
}

/// Folders under the user's home that may hold the project, newest location first.
const DESKTOP_ROOT_CANDIDATES: [&[&str]; 2] = [
    &["Desktop", "AI-products", "agent-anki"],
    &["Desktop", "agent-anki"],
];

/// Finds the workspace that actually holds decks, so the app and the CLI open the same cards.
pub fn find_desktop_root(home: &Path) -> Option<PathBuf> {
    DESKTOP_ROOT_CANDIDATES
        .iter()
        .map(|parts| parts.iter().fold(home.to_path_buf(), |acc, p| acc.join(p)))
        .find(|root| root.join("decks").is_dir())
}

/// A trial build sits next to the installed app: it has its own cards, takes no global shortcut,
/// and only borrows the AI settings until it is given its own.
pub const IS_TRIAL: bool = option_env!("AGENT_ANKI_TRIAL").is_some();

/// Brackets and bars mark the covered part on disk, so the user's own ones become look-alikes.
fn covered_sentence_to_cloze(before: &str, target: &str, after: &str) -> CoreResult<String> {
    let clean = |s: &str| {
        s.replace('[', "〔")
            .replace(']', "〕")
            .replace('|', "｜")
            .replace(['\r', '\n'], " ")
    };
    if target.trim().is_empty() {
        return Err(CoreError::Validation("还没有遮住任何文字。".into()));
    }
    if before.trim().is_empty() && after.trim().is_empty() {
        return Err(CoreError::Validation("整句都遮住了，留几个字当线索。".into()));
    }
    Ok(format!("{}[{}]{}", clean(before), clean(target), clean(after)).trim().to_string())
}

pub struct Workspace {
    pub root_dir: PathBuf,
    pub decks_dir: PathBuf,
    pub data_dir: PathBuf,
    pub media_dir: PathBuf,
    pub plugins_dir: PathBuf,
    db: Mutex<StateDb>,
    pub(crate) write_lock: Mutex<()>,
    sync_lock: tokio::sync::Mutex<()>,
}

impl Workspace {
    pub fn open(root_dir: impl AsRef<Path>) -> CoreResult<Self> {
        Self::open_with_examples(root_dir, true)
    }

    pub fn open_with_examples(root_dir: impl AsRef<Path>, examples: bool) -> CoreResult<Self> {
        let root = root_dir.as_ref().to_path_buf();
        let decks_dir = root.join("decks");
        let data_dir = root.join("data");
        let media_dir = data_dir.join("media");
        let plugins_dir = root.join("plugins");
        fs::create_dir_all(&decks_dir)?;
        fs::create_dir_all(&media_dir)?;
        fs::create_dir_all(&plugins_dir)?;
        let _ = ensure_example_plugin(&plugins_dir);

        let db = StateDb::open(&data_dir.join("state.sqlite"))?;
        let ws = Self {
            root_dir: root,
            decks_dir,
            data_dir,
            media_dir,
            plugins_dir,
            db: Mutex::new(db),
            write_lock: Mutex::new(()),
            sync_lock: tokio::sync::Mutex::new(()),
        };
        if examples {
            ws.ensure_starter_deck()?;
        }
        // Stamp missing IDs once at startup and index FTS5
        ws.sync_and_index(true)?;
        Ok(ws)
    }

    fn ensure_starter_deck(&self) -> CoreResult<()> {
        let existing = scan_decks_dir(&self.decks_dir, false)?;
        if !existing.is_empty() {
            return Ok(());
        }
        let welcome = self.decks_dir.join("welcome.md");
        let content = "# 快速上手\n\n\
<!-- id: c_start001 -->\n\
Q: 为什么卡片正文存在本地 .md 文件里，而复习进度单存在 SQLite 中？\n\
A: 让人类和任意外部 Agent 都能直接像改笔记一样编辑卡片内容，同时不把排期时间戳弄脏文本文件。\n\
Hint: 内容归文本，时间归数据库\n\
Source: Agent Anki 设计说明\n\n\
<!-- id: c_start002 -->\n\
Q: 改写一张卡片的措辞或补充记忆口诀后，为什么不会重置它的 FSRS 复习进度？\n\
A: 因为每张卡顶部有固定的隐形编号（id 注释），排期绑定编号而不是绑定全文哈希。\n\
Hint: 固定编号让 Agent 可以放心替你打磨顽固错卡\n\
Depends: c_start001\n\n\
<!-- id: c_start003 -->\n\
C: 刷卡时建议采用 [主动回忆] 配合 [过 / 没过] 双键，只在卡壳时才呼出 Kimi 当场聊透。\n\
Source: Agent Anki 使用节奏\n";
        write_file_atomic(&welcome, content)?;
        Ok(())
    }

    pub fn sync_and_index(&self, stamp_ids: bool) -> CoreResult<()> {
        let decks = scan_decks_dir(&self.decks_dir, stamp_ids)?;
        let raw_cards: Vec<DeckCard> = decks.into_iter().flat_map(|d| d.cards).collect();
        let db = self.db.lock().unwrap();
        let existing = db.get_all_card_states()?;
        let now = Utc::now();
        let mut to_init = Vec::new();
        for c in &raw_cards {
            if !existing.contains_key(&c.id) {
                let mut init = create_initial_schedule(&c.id, now);
                init.anki_cid = c.anki_cid;
                to_init.push(init);
            }
        }
        if !to_init.is_empty() {
            db.upsert_card_states_batch(&to_init)?;
        }
        db.rebuild_fts(&raw_cards)?;
        Ok(())
    }

    fn load_synced(
        &self,
        stamp_ids: bool,
    ) -> CoreResult<(Vec<ParsedDeckFile>, Vec<CardWithState>, Vec<ParseWarning>)> {
        let decks = scan_decks_dir(&self.decks_dir, stamp_ids)?;
        let mut warnings = Vec::new();
        let mut raw_cards = Vec::new();
        for d in &decks {
            warnings.extend(d.warnings.clone());
            raw_cards.extend(d.cards.clone());
        }

        let db = self.db.lock().unwrap();
        let settings = db.get_settings()?;
        let mut state_map = db.get_all_card_states()?;
        let mistakes_map = db.get_mistake_notes_map()?;
        let now = Utc::now();

        let mut to_init = Vec::new();
        for c in &raw_cards {
            if !state_map.contains_key(&c.id) {
                let mut init = create_initial_schedule(&c.id, now);
                init.anki_cid = c.anki_cid;
                state_map.insert(c.id.clone(), init.clone());
                to_init.push(init);
            }
        }
        if !to_init.is_empty() {
            db.upsert_card_states_batch(&to_init)?;
        }

        let fsrs_cfg = settings.fsrs_config();
        let cards: Vec<CardWithState> = raw_cards
            .into_iter()
            .filter(|c| !c.is_retired())
            .map(|c| {
                let fsrs = state_map.get(&c.id).cloned().unwrap_or_else(|| create_initial_schedule(&c.id, now));
                let locked_by = get_locked_prereqs(&c, &state_map);
                let is_due = locked_by.is_empty() && is_due_now(&fsrs, now);
                let is_leech = fsrs.lapses >= settings.leech_threshold;
                let interval_preview = preview_intervals(&fsrs, now, &fsrs_cfg);
                let mistake_notes = mistakes_map.get(&c.id).cloned().unwrap_or_default();
                CardWithState {
                    card: c,
                    fsrs,
                    is_due,
                    is_leech,
                    locked_by,
                    mistake_notes,
                    interval_preview,
                }
            })
            .collect();

        Ok((decks, cards, warnings))
    }

    pub fn get_overview(&self) -> CoreResult<WorkspaceOverview> {
        let (decks, cards, warnings) = self.load_synced(false)?;
        let mut by_deck: HashMap<String, Vec<&CardWithState>> = HashMap::new();
        for c in &cards {
            by_deck.entry(c.card.deck_id.clone()).or_default().push(c);
        }

        let summaries: Vec<DeckSummary> = decks
            .iter()
            .map(|d| {
                let list = by_deck.get(&d.deck_id).map(|v| v.as_slice()).unwrap_or(&[]);
                DeckSummary {
                    deck_id: d.deck_id.clone(),
                    deck_name: d.deck_name.clone(),
                    file_path: d.file_path.to_string_lossy().to_string(),
                    total: list.len(),
                    due: list.iter().filter(|c| c.is_due).count(),
                    new_count: list.iter().filter(|c| c.fsrs.state == 0).count(),
                    leech_count: list.iter().filter(|c| c.is_leech).count(),
                    locked_count: list.iter().filter(|c| !c.locked_by.is_empty()).count(),
                }
            })
            .collect();

        let db = self.db.lock().unwrap();
        let (reviewed_today, retention_rate, pending_sync_events) = db.get_today_stats()?;
        let settings = db.get_settings()?;
        let pending_drafts = db.list_pending_drafts()?.len();

        let anki_candidate = if settings.anki_collection_path.trim().is_empty() {
            default_anki_path()
        } else {
            settings.anki_collection_path.clone()
        };
        let detected_anki_path = if Path::new(&anki_candidate).exists() {
            Some(anki_candidate)
        } else {
            None
        };

        Ok(WorkspaceOverview {
            decks: summaries,
            total_cards: cards.len(),
            total_due: cards.iter().filter(|c| c.is_due).count(),
            total_leeches: cards.iter().filter(|c| c.is_leech).count(),
            pending_drafts,
            reviewed_today,
            retention_rate,
            warnings,
            decks_dir: self.decks_dir.to_string_lossy().to_string(),
            has_kimi_key: !settings.kimi_api_key.trim().is_empty(),
            detected_anki_path,
            pending_sync_events,
        })
    }

    pub fn get_cards(
        &self,
        deck_id: Option<&str>,
        mode: &str,
    ) -> CoreResult<Vec<CardWithState>> {
        let (_, mut cards, _) = self.load_synced(false)?;
        if let Some(d) = deck_id {
            if !d.trim().is_empty() {
                cards.retain(|c| c.card.deck_id == d);
            }
        }
        match mode {
            "due" => cards.retain(|c| c.is_due),
            "leeches" => cards.retain(|c| c.is_leech),
            _ => {}
        }
        cards.sort_by(|a, b| {
            let a_new = if a.fsrs.state == 0 { 1 } else { 0 };
            let b_new = if b.fsrs.state == 0 { 1 } else { 0 };
            a_new.cmp(&b_new).then_with(|| a.fsrs.due.cmp(&b.fsrs.due))
        });
        Ok(cards)
    }

    pub fn get_card_by_id(&self, card_id: &str) -> CoreResult<Option<CardWithState>> {
        let (_, cards, _) = self.load_synced(false)?;
        Ok(cards.into_iter().find(|c| c.card.id == card_id))
    }

    pub fn search_cards(&self, query: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let db = self.db.lock().unwrap();
        db.search_cards(query, limit)
    }

    pub fn review_card(
        &self,
        card_id: &str,
        rating: ReviewRating,
        duration_ms: i64,
    ) -> CoreResult<CardWithState> {
        // Verify card exists in decks, then commit atomically with a single clock inside BEGIN IMMEDIATE
        let _ = self
            .get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound(format!("找不到卡片：{}", card_id)))?;
        {
            let db = self.db.lock().unwrap();
            db.review_card_atomic(card_id, rating, duration_ms)?;
        }
        self.get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound("复习后未能读取卡片".into()))
    }

    pub fn undo_last_review(&self) -> CoreResult<Option<UndoResult>> {
        let undone = {
            let db = self.db.lock().unwrap();
            db.undo_last_review()?
        };
        let Some((card_id, _)) = undone else {
            return Ok(None);
        };
        let card = self.get_card_by_id(&card_id)?;
        Ok(Some(UndoResult { card_id, card }))
    }

    pub fn create_deck(&self, deck_id: &str, title: &str) -> CoreResult<(String, String)> {
        let _write_guard = self.write_lock.lock().unwrap();
        let (safe_id, path) = resolve_safe_deck_path(&self.decks_dir, deck_id)?;
        if !path.exists() {
            let heading = if title.trim().is_empty() {
                &safe_id
            } else {
                title.trim()
            };
            write_file_atomic(&path, &format!("# {}\n\n", heading))?;
        }
        Ok((safe_id, path.to_string_lossy().to_string()))
    }

    pub fn add_card(
        &self,
        deck_id: &str,
        deck_title: Option<&str>,
        question: &str,
        answer: &str,
        hint: Option<&str>,
        source: Option<&str>,
        depends: Vec<String>,
    ) -> CoreResult<CardWithState> {
        let _write_guard = self.write_lock.lock().unwrap();
        if question.trim().is_empty() || answer.trim().is_empty() {
            return Err(CoreError::Validation("问题和答案都不能为空。".into()));
        }
        let target_deck = if deck_id.trim().is_empty() {
            "inbox"
        } else {
            deck_id.trim()
        };
        let title = deck_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(target_deck);
        let ids = append_cards_to_deck(
            &self.decks_dir,
            target_deck,
            title,
            &[NewCardInput {
                id: None,
                kind: CardKind::Qa,
                question: question.trim().to_string(),
                answer: answer.trim().to_string(),
                raw_cloze: None,
                hint: hint.map(str::trim).filter(|s| !s.is_empty()).map(String::from),
                source: source.map(str::trim).filter(|s| !s.is_empty()).map(String::from),
                depends,
                anki_cid: None,
                meta: None,
            }],
        )?;
        self.sync_and_index(false)?;
        self.get_card_by_id(&ids[0])?
            .ok_or_else(|| CoreError::NotFound("写入卡片后未能读取".into()))
    }

    /// Saves a sentence with one covered part as a cloze card.
    pub fn add_covered_sentence(
        &self,
        deck_id: &str,
        before: &str,
        target: &str,
        after: &str,
    ) -> CoreResult<CardWithState> {
        let _write_guard = self.write_lock.lock().unwrap();
        let raw = covered_sentence_to_cloze(before, target, after)?;
        let deck = if deck_id.trim().is_empty() { "inbox" } else { deck_id.trim() };
        let ids = append_cards_to_deck(
            &self.decks_dir,
            deck,
            deck,
            &[NewCardInput {
                id: None,
                kind: CardKind::Cloze,
                question: String::new(),
                answer: String::new(),
                raw_cloze: Some(raw),
                hint: None,
                source: None,
                depends: Vec::new(),
                anki_cid: None,
                meta: None,
            }],
        )?;
        self.sync_and_index(false)?;
        self.get_card_by_id(&ids[0])?
            .ok_or_else(|| CoreError::NotFound("写入卡片后未能读取".into()))
    }

    pub async fn critique_covered_sentence(
        &self,
        before: &str,
        target: &str,
        after: &str,
    ) -> CoreResult<CardCritique> {
        let (_, all_cards, _) = self.load_synced(false)?;
        let existing: Vec<DeckCard> = all_cards.into_iter().map(|c| c.card).collect();
        let settings = self.db.lock().unwrap().get_settings()?;
        critique_covered_sentence(before, target, after, &existing, &settings).await
    }

    /// Validate all cards upfront before writing any `.md` deck (used by AnkiConnect `addNotes`).
    pub fn add_cards_batch(&self, items: &[BatchCardInput]) -> CoreResult<Vec<CardWithState>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let _write_guard = self.write_lock.lock().unwrap();
        // Phase 1: validate every note and deck path before touching disk
        let mut normalized: Vec<(String, String, NewCardInput)> = Vec::with_capacity(items.len());
        for (idx, item) in items.iter().enumerate() {
            if item.question.trim().is_empty() || item.answer.trim().is_empty() {
                return Err(CoreError::Validation(format!(
                    "第 {} 条卡片的问题或答案为空，整批已取消。",
                    idx + 1
                )));
            }
            let raw_deck = if item.deck_id.trim().is_empty() {
                "inbox"
            } else {
                item.deck_id.trim()
            };
            let (safe_deck, _) = resolve_safe_deck_path(&self.decks_dir, raw_deck)?;
            let title = item
                .deck_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&safe_deck)
                .to_string();
            normalized.push((
                safe_deck,
                title,
                NewCardInput {
                    id: None,
                    kind: CardKind::Qa,
                    question: item.question.trim().to_string(),
                    answer: item.answer.trim().to_string(),
                    raw_cloze: None,
                    hint: item
                        .hint
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                    source: item
                        .source
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                    depends: Vec::new(),
                    anki_cid: None,
                    meta: None,
                },
            ));
        }

        // Phase 2: snapshot touched deck files so we can roll back if a later deck write fails
        let mut deck_order: Vec<String> = Vec::new();
        let mut grouped: HashMap<String, (String, Vec<(usize, NewCardInput)>)> = HashMap::new();
        for (idx, (deck_id, title, card)) in normalized.into_iter().enumerate() {
            if !grouped.contains_key(&deck_id) {
                deck_order.push(deck_id.clone());
            }
            grouped
                .entry(deck_id)
                .or_insert_with(|| (title, Vec::new()))
                .1
                .push((idx, card));
        }

        let mut backups: Vec<(PathBuf, Option<String>)> = Vec::new();
        for deck_id in &deck_order {
            let (_, path) = resolve_safe_deck_path(&self.decks_dir, deck_id)?;
            let prev = if path.exists() {
                Some(fs::read_to_string(&path)?)
            } else {
                None
            };
            backups.push((path, prev));
        }

        let mut assigned_ids: Vec<String> = vec![String::new(); items.len()];
        let write_res: CoreResult<()> = (|| {
            for deck_id in &deck_order {
                let (title, entries) = grouped.remove(deck_id).unwrap();
                let indices: Vec<usize> = entries.iter().map(|(i, _)| *i).collect();
                let cards: Vec<NewCardInput> = entries.into_iter().map(|(_, c)| c).collect();
                let ids = append_cards_to_deck(&self.decks_dir, deck_id, &title, &cards)?;
                for (orig_idx, cid) in indices.into_iter().zip(ids.into_iter()) {
                    assigned_ids[orig_idx] = cid;
                }
            }
            Ok(())
        })();

        if let Err(e) = write_res {
            for (path, prev) in backups {
                match prev {
                    Some(raw) => {
                        let _ = write_file_atomic(&path, &raw);
                    }
                    None => {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
            return Err(e);
        }

        self.sync_and_index(false)?;
        let mut out = Vec::with_capacity(assigned_ids.len());
        for cid in assigned_ids {
            if let Some(card) = self.get_card_by_id(&cid)? {
                out.push(card);
            }
        }
        Ok(out)
    }

    pub fn store_image(&self, bytes: &[u8]) -> CoreResult<StoredMediaRef> {
        store_image_bytes(&self.media_dir, bytes)
    }

    pub fn store_media(&self, bytes: &[u8]) -> CoreResult<(MediaKind, StoredMediaRef)> {
        store_media_bytes(&self.media_dir, bytes)
    }

    pub fn get_or_create_bridge_note_id(&self, card_id: &str) -> CoreResult<i64> {
        let db = self.db.lock().unwrap();
        db.get_or_create_bridge_note_id(card_id)
    }

    /// Create 1 atomic Image Occlusion card per mask rectangle in ONE atomic `.md` write.
    pub fn add_occlusion_cards(
        &self,
        deck_id: &str,
        deck_title: Option<&str>,
        image_file: &str,
        image_size: [u32; 2],
        prompt_prefix: &str,
        source: Option<&str>,
        masks: Vec<OcclusionMask>,
        extra: serde_json::Map<String, serde_json::Value>,
    ) -> CoreResult<Vec<CardWithState>> {
        let _write_guard = self.write_lock.lock().unwrap();
        if masks.is_empty() {
            return Err(CoreError::Validation("请至少框选 1 个遮挡区域。".into()));
        }
        let target_deck = if deck_id.trim().is_empty() {
            "inbox"
        } else {
            deck_id.trim()
        };
        let title = deck_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(target_deck);
        let base_prompt = if prompt_prefix.trim().is_empty() {
            "请回忆图中高亮遮挡区域对应的名称或机制："
        } else {
            prompt_prefix.trim()
        };

        let mut inputs = Vec::with_capacity(masks.len());
        for (idx, m) in masks.iter().enumerate() {
            let label = m
                .label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("遮挡区域 #{}", idx + 1));
            let io_meta = ImageOcclusionMeta {
                image: image_file.to_string(),
                size: image_size,
                target: m.id.clone(),
                mode: "hide-one".into(),
                masks: masks.clone(),
            };
            let meta = CardMeta {
                v: 1,
                profile: Some("concept".into()),
                io: Some(io_meta),
                extra: extra.clone(),
                ..Default::default()
            };
            inputs.push(NewCardInput {
                id: None,
                kind: CardKind::Qa,
                question: format!("{}\n![图像遮挡卡](anki-media://localhost/{})", base_prompt, image_file),
                answer: label,
                raw_cloze: None,
                hint: None,
                source: source.map(str::trim).filter(|s| !s.is_empty()).map(String::from),
                depends: Vec::new(),
                anki_cid: None,
                meta: Some(meta),
            });
        }

        let ids = append_cards_to_deck(&self.decks_dir, target_deck, title, &inputs)?;
        self.sync_and_index(false)?;
        let mut out = Vec::new();
        for id in ids {
            if let Some(c) = self.get_card_by_id(&id)? {
                out.push(c);
            }
        }
        Ok(out)
    }

    pub fn split_card(
        &self,
        card_id: &str,
        children: &[SplitCardInput],
    ) -> CoreResult<SplitCardResult> {
        let _write_guard = self.write_lock.lock().unwrap();
        self.sync_and_index(true)?;
        let existing = self
            .get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound(format!("找不到要拆分的卡片：{}", card_id)))?;
        let child_ids = split_card_in_deck(
            &self.decks_dir,
            Path::new(&existing.card.file_path),
            card_id,
            children,
        )?;
        self.sync_and_index(false)?;
        let mut created_cards = Vec::with_capacity(child_ids.len());
        for cid in &child_ids {
            if let Some(c) = self.get_card_by_id(cid)? {
                created_cards.push(c);
            }
        }
        Ok(SplitCardResult {
            retired_card_id: card_id.to_string(),
            created_cards,
        })
    }

    pub fn update_card(
        &self,
        card_id: &str,
        question: Option<String>,
        answer: Option<String>,
        hint: Option<String>,
        source: Option<String>,
        depends: Option<Vec<String>>,
    ) -> CoreResult<CardWithState> {
        let _write_guard = self.write_lock.lock().unwrap();
        // Stamp any newly added external cards before surgical update
        self.sync_and_index(true)?;
        let existing = self
            .get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound(format!("找不到卡片：{}", card_id)))?;
        let updated = update_card_in_deck(
            &self.decks_dir,
            Path::new(&existing.card.file_path),
            card_id,
            question,
            answer,
            hint,
            source,
            depends,
        )?;
        if updated.is_none() {
            return Err(CoreError::NotFound(
                "写回 Markdown 卡片失败，未找到对应编号注释。".into(),
            ));
        }
        self.sync_and_index(false)?;
        self.get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound("更新后未能读取卡片".into()))
    }

    pub fn delete_card(&self, card_id: &str) -> CoreResult<bool> {
        let _write_guard = self.write_lock.lock().unwrap();
        let Some(existing) = self.get_card_by_id(card_id)? else {
            return Ok(false);
        };
        let Some(removed) =
            remove_card_block_from_deck(Path::new(&existing.card.file_path), card_id)?
        else {
            return Ok(false);
        };
        let snap = DeletedCardSnapshot {
            card_id: existing.card.id.clone(),
            deck_id: existing.card.deck_id.clone(),
            deck_name: existing.card.deck_name.clone(),
            file_path: existing.card.file_path.clone(),
            raw_block: removed.raw_block,
            line_start: removed.start_line,
            fsrs_json: serde_json::to_string(&existing.fsrs)?,
            deleted_at: Utc::now().to_rfc3339(),
        };
        {
            let db = self.db.lock().unwrap();
            db.save_deleted_card_snapshot(&snap)?;
        }
        self.sync_and_index(false)?;
        Ok(true)
    }

    pub fn restore_card(&self, card_id: &str) -> CoreResult<CardWithState> {
        let _write_guard = self.write_lock.lock().unwrap();
        let snap = {
            let db = self.db.lock().unwrap();
            db.take_deleted_card_snapshot(card_id)?
        }
        .ok_or_else(|| CoreError::NotFound("找不到可撤销的卡片记录。".into()))?;

        let fsrs: crate::models::CardScheduleState = serde_json::from_str(&snap.fsrs_json)?;
        restore_card_block_to_deck(
            Path::new(&snap.file_path),
            &snap.deck_name,
            &snap.card_id,
            &snap.raw_block,
            snap.line_start,
        )?;
        {
            let db = self.db.lock().unwrap();
            db.upsert_card_state(&fsrs)?;
        }
        self.sync_and_index(false)?;
        self.get_card_by_id(card_id)?
            .ok_or_else(|| CoreError::NotFound("恢复卡片后未能读取。".into()))
    }

    pub fn get_deck_raw_markdown(&self, deck_id: &str) -> CoreResult<RawDeckPayload> {
        let (_, path) = resolve_safe_deck_path(&self.decks_dir, deck_id)?;
        if !path.exists() {
            return Err(CoreError::NotFound(format!("找不到卡组文件：{}.md", deck_id)));
        }
        let content = fs::read_to_string(&path)?;
        let content_hash = sha256_text(&content);
        Ok(RawDeckPayload {
            file_path: path.to_string_lossy().to_string(),
            content,
            content_hash,
        })
    }

    pub fn save_deck_raw_markdown(
        &self,
        deck_id: &str,
        content: &str,
        expected_hash: Option<&str>,
    ) -> CoreResult<SaveRawResult> {
        let _write_guard = self.write_lock.lock().unwrap();
        let (safe_id, path) = resolve_safe_deck_path(&self.decks_dir, deck_id)?;
        if !path.exists() {
            return Err(CoreError::NotFound(format!("找不到卡组文件：{}.md", deck_id)));
        }
        if let Some(exp) = expected_hash {
            if !exp.is_empty() {
                let current_raw = fs::read_to_string(&path)?;
                if sha256_text(&current_raw) != exp {
                    return Err(CoreError::Conflict(
                        "该文件已被外部编辑器或 Agent 修改，请先刷新原文再保存，避免覆盖他人改动。".into(),
                    ));
                }
            }
        }
        write_file_atomic(&path, content)?;
        let (decks, _, _) = self.load_synced(true)?;
        self.sync_and_index(false)?;
        let deck = decks.into_iter().find(|d| d.deck_id == safe_id);
        Ok(SaveRawResult {
            cards_count: deck.as_ref().map(|d| d.cards.len()).unwrap_or(0),
            content_hash: deck
                .as_ref()
                .map(|d| d.content_hash.clone())
                .unwrap_or_else(|| sha256_text(content)),
            warnings: deck.map(|d| d.warnings).unwrap_or_default(),
        })
    }

    pub fn import_anki(&self, custom_path: Option<&str>) -> CoreResult<AnkiImportResult> {
        let _write_guard = self.write_lock.lock().unwrap();
        let (_, cards, _) = self.load_synced(false)?;
        let mut existing_cids = HashSet::new();
        for c in &cards {
            if let Some(cid) = c.card.anki_cid {
                existing_cids.insert(cid);
            }
            if let Some(cid) = c.fsrs.anki_cid {
                existing_cids.insert(cid);
            }
        }
        let target_path = {
            let db = self.db.lock().unwrap();
            let s = db.get_settings()?;
            custom_path
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(String::from)
                .or_else(|| {
                    if !s.anki_collection_path.trim().is_empty() {
                        Some(s.anki_collection_path)
                    } else {
                        None
                    }
                })
                .unwrap_or_else(default_anki_path)
        };

        let result = {
            let db = self.db.lock().unwrap();
            import_from_anki_collection(
                Path::new(&target_path),
                &self.decks_dir,
                &self.media_dir,
                &db,
                &existing_cids,
            )?
        };
        if let Ok((_, rollover, rows)) = load_anki_revlog_for_stats(Path::new(&target_path)) {
            if !rows.is_empty() {
                let db = self.db.lock().unwrap();
                let _ = db.import_anki_revlog_history(&rows);
                let _ = db.set_setting_kv("ankiRolloverHour", &rollover.to_string());
            }
        }
        self.sync_and_index(false)?;
        Ok(result)
    }

    pub fn list_drafts(&self) -> CoreResult<Vec<DraftCard>> {
        let db = self.db.lock().unwrap();
        db.list_pending_drafts()
    }

    pub async fn preview_material_map(
        &self,
        text: &str,
        source: &str,
    ) -> CoreResult<MaterialMapResult> {
        let settings = {
            let db = self.db.lock().unwrap();
            db.get_settings()?
        };
        preview_material_map(text, source, &settings).await
    }

    pub async fn ingest_text(
        &self,
        text: &str,
        source: &str,
        target_deck_id: &str,
        explicit_profile: Option<&str>,
        max_cards: usize,
        focus_nodes: Option<&[String]>,
        unfamiliar_basics: Option<&[String]>,
    ) -> CoreResult<CurateLoopResult> {
        let (_, existing_with_state, _) = self.load_synced(false)?;
        let existing: Vec<DeckCard> = existing_with_state.into_iter().map(|c| c.card).collect();
        let (settings, neighbors) = {
            let db = self.db.lock().unwrap();
            let s = db.get_settings()?;
            let n = db.retrieve_neighbors(text, None, 8).unwrap_or_default();
            (s, n)
        };
        let profile = self.resolve_active_profile(target_deck_id, explicit_profile);
        let result = curate_with_agent_loop(
            text,
            source,
            target_deck_id,
            &profile,
            max_cards,
            &neighbors,
            &existing,
            &settings,
            focus_nodes,
            unfamiliar_basics,
        )
        .await?;
        {
            let db = self.db.lock().unwrap();
            db.insert_drafts(&result.drafts)?;
        }
        Ok(result)
    }

    pub async fn ingest_pdf_file(
        &self,
        pdf_path: &Path,
        target_deck_id: &str,
        explicit_profile: Option<&str>,
        max_cards: usize,
    ) -> CoreResult<(usize, CurateLoopResult)> {
        let bytes = fs::read(pdf_path)?;
        let filename = pdf_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("document.pdf")
            .to_string();
        let text = extract_text_from_pdf_bytes(&bytes)?;
        let chars = text.chars().count();
        let result = self
            .ingest_text(
                &text,
                &filename,
                target_deck_id,
                explicit_profile,
                max_cards,
                None,
                None,
            )
            .await?;
        Ok((chars, result))
    }

    pub fn accept_draft(
        &self,
        draft_id: &str,
        deck_id: Option<&str>,
        question: Option<&str>,
        answer: Option<&str>,
        hint: Option<&str>,
        raw_cloze: Option<&str>,
    ) -> CoreResult<CardWithState> {
        // Atomic idempotency guard: claim `pending -> accepting` before touching .md
        let draft = {
            let db = self.db.lock().unwrap();
            db.claim_pending_draft(draft_id)?
        }
        .ok_or_else(|| CoreError::Conflict("该草稿已处理或正在入库，已避免重复写入。".into()))?;

        let target_deck = deck_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&draft.deck_id);
        let q = question
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&draft.question);
        let a = answer
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&draft.answer);
        let h = hint.unwrap_or(&draft.hint);
        let resolved_cloze = raw_cloze
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| draft.raw_cloze.clone());
        let kind = if draft.kind == CardKind::Cloze && resolved_cloze.is_some() {
            CardKind::Cloze
        } else {
            CardKind::Qa
        };
        let depends = {
            let db = self.db.lock().unwrap();
            db.resolve_draft_depends(&draft.depends_on_drafts)
                .unwrap_or_default()
        };
        let meta = {
            let m = CardMeta {
                v: 1,
                profile: if draft.profile.trim().is_empty() || draft.profile == "concept" {
                    None
                } else {
                    Some(draft.profile.clone())
                },
                superseded_by: Vec::new(),
                derived_from: None,
                io: None,
                stamped_at: draft.stamped_at.clone(),
                volatile: draft.volatile,
                extra: serde_json::Map::new(),
            };
            if m.is_empty_meta() { None } else { Some(m) }
        };

        let write_res = (|| -> CoreResult<CardWithState> {
            let _write_guard = self.write_lock.lock().unwrap();
            if kind == CardKind::Qa && (q.trim().is_empty() || a.trim().is_empty()) {
                return Err(CoreError::Validation("问题和答案都不能为空。".into()));
            }
            let clean_deck = if target_deck.trim().is_empty() {
                "inbox"
            } else {
                target_deck.trim()
            };
            let ids = append_cards_to_deck(
                &self.decks_dir,
                clean_deck,
                clean_deck,
                &[NewCardInput {
                    id: None,
                    kind,
                    question: q.trim().to_string(),
                    answer: a.trim().to_string(),
                    raw_cloze: resolved_cloze,
                    hint: Some(h.trim().to_string()).filter(|s| !s.is_empty()),
                    source: Some(draft.source.trim().to_string()).filter(|s| !s.is_empty()),
                    depends,
                    anki_cid: None,
                    meta,
                }],
            )?;
            self.sync_and_index(false)?;
            self.get_card_by_id(&ids[0])?
                .ok_or_else(|| CoreError::NotFound("写入卡片后未能读取".into()))
        })();

        match write_res {
            Ok(card) => {
                let db = self.db.lock().unwrap();
                db.mark_draft_accepted(draft_id, &card.card.id)?;
                Ok(card)
            }
            Err(e) => {
                // Roll back claim so user can retry cleanly
                let db = self.db.lock().unwrap();
                let _ = db.update_draft_status(draft_id, "pending");
                Err(e)
            }
        }
    }

    pub fn discard_draft(&self, draft_id: &str) -> CoreResult<()> {
        let db = self.db.lock().unwrap();
        db.update_draft_status(draft_id, "discarded")
    }

    pub async fn tutor_card(
        &self,
        card_id: &str,
        messages: &[TutorMessage],
        mode: &str,
        personal_anchor: Option<&str>,
    ) -> CoreResult<TutorResponse> {
        let (_, all_cards, _) = self.load_synced(false)?;
        let card = all_cards
            .iter()
            .find(|c| c.card.id == card_id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("找不到卡片：{}", card_id)))?;
        let existing: Vec<DeckCard> = all_cards.into_iter().map(|c| c.card).collect();
        let (settings, neighbors) = {
            let db = self.db.lock().unwrap();
            let s = db.get_settings()?;
            let q_ctx = format!("{} {}", card.card.question, card.card.answer);
            let n = db
                .retrieve_neighbors(&q_ctx, Some(card_id), 6)
                .unwrap_or_default();
            (s, n)
        };
        let profile = self.resolve_active_profile(
            &card.card.deck_id,
            card.card.meta.as_ref().and_then(|m| m.profile.as_deref()),
        );
        let res = run_tutor_with_agent(
            &card,
            messages,
            mode,
            &profile,
            &neighbors,
            &existing,
            &settings,
            personal_anchor,
        )
        .await?;
        if let Some(ref note) = res.mistake_logged {
            let db = self.db.lock().unwrap();
            let _ = db.add_mistake_note(card_id, note);
        }
        Ok(res)
    }

    pub fn list_plugins(&self) -> CoreResult<Vec<PluginSummary>> {
        let approvals = {
            let db = self.db.lock().unwrap();
            db.get_plugin_approvals()?
        };
        let loaded = scan_plugins(&self.plugins_dir, &approvals)?;
        Ok(to_plugin_summaries(&loaded))
    }

    pub fn set_plugin_enabled(&self, plugin_id: &str, enabled: bool) -> CoreResult<Vec<PluginSummary>> {
        let approvals = {
            let db = self.db.lock().unwrap();
            db.get_plugin_approvals()?
        };
        let loaded = scan_plugins(&self.plugins_dir, &approvals)?;
        let found = loaded
            .iter()
            .find(|p| p.manifest.id == plugin_id)
            .ok_or_else(|| CoreError::NotFound(format!("找不到插件：{}", plugin_id)))?;
        {
            let db = self.db.lock().unwrap();
            if enabled {
                db.set_plugin_approval(plugin_id, Some(&found.sha256))?;
            } else {
                db.set_plugin_approval(plugin_id, None)?;
            }
        }
        self.list_plugins()
    }

    pub fn resolve_active_profile(
        &self,
        deck_id: &str,
        explicit: Option<&str>,
    ) -> ResolvedProfile {
        let approvals = self
            .db
            .lock()
            .ok()
            .and_then(|db| db.get_plugin_approvals().ok())
            .unwrap_or_default();
        let loaded = scan_plugins(&self.plugins_dir, &approvals).unwrap_or_default();
        resolve_profile(deck_id, explicit, &loaded)
    }

    pub fn get_study_stats(&self, refresh_anki_history: bool) -> CoreResult<StudyStatsPayload> {
        let (anki_path, existing_hist_count) = {
            let db = self.db.lock().unwrap();
            let s = db.get_settings()?;
            let path = if !s.anki_collection_path.trim().is_empty() {
                s.anki_collection_path
            } else {
                default_anki_path()
            };
            let cnt = db.anki_revlog_history_count()?;
            (path, cnt)
        };

        if (refresh_anki_history || existing_hist_count == 0) && Path::new(&anki_path).exists() {
            match load_anki_revlog_for_stats(Path::new(&anki_path)) {
                Ok((_, rollover, rows)) => {
                    let db = self.db.lock().unwrap();
                    if !rows.is_empty() {
                        db.import_anki_revlog_history(&rows)?;
                    }
                    db.set_setting_kv("ankiRolloverHour", &rollover.to_string())?;
                }
                Err(e) => {
                    if refresh_anki_history {
                        return Err(e);
                    }
                }
            }
        }

        let (_, all_cards, _) = self.load_synced(false)?;
        let active_cards: Vec<CardWithState> = all_cards
            .into_iter()
            .filter(|c| !c.card.is_retired())
            .collect();

        let (anki_history, local_events, fsrs_cfg, rollover_hour) = {
            let db = self.db.lock().unwrap();
            let hist = db.list_anki_revlog_history()?;
            let evs = db.list_active_review_events()?;
            let cfg = db.get_settings()?.fsrs_config();
            let rollover = db
                .get_setting_kv("ankiRolloverHour")?
                .and_then(|v| v.parse::<u32>().ok())
                .filter(|&h| h < 24)
                .unwrap_or(4);
            (hist, evs, cfg, rollover)
        };

        Ok(compute_study_stats(
            &active_cards,
            &anki_history,
            &local_events,
            &fsrs_cfg,
            rollover_hour,
        ))
    }

    pub fn get_internal_settings(&self) -> CoreResult<AppSettingsInternal> {
        let db = self.db.lock().unwrap();
        db.get_settings()
    }

    pub fn get_public_settings(&self) -> CoreResult<PublicSettings> {
        let db = self.db.lock().unwrap();
        let s = db.get_settings()?;
        Ok(PublicSettings::from(&s))
    }

    pub fn save_settings(&self, patch: &SettingsPatch) -> CoreResult<PublicSettings> {
        let db = self.db.lock().unwrap();
        let s = db.save_settings(patch)?;
        Ok(PublicSettings::from(&s))
    }

    pub async fn test_kimi(&self, override_patch: Option<SettingsPatch>) -> CoreResult<KimiTestResult> {
        let mut s = {
            let db = self.db.lock().unwrap();
            db.get_settings()?
        };
        if let Some(p) = override_patch {
            if let Some(k) = p.kimi_api_key {
                if k.trim() != "__KEEP__" && !k.trim().is_empty() {
                    s.kimi_api_key = k.trim().to_string();
                }
            }
            if let Some(u) = p.kimi_base_url {
                if !u.trim().is_empty() {
                    s.kimi_base_url = u.trim().to_string();
                }
            }
            if let Some(m) = p.kimi_model {
                if !m.trim().is_empty() {
                    s.kimi_model = m.trim().to_string();
                }
            }
        }
        Ok(test_kimi_connection(&s).await)
    }

    pub fn optimize_fsrs(&self, custom_anki_path: Option<&str>) -> CoreResult<FsrsOptimizationReport> {
        let (target_anki, local_events, state_map) = {
            let db = self.db.lock().unwrap();
            let s = db.get_settings()?;
            let path = custom_anki_path
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(String::from)
                .or_else(|| {
                    if !s.anki_collection_path.trim().is_empty() {
                        Some(s.anki_collection_path)
                    } else {
                        None
                    }
                })
                .unwrap_or_else(default_anki_path);
            let events = db.list_active_review_events()?;
            let states = db.get_all_card_states()?;
            (path, events, states)
        };

        let report = optimize_fsrs7(Some(Path::new(&target_anki)), &local_events, &state_map)?;
        {
            let db = self.db.lock().unwrap();
            let _ = db.save_fsrs_report(&report)?;
        }
        Ok(report)
    }

    pub fn reset_fsrs_parameters(&self) -> CoreResult<PublicSettings> {
        let db = self.db.lock().unwrap();
        let _ = db.reset_fsrs_parameters()?;
        let s = db.get_settings()?;
        Ok(PublicSettings::from(&s))
    }

    pub async fn sync_now(&self) -> CoreResult<SyncReport> {
        let _sync_guard = self.sync_lock.lock().await;
        let report =
            run_bidirectional_sync(&self.decks_dir, &self.data_dir, &self.media_dir, &self.db)
                .await?;
        self.sync_and_index(false)?;
        Ok(report)
    }
}

#[cfg(test)]
mod root_tests {
    use super::{find_desktop_root, CardKind, Workspace};
    use std::fs;

    #[test]
    fn covered_sentence_survives_a_round_trip_through_the_deck_file() {
        let root = std::env::temp_dir().join(format!("agent-anki-cover-{}", uuid::Uuid::new_v4()));
        let ws = Workspace::open(&root).unwrap();
        let card = ws
            .add_covered_sentence("inbox", "利率[基准]上升时，债券价格会", "下跌", "。")
            .unwrap()
            .card;
        assert_eq!(card.kind, CardKind::Cloze);
        assert_eq!(card.question, "利率〔基准〕上升时，债券价格会[……]。");
        assert_eq!(card.answer, "利率〔基准〕上升时，债券价格会**下跌**。");
        assert!(ws.add_covered_sentence("inbox", "", "整句", "").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_decks_after_project_moved_into_ai_products() {
        let home = std::env::temp_dir().join(format!("agent-anki-root-{}", uuid::Uuid::new_v4()));
        let old = home.join("Desktop/agent-anki");
        let new = home.join("Desktop/AI-products/agent-anki");
        fs::create_dir_all(&home).unwrap();
        assert_eq!(find_desktop_root(&home), None);

        fs::create_dir_all(old.join("decks")).unwrap();
        assert_eq!(find_desktop_root(&home), Some(old.clone()));

        // An empty folder at the new location must not hide the real decks.
        fs::create_dir_all(&new).unwrap();
        assert_eq!(find_desktop_root(&home), Some(old));

        fs::create_dir_all(new.join("decks")).unwrap();
        assert_eq!(find_desktop_root(&home), Some(new));
        fs::remove_dir_all(&home).unwrap();
    }
}
