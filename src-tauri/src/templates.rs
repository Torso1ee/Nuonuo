//! 知识点模板与卡片类型。
//! 卡片的问题和答案可以使用 {{kp.字段}} 占位符，复习时动态取知识点的最新内容。

use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

pub struct CardType {
    pub key: &'static str,
    pub name: &'static str,
    pub desc: &'static str,
}

pub const CARD_TYPES: &[CardType] = &[
    CardType { key: "qa", name: "问答", desc: "先看问题，尝试回答后再显示答案" },
    CardType { key: "cloze", name: "填空", desc: "用 {{答案}} 或 {{c1::答案}} 标记需要挖空的内容" },
    CardType { key: "formula", name: "公式回忆", desc: "根据公式名称、条件或用途回忆公式" },
    CardType { key: "proof", name: "证明推导", desc: "根据定理和条件回忆证明过程" },
    CardType { key: "mistake", name: "错题重做", desc: "重新作答曾经做错的题目" },
    CardType { key: "free", name: "自由回忆", desc: "只显示标题，回忆完整内容" },
    CardType { key: "ai", name: "AI 测验", desc: "由 AI 根据知识点出题并评判回答" },
];

pub fn card_type_name(k: &str) -> Option<&'static str> {
    CARD_TYPES.iter().find(|t| t.key == k).map(|t| t.name)
}

pub fn is_card_type(k: &str) -> bool {
    CARD_TYPES.iter().any(|t| t.key == k)
}

pub const FIELD_KEYS: [&str; 6] = ["content", "formula", "proof", "examples", "pitfalls", "notes"];

pub struct CardTpl {
    pub kind: &'static str,
    pub prompt: &'static str,
    pub answer: &'static str,
    pub requires: Option<&'static str>,
}

pub struct Template {
    pub key: &'static str,
    pub name: &'static str,
    /// content, formula, proof, examples, pitfalls, notes 的显示名称（空字符串表示该模板不使用此字段）
    pub labels: [&'static str; 6],
    pub cards: &'static [CardTpl],
}

const fn c(kind: &'static str, prompt: &'static str, answer: &'static str, requires: Option<&'static str>) -> CardTpl {
    CardTpl { kind, prompt, answer, requires }
}

pub const TEMPLATES: &[Template] = &[
    Template {
        key: "general",
        name: "通用",
        labels: ["详细说明", "公式", "证明 / 推导", "典型例题", "易错点与注意事项", "笔记"],
        cards: &[c("free", "回忆「{{kp.title}}」的主要内容", "{{kp.content}}", None)],
    },
    Template {
        key: "concept",
        name: "概念",
        labels: ["定义", "数学表达", "", "例子与反例", "常见误解", "笔记"],
        cards: &[
            c("qa", "什么是「{{kp.title}}」？请给出定义。", "{{kp.content}}", None),
            c("qa", "「{{kp.title}}」有哪些常见误解？", "{{kp.pitfalls}}", Some("pitfalls")),
        ],
    },
    Template {
        key: "theorem",
        name: "数学定理",
        labels: ["定理陈述（条件与结论）", "核心公式", "证明", "典型应用", "使用条件与易错点", "笔记"],
        cards: &[
            c("free", "陈述「{{kp.title}}」的条件与结论", "{{kp.content}}", None),
            c("proof", "证明「{{kp.title}}」\n\n{{kp.content}}", "{{kp.proof}}", Some("proof")),
            c("qa", "使用「{{kp.title}}」时需要注意什么？", "{{kp.pitfalls}}", Some("pitfalls")),
        ],
    },
    Template {
        key: "formula",
        name: "公式",
        labels: ["含义与适用条件", "公式", "推导", "典型例题", "易错点", "笔记"],
        cards: &[
            c("formula", "写出「{{kp.title}}」的公式", "{{kp.formula}}", Some("formula")),
            c("qa", "「{{kp.title}}」的适用条件是什么？", "{{kp.content}}", None),
            c("proof", "推导「{{kp.title}}」", "{{kp.proof}}", Some("proof")),
        ],
    },
    Template {
        key: "vocabulary",
        name: "英语单词",
        labels: ["释义", "音标 / 词形变化", "", "例句", "易混词与搭配", "笔记"],
        cards: &[
            c("qa", "**{{kp.title}}**\n\n这个单词是什么意思？", "{{kp.formula}}\n\n{{kp.content}}\n\n{{kp.examples}}", None),
            c("qa", "哪个单词的意思是：\n\n{{kp.content}}", "**{{kp.title}}**", None),
        ],
    },
    Template {
        key: "programming",
        name: "编程知识",
        labels: ["说明", "语法 / 签名", "原理", "代码示例", "常见坑", "笔记"],
        cards: &[
            c("qa", "解释「{{kp.title}}」", "{{kp.content}}", None),
            c("qa", "写出「{{kp.title}}」的用法示例", "{{kp.examples}}", Some("examples")),
        ],
    },
    Template {
        key: "mistake",
        name: "错题",
        labels: ["题目", "涉及公式", "正确解答", "我的错误答案", "错误原因与教训", "笔记"],
        cards: &[c("mistake", "{{kp.content}}", "{{kp.proof}}\n\n---\n\n**错误原因：** {{kp.pitfalls}}", None)],
    },
];

pub fn template(key: &str) -> &'static Template {
    TEMPLATES.iter().find(|t| t.key == key).unwrap_or(&TEMPLATES[0])
}

pub fn is_template(key: &str) -> bool {
    TEMPLATES.iter().any(|t| t.key == key)
}

/// 按模板生成默认卡片（跳过依赖空字段的卡片）
pub fn default_cards(kp: &Value) -> Vec<(String, String, String)> {
    let t = template(kp["template"].as_str().unwrap_or("general"));
    t.cards
        .iter()
        .filter(|c| c.requires.map(|f| !kp[f].as_str().unwrap_or("").trim().is_empty()).unwrap_or(true))
        .map(|c| (c.kind.to_string(), c.prompt.to_string(), c.answer.to_string()))
        .collect()
}

static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{\s*kp\.(\w+)\s*\}\}").unwrap());
static MANY_NL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").unwrap());

/// 替换 {{kp.xxx}} 占位符
pub fn render(text: &str, kp: &Value) -> String {
    let out = PLACEHOLDER.replace_all(text, |caps: &regex::Captures| match &kp[&caps[1]] {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        v => v.to_string(),
    });
    MANY_NL.replace_all(&out, "\n\n").trim().to_string()
}

pub fn meta_json() -> Value {
    let templates: Vec<Value> = TEMPLATES
        .iter()
        .map(|t| {
            let labels: serde_json::Map<String, Value> = FIELD_KEYS.iter().zip(t.labels.iter()).map(|(k, l)| (k.to_string(), json!(l))).collect();
            let cards: Vec<Value> = t
                .cards
                .iter()
                .map(|c| {
                    let mut v = json!({ "type": c.kind, "prompt": c.prompt, "answer": c.answer });
                    if let Some(r) = c.requires {
                        v["requires"] = json!(r);
                    }
                    v
                })
                .collect();
            json!({ "key": t.key, "name": t.name, "labels": labels, "cards": cards })
        })
        .collect();
    let card_types: serde_json::Map<String, Value> = CARD_TYPES.iter().map(|t| (t.key.to_string(), json!({ "name": t.name, "desc": t.desc }))).collect();
    json!({ "templates": templates, "card_types": card_types })
}
