use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use regex::Regex;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::models::{CardKind, CardMeta, CoreError, CoreResult, DeckCard, ParseWarning, SplitCardInput};

pub struct ParsedDeckFile {
    pub deck_id: String,
    pub deck_name: String,
    pub file_path: PathBuf,
    pub content_hash: String,
    pub cards: Vec<DeckCard>,
    pub warnings: Vec<ParseWarning>,
    pub mutated_ids: bool,
}

pub fn generate_card_id() -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("c_{}", &raw[..12])
}

pub fn sha256_text(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn write_file_atomic(file_path: &Path, content: &str) -> CoreResult<()> {
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let fname = file_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("deck.md");
    let tmp_name = format!(".{}.{}.tmp", fname, &Uuid::new_v4().simple().to_string()[..8]);
    let tmp_path = file_path.with_file_name(tmp_name);
    let mut f = File::create(&tmp_path)?;
    f.write_all(content.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp_path, file_path)?;
    Ok(())
}

/// Strictly confines any `deck_id` to a `.md` file inside `decks_dir`, rejecting traversal or symlinks.
pub fn resolve_safe_deck_path(decks_dir: &Path, deck_id: &str) -> CoreResult<(String, PathBuf)> {
    let cleaned = deck_id
        .trim()
        .replace('\\', "/")
        .trim_end_matches(".md")
        .trim_matches('/')
        .to_string();

    if cleaned.is_empty()
        || cleaned
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(CoreError::Validation(
            "非法的卡组路径，不能包含上级目录或空段。".into(),
        ));
    }

    fs::create_dir_all(decks_dir)?;
    let root_real = fs::canonicalize(decks_dir)?;
    let candidate = root_real.join(format!("{}.md", cleaned));

    if !candidate.starts_with(&root_real) {
        return Err(CoreError::Validation("卡组路径越界，已拒绝访问。".into()));
    }

    if candidate.exists() {
        let file_real = fs::canonicalize(&candidate)?;
        if !file_real.starts_with(&root_real) {
            return Err(CoreError::Validation(
                "卡组文件指向外部符号链接，已拒绝访问。".into(),
            ));
        }
    } else if let Some(parent) = candidate.parent() {
        if parent.exists() {
            let parent_real = fs::canonicalize(parent)?;
            if !parent_real.starts_with(&root_real) {
                return Err(CoreError::Validation(
                    "卡组目录指向外部符号链接，已拒绝访问。".into(),
                ));
            }
        }
    }

    Ok((cleaned, candidate))
}

fn to_deck_id(decks_dir: &Path, file_path: &Path) -> String {
    let rel = file_path
        .strip_prefix(decks_dir)
        .unwrap_or(file_path)
        .to_string_lossy()
        .replace('\\', "/");
    rel.strip_suffix(".md").unwrap_or(&rel).to_string()
}

pub fn format_cloze(raw: &str) -> (String, String) {
    let re = Regex::new(r"\[([^\]]+)\]").unwrap();
    let question = re
        .replace_all(raw, |caps: &regex::Captures| {
            let inner = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let mut parts = inner.splitn(2, '|');
            let _target = parts.next();
            if let Some(hint) = parts.next().map(str::trim).filter(|s| !s.is_empty()) {
                format!("[……({})]", hint)
            } else {
                "[……]".to_string()
            }
        })
        .into_owned();

    let answer = re
        .replace_all(raw, |caps: &regex::Captures| {
            let inner = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let target = inner.split('|').next().unwrap_or(inner).trim();
            format!("**{}**", target)
        })
        .into_owned();

    (question, answer)
}

struct RawBlock {
    start_line_idx: usize,
    id_line_idx: Option<usize>,
    id: Option<String>,
    kind: CardKind,
    question: String,
    answer: String,
    raw_cloze: Option<String>,
    hint: Option<String>,
    source: Option<String>,
    depends: Vec<String>,
    anki_cid: Option<i64>,
    meta: Option<CardMeta>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ActiveField {
    Q,
    A,
    C,
    Hint,
}

pub fn parse_deck_file(
    decks_dir: &Path,
    file_path: &Path,
    auto_stamp_ids: bool,
    global_seen_ids: &mut HashSet<String>,
) -> CoreResult<ParsedDeckFile> {
    let raw = fs::read_to_string(file_path)?;
    let lines: Vec<String> = raw.lines().map(|s| s.to_string()).collect();
    let deck_id = to_deck_id(decks_dir, file_path);
    let mut deck_name = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("deck")
        .to_string();

    let id_re = Regex::new(r"^<!--\s*id:\s*([a-zA-Z0-9_-]+)\s*-->$").unwrap();
    let meta_re = Regex::new(r"^<!--\s*anki:\s*(\{.*\})\s*-->$").unwrap();
    let q_re = Regex::new(r"^Q:\s*(.*)$").unwrap();
    let a_re = Regex::new(r"^A:\s*(.*)$").unwrap();
    let c_re = Regex::new(r"^C:\s*(.*)$").unwrap();
    let hint_re = Regex::new(r"(?i)^Hint:\s*(.*)$").unwrap();
    let source_re = Regex::new(r"(?i)^Source:\s*(.*)$").unwrap();
    let dep_re = Regex::new(r"(?i)^Depends:\s*(.*)$").unwrap();
    let cid_re = Regex::new(r"(?i)^AnkiCid:\s*(\d+)\s*$").unwrap();

    let mut warnings = Vec::new();
    let mut blocks = Vec::new();

    let mut pending_id: Option<String> = None;
    let mut pending_id_line: Option<usize> = None;
    let mut pending_meta: Option<CardMeta> = None;
    let mut current: Option<RawBlock> = None;
    let mut active_field: Option<ActiveField> = None;

    let file_path_str = file_path.to_string_lossy().to_string();

    let flush = |cur: &mut Option<RawBlock>,
                 af: &mut Option<ActiveField>,
                 blocks: &mut Vec<RawBlock>,
                 warnings: &mut Vec<ParseWarning>| {
        let Some(mut b) = cur.take() else {
            return;
        };
        *af = None;
        b.question = b.question.trim().to_string();
        b.answer = b.answer.trim().to_string();
        if let Some(h) = b.hint.as_mut() {
            *h = h.trim().to_string();
        }
        if let Some(s) = b.source.as_mut() {
            *s = s.trim().to_string();
        }
        if b.kind == CardKind::Cloze {
            if let Some(ref raw_c) = b.raw_cloze {
                let (q, a) = format_cloze(raw_c.trim());
                b.question = q;
                b.answer = a;
            }
        }
        if b.question.is_empty() {
            warnings.push(ParseWarning {
                file_path: file_path_str.clone(),
                line: b.start_line_idx + 1,
                message: "卡片缺少问题内容（Q: 或 C:），已跳过该块".into(),
            });
        } else if b.kind == CardKind::Qa && b.answer.is_empty() {
            let preview: String = b.question.chars().take(24).collect();
            warnings.push(ParseWarning {
                file_path: file_path_str.clone(),
                line: b.start_line_idx + 1,
                message: format!("卡片「{}」缺少答案（A:），已跳过", preview),
            });
        } else {
            blocks.push(b);
        }
    };

    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();

        if i < 5 && current.is_none() && trimmed.starts_with("# ") {
            let title = trimmed[2..].trim();
            if !title.is_empty() {
                deck_name = title.to_string();
            }
            continue;
        }

        if trimmed.is_empty() || trimmed == "---" {
            if let Some(ref mut b) = current {
                if b.kind == CardKind::Cloze || !b.answer.trim().is_empty() {
                    flush(&mut current, &mut active_field, &mut blocks, &mut warnings);
                } else if active_field == Some(ActiveField::Q) && trimmed.is_empty() {
                    b.question.push('\n');
                }
            }
            continue;
        }

        if let Some(caps) = id_re.captures(trimmed) {
            flush(&mut current, &mut active_field, &mut blocks, &mut warnings);
            pending_id = Some(caps[1].to_string());
            pending_id_line = Some(i);
            pending_meta = None;
            continue;
        }

        if current.is_none() {
            if let Some(caps) = meta_re.captures(trimmed) {
                if let Ok(parsed_meta) = serde_json::from_str::<CardMeta>(&caps[1]) {
                    pending_meta = Some(parsed_meta);
                } else {
                    warnings.push(ParseWarning {
                        file_path: file_path_str.clone(),
                        line: i + 1,
                        message: "检测到格式异常的 <!-- anki: ... --> 元数据注释，已忽略".into(),
                    });
                }
                continue;
            }
        }

        if let Some(caps) = q_re.captures(line) {
            flush(&mut current, &mut active_field, &mut blocks, &mut warnings);
            current = Some(RawBlock {
                start_line_idx: pending_id_line.unwrap_or(i),
                id_line_idx: pending_id_line.take(),
                id: pending_id.take(),
                kind: CardKind::Qa,
                question: caps[1].to_string(),
                answer: String::new(),
                raw_cloze: None,
                hint: None,
                source: None,
                depends: Vec::new(),
                anki_cid: None,
                meta: pending_meta.take(),
            });
            active_field = Some(ActiveField::Q);
            continue;
        }

        if let Some(caps) = c_re.captures(line) {
            flush(&mut current, &mut active_field, &mut blocks, &mut warnings);
            current = Some(RawBlock {
                start_line_idx: pending_id_line.unwrap_or(i),
                id_line_idx: pending_id_line.take(),
                id: pending_id.take(),
                kind: CardKind::Cloze,
                question: String::new(),
                answer: String::new(),
                raw_cloze: Some(caps[1].to_string()),
                hint: None,
                source: None,
                depends: Vec::new(),
                anki_cid: None,
                meta: pending_meta.take(),
            });
            active_field = Some(ActiveField::C);
            continue;
        }

        if let Some(ref mut b) = current {
            if b.kind == CardKind::Qa {
                if let Some(caps) = a_re.captures(line) {
                    b.answer = caps[1].to_string();
                    active_field = Some(ActiveField::A);
                    continue;
                }
            }
            if let Some(caps) = hint_re.captures(line) {
                b.hint = Some(caps[1].to_string());
                active_field = Some(ActiveField::Hint);
                continue;
            }
            if let Some(caps) = source_re.captures(line) {
                b.source = Some(caps[1].to_string());
                active_field = None;
                continue;
            }
            if let Some(caps) = dep_re.captures(line) {
                b.depends = caps[1]
                    .split(|c: char| c == ',' || c.is_whitespace())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect();
                active_field = None;
                continue;
            }
            if let Some(caps) = cid_re.captures(line) {
                if let Ok(cid) = caps[1].parse::<i64>() {
                    b.anki_cid = Some(cid);
                }
                active_field = None;
                continue;
            }

            match active_field {
                Some(ActiveField::Q) => {
                    if !b.question.is_empty() {
                        b.question.push('\n');
                    }
                    b.question.push_str(line);
                }
                Some(ActiveField::A) => {
                    if !b.answer.is_empty() {
                        b.answer.push('\n');
                    }
                    b.answer.push_str(line);
                }
                Some(ActiveField::C) => {
                    let s = b.raw_cloze.get_or_insert_with(String::new);
                    if !s.is_empty() {
                        s.push('\n');
                    }
                    s.push_str(line);
                }
                Some(ActiveField::Hint) => {
                    let s = b.hint.get_or_insert_with(String::new);
                    if !s.is_empty() {
                        s.push('\n');
                    }
                    s.push_str(line);
                }
                None => {}
            }
        }
    }
    flush(&mut current, &mut active_field, &mut blocks, &mut warnings);

    enum IdMutation {
        Replace(usize, String),
        Insert(usize, String),
    }
    let mut mutations: Vec<IdMutation> = Vec::new();

    for b in &mut blocks {
        if let Some(existing) = b.id.clone() {
            if global_seen_ids.contains(&existing) {
                let fresh = generate_card_id();
                warnings.push(ParseWarning {
                    file_path: file_path_str.clone(),
                    line: b.start_line_idx + 1,
                    message: format!(
                        "检测到跨库重复编号 {}，已为复制卡分配新编号 {}（保留原卡历史）",
                        existing, fresh
                    ),
                });
                b.id = Some(fresh.clone());
                if let Some(line_idx) = b.id_line_idx {
                    mutations.push(IdMutation::Replace(line_idx, fresh));
                } else {
                    mutations.push(IdMutation::Insert(b.start_line_idx, fresh));
                }
            }
        } else {
            let fresh = generate_card_id();
            b.id = Some(fresh.clone());
            mutations.push(IdMutation::Insert(b.start_line_idx, fresh));
        }
        if let Some(ref id) = b.id {
            global_seen_ids.insert(id.clone());
        }
    }

    let mut final_text = raw;
    let mut mutated_ids = false;
    if auto_stamp_ids && !mutations.is_empty() {
        let mut updated_lines = lines;
        mutations.sort_by_key(|m| match m {
            IdMutation::Replace(i, _) | IdMutation::Insert(i, _) => std::cmp::Reverse(*i),
        });
        for m in mutations {
            match m {
                IdMutation::Replace(idx, id) => {
                    updated_lines[idx] = format!("<!-- id: {} -->", id);
                }
                IdMutation::Insert(idx, id) => {
                    updated_lines.insert(idx, format!("<!-- id: {} -->", id));
                }
            }
        }
        final_text = updated_lines.join("\n");
        if !final_text.ends_with('\n') {
            final_text.push('\n');
        }
        write_file_atomic(file_path, &final_text)?;
        mutated_ids = true;
    }

    let cards = blocks
        .into_iter()
        .map(|b| DeckCard {
            id: b.id.unwrap(),
            deck_id: deck_id.clone(),
            deck_name: deck_name.clone(),
            file_path: file_path_str.clone(),
            line_start: b.start_line_idx + 1,
            kind: b.kind,
            question: b.question,
            answer: b.answer,
            raw_cloze: b.raw_cloze,
            hint: b.hint.filter(|s| !s.is_empty()),
            source: b.source.filter(|s| !s.is_empty()),
            depends: b.depends,
            anki_cid: b.anki_cid,
            meta: b.meta,
        })
        .collect();

    Ok(ParsedDeckFile {
        deck_id,
        deck_name,
        file_path: file_path.to_path_buf(),
        content_hash: sha256_text(&final_text),
        cards,
        warnings,
        mutated_ids,
    })
}

pub fn scan_decks_dir(decks_dir: &Path, auto_stamp_ids: bool) -> CoreResult<Vec<ParsedDeckFile>> {
    fs::create_dir_all(decks_dir)?;
    let mut files = Vec::new();
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) -> CoreResult<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                walk(&path, out)?;
            } else if name.ends_with(".md") && !name.contains(".conflict-") {
                out.push(path);
            }
        }
        Ok(())
    }
    walk(decks_dir, &mut files)?;
    files.sort();

    let mut global_seen_ids = HashSet::new();
    let mut parsed = Vec::with_capacity(files.len());
    for f in files {
        parsed.push(parse_deck_file(
            decks_dir,
            &f,
            auto_stamp_ids,
            &mut global_seen_ids,
        )?);
    }
    Ok(parsed)
}

pub struct NewCardInput {
    pub id: Option<String>,
    pub kind: CardKind,
    pub question: String,
    pub answer: String,
    pub raw_cloze: Option<String>,
    pub hint: Option<String>,
    pub source: Option<String>,
    pub depends: Vec<String>,
    pub anki_cid: Option<i64>,
    pub meta: Option<CardMeta>,
}

pub fn serialize_card_block(id: &str, card: &NewCardInput) -> String {
    let mut out = vec![format!("<!-- id: {} -->", id)];
    if let Some(ref m) = card.meta {
        if !m.is_empty_meta() {
            if let Ok(json) = serde_json::to_string(m) {
                out.push(format!("<!-- anki: {} -->", json));
            }
        }
    }
    if card.kind == CardKind::Cloze {
        if let Some(ref raw) = card.raw_cloze {
            out.push(format!("C: {}", raw.trim()));
        } else {
            out.push(format!("Q: {}", card.question.trim()));
            out.push(format!("A: {}", card.answer.trim()));
        }
    } else {
        out.push(format!("Q: {}", card.question.trim()));
        out.push(format!("A: {}", card.answer.trim()));
    }
    if let Some(ref h) = card.hint {
        if !h.trim().is_empty() {
            out.push(format!("Hint: {}", h.trim()));
        }
    }
    if let Some(ref s) = card.source {
        if !s.trim().is_empty() {
            out.push(format!("Source: {}", s.trim()));
        }
    }
    if !card.depends.is_empty() {
        out.push(format!("Depends: {}", card.depends.join(", ")));
    }
    if let Some(cid) = card.anki_cid {
        out.push(format!("AnkiCid: {}", cid));
    }
    out.join("\n")
}

pub fn append_cards_to_deck(
    decks_dir: &Path,
    deck_id: &str,
    deck_title: &str,
    cards: &[NewCardInput],
) -> CoreResult<Vec<String>> {
    let (_, file_path) = resolve_safe_deck_path(decks_dir, if deck_id.trim().is_empty() { "inbox" } else { deck_id })?;
    let mut assigned = Vec::with_capacity(cards.len());
    let mut blocks = Vec::with_capacity(cards.len());
    for c in cards {
        let id = c.id.clone().unwrap_or_else(generate_card_id);
        blocks.push(serialize_card_block(&id, c));
        assigned.push(id);
    }

    if !file_path.exists() {
        let content = format!("# {}\n\n{}\n", deck_title.trim(), blocks.join("\n\n"));
        write_file_atomic(&file_path, &content)?;
    } else {
        let existing = fs::read_to_string(&file_path)?;
        let sep = if existing.ends_with("\n\n") {
            ""
        } else if existing.ends_with('\n') {
            "\n"
        } else {
            "\n\n"
        };
        let next = format!("{}{}{}\n", existing, sep, blocks.join("\n\n"));
        write_file_atomic(&file_path, &next)?;
    }
    Ok(assigned)
}

pub fn update_card_in_deck(
    decks_dir: &Path,
    file_path: &Path,
    card_id: &str,
    question: Option<String>,
    answer: Option<String>,
    hint: Option<String>,
    source: Option<String>,
    depends: Option<Vec<String>>,
) -> CoreResult<Option<DeckCard>> {
    let raw = fs::read_to_string(file_path)?;
    let lines: Vec<String> = raw.lines().map(String::from).collect();
    let target = format!("<!-- id: {} -->", card_id);
    let Some(start_idx) = lines.iter().position(|l| l.trim() == target) else {
        return Ok(None);
    };

    let id_re = Regex::new(r"^<!--\s*id:\s*([a-zA-Z0-9_-]+)\s*-->$").unwrap();
    let a_re = Regex::new(r"^A:\s*").unwrap();
    let c_re = Regex::new(r"^C:\s*").unwrap();

    let mut end_idx = start_idx;
    let mut saw_body = false;
    for (i, line) in lines.iter().enumerate().skip(start_idx + 1) {
        let t = line.trim();
        if id_re.is_match(t) {
            end_idx = i - 1;
            break;
        }
        if saw_body && (t.is_empty() || t == "---") {
            end_idx = i - 1;
            break;
        }
        if a_re.is_match(line) || c_re.is_match(line) {
            saw_body = true;
        }
        end_idx = i;
    }

    let mut dummy_seen = HashSet::new();
    let parsed = parse_deck_file(decks_dir, file_path, false, &mut dummy_seen)?;
    let Some(existing) = parsed.cards.into_iter().find(|c| c.id == card_id) else {
        return Ok(None);
    };

    let switching_to_qa = question.is_some() || answer.is_some();
    let input = NewCardInput {
        id: Some(existing.id.clone()),
        kind: if switching_to_qa {
            CardKind::Qa
        } else {
            existing.kind
        },
        question: question.unwrap_or(existing.question),
        answer: answer.unwrap_or(existing.answer),
        raw_cloze: if switching_to_qa { None } else { existing.raw_cloze },
        hint: hint.or(existing.hint),
        source: source.or(existing.source),
        depends: depends.unwrap_or(existing.depends),
        anki_cid: existing.anki_cid,
        meta: existing.meta,
    };

    let serialized = serialize_card_block(&existing.id, &input);
    let mut next_lines = Vec::new();
    next_lines.extend_from_slice(&lines[..start_idx]);
    next_lines.extend(serialized.lines().map(String::from));
    if end_idx + 1 < lines.len() {
        next_lines.extend_from_slice(&lines[end_idx + 1..]);
    }
    let mut out = next_lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    write_file_atomic(file_path, &out)?;

    let mut dummy_seen2 = HashSet::new();
    let reparsed = parse_deck_file(decks_dir, file_path, false, &mut dummy_seen2)?;
    Ok(reparsed.cards.into_iter().find(|c| c.id == card_id))
}

/// Atomically retire one bloated card (`supersededBy: [...]`) and insert N brand-new atomic child cards
/// (`derivedFrom: old_id`, `anki_cid: None`) in ONE atomic `.md` write (preserving original card history).
pub fn split_card_in_deck(
    decks_dir: &Path,
    file_path: &Path,
    card_id: &str,
    children: &[SplitCardInput],
) -> CoreResult<Vec<String>> {
    if children.len() < 2 {
        return Err(CoreError::Validation("拆卡至少需要 2 张子卡。".into()));
    }
    let raw = fs::read_to_string(file_path)?;
    let lines: Vec<String> = raw.lines().map(String::from).collect();
    let target = format!("<!-- id: {} -->", card_id);
    let Some(start_idx) = lines.iter().position(|l| l.trim() == target) else {
        return Err(CoreError::NotFound(format!("未在卡组文件中找到卡片 {}", card_id)));
    };

    let id_re = Regex::new(r"^<!--\s*id:\s*([a-zA-Z0-9_-]+)\s*-->$").unwrap();
    let a_re = Regex::new(r"^A:\s*").unwrap();
    let c_re = Regex::new(r"^C:\s*").unwrap();

    let mut end_idx = start_idx;
    let mut saw_body = false;
    for (i, line) in lines.iter().enumerate().skip(start_idx + 1) {
        let t = line.trim();
        if id_re.is_match(t) {
            end_idx = i - 1;
            break;
        }
        if saw_body && (t.is_empty() || t == "---") {
            end_idx = i - 1;
            break;
        }
        if a_re.is_match(line) || c_re.is_match(line) {
            saw_body = true;
        }
        end_idx = i;
    }

    let mut dummy_seen = HashSet::new();
    let parsed = parse_deck_file(decks_dir, file_path, false, &mut dummy_seen)?;
    let Some(existing) = parsed.cards.into_iter().find(|c| c.id == card_id) else {
        return Err(CoreError::NotFound(format!("未解析到原卡片 {}", card_id)));
    };

    let mut child_ids = Vec::with_capacity(children.len());
    for _ in children {
        child_ids.push(generate_card_id());
    }

    let mut retired_meta = existing.meta.clone().unwrap_or_default();
    retired_meta.v = retired_meta.v.max(1);
    retired_meta.superseded_by = child_ids.clone();

    let retired_block = serialize_card_block(
        &existing.id,
        &NewCardInput {
            id: Some(existing.id.clone()),
            kind: existing.kind,
            question: existing.question,
            answer: existing.answer,
            raw_cloze: existing.raw_cloze,
            hint: existing.hint,
            source: existing.source.clone(),
            depends: existing.depends.clone(),
            anki_cid: existing.anki_cid,
            meta: Some(retired_meta),
        },
    );

    let mut replacement_blocks = vec![retired_block];
    for (idx, ch) in children.iter().enumerate() {
        let mut child_meta = CardMeta {
            v: 1,
            derived_from: Some(card_id.to_string()),
            ..Default::default()
        };
        if let Some(ref p) = existing.meta.as_ref().and_then(|m| m.profile.clone()) {
            child_meta.profile = Some(p.clone());
        }
        replacement_blocks.push(serialize_card_block(
            &child_ids[idx],
            &NewCardInput {
                id: Some(child_ids[idx].clone()),
                kind: CardKind::Qa,
                question: ch.question.trim().to_string(),
                answer: ch.answer.trim().to_string(),
                raw_cloze: None,
                hint: ch
                    .hint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from),
                source: existing.source.clone(),
                depends: existing.depends.clone(),
                anki_cid: None,
                meta: Some(child_meta),
            },
        ));
    }

    let combined = replacement_blocks.join("\n\n");
    let mut next_lines = Vec::new();
    next_lines.extend_from_slice(&lines[..start_idx]);
    next_lines.extend(combined.lines().map(String::from));
    if end_idx + 1 < lines.len() {
        next_lines.extend_from_slice(&lines[end_idx + 1..]);
    }
    let mut out = next_lines.join("\n");
    // Remap any Depends: old_id inside the same deck to the new child IDs
    let dep_token = format!("Depends: {}", card_id);
    if out.contains(&dep_token) {
        out = out.replace(&dep_token, &format!("Depends: {}", child_ids.join(", ")));
    }
    if !out.ends_with('\n') {
        out.push('\n');
    }
    write_file_atomic(file_path, &out)?;
    Ok(child_ids)
}

pub struct RemovedCardBlock {
    pub raw_block: String,
    pub start_line: usize,
}

pub fn remove_card_block_from_deck(
    file_path: &Path,
    card_id: &str,
) -> CoreResult<Option<RemovedCardBlock>> {
    let raw = fs::read_to_string(file_path)?;
    let lines: Vec<String> = raw.lines().map(String::from).collect();
    let target = format!("<!-- id: {} -->", card_id);
    let Some(start_idx) = lines.iter().position(|l| l.trim() == target) else {
        return Ok(None);
    };

    let id_re = Regex::new(r"^<!--\s*id:\s*([a-zA-Z0-9_-]+)\s*-->$").unwrap();
    let a_re = Regex::new(r"^A:\s*").unwrap();
    let c_re = Regex::new(r"^C:\s*").unwrap();

    let mut end_idx = start_idx;
    let mut saw_body = false;
    for (i, line) in lines.iter().enumerate().skip(start_idx + 1) {
        let t = line.trim();
        if id_re.is_match(t) {
            end_idx = i - 1;
            break;
        }
        if saw_body && (t.is_empty() || t == "---") {
            end_idx = i;
            break;
        }
        if a_re.is_match(line) || c_re.is_match(line) {
            saw_body = true;
        }
        end_idx = i;
    }

    let raw_block = lines[start_idx..=end_idx]
        .iter()
        .rev()
        .skip_while(|l| l.trim().is_empty() || l.trim() == "---")
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");

    let mut next_lines = Vec::new();
    next_lines.extend_from_slice(&lines[..start_idx]);
    if end_idx + 1 < lines.len() {
        next_lines.extend_from_slice(&lines[end_idx + 1..]);
    }
    let cleaned = Regex::new(r"\n{3,}")
        .unwrap()
        .replace_all(&next_lines.join("\n"), "\n\n")
        .into_owned();
    write_file_atomic(file_path, &format!("{}\n", cleaned.trim_end()))?;
    Ok(Some(RemovedCardBlock {
        raw_block,
        start_line: start_idx,
    }))
}

pub fn restore_card_block_to_deck(
    file_path: &Path,
    deck_title: &str,
    card_id: &str,
    raw_block: &str,
    preferred_line: usize,
) -> CoreResult<()> {
    let block = raw_block.trim();
    if block.is_empty() {
        return Err(CoreError::Validation("待恢复卡片内容为空。".into()));
    }
    if !file_path.exists() {
        let title = if deck_title.trim().is_empty() {
            "恢复的卡片"
        } else {
            deck_title.trim()
        };
        write_file_atomic(file_path, &format!("# {}\n\n{}\n", title, block))?;
        return Ok(());
    }

    let raw = fs::read_to_string(file_path)?;
    let target = format!("<!-- id: {} -->", card_id);
    if raw.lines().any(|l| l.trim() == target) {
        return Ok(());
    }

    let lines: Vec<String> = raw.lines().map(String::from).collect();
    let id_re = Regex::new(r"^<!--\s*id:\s*([a-zA-Z0-9_-]+)\s*-->$").unwrap();

    // Find a safe card boundary at or after preferred_line so we never split an existing card.
    let mut insert_at = lines.len();
    if preferred_line < lines.len() {
        if let Some(pos) = (preferred_line..lines.len()).find(|&i| {
            let t = lines[i].trim();
            id_re.is_match(t) || (i > 0 && t.is_empty() && !lines[i - 1].trim().is_empty())
        }) {
            insert_at = pos;
        }
    }

    let mut next_lines = Vec::new();
    next_lines.extend_from_slice(&lines[..insert_at]);
    if !next_lines.is_empty() && !next_lines.last().unwrap().trim().is_empty() {
        next_lines.push(String::new());
    }
    next_lines.extend(block.lines().map(String::from));
    if insert_at < lines.len() && !lines[insert_at].trim().is_empty() {
        next_lines.push(String::new());
    }
    next_lines.extend_from_slice(&lines[insert_at..]);

    let cleaned = Regex::new(r"\n{3,}")
        .unwrap()
        .replace_all(&next_lines.join("\n"), "\n\n")
        .into_owned();
    write_file_atomic(file_path, &format!("{}\n", cleaned.trim_end()))?;
    Ok(())
}

pub fn delete_card_from_deck(file_path: &Path, card_id: &str) -> CoreResult<bool> {
    Ok(remove_card_block_from_deck(file_path, card_id)?.is_some())
}
