use std::collections::HashSet;

use regex::Regex;

use crate::agent::prompts::DeckProfile;
use crate::db::tokenize_for_fts;
use crate::models::{CardKind, DeckCard, LintIssue, LintSeverity};

pub const CONCEPT_SOFT_CHAR_LIMIT: usize = 60;
pub const CONCEPT_HARD_CHAR_LIMIT: usize = 100;

#[derive(Debug, Clone)]
pub struct CandidateCard {
    pub kind: CardKind,
    pub raw_cloze: Option<String>,
    pub question: String,
    pub answer: String,
    pub hint: String,
    pub rationale: String,
    pub depends_on_indices: Vec<usize>,
    pub stamped_at: Option<String>,
    pub volatile: bool,
}

#[derive(Debug, Clone)]
pub struct CandidateLintResult {
    pub issues: Vec<LintIssue>,
    pub duplicate_of_id: Option<String>,
    pub duplicate_reason: Option<String>,
}

impl CandidateLintResult {
    pub fn error_count(&self) -> usize {
        self.issues
            .iter()
            .filter(|i| i.severity == LintSeverity::Error)
            .count()
    }
}

/// Strip image URLs, audio tags, link targets, and LaTeX markup syntax (preserving readable symbols)
/// so equations and media tags never falsely trip visible length or enumeration checks.
pub fn visible_char_count(text: &str) -> usize {
    let img_re = Regex::new(r"!\[[^\]]*\]\([^)]+\)").unwrap();
    let audio_re = Regex::new(r"\[音频:\s*[^\]]+\]").unwrap();
    let link_re = Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap();
    let tex_cmd_re = Regex::new(r"\\[a-zA-Z]+").unwrap();
    let s1 = img_re.replace_all(text, "");
    let s2 = audio_re.replace_all(&s1, "");
    let s3 = link_re.replace_all(&s2, "$1");
    let s4 = tex_cmd_re.replace_all(&s3, "x");
    s4.chars()
        .filter(|c| !matches!(c, '*' | '_' | '`' | '#' | '>' | '$' | '{' | '}' | '\\' | '\r' | '\n'))
        .count()
}

/// Strip fenced code blocks and display math blocks so code/math lines never trigger prose list false positives.
fn strip_non_prose_blocks(text: &str) -> String {
    let code_re = Regex::new(r"(?s)```.*?```").unwrap();
    let math_block_re = Regex::new(r"(?s)\$\$.*?\$\$|\\\[.*?\\\]").unwrap();
    let no_code = code_re.replace_all(text, "");
    math_block_re.replace_all(&no_code, "").into_owned()
}

fn count_enumeration_items(answer: &str) -> usize {
    let clean = strip_non_prose_blocks(answer);
    let line_list_re = Regex::new(r"(?m)^\s*(?:(?:\d{1,2}[.、)）])|(?:[①②③④⑤⑥⑦⑧⑨⑩])|(?:[-*•]\s+))").unwrap();
    let line_hits = line_list_re.find_iter(&clean).count();
    if line_hits >= 2 {
        return line_hits;
    }
    let inline_num_re = Regex::new(r"(?:^|[\s；;，,])(?:[1-9][.、)）]|[①②③④⑤⑥])").unwrap();
    inline_num_re.find_iter(&clean).count()
}

fn is_list_question(question: &str) -> bool {
    let re = Regex::new(r"(哪几个|有哪几|哪几[条种点层项步个]|列举|列出.*?(要点|特点|原则|步骤|要素)|简述.*?(特点|步骤|原因))").unwrap();
    re.is_match(question)
}

fn is_yes_no_trap(question: &str, answer_visible_len: usize) -> bool {
    if answer_visible_len > 28 {
        return false;
    }
    let q = question.trim();
    if q.contains("为什么") || q.contains("如何") || q.contains("怎么") || q.contains("区别") {
        return false;
    }
    let zh_re = Regex::new(r"(是不是|对不对|能否|可不可以|是否).*[？?]?$").unwrap();
    let en_re = Regex::new(r"(?i)^(is|are|does|do|can|will|should)\b.+\?$").unwrap();
    zh_re.is_match(q) || en_re.is_match(q)
}

fn has_dangling_reference(question: &str) -> bool {
    // Only an actual IMAGE anchors visual references ("图中"); audio alone does NOT anchor "上述模型"
    if question.contains("![") {
        return false;
    }
    let q = question.trim();
    let re = Regex::new(r"^(文中|文章中|上述|以上|该模型|该方法|这种做法|这一机制|它|他们|this paper|the above|it\b)").unwrap();
    re.is_match(q)
}

fn has_context_prefix(question: &str) -> bool {
    let q = question.trim();
    let re = Regex::new(r"^[^\s：:]{1,18}[：:]").unwrap();
    re.is_match(q)
}

fn extract_cloze_targets(raw_cloze: &str) -> Vec<String> {
    let re = Regex::new(r"\[([^\]]+)\]").unwrap();
    re.captures_iter(raw_cloze)
        .filter_map(|caps| {
            let inner = caps.get(1)?.as_str();
            let target = inner.split('|').next().unwrap_or(inner).trim();
            if target.is_empty() {
                None
            } else {
                Some(target.to_string())
            }
        })
        .collect()
}

fn token_jaccard(a: &str, b: &str) -> f64 {
    let sa: HashSet<String> = tokenize_for_fts(a).into_iter().collect();
    let sb: HashSet<String> = tokenize_for_fts(b).into_iter().collect();
    if sa.is_empty() || sb.is_empty() {
        return 0.0;
    }
    let inter = sa.intersection(&sb).count();
    let union = sa.len() + sb.len() - inter;
    if union == 0 {
        0.0
    } else {
        inter as f64 / union as f64
    }
}

pub fn lint_candidate(
    cand: &CandidateCard,
    profile: &crate::plugins::ResolvedProfile,
    existing_cards: &[DeckCard],
    exclude_card_id: Option<&str>,
    peer_candidates: &[&CandidateCard],
) -> CandidateLintResult {
    let mut issues = Vec::new();
    let q = cand.question.trim();
    let a = cand.answer.trim();

    if q.is_empty() {
        issues.push(LintIssue {
            code: "EMPTY_QUESTION".into(),
            field: "question".into(),
            severity: LintSeverity::Error,
            message: "问题不能为空".into(),
        });
    }
    if a.is_empty() {
        issues.push(LintIssue {
            code: "EMPTY_ANSWER".into(),
            field: "answer".into(),
            severity: LintSeverity::Error,
            message: "答案不能为空".into(),
        });
    }
    if !q.is_empty() && !a.is_empty() && q == a {
        issues.push(LintIssue {
            code: "ECHO_ANSWER".into(),
            field: "answer".into(),
            severity: LintSeverity::Error,
            message: "答案与问题完全重复，缺乏有效回忆信息".into(),
        });
    }

    let a_len = visible_char_count(a);
    let enum_cnt = count_enumeration_items(a);
    let is_cloze = cand.kind == CardKind::Cloze;
    let cloze_targets = if is_cloze {
        cand.raw_cloze
            .as_deref()
            .map(extract_cloze_targets)
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    if is_cloze {
        if cloze_targets.is_empty() {
            issues.push(LintIssue {
                code: "CLOZE_MISSING_BLANK".into(),
                field: "question".into(),
                severity: LintSeverity::Error,
                message: "完形填空卡缺少 [目标|提示] 挖空标记".into(),
            });
        } else if cloze_targets.len() > 2 {
            issues.push(LintIssue {
                code: "CLOZE_TOO_MANY_HOLES".into(),
                field: "question".into(),
                severity: LintSeverity::Warning,
                message: format!(
                    "单张完形卡挖空 {} 处，建议每张只挖 1-2 处以保最小信息原则",
                    cloze_targets.len()
                ),
            });
        }
    }

    let effective_a_len = if is_cloze && !cloze_targets.is_empty() {
        visible_char_count(&cloze_targets.join(" "))
    } else {
        a_len
    };

    match profile.base {
        DeckProfile::Concept => {
            if !is_cloze
                && !profile.allow_enumeration
                && (enum_cnt >= 3 || (is_list_question(q) && enum_cnt >= 2))
            {
                issues.push(LintIssue {
                    code: "LIST_ENUMERATION".into(),
                    field: "answer".into(),
                    severity: LintSeverity::Error,
                    message: format!(
                        "检测到多条清单枚举（{} 项），违反最小信息原则，应拆为多张独立单点卡",
                        enum_cnt
                    ),
                });
            }
            if effective_a_len > profile.answer_hard_chars {
                issues.push(LintIssue {
                    code: "ANSWER_BLOAT".into(),
                    field: "answer".into(),
                    severity: LintSeverity::Error,
                    message: format!(
                        "答案过长（约 {} 可见字，硬上限 {}），易触发模糊通过，请压缩主干或拆卡并将背景移入 hint",
                        effective_a_len, profile.answer_hard_chars
                    ),
                });
            } else if effective_a_len > profile.answer_soft_chars {
                issues.push(LintIssue {
                    code: "ANSWER_SOFT_LONG".into(),
                    field: "answer".into(),
                    severity: LintSeverity::Warning,
                    message: format!(
                        "答案略长（约 {} 可见字，建议 <= {} 字以保 10-15 秒闭环）",
                        effective_a_len, profile.answer_soft_chars
                    ),
                });
            }
            if !is_cloze && is_yes_no_trap(q, effective_a_len) {
                issues.push(LintIssue {
                    code: "YES_NO_TRAP".into(),
                    field: "question".into(),
                    severity: LintSeverity::Warning,
                    message: "疑似是非题，建议改问机制、原因或边界条件".into(),
                });
            }
            if has_dangling_reference(q) {
                issues.push(LintIssue {
                    code: "DANGLING_CONTEXT".into(),
                    field: "question".into(),
                    severity: LintSeverity::Warning,
                    message: "问题含未锚定指代（如文中/上述/它），建议补足独立语境".into(),
                });
            }
        }
        DeckProfile::Language => {
            let word_count = q.split_whitespace().count();
            let has_cjk = q.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
            if !has_cjk && word_count < 3 && q.chars().count() < 16 {
                issues.push(LintIssue {
                    code: "LANGUAGE_BARE_WORD".into(),
                    field: "question".into(),
                    severity: LintSeverity::Error,
                    message: "语言卡正面是孤立单词，请改用含 1 个目标表达的完整地道原句（Sentence Mining）".into(),
                });
            }
            if a_len > profile.answer_hard_chars {
                issues.push(LintIssue {
                    code: "ANSWER_BLOAT".into(),
                    field: "answer".into(),
                    severity: LintSeverity::Warning,
                    message: format!("释义偏长（约 {} 字），建议聚焦本句语境义与搭配", a_len),
                });
            }
        }
    }

    // Intra-batch duplicate check against earlier peers
    for peer in peer_candidates {
        let sim = token_jaccard(q, &peer.question);
        if sim >= 0.62 {
            issues.push(LintIssue {
                code: "BATCH_DUPLICATE".into(),
                field: "question".into(),
                severity: LintSeverity::Error,
                message: format!(
                    "与本批另一张候选卡高度重复（约 {}%）：「{}」",
                    (sim * 100.0).round() as i64,
                    peer.question.chars().take(28).collect::<String>()
                ),
            });
            break;
        }
    }

    // Existing library duplicate / confusable neighbor check
    let mut best_score = 0.0;
    let mut best_card: Option<&DeckCard> = None;
    let qa = format!("{} {}", q, a);

    for existing in existing_cards {
        if existing.is_retired() || exclude_card_id == Some(existing.id.as_str()) {
            continue;
        }
        let q_sim = token_jaccard(q, &existing.question);
        let qa_sim = token_jaccard(&qa, &format!("{} {}", existing.question, existing.answer));
        let score = q_sim.max(qa_sim * 0.92);
        if score > best_score {
            best_score = score;
            best_card = Some(existing);
        }
    }

    let mut duplicate_of_id = None;
    let mut duplicate_reason = None;
    if let Some(ex) = best_card {
        let pct = (best_score * 100.0).round() as i64;
        let preview: String = ex.question.chars().take(32).collect();
        if best_score >= 0.58 {
            let msg = format!("与《{}》中已有卡几乎重复（约 {}%）：「{}」", ex.deck_name, pct, preview);
            duplicate_of_id = Some(ex.id.clone());
            duplicate_reason = Some(msg.clone());
            issues.push(LintIssue {
                code: "EXACT_DUPLICATE".into(),
                field: "question".into(),
                severity: LintSeverity::Error,
                message: msg,
            });
        } else if best_score >= 0.34 {
            let msg = format!("与《{}》邻卡相近（约 {}%），注意辨析防混淆：「{}」", ex.deck_name, pct, preview);
            duplicate_of_id = Some(ex.id.clone());
            duplicate_reason = Some(msg.clone());
            issues.push(LintIssue {
                code: "CONFUSABLE_NEIGHBOR".into(),
                field: "question".into(),
                severity: LintSeverity::Warning,
                message: msg,
            });
            if profile.base == DeckProfile::Concept && !has_context_prefix(q) {
                issues.push(LintIssue {
                    code: "MISSING_CONTEXT_PREFIX".into(),
                    field: "question".into(),
                    severity: LintSeverity::Warning,
                    message: "与邻卡易混淆，建议题面以短领域前缀开头（如「RAG:」「FSRS:」）".into(),
                });
            }
        }
    }

    CandidateLintResult {
        issues,
        duplicate_of_id,
        duplicate_reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::ResolvedProfile;

    fn make_cand(q: &str, a: &str) -> CandidateCard {
        CandidateCard {
            kind: CardKind::Qa,
            raw_cloze: None,
            question: q.into(),
            answer: a.into(),
            hint: String::new(),
            rationale: String::new(),
            depends_on_indices: Vec::new(),
            stamped_at: None,
            volatile: false,
        }
    }

    #[test]
    fn enforces_tightened_concept_limits() {
        let profile = ResolvedProfile::from_builtin(DeckProfile::Concept);
        let short = make_cand("RAG: 相比微调的核心优势？", "知识可实时更新且可追溯来源");
        assert_eq!(lint_candidate(&short, &profile, &[], None, &[]).issues.len(), 0);

        let long_a = "这是一个超过一百个可见字符的冗长答案示例，里面塞进了定义、优缺点、多个并列场景和一堆不必要的背景修饰，复习时很容易因为记住一半而模糊通过，违反最小信息原则，必须按因果链拆成多张单步卡片来分别记忆和排期。";
        let bloated = make_cand("RAG: 什么是 RAG？", long_a);
        let res = lint_candidate(&bloated, &profile, &[], None, &[]);
        assert!(res.issues.iter().any(|i| i.code == "ANSWER_BLOAT"));
    }

    #[test]
    fn validates_cloze_holes_and_target_length() {
        let profile = ResolvedProfile::from_builtin(DeckProfile::Concept);
        let good_cloze = CandidateCard {
            kind: CardKind::Cloze,
            raw_cloze: Some("HTTP: 幂等且用于完整替换资源的请求方法是 [PUT|方法]".into()),
            question: "HTTP: 幂等且用于完整替换资源的请求方法是 [……(方法)]".into(),
            answer: "HTTP: 幂等且用于完整替换资源的请求方法是 **PUT**".into(),
            hint: String::new(),
            rationale: String::new(),
            depends_on_indices: Vec::new(),
            stamped_at: None,
            volatile: false,
        };
        assert_eq!(lint_candidate(&good_cloze, &profile, &[], None, &[]).issues.len(), 0);

        let broken_cloze = CandidateCard {
            kind: CardKind::Cloze,
            raw_cloze: Some("没有挖空括号的句子".into()),
            question: "没有挖空括号的句子".into(),
            answer: "没有挖空括号的句子".into(),
            hint: String::new(),
            rationale: String::new(),
            depends_on_indices: Vec::new(),
            stamped_at: None,
            volatile: false,
        };
        let res = lint_candidate(&broken_cloze, &profile, &[], None, &[]);
        assert!(res.issues.iter().any(|i| i.code == "CLOZE_MISSING_BLANK"));
    }

    #[test]
    fn warns_missing_context_prefix_on_confusable_neighbor() {
        let profile = ResolvedProfile::from_builtin(DeckProfile::Concept);
        let existing = vec![DeckCard {
            id: "c_old".into(),
            deck_id: "ai".into(),
            deck_name: "AI基础".into(),
            file_path: "ai.md".into(),
            line_start: 1,
            kind: CardKind::Qa,
            question: "模型漂移的数据分布变化是什么原因？".into(),
            answer: "线上输入数据分布发生变化".into(),
            raw_cloze: None,
            hint: None,
            source: None,
            depends: Vec::new(),
            anki_cid: None,
            meta: None,
        }];
        let cand = make_cand("模型漂移的数据分布变化有什么后果？", "旧模型预测准确率下降");
        let res = lint_candidate(&cand, &profile, &existing, None, &[]);
        assert!(res.issues.iter().any(|i| i.code == "CONFUSABLE_NEIGHBOR"));
        assert!(res.issues.iter().any(|i| i.code == "MISSING_CONTEXT_PREFIX"));
    }
}
