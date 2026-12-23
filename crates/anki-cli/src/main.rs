use std::env;
use std::path::PathBuf;

use anki_core::{find_desktop_root, ReviewRating, SettingsPatch, Workspace};

fn default_root() -> PathBuf {
    if let Ok(p) = env::var("AGENT_ANKI_ROOT") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let home = PathBuf::from(env::var("HOME").unwrap_or_else(|_| ".".into()));
    find_desktop_root(&home).unwrap_or_else(|| home.join("Desktop").join("agent-anki"))
}

fn get_flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|idx| args.get(idx + 1))
        .cloned()
}

#[tokio::main]
async fn main() {
    let raw: Vec<String> = env::args().skip(1).collect();
    let args: Vec<String> = if raw.first().map(String::as_str) == Some("--") {
        raw[1..].to_vec()
    } else {
        raw
    };

    let cmd = args.first().map(String::as_str).unwrap_or("stats");
    let as_json = args.iter().any(|a| a == "--json");
    let root = get_flag(&args, "--root")
        .map(PathBuf::from)
        .unwrap_or_else(default_root);

    let ws = match Workspace::open(&root) {
        Ok(w) => w,
        Err(e) => {
            eprintln!("无法打开卡库目录 {}：{}", root.display(), e);
            std::process::exit(1);
        }
    };

    match cmd {
        "stats" => match ws.get_overview() {
            Ok(ov) => {
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&ov).unwrap());
                } else {
                    let ret = ov
                        .retention_rate
                        .map(|r| format!("{:.1}%", r))
                        .unwrap_or_else(|| "暂无".into());
                    println!("卡库目录：{}", ov.decks_dir);
                    println!(
                        "总卡片：{} · 今日到期：{} · 顽固卡：{} · 待审草稿：{}",
                        ov.total_cards, ov.total_due, ov.total_leeches, ov.pending_drafts
                    );
                    println!(
                        "今日已复习：{} · 近期留存率：{} · 待同步事件：{}",
                        ov.reviewed_today, ret, ov.pending_sync_events
                    );
                    for d in ov.decks {
                        println!(
                            "  - {} ({}.md): {} 张 / {} 待复习",
                            d.deck_name, d.deck_id, d.total, d.due
                        );
                    }
                }
            }
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        },

        "due" => {
            let deck = get_flag(&args, "--deck");
            match ws.get_cards(deck.as_deref(), "due") {
                Ok(due) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&due).unwrap());
                    } else if due.is_empty() {
                        println!("今天没有到期卡片。");
                    } else {
                        for c in due {
                            println!(
                                "[{}] ({}) Q: {}",
                                c.card.id,
                                c.card.deck_id,
                                c.card.question.replace('\n', " ")
                            );
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "leeches" => match ws.get_cards(None, "leeches") {
            Ok(list) => {
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&list).unwrap());
                } else if list.is_empty() {
                    println!("目前没有顽固错卡。");
                } else {
                    for c in list {
                        println!(
                            "[{}] 遗忘 {} 次 | {}",
                            c.card.id,
                            c.fsrs.lapses,
                            c.card.question.replace('\n', " ")
                        );
                    }
                }
            }
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        },

        "search" => {
            let q = args.get(1).map(String::as_str).unwrap_or("");
            match ws.search_cards(q, 20) {
                Ok(hits) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&hits).unwrap());
                    } else if hits.is_empty() {
                        println!("没有找到包含「{}」的卡片。", q);
                    } else {
                        for h in hits {
                            println!("[{}] ({}) {}", h.card_id, h.deck_name, h.question);
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "add" => {
            let deck = get_flag(&args, "--deck").unwrap_or_else(|| "inbox".into());
            let q = get_flag(&args, "--q");
            let a = get_flag(&args, "--a");
            let hint = get_flag(&args, "--hint");
            let source = get_flag(&args, "--source");
            let (Some(q), Some(a)) = (q, a) else {
                eprintln!("用法：agent-anki add --deck <卡组> --q \"问题\" --a \"答案\" [--hint \"提示\"] [--source \"来源\"]");
                std::process::exit(1);
            };
            match ws.add_card(&deck, None, &q, &a, hint.as_deref(), source.as_deref(), Vec::new()) {
                Ok(c) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&c).unwrap());
                    } else {
                        println!("已写入 {}.md，卡片编号：{}", c.card.deck_id, c.card.id);
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "review" => {
            let card_id = get_flag(&args, "--card");
            let rating_raw = get_flag(&args, "--rating").unwrap_or_else(|| "good".into());
            let duration_ms: i64 = get_flag(&args, "--ms")
                .and_then(|v| v.parse().ok())
                .unwrap_or(1500);
            let Some(cid) = card_id else {
                eprintln!("用法：agent-anki review --card <cardId> --rating <again|hard|good|easy> [--json]");
                std::process::exit(1);
            };
            let Some(rating) = ReviewRating::from_str_rating(&rating_raw) else {
                eprintln!("无效评分：{}（可选 again|hard|good|easy）", rating_raw);
                std::process::exit(1);
            };
            match ws.review_card(&cid, rating, duration_ms) {
                Ok(card) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&card).unwrap());
                    } else {
                        println!(
                            "已复习 {}（{}）→ 下次到期 {}，reps={}，S={:.2}d",
                            card.card.id,
                            rating.as_str(),
                            card.fsrs.due,
                            card.fsrs.reps,
                            card.fsrs.stability
                        );
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "undo" => match ws.undo_last_review() {
            Ok(Some(res)) => {
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                } else {
                    println!("已追加不可变撤销并重放卡片：{}", res.card_id);
                }
            }
            Ok(None) => println!("当前设备没有可撤销的复习记录。"),
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        },

        "import-anki" => {
            let custom = get_flag(&args, "--path");
            match ws.import_anki(custom.as_deref()) {
                Ok(res) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&res).unwrap());
                    } else {
                        println!(
                            "导入完成：新增 {} 张，跳过重复 {} 张，保留 FSRS {} 张，复制媒体 {} 个",
                            res.imported, res.skipped_duplicates, res.fsrs_preserved, res.media_copied
                        );
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "optimize-fsrs" => {
            let custom = get_flag(&args, "--path");
            match ws.optimize_fsrs(custom.as_deref()) {
                Ok(rep) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&rep).unwrap());
                    } else {
                        println!(
                            "FSRS-7 拟合完成 ({}ms)：{} 条跨天训练样本（{} 张卡，Anki {} + 本地 {}）",
                            rep.duration_ms,
                            rep.training_items,
                            rep.unique_cards,
                            rep.anki_reviews_used,
                            rep.local_reviews_used
                        );
                        println!(
                            "  LogLoss: {:.4} → {:.4} · RMSE(bins): {:.4} → {:.4}",
                            rep.default_log_loss,
                            rep.optimized_log_loss,
                            rep.default_rmse_bins,
                            rep.optimized_rmse_bins
                        );
                        if let (Some(hd), Some(ho)) = (rep.holdout_default_log_loss, rep.holdout_optimized_log_loss) {
                            println!("  时间留出集 Holdout LogLoss: {:.4} → {:.4}", hd, ho);
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "reset-fsrs" => match ws.reset_fsrs_parameters() {
            Ok(s) => {
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&s).unwrap());
                } else {
                    println!("已恢复官方默认 FSRS-7 参数并重算本地卡片状态。");
                }
            }
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        },

        "sync" => {
            let url = get_flag(&args, "--url");
            let token = get_flag(&args, "--token");
            if url.is_some() || token.is_some() {
                let patch = SettingsPatch {
                    sync_server_url: url,
                    sync_token: token,
                    ..Default::default()
                };
                if let Err(e) = ws.save_settings(&patch) {
                    eprintln!("保存同步配置失败：{}", e);
                    std::process::exit(1);
                }
            }
            match ws.sync_now().await {
                Ok(rep) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&rep).unwrap());
                    } else {
                        println!(
                            "双向同步完成 (seq={})：推送 {} 事件 / {} 撤销 / {} 卡组，拉取 {} 变更 / {} 卡组，重放 {} 张卡，冲突 {} 个",
                            rep.next_seq,
                            rep.pushed_events,
                            rep.pushed_undos,
                            rep.pushed_decks,
                            rep.pulled_changes,
                            rep.pulled_decks,
                            rep.replayed_cards,
                            rep.conflict_files.len()
                        );
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "curate" => {
            let deck = get_flag(&args, "--deck").unwrap_or_else(|| "inbox".into());
            let source = get_flag(&args, "--source").unwrap_or_else(|| "CLI输入".into());
            let profile = get_flag(&args, "--profile");
            let max_cards: usize = get_flag(&args, "--max")
                .and_then(|v| v.parse().ok())
                .unwrap_or(6);
            let text = match get_flag(&args, "--text") {
                Some(t) => t,
                None => match get_flag(&args, "--file") {
                    Some(p) => std::fs::read_to_string(&p).unwrap_or_else(|e| {
                        eprintln!("读取文件 {} 失败：{}", p, e);
                        std::process::exit(1);
                    }),
                    None => {
                        eprintln!("用法：agent-anki curate --deck <deckId> (--text \"...\" | --file <path>) [--profile concept|language] [--max 6] [--json]");
                        std::process::exit(1);
                    }
                },
            };
            match ws
                .ingest_text(
                    &text,
                    &source,
                    &deck,
                    profile.as_deref(),
                    max_cards,
                    None,
                    None,
                )
                .await
            {
                Ok(res) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&res).unwrap());
                    } else {
                        println!(
                            "Agent 制卡完成 (profile={}, calls={}, 邻卡={}, 自修={} 张, 产出={} 张)：",
                            res.profile, res.calls_used, res.neighbors_checked, res.repaired_count, res.drafts.len()
                        );
                        for t in &res.trace {
                            println!("  [round {} · {}] {}", t.round, t.action, t.summary);
                        }
                        for (i, d) in res.drafts.iter().enumerate() {
                            println!("  #{}: Q: {}", i + 1, d.question);
                            println!("      A: {}", d.answer);
                            if !d.rationale.is_empty() {
                                println!("      理由: {}", d.rationale);
                            }
                            if !d.lint_notes.is_empty() {
                                println!("      质检提醒: {} 条", d.lint_notes.len());
                            }
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "tutor-rewrite" => {
            let Some(cid) = get_flag(&args, "--card") else {
                eprintln!("用法：agent-anki tutor-rewrite --card <cardId> [--json]");
                std::process::exit(1);
            };
            match ws.tutor_card(&cid, &[], "rewrite", None).await {
                Ok(res) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&res).unwrap());
                    } else {
                        println!("Kimi 诊断 (calls={})：{}", res.calls_used, res.reply);
                        if let Some(s) = res.suggestion {
                            if let Some(diag) = s.diagnosis {
                                println!("  根因：{}", diag);
                            }
                            if !s.split_cards.is_empty() {
                                println!("  建议拆分为 {} 张原子卡：", s.split_cards.len());
                                for (i, c) in s.split_cards.iter().enumerate() {
                                    println!("    #{}: Q: {} | A: {}", i + 1, c.question, c.answer);
                                }
                            } else {
                                if let Some(q) = s.question {
                                    println!("  新问题：{}", q);
                                }
                                if let Some(a) = s.answer {
                                    println!("  新答案：{}", a);
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "study-stats" => {
            let refresh = args.iter().any(|a| a == "--refresh");
            match ws.get_study_stats(refresh) {
                Ok(st) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&st).unwrap());
                    } else {
                        println!(
                            "学习统计：总复习 {} 次（Anki 历史 {} + 本地 {}）· 活跃 {} 天 · 当前连胜 {} 天 · 最长连胜 {} 天 · 累计 {:.1} 小时",
                            st.total_reviews,
                            st.anki_history_count,
                            st.local_events_count,
                            st.active_days,
                            st.current_streak,
                            st.longest_streak,
                            st.total_study_hours
                        );
                        println!(
                            "True Retention（全部）：Young {:.1}% ({}/{}) · Mature {:.1}% ({}/{}) · 目标 {:.0}%",
                            st.true_retention.all_time.young_rate.unwrap_or(0.0),
                            st.true_retention.all_time.young_pass,
                            st.true_retention.all_time.young_total,
                            st.true_retention.all_time.mature_rate.unwrap_or(0.0),
                            st.true_retention.all_time.mature_pass,
                            st.true_retention.all_time.mature_total,
                            st.fsrs_dist.desired_retention * 100.0
                        );
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "plugins" => {
            let enable_id = get_flag(&args, "--enable");
            let disable_id = get_flag(&args, "--disable");
            let res = if let Some(id) = enable_id {
                ws.set_plugin_enabled(&id, true)
            } else if let Some(id) = disable_id {
                ws.set_plugin_enabled(&id, false)
            } else {
                ws.list_plugins()
            };
            match res {
                Ok(list) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&list).unwrap());
                    } else if list.is_empty() {
                        println!("plugins/ 目录下暂无声明式扩展。");
                    } else {
                        for p in list {
                            let st = if p.enabled {
                                "已启用"
                            } else if p.needs_reapproval {
                                "文件已改·待重批"
                            } else {
                                "未启用"
                            };
                            println!("  [{}] {} ({}) - {} [{}]", st, p.name, p.id, p.description, &p.sha256[..12]);
                        }
                    }
                }
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(1);
                }
            }
        }

        "sync-ids" => match ws.sync_and_index(true) {
            Ok(()) => println!("已完成本地 .md 编号补齐与 FTS5 重建。"),
            Err(e) => {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        },

        _ => {
            println!("Agent Anki Rust CLI（共享 anki-core 引擎）");
            println!("  agent-anki stats [--json]");
            println!("  agent-anki study-stats [--refresh] [--json]");
            println!("  agent-anki plugins [--enable <id> | --disable <id>] [--json]");
            println!("  agent-anki due [--deck <deckId>] [--json]");
            println!("  agent-anki leeches [--json]");
            println!("  agent-anki search <关键词> [--json]");
            println!("  agent-anki add --deck <deckId> --q \"问题\" --a \"答案\" [--hint \"...\"]");
            println!("  agent-anki review --card <cardId> --rating <again|hard|good|easy> [--json]");
            println!("  agent-anki undo [--json]");
            println!("  agent-anki import-anki [--path <collection.anki2>] [--json]");
            println!("  agent-anki optimize-fsrs [--path <collection.anki2>] [--json]");
            println!("  agent-anki reset-fsrs [--json]");
            println!("  agent-anki sync [--url <URL>] [--token <TOKEN>] [--json]");
            println!("  agent-anki sync-ids");
        }
    }
}
