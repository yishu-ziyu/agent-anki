use serde::{Deserialize, Serialize};

use crate::agent::linter::{lint_candidate, CandidateCard};
use crate::agent::prompts::DeckProfile;
use crate::kimi::{call_kimi_reply, extract_json_value};
use crate::models::{AppSettingsInternal, CardKind, CoreError, CoreResult, DeckCard, LintSeverity};
use crate::plugins::ResolvedProfile;

/// One remark about a card the user just made by covering part of a sentence.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardCritique {
    /// Without a default: a reply that leaves it out is unfinished, not a pass.
    pub has_issue: bool,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub question: String,
    #[serde(default)]
    pub answer: String,
}

const CRITIQUE_PROMPT: &str = r#"你是制卡编辑。用户写了一句话，遮住其中一部分，复习时靠剩下的文字想起被遮住的部分。请找出这张卡以后复习时会失效的地方。
按顺序做：
第一步，不看答案，列出空格里所有说得通的填法，写进 guesses。
第二步，对照下面的毛病，命中第一条就停：
1. 能蒙对：答案属于只有两三种可能的一组，例如涨/跌、升/降、高/低、快/慢、是/否、先/后。这种卡不懂也能猜中，应该改问原因或机制。
2. 答案不唯一：guesses 里有多个意思不同的填法都说得通。
3. 缺语境：一个月后单看这句，不知道在说什么，例如用了“它”“这个方法”。
4. 遮错地方：被遮住的是虚词或无关紧要的词。
都没有命中就放行，hasIssue 填 false。专有名词、数字、术语，只要线索够指向它，就算好卡。
有毛病时给出更好的一问一答：question 能独立看懂、不超过 40 个字，不能在题面里泄露答案；answer 不超过 40 个字，只依据用户原句和公认常识。
comment 用一句大白话直接对用户说清毛病，不超过 36 个字，不用术语，也不提 guesses。
只输出 JSON：{"guesses":["..."],"hasIssue":true,"comment":"...","question":"...","answer":"..."}"#;

pub async fn critique_covered_sentence(
    before: &str,
    target: &str,
    after: &str,
    existing: &[DeckCard],
    settings: &AppSettingsInternal,
) -> CoreResult<CardCritique> {
    let user = format!(
        "完整的话：{before}{target}{after}\n复习时看到：{before}＿＿＿{after}\n被遮住的部分：{target}"
    );
    let reply = call_kimi_reply(
        settings,
        &[("system".into(), CRITIQUE_PROMPT.into()), ("user".into(), user)],
        1.0,
        4096,
    )
    .await?;
    let value = extract_json_value(&reply.content)
        .ok_or_else(|| CoreError::External("没有读懂 AI 的回复。".into()))?;
    let critique: CardCritique = serde_json::from_value(value)
        .map_err(|_| CoreError::External("没有读懂 AI 的回复。".into()))?;
    tidy(critique, existing)
}

/// Drops a suggested card that breaks our own card rules.
fn tidy(mut c: CardCritique, existing: &[DeckCard]) -> CoreResult<CardCritique> {
    c.comment = c.comment.trim().to_string();
    if !c.has_issue {
        return Ok(CardCritique::default());
    }
    if c.comment.is_empty() {
        return Err(CoreError::External("AI 说有问题，但没说是什么。".into()));
    }
    let candidate = CandidateCard {
        kind: CardKind::Qa,
        raw_cloze: None,
        question: c.question.trim().to_string(),
        answer: c.answer.trim().to_string(),
        hint: String::new(),
        rationale: String::new(),
        depends_on_indices: Vec::new(),
        stamped_at: None,
        volatile: false,
    };
    let profile = ResolvedProfile::from_builtin(DeckProfile::Concept);
    let broken = lint_candidate(&candidate, &profile, existing, None, &[])
        .issues
        .iter()
        .any(|i| i.severity == LintSeverity::Error);
    if broken {
        c.question.clear();
        c.answer.clear();
    } else {
        c.question = candidate.question;
        c.answer = candidate.answer;
    }
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_remark_but_drops_a_broken_suggestion() {
        let c = tidy(
            CardCritique {
                has_issue: true,
                comment: "容易蒙对".into(),
                question: "".into(),
                answer: "x".into(),
            },
            &[],
        )
        .unwrap();
        assert!(c.has_issue && c.question.is_empty() && c.answer.is_empty());
    }

    #[test]
    fn an_unfinished_reply_is_not_a_pass() {
        let read = |raw: &str| serde_json::from_str::<CardCritique>(raw).map_err(|_| ()).and_then(|c| tidy(c, &[]).map_err(|_| ()));
        assert!(read(r#"{"guesses":["上升","下跌"]}"#).is_err());
        assert!(read(r#"{"hasIssue":true}"#).is_err());
        assert!(!read(r#"{"guesses":["下跌"],"hasIssue":false}"#).unwrap().has_issue);
    }
}
