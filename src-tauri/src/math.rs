//! 统一数学公式写法，保证 AI 工具或用户以不同习惯写入的 LaTeX 都能正确渲染。
//!  - \[ ... \] → $$ ... $$（独立公式），\( ... \) → $ ... $（行内公式）
//!  - "公式"字段如果整段都是 LaTeX 却没有分隔符，自动包裹为 $$ ... $$
//! 代码块与行内代码中的内容保持不变。

use regex::Regex;
use std::sync::LazyLock;

static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```|~~~.*?~~~|`[^`\n]*`").unwrap());
static DISPLAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)\\\[(.+?)\\\]").unwrap());
static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)\\\((.+?)\\\)").unwrap());
static LATEX_LIKE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\[a-zA-Z]+|[\^_=]").unwrap());

fn convert(part: &str) -> String {
    let a = DISPLAY.replace_all(part, |c: &regex::Captures| format!("\n$$\n{}\n$$\n", c[1].trim()));
    INLINE.replace_all(&a, |c: &regex::Captures| format!("${}$", c[1].trim())).into_owned()
}

pub fn normalize_delimiters(s: &str) -> String {
    if !s.contains("\\[") && !s.contains("\\(") {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    for m in CODE.find_iter(s) {
        out.push_str(&convert(&s[last..m.start()]));
        out.push_str(m.as_str());
        last = m.end();
    }
    out.push_str(&convert(&s[last..]));
    out
}

/// 公式字段：没有任何 $ 分隔符、但看起来是 LaTeX 时，整体作为独立公式
pub fn wrap_formula(s: &str) -> String {
    let s = normalize_delimiters(s);
    let t = s.trim();
    if t.is_empty() || t.contains('$') || t.contains("```") || t.contains("~~~") || !LATEX_LIKE.is_match(t) {
        return s;
    }
    format!("$$\n{t}\n$$")
}

pub fn normalize_field(field: &str, s: &str) -> String {
    if field == "formula" { wrap_formula(s) } else { normalize_delimiters(s) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_bare_formula() {
        let raw = r"P(X=k)=\frac{\lambda^k e^{-\lambda}}{k!},\quad k=0,1,2,\ldots";
        assert_eq!(wrap_formula(raw), format!("$$\n{raw}\n$$"));
    }

    #[test]
    fn keeps_delimited_and_plain_text() {
        assert_eq!(wrap_formula(r"$$E(X)=\lambda$$"), r"$$E(X)=\lambda$$");
        assert_eq!(wrap_formula("见教材第三章"), "见教材第三章");
        assert_eq!(wrap_formula(""), "");
    }

    #[test]
    fn converts_bracket_delimiters_but_not_code() {
        assert_eq!(normalize_delimiters(r"期望为 \(E[X]=\lambda\)。"), r"期望为 $E[X]=\lambda$。");
        assert_eq!(normalize_delimiters(r"\[D(X)=\lambda\]").trim(), "$$\nD(X)=\\lambda\n$$");
        let code = "```\nprint(\"\\(x\\)\")\n```";
        assert_eq!(normalize_delimiters(code), code);
    }

    #[test]
    fn idempotent() {
        let once = wrap_formula(r"\[a^2+b^2=c^2\]");
        assert_eq!(wrap_formula(&once), once);
    }
}
