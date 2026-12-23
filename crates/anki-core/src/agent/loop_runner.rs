use chrono::Utc;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::agent::linter::{lint_candidate, CandidateCard, CandidateLintResult};
use crate::agent::prompts::{
    curate_system_prompt, format_neighbors_context, material_map_system_prompt,
    repair_system_prompt, tutor_system_prompt,
};
use crate::kimi::{call_kimi_reply, extract_json_value};
use crate::markdown::format_cloze;
use crate::models::{
    AgentStepTrace, AppSettingsInternal, CardKind, CardRewriteSuggestion, CardWithState,
    CoreError, CoreResult, CurateLoopResult, DeckCard, DraftCard, LintSeverity, MaterialMapResult,
    NeighborCard, SplitCardInput, TutorMessage, TutorResponse,
};

const MAX_CURATE_LLM_CALLS: u8 = 3;

#[derive(Debug, Deserialize)]
struct CardEnvelope {
    cards: Vec<RawCandidate>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCandidate {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    raw_cloze: String,
    #[serde(default)]
    question: String,
    #[serde(default)]
    answer: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    rationale: String,
    #[serde(default)]
    depends_on_indices: Vec<usize>,
    #[serde(default)]
    volatile: bool,
    #[serde(default)]
    stamped_at: String,
}

pub async fn preview_material_map(
    text: &str,
    source: &str,
    settings: &AppSettingsInternal,
) -> CoreResult<MaterialMapResult> {
    let clipped: String = text.trim().chars().take(12_000).collect();
    if clipped.is_empty() {
        return Err(CoreError::Validation(
            "输入内容为空，请粘贴文字或选择含文字的 PDF。".into(),
        ));
    }
    let user_prompt = format!(
        "资料来源：{}\n\n请先梳理以下材料的整体图景、前置基础词与核心节点：\n{}",
        if source.trim().is_empty() {
            "手动粘贴"
        } else {
            source.trim()
        },
        clipped
    );
    let reply = call_kimi_reply(
        settings,
        &[
            ("system".into(), material_map_system_prompt()),
            ("user".into(), user_prompt),
        ],
        1.0,
        2048,
    )
    .await?;
    let val = extract_json_value(&reply.content).ok_or_else(|| {
        CoreError::External("Kimi 未返回可解析的脉络 JSON，请精简段落后重试。".into())
    })?;
    let mut map: MaterialMapResult = serde_json::from_value(val).map_err(|e| {
        CoreError::External(format!("脉络结构解析失败：{}，请重试。", e))
    })?;
    map.big_picture = map.big_picture.trim().to_string();
    map.basics = map
        .basics
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(5)
        .collect();
    for (idx, node) in map.nodes.iter_mut().enumerate() {
        if node.id.trim().is_empty() {
            node.id = format!("n{}", idx + 1);
        }
        node.title = node.title.trim().to_string();
        node.summary = node.summary.trim().to_string();
    }
    map.nodes.retain(|n| !n.title.is_empty());
    Ok(map)
}

fn parse_candidates_json(raw: &str) -> CoreResult<Vec<CandidateCard>> {
    let val = extract_json_value(raw).ok_or_else(|| {
        CoreError::External("Kimi 未返回可解析的 JSON 卡片结构，请精简段落后重试。".into())
    })?;
    let list: Vec<RawCandidate> = if let Ok(env) = serde_json::from_value::<CardEnvelope>(val.clone()) {
        env.cards
    } else if let Ok(arr) = serde_json::from_value::<Vec<RawCandidate>>(val) {
        arr
    } else {
        return Err(CoreError::External(
            "Kimi 返回的 JSON 缺少 cards 数组，请重试。".into(),
        ));
    };

    let current_ym = Utc::now().format("%Y-%m").to_string();
    Ok(list
        .into_iter()
        .map(|c| {
            let is_cloze = c.kind.trim().eq_ignore_ascii_case("cloze")
                || (!c.raw_cloze.trim().is_empty() && c.raw_cloze.contains('['));
            let raw_cloze_trimmed = c.raw_cloze.trim().to_string();
            let (kind, raw_cloze, question, answer) = if is_cloze && !raw_cloze_trimmed.is_empty() {
                let (q, a) = format_cloze(&raw_cloze_trimmed);
                (CardKind::Cloze, Some(raw_cloze_trimmed), q, a)
            } else {
                (
                    CardKind::Qa,
                    None,
                    c.question.trim().to_string(),
                    c.answer.trim().to_string(),
                )
            };
            let stamped = if !c.stamped_at.trim().is_empty() {
                Some(c.stamped_at.trim().to_string())
            } else if c.volatile {
                Some(current_ym.clone())
            } else {
                None
            };
            CandidateCard {
                kind,
                raw_cloze,
                question,
                answer,
                hint: c.hint.trim().to_string(),
                rationale: c.rationale.trim().to_string(),
                depends_on_indices: c.depends_on_indices,
                stamped_at: stamped,
                volatile: c.volatile,
            }
        })
        .collect())
}

fn candidates_fingerprint(cards: &[CandidateCard]) -> String {
    let mut h = Sha256::new();
    for c in cards {
        h.update(c.question.as_bytes());
        h.update(b"\x1f");
        h.update(c.answer.as_bytes());
        h.update(b"\x1e");
    }
    format!("{:x}", h.finalize())
}

fn lint_batch(
    cards: &[CandidateCard],
    profile: &crate::plugins::ResolvedProfile,
    existing_cards: &[DeckCard],
) -> Vec<CandidateLintResult> {
    let mut out = Vec::with_capacity(cards.len());
    for (idx, c) in cards.iter().enumerate() {
        let peers: Vec<&CandidateCard> = cards[..idx].iter().collect();
        out.push(lint_candidate(c, profile, existing_cards, None, &peers));
    }
    out
}

pub async fn curate_with_agent_loop(
    text: &str,
    source: &str,
    target_deck_id: &str,
    profile: &crate::plugins::ResolvedProfile,
    max_cards: usize,
    neighbors: &[NeighborCard],
    existing_cards: &[DeckCard],
    settings: &AppSettingsInternal,
    focus_nodes: Option<&[String]>,
    unfamiliar_basics: Option<&[String]>,
) -> CoreResult<CurateLoopResult> {
    let limit = max_cards.clamp(2, 12);
    let clipped: String = text.trim().chars().take(12_000).collect();
    if clipped.is_empty() {
        return Err(CoreError::Validation(
            "输入内容为空，请粘贴文字或选择含文字的 PDF。".into(),
        ));
    }

    let run_id = format!("run_{}", &Uuid::new_v4().simple().to_string()[..10]);
    let mut trace: Vec<AgentStepTrace> = Vec::new();
    let mut calls_used: u8 = 0;

    trace.push(AgentStepTrace {
        round: 0,
        action: "ground".into(),
        summary: format!(
            "路由模式={} ({}) · 检索到 {} 张卡库相关邻卡",
            profile.id,
            profile.label,
            neighbors.len()
        ),
    });

    // --- Round 1: Initial Generation ---
    let sys_prompt = curate_system_prompt(profile, limit);
    let mut focus_section = String::new();
    if let Some(basics) = unfamiliar_basics {
        let clean: Vec<&str> = basics.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
        if !clean.is_empty() {
            focus_section.push_str(&format!(
                "\n用户标记为「不熟」的前置基础词（请优先为它们各生成 1 张极简基础卡，并放在列表最前面以便后续卡片通过 dependsOnIndices 引用）：\n- {}\n",
                clean.join("\n- ")
            ));
        }
    }
    if let Some(nodes) = focus_nodes {
        let clean: Vec<&str> = nodes.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
        if !clean.is_empty() {
            focus_section.push_str(&format!(
                "\n用户已确认理解并勾选的核心节点（请严格只围绕这些节点制卡，忽略未勾选部分）：\n- {}\n",
                clean.join("\n- ")
            ));
        }
    }
    let user_prompt = format!(
        "资料来源：{}\n\n已有相关卡（避免重复，易混处可做对比卡）：\n{}{}\n待提炼正文：\n{}",
        if source.trim().is_empty() {
            "手动粘贴"
        } else {
            source.trim()
        },
        format_neighbors_context(neighbors),
        focus_section,
        clipped
    );

    calls_used += 1;
    let first_reply = call_kimi_reply(
        settings,
        &[("system".into(), sys_prompt), ("user".into(), user_prompt)],
        1.0,
        4096,
    )
    .await?;

    let mut frozen: Vec<CandidateCard> = Vec::new();
    let mut active: Vec<CandidateCard> = parse_candidates_json(&first_reply.content)?
        .into_iter()
        .take(limit)
        .collect();
    let mut repaired_count = 0usize;

    let mut prev_error_total = usize::MAX;
    let mut prev_fp = String::new();

    // --- Bounded Repair Loop (at most 2 repair rounds; 3 total LLM calls hard cap) ---
    loop {
        let mut combined: Vec<CandidateCard> = frozen.clone();
        combined.extend(active.clone());
        let results = lint_batch(&combined, profile, existing_cards);

        let mut next_frozen = Vec::new();
        let mut failing: Vec<(CandidateCard, CandidateLintResult)> = Vec::new();
        for (card, res) in combined.into_iter().zip(results.into_iter()) {
            if res.error_count() == 0 {
                next_frozen.push(card);
            } else {
                failing.push((card, res));
            }
        }

        let err_total: usize = failing.iter().map(|(_, r)| r.error_count()).sum();
        let fp = candidates_fingerprint(&failing.iter().map(|(c, _)| c.clone()).collect::<Vec<_>>());

        trace.push(AgentStepTrace {
            round: calls_used,
            action: "lint".into(),
            summary: format!(
                "通过 {} 张 · 触发硬检 {} 张（共 {} 项 Error）",
                next_frozen.len(),
                failing.len(),
                err_total
            ),
        });

        // Clean exit or budget/oscillation stop
        if failing.is_empty() || calls_used >= MAX_CURATE_LLM_CALLS || err_total >= prev_error_total || fp == prev_fp {
            frozen = next_frozen;
            frozen.extend(failing.into_iter().map(|(c, _)| c));
            break;
        }

        prev_error_total = err_total;
        prev_fp = fp;
        frozen = next_frozen;

        // Build compact surgical repair prompt containing ONLY failing cards + their exact error messages
        let remaining_slots = limit.saturating_sub(frozen.len()).max(1);
        let mut fail_desc = String::new();
        for (i, (c, r)) in failing.iter().enumerate() {
            let errs: Vec<String> = r
                .issues
                .iter()
                .filter(|iss| iss.severity == LintSeverity::Error)
                .map(|iss| format!("[{}] {}", iss.code, iss.message))
                .collect();
            fail_desc.push_str(&format!(
                "违例卡 #{}:\nQ: {}\nA: {}\nHint: {}\n违例原因: {}\n\n",
                i + 1,
                c.question,
                c.answer,
                c.hint,
                errs.join("；")
            ));
        }
        let frozen_titles = if frozen.is_empty() {
            "无".to_string()
        } else {
            frozen
                .iter()
                .map(|c| format!("- {}", c.question))
                .collect::<Vec<_>>()
                .join("\n")
        };

        let repair_user = format!(
            "已通过本轮质检的卡（勿重复）：\n{}\n\n已有卡库相关邻卡：\n{}\n\n请修复以下 {} 张违例卡（最多输出 {} 张，若与已有卡完全重复则直接丢弃）：\n{}",
            frozen_titles,
            format_neighbors_context(neighbors),
            failing.len(),
            remaining_slots,
            fail_desc
        );

        calls_used += 1;
        match call_kimi_reply(
            settings,
            &[
                ("system".into(), repair_system_prompt(profile)),
                ("user".into(), repair_user),
            ],
            1.0,
            4096,
        )
        .await
        {
            Ok(rep) => match parse_candidates_json(&rep.content) {
                Ok(fixed) => {
                    repaired_count += failing.len();
                    active = fixed.into_iter().take(remaining_slots).collect();
                }
                Err(_) => {
                    // Graceful degradation: preserve previous best snapshot rather than failing whole batch
                    frozen.extend(failing.into_iter().map(|(c, _)| c));
                    trace.push(AgentStepTrace {
                        round: calls_used,
                        action: "fallback".into(),
                        summary: "修复轮 JSON 解析失败，保留上一轮有效候选供人工审卡".into(),
                    });
                    break;
                }
            },
            Err(_) => {
                frozen.extend(failing.into_iter().map(|(c, _)| c));
                trace.push(AgentStepTrace {
                    round: calls_used,
                    action: "fallback".into(),
                    summary: "修复轮网络超时，保留上一轮有效候选供人工审卡".into(),
                });
                break;
            }
        }
    }

    // Final lint pass over full output so every DraftCard carries accurate up-to-date lint_notes
    let final_lints = lint_batch(&frozen, profile, existing_cards);
    let now = Utc::now().to_rfc3339();
    let deck = if target_deck_id.trim().is_empty() {
        "inbox"
    } else {
        target_deck_id.trim()
    };
    let src_label = if source.trim().is_empty() {
        "资料提炼".to_string()
    } else {
        source.trim().to_string()
    };

    // Pre-assign draft IDs so same-batch `dependsOnIndices` resolve cleanly to draft IDs
    let pre_ids: Vec<String> = (0..frozen.len())
        .map(|_| format!("d_{}", &Uuid::new_v4().simple().to_string()[..10]))
        .collect();

    let mut drafts = Vec::new();
    for (idx, (c, lr)) in frozen.into_iter().zip(final_lints.into_iter()).enumerate() {
        if c.question.is_empty() || c.answer.is_empty() {
            continue;
        }
        let depends_on_drafts: Vec<String> = c
            .depends_on_indices
            .iter()
            .filter_map(|&dep_idx| {
                if dep_idx < pre_ids.len() && dep_idx != idx {
                    Some(pre_ids[dep_idx].clone())
                } else {
                    None
                }
            })
            .collect();
        drafts.push(DraftCard {
            id: pre_ids[idx].clone(),
            deck_id: deck.to_string(),
            kind: c.kind,
            raw_cloze: c.raw_cloze,
            question: c.question,
            answer: c.answer,
            hint: c.hint,
            source: src_label.clone(),
            duplicate_of_id: lr.duplicate_of_id,
            duplicate_reason: lr.duplicate_reason,
            status: "pending".into(),
            created_at: now.clone(),
            run_id: run_id.clone(),
            profile: profile.id.clone(),
            rationale: c.rationale,
            lint_notes: lr.issues,
            depends_on_drafts,
            stamped_at: c.stamped_at,
            volatile: c.volatile,
        });
    }

    if drafts.is_empty() {
        return Err(CoreError::External(
            "这段资料里没有提炼出不重复的有效原子卡片。".into(),
        ));
    }

    Ok(CurateLoopResult {
        run_id,
        profile: profile.id.clone(),
        calls_used,
        neighbors_checked: neighbors.len(),
        repaired_count,
        drafts,
        trace,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefactorJsonEnvelope {
    #[serde(default)]
    reply: String,
    #[serde(default)]
    diagnosis: Option<String>,
    #[serde(default)]
    mistake_summary: Option<String>,
    #[serde(default)]
    action: String,
    #[serde(default)]
    rewrite: Option<RawCandidate>,
    #[serde(default)]
    split_cards: Vec<SplitCardInput>,
}

/// Card tutor + bounded Leech-Refactor Agent Loop:
/// - `explain` / `rephrase` / `chat`: single-turn fast response (1 LLM call).
/// - `rewrite`: grounds in FTS5 neighbors, outputs diagnosis + atomic rewrite OR 2-3 split cards,
///   runs deterministic linter, and executes at most 1 self-repair round if lint catches hard errors.
pub async fn run_tutor_with_agent(
    card: &CardWithState,
    messages: &[TutorMessage],
    mode: &str,
    profile: &crate::plugins::ResolvedProfile,
    neighbors: &[NeighborCard],
    existing_cards: &[DeckCard],
    settings: &AppSettingsInternal,
    personal_anchor: Option<&str>,
) -> CoreResult<TutorResponse> {
    let sys = tutor_system_prompt(card, neighbors, mode, profile, personal_anchor);
    let mut chat: Vec<(String, String)> = vec![("system".into(), sys)];
    let start = messages.len().saturating_sub(10);
    for m in &messages[start..] {
        chat.push((m.role.clone(), m.content.clone()));
    }

    if messages.is_empty() || mode != "chat" {
        match mode {
            "explain" if messages.is_empty() => chat.push((
                "user".into(),
                "这张卡我没记住，请用直白的因果链帮我讲透核心机制（不要用日常类比），并顺手给一句简短的记忆提示。".into(),
            )),
            "rewrite" => {
                let anchor_note = personal_anchor
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|a| format!("请把我的真实场景锚点「{}」融入题面括号或 hint 来破除干扰。", a))
                    .unwrap_or_default();
                chat.push((
                    "user".into(),
                    format!(
                        "请按间隔重复制卡原则诊断这张卡为什么不好记，并给出最优改写（优先带短领域前缀，或直接拆成 2 到 3 张单步原子子卡）。{}",
                        anchor_note
                    ),
                ));
            }
            "rephrase" if messages.is_empty() => chat.push((
                "user".into(),
                "请不要直接背答案，出个具体的小场景让我用自己的话复述，检验我是不是真懂了。".into(),
            )),
            _ => {}
        }
    }

    let first = call_kimi_reply(settings, &chat, 1.0, 3584).await?;
    let mut calls_used: u8 = 1;

    // Fast path for normal single-turn tutor chat
    if mode != "rewrite" {
        let fence_re = regex::Regex::new(r"(?is)```json\s*([\s\S]*?)```").unwrap();
        let mut reply = first.content.clone();
        let mut suggestion: Option<CardRewriteSuggestion> = None;
        let mut mistake_logged: Option<String> = None;

        if let Some(caps) = fence_re.captures(&first.content) {
            let full_match = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            reply = first.content.replace(full_match, "").trim().to_string();
            if let Some(body) = caps.get(1).map(|m| m.as_str().trim()) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
                    if let Some(sug_val) = v.get("suggestion") {
                        if let Ok(mut parsed) =
                            serde_json::from_value::<CardRewriteSuggestion>(sug_val.clone())
                        {
                            parsed.target_card_id = card.card.id.clone();
                            parsed.question = parsed.question.filter(|s| !s.trim().is_empty());
                            parsed.answer = parsed.answer.filter(|s| !s.trim().is_empty());
                            parsed.hint = parsed.hint.filter(|s| !s.trim().is_empty());
                            parsed.mistake_summary =
                                parsed.mistake_summary.filter(|s| !s.trim().is_empty());
                            mistake_logged = parsed.mistake_summary.clone();
                            if parsed.question.is_some()
                                || parsed.answer.is_some()
                                || parsed.hint.is_some()
                                || !parsed.split_cards.is_empty()
                            {
                                suggestion = Some(parsed);
                            }
                        }
                    }
                }
            }
        }

        return Ok(TutorResponse {
            target_card_id: card.card.id.clone(),
            reply: if reply.is_empty() { first.content } else { reply },
            suggestion,
            mistake_logged,
            calls_used,
        });
    }

    // Rewrite/Split Agent Loop with deterministic lint + max 1 auto-repair round
    let parse_refactor = |txt: &str| -> Option<RefactorJsonEnvelope> {
        let val = extract_json_value(txt)?;
        serde_json::from_value::<RefactorJsonEnvelope>(val).ok()
    };

    let Some(mut env) = parse_refactor(&first.content) else {
        return Ok(TutorResponse {
            target_card_id: card.card.id.clone(),
            reply: first.content,
            suggestion: None,
            mistake_logged: None,
            calls_used,
        });
    };

    let collect_lint = |e: &RefactorJsonEnvelope| -> Vec<crate::models::LintIssue> {
        let mut all_issues = Vec::new();
        if e.action == "split" && !e.split_cards.is_empty() {
            let cands: Vec<CandidateCard> = e
                .split_cards
                .iter()
                .map(|s| CandidateCard {
                    kind: CardKind::Qa,
                    raw_cloze: None,
                    question: s.question.clone(),
                    answer: s.answer.clone(),
                    hint: s.hint.clone().unwrap_or_default(),
                    rationale: s.rationale.clone().unwrap_or_default(),
                    depends_on_indices: Vec::new(),
                    stamped_at: None,
                    volatile: false,
                })
                .collect();
            for (idx, c) in cands.iter().enumerate() {
                let peers: Vec<&CandidateCard> = cands[..idx].iter().collect();
                let lr = lint_candidate(c, profile, existing_cards, Some(&card.card.id), &peers);
                all_issues.extend(lr.issues);
            }
        } else if let Some(ref rw) = e.rewrite {
            let c = CandidateCard {
                kind: CardKind::Qa,
                raw_cloze: None,
                question: if rw.question.trim().is_empty() {
                    card.card.question.clone()
                } else {
                    rw.question.clone()
                },
                answer: if rw.answer.trim().is_empty() {
                    card.card.answer.clone()
                } else {
                    rw.answer.clone()
                },
                hint: rw.hint.clone(),
                rationale: String::new(),
                depends_on_indices: Vec::new(),
                stamped_at: None,
                volatile: false,
            };
            let lr = lint_candidate(&c, profile, existing_cards, Some(&card.card.id), &[]);
            all_issues.extend(lr.issues);
        }
        all_issues
    };

    let mut lint_notes = collect_lint(&env);
    let hard_errors: Vec<String> = lint_notes
        .iter()
        .filter(|i| i.severity == LintSeverity::Error)
        .map(|i| format!("[{}] {}", i.code, i.message))
        .collect();

    if !hard_errors.is_empty() {
        calls_used += 1;
        let repair_msg = format!(
            "你刚才给出的重构方案未通过确定性制卡质检：{}\n请立刻修正（如果是多条清单或答案超长，改用 action=\"split\" 拆成 2 到 3 张精简单步原子子卡，每张答案 <=60 字），仍只输出同格式 JSON。",
            hard_errors.join("；")
        );
        let mut repair_chat = chat;
        repair_chat.push(("assistant".into(), first.content.clone()));
        repair_chat.push(("user".into(), repair_msg));
        if let Ok(second) = call_kimi_reply(settings, &repair_chat, 1.0, 3584).await {
            if let Some(fixed_env) = parse_refactor(&second.content) {
                let fixed_lint = collect_lint(&fixed_env);
                let fixed_errs = fixed_lint
                    .iter()
                    .filter(|i| i.severity == LintSeverity::Error)
                    .count();
                if fixed_errs <= hard_errors.len() {
                    env = fixed_env;
                    lint_notes = fixed_lint;
                }
            }
        }
    }

    let mistake_logged = env.mistake_summary.clone().filter(|s| !s.trim().is_empty());
    let mut sug = CardRewriteSuggestion {
        target_card_id: card.card.id.clone(),
        diagnosis: env.diagnosis.filter(|s| !s.trim().is_empty()),
        question: None,
        answer: None,
        hint: None,
        mistake_summary: mistake_logged.clone(),
        split_cards: Vec::new(),
        lint_notes,
    };

    if env.action == "split" && env.split_cards.len() >= 2 {
        sug.split_cards = env
            .split_cards
            .into_iter()
            .filter(|s| !s.question.trim().is_empty() && !s.answer.trim().is_empty())
            .take(4)
            .collect();
    } else if let Some(rw) = env.rewrite {
        sug.question = Some(rw.question).filter(|s| !s.trim().is_empty());
        sug.answer = Some(rw.answer).filter(|s| !s.trim().is_empty());
        sug.hint = Some(rw.hint).filter(|s| !s.trim().is_empty());
    }

    let has_action = sug.question.is_some()
        || sug.answer.is_some()
        || sug.hint.is_some()
        || sug.split_cards.len() >= 2;

    Ok(TutorResponse {
        target_card_id: card.card.id.clone(),
        reply: if env.reply.trim().is_empty() {
            sug.diagnosis
                .clone()
                .unwrap_or_else(|| "已按制卡原则整理重构方案，可直接在下方审阅并应用。".into())
        } else {
            env.reply
        },
        suggestion: if has_action { Some(sug) } else { None },
        mistake_logged,
        calls_used,
    })
}
