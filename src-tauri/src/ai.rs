//! AI 测验：可选功能，未配置时核心功能照常使用。
//! 支持 Anthropic Claude（Messages API）以及任何 OpenAI 兼容接口（DeepSeek、通义千问、Ollama 等）。

use crate::settings::Settings;
use crate::templates::render;
use crate::util::{ApiError, JsonExt, R};
use serde_json::{Value, json};
use std::time::Duration;

const DEFAULT_ANTHROPIC_MODEL: &str = "claude-opus-5-5";
const SYSTEM: &str = "你是一位严谨、友善的中文学习辅导老师，帮助学生通过主动回忆巩固知识。数学公式使用 LaTeX，行内用 $...$，独立公式用 $$...$$。只输出要求的 JSON。";

pub fn status(s: &Settings) -> Value {
    let enabled = match s.ai_provider.as_str() {
        "anthropic" => !s.ai_api_key.is_empty() || std::env::var("ANTHROPIC_API_KEY").map(|k| !k.is_empty()).unwrap_or(false),
        "openai_compatible" => !s.ai_base_url.is_empty(),
        _ => false,
    };
    let model = if !s.ai_model.is_empty() { s.ai_model.clone() } else if s.ai_provider == "anthropic" { DEFAULT_ANTHROPIC_MODEL.into() } else { String::new() };
    json!({ "enabled": enabled, "provider": s.ai_provider, "model": model })
}

fn quiz_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "question": { "type": "string", "description": "测验题目（Markdown，数学公式用 $...$）" },
            "reference_answer": { "type": "string", "description": "参考答案（Markdown）" }
        },
        "required": ["question", "reference_answer"],
        "additionalProperties": false
    })
}

fn eval_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "score": { "type": "integer", "description": "0-100 分" },
            "suggested_rating": { "type": "integer", "description": "1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握" },
            "feedback": { "type": "string", "description": "简短的中文点评（Markdown），指出遗漏和错误" }
        },
        "required": ["score", "suggested_rating", "feedback"],
        "additionalProperties": false
    })
}

fn kp_text(kp: &Value) -> String {
    render("标题：{{kp.title}}\n\n内容：\n{{kp.content}}\n\n公式：\n{{kp.formula}}\n\n证明/推导：\n{{kp.proof}}\n\n例题：\n{{kp.examples}}\n\n易错点：\n{{kp.pitfalls}}", kp)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().timeout(Duration::from_secs(180)).build().expect("HTTP 客户端初始化失败")
}

async fn call_anthropic(s: &Settings, prompt: &str, schema: Value) -> R<Value> {
    let key = if s.ai_api_key.is_empty() { std::env::var("ANTHROPIC_API_KEY").unwrap_or_default() } else { s.ai_api_key.clone() };
    let base = if s.ai_base_url.is_empty() { "https://api.anthropic.com".to_string() } else { s.ai_base_url.trim_end_matches('/').to_string() };
    let model = if s.ai_model.is_empty() { DEFAULT_ANTHROPIC_MODEL } else { &s.ai_model };
    let body = json!({
        "model": model,
        "max_tokens": 16000,
        "fallbacks": "default",
        "output_config": { "effort": "low", "format": { "type": "json_schema", "schema": schema } },
        "system": SYSTEM,
        "messages": [{ "role": "user", "content": prompt }]
    });
    let res = client()
        .post(format!("{base}/v1/messages"))
        .header("x-api-key", key)
        .header("anthropic-version", "2026-10-21")
        .header("anthropic-beta", "server-side-fallback-2026-07-01")
        .json(&body)
        .send()
        .await
        .map_err(|e| ApiError::upstream(format!("无法连接 AI 服务：{e}")))?;
    let status = res.status();
    let data: Value = res.json().await.map_err(|e| ApiError::upstream(format!("AI 服务返回的内容无法解析：{e}")))?;
    match status.as_u16() {
        200 => {}
        401 | 403 => return Err(ApiError::upstream("AI 服务认证失败，请检查 API 密钥")),
        429 => return Err(ApiError::new(axum::http::StatusCode::SERVICE_UNAVAILABLE, "AI 服务请求过于频繁，请稍后再试")),
        _ => return Err(ApiError::upstream(format!("AI 服务错误（HTTP {status}）：{}", data["error"]["message"].as_str().unwrap_or("")))),
    }
    if data["stop_reason"] == "refusal" {
        return Err(ApiError::upstream("AI 拒绝了此请求"));
    }
    let text: String = data["content"].as_array().map(|a| a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect()).unwrap_or_default();
    serde_json::from_str(&text).map_err(|_| ApiError::upstream("AI 返回的内容无法解析"))
}

async fn call_openai_compatible(s: &Settings, prompt: &str, schema: Value) -> R<Value> {
    let url = format!("{}/chat/completions", s.ai_base_url.trim_end_matches('/'));
    let mut req = client().post(url).json(&json!({
        "model": s.ai_model,
        "messages": [
            { "role": "system", "content": format!("{SYSTEM}\nJSON 格式：{}", schema["properties"]) },
            { "role": "user", "content": prompt }
        ],
        "response_format": { "type": "json_object" }
    }));
    if !s.ai_api_key.is_empty() {
        req = req.bearer_auth(&s.ai_api_key);
    }
    let res = req.send().await.map_err(|e| ApiError::upstream(format!("无法连接 AI 服务：{e}")))?;
    let status = res.status();
    if !status.is_success() {
        let t = res.text().await.unwrap_or_default();
        return Err(ApiError::upstream(format!("AI 服务错误（HTTP {status}）：{}", crate::util::truncate_chars(&t, 300))));
    }
    let data: Value = res.json().await.map_err(|e| ApiError::upstream(format!("AI 返回的内容无法解析：{e}")))?;
    let text = data["choices"][0]["message"]["content"].as_str().unwrap_or("");
    let (start, end) = (text.find('{'), text.rfind('}'));
    match (start, end) {
        (Some(a), Some(b)) if b > a => serde_json::from_str(&text[a..=b]).map_err(|_| ApiError::upstream("AI 返回的内容无法解析")),
        _ => Err(ApiError::upstream("AI 返回的内容无法解析")),
    }
}

async fn ask(s: &Settings, prompt: &str, schema: Value) -> R<Value> {
    if status(s)["enabled"] != true {
        return Err(ApiError::bad("尚未配置 AI 服务，请在\"设置 → AI 服务\"中配置"));
    }
    if s.ai_provider == "anthropic" { call_anthropic(s, prompt, schema).await } else { call_openai_compatible(s, prompt, schema).await }
}

pub async fn generate_quiz(s: &Settings, kp: &Value, focus: &str) -> R<Value> {
    let focus = if focus.is_empty() { String::new() } else { format!("\n出题侧重：{focus}") };
    let r = ask(s, &format!("根据下面的知识点出一道测验题，考察对核心内容的理解与回忆（不要直接照抄原文，可以变换角度或设计小题）。{focus}\n\n{}", kp_text(kp)), quiz_schema()).await?;
    Ok(json!({ "question": r.s("question"), "reference_answer": r.s("reference_answer") }))
}

pub async fn evaluate(s: &Settings, kp: &Value, question: &str, reference: &str, answer: &str) -> R<Value> {
    let answer = if answer.trim().is_empty() { "（未作答）" } else { answer };
    let r = ask(
        s,
        &format!("请评判学生的回答。\n\n【知识点】\n{}\n\n【题目】\n{question}\n\n【参考答案】\n{reference}\n\n【学生回答】\n{answer}\n\n给出 0-100 分、建议评分（1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握）和简短点评。", kp_text(kp)),
        eval_schema(),
    )
    .await?;
    Ok(json!({
        "score": r.f("score").round().clamp(0.0, 100.0) as i64,
        "suggested_rating": (r.f("suggested_rating").round() as i64).clamp(1, 4),
        "feedback": r.s("feedback"),
    }))
}
