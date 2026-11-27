use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use fsrs::{MemoryState, FSRS};
use sha2::{Digest, Sha256};

use crate::models::{
    CardScheduleState, DeckCard, FsrsConfig, IntervalPreview, ReviewEventRecord, ReviewRating,
};

pub fn build_fsrs_engine(params: &[f32]) -> FSRS {
    if params.is_empty() {
        FSRS::default()
    } else {
        FSRS::new(params).unwrap_or_else(|_| FSRS::default())
    }
}

pub fn create_initial_schedule(card_id: &str, now: DateTime<Utc>) -> CardScheduleState {
    CardScheduleState {
        card_id: card_id.to_string(),
        due: now.to_rfc3339(),
        stability: 0.0,
        stability_fast: 0.0,
        difficulty: 0.0,
        scheduled_days: 0.0,
        reps: 0,
        lapses: 0,
        state: 0,
        last_review: None,
        anki_cid: None,
    }
}

fn elapsed_days_since(current: &CardScheduleState, now: DateTime<Utc>) -> u32 {
    let Some(ref last_str) = current.last_review else {
        return 0;
    };
    let Ok(last) = DateTime::parse_from_rfc3339(last_str) else {
        return 0;
    };
    let secs = (now - last.with_timezone(&Utc)).num_seconds().max(0);
    (secs as f64 / 86400.0).round() as u32
}

fn to_memory_state(current: &CardScheduleState) -> Option<MemoryState> {
    if current.reps == 0 || current.stability <= 0.0 {
        None
    } else {
        let s_fast = if current.stability_fast > 0.0 {
            current.stability_fast
        } else {
            current.stability
        };
        Some(MemoryState {
            stability: current.stability as f32,
            difficulty: (current.difficulty as f32).clamp(1.0, 10.0),
            stability_fast: s_fast as f32,
        })
    }
}

/// Deterministic interval fuzz in [-1.0, 1.0] keyed by (card_id, reps, review_day).
/// Ensures anti-clumping fuzzing stays 100% deterministic across multi-device sync replays.
fn deterministic_fuzz_unit(card_id: &str, reps: i64, now: DateTime<Utc>) -> f32 {
    let day = now.timestamp() / 86400;
    let mut hasher = Sha256::new();
    hasher.update(format!("{}:{}:{}", card_id, reps, day).as_bytes());
    let digest = hasher.finalize();
    let raw = u64::from_le_bytes(digest[..8].try_into().unwrap());
    let unit = (raw as f64) / (u64::MAX as f64); // [0.0, 1.0]
    (unit * 2.0 - 1.0) as f32 // [-1.0, 1.0]
}

fn apply_interval_fuzz(
    interval_days: f32,
    card_id: &str,
    reps: i64,
    now: DateTime<Utc>,
    enable_fuzz: bool,
) -> f32 {
    if !enable_fuzz || interval_days < 4.0 {
        return interval_days.max(1.0);
    }
    let delta = if interval_days < 7.0 {
        interval_days * 0.05
    } else if interval_days < 30.0 {
        interval_days * 0.06
    } else {
        (interval_days * 0.05).min(15.0)
    };
    let factor = deterministic_fuzz_unit(card_id, reps, now);
    (interval_days + delta * factor).max(1.0)
}

fn format_days(days: f32) -> String {
    if days < 1.0 / 24.0 {
        let mins = (days * 1440.0).round().max(5.0) as i64;
        format!("{} 分钟", mins)
    } else if days < 1.0 {
        let hrs = (days * 24.0).round().max(1.0) as i64;
        format!("{} 小时", hrs)
    } else if days < 30.0 {
        format!("{} 天", days.round().max(1.0) as i64)
    } else if days < 365.0 {
        format!("{} 个月", (days / 30.0).round().max(1.0) as i64)
    } else {
        format!("{:.1} 年", days / 365.0)
    }
}

pub fn apply_review(
    current: &CardScheduleState,
    rating: ReviewRating,
    now: DateTime<Utc>,
    cfg: &FsrsConfig,
) -> CardScheduleState {
    let engine = build_fsrs_engine(&cfg.parameters);
    let desired = cfg.desired_retention.clamp(0.75, 0.97);
    let prev = to_memory_state(current);
    let elapsed = elapsed_days_since(current, now);

    let next_states = engine
        .next_states(prev, desired, elapsed)
        .unwrap_or_else(|_| {
            FSRS::default()
                .next_states(prev, desired, elapsed)
                .expect("default FSRS parameters are valid")
        });

    let item = match rating {
        ReviewRating::Again => next_states.again,
        ReviewRating::Hard => next_states.hard,
        ReviewRating::Good => next_states.good,
        ReviewRating::Easy => next_states.easy,
    };

    let (due, next_state, scheduled_days) = if rating == ReviewRating::Again {
        // Short-term relearning step (10 minutes) for immediate reinforcement
        (now + Duration::minutes(10), 3, 0.0)
    } else {
        let base_days = item.interval.max(1.0);
        let fuzzed = apply_interval_fuzz(base_days, &current.card_id, current.reps, now, cfg.enable_fuzz);
        let secs = (fuzzed as f64 * 86400.0).round() as i64;
        (now + Duration::seconds(secs), 2, fuzzed as f64)
    };

    CardScheduleState {
        card_id: current.card_id.clone(),
        due: due.to_rfc3339(),
        stability: item.memory.stability as f64,
        stability_fast: item.memory.stability_fast as f64,
        difficulty: item.memory.difficulty as f64,
        scheduled_days,
        reps: current.reps + 1,
        lapses: current.lapses + if rating == ReviewRating::Again { 1 } else { 0 },
        state: next_state,
        last_review: Some(now.to_rfc3339()),
        anki_cid: current.anki_cid,
    }
}

/// Deterministic chronological replay of all active (non-undone) review events for a single card.
/// Starts strictly from the immutable `seed` (preserving pre-import Anki FSRS state) and sorts by
/// integer UTC microsecond timestamp `(reviewed_at_us, event_id)` — zero `Utc::now()` fallback.
pub fn replay_card_events(
    card_id: &str,
    seed: &CardScheduleState,
    events: &[ReviewEventRecord],
    cfg: &FsrsConfig,
) -> crate::models::CoreResult<CardScheduleState> {
    if seed.card_id != card_id {
        return Err(crate::models::CoreError::Validation(format!(
            "卡片种子 ID 不匹配：期望 {}，实际 {}",
            card_id, seed.card_id
        )));
    }
    if events.is_empty() {
        return Ok(seed.clone());
    }
    let mut ordered = events.to_vec();
    ordered.sort_by(|a, b| {
        (a.reviewed_at_us, &a.event_id).cmp(&(b.reviewed_at_us, &b.event_id))
    });

    let mut state = seed.clone();
    for ev in &ordered {
        if ev.card_id != card_id {
            return Err(crate::models::CoreError::Validation(format!(
                "事件 {} 属于 {} 而非 {}",
                ev.event_id, ev.card_id, card_id
            )));
        }
        let rating = ReviewRating::from_str_rating(&ev.rating).ok_or_else(|| {
            crate::models::CoreError::Validation(format!("无效复习评分：{}", ev.rating))
        })?;
        let ts = DateTime::<Utc>::from_timestamp_micros(ev.reviewed_at_us)
            .or_else(|| DateTime::parse_from_rfc3339(&ev.reviewed_at).ok().map(|d| d.with_timezone(&Utc)))
            .ok_or_else(|| {
                crate::models::CoreError::Validation(format!("无效复习时间：{}", ev.reviewed_at))
            })?;
        state = apply_review(&state, rating, ts, cfg);
    }
    Ok(state)
}

pub fn preview_intervals(
    current: &CardScheduleState,
    now: DateTime<Utc>,
    cfg: &FsrsConfig,
) -> IntervalPreview {
    let engine = build_fsrs_engine(&cfg.parameters);
    let desired = cfg.desired_retention.clamp(0.75, 0.97);
    let prev = to_memory_state(current);
    let elapsed = elapsed_days_since(current, now);
    let Ok(next_states) = engine.next_states(prev, desired, elapsed) else {
        return IntervalPreview {
            again: "10 分钟".into(),
            hard: "1 天".into(),
            good: "3 天".into(),
            easy: "7 天".into(),
        };
    };

    IntervalPreview {
        again: "10 分钟".into(),
        hard: format_days(next_states.hard.interval.max(1.0)),
        good: format_days(next_states.good.interval.max(1.0)),
        easy: format_days(next_states.easy.interval.max(1.0)),
    }
}

pub fn is_due_now(s: &CardScheduleState, now: DateTime<Utc>) -> bool {
    if s.state == 0 {
        return true;
    }
    match DateTime::parse_from_rfc3339(&s.due) {
        Ok(dt) => dt.with_timezone(&Utc) <= now,
        Err(_) => true,
    }
}

pub fn get_locked_prereqs(
    card: &DeckCard,
    state_map: &HashMap<String, CardScheduleState>,
) -> Vec<String> {
    if card.depends.is_empty() {
        return Vec::new();
    }
    let mut unmet = Vec::new();
    for dep_id in &card.depends {
        let mastered = state_map
            .get(dep_id)
            .map(|s| s.reps > 0 && (s.state == 2 || s.stability >= 1.0))
            .unwrap_or(false);
        if !mastered {
            unmet.push(dep_id.clone());
        }
    }
    unmet
}
