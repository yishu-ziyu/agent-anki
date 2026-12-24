use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use chrono::{DateTime, Local, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::models::{
    AnkiRevlogHistoryRow, AppSettingsInternal, CardScheduleState, CardSeedRecord, CoreError,
    CoreResult, DeckCard, DraftCard, FsrsOptimizationReport, LintIssue, MistakeNote, NeighborCard,
    ReviewEventRecord, ReviewRating, ReviewUndoRecord, SearchHit, SettingsPatch, SyncChange,
    SyncPreferenceItem,
};
use crate::scheduler::{apply_review, create_initial_schedule, replay_card_events};
use crate::workspace::{find_desktop_root, IS_TRIAL};

const LOCAL_PREVIEW: bool = option_env!("AGENT_ANKI_LOCAL_PREVIEW").is_some();
const KEYRING_SERVICE: &str = if LOCAL_PREVIEW { "com.agentanki.localstudy" } else if IS_TRIAL { "com.agentanki.trial" } else { "com.agentanki.desktop" };
const KEYRING_USER: &str = "kimi_code_api_key";
const KEYRING_SYNC_USER: &str = "sync_bearer_token";

#[derive(Debug, Clone)]
pub struct DeckSyncBaseline {
    pub deck_id: String,
    pub last_synced_hash: Option<String>,
    pub last_synced_seq: i64,
    pub deleted: bool,
}

#[derive(Debug, Clone)]
pub struct RemoteDeckChange {
    pub deck_id: String,
    pub seq: i64,
    pub content: Option<String>,
    pub content_sha256: Option<String>,
    pub deleted: bool,
    pub updated_at: String,
}

pub fn default_anki_path() -> String {
    let base = if cfg!(target_os = "macos") {
        let home = std::env::var("HOME").unwrap_or_default();
        Path::new(&home)
            .join("Library")
            .join("Application Support")
            .join("Anki2")
    } else if cfg!(target_os = "windows") {
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        Path::new(&appdata).join("Anki2")
    } else {
        let home = std::env::var("HOME").unwrap_or_default();
        Path::new(&home).join(".local").join("share").join("Anki2")
    };

    if let Ok(entries) = std::fs::read_dir(&base) {
        let mut best: Option<(u64, std::path::PathBuf)> = None;
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name == "addons21" {
                continue;
            }
            let candidate = dir.join("collection.anki2");
            if let Ok(meta) = std::fs::metadata(&candidate) {
                if meta.is_file() {
                    let sz = meta.len();
                    if best.as_ref().map(|(b, _)| sz > *b).unwrap_or(true) {
                        best = Some((sz, candidate));
                    }
                }
            }
        }
        if let Some((_, found)) = best {
            return found.to_string_lossy().to_string();
        }
    }

    base.join("User 1")
        .join("collection.anki2")
        .to_string_lossy()
        .to_string()
}

fn keychain_get_user(user: &str) -> Option<String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, user).ok()?;
    entry.get_password().ok().filter(|s| !s.trim().is_empty())
}

fn keychain_set_user(user: &str, secret: &str) -> bool {
    let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, user) else {
        return false;
    };
    if secret.trim().is_empty() {
        let _ = entry.delete_credential();
        return true;
    }
    entry.set_password(secret.trim()).is_ok()
}

/// The installed app's AI settings, read without opening its database for writing.
fn installed_ai_settings() -> HashMap<String, String> {
    let read = || -> Option<HashMap<String, String>> {
        let root = find_desktop_root(Path::new(&std::env::var("HOME").ok()?))?;
        let conn = Connection::open_with_flags(
            root.join("data").join("state.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .ok()?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings WHERE key IN ('kimiApiKeyFallback', 'kimiBaseUrl', 'kimiModel')")
            .ok()?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).ok()?;
        Some(rows.flatten().collect())
    };
    read().unwrap_or_default()
}

fn keychain_get() -> Option<String> {
    keychain_get_user(KEYRING_USER)
}

fn keychain_set(secret: &str) -> bool {
    keychain_set_user(KEYRING_USER, secret)
}

fn parse_reviewed_at_us(rfc3339: &str) -> i64 {
    DateTime::parse_from_rfc3339(rfc3339)
        .map(|d| d.with_timezone(&Utc).timestamp_micros())
        .unwrap_or(0)
}

/// Shared tokenizer for FTS5 indexing & neighbor retrieval:
/// emits lowercase Latin/digit words (>=2 chars) and overlapping CJK bigrams so Chinese paragraphs match accurately.
pub fn tokenize_for_fts(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut latin = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_latin = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            out.push(buf.to_ascii_lowercase());
        }
        buf.clear();
    };
    let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.len() == 1 {
            out.push(run[0].to_string());
        } else if run.len() >= 2 {
            for w in run.windows(2) {
                out.push(w.iter().collect());
            }
        }
        run.clear();
    };

    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '+' || ch == '#' {
            flush_cjk(&mut cjk_run, &mut tokens);
            latin.push(ch);
        } else if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            flush_latin(&mut latin, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_latin(&mut latin, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_latin(&mut latin, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens
}

pub struct StateDb {
    conn: Connection,
}

impl StateDb {
    pub fn open(db_path: &Path) -> CoreResult<Self> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )?;
        let db = Self { conn };
        db.init_schema()?;
        db.migrate_schema()?;
        db.ensure_device_id()?;
        Ok(db)
    }

    fn init_schema(&self) -> CoreResult<()> {
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS card_state (
                card_id TEXT PRIMARY KEY,
                due TEXT NOT NULL,
                stability REAL NOT NULL DEFAULT 0,
                stability_fast REAL NOT NULL DEFAULT 0,
                difficulty REAL NOT NULL DEFAULT 0,
                scheduled_days REAL NOT NULL DEFAULT 0,
                reps INTEGER NOT NULL DEFAULT 0,
                lapses INTEGER NOT NULL DEFAULT 0,
                state INTEGER NOT NULL DEFAULT 0,
                last_review TEXT,
                anki_cid INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_card_state_anki_cid ON card_state(anki_cid);

            -- Immutable pre-first-review baseline state per card (preserves imported Anki FSRS state)
            CREATE TABLE IF NOT EXISTS card_seeds (
                card_id TEXT PRIMARY KEY,
                state_json TEXT NOT NULL,
                schema_version INTEGER NOT NULL DEFAULT 1,
                synced_at TEXT
            );

            -- Immutable append-only review event log (UUIDv7)
            CREATE TABLE IF NOT EXISTS review_events (
                event_id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                card_id TEXT NOT NULL,
                rating TEXT NOT NULL,
                reviewed_at TEXT NOT NULL,
                reviewed_at_us INTEGER NOT NULL DEFAULT 0,
                prev_state_json TEXT NOT NULL,
                next_state_json TEXT NOT NULL,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                synced_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_review_events_card ON review_events(card_id);
            CREATE INDEX IF NOT EXISTS idx_review_events_time ON review_events(reviewed_at);

            -- Immutable append-only undo tombstones (never hard-delete review_events)
            CREATE TABLE IF NOT EXISTS review_undos (
                undo_id TEXT PRIMARY KEY,
                target_event_id TEXT NOT NULL UNIQUE,
                device_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                synced_at TEXT
            );

            CREATE TABLE IF NOT EXISTS mistake_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                card_id TEXT NOT NULL,
                note TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_mistake_notes_card ON mistake_notes(card_id);

            CREATE TABLE IF NOT EXISTS draft_cards (
                id TEXT PRIMARY KEY,
                deck_id TEXT NOT NULL,
                question TEXT NOT NULL,
                answer TEXT NOT NULL,
                hint TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                duplicate_of_id TEXT,
                duplicate_reason TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_deck_state (
                deck_id TEXT PRIMARY KEY,
                last_synced_hash TEXT,
                last_synced_seq INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );

            -- Read-only historical Anki revlog imported for stats/heatmaps (strictly separate from synced review_events)
            CREATE TABLE IF NOT EXISTS anki_revlog_history (
                source_id TEXT NOT NULL,
                revlog_id_ms INTEGER NOT NULL,
                anki_cid INTEGER NOT NULL,
                usn INTEGER NOT NULL,
                ease INTEGER NOT NULL,
                ivl INTEGER NOT NULL,
                last_ivl INTEGER NOT NULL,
                factor INTEGER NOT NULL,
                time_ms INTEGER NOT NULL CHECK (time_ms >= 0),
                kind INTEGER NOT NULL,
                present INTEGER NOT NULL DEFAULT 1 CHECK (present IN (0, 1)),
                PRIMARY KEY (source_id, revlog_id_ms)
            ) STRICT, WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS idx_anki_history_card_time
                ON anki_revlog_history(source_id, anki_cid, revlog_id_ms);
            CREATE INDEX IF NOT EXISTS idx_review_events_stats_time
                ON review_events(reviewed_at_us, event_id);

            -- Persistent safe numeric note IDs for AnkiConnect v6 compatibility
            CREATE TABLE IF NOT EXISTS bridge_note_ids (
                note_id INTEGER PRIMARY KEY AUTOINCREMENT,
                card_id TEXT NOT NULL UNIQUE
            );

            -- Lossless delete undo snapshots (preserves raw markdown block, lecture anchor, and FSRS state)
            CREATE TABLE IF NOT EXISTS deleted_card_snapshots (
                card_id TEXT PRIMARY KEY,
                deck_id TEXT NOT NULL,
                deck_name TEXT NOT NULL,
                file_path TEXT NOT NULL,
                raw_block TEXT NOT NULL,
                line_start INTEGER NOT NULL,
                fsrs_json TEXT NOT NULL,
                deleted_at TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
                card_id UNINDEXED,
                deck_id UNINDEXED,
                deck_name,
                question,
                answer,
                hint,
                source,
                tokenize = 'unicode61'
            );",
        )?;
        Ok(())
    }

    /// Safe online migrations for existing local SQLite databases (preserves all existing rows).
    fn migrate_schema(&self) -> CoreResult<()> {
        let has_col = |table: &str, col: &str| -> CoreResult<bool> {
            let mut stmt = self.conn.prepare(&format!("PRAGMA table_info({})", table))?;
            let cols: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(cols.iter().any(|c| c == col))
        };

        if !has_col("card_state", "stability_fast")? {
            self.conn.execute(
                "ALTER TABLE card_state ADD COLUMN stability_fast REAL NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !has_col("review_events", "reviewed_at_us")? {
            self.conn.execute(
                "ALTER TABLE review_events ADD COLUMN reviewed_at_us INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        // Backfill reviewed_at_us for any legacy rows
        let legacy: Vec<(String, String)> = {
            let mut stmt = self.conn.prepare(
                "SELECT event_id, reviewed_at FROM review_events WHERE reviewed_at_us = 0",
            )?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (eid, rfc) in legacy {
            let us = parse_reviewed_at_us(&rfc);
            if us > 0 {
                self.conn.execute(
                    "UPDATE review_events SET reviewed_at_us = ?1 WHERE event_id = ?2",
                    params![us, eid],
                )?;
            }
        }

        // Backfill card_seeds for any cards that already have review_events from earliest event prev_state
        let missing_seeds: Vec<(String, String)> = {
            let mut stmt = self.conn.prepare(
                "SELECT e.card_id, e.prev_state_json
                 FROM review_events e
                 WHERE NOT EXISTS (SELECT 1 FROM card_seeds s WHERE s.card_id = e.card_id)
                 ORDER BY e.reviewed_at_us ASC, e.event_id ASC",
            )?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut seen = HashSet::new();
        for (cid, prev_json) in missing_seeds {
            if seen.insert(cid.clone()) {
                self.conn.execute(
                    "INSERT OR IGNORE INTO card_seeds (card_id, state_json, schema_version) VALUES (?1, ?2, 1)",
                    params![cid, prev_json],
                )?;
            }
        }

        if !has_col("sync_deck_state", "last_synced_seq")? {
            self.conn.execute(
                "ALTER TABLE sync_deck_state ADD COLUMN last_synced_seq INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !has_col("sync_deck_state", "deleted")? {
            self.conn.execute(
                "ALTER TABLE sync_deck_state ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !has_col("draft_cards", "run_id")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN run_id TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        if !has_col("draft_cards", "profile")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN profile TEXT NOT NULL DEFAULT 'concept'",
                [],
            )?;
        }
        if !has_col("draft_cards", "rationale")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN rationale TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        if !has_col("draft_cards", "lint_notes_json")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN lint_notes_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        if !has_col("draft_cards", "kind")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN kind TEXT NOT NULL DEFAULT 'qa'",
                [],
            )?;
        }
        if !has_col("draft_cards", "raw_cloze")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN raw_cloze TEXT",
                [],
            )?;
        }
        if !has_col("draft_cards", "depends_json")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN depends_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        if !has_col("draft_cards", "stamped_at")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN stamped_at TEXT",
                [],
            )?;
        }
        if !has_col("draft_cards", "volatile")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN volatile INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !has_col("draft_cards", "accepted_card_id")? {
            self.conn.execute(
                "ALTER TABLE draft_cards ADD COLUMN accepted_card_id TEXT",
                [],
            )?;
        }
        if !has_col("cards_fts", "tokens")? {
            self.conn.execute_batch(
                "DROP TABLE IF EXISTS cards_fts;
                 CREATE VIRTUAL TABLE cards_fts USING fts5(
                     card_id UNINDEXED,
                     deck_id UNINDEXED,
                     deck_name,
                     question,
                     answer,
                     hint,
                     source,
                     tokens,
                     tokenize = 'unicode61'
                 );",
            )?;
        }

        Ok(())
    }

    fn ensure_device_id(&self) -> CoreResult<String> {
        let existing: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'deviceId'", [], |r| {
                r.get(0)
            })
            .optional()?;
        if let Some(id) = existing.filter(|s| !s.trim().is_empty()) {
            return Ok(id);
        }
        let id = Uuid::new_v4().to_string();
        self.conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES ('deviceId', ?1)",
            params![id],
        )?;
        Ok(id)
    }

    pub fn device_id(&self) -> CoreResult<String> {
        self.ensure_device_id()
    }

    pub fn rebuild_fts(&self, cards: &[DeckCard]) -> CoreResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<()> {
            self.conn.execute("DELETE FROM cards_fts", [])?;
            let mut stmt = self.conn.prepare(
                "INSERT INTO cards_fts (card_id, deck_id, deck_name, question, answer, hint, source, tokens)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for c in cards {
                if c.is_retired() {
                    continue;
                }
                let combined = format!(
                    "{} {} {} {}",
                    c.deck_name,
                    c.question,
                    c.answer,
                    c.hint.as_deref().unwrap_or("")
                );
                let token_str = tokenize_for_fts(&combined).join(" ");
                stmt.execute(params![
                    c.id,
                    c.deck_id,
                    c.deck_name,
                    c.question,
                    c.answer,
                    c.hint.as_deref().unwrap_or(""),
                    c.source.as_deref().unwrap_or(""),
                    token_str,
                ])?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    /// Retrieve top-K overlapping existing cards for Agent Loop context grounding via FTS5 MATCH + rerank.
    pub fn retrieve_neighbors(
        &self,
        query_text: &str,
        exclude_card_id: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<NeighborCard>> {
        let mut raw_tokens = tokenize_for_fts(query_text);
        if raw_tokens.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = HashSet::new();
        raw_tokens.retain(|t| seen.insert(t.clone()));
        let query_set: HashSet<String> = raw_tokens.iter().cloned().collect();
        raw_tokens.sort_by(|a, b| b.len().cmp(&a.len()));
        raw_tokens.truncate(20);

        let fts_query = raw_tokens
            .iter()
            .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" OR ");

        let mut stmt = self.conn.prepare(
            "SELECT card_id, deck_name, question, answer, tokens
             FROM cards_fts
             WHERE tokens MATCH ?1
             ORDER BY bm25(cards_fts)
             LIMIT 48",
        )?;
        let rows = stmt.query_map(params![fts_query], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;

        let mut scored: Vec<(usize, NeighborCard)> = Vec::new();
        for row in rows {
            let (cid, dname, q, ans, toks) = row?;
            if exclude_card_id == Some(cid.as_str()) {
                continue;
            }
            let overlap = toks
                .split_whitespace()
                .filter(|t| query_set.contains(*t))
                .count();
            if overlap == 0 {
                continue;
            }
            let excerpt: String = ans.chars().take(90).collect();
            scored.push((
                overlap,
                NeighborCard {
                    card_id: cid,
                    deck_name: dname,
                    question: q,
                    answer_excerpt: excerpt,
                },
            ));
        }
        scored.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(scored.into_iter().take(limit).map(|(_, c)| c).collect())
    }

    pub fn search_cards(&self, query: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let like_pat = format!("%{}%", escaped);
        let mut stmt = self.conn.prepare(
            "SELECT card_id, deck_id, deck_name, question, answer
             FROM cards_fts
             WHERE question LIKE ?1 ESCAPE '\\' OR answer LIKE ?1 ESCAPE '\\' OR hint LIKE ?1 ESCAPE '\\' OR deck_name LIKE ?1 ESCAPE '\\'
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![like_pat, limit as i64], |r| {
            let ans: String = r.get(4)?;
            let snippet: String = ans.chars().take(100).collect();
            Ok(SearchHit {
                card_id: r.get(0)?,
                deck_id: r.get(1)?,
                deck_name: r.get(2)?,
                question: r.get(3)?,
                answer_snippet: snippet,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_card_state(&self, card_id: &str) -> CoreResult<Option<CardScheduleState>> {
        self.conn
            .query_row(
                "SELECT card_id, due, stability, stability_fast, difficulty, scheduled_days, reps, lapses, state, last_review, anki_cid
                 FROM card_state WHERE card_id = ?1",
                params![card_id],
                |r| {
                    Ok(CardScheduleState {
                        card_id: r.get(0)?,
                        due: r.get(1)?,
                        stability: r.get(2)?,
                        stability_fast: r.get(3)?,
                        difficulty: r.get(4)?,
                        scheduled_days: r.get(5)?,
                        reps: r.get(6)?,
                        lapses: r.get(7)?,
                        state: r.get(8)?,
                        last_review: r.get(9)?,
                        anki_cid: r.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn get_all_card_states(&self) -> CoreResult<HashMap<String, CardScheduleState>> {
        let mut stmt = self.conn.prepare(
            "SELECT card_id, due, stability, stability_fast, difficulty, scheduled_days, reps, lapses, state, last_review, anki_cid
             FROM card_state",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CardScheduleState {
                card_id: r.get(0)?,
                due: r.get(1)?,
                stability: r.get(2)?,
                stability_fast: r.get(3)?,
                difficulty: r.get(4)?,
                scheduled_days: r.get(5)?,
                reps: r.get(6)?,
                lapses: r.get(7)?,
                state: r.get(8)?,
                last_review: r.get(9)?,
                anki_cid: r.get(10)?,
            })
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let s = row?;
            map.insert(s.card_id.clone(), s);
        }
        Ok(map)
    }

    pub fn has_anki_cid(&self, cid: i64) -> CoreResult<bool> {
        let found: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM card_state WHERE anki_cid = ?1 LIMIT 1",
                params![cid],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn upsert_card_state(&self, s: &CardScheduleState) -> CoreResult<()> {
        self.conn.execute(
            "INSERT INTO card_state (
                card_id, due, stability, stability_fast, difficulty, scheduled_days, reps, lapses, state, last_review, anki_cid
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(card_id) DO UPDATE SET
                due = excluded.due,
                stability = excluded.stability,
                stability_fast = excluded.stability_fast,
                difficulty = excluded.difficulty,
                scheduled_days = excluded.scheduled_days,
                reps = excluded.reps,
                lapses = excluded.lapses,
                state = excluded.state,
                last_review = excluded.last_review,
                anki_cid = COALESCE(excluded.anki_cid, card_state.anki_cid)",
            params![
                s.card_id,
                s.due,
                s.stability,
                s.stability_fast,
                s.difficulty,
                s.scheduled_days,
                s.reps,
                s.lapses,
                s.state,
                s.last_review,
                s.anki_cid,
            ],
        )?;
        Ok(())
    }

    fn ensure_card_seed_in_tx(&self, state: &CardScheduleState) -> CoreResult<()> {
        let seed_json = serde_json::to_string(state)?;
        self.conn.execute(
            "INSERT OR IGNORE INTO card_seeds (card_id, state_json, schema_version)
             VALUES (?1, ?2, 1)",
            params![state.card_id, seed_json],
        )?;
        Ok(())
    }

    pub fn upsert_card_states_batch(&self, states: &[CardScheduleState]) -> CoreResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<()> {
            for s in states {
                self.upsert_card_state(s)?;
                self.ensure_card_seed_in_tx(s)?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    /// Single-clock, single-transaction review commit (eliminates stale-read races and clock skew).
    pub fn review_card_atomic(
        &self,
        card_id: &str,
        rating: ReviewRating,
        duration_ms: i64,
    ) -> CoreResult<String> {
        let event_id = Uuid::now_v7().to_string();
        let dev_id = self.device_id()?;

        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<String> {
            let reviewed_at_us = Utc::now().timestamp_micros();
            let reviewed_at = DateTime::<Utc>::from_timestamp_micros(reviewed_at_us)
                .ok_or_else(|| CoreError::Validation("无效系统时钟".into()))?;
            let reviewed_at_rfc = reviewed_at.to_rfc3339();

            let current = self
                .get_card_state(card_id)?
                .unwrap_or_else(|| create_initial_schedule(card_id, reviewed_at));
            self.ensure_card_seed_in_tx(&current)?;

            let cfg = self.get_settings()?.fsrs_config();
            let next = apply_review(&current, rating, reviewed_at, &cfg);

            let prev_json = serde_json::to_string(&current)?;
            let next_json = serde_json::to_string(&next)?;

            self.upsert_card_state(&next)?;
            self.conn.execute(
                "INSERT INTO review_events
                 (event_id, device_id, card_id, rating, reviewed_at, reviewed_at_us, prev_state_json, next_state_json, duration_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    event_id,
                    dev_id,
                    card_id,
                    rating.as_str(),
                    reviewed_at_rfc,
                    reviewed_at_us,
                    prev_json,
                    next_json,
                    duration_ms.max(0),
                ],
            )?;
            Ok(event_id.clone())
        })();

        match res {
            Ok(id) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(id)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    fn get_card_seed_in_tx(&self, card_id: &str) -> CoreResult<CardScheduleState> {
        let seed_json: Option<String> = self
            .conn
            .query_row(
                "SELECT state_json FROM card_seeds WHERE card_id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(raw) = seed_json {
            let parsed: CardScheduleState = serde_json::from_str(&raw)?;
            return Ok(parsed);
        }
        // Fallback: earliest event's prev_state_json if seed row wasn't created yet
        let fallback: Option<String> = self
            .conn
            .query_row(
                "SELECT prev_state_json FROM review_events WHERE card_id = ?1 ORDER BY reviewed_at_us ASC, event_id ASC LIMIT 1",
                params![card_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(raw) = fallback {
            let parsed: CardScheduleState = serde_json::from_str(&raw)?;
            self.ensure_card_seed_in_tx(&parsed)?;
            return Ok(parsed);
        }
        Ok(self
            .get_card_state(card_id)?
            .unwrap_or_else(|| create_initial_schedule(card_id, Utc::now())))
    }

    fn list_active_events_for_card_in_tx(&self, card_id: &str) -> CoreResult<Vec<ReviewEventRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT e.event_id, e.device_id, e.card_id, e.rating, e.reviewed_at, e.reviewed_at_us, e.prev_state_json, e.next_state_json, e.duration_ms, e.synced_at
             FROM review_events e
             WHERE e.card_id = ?1
               AND NOT EXISTS (SELECT 1 FROM review_undos u WHERE u.target_event_id = e.event_id)
             ORDER BY e.reviewed_at_us ASC, e.event_id ASC",
        )?;
        let rows = stmt.query_map(params![card_id], |r| {
            let rfc: String = r.get(4)?;
            let us: i64 = r.get(5)?;
            Ok(ReviewEventRecord {
                event_id: r.get(0)?,
                device_id: r.get(1)?,
                card_id: r.get(2)?,
                rating: r.get(3)?,
                reviewed_at_us: if us > 0 { us } else { parse_reviewed_at_us(&rfc) },
                reviewed_at: rfc,
                prev_state_json: r.get(6)?,
                next_state_json: r.get(7)?,
                duration_ms: r.get(8)?,
                synced_at: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn replay_card_in_tx(&self, card_id: &str, cfg: &crate::models::FsrsConfig) -> CoreResult<CardScheduleState> {
        let seed = self.get_card_seed_in_tx(card_id)?;
        let active = self.list_active_events_for_card_in_tx(card_id)?;
        let replayed = replay_card_events(card_id, &seed, &active, cfg)?;
        self.upsert_card_state(&replayed)?;
        Ok(replayed)
    }

    fn replay_all_reviewed_cards_in_tx(&self, cfg: &crate::models::FsrsConfig) -> CoreResult<usize> {
        let card_ids: Vec<String> = {
            let mut stmt = self.conn.prepare(
                "SELECT DISTINCT card_id FROM review_events
                 UNION
                 SELECT card_id FROM card_seeds",
            )?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut count = 0usize;
        for cid in card_ids {
            self.replay_card_in_tx(&cid, cfg)?;
            count += 1;
        }
        Ok(count)
    }

    /// Sync-safe immutable undo: appends a `review_undos` tombstone for the latest non-undone event
    /// authored by THIS device, then replays the card cleanly in the same `BEGIN IMMEDIATE` tx.
    pub fn undo_last_review(&self) -> CoreResult<Option<(String, CardScheduleState)>> {
        let dev_id = self.device_id()?;
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<Option<(String, CardScheduleState)>> {
            let target: Option<(String, String)> = self
                .conn
                .query_row(
                    "SELECT e.event_id, e.card_id
                     FROM review_events e
                     WHERE e.device_id = ?1
                       AND NOT EXISTS (SELECT 1 FROM review_undos u WHERE u.target_event_id = e.event_id)
                     ORDER BY e.reviewed_at_us DESC, e.event_id DESC
                     LIMIT 1",
                    params![dev_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((target_event_id, card_id)) = target else {
                return Ok(None);
            };

            let undo_id = Uuid::now_v7().to_string();
            let now = Utc::now().to_rfc3339();
            self.conn.execute(
                "INSERT INTO review_undos (undo_id, target_event_id, device_id, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![undo_id, target_event_id, dev_id, now],
            )?;

            let cfg = self.get_settings()?.fsrs_config();
            let replayed = self.replay_card_in_tx(&card_id, &cfg)?;
            Ok(Some((card_id, replayed)))
        })();

        match res {
            Ok(v) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn get_today_stats(&self) -> CoreResult<(i64, Option<f64>, i64)> {
        let local_today = Local::now().date_naive().and_hms_opt(0, 0, 0).unwrap();
        let start_utc = local_today
            .and_local_timezone(Local)
            .single()
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(Utc::now);
        let start_us = start_utc.timestamp_micros();

        let reviewed_today: i64 = self.conn.query_row(
            "SELECT count(*) FROM review_events e
             WHERE e.reviewed_at_us >= ?1
               AND NOT EXISTS (SELECT 1 FROM review_undos u WHERE u.target_event_id = e.event_id)",
            params![start_us],
            |r| r.get(0),
        )?;

        let pending_events: i64 = self.conn.query_row(
            "SELECT count(*) FROM review_events WHERE synced_at IS NULL",
            [],
            |r| r.get(0),
        )?;
        let pending_undos: i64 = self.conn.query_row(
            "SELECT count(*) FROM review_undos WHERE synced_at IS NULL",
            [],
            |r| r.get(0),
        )?;

        let mut stmt = self.conn.prepare(
            "SELECT e.rating FROM review_events e
             WHERE NOT EXISTS (SELECT 1 FROM review_undos u WHERE u.target_event_id = e.event_id)
             ORDER BY e.reviewed_at_us DESC, e.event_id DESC LIMIT 200",
        )?;
        let ratings: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;

        let retention = if ratings.is_empty() {
            None
        } else {
            let passed = ratings.iter().filter(|r| r.as_str() != "again").count();
            Some(((passed as f64 / ratings.len() as f64) * 1000.0).round() / 10.0)
        };

        Ok((reviewed_today, retention, pending_events + pending_undos))
    }

    pub fn add_mistake_note(&self, card_id: &str, note: &str) -> CoreResult<MistakeNote> {
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO mistake_notes (card_id, note, created_at) VALUES (?1, ?2, ?3)",
            params![card_id, note.trim(), now],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(MistakeNote {
            id,
            card_id: card_id.to_string(),
            note: note.trim().to_string(),
            created_at: now,
        })
    }

    pub fn get_mistake_notes_map(&self) -> CoreResult<HashMap<String, Vec<MistakeNote>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, card_id, note, created_at FROM mistake_notes ORDER BY id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(MistakeNote {
                id: r.get(0)?,
                card_id: r.get(1)?,
                note: r.get(2)?,
                created_at: r.get(3)?,
            })
        })?;
        let mut map: HashMap<String, Vec<MistakeNote>> = HashMap::new();
        for row in rows {
            let n = row?;
            map.entry(n.card_id.clone()).or_default().push(n);
        }
        Ok(map)
    }

    pub fn insert_drafts(&self, drafts: &[DraftCard]) -> CoreResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<()> {
            let mut stmt = self.conn.prepare(
                "INSERT OR REPLACE INTO draft_cards
                 (id, deck_id, question, answer, hint, source, duplicate_of_id, duplicate_reason, status, created_at, run_id, profile, rationale, lint_notes_json, kind, raw_cloze, depends_json, stamped_at, volatile)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            )?;
            for d in drafts {
                let notes_json = serde_json::to_string(&d.lint_notes)?;
                let deps_json = serde_json::to_string(&d.depends_on_drafts)?;
                let kind_str = match d.kind {
                    crate::models::CardKind::Cloze => "cloze",
                    crate::models::CardKind::Qa => "qa",
                };
                stmt.execute(params![
                    d.id,
                    d.deck_id,
                    d.question,
                    d.answer,
                    d.hint,
                    d.source,
                    d.duplicate_of_id,
                    d.duplicate_reason,
                    d.status,
                    d.created_at,
                    d.run_id,
                    d.profile,
                    d.rationale,
                    notes_json,
                    kind_str,
                    d.raw_cloze,
                    deps_json,
                    d.stamped_at,
                    if d.volatile { 1i64 } else { 0i64 },
                ])?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn list_pending_drafts(&self) -> CoreResult<Vec<DraftCard>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, deck_id, question, answer, hint, source, duplicate_of_id, duplicate_reason, status, created_at, run_id, profile, rationale, lint_notes_json, kind, raw_cloze, depends_json, stamped_at, volatile
             FROM draft_cards WHERE status = 'pending' ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let notes_raw: String = r.get(13)?;
            let lint_notes: Vec<LintIssue> = serde_json::from_str(&notes_raw).unwrap_or_default();
            let kind_str: String = r.get(14)?;
            let kind = if kind_str == "cloze" {
                crate::models::CardKind::Cloze
            } else {
                crate::models::CardKind::Qa
            };
            let deps_raw: String = r.get(16)?;
            let depends_on_drafts: Vec<String> = serde_json::from_str(&deps_raw).unwrap_or_default();
            let volatile_int: i64 = r.get(18)?;
            Ok(DraftCard {
                id: r.get(0)?,
                deck_id: r.get(1)?,
                kind,
                raw_cloze: r.get(15)?,
                question: r.get(2)?,
                answer: r.get(3)?,
                hint: r.get(4)?,
                source: r.get(5)?,
                duplicate_of_id: r.get(6)?,
                duplicate_reason: r.get(7)?,
                status: r.get(8)?,
                created_at: r.get(9)?,
                run_id: r.get(10)?,
                profile: r.get(11)?,
                rationale: r.get(12)?,
                lint_notes,
                depends_on_drafts,
                stamped_at: r.get(17)?,
                volatile: volatile_int != 0,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_draft(&self, id: &str) -> CoreResult<Option<DraftCard>> {
        self.conn
            .query_row(
                "SELECT id, deck_id, question, answer, hint, source, duplicate_of_id, duplicate_reason, status, created_at, run_id, profile, rationale, lint_notes_json, kind, raw_cloze, depends_json, stamped_at, volatile
                 FROM draft_cards WHERE id = ?1",
                params![id],
                |r| {
                    let notes_raw: String = r.get(13)?;
                    let lint_notes: Vec<LintIssue> =
                        serde_json::from_str(&notes_raw).unwrap_or_default();
                    let kind_str: String = r.get(14)?;
                    let kind = if kind_str == "cloze" {
                        crate::models::CardKind::Cloze
                    } else {
                        crate::models::CardKind::Qa
                    };
                    let deps_raw: String = r.get(16)?;
                    let depends_on_drafts: Vec<String> =
                        serde_json::from_str(&deps_raw).unwrap_or_default();
                    let volatile_int: i64 = r.get(18)?;
                    Ok(DraftCard {
                        id: r.get(0)?,
                        deck_id: r.get(1)?,
                        kind,
                        raw_cloze: r.get(15)?,
                        question: r.get(2)?,
                        answer: r.get(3)?,
                        hint: r.get(4)?,
                        source: r.get(5)?,
                        duplicate_of_id: r.get(6)?,
                        duplicate_reason: r.get(7)?,
                        status: r.get(8)?,
                        created_at: r.get(9)?,
                        run_id: r.get(10)?,
                        profile: r.get(11)?,
                        rationale: r.get(12)?,
                        lint_notes,
                        depends_on_drafts,
                        stamped_at: r.get(17)?,
                        volatile: volatile_int != 0,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    /// Atomic idempotency guard: transitions draft `pending -> accepting` in one SQLite update.
    pub fn claim_pending_draft(&self, id: &str) -> CoreResult<Option<DraftCard>> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<Option<DraftCard>> {
            let changed = self.conn.execute(
                "UPDATE draft_cards SET status = 'accepting' WHERE id = ?1 AND status = 'pending'",
                params![id],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            self.get_draft(id)
        })();
        match res {
            Ok(v) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn update_draft_status(&self, id: &str, status: &str) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE draft_cards SET status = ?1 WHERE id = ?2",
            params![status, id],
        )?;
        Ok(())
    }

    pub fn mark_draft_accepted(&self, id: &str, card_id: &str) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE draft_cards SET status = 'accepted', accepted_card_id = ?1 WHERE id = ?2",
            params![card_id, id],
        )?;
        Ok(())
    }

    /// Resolves draft IDs (e.g. `d_xxx`) into real accepted card IDs (`c_xxx`), keeping direct `c_xxx` IDs intact.
    pub fn resolve_draft_depends(&self, dep_ids: &[String]) -> CoreResult<Vec<String>> {
        let mut resolved = Vec::new();
        for dep in dep_ids {
            let trimmed = dep.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with("c_") {
                resolved.push(trimmed.to_string());
                continue;
            }
            let mapped: Option<String> = self
                .conn
                .query_row(
                    "SELECT accepted_card_id FROM draft_cards WHERE id = ?1 AND accepted_card_id IS NOT NULL",
                    params![trimmed],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(cid) = mapped {
                if !resolved.contains(&cid) {
                    resolved.push(cid);
                }
            }
        }
        Ok(resolved)
    }

    fn get_kv(&self) -> CoreResult<HashMap<String, String>> {
        let mut stmt = self.conn.prepare("SELECT key, value FROM settings")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, v) = row?;
            map.insert(k, v);
        }
        Ok(map)
    }

    pub fn get_setting_kv(&self, key: &str) -> CoreResult<Option<String>> {
        self.conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn set_setting_kv(&self, key: &str, value: &str) -> CoreResult<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn delete_setting_kv(&self, key: &str) -> CoreResult<()> {
        self.conn
            .execute("DELETE FROM settings WHERE key = ?1", params![key])?;
        Ok(())
    }

    fn bump_fsrs_pref_clock_in_tx(&self) -> CoreResult<i64> {
        let kv = self.get_kv()?;
        let local_clock = kv
            .get("prefFsrsEditClock")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let observed_clock = kv
            .get("prefFsrsObservedClock")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let next_clock = local_clock.max(observed_clock) + 1;
        let dev_id = self.device_id()?;
        self.set_setting_kv("prefFsrsEditClock", &next_clock.to_string())?;
        self.set_setting_kv("prefFsrsObservedClock", &next_clock.to_string())?;
        self.set_setting_kv("prefFsrsEditDevice", &dev_id)?;
        self.set_setting_kv("prefFsrsDirtyClock", &next_clock.to_string())?;
        Ok(next_clock)
    }

    pub fn save_fsrs_report(&self, report: &FsrsOptimizationReport) -> CoreResult<usize> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<usize> {
            self.set_setting_kv("fsrsParameters", &serde_json::to_string(&report.parameters)?)?;
            self.set_setting_kv("fsrsReport", &serde_json::to_string(report)?)?;
            self.bump_fsrs_pref_clock_in_tx()?;
            let cfg = self.get_settings()?.fsrs_config();
            self.replay_all_reviewed_cards_in_tx(&cfg)
        })();
        match res {
            Ok(n) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(n)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn reset_fsrs_parameters(&self) -> CoreResult<usize> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<usize> {
            self.delete_setting_kv("fsrsParameters")?;
            self.delete_setting_kv("fsrsReport")?;
            self.bump_fsrs_pref_clock_in_tx()?;
            let cfg = self.get_settings()?.fsrs_config();
            self.replay_all_reviewed_cards_in_tx(&cfg)
        })();
        match res {
            Ok(n) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(n)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn get_dirty_fsrs_preference(&self) -> CoreResult<Option<SyncPreferenceItem>> {
        let kv = self.get_kv()?;
        let dirty_clock: i64 = kv
            .get("prefFsrsDirtyClock")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if dirty_clock <= 0 {
            return Ok(None);
        }
        let s = self.get_settings()?;
        let dev_id = kv
            .get("prefFsrsEditDevice")
            .cloned()
            .filter(|v| !v.is_empty())
            .unwrap_or(s.device_id.clone());
        let value = serde_json::json!({
            "parameters": if s.fsrs_parameters.is_empty() { serde_json::Value::Null } else { serde_json::to_value(&s.fsrs_parameters)? },
            "desiredRetention": s.desired_retention,
            "enableFuzz": s.enable_fuzz,
            "report": s.fsrs_report,
        });
        Ok(Some(SyncPreferenceItem {
            key: "fsrsConfig".into(),
            value,
            edit_clock: dirty_clock,
            device_id: dev_id,
        }))
    }

    pub fn ack_fsrs_preference_clock(&self, acked_clock: i64) -> CoreResult<()> {
        let kv = self.get_kv()?;
        let current_dirty: i64 = kv
            .get("prefFsrsDirtyClock")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        // Only clear dirty flag if no newer local edit happened while push was in flight
        if current_dirty > 0 && current_dirty <= acked_clock {
            self.delete_setting_kv("prefFsrsDirtyClock")?;
        }
        Ok(())
    }

    pub fn anki_revlog_history_count(&self) -> CoreResult<usize> {
        let count: i64 = self.conn.query_row(
            "SELECT count(*) FROM anki_revlog_history WHERE present = 1",
            [],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn import_anki_revlog_history(
        &self,
        rows: &[AnkiRevlogHistoryRow],
    ) -> CoreResult<usize> {
        if rows.is_empty() {
            return Ok(0);
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<usize> {
            let mut stmt = self.conn.prepare(
                "INSERT INTO anki_revlog_history
                 (source_id, revlog_id_ms, anki_cid, usn, ease, ivl, last_ivl, factor, time_ms, kind, present)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1)
                 ON CONFLICT(source_id, revlog_id_ms) DO NOTHING",
            )?;
            let mut inserted = 0usize;
            for r in rows {
                let changed = stmt.execute(params![
                    r.source_id,
                    r.revlog_id_ms,
                    r.anki_cid,
                    r.usn,
                    r.ease,
                    r.ivl,
                    r.last_ivl,
                    r.factor,
                    r.time_ms.max(0),
                    r.kind,
                ])?;
                if changed > 0 {
                    inserted += 1;
                }
            }
            Ok(inserted)
        })();
        match res {
            Ok(n) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(n)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn list_anki_revlog_history(&self) -> CoreResult<Vec<AnkiRevlogHistoryRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT source_id, revlog_id_ms, anki_cid, usn, ease, ivl, last_ivl, factor, time_ms, kind
             FROM anki_revlog_history
             WHERE present = 1
             ORDER BY revlog_id_ms ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AnkiRevlogHistoryRow {
                source_id: r.get(0)?,
                revlog_id_ms: r.get(1)?,
                anki_cid: r.get(2)?,
                usn: r.get(3)?,
                ease: r.get(4)?,
                ivl: r.get(5)?,
                last_ivl: r.get(6)?,
                factor: r.get(7)?,
                time_ms: r.get(8)?,
                kind: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_active_review_events(&self) -> CoreResult<Vec<ReviewEventRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT e.event_id, e.device_id, e.card_id, e.rating, e.reviewed_at, e.reviewed_at_us, e.prev_state_json, e.next_state_json, e.duration_ms, e.synced_at
             FROM review_events e
             WHERE NOT EXISTS (SELECT 1 FROM review_undos u WHERE u.target_event_id = e.event_id)
             ORDER BY e.reviewed_at_us ASC, e.event_id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let rfc: String = r.get(4)?;
            let us: i64 = r.get(5)?;
            Ok(ReviewEventRecord {
                event_id: r.get(0)?,
                device_id: r.get(1)?,
                card_id: r.get(2)?,
                rating: r.get(3)?,
                reviewed_at_us: if us > 0 { us } else { parse_reviewed_at_us(&rfc) },
                reviewed_at: rfc,
                prev_state_json: r.get(6)?,
                next_state_json: r.get(7)?,
                duration_ms: r.get(8)?,
                synced_at: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_unsynced_seeds(&self) -> CoreResult<Vec<CardSeedRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT card_id, state_json, schema_version
             FROM card_seeds
             WHERE synced_at IS NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CardSeedRecord {
                card_id: r.get(0)?,
                state_json: r.get(1)?,
                schema_version: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_unsynced_review_events(&self, limit: usize) -> CoreResult<Vec<ReviewEventRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT event_id, device_id, card_id, rating, reviewed_at, reviewed_at_us, prev_state_json, next_state_json, duration_ms, synced_at
             FROM review_events
             WHERE synced_at IS NULL
             ORDER BY reviewed_at_us ASC, event_id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            let rfc: String = r.get(4)?;
            let us: i64 = r.get(5)?;
            Ok(ReviewEventRecord {
                event_id: r.get(0)?,
                device_id: r.get(1)?,
                card_id: r.get(2)?,
                rating: r.get(3)?,
                reviewed_at_us: if us > 0 { us } else { parse_reviewed_at_us(&rfc) },
                reviewed_at: rfc,
                prev_state_json: r.get(6)?,
                next_state_json: r.get(7)?,
                duration_ms: r.get(8)?,
                synced_at: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_unsynced_review_undos(&self, limit: usize) -> CoreResult<Vec<ReviewUndoRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT undo_id, target_event_id, device_id, created_at, synced_at
             FROM review_undos
             WHERE synced_at IS NULL
             ORDER BY created_at ASC, undo_id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(ReviewUndoRecord {
                undo_id: r.get(0)?,
                target_event_id: r.get(1)?,
                device_id: r.get(2)?,
                created_at: r.get(3)?,
                synced_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn mark_push_acked(
        &self,
        seed_ids: &[String],
        event_ids: &[String],
        undo_ids: &[String],
        acked_pref_clocks: &[(String, i64)],
        synced_at: &str,
    ) -> CoreResult<()> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<()> {
            if !seed_ids.is_empty() {
                let mut stmt = self
                    .conn
                    .prepare("UPDATE card_seeds SET synced_at = ?1 WHERE card_id = ?2")?;
                for id in seed_ids {
                    stmt.execute(params![synced_at, id])?;
                }
            }
            if !event_ids.is_empty() {
                let mut stmt = self
                    .conn
                    .prepare("UPDATE review_events SET synced_at = ?1 WHERE event_id = ?2")?;
                for id in event_ids {
                    stmt.execute(params![synced_at, id])?;
                }
            }
            if !undo_ids.is_empty() {
                let mut stmt = self
                    .conn
                    .prepare("UPDATE review_undos SET synced_at = ?1 WHERE undo_id = ?2")?;
                for id in undo_ids {
                    stmt.execute(params![synced_at, id])?;
                }
            }
            for (k, clk) in acked_pref_clocks {
                if k == "fsrsConfig" {
                    self.ack_fsrs_preference_clock(*clk)?;
                }
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn get_sync_deck_baselines(&self) -> CoreResult<HashMap<String, DeckSyncBaseline>> {
        let mut stmt = self.conn.prepare(
            "SELECT deck_id, last_synced_hash, last_synced_seq, deleted FROM sync_deck_state",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(DeckSyncBaseline {
                deck_id: r.get(0)?,
                last_synced_hash: r.get(1)?,
                last_synced_seq: r.get(2)?,
                deleted: r.get::<_, i64>(3)? != 0,
            })
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let b = row?;
            map.insert(b.deck_id.clone(), b);
        }
        Ok(map)
    }

    pub fn set_sync_deck_baseline(
        &self,
        deck_id: &str,
        hash: Option<&str>,
        seq: i64,
        deleted: bool,
        updated_at: &str,
    ) -> CoreResult<()> {
        self.conn.execute(
            "INSERT INTO sync_deck_state (deck_id, last_synced_hash, last_synced_seq, deleted, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(deck_id) DO UPDATE SET
               last_synced_hash = excluded.last_synced_hash,
               last_synced_seq = excluded.last_synced_seq,
               deleted = excluded.deleted,
               updated_at = excluded.updated_at",
            params![deck_id, hash, seq, if deleted { 1 } else { 0 }, updated_at],
        )?;
        Ok(())
    }

    /// Ensure workspace sync state is bound to `(server_url, account_id, sync_epoch)`.
    /// If the user switched sync server/account or server epoch rotated, reset cursor & sync watermarks cleanly.
    pub fn ensure_sync_identity(
        &self,
        server_url: &str,
        account_id: &str,
        sync_epoch: &str,
    ) -> CoreResult<bool> {
        let identity = format!("{}|{}|{}", server_url, account_id, sync_epoch);
        let prev = self.get_kv()?.get("syncIdentity").cloned();
        if prev.as_deref() == Some(identity.as_str()) {
            return Ok(false);
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<()> {
            self.set_setting_kv("syncIdentity", &identity)?;
            self.set_setting_kv("lastSyncSeq", "0")?;
            self.conn.execute("DELETE FROM sync_deck_state", [])?;
            self.conn.execute("UPDATE card_seeds SET synced_at = NULL", [])?;
            self.conn.execute("UPDATE review_events SET synced_at = NULL", [])?;
            self.conn.execute("UPDATE review_undos SET synced_at = NULL", [])?;
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(true)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    /// Atomically applies one paginated pull page inside a SINGLE `BEGIN IMMEDIATE` transaction:
    /// preferences (logical clock LWW) + seeds + review_events + review_undos + deterministic replay + cursor advance.
    /// Returns `(replayed_cards, deck_changes_to_apply_to_disk)`.
    pub fn apply_pull_page_atomic(
        &self,
        changes: &[SyncChange],
        next_seq: i64,
        synced_at: &str,
    ) -> CoreResult<(usize, Vec<RemoteDeckChange>)> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> CoreResult<(usize, Vec<RemoteDeckChange>)> {
            let mut affected_cards: HashSet<String> = HashSet::new();
            let mut pref_changed = false;
            let mut deck_changes: Vec<RemoteDeckChange> = Vec::new();

            for ch in changes {
                match ch.kind.as_str() {
                    "card_seed" => {
                        let seed: CardSeedRecord = serde_json::from_value(ch.payload.clone())?;
                        let inserted = self.conn.execute(
                            "INSERT OR IGNORE INTO card_seeds (card_id, state_json, schema_version, synced_at)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![seed.card_id, seed.state_json, seed.schema_version, synced_at],
                        )?;
                        if inserted > 0 {
                            affected_cards.insert(seed.card_id);
                        }
                    }
                    "review" => {
                        let ev: ReviewEventRecord = serde_json::from_value(ch.payload.clone())?;
                        let us = if ev.reviewed_at_us > 0 {
                            ev.reviewed_at_us
                        } else {
                            parse_reviewed_at_us(&ev.reviewed_at)
                        };
                        let inserted = self.conn.execute(
                            "INSERT OR IGNORE INTO review_events
                             (event_id, device_id, card_id, rating, reviewed_at, reviewed_at_us, prev_state_json, next_state_json, duration_ms, synced_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                            params![
                                ev.event_id,
                                ev.device_id,
                                ev.card_id,
                                ev.rating,
                                ev.reviewed_at,
                                us,
                                ev.prev_state_json,
                                ev.next_state_json,
                                ev.duration_ms,
                                synced_at,
                            ],
                        )?;
                        if inserted > 0 {
                            affected_cards.insert(ev.card_id);
                        }
                    }
                    "review_undo" => {
                        let u: ReviewUndoRecord = serde_json::from_value(ch.payload.clone())?;
                        let inserted = self.conn.execute(
                            "INSERT OR IGNORE INTO review_undos (undo_id, target_event_id, device_id, created_at, synced_at)
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![u.undo_id, u.target_event_id, u.device_id, u.created_at, synced_at],
                        )?;
                        if inserted > 0 {
                            let target_card: Option<String> = self
                                .conn
                                .query_row(
                                    "SELECT card_id FROM review_events WHERE event_id = ?1",
                                    params![u.target_event_id],
                                    |r| r.get(0),
                                )
                                .optional()?;
                            if let Some(cid) = target_card {
                                affected_cards.insert(cid);
                            }
                        }
                    }
                    "preference" => {
                        let pref: SyncPreferenceItem = serde_json::from_value(ch.payload.clone())?;
                        if pref.key == "fsrsConfig" {
                            let kv = self.get_kv()?;
                            let cur_clock = kv
                                .get("prefFsrsEditClock")
                                .and_then(|v| v.parse::<i64>().ok())
                                .unwrap_or(0);
                            let cur_dev = kv.get("prefFsrsEditDevice").cloned().unwrap_or_default();
                            let observed = kv
                                .get("prefFsrsObservedClock")
                                .and_then(|v| v.parse::<i64>().ok())
                                .unwrap_or(0);
                            if pref.edit_clock > observed {
                                self.set_setting_kv(
                                    "prefFsrsObservedClock",
                                    &pref.edit_clock.to_string(),
                                )?;
                            }
                            if (pref.edit_clock, pref.device_id.as_str())
                                > (cur_clock, cur_dev.as_str())
                            {
                                // Apply atomic FSRS preference bundle
                                if let Some(obj) = pref.value.as_object() {
                                    if let Some(p_val) = obj.get("parameters") {
                                        if p_val.is_null() {
                                            self.delete_setting_kv("fsrsParameters")?;
                                        } else if let Ok(vec) =
                                            serde_json::from_value::<Vec<f32>>(p_val.clone())
                                        {
                                            if !vec.is_empty() && vec.iter().all(|v| v.is_finite())
                                            {
                                                self.set_setting_kv(
                                                    "fsrsParameters",
                                                    &serde_json::to_string(&vec)?,
                                                )?;
                                            }
                                        }
                                    }
                                    if let Some(r_val) = obj.get("report") {
                                        if r_val.is_null() {
                                            self.delete_setting_kv("fsrsReport")?;
                                        } else if serde_json::from_value::<FsrsOptimizationReport>(
                                            r_val.clone(),
                                        )
                                        .is_ok()
                                        {
                                            self.set_setting_kv(
                                                "fsrsReport",
                                                &serde_json::to_string(r_val)?,
                                            )?;
                                        }
                                    }
                                    if let Some(dr) =
                                        obj.get("desiredRetention").and_then(|v| v.as_f64())
                                    {
                                        self.set_setting_kv(
                                            "desiredRetention",
                                            &format!("{:.3}", (dr as f32).clamp(0.75, 0.97)),
                                        )?;
                                    }
                                    if let Some(ef) =
                                        obj.get("enableFuzz").and_then(|v| v.as_bool())
                                    {
                                        self.set_setting_kv(
                                            "enableFuzz",
                                            if ef { "true" } else { "false" },
                                        )?;
                                    }
                                }
                                self.set_setting_kv(
                                    "prefFsrsEditClock",
                                    &pref.edit_clock.to_string(),
                                )?;
                                self.set_setting_kv("prefFsrsEditDevice", &pref.device_id)?;
                                self.delete_setting_kv("prefFsrsDirtyClock")?;
                                pref_changed = true;
                            }
                        }
                    }
                    "deck" => {
                        let deck_id = ch
                            .payload
                            .get("deckId")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&ch.entity_id)
                            .to_string();
                        let deleted = ch
                            .payload
                            .get("deleted")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let content = ch
                            .payload
                            .get("content")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                        let content_sha256 = ch
                            .payload
                            .get("contentSha256")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                        let updated_at = ch
                            .payload
                            .get("updatedAt")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&ch.created_at)
                            .to_string();
                        deck_changes.push(RemoteDeckChange {
                            deck_id,
                            seq: ch.seq,
                            content,
                            content_sha256,
                            deleted,
                            updated_at,
                        });
                    }
                    _ => {}
                }
            }

            let cfg = self.get_settings()?.fsrs_config();
            let replayed = if pref_changed {
                self.replay_all_reviewed_cards_in_tx(&cfg)?
            } else {
                let mut n = 0usize;
                for cid in affected_cards {
                    self.replay_card_in_tx(&cid, &cfg)?;
                    n += 1;
                }
                n
            };

            self.set_setting_kv("lastSyncSeq", &next_seq.to_string())?;
            self.set_setting_kv("lastSyncAt", synced_at)?;
            Ok((replayed, deck_changes))
        })();

        match res {
            Ok(v) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn get_settings(&self) -> CoreResult<AppSettingsInternal> {
        let mut kv = self.get_kv()?;
        if IS_TRIAL && !LOCAL_PREVIEW && !kv.contains_key("kimiApiKeyFallback") && keychain_get().is_none() {
            kv.extend(installed_ai_settings());
        }
        let (api_key, key_storage) = if LOCAL_PREVIEW {
            (String::new(), "本地预览".to_string())
        } else if let Some(kc) = keychain_get() {
            (kc, "系统钥匙串 (Keychain)".to_string())
        } else if let Some(db_key) = kv.get("kimiApiKeyFallback").filter(|s| !s.trim().is_empty()) {
            (db_key.clone(), "本机数据库".to_string())
        } else if let Ok(env_key) = std::env::var("KIMI_API_KEY") {
            if !env_key.trim().is_empty() {
                (env_key, "环境变量".to_string())
            } else {
                (String::new(), "系统钥匙串 (Keychain)".to_string())
            }
        } else {
            (String::new(), "系统钥匙串 (Keychain)".to_string())
        };

        let sync_token = if let Ok(env_tok) = std::env::var("AGENT_ANKI_SYNC_TOKEN") {
            if !env_tok.trim().is_empty() {
                env_tok.trim().to_string()
            } else if let Some(db_tok) = kv.get("syncTokenFallback").filter(|s| !s.trim().is_empty()) {
                db_tok.clone()
            } else {
                keychain_get_user(KEYRING_SYNC_USER).unwrap_or_default()
            }
        } else if let Some(db_tok) = kv.get("syncTokenFallback").filter(|s| !s.trim().is_empty()) {
            db_tok.clone()
        } else {
            keychain_get_user(KEYRING_SYNC_USER).unwrap_or_default()
        };

        let detected_anki = default_anki_path();
        let default_anki = if Path::new(&detected_anki).exists() {
            detected_anki
        } else {
            String::new()
        };

        let fsrs_parameters: Vec<f32> = kv
            .get("fsrsParameters")
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let fsrs_report: Option<FsrsOptimizationReport> = kv
            .get("fsrsReport")
            .and_then(|s| serde_json::from_str(s).ok());
        let desired_retention: f32 = kv
            .get("desiredRetention")
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(0.90)
            .clamp(0.75, 0.97);
        let enable_fuzz = kv.get("enableFuzz").map(|v| v == "true").unwrap_or(true);
        let sync_server_url = kv
            .get("syncServerUrl")
            .cloned()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("AGENT_ANKI_SYNC_URL").ok())
            .unwrap_or_default();
        let last_sync_at = kv.get("lastSyncAt").cloned().filter(|s| !s.is_empty());
        let last_sync_seq = kv
            .get("lastSyncSeq")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let device_id = self.device_id()?;
        let anki_connect_enabled = kv
            .get("ankiConnectEnabled")
            .map(|v| v == "true")
            .unwrap_or(false);
        let anki_connect_port = kv
            .get("ankiConnectPort")
            .and_then(|v| v.parse::<u16>().ok())
            .filter(|&p| p >= 1024)
            .unwrap_or(8767);
        let anki_connect_api_key = kv.get("ankiConnectApiKey").cloned().unwrap_or_default();
        let anki_connect_origins = kv
            .get("ankiConnectOrigins")
            .cloned()
            .unwrap_or_else(|| "http://localhost,http://127.0.0.1".into());

        Ok(AppSettingsInternal {
            kimi_api_key: api_key,
            kimi_base_url: kv
                .get("kimiBaseUrl")
                .cloned()
                .unwrap_or_else(|| "https://api.kimi.com/coding/v1".into()),
            kimi_model: kv
                .get("kimiModel")
                .cloned()
                .unwrap_or_else(|| "kimi-for-coding".into()),
            pass_fail_mode: kv.get("passFailMode").map(|v| v == "true").unwrap_or(true),
            serif_questions: kv.get("serifQuestions").map(|v| v == "true").unwrap_or(false),
            leech_threshold: kv
                .get("leechThreshold")
                .and_then(|v| v.parse().ok())
                .unwrap_or(2),
            anki_collection_path: kv
                .get("ankiCollectionPath")
                .cloned()
                .unwrap_or(default_anki),
            key_storage,
            desired_retention,
            enable_fuzz,
            fsrs_parameters,
            fsrs_report,
            sync_server_url,
            sync_token,
            last_sync_at,
            last_sync_seq,
            device_id,
            anki_connect_enabled,
            anki_connect_port,
            anki_connect_api_key,
            anki_connect_origins,
        })
    }

    pub fn get_plugin_approvals(&self) -> CoreResult<HashMap<String, String>> {
        let kv = self.get_kv()?;
        Ok(kv
            .get("pluginApprovals")
            .and_then(|s| serde_json::from_str::<HashMap<String, String>>(s).ok())
            .unwrap_or_default())
    }

    pub fn set_plugin_approval(&self, plugin_id: &str, sha256: Option<&str>) -> CoreResult<()> {
        let mut map = self.get_plugin_approvals()?;
        match sha256 {
            Some(h) => {
                map.insert(plugin_id.to_string(), h.to_string());
            }
            None => {
                map.remove(plugin_id);
            }
        }
        self.set_setting_kv("pluginApprovals", &serde_json::to_string(&map)?)?;
        Ok(())
    }

    pub fn get_or_create_bridge_note_id(&self, card_id: &str) -> CoreResult<i64> {
        if let Some(id) = self
            .conn
            .query_row(
                "SELECT note_id FROM bridge_note_ids WHERE card_id = ?1",
                params![card_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            return Ok(1_700_000_000_000 + id);
        }
        self.conn.execute(
            "INSERT OR IGNORE INTO bridge_note_ids (card_id) VALUES (?1)",
            params![card_id],
        )?;
        let id: i64 = self.conn.query_row(
            "SELECT note_id FROM bridge_note_ids WHERE card_id = ?1",
            params![card_id],
            |r| r.get(0),
        )?;
        Ok(1_700_000_000_000 + id)
    }

    pub fn save_settings(&self, patch: &SettingsPatch) -> CoreResult<AppSettingsInternal> {
        let mut fsrs_pref_touched = false;

        if let Some(ref key) = patch.kimi_api_key {
            let trimmed = key.trim();
            if trimmed != "__KEEP__" {
                if keychain_set(trimmed) {
                    let _ = self.delete_setting_kv("kimiApiKeyFallback");
                } else {
                    self.set_setting_kv("kimiApiKeyFallback", trimmed)?;
                }
            }
        }
        if let Some(ref u) = patch.kimi_base_url {
            self.set_setting_kv("kimiBaseUrl", u.trim())?;
        }
        if let Some(ref m) = patch.kimi_model {
            self.set_setting_kv("kimiModel", m.trim())?;
        }
        if let Some(pf) = patch.pass_fail_mode {
            self.set_setting_kv("passFailMode", if pf { "true" } else { "false" })?;
        }
        if let Some(sf) = patch.serif_questions {
            self.set_setting_kv("serifQuestions", if sf { "true" } else { "false" })?;
        }
        if let Some(lt) = patch.leech_threshold {
            self.set_setting_kv("leechThreshold", &lt.clamp(1, 20).to_string())?;
        }
        if let Some(ref p) = patch.anki_collection_path {
            self.set_setting_kv("ankiCollectionPath", p.trim())?;
        }
        if let Some(dr) = patch.desired_retention {
            self.set_setting_kv("desiredRetention", &format!("{:.3}", dr.clamp(0.75, 0.97)))?;
            fsrs_pref_touched = true;
        }
        if let Some(ef) = patch.enable_fuzz {
            self.set_setting_kv("enableFuzz", if ef { "true" } else { "false" })?;
            fsrs_pref_touched = true;
        }
        if let Some(ref su) = patch.sync_server_url {
            self.set_setting_kv("syncServerUrl", su.trim().trim_end_matches('/'))?;
        }
        if let Some(ref tok) = patch.sync_token {
            let trimmed = tok.trim();
            if trimmed != "__KEEP__" {
                if std::env::var("AGENT_ANKI_NO_KEYCHAIN").is_ok()
                    || !keychain_set_user(KEYRING_SYNC_USER, trimmed)
                {
                    self.set_setting_kv("syncTokenFallback", trimmed)?;
                } else {
                    let _ = self.delete_setting_kv("syncTokenFallback");
                }
            }
        }
        if let Some(en) = patch.anki_connect_enabled {
            self.set_setting_kv("ankiConnectEnabled", if en { "true" } else { "false" })?;
        }
        if let Some(port) = patch.anki_connect_port {
            if port >= 1024 {
                self.set_setting_kv("ankiConnectPort", &port.to_string())?;
            }
        }
        if let Some(ref k) = patch.anki_connect_api_key {
            let trimmed = k.trim();
            if trimmed != "__KEEP__" {
                self.set_setting_kv("ankiConnectApiKey", trimmed)?;
            }
        }
        if let Some(ref orig) = patch.anki_connect_origins {
            self.set_setting_kv("ankiConnectOrigins", orig.trim())?;
        }

        if fsrs_pref_touched {
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
            let res = (|| -> CoreResult<()> {
                self.bump_fsrs_pref_clock_in_tx()?;
                let cfg = self.get_settings()?.fsrs_config();
                self.replay_all_reviewed_cards_in_tx(&cfg)?;
                Ok(())
            })();
            match res {
                Ok(()) => self.conn.execute_batch("COMMIT")?,
                Err(e) => {
                    let _ = self.conn.execute_batch("ROLLBACK");
                    return Err(e);
                }
            }
        }

        self.get_settings()
    }

    pub fn save_deleted_card_snapshot(&self, snap: &DeletedCardSnapshot) -> CoreResult<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO deleted_card_snapshots
             (card_id, deck_id, deck_name, file_path, raw_block, line_start, fsrs_json, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                snap.card_id,
                snap.deck_id,
                snap.deck_name,
                snap.file_path,
                snap.raw_block,
                snap.line_start as i64,
                snap.fsrs_json,
                snap.deleted_at,
            ],
        )?;
        self.conn.execute(
            "DELETE FROM deleted_card_snapshots
             WHERE card_id NOT IN (
                SELECT card_id FROM deleted_card_snapshots
                ORDER BY deleted_at DESC LIMIT 100
             )",
            [],
        )?;
        Ok(())
    }

    pub fn take_deleted_card_snapshot(&self, card_id: &str) -> CoreResult<Option<DeletedCardSnapshot>> {
        let snap = self
            .conn
            .query_row(
                "SELECT card_id, deck_id, deck_name, file_path, raw_block, line_start, fsrs_json, deleted_at
                 FROM deleted_card_snapshots WHERE card_id = ?1",
                params![card_id],
                |row| {
                    Ok(DeletedCardSnapshot {
                        card_id: row.get(0)?,
                        deck_id: row.get(1)?,
                        deck_name: row.get(2)?,
                        file_path: row.get(3)?,
                        raw_block: row.get(4)?,
                        line_start: row.get::<_, i64>(5)?.max(0) as usize,
                        fsrs_json: row.get(6)?,
                        deleted_at: row.get(7)?,
                    })
                },
            )
            .optional()?;
        if snap.is_some() {
            self.conn.execute(
                "DELETE FROM deleted_card_snapshots WHERE card_id = ?1",
                params![card_id],
            )?;
        }
        Ok(snap)
    }
}

#[derive(Debug, Clone)]
pub struct DeletedCardSnapshot {
    pub card_id: String,
    pub deck_id: String,
    pub deck_name: String,
    pub file_path: String,
    pub raw_block: String,
    pub line_start: usize,
    pub fsrs_json: String,
    pub deleted_at: String,
}
