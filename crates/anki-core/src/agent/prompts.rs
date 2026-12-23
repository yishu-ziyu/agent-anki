use crate::models::{CardWithState, NeighborCard};
use crate::plugins::ResolvedProfile;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeckProfile {
    Concept,
    Language,
}

impl DeckProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            DeckProfile::Concept => "concept",
            DeckProfile::Language => "language",
        }
    }

    pub fn detect(deck_id: &str, explicit: Option<&str>) -> Self {
        if let Some(raw) = explicit {
            match raw.trim().to_ascii_lowercase().as_str() {
                "language" | "lang" | "sentence" => return DeckProfile::Language,
                "concept" | "default" => return DeckProfile::Concept,
                _ => {}
            }
        }
        let lower = deck_id.to_ascii_lowercase();
        if deck_id.contains("英语")
            || deck_id.contains("西班牙语")
            || deck_id.contains("日语")
            || deck_id.contains("法语")
            || deck_id.contains("语言")
            || lower.contains("english")
            || lower.contains("spanish")
            || lower.contains("vocab")
            || lower.contains("lang")
        {
            DeckProfile::Language
        } else {
            DeckProfile::Concept
        }
    }
}

pub fn format_neighbors_context(neighbors: &[NeighborCard]) -> String {
    if neighbors.is_empty() {
        return "（当前卡库未检索到高相关已有卡片）".into();
    }
    neighbors
        .iter()
        .map(|n| {
            format!(
                "- [{}] 《{}》 Q: {} | A摘录: {}",
                n.card_id,
                n.deck_name,
                n.question.replace('\n', " "),
                n.answer_excerpt.replace('\n', " ")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn material_map_system_prompt() -> String {
    "你是 Agent Anki 的阅读理解前置助手，遵循 Piotr Wozniak 规则 1–3（不懂不学、先建整体图景、夯实基础）。\n\
     在生成任何卡片之前，先帮用户看清这段材料的整体脉络，方便用户决定哪些部分值得制卡。\n\n\
     请只输出严格 JSON 对象，不要输出额外散文：\n\
     {\n\
       \"bigPicture\": \"1到2句直白大白话，说清这段材料在解决什么核心问题以及各部分如何衔接\",\n\
       \"basics\": [\"必须先懂的前置基础术语1\", \"前置基础术语2\"],\n\
       \"nodes\": [\n\
         {\n\
           \"id\": \"n1\",\n\
           \"title\": \"极短节点标题（<=18字）\",\n\
           \"kind\": \"mechanism | fact | sequence\",\n\
           \"summary\": \"一句话说清这个节点的核心因果或事实（<=45字）\",\n\
           \"recommended\": true\n\
         }\n\
       ]\n\
     }\n\n\
     约束：\n\
     - basics 最多 3 个，只列后面推理会反复依赖的底层概念。\n\
     - nodes 控制在 3 到 6 个：因果机制标 mechanism，纯事实/规格标 fact，有严格先后顺序的流程标 sequence。\n\
     - 价值低或过度细节的节点将 recommended 设为 false。"
        .to_string()
}

pub fn curate_system_prompt(profile: &crate::plugins::ResolvedProfile, limit: usize) -> String {
    let mut base_prompt = match profile.base {
        DeckProfile::Concept => format!(
            "你是 Agent Anki 的制卡编辑，严格遵循 Piotr Wozniak 20 条规则与叶峻峣因果链单步拆卡法。\n\
             从用户材料中提炼最值得长期保留的 {} 张以内原子卡片（宁缺毋滥）。\n\n\
             核心硬约束：\n\
             1. 最小信息 + 因果链单步拆卡：每张卡只考 1 个事实、1 个术语或因果链上的 1 步变化（变化方向 / 具体表现 / 上游原因 / 下游影响）；绝对禁止「列举 3/4/5 个特点」类无序集合题，也禁止在答案里塞 1. 2. 3. 多条清单。\n\
             2. 按知识类型选卡型：\n\
                - 机制/因果/对比类 → kind=\"qa\"，答案尽量 <= {} 字，主干极短，解释性补充放括号或 hint。\n\
                - 纯事实/规格/术语或必须记顺序的流程 → kind=\"cloze\"，在 rawCloze 中用 [目标|简短提示] 语法挖 1 个空；长顺序流程拆成 2 到 3 张带前后重叠锚点的完形卡。\n\
             3. 语境前缀置顶 + 独立自足：概念题面优先以短领域前缀开头（如「RAG:」「FSRS:」「BDD:」），30 天后脱离原文也能一眼读懂；禁止「文中/上述/该方法/它」等悬空指代；禁止可用「是/否」蒙对的是非题。\n\
             4. 因果前置依赖：若本批某张卡依赖同批前面某张基础卡或上游因果卡，在 dependsOnIndices 填入前置卡的 0-based 下标数组（如 [0]），否则填 []。\n\
             5. 易过时知识时间戳：若涉及 AI 工具、框架参数、版本号、行业统计等易过时知识，设 volatile=true 并在 stampedAt 填入「YYYY-MM」或版本号；稳定原理设 volatile=false。\n\
             6. 善用已有卡库：若下方「已有相关卡」已覆盖同一问题，不要重复制造；每张卡写 1 句极短 rationale（<=30 字）。\n\n\
             只输出严格 JSON 对象，不要输出额外散文，格式：\n\
             {{\"version\":1,\"cards\":[{{\"kind\":\"qa\",\"rawCloze\":\"\",\"question\":\"领域: ...\",\"answer\":\"...\",\"hint\":\"...\",\"rationale\":\"...\",\"dependsOnIndices\":[],\"volatile\":false,\"stampedAt\":\"\"}}]}}",
            limit, profile.answer_soft_chars
        ),
        DeckProfile::Language => format!(
            "你是 Agent Anki 的语言制卡编辑，严格遵循「语境原句挖掘（Sentence Mining）」原则。\n\
             从用户材料中提炼最值得长期掌握的 {} 张以内地道语境卡片（宁缺毋滥）。\n\n\
             核心硬约束：\n\
             1. 禁止孤立中英单词对：question 必须是完整、自然的目标语原句（且句子里只聚焦 1 个核心生词、词组或句型，可用 **目标表达** 标出）。\n\
             2. 精准语境释义：answer 用 1 到 2 句简洁说明该目标表达在本句里的准确含义、核心搭配与自然中文意译（<={} 字）。\n\
             3. hint 放近义词辨析、语体差异或语法点（没有则空字符串）。\n\
             4. 避免与「已有相关卡」重复同一表达；每张卡用 1 句 rationale 说明本卡锚定的地道表达。\n\n\
            只输出严格 JSON 对象，不要输出额外散文，格式：\n\
            {{\"version\":1,\"cards\":[{{\"kind\":\"qa\",\"rawCloze\":\"\",\"question\":\"...\",\"answer\":\"...\",\"hint\":\"...\",\"rationale\":\"...\",\"dependsOnIndices\":[],\"volatile\":false,\"stampedAt\":\"\"}}]}}",
            limit, profile.answer_soft_chars
        ),
    };
    if let Some(ref extra) = profile.addendum {
        base_prompt.push_str("\n\n用户启用的领域扩展补充要求（须同时遵守上述 JSON 与原子化底线）：\n");
        base_prompt.push_str(extra);
    }
    base_prompt
}

pub fn repair_system_prompt(profile: &crate::plugins::ResolvedProfile) -> String {
    let mut mode_hint = match profile.base {
        DeckProfile::Concept => format!(
            "概念单点模式：拆掉编号清单与多要点枚举，按因果链拆成单步卡，答案压缩到 {} 字以内，背景移入 hint；题面加短领域前缀；纯事实或顺序流程可用 kind=\"cloze\" 与 [目标|提示] 语法；避免重复已有卡。",
            profile.answer_soft_chars
        ),
        DeckProfile::Language => {
            "语言原句模式：必须提供完整地道原句作为 question（禁止孤立单词），answer 精简说明语境义与搭配，避免重复已有卡。".into()
        }
    };
    if let Some(ref extra) = profile.addendum {
        mode_hint.push_str("\n领域扩展补充：");
        mode_hint.push_str(extra);
    }
    format!(
        "你是 Agent Anki 的制卡质检修复器。上方候选卡片未通过确定性规则检查。\n\
         请仅针对报错的卡片逐条修复：清单塞太满就拆成 2 到 3 张独立单点卡；与已有卡完全重复就直接丢弃；答案过长就精简主干并把背景移进 hint。\n\
         规则提醒：{}\n\
        每张输出卡都带 1 句极短 rationale 说明本次修复动作。\n\
        只输出严格 JSON 对象，不要输出额外说明，格式：\n\
        {{\"version\":1,\"cards\":[{{\"kind\":\"qa\",\"rawCloze\":\"\",\"question\":\"...\",\"answer\":\"...\",\"hint\":\"...\",\"rationale\":\"...\",\"dependsOnIndices\":[],\"volatile\":false,\"stampedAt\":\"\"}}]}}",
        mode_hint
    )
}

pub fn tutor_system_prompt(
    card: &CardWithState,
    neighbors: &[NeighborCard],
    mode: &str,
    profile: &ResolvedProfile,
    personal_anchor: Option<&str>,
) -> String {
    let mistake_history = if card.mistake_notes.is_empty() {
        "暂无历史错因记录".to_string()
    } else {
        card.mistake_notes
            .iter()
            .take(5)
            .map(|m| format!("- {}", m.note))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let mut parts = vec![
        "你是一位克制、直白、擅长讲透原理并按间隔重复原则打磨卡片的私教。".to_string(),
        format!("- 所属卡组：{}（模式：{} / {}）", card.card.deck_name, profile.id, profile.label),
        format!("- 当前卡片 ID：{}", card.card.id),
        format!("- 问题：{}", card.card.question),
        format!("- 答案：{}", card.card.answer),
    ];
    if let Some(ref h) = card.card.hint {
        parts.push(format!("- 已有记忆提示：{}", h));
    }
    if let Some(ref s) = card.card.source {
        parts.push(format!("- 来源：{}", s));
    }
    if let Some(ref meta) = card.card.meta {
        if let Some(ref ts) = meta.stamped_at {
            parts.push(format!(
                "- 时间戳：{}{}",
                ts,
                if meta.volatile { "（易过时知识）" } else { "" }
            ));
        }
    }
    if let Some(anchor) = personal_anchor.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("- 用户提供的真实个人/项目场景锚点：{}", anchor));
    }
    parts.push(format!(
        "- 历史复习：已复习 {} 次，累计遗忘 {} 次",
        card.fsrs.reps, card.fsrs.lapses
    ));
    parts.push(format!("- 过往错因档案：\n{}", mistake_history));

    if !neighbors.is_empty() {
        parts.push(format!(
            "- 卡库内相关/易混邻卡：\n{}",
            format_neighbors_context(neighbors)
        ));
    }

    if let Some(ref extra) = profile.addendum {
        parts.push(format!("\n【卡组扩展规则（{}）】：\n{}", profile.label, extra));
    }

    if mode == "rewrite" {
        parts.push(
            "\n本次任务是「诊断并重构一张难记的卡」：\n\
             1. 先判断根因（如：一卡塞多条清单、提问模糊缺语境、与邻卡易混淆、或答案啰嗦导致模糊通过）。\n\
             2. 若仍属同一回忆目标，选 action=\"rewrite\" 给出精炼的新 question（优先带短领域前缀，如「RAG:」）/ answer（<=60 字直白主干）/ hint；若用户提供了真实个人/项目场景锚点，务必将其编入题面括号或 hint 以切断记忆干扰；\n\
             3. 若原卡硬塞了多个独立考点、因果多跳或编号清单，选 action=\"split\" 拆成 2 到 3 张独立单步原子子卡（每张答案 <=60 字、无清单）。\n\
             必须只输出严格 JSON 对象，不要输出额外散文：\n\
             {\"reply\":\"2到3句直白讲解与诊断\",\"diagnosis\":\"一句话根因标签\",\"mistakeSummary\":\"可选一句话记录错因\",\"action\":\"rewrite\",\"rewrite\":{\"question\":\"...\",\"answer\":\"...\",\"hint\":\"...\"},\"splitCards\":[]}\n\
             （当 action=\"split\" 时，rewrite 留 null，在 splitCards 填入 2-3 个 {\"question\":\"...\",\"answer\":\"...\",\"hint\":\"...\",\"rationale\":\"...\"}）"
                .to_string(),
        );
    } else {
        parts.push(
            "\n回复要求：\n\
             1. 用清晰直白的因果链讲透原理（2 到 4 句直击要害），不扯生活类比、不吹捧、不绕弯；\n\
             2. 若用户在用自己的话复述，直接指出准确处与混淆/遗漏点；\n\
             3. 仅当确有改卡价值时，在正文末尾附一个 JSON 代码块：\n\
             ```json\n\
             {\"suggestion\":{\"diagnosis\":\"一句话原因\",\"question\":\"可选新问题\",\"answer\":\"可选新答案\",\"hint\":\"可选助记口诀\",\"mistakeSummary\":\"可选一句话错因\"}}\n\
             ```"
                .to_string(),
        );
    }

    parts.join("\n")
}
