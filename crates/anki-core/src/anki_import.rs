use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use chrono::{DateTime, TimeZone, Utc};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use uuid::Uuid;

use crate::db::StateDb;
use crate::markdown::{append_cards_to_deck, generate_card_id, NewCardInput};
use crate::models::{AnkiImportResult, CardKind, CardScheduleState, CoreError, CoreResult};
use crate::scheduler::create_initial_schedule;

fn clean_anki_html(
    html: &str,
    source_media_dir: &Path,
    target_media_dir: &Path,
    media_copied: &mut usize,
) -> String {
    let img_re = Regex::new(r#"(?i)<img[^>]+src=["']([^"']+)["'][^>]*>"#).unwrap();
    let sound_re = Regex::new(r"(?i)\[sound:([^\]]+)\]").unwrap();
    let br_re = Regex::new(r"(?i)<br\s*/?>").unwrap();
    let block_close_re = Regex::new(r"(?i)</(div|p|li|tr|h[1-6])>").unwrap();
    let li_re = Regex::new(r"(?i)<li[^>]*>").unwrap();
    let tag_re = Regex::new(r"<[^>]+>").unwrap();
    let multi_nl_re = Regex::new(r"\n{3,}").unwrap();

    let mut text = img_re
        .replace_all(html, |caps: &regex::Captures| {
            let raw_src = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let fname = Path::new(raw_src)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(raw_src);
            let src_path = source_media_dir.join(fname);
            if src_path.exists() {
                let _ = fs::create_dir_all(target_media_dir);
                let dst_path = target_media_dir.join(fname);
                if !dst_path.exists() {
                    if fs::copy(&src_path, &dst_path).is_ok() {
                        *media_copied += 1;
                    }
                }
                format!("\n![{}](anki-media://{})\n", fname, fname)
            } else {
                format!("[图片: {}]", fname)
            }
        })
        .into_owned();

    text = sound_re
        .replace_all(&text, |caps: &regex::Captures| {
            let raw = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            let fname = Path::new(raw)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(raw);
            let src_path = source_media_dir.join(fname);
            if src_path.exists() {
                let _ = fs::create_dir_all(target_media_dir);
                let dst_path = target_media_dir.join(fname);
                if !dst_path.exists() {
                    if fs::copy(&src_path, &dst_path).is_ok() {
                        *media_copied += 1;
                    }
                }
                format!("[音频: {}]", fname)
            } else {
                String::new()
            }
        })
        .into_owned();

    text = br_re.replace_all(&text, "\n").into_owned();
    text = block_close_re.replace_all(&text, "\n").into_owned();
    text = li_re.replace_all(&text, "- ").into_owned();
    text = tag_re.replace_all(&text, "").into_owned();
    text = text
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace('\r', "");
    text = multi_nl_re.replace_all(&text, "\n\n").into_owned();
    text.trim().to_string()
}

fn convert_anki_cloze(raw: &str) -> (bool, String) {
    let re = Regex::new(r"\{\{c\d+::([^:}]+)(?:::([^}]+))?\}\}").unwrap();
    if !re.is_match(raw) {
        return (false, raw.to_string());
    }
    let converted = re
        .replace_all(raw, |caps: &regex::Captures| {
            let target = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if let Some(hint) = caps.get(2).map(|m| m.as_str()) {
                format!("[{}|{}]", target, hint)
            } else {
                format!("[{}]", target)
            }
        })
        .into_owned();
    (true, converted)
}

fn slugify_deck_name(raw_name: &str) -> String {
    let segs: Vec<String> = raw_name
        .replace('\x1f', "/")
        .replace("::", "/")
        .split('/')
        .map(|seg| {
            seg.trim()
                .chars()
                .map(|c| {
                    if c.is_alphanumeric() || c == '_' || c == '-' || ('\u{4e00}'..='\u{9fa5}').contains(&c) {
                        c
                    } else {
                        '-'
                    }
                })
                .collect::<String>()
                .trim_matches('-')
                .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect();

    if segs.is_empty() {
        "anki/default".to_string()
    } else {
        format!("anki/{}", segs.join("/"))
    }
}

struct PendingBatch {
    title: String,
    cards: Vec<NewCardInput>,
    schedules: Vec<CardScheduleState>,
}

pub fn import_from_anki_collection(
    collection_path: &Path,
    decks_dir: &Path,
    media_dir: &Path,
    db: &StateDb,
    existing_anki_cids: &HashSet<i64>,
) -> CoreResult<AnkiImportResult> {
    if !collection_path.exists() {
        return Err(CoreError::NotFound(format!(
            "找不到 Anki 数据库文件：{}",
            collection_path.display()
        )));
    }

    // Isolated temp snapshot including -wal and -shm sidecars so open Anki DB is safe and consistent
    let tmp_base = std::env::temp_dir().join(format!(
        "agent-anki-import-{}.db",
        &Uuid::new_v4().simple().to_string()[..8]
    ));
    fs::copy(collection_path, &tmp_base)?;
    for suffix in ["-wal", "-shm"] {
        let src_side = Path::new(&format!("{}{}", collection_path.display(), suffix)).to_path_buf();
        if src_side.exists() {
            let dst_side = Path::new(&format!("{}{}", tmp_base.display(), suffix)).to_path_buf();
            let _ = fs::copy(&src_side, &dst_side);
        }
    }

    let source_media_dir = collection_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("collection.media");

    let mut media_copied = 0usize;
    let mut imported = 0usize;
    let mut skipped_duplicates = 0usize;
    let mut fsrs_preserved = 0usize;
    let mut decks_created = Vec::new();

    let run = (|| -> CoreResult<()> {
        let anki_conn = Connection::open_with_flags(
            &tmp_base,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;

        let col_crt_sec: i64 = anki_conn
            .query_row("SELECT crt FROM col LIMIT 1", [], |r| r.get(0))
            .unwrap_or_else(|_| Utc::now().timestamp());

        // NOT INDEXED avoids Anki's custom SQLite `unicase` collation
        let mut deck_stmt = anki_conn.prepare("SELECT id, name FROM decks NOT INDEXED")?;
        let mut deck_map: HashMap<i64, String> = HashMap::new();
        let deck_rows = deck_stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in deck_rows {
            let (id, name) = row?;
            deck_map.insert(id, name.replace('\x1f', " / "));
        }

        let mut card_stmt = anki_conn.prepare(
            "SELECT c.id, c.did, c.type, c.due, c.ivl, c.reps, c.lapses, c.data, n.flds
             FROM cards c
             JOIN notes n ON n.id = c.nid
             ORDER BY c.did, c.id",
        )?;

        let mut batches: HashMap<String, PendingBatch> = HashMap::new();
        let now: DateTime<Utc> = Utc::now();

        let rows = card_stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
            ))
        })?;

        for row in rows {
            let (cid, did, ctype, due_raw, ivl, reps, lapses, data_str, flds) = row?;

            if existing_anki_cids.contains(&cid) || db.has_anki_cid(cid)? {
                skipped_duplicates += 1;
                continue;
            }

            let fields: Vec<&str> = flds.split('\x1f').collect();
            let front_raw = clean_anki_html(
                fields.first().copied().unwrap_or(""),
                &source_media_dir,
                media_dir,
                &mut media_copied,
            );
            let back_joined = if fields.len() > 1 {
                fields[1..].join("\n\n")
            } else {
                String::new()
            };
            let back_raw = clean_anki_html(
                &back_joined,
                &source_media_dir,
                media_dir,
                &mut media_copied,
            );

            if front_raw.is_empty() && back_raw.is_empty() {
                continue;
            }

            let deck_display = deck_map
                .get(&did)
                .cloned()
                .unwrap_or_else(|| "Default".to_string());
            let deck_id = slugify_deck_name(&deck_display);
            let card_id = generate_card_id();

            let mut sched = create_initial_schedule(&card_id, now);
            sched.anki_cid = Some(cid);
            sched.reps = reps.max(0);
            sched.lapses = lapses.max(0);

            if data_str.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&data_str) {
                    if let (Some(s), Some(d)) = (v.get("s").and_then(|x| x.as_f64()), v.get("d").and_then(|x| x.as_f64())) {
                        sched.stability = s;
                        sched.difficulty = d;
                        fsrs_preserved += 1;
                    }
                }
            }
            if sched.stability <= 0.0 && ivl > 0 {
                sched.stability = ivl.max(1) as f64;
                sched.difficulty = 5.0;
            }

            if ctype == 2 {
                sched.state = 2;
                sched.scheduled_days = ivl.max(0) as f64;
                let due_sec = col_crt_sec + due_raw * 86400;
                let due_dt = Utc
                    .timestamp_opt(due_sec, 0)
                    .single()
                    .unwrap_or(now);
                sched.due = due_dt.to_rfc3339();
            } else if ctype == 1 || ctype == 3 {
                sched.state = ctype;
                sched.due = now.to_rfc3339();
            } else {
                sched.state = 0;
                sched.due = now.to_rfc3339();
            }

            let (is_cloze, cloze_text) = convert_anki_cloze(&front_raw);
            let new_card = if is_cloze {
                NewCardInput {
                    id: Some(card_id),
                    kind: CardKind::Cloze,
                    question: cloze_text.clone(),
                    answer: if back_raw.is_empty() {
                        cloze_text.clone()
                    } else {
                        back_raw
                    },
                    raw_cloze: Some(cloze_text),
                    hint: None,
                    source: Some(format!("Anki · {}", deck_display)),
                    depends: Vec::new(),
                    anki_cid: Some(cid),
                    meta: None,
                }
            } else {
                NewCardInput {
                    id: Some(card_id),
                    kind: CardKind::Qa,
                    question: if front_raw.is_empty() {
                        "（空白正面）".into()
                    } else {
                        front_raw
                    },
                    answer: if back_raw.is_empty() {
                        "（空白背面）".into()
                    } else {
                        back_raw
                    },
                    raw_cloze: None,
                    hint: None,
                    source: Some(format!("Anki · {}", deck_display)),
                    depends: Vec::new(),
                    anki_cid: Some(cid),
                    meta: None,
                }
            };

            let batch = batches.entry(deck_id).or_insert_with(|| PendingBatch {
                title: format!("Anki · {}", deck_display),
                cards: Vec::new(),
                schedules: Vec::new(),
            });
            batch.cards.push(new_card);
            batch.schedules.push(sched);
        }

        let mut sorted_keys: Vec<String> = batches.keys().cloned().collect();
        sorted_keys.sort();
        for deck_id in sorted_keys {
            if let Some(batch) = batches.remove(&deck_id) {
                if batch.cards.is_empty() {
                    continue;
                }
                // Persist SQLite schedules atomically first, then atomically write Markdown
                db.upsert_card_states_batch(&batch.schedules)?;
                append_cards_to_deck(decks_dir, &deck_id, &batch.title, &batch.cards)?;
                imported += batch.cards.len();
                decks_created.push(deck_id);
            }
        }
        Ok(())
    })();

    for suffix in ["", "-wal", "-shm"] {
        let p = Path::new(&format!("{}{}", tmp_base.display(), suffix)).to_path_buf();
        let _ = fs::remove_file(p);
    }

    run?;

    Ok(AnkiImportResult {
        imported,
        skipped_duplicates,
        decks_created,
        media_copied,
        fsrs_preserved,
        source_path: collection_path.to_string_lossy().to_string(),
    })
}
