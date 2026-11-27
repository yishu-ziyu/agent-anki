use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration as StdDuration, Instant};

use chrono::{DateTime, Local, NaiveDate, TimeZone, Timelike, Utc};
use fsrs::{
    compute_parameters, ComputeParametersInput, ComputeParametersVersion, FSRSItem, FSRSReview,
    FSRS,
};
use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::models::{
    AnkiRevlogHistoryRow, CardScheduleState, CoreError, CoreResult, FsrsOptimizationReport,
    ReviewEventRecord, ReviewRating,
};

pub struct TempSnapshotGuard {
    dir: PathBuf,
}

impl Drop for TempSnapshotGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Transactionally consistent read-only snapshot using SQLite Online Backup API.
/// Never falls back to inconsistent raw file copies while Anki may be writing WAL/SHM.
pub fn snapshot_anki_online(collection_path: &Path) -> CoreResult<(TempSnapshotGuard, PathBuf)> {
    let dir = std::env::temp_dir().join(format!("agent-anki-snap-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&dir)?;
    let guard = TempSnapshotGuard { dir: dir.clone() };
    let dst_path = dir.join("collection.anki2");

    let src_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let src = Connection::open_with_flags(collection_path, src_flags).map_err(|e| {
        CoreError::External(format!("无法只读打开 Anki 数据库 {}：{}", collection_path.display(), e))
    })?;
    src.busy_timeout(StdDuration::from_millis(3000))?;
    let mut dst = Connection::open(&dst_path)?;
    let backup = Backup::new(&src, &mut dst).map_err(|e| {
        CoreError::External(format!("无法创建 Anki 在线一致快照：{}", e))
    })?;
    backup
        .run_to_completion(250, StdDuration::from_millis(10), None)
        .map_err(|e| CoreError::External(format!("Anki 在线快照拷贝失败（请稍后再试）：{}", e)))?;

    Ok((guard, dst_path))
}

fn synthetic_card_id(card_id: &str) -> i64 {
    let mut h = Sha256::new();
    h.update(card_id.as_bytes());
    let d = h.finalize();
    let v = i64::from_le_bytes(d[..8].try_into().unwrap());
    -(v.saturating_abs().max(1))
}

/// DST-safe wall-clock study day: local wall-clock time earlier than `rollover_hour` belongs to previous day.
pub fn study_day_local_ms(ts_ms: i64, rollover_hour: u32) -> Option<NaiveDate> {
    let dt_utc = Utc.timestamp_millis_opt(ts_ms).single()?;
    let dt_local = dt_utc.with_timezone(&Local);
    let date = dt_local.date_naive();
    if dt_local.hour() < rollover_hour {
        date.pred_opt()
    } else {
        Some(date)
    }
}

fn read_anki_meta(conn: &Connection) -> (String, u32) {
    let row: Option<(i64, String)> = conn
        .query_row("SELECT crt, conf FROM col LIMIT 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .ok();
    let mut source_id = "anki_default".to_string();
    let mut rollover: u32 = 4;
    if let Some((crt, conf_raw)) = row {
        if crt > 0 {
            source_id = format!("anki_crt_{}", crt);
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&conf_raw) {
            if let Some(hr) = v.get("rollover").and_then(|x| x.as_u64()) {
                rollover = (hr as u32).min(23);
            }
        }
    }
    (source_id, rollover)
}

/// Load complete Anki revlog rows from a transactionally consistent Online Backup snapshot.
pub fn load_anki_revlog_for_stats(
    collection_path: &Path,
) -> CoreResult<(String, u32, Vec<AnkiRevlogHistoryRow>)> {
    if !collection_path.exists() {
        return Ok(("anki_none".into(), 4, Vec::new()));
    }
    let (_guard, snapshot_path) = snapshot_anki_online(collection_path)?;
    let conn = Connection::open_with_flags(&snapshot_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let (source_id, rollover) = read_anki_meta(&conn);

    let mut stmt = conn.prepare(
        "SELECT id, cid, usn, ease, ivl, lastIvl, factor, time, type
         FROM revlog
         ORDER BY id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(AnkiRevlogHistoryRow {
            source_id: source_id.clone(),
            revlog_id_ms: r.get(0)?,
            anki_cid: r.get(1)?,
            usn: r.get(2)?,
            ease: r.get(3)?,
            ivl: r.get(4)?,
            last_ivl: r.get(5)?,
            factor: r.get(6)?,
            time_ms: r.get::<_, i64>(7)?.max(0),
            kind: r.get(8)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok((source_id, rollover, out))
}

#[derive(Debug, Clone)]
struct CardEventEntry {
    ts_ms: i64,
    rating: u32,
    is_reset: bool,
}

/// Optimize personalized 34-parameter FSRS-7 weights using Anki revlog + local review_events.
/// Incorporates Codex invariants:
/// 1. Strict SQLite Online Backup snapshot.
/// 2. True reset boundary = `kind == 4 && factor == 0` (plain manual reschedule is skipped, not wiping history).
/// 3. DST-safe wall-clock study day rollover & global chronological ordering for FSRS-7 recency weighting.
/// 4. Zero-leakage out-of-sample Holdout: train on first 80% to score last 20%, then fit final weights on 100%.
pub fn optimize_fsrs7(
    anki_collection_path: Option<&Path>,
    local_events: &[ReviewEventRecord],
    state_map: &HashMap<String, CardScheduleState>,
) -> CoreResult<FsrsOptimizationReport> {
    let started = Instant::now();

    let mut by_card: BTreeMap<i64, Vec<CardEventEntry>> = BTreeMap::new();
    let mut anki_reviews_used = 0usize;
    let mut rollover_hour = 4u32;

    if let Some(p) = anki_collection_path {
        if !p.as_os_str().is_empty() && p.exists() {
            let (_, hr, rows) = load_anki_revlog_for_stats(p)?;
            rollover_hour = hr;
            for r in rows {
                // Only `kind == 4 && factor == 0` is a true card reset; plain manual reschedules skip cleanly
                if r.kind == 4 && r.factor == 0 {
                    by_card.entry(r.anki_cid).or_default().push(CardEventEntry {
                        ts_ms: r.revlog_id_ms,
                        rating: 0,
                        is_reset: true,
                    });
                    continue;
                }
                if r.kind == 4 || r.ease == 0 {
                    continue;
                }
                if r.kind == 3 && r.factor == 0 {
                    continue;
                }
                if !(1..=4).contains(&r.ease) {
                    continue;
                }
                anki_reviews_used += 1;
                by_card.entry(r.anki_cid).or_default().push(CardEventEntry {
                    ts_ms: r.revlog_id_ms,
                    rating: r.ease as u32,
                    is_reset: false,
                });
            }
        }
    }

    let mut local_reviews_used = 0usize;
    for ev in local_events {
        let Some(rating) = ReviewRating::from_str_rating(&ev.rating) else {
            continue;
        };
        let ts_ms = if ev.reviewed_at_us > 0 {
            ev.reviewed_at_us / 1000
        } else if let Ok(dt) = DateTime::parse_from_rfc3339(&ev.reviewed_at) {
            dt.timestamp_millis()
        } else {
            continue;
        };
        let cid = state_map
            .get(&ev.card_id)
            .and_then(|s| s.anki_cid)
            .unwrap_or_else(|| synthetic_card_id(&ev.card_id));
        by_card.entry(cid).or_default().push(CardEventEntry {
            ts_ms,
            rating: rating.to_fsrs_u32(),
            is_reset: false,
        });
        local_reviews_used += 1;
    }

    let mut chronological_items: Vec<(i64, i64, FSRSItem)> = Vec::new();
    let mut unique_cards = 0usize;

    for (cid, mut revs) in by_card {
        if revs.is_empty() {
            continue;
        }
        revs.sort_unstable_by_key(|e| e.ts_ms);
        revs.dedup_by_key(|e| e.ts_ms);

        let start_idx = revs
            .iter()
            .rposition(|e| e.is_reset)
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let active = &revs[start_idx..];
        if active.is_empty() {
            continue;
        }

        let mut history: Vec<FSRSReview> = Vec::with_capacity(active.len());
        let mut last_day: Option<NaiveDate> = None;
        let mut card_had_item = false;

        for entry in active {
            if entry.is_reset || entry.rating == 0 {
                continue;
            }
            let Some(day) = study_day_local_ms(entry.ts_ms, rollover_hour) else {
                continue;
            };
            let delta_t = match last_day {
                None => 0.0,
                Some(prev) => (day - prev).num_days().max(0) as f32,
            };
            history.push(FSRSReview {
                rating: entry.rating,
                delta_t,
            });
            if delta_t > 0.0 {
                chronological_items.push((
                    entry.ts_ms,
                    cid,
                    FSRSItem {
                        reviews: history.clone(),
                    },
                ));
                card_had_item = true;
            }
            last_day = Some(day);
        }
        if card_had_item {
            unique_cards += 1;
        }
    }

    if chronological_items.len() < 64 {
        return Err(CoreError::Validation(format!(
            "跨天复习样本不足（当前 {} 条，FSRS-7 拟合至少需要 64 条跨天复习记录）。请先确认 Anki collection.anki2 路径，或积累更多本地复习后再试。",
            chronological_items.len()
        )));
    }

    chronological_items.sort_unstable_by_key(|(ts, cid, _)| (*ts, *cid));
    let training_items = chronological_items.len();
    let mut items = Vec::with_capacity(training_items);
    let mut card_ids = Vec::with_capacity(training_items);
    for (_, cid, item) in chronological_items {
        items.push(item);
        card_ids.push(cid);
    }

    let default_engine = FSRS::default();
    let default_eval = default_engine
        .evaluate(items.clone(), |_| true)
        .map_err(|e| CoreError::External(format!("FSRS 默认参数评估失败：{}", e)))?;

    // Strict zero-leakage chronological holdout: train ONLY on first 80%, evaluate on unseen last 20%
    let (holdout_default_ll, holdout_opt_ll) = if items.len() >= 256 {
        let split_at = (items.len() * 8) / 10;
        let train_prefix = items[..split_at].to_vec();
        let train_cids = card_ids[..split_at].to_vec();
        let test_suffix = items[split_at..].to_vec();
        let d_h = default_engine.evaluate(test_suffix.clone(), |_| true).ok();
        let o_h = compute_parameters(ComputeParametersInput {
            train_set: train_prefix,
            card_ids: Some(train_cids),
            enable_short_term: true,
            model_version: ComputeParametersVersion::Fsrs7,
            ..Default::default()
        })
        .ok()
        .and_then(|p| FSRS::new(&p).ok())
        .and_then(|eng| eng.evaluate(test_suffix, |_| true).ok());
        (d_h.map(|m| m.log_loss), o_h.map(|m| m.log_loss))
    } else {
        (None, None)
    };

    let optimized_params = compute_parameters(ComputeParametersInput {
        train_set: items.clone(),
        card_ids: Some(card_ids),
        enable_short_term: true,
        model_version: ComputeParametersVersion::Fsrs7,
        ..Default::default()
    })
    .map_err(|e| CoreError::External(format!("FSRS-7 拟合失败：{}", e)))?;

    let opt_engine = FSRS::new(&optimized_params)
        .map_err(|e| CoreError::External(format!("初始化拟合参数失败：{}", e)))?;
    let opt_eval = opt_engine
        .evaluate(items, |_| true)
        .map_err(|e| CoreError::External(format!("FSRS 拟合参数评估失败：{}", e)))?;

    Ok(FsrsOptimizationReport {
        parameters: optimized_params,
        model_version: "FSRS-7".to_string(),
        anki_reviews_used,
        local_reviews_used,
        training_items,
        unique_cards,
        default_log_loss: default_eval.log_loss,
        optimized_log_loss: opt_eval.log_loss,
        default_rmse_bins: default_eval.rmse_bins,
        optimized_rmse_bins: opt_eval.rmse_bins,
        holdout_default_log_loss: holdout_default_ll,
        holdout_optimized_log_loss: holdout_opt_ll,
        trained_at: Utc::now().to_rfc3339(),
        duration_ms: started.elapsed().as_millis() as u64,
    })
}
