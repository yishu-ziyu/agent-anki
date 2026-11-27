use std::collections::BTreeMap;

use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Timelike, Utc};
use fsrs::MemoryState;

use crate::models::{
    AnkiRevlogHistoryRow, AnswerButtonStats, CardMaturityStats, CardScheduleState, CardWithState,
    FsrsConfig, FsrsDistributionStats, FutureDueBucket, FutureDueStats, HeatmapDay, HistogramBin,
    HourlyBucket, RetentionWindow, ReviewEventRecord, ReviewRating, StudyStatsPayload,
    TrueRetentionStats,
};
use crate::optimizer::study_day_local_ms;
use crate::scheduler::build_fsrs_engine;

#[derive(Default)]
struct RetAccum {
    young_pass: usize,
    young_total: usize,
    mature_pass: usize,
    mature_total: usize,
}

impl RetAccum {
    fn record(&mut self, is_mature: bool, passed: bool) {
        if is_mature {
            self.mature_total += 1;
            if passed {
                self.mature_pass += 1;
            }
        } else {
            self.young_total += 1;
            if passed {
                self.young_pass += 1;
            }
        }
    }

    fn finish(self) -> RetentionWindow {
        let pct = |p: usize, t: usize| -> Option<f64> {
            if t == 0 {
                None
            } else {
                Some(((p as f64 / t as f64) * 1000.0).round() / 10.0)
            }
        };
        let total_pass = self.young_pass + self.mature_pass;
        let total_count = self.young_total + self.mature_total;
        RetentionWindow {
            young_pass: self.young_pass,
            young_total: self.young_total,
            young_rate: pct(self.young_pass, self.young_total),
            mature_pass: self.mature_pass,
            mature_total: self.mature_total,
            mature_rate: pct(self.mature_pass, self.mature_total),
            total_pass,
            total_count,
            total_rate: pct(total_pass, total_count),
        }
    }
}

fn current_study_day(now_utc: DateTime<Utc>, rollover_hour: u32) -> NaiveDate {
    let dt_local = now_utc.with_timezone(&Local);
    let d = dt_local.date_naive();
    if dt_local.hour() < rollover_hour {
        d.pred_opt().unwrap_or(d)
    } else {
        d
    }
}

pub fn compute_study_stats(
    active_cards: &[CardWithState],
    anki_history: &[AnkiRevlogHistoryRow],
    local_events: &[ReviewEventRecord],
    fsrs_cfg: &FsrsConfig,
    rollover_hour: u32,
) -> StudyStatsPayload {
    let now_utc = Utc::now();
    let today = current_study_day(now_utc, rollover_hour);
    let cutoff_7d = today - Duration::days(6);
    let cutoff_30d = today - Duration::days(29);

    let mut day_counts: BTreeMap<NaiveDate, (usize, i64)> = BTreeMap::new();
    let mut hour_counts: [(usize, usize); 24] = [(0, 0); 24]; // (total, passed)
    let mut buttons = AnswerButtonStats {
        again: 0,
        hard: 0,
        good: 0,
        easy: 0,
    };
    let mut tr_7d = RetAccum::default();
    let mut tr_30d = RetAccum::default();
    let mut tr_all = RetAccum::default();
    let mut total_reviews = 0usize;
    let mut total_time_ms = 0i64;

    // 1. Fold historical Anki revlog rows (aligned with upstream Anki retention.rs & hours.rs)
    for r in anki_history {
        if r.kind == 4 || !(1..=4).contains(&r.ease) {
            continue;
        }
        let Some(day) = study_day_local_ms(r.revlog_id_ms, rollover_hour) else {
            continue;
        };
        if day > today {
            continue;
        }
        let capped_ms = r.time_ms.clamp(0, 60_000);
        total_reviews += 1;
        total_time_ms += capped_ms;
        let entry = day_counts.entry(day).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += capped_ms;

        match r.ease {
            1 => buttons.again += 1,
            2 => buttons.hard += 1,
            3 => buttons.good += 1,
            4 => buttons.easy += 1,
            _ => {}
        }

        let passed = r.ease > 1;
        // Hourly breakdown (Anki hours.rs): exclude cram/manual (kind IN 3,4,5), use actual local clock hour
        if r.kind <= 2 {
            if let Some(dt_utc) = Utc.timestamp_millis_opt(r.revlog_id_ms).single() {
                let hr = dt_utc.with_timezone(&Local).hour() as usize;
                hour_counts[hr].0 += 1;
                if passed {
                    hour_counts[hr].1 += 1;
                }
            }
        }

        // True Retention (Anki retention.rs): exclude non-rescheduling cram & same-day learning steps
        let is_non_resched_cram = r.kind == 3 && r.factor == 0;
        let tr_eligible = !is_non_resched_cram
            && matches!(r.kind, 0 | 1 | 2 | 3)
            && (r.kind == 1 || r.last_ivl >= 1 || r.last_ivl <= -86_400);
        if tr_eligible {
            let is_mature = r.last_ivl >= 21;
            tr_all.record(is_mature, passed);
            if day >= cutoff_30d {
                tr_30d.record(is_mature, passed);
            }
            if day >= cutoff_7d {
                tr_7d.record(is_mature, passed);
            }
        }
    }

    // 2. Fold active (non-undone) Agent Anki local review_events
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
        let Some(day) = study_day_local_ms(ts_ms, rollover_hour) else {
            continue;
        };
        if day > today {
            continue;
        }
        let capped_ms = ev.duration_ms.clamp(0, 60_000);
        total_reviews += 1;
        total_time_ms += capped_ms;
        let entry = day_counts.entry(day).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += capped_ms;

        match rating {
            ReviewRating::Again => buttons.again += 1,
            ReviewRating::Hard => buttons.hard += 1,
            ReviewRating::Good => buttons.good += 1,
            ReviewRating::Easy => buttons.easy += 1,
        }

        let passed = rating != ReviewRating::Again;
        if let Some(dt_utc) = Utc.timestamp_millis_opt(ts_ms).single() {
            let hr = dt_utc.with_timezone(&Local).hour() as usize;
            hour_counts[hr].0 += 1;
            if passed {
                hour_counts[hr].1 += 1;
            }
        }

        // True Retention uses PRE-review state (`prev_state_json`)
        if let Ok(prev) = serde_json::from_str::<CardScheduleState>(&ev.prev_state_json) {
            if prev.state == 2 || prev.scheduled_days >= 1.0 {
                let is_mature = prev.scheduled_days >= 21.0;
                tr_all.record(is_mature, passed);
                if day >= cutoff_30d {
                    tr_30d.record(is_mature, passed);
                }
                if day >= cutoff_7d {
                    tr_7d.record(is_mature, passed);
                }
            }
        }
    }

    // 3. Streaks & 365-day Calendar Heatmap
    let active_days = day_counts.len();
    let (today_reviews, today_time_ms) = day_counts.get(&today).copied().unwrap_or((0, 0));

    let mut longest_streak = 0usize;
    let mut run = 0usize;
    let mut prev_d: Option<NaiveDate> = None;
    for &d in day_counts.keys() {
        if prev_d.map(|p| (d - p).num_days() == 1).unwrap_or(false) {
            run += 1;
        } else {
            run = 1;
        }
        if run > longest_streak {
            longest_streak = run;
        }
        prev_d = Some(d);
    }

    let mut current_streak = 0usize;
    let mut probe = if day_counts.contains_key(&today) {
        today
    } else {
        today - Duration::days(1)
    };
    while day_counts.contains_key(&probe) {
        current_streak += 1;
        probe = probe - Duration::days(1);
    }

    // Quantiles for heatmap intensity levels (0..4)
    let mut non_zero: Vec<usize> = day_counts.values().map(|(c, _)| *c).filter(|&c| c > 0).collect();
    non_zero.sort_unstable();
    let q1 = non_zero.get(non_zero.len() / 4).copied().unwrap_or(10).max(1);
    let q2 = non_zero.get(non_zero.len() / 2).copied().unwrap_or(30).max(q1 + 1);
    let q3 = non_zero.get((non_zero.len() * 3) / 4).copied().unwrap_or(80).max(q2 + 1);

    let mut heatmap = Vec::with_capacity(365);
    let start_365 = today - Duration::days(364);
    for offset in 0..365 {
        let d = start_365 + Duration::days(offset);
        let (cnt, ms) = day_counts.get(&d).copied().unwrap_or((0, 0));
        let level = if cnt == 0 {
            0
        } else if cnt <= q1 {
            1
        } else if cnt <= q2 {
            2
        } else if cnt <= q3 {
            3
        } else {
            4
        };
        heatmap.push(HeatmapDay {
            date: d.format("%Y-%m-%d").to_string(),
            count: cnt,
            time_ms: ms,
            level,
        });
    }

    // 4. Future Due (30-day schedule distribution) + Card Maturity + FSRS-7 Instance Metrics
    let mut backlog_count = 0usize;
    let mut due_now_count = 0usize;
    let mut new_count = 0usize;
    let mut learning_count = 0usize;
    let mut young_count = 0usize;
    let mut mature_count = 0usize;
    let mut locked_count = 0usize;
    let mut ivl_sum = 0.0f64;
    let mut ivl_n = 0usize;
    let mut future_counts = [0usize; 30];

    let engine = build_fsrs_engine(&fsrs_cfg.parameters);
    let mut tracked_cards = 0usize;
    let mut s90_sum = 0.0f64;
    let mut diff_sum = 0.0f64;
    let mut ret_sum = 0.0f64;
    let mut ret_n = 0usize;

    let mut stab_counts = [0usize; 6]; // <1d, 1-7d, 7-21d, 21-90d, 90-365d, >1y
    let mut diff_counts = [0usize; 10]; // 1..10
    let mut retr_counts = [0usize; 5]; // <70%, 70-80%, 80-90%, 90-95%, 95-100%

    for c in active_cards {
        if !c.locked_by.is_empty() {
            locked_count += 1;
        }
        if c.is_due {
            due_now_count += 1;
        }
        match c.fsrs.state {
            0 => new_count += 1,
            1 | 3 => learning_count += 1,
            2 => {
                let days = c.fsrs.scheduled_days.max(c.fsrs.stability);
                if days >= 21.0 {
                    mature_count += 1;
                } else {
                    young_count += 1;
                }
                if days > 0.0 {
                    ivl_sum += days;
                    ivl_n += 1;
                }
            }
            _ => new_count += 1,
        }

        // Scheduled future due buckets exclude New cards & locked cards
        if c.fsrs.state != 0 && c.locked_by.is_empty() {
            if let Ok(due_dt) = DateTime::parse_from_rfc3339(&c.fsrs.due) {
                let due_ms = due_dt.with_timezone(&Utc).timestamp_millis();
                if let Some(due_day) = study_day_local_ms(due_ms, rollover_hour) {
                    let diff_days = (due_day - today).num_days();
                    if diff_days < 0 {
                        backlog_count += 1;
                    } else if diff_days < 30 {
                        future_counts[diff_days as usize] += 1;
                    }
                }
            }
        }

        // FSRS-7 exact instance metrics (`engine.s90()` & `engine.current_retrievability()`)
        if c.fsrs.reps > 0 && c.fsrs.stability > 0.0 {
            let s_fast = if c.fsrs.stability_fast > 0.0 {
                c.fsrs.stability_fast
            } else {
                c.fsrs.stability
            };
            let mem = MemoryState {
                stability: c.fsrs.stability as f32,
                stability_fast: s_fast as f32,
                difficulty: (c.fsrs.difficulty as f32).clamp(1.0, 10.0),
            };
            let s90 = engine.s90(mem).max(0.0) as f64;
            tracked_cards += 1;
            s90_sum += s90;
            diff_sum += mem.difficulty as f64;

            let s_bin = if s90 < 1.0 {
                0
            } else if s90 < 7.0 {
                1
            } else if s90 < 21.0 {
                2
            } else if s90 < 90.0 {
                3
            } else if s90 < 365.0 {
                4
            } else {
                5
            };
            stab_counts[s_bin] += 1;

            let d_bin = ((mem.difficulty.round() as isize) - 1).clamp(0, 9) as usize;
            diff_counts[d_bin] += 1;

            // Only compute Retrievability when real `last_review` exists (never fake t=0!)
            if let Some(ref last_str) = c.fsrs.last_review {
                if let Ok(last_dt) = DateTime::parse_from_rfc3339(last_str) {
                    let elapsed = (now_utc - last_dt.with_timezone(&Utc))
                        .num_milliseconds()
                        .max(0) as f32
                        / 86_400_000.0;
                    let r = engine.current_retrievability(mem, elapsed).clamp(0.0, 1.0) as f64;
                    ret_sum += r;
                    ret_n += 1;
                    let r_bin = if r < 0.70 {
                        0
                    } else if r < 0.80 {
                        1
                    } else if r < 0.90 {
                        2
                    } else if r < 0.95 {
                        3
                    } else {
                        4
                    };
                    retr_counts[r_bin] += 1;
                }
            }
        }
    }

    let mut cumulative = backlog_count;
    let mut future_buckets = Vec::with_capacity(30);
    for (i, &cnt) in future_counts.iter().enumerate() {
        cumulative += cnt;
        let d = today + Duration::days(i as i64);
        future_buckets.push(FutureDueBucket {
            day_offset: i as i32,
            date: d.format("%m-%d").to_string(),
            count: cnt,
            cumulative,
        });
    }

    let hourly: Vec<HourlyBucket> = hour_counts
        .iter()
        .enumerate()
        .map(|(hr, &(cnt, passed))| HourlyBucket {
            hour: hr as u32,
            count: cnt,
            pass_rate: if cnt == 0 {
                None
            } else {
                Some(((passed as f64 / cnt as f64) * 1000.0).round() / 10.0)
            },
        })
        .collect();

    let stab_labels = ["<1天", "1-7天", "7-21天", "21-90天", "3-12月", ">1年"];
    let retr_labels = ["<70%", "70-80%", "80-90%", "90-95%", "95-100%"];

    StudyStatsPayload {
        as_of: now_utc.to_rfc3339(),
        rollover_hour,
        today_reviews,
        today_time_ms,
        total_reviews,
        total_study_hours: ((total_time_ms as f64 / 3_600_000.0) * 10.0).round() / 10.0,
        active_days,
        current_streak,
        longest_streak,
        avg_reviews_per_active_day: if active_days == 0 {
            0.0
        } else {
            ((total_reviews as f64 / active_days as f64) * 10.0).round() / 10.0
        },
        anki_history_count: anki_history.len(),
        local_events_count: local_events.len(),
        heatmap,
        future_due: FutureDueStats {
            backlog_count,
            due_now_count,
            new_count,
            learning_count,
            locked_count,
            buckets: future_buckets,
        },
        card_maturity: CardMaturityStats {
            total_active: active_cards.len(),
            new_count,
            learning_count,
            young_count,
            mature_count,
            avg_interval_days: if ivl_n == 0 {
                0.0
            } else {
                ((ivl_sum / ivl_n as f64) * 10.0).round() / 10.0
            },
        },
        true_retention: TrueRetentionStats {
            last_7d: tr_7d.finish(),
            last_30d: tr_30d.finish(),
            all_time: tr_all.finish(),
        },
        answer_buttons: buttons,
        hourly,
        fsrs_dist: FsrsDistributionStats {
            desired_retention: fsrs_cfg.desired_retention,
            tracked_cards,
            avg_stability_s90: if tracked_cards > 0 {
                Some(((s90_sum / tracked_cards as f64) * 10.0).round() / 10.0)
            } else {
                None
            },
            avg_difficulty: if tracked_cards > 0 {
                Some(((diff_sum / tracked_cards as f64) * 100.0).round() / 100.0)
            } else {
                None
            },
            avg_retrievability: if ret_n > 0 {
                Some(((ret_sum / ret_n as f64) * 1000.0).round() / 10.0)
            } else {
                None
            },
            stability_bins: stab_labels
                .iter()
                .enumerate()
                .map(|(i, l)| HistogramBin {
                    label: (*l).into(),
                    count: stab_counts[i],
                })
                .collect(),
            difficulty_bins: (0..10)
                .map(|i| HistogramBin {
                    label: format!("D{}", i + 1),
                    count: diff_counts[i],
                })
                .collect(),
            retrievability_bins: retr_labels
                .iter()
                .enumerate()
                .map(|(i, l)| HistogramBin {
                    label: (*l).into(),
                    count: retr_counts[i],
                })
                .collect(),
        },
    }
}
