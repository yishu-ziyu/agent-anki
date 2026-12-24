//! Practice on a lecture page in three weights: name the hidden words, finish the sentence,
//! or explain it with only the question left. The AI picks what to hide; this file checks its picks.

use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::kimi::{call_kimi_quick, extract_json_value};
use crate::lecture::{numbers, one_line};
use crate::models::{AppSettingsInternal, CoreError, CoreResult};
use crate::workspace::Workspace;

const MAX_POINTS: usize = 8;
const MAX_QUESTIONS: usize = 5;
const WORD_CHARS: usize = 24;
const ASK_WIDTH: usize = 60;
const ANSWER_WIDTH: usize = 160;
const SAID_CHARS: usize = 1500;
/// Raise it when the instructions change, so that saved plans are made again.
const PLAN_VERSION: u32 = 5;

const TEACHING: &str = "讲解";
fn teaching() -> String {
    TEACHING.into()
}

/// One sentence worth remembering, with what each weight hides in it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DrillPoint {
    pub line: usize,
    #[serde(default)]
    pub words: Vec<String>,
    /// The opening that stays readable while the rest of the sentence is hidden; empty when it has none.
    #[serde(default)]
    pub keep: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DrillQuestion {
    pub ask: String,
    pub answer: String,
    pub lines: Vec<usize>,
    /// The words the answer turns on, which the question must not say.
    #[serde(default)]
    pub key: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DrillPlan {
    /// "讲解", or why the page has nothing to ask: "出题", "安排", "表格".
    #[serde(default = "teaching")]
    pub kind: String,
    #[serde(default)]
    pub points: Vec<DrillPoint>,
    #[serde(default)]
    pub questions: Vec<DrillQuestion>,
}

/// What the learner was looking at, and what was hidden from them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrillTask {
    /// The sentence with the hidden part as ____, or the question.
    pub shown: String,
    pub hidden: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DrillVerdict {
    pub right: bool,
    /// What is missing or wrong, in a few words.
    #[serde(default)]
    pub why: String,
}

fn bare(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

fn size(s: &str) -> usize {
    s.chars().filter(|c| c.is_alphanumeric()).count()
}

/// How long it is to read, in Chinese characters: about three letters take as much room as one.
fn width(s: &str) -> usize {
    let letters = s.chars().filter(char::is_ascii).count();
    s.chars().count() - letters + letters / 3
}

/// The piece as it stands in the line, or nothing when the AI changed even one character.
fn piece(line: &str, wanted: &str) -> Option<String> {
    let wanted = one_line(wanted);
    // Signs and brackets stay: "−|x − y|" without its minus is another formula.
    let wanted = wanted.trim_matches(|c: char| c.is_whitespace() || "，。；：、！？,.;:!?“”‘’\"'「」".contains(c));
    (!wanted.is_empty() && line.contains(wanted)).then(|| wanted.to_string())
}

/// Words after which the rest of a sentence is still a whole thing to say.
const LEADS: [&str; 12] = ["是", "指", "为", "叫", "叫做", "称为", "衡量", "包括", "说明", "表明", "is", "are"];

/// The part of the line that stays readable. The AI tends to keep all but the last word, which
/// asks nothing more than filling in that word, so it is cut back to the last comma.
fn opening(line: &str, wanted: &str, longest_word: usize) -> String {
    let quotes = |c: char| match c {
        '“' | '”' | '„' | '‟' => '"',
        '‘' | '’' => '\'',
        c => c,
    };
    let wanted = one_line(wanted);
    let n = wanted.chars().count();
    if !line.chars().map(quotes).take(n).eq(wanted.chars().map(quotes)) {
        return String::new();
    }
    let mut keep: String = line.chars().take(n).collect();
    let ends = |s: &str| s.trim_end().ends_with(['，', ',', '；', ';', '：', ':', '、']);
    let leads = LEADS.iter().any(|w| keep.trim_end().ends_with(w));
    if !ends(&keep) && !leads {
        let whole = |s: &str| {
            s.chars().filter(|c| "(（[{".contains(*c)).count() == s.chars().filter(|c| ")）]}".contains(*c)).count()
        };
        let last_stop = keep.char_indices().rev().find(|(at, c)| "，,；;：:".contains(*c) && whole(&keep[..*at]));
        if let Some((at, c)) = last_stop {
            // "Similarly," alone gives nothing to go on.
            let says = keep[..at].chars().filter(|c| !c.is_ascii() && c.is_alphanumeric()).count()
                + keep[..at].split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).count();
            if says >= 3 {
                keep.truncate(at + c.len_utf8());
            }
        }
    }
    let only_a_result = !has_han(&line[keep.len()..])
        && line.rsplit_once('=').is_some_and(|(_, result)| worked_out(line, result.trim()));
    let rest = size(line) - size(&keep);
    if !only_a_result && size(&keep) >= 3 && rest > longest_word.max(2) { keep } else { String::new() }
}

fn is_han(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

fn has_han(s: &str) -> bool {
    s.contains(is_han)
}

/// A number, a tuple of numbers, or a number with a short unit: "0.6", "3/5", "0.5 ↓", "22.89 美元".
fn is_result(w: &str) -> bool {
    let number = w.trim_end_matches(is_han);
    w.chars().count() - number.chars().count() <= 3
        && number.contains(|c: char| c.is_ascii_digit())
        && number.chars().all(|c| c.is_ascii_digit() || ".,%/−-()↑↓ ".contains(c))
}

/// The page computes w right there, for one example: with other givens it would be another number.
/// "c = 1" and "b ≈ 0.75" are set, not computed, and stay worth knowing.
fn worked_out(line: &str, w: &str) -> bool {
    if !is_result(w) {
        return false;
    }
    let solution = w.starts_with('(') && w.contains(',');
    line.match_indices(w).any(|(at, _)| {
        let before = &line[..at];
        if solution && before.contains('=') {
            return true;
        }
        let Some(left) = before.trim_end_matches([' ', '(', '（']).strip_suffix(['=', '≈']) else { return false };
        if left.trim_end().ends_with(|c: char| c.is_ascii_digit() || ")）%".contains(c)) {
            return true;
        }
        let clause = left.rsplit(['。', '；']).next().unwrap_or(left);
        // "⇒ q = 0.6" solves for q; "⇒ 经济利润 = 0" states a conclusion.
        ["解得", "求得", "算得"].iter().any(|m| clause.contains(m))
            || clause.rfind(['⇒', '∴']).is_some_and(|from| !has_han(&clause[from..]))
    })
}

/// Drop everything the page cannot back, and everything that leaves nothing to go by.
fn check_plan(plan: DrillPlan, lines: &[String], page: &str) -> DrillPlan {
    let mut points: Vec<DrillPoint> = Vec::new();
    for p in plan.points {
        let Some(line) = lines.get(p.line).map(|l| one_line(l)) else { continue };
        if points.iter().any(|q| q.line == p.line) {
            continue;
        }
        let mut words: Vec<String> = Vec::new();
        for w in p.words.iter().filter_map(|w| piece(&line, w)) {
            let label = line.strip_prefix(w.as_str()).is_some_and(|r| r.trim_start().starts_with(['：', ':']));
            // One letter or "min" out of a formula says nothing by itself.
            let symbol = w.is_ascii()
                && !w.contains(|c: char| c.is_ascii_digit())
                && (size(&w) <= 1 || ["min", "max", "log", "ln", "exp", "lim"].contains(&w.as_str()));
            let fits = !label && !symbol && !worked_out(&line, &w) && w.chars().count() <= WORD_CHARS && size(&w) * 2 <= size(&line);
            if fits && !words.iter().any(|o| o.contains(&w) || w.contains(o.as_str())) {
                words.push(w);
            }
        }
        words.truncate(2);
        // Side by side, two blanks leave nothing to tell them by: "获取____和____的观测值".
        if let [a, b] = words.as_slice() {
            let (at_a, at_b) = (line.find(a.as_str()).unwrap_or(0), line.find(b.as_str()).unwrap_or(0));
            let (first, end, second) = if at_a < at_b { (0, at_a + a.len(), at_b) } else { (1, at_b + b.len(), at_a) };
            if line.get(end..second).is_none_or(|between| size(between) <= 1) {
                words.remove(first);
            }
        }
        let keep = opening(&line, &p.keep, words.iter().map(|w| size(w)).max().unwrap_or(0));
        if !words.is_empty() || !keep.is_empty() {
            points.push(DrillPoint { line: p.line, words, keep });
        }
        if points.len() == MAX_POINTS {
            break;
        }
    }
    points.sort_by_key(|p| p.line);

    let known = numbers(page);
    let questions = plan
        .questions
        .into_iter()
        .map(|q| DrillQuestion {
            key: one_line(&q.key),
            ask: one_line(&q.ask),
            answer: one_line(&q.answer),
            lines: q.lines.into_iter().filter(|l| *l < lines.len()).collect(),
        })
        .filter(|q| {
            let (ask, answer) = (bare(&q.ask), bare(&q.answer));
            !ask.is_empty()
                && !answer.is_empty()
                && !q.lines.is_empty()
                && !["这一页", "这页", "这道题", "这一条"].iter().any(|w| q.ask.contains(w))
                && width(&q.ask) <= ASK_WIDTH
                && width(&q.answer) <= ANSWER_WIDTH
                && !(size(&q.answer) >= 3 && ask.contains(&answer))
                && !(size(&q.key) >= 2 && ask.contains(&bare(&q.key)))
                && !q.lines.iter().any(|l| worked_out(&one_line(&lines[*l]), &q.key))
                && numbers(&q.answer).iter().all(|n| known.contains(n))
        })
        .take(MAX_QUESTIONS)
        .collect();
    DrillPlan { kind: plan.kind, points, questions }
}

#[derive(Debug, Deserialize)]
struct AnswerCheck {
    n: usize,
    /// The words of the page that answer the question, found without going by the drafted answer.
    #[serde(default)]
    found: String,
    #[serde(default)]
    fits: bool,
}

#[derive(Debug, Deserialize)]
struct AnswerChecks {
    checks: Vec<AnswerCheck>,
}

/// Whether the page really says this, piece by piece: a quote may run over several lines.
fn on_page(page: &str, quote: &str) -> bool {
    let page = bare(page);
    let mut pieces = quote.split(|c: char| "\n，。；;！？…".contains(c)).map(bare).filter(|p| !p.is_empty()).peekable();
    pieces.peek().is_some() && pieces.all(|p| page.contains(&p))
}

/// "几个候选人" is answered by a sentence about 候选人, not by one that counts something else.
fn counts_the_same(ask: &str, found: &str) -> bool {
    let Some(at) = ["几", "多少"].iter().find_map(|w| ask.find(w).map(|at| at + w.len())) else { return true };
    let mut rest = ask[at..].chars();
    if !rest.next().is_some_and(|c| "个种家位名条类座项步".contains(c)) {
        return true;
    }
    let thing: String = rest.take_while(|c| c.is_alphanumeric()).take(2).collect();
    thing.chars().count() < 2 || found.contains(&thing)
}

/// Only questions whose answer was found again on the page. One the check skipped goes too:
/// a wrong answer would be learnt by heart.
fn backed(questions: Vec<DrillQuestion>, checks: &[AnswerCheck], page: &str) -> Vec<DrillQuestion> {
    questions
        .into_iter()
        .enumerate()
        .filter(|(n, q)| {
            let mut of = checks.iter().filter(|c| c.n == *n).peekable();
            of.peek().is_some() && of.all(|c| c.fits && on_page(page, &c.found) && counts_the_same(&q.ask, &c.found))
        })
        .map(|(_, q)| q)
        .collect()
}

/// Ask again, apart from the drafting, what the page answers to each question.
async fn check_answers(
    settings: &AppSettingsInternal,
    questions: &[DrillQuestion],
    page: &str,
) -> CoreResult<Vec<AnswerCheck>> {
    let system = include_str!("../prompts/drill-check.txt");
    let asked: Vec<_> = questions
        .iter()
        .enumerate()
        .map(|(n, q)| json!({ "n": n, "ask": q.ask, "answer": q.answer }))
        .collect();
    let user = json!({ "page": page, "questions": asked }).to_string();
    let reply = call_kimi_quick(
        settings,
        &[("system".into(), system.into()), ("user".into(), user)],
        2000,
    )
    .await?;
    extract_json_value(&reply.content)
        .and_then(|v| serde_json::from_value(v).ok())
        .map(|c: AnswerChecks| c.checks)
        .ok_or_else(|| CoreError::External("AI 没有按格式回答。".into()))
}

async fn make_plan(
    settings: &AppSettingsInternal,
    lines: &[String],
    others: &[String],
) -> CoreResult<DrillPlan> {
    let system = include_str!("../prompts/drill-plan.txt");
    let numbered: Vec<_> = lines
        .iter()
        .enumerate()
        .map(|(line, text)| json!({ "line": line, "text": one_line(text) }))
        .collect();
    let user = json!({ "lines": numbered, "others": others }).to_string();
    let reply = call_kimi_quick(
        settings,
        &[("system".into(), system.into()), ("user".into(), user)],
        3000,
    )
    .await?;
    let plan: DrillPlan = extract_json_value(&reply.content)
        .and_then(|v| serde_json::from_value(v).ok())
        .ok_or_else(|| CoreError::External("AI 没有按格式回答。".into()))?;
    // It names the kind of page rightly but does not always leave such a page empty itself.
    if plan.kind != TEACHING {
        return Ok(DrillPlan { kind: plan.kind, ..DrillPlan::default() });
    }
    let page = [lines, others].concat().join("\n");
    let mut plan = check_plan(plan, lines, &page);
    if !plan.questions.is_empty() {
        let checks = check_answers(settings, &plan.questions, &page).await?;
        plan.questions = backed(plan.questions, &checks, &page);
    }
    Ok(plan)
}

async fn judge(
    settings: &AppSettingsInternal,
    task: &DrillTask,
    source: &str,
    said: &str,
) -> CoreResult<DrillVerdict> {
    let system = include_str!("../prompts/drill-judge.txt");
    let said: String = said.chars().take(SAID_CHARS).collect();
    let user = json!({
        "shown": task.shown, "hidden": task.hidden, "source": source, "said": said
    })
    .to_string();
    let reply = call_kimi_quick(
        settings,
        &[("system".into(), system.into()), ("user".into(), user)],
        400,
    )
    .await?;
    extract_json_value(&reply.content)
        .and_then(|v| serde_json::from_value(v).ok())
        .map(|v: DrillVerdict| DrillVerdict { why: one_line(&v.why), ..v })
        .ok_or_else(|| CoreError::External("AI 没有按格式回答。".into()))
}

#[derive(Serialize, Deserialize)]
struct SavedPlan {
    of: String,
    plan: DrillPlan,
}

impl Workspace {
    fn plan_path(&self, file: &str, page: u32) -> CoreResult<PathBuf> {
        self.lecture_path(file)?;
        Ok(self.root_dir.join("lectures").join(".drill").join(file).join(format!("{page}.json")))
    }

    /// What to hide and ask on this page. Made once, then kept beside the lecture.
    pub async fn plan_drill(
        &self,
        file: &str,
        page: u32,
        lines: &[String],
        others: &[String],
    ) -> CoreResult<DrillPlan> {
        let path = self.plan_path(file, page)?;
        let of = format!("{:x}", Sha256::digest(format!("{PLAN_VERSION}\n{}", lines.join("\n"))));
        let saved = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<SavedPlan>(&b).ok());
        if let Some(saved) = saved.filter(|s| s.of == of) {
            return Ok(saved.plan);
        }
        let settings = self.get_internal_settings()?;
        let plan = make_plan(&settings, lines, others).await?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(path, serde_json::to_vec(&SavedPlan { of, plan: plan.clone() })?)?;
        Ok(plan)
    }

    pub async fn judge_drill(&self, task: &DrillTask, source: &str, said: &str) -> CoreResult<DrillVerdict> {
        let settings = self.get_internal_settings()?;
        judge(&settings, task, source, said).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(raw: &str) -> DrillPlan {
        serde_json::from_str(raw).unwrap()
    }

    #[test]
    fn the_second_half_is_more_than_its_last_word() {
        let line = "需求定理表明，一种物品价格下降，将会使其需求量增加。";
        assert_eq!(opening(line, "需求定理表明，一种物品价格下降，将会使其需求量", 2), "需求定理表明，一种物品价格下降，");
        let line = "从心理学上看，网络成瘾是指持续性强迫从事网络活动";
        assert_eq!(opening(line, "从心理学上看，网络成瘾是指", 5), "从心理学上看，网络成瘾是指");
        assert_eq!(opening("对近在咫尺的人也用微信", "对", 4), "");
        assert_eq!(opening("“强”是指 x 大于 y 的情况", "\"强\"是指", 1), "“强”是指".chars().take(5).collect::<String>());
    }

    #[test]
    fn keeps_only_what_the_page_says() {
        let lines = vec!["价格下降，将会使需求量增加。".to_string(), "弹性大于1，叫富有弹性。".to_string()];
        let got = check_plan(
            plan(
                r#"{"points":[
                {"line":1,"words":["富有弹性","弹性大于1，叫富有弹性"],"keep":"弹性大于1，"},
                {"line":0,"words":["增加","减少"],"keep":"价格下降，将会使需求量"},
                {"line":7,"words":["增加"]}],
                "questions":[
                {"ask":"价格降了，需求量会怎么变？","answer":"增加","lines":[0]},
                {"ask":"弹性大于几叫富有弹性？","answer":"大于2","lines":[1]},
                {"ask":"需求量增加吗？","answer":"需求量增加","lines":[0]}]}"#,
            ),
            &lines,
            &lines.join("\n"),
        );
        assert_eq!(got.points.iter().map(|p| p.line).collect::<Vec<_>>(), [0, 1]);
        assert_eq!(got.points[0].words, ["增加"]);
        assert_eq!(got.points[0].keep, "价格下降，");
        assert_eq!(got.points[1].words, ["富有弹性"]);
        assert_eq!(got.points[1].keep, "弹性大于1，");
        assert_eq!(got.questions.len(), 1);
    }

    #[test]
    fn asks_only_what_the_page_answers() {
        let page = "存在多个纳什均衡\n当有奇数个选民，并且候选人位于正中间时";
        let q = |ask: &str| DrillQuestion { ask: ask.into(), answer: "略".into(), lines: vec![0], key: String::new() };
        let checks: AnswerChecks = serde_json::from_str(
            r#"{"checks":[{"n":0,"wants":"候选人的人数","found":"","fits":true},
            {"n":1,"found":"当有奇数个选民，并且候选人位于正中间时","fits":true},
            {"n":2,"found":"存在多个纳什均衡","fits":false},
            {"n":3,"found":"候选人有两个","fits":true}]}"#,
        )
        .unwrap();
        let got = backed(vec![q("a"), q("b"), q("c"), q("d"), q("e")], &checks.checks, page);
        assert_eq!(got.iter().map(|q| q.ask.as_str()).collect::<Vec<_>>(), ["b"]);
        assert!(!counts_the_same("纳什均衡里可以有几个候选人？", "存在多个纳什均衡"));
        assert!(counts_the_same("一共有几种解释？", "概率的三种解释"));
        assert!(counts_the_same("玩家有几家、生产什么？", "两家公司生产同一种产品"));
    }

    #[test]
    fn a_question_does_not_say_its_answer_and_blanks_stay_apart() {
        let lines = vec!["用规划求解求出最小的误差。".to_string(), "获取自变量和因变量的观测值".to_string()];
        let got = check_plan(
            plan(
                r#"{"points":[{"line":1,"words":["因变量","自变量"]}],
                "questions":[
                {"ask":"规划求解里用什么求最小的误差？","answer":"用规划求解求出","key":"规划求解","lines":[0]},
                {"ask":"用什么求最小的误差？","answer":"用规划求解求出","key":"规划求解","lines":[0]}]}"#,
            ),
            &lines,
            &lines.join("\n"),
        );
        assert_eq!(got.kind, TEACHING);
        assert_eq!(got.points[0].words, ["因变量"]);
        assert_eq!(got.questions.len(), 1);
        assert_eq!(got.questions[0].ask, "用什么求最小的误差？");
    }

    fn hides(line: &str, w: &str) -> bool {
        let raw = json!({ "points": [{ "line": 0, "words": [w] }] }).to_string();
        let got = check_plan(plan(&raw), &[line.to_string()], line);
        got.points.iter().any(|p| p.words.iter().any(|x| x == w))
    }

    #[test]
    fn numbers_worked_out_in_an_example_are_not_for_learning() {
        for (line, w) in [
            ("如果 V 在纳什均衡中采取混合策略，则选择 L 和 R 的期望效用必须相等，即 E[UV (L, q)] = E[UV (R, q)] ⇒ q = 0.6", "0.6"),
            ("E[US (p, ℓ)] = E[US (p, r )] ⇒ p = 0.7", "0.7"),
            ("NE = ((0.7, 0.3), (0.6, 0.4))", "(0.6, 0.4)"),
            ("E[UV (L, q)] = E[UV (R, q)] ⇒ q = 0.5 ↓", "0.5 ↓"),
            ("求得 x = 2/5 和 y = 3/5", "3/5"),
            ("因此，单位成本为 2060/90 = 22.89 美元", "22.89 美元"),
            ("见面概率 = 2/3 ∗ 1/3 + 1/3 ∗ 2/3 = 4/9（超过一半的概率见不到）", "4/9"),
            ("投资回报率下降了（1/1 = 100% > 1.9/3 ≈ 63%）", "63%"),
            ("第一四分位数是排名为 (0.25)(40)+0.5= 10.5的观测值", "10.5"),
        ] {
            assert!(!hides(line, w), "{w} in {line}");
        }
    }

    #[test]
    fn numbers_that_are_set_are_for_learning() {
        for (line, w) in [
            ("最后一个字节的延续位 c = 1", "1"),
            ("当 r = 1 时，负二项分布就是几何分布", "1"),
            ("p(s) = 0 意味着不会选择纯策略 s", "不会选择"),
            ("弹性大于 1，叫富有弹性", "大于 1"),
            ("参数 b 通常取 b ≈ 0.75", "0.75"),
            ("一般把平滑常数定为 a = 0.3", "0.3"),
            ("完全竞争市场长期均衡 ⇒ 经济利润 = 0", "0"),
            ("求得 s∗₁ = 1 + bs₂", "1 + bs₂"),
        ] {
            assert!(hides(line, w), "{w} in {line}");
        }
    }

    #[test]
    fn worked_out_numbers_are_not_asked_for_in_other_ways() {
        let line = "E[US (p, ℓ)] = E[US (p, r )] ⇒ p = 0.7";
        let got = check_plan(
            plan(r#"{"questions":[{"ask":"p 是多少？","answer":"p = 0.7","key":"0.7","lines":[0]}]}"#),
            &[line.to_string()],
            line,
        );
        assert!(got.questions.is_empty());
        assert_eq!(opening(line, "E[US (p, ℓ)] = E[US (p,", 2), "");
        assert_eq!(opening(line, "E[US (p, ℓ)] = E[US (p, r )]", 2), "");
        let line = "当 E[US (p, ℓ)] = E[US (p, r )] 时，两种打法一样好，怎么选都行";
        assert_eq!(opening(line, "当 E[US (p, ℓ)] = E[US (p, r )] 时，两种打法一样好", 2), "当 E[US (p, ℓ)] = E[US (p, r )] 时，");
    }
}
