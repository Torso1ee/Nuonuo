//! MCP 服务器（stdio，JSON-RPC 2.0，每行一条消息）。
//! 用法：nuonuo.exe --mcp。通常无需任何配置：令牌与端口自动从知识记忆应用的数据目录读取，
//! 应用未运行时会自动在托盘中启动。也可用环境变量 KB_API_TOKEN、KB_API_URL 手动指定。
//! 所有操作都经过 REST API 的令牌认证、权限检查、输入校验和操作日志。

use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::sync::Mutex;

const PROTOCOL_VERSION: &str = "2025-06-18";

struct Api {
    base: String,
    token: Mutex<String>,
    /// 令牌来自环境变量时不自动刷新
    token_from_env: bool,
    http: reqwest::blocking::Client,
}

enum Sent {
    Ok(reqwest::blocking::Response),
    Unreachable(String),
}

impl Api {
    fn reload_token(&self) {
        if !self.token_from_env {
            if let Some(t) = crate::paths::read_token(&crate::paths::data_dir()) {
                *self.token.lock().unwrap() = t;
            }
        }
    }

    fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Sent {
        let url = format!("{}{}", self.base, path);
        let mut req = match method {
            "GET" => self.http.get(&url),
            "POST" => self.http.post(&url),
            "PATCH" => self.http.patch(&url),
            "DELETE" => self.http.delete(&url),
            _ => unreachable!(),
        }
        .bearer_auth(self.token.lock().unwrap().clone());
        if let Some(b) = body {
            req = req.json(b);
        }
        match req.send() {
            Ok(r) => Sent::Ok(r),
            Err(e) if e.is_connect() || e.is_timeout() => Sent::Unreachable(e.to_string()),
            Err(e) => Sent::Unreachable(e.to_string()),
        }
    }

    fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let mut res = match self.send(method, path, body) {
            Sent::Ok(r) => r,
            // 应用未运行：自动在托盘中启动，读取新准备的令牌后重试一次
            Sent::Unreachable(e) => {
                if !self.launch_app() {
                    return Err(format!("无法连接知识库服务（{}）：{e}。请打开知识记忆应用后重试。", self.base));
                }
                self.reload_token();
                match self.send(method, path, body) {
                    Sent::Ok(r) => r,
                    Sent::Unreachable(e) => return Err(format!("无法连接知识库服务（{}）：{e}", self.base)),
                }
            }
        };
        if res.status() == reqwest::StatusCode::UNAUTHORIZED && !self.token_from_env {
            // 令牌可能已在应用中重新生成
            self.reload_token();
            if let Sent::Ok(r) = self.send(method, path, body) {
                res = r;
            }
        }
        if res.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err("知识记忆拒绝了连接：访问令牌无效或已撤销。请在知识记忆应用\"设置 → 开放接口\"中开启\"允许本机 AI 工具自动连接\"，或配置有效的 KB_API_TOKEN。".into());
        }
        let status = res.status();
        let data: Value = res.json().unwrap_or(Value::Null);
        if !status.is_success() {
            let mut msg = data["error"].as_str().map(|s| s.to_string()).unwrap_or_else(|| format!("HTTP {status}"));
            if !data["details"].is_null() {
                msg.push('\n');
                msg.push_str(&serde_json::to_string_pretty(&data["details"]).unwrap_or_default());
            }
            return Err(msg);
        }
        Ok(data)
    }

    /// 在后台（托盘）启动知识记忆应用，等待服务就绪（最多 20 秒）
    fn launch_app(&self) -> bool {
        let Ok(exe) = std::env::current_exe() else { return false };
        let mut cmd = std::process::Command::new(exe);
        cmd.arg("--minimized").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        let spawned = {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                // 脱离 AI 工具的作业对象，避免工具退出时应用被一起关闭
                const DETACHED_PROCESS: u32 = 0x0000_0008;
                const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
                cmd.creation_flags(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB).spawn().or_else(|_| cmd.creation_flags(DETACHED_PROCESS).spawn())
            }
            #[cfg(not(windows))]
            {
                cmd.spawn()
            }
        };
        if spawned.is_err() {
            return false;
        }
        for _ in 0..40 {
            std::thread::sleep(std::time::Duration::from_millis(500));
            if self.http.get(format!("{}/meta", self.base)).send().is_ok() {
                return true;
            }
        }
        false
    }

    fn resolve_dir(&self, path: &str) -> Result<i64, String> {
        let r = self.call("GET", &format!("/directories/resolve?path={}", urlencode(path)), None)?;
        r["id"].as_i64().ok_or_else(|| "目录不存在".to_string())
    }
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

// ---------------------------------------------------------------- 工具定义

const TEMPLATES: [&str; 7] = ["general", "concept", "theorem", "formula", "vocabulary", "programming", "mistake"];
const CARD_TYPES: [&str; 7] = ["qa", "cloze", "formula", "proof", "mistake", "free", "ai"];

fn kp_props() -> Value {
    json!({
        "title": { "type": "string", "description": "知识点标题" },
        "directory_path": { "type": "string", "description": "目录路径，用 / 分隔，如 \"数学/概率论/概率分布\"。不存在的层级会自动创建；请先用 list_directories 查看已有目录，尽量匹配已有目录" },
        "template": { "type": "string", "enum": TEMPLATES, "description": "模板：general 通用、concept 概念、theorem 数学定理、formula 公式、vocabulary 英语单词、programming 编程知识、mistake 错题" },
        "content": { "type": "string", "description": "详细说明（Markdown）。所有数学内容必须放在分隔符中：行内 $...$，独立公式 $$...$$；不要用 \\(...\\) 或 \\[...\\]" },
        "formula": { "type": "string", "description": "公式（Markdown + LaTeX）。每个公式单独一行并用 $$...$$ 包裹，例如：$$E(X)=\\frac{nM}{N}$$。多个公式分多行写，不要把多个公式挤在一行" },
        "proof": { "type": "string", "description": "证明或推导过程；错题模板中为正确解答（Markdown，公式写在 $ 分隔符中）" },
        "examples": { "type": "string", "description": "典型例题 / 例句 / 代码示例" },
        "pitfalls": { "type": "string", "description": "易错点与注意事项" },
        "tags": { "type": "array", "items": { "type": "string" }, "description": "标签" },
        "difficulty": { "type": "integer", "minimum": 1, "maximum": 5, "description": "难度 1-5" },
        "importance": { "type": "integer", "minimum": 1, "maximum": 5, "description": "重要程度 1-5，越重要复习越频繁" },
        "source": { "type": "string", "description": "来源，如书名、课程、网址或\"与 AI 的对话\"" }
    })
}

fn card_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "type": { "type": "string", "enum": CARD_TYPES, "description": "qa 问答、cloze 填空（用 {{答案}} 标记挖空）、formula 公式回忆、proof 证明推导、mistake 错题、free 自由回忆、ai AI 测验" },
            "prompt": { "type": "string", "description": "问题（Markdown，公式写在 $...$ 或 $$...$$ 中），可用 {{kp.title}} 等占位符引用知识点字段" },
            "answer": { "type": "string", "description": "答案（Markdown，公式写在 $...$ 或 $$...$$ 中），可用 {{kp.content}}、{{kp.formula}}、{{kp.proof}} 等占位符" }
        },
        "required": ["type", "prompt"]
    })
}

fn with(mut base: Value, extra: Value) -> Value {
    for (k, v) in extra.as_object().unwrap() {
        base[k] = v.clone();
    }
    base
}

fn tools() -> Value {
    let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required });
    json!([
        { "name": "list_directories", "title": "查看目录结构", "description": "获取知识库的多级目录树（含每个目录的 id 和知识点数量）。保存知识点前先调用此工具，选择最合适的已有目录。", "inputSchema": obj(json!({}), &[]) },
        { "name": "create_directory", "title": "创建目录", "description": "按路径创建目录（自动创建缺失的上级目录），如 \"数学/概率论/概率分布\"。", "inputSchema": obj(json!({ "path": { "type": "string", "description": "目录路径，用 / 分隔" } }), &["path"]) },
        { "name": "update_directory", "title": "修改目录", "description": "重命名目录或移动到新的上级目录。", "inputSchema": obj(json!({ "id": { "type": "integer", "description": "目录 id" }, "name": { "type": "string", "description": "新名称" }, "parent_id": { "type": ["integer", "null"], "description": "新的上级目录 id；null 表示移到顶层" } }), &["id"]) },
        { "name": "search_knowledge", "title": "搜索知识点", "description": "按关键词、目录或标签搜索知识点，返回标题、目录、标签和掌握度。", "inputSchema": obj(json!({ "query": { "type": "string", "description": "关键词，多个用空格分隔" }, "directory_path": { "type": "string", "description": "限定目录（含子目录）" }, "tag": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100 } }), &[]) },
        { "name": "get_knowledge_point", "title": "查看知识点", "description": "获取知识点的完整内容、复习卡片、记忆状态和关联知识点。", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &["id"]) },
        {
            "name": "create_knowledge_point", "title": "保存知识点",
            "description": "把整理好的知识保存为一个知识点。会先检查是否已有相似知识点：若发现高度相似的，默认不创建并返回候选，此时可改用 update_knowledge_point 更新已有知识点，或设置 force=true 仍然创建。若不提供 cards，将按模板自动生成复习卡片。建议为每个独立的记忆点（如定义、期望、方差、适用条件、推导）各生成一张卡片。所有文本字段均为 Markdown，数学公式一律写在 $...$（行内）或 $$...$$（独立）中。",
            "inputSchema": obj(with(kp_props(), json!({ "cards": { "type": "array", "items": card_schema(), "description": "复习卡片；每张卡片独立安排复习" }, "force": { "type": "boolean", "description": "即使存在相似知识点也创建" } })), &["title"])
        },
        {
            "name": "create_knowledge_points_bulk", "title": "批量保存知识点", "description": "一次保存多个知识点（最多 500 个）。skip_duplicates=true 时跳过高度相似的已有知识点。",
            "inputSchema": obj(json!({ "items": { "type": "array", "minItems": 1, "maxItems": 500, "items": obj(with(kp_props(), json!({ "cards": { "type": "array", "items": card_schema() } })), &["title"]) }, "skip_duplicates": { "type": "boolean" } }), &["items"])
        },
        { "name": "update_knowledge_point", "title": "更新知识点", "description": "修改已有知识点的内容、目录、标签、难度等。只需提供要修改的字段。", "inputSchema": obj(with(kp_props(), json!({ "id": { "type": "integer" } })), &["id"]) },
        { "name": "add_review_card", "title": "添加复习卡片", "description": "为已有知识点增加一张复习卡片。", "inputSchema": obj(json!({ "knowledge_point_id": { "type": "integer" }, "card": card_schema() }), &["knowledge_point_id", "card"]) },
        { "name": "find_similar_knowledge", "title": "检测重复知识点", "description": "根据标题和内容查找相似或重复的知识点。", "inputSchema": obj(json!({ "title": { "type": "string" }, "content": { "type": "string" } }), &["title"]) },
        { "name": "get_mastery", "title": "查询掌握情况", "description": "提供 id 时返回该知识点的掌握度和每张卡片的记忆状态；不提供时返回整个知识库的学习概况和最容易遗忘的知识点。", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &[]) },
        { "name": "get_daily_review", "title": "获取今日复习任务", "description": "获取今日复习计划。include_content=true 时附带每张卡片的问题和答案，可用于在对话中带用户复习（先只展示问题，用户作答后再给答案并请用户评分）。", "inputSchema": obj(json!({ "directory_path": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100 }, "include_content": { "type": "boolean" } }), &[]) },
        { "name": "submit_review", "title": "提交复习结果", "description": "提交一张卡片的复习评分，系统会据此更新记忆状态并安排下次复习。评分：1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握。", "inputSchema": obj(json!({ "card_id": { "type": "integer" }, "rating": { "type": "integer", "minimum": 1, "maximum": 4 }, "duration_seconds": { "type": "number" } }), &["card_id", "rating"]) },
        { "name": "delete_knowledge_point", "title": "删除知识点", "description": "永久删除知识点及其卡片和复习记录。需要令牌具有 delete 权限。删除前请先向用户确认。", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &["id"]) }
    ])
}

// ---------------------------------------------------------------- 工具实现

fn tree_text(nodes: &Value, depth: usize, out: &mut String) {
    for n in nodes.as_array().into_iter().flatten() {
        out.push_str(&format!("{}- {} (id={}, {} 个知识点)\n", "  ".repeat(depth), n["name"].as_str().unwrap_or(""), n["id"], n["count"]));
        tree_text(&n["children"], depth + 1, out);
    }
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

fn pick(args: &Value, keys: &[&str]) -> Value {
    let mut m = serde_json::Map::new();
    for k in keys {
        if let Some(v) = args.get(*k).filter(|v| !v.is_null()) {
            m.insert(k.to_string(), v.clone());
        }
    }
    Value::Object(m)
}

const KP_KEYS: [&str; 12] = ["title", "directory_path", "template", "content", "formula", "proof", "examples", "pitfalls", "tags", "difficulty", "importance", "source"];

fn id_arg(args: &Value, k: &str) -> Result<i64, String> {
    args[k].as_i64().ok_or_else(|| format!("缺少参数 {k}"))
}

fn call_tool(api: &Api, name: &str, args: &Value) -> Result<String, String> {
    match name {
        "list_directories" => {
            let t = api.call("GET", "/directories", None)?;
            let mut s = String::new();
            tree_text(&t["roots"], 0, &mut s);
            if t["unfiled"].as_i64().unwrap_or(0) > 0 {
                s.push_str(&format!("\n（未归类知识点：{} 个）", t["unfiled"]));
            }
            Ok(if s.is_empty() { "（知识库为空）".into() } else { s })
        }
        "create_directory" => Ok(pretty(&api.call("POST", "/directories", Some(&pick(args, &["path"])))?)),
        "update_directory" => {
            let id = id_arg(args, "id")?;
            let mut b = pick(args, &["name"]);
            if let Some(p) = args.get("parent_id") {
                b["parent_id"] = p.clone();
            }
            Ok(pretty(&api.call("PATCH", &format!("/directories/{id}"), Some(&b))?))
        }
        "search_knowledge" => {
            let mut qs = vec![format!("limit={}", args["limit"].as_i64().unwrap_or(20))];
            if let Some(q) = args["query"].as_str() {
                qs.push(format!("q={}", urlencode(q)));
            }
            if let Some(t) = args["tag"].as_str() {
                qs.push(format!("tag={}", urlencode(t)));
            }
            if let Some(p) = args["directory_path"].as_str() {
                qs.push(format!("directory_id={}", api.resolve_dir(p)?));
            }
            let r = api.call("GET", &format!("/knowledge?{}", qs.join("&")), None)?;
            let items: Vec<Value> = r["items"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|k| json!({ "id": k["id"], "title": k["title"], "directory": k["directory_path"], "tags": k["tags"], "mastery": k["mastery"]["mastery"], "level": k["mastery"]["level"], "snippet": k["snippet"] }))
                .collect();
            Ok(pretty(&json!({ "total": r["total"], "items": items })))
        }
        "get_knowledge_point" => {
            let mut k = api.call("GET", &format!("/knowledge/{}", id_arg(args, "id")?), None)?;
            k.as_object_mut().map(|m| m.remove("curves"));
            if let Some(h) = k["history"].as_array().cloned() {
                k["history"] = json!(h.into_iter().take(20).collect::<Vec<_>>());
            }
            Ok(pretty(&k))
        }
        "create_knowledge_point" => {
            if !args["force"].as_bool().unwrap_or(false) {
                let sim = api.call("POST", "/knowledge/similar", Some(&json!({ "title": args["title"], "content": args["content"].as_str().unwrap_or(""), "threshold": 0.75, "limit": 5 })))?;
                if sim.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
                    return Ok(format!(
                        "发现相似的已有知识点，未创建。请确认是否为重复内容：可用 update_knowledge_point 更新已有知识点，或设置 force=true 仍然创建。\n\n{}",
                        pretty(&json!({ "created": false, "similar": sim }))
                    ));
                }
            }
            let mut body = pick(args, &KP_KEYS);
            if let Some(c) = args.get("cards").filter(|c| !c.is_null()) {
                body["cards"] = c.clone();
            }
            let r = api.call("POST", "/knowledge", Some(&body))?;
            let cards: Vec<Value> = r["cards"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| json!({ "id": c["id"], "type": c["type"], "prompt": crate::util::truncate_chars(c["prompt_rendered"].as_str().unwrap_or(""), 120) }))
                .collect();
            Ok(format!("已保存。\n\n{}", pretty(&json!({ "id": r["id"], "title": r["title"], "directory": r["directory_path"], "tags": r["tags"], "cards": cards }))))
        }
        "create_knowledge_points_bulk" => Ok(pretty(&api.call("POST", "/knowledge/bulk", Some(&pick(args, &["items", "skip_duplicates"])))?)),
        "update_knowledge_point" => {
            let id = id_arg(args, "id")?;
            let r = api.call("PATCH", &format!("/knowledge/{id}"), Some(&pick(args, &KP_KEYS)))?;
            Ok(format!("已更新。\n\n{}", pretty(&json!({ "id": r["id"], "title": r["title"], "directory": r["directory_path"], "updated_at": r["updated_at"] }))))
        }
        "add_review_card" => Ok(pretty(&api.call("POST", &format!("/knowledge/{}/cards", id_arg(args, "knowledge_point_id")?), Some(&args["card"]))?)),
        "find_similar_knowledge" => Ok(pretty(&api.call("POST", "/knowledge/similar", Some(&pick(args, &["title", "content"])))?)),
        "get_mastery" => {
            if let Some(id) = args["id"].as_i64() {
                return Ok(pretty(&api.call("GET", &format!("/knowledge/{id}/mastery"), None)?));
            }
            let overview = api.call("GET", "/stats/overview", None)?;
            let weak = api.call("GET", "/stats/weak?limit=10", None)?;
            Ok(pretty(&json!({ "overview": overview, "weak": weak })))
        }
        "get_daily_review" => {
            let qs = match args["directory_path"].as_str() {
                Some(p) => format!("?directory_id={}", api.resolve_dir(p)?),
                None => String::new(),
            };
            let plan = api.call("GET", &format!("/review/plan{qs}"), None)?;
            let limit = args["limit"].as_u64().unwrap_or(20) as usize;
            let mut queue: Vec<Value> = plan["queue"].as_array().cloned().unwrap_or_default().into_iter().take(limit).collect();
            if args["include_content"].as_bool().unwrap_or(false) {
                for q in queue.iter_mut() {
                    let c = api.call("GET", &format!("/review/cards/{}", q["card_id"]), None)?;
                    q["question"] = c["prompt_rendered"].clone();
                    let ans = c["answer_rendered"].as_str().filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or(c["kp"]["content"].clone());
                    q["answer"] = ans;
                }
            }
            Ok(pretty(&json!({ "counts": plan["counts"], "done_today": plan["done"], "estimated_minutes": plan["estimated_minutes"], "exam": plan["exam"], "queue": queue })))
        }
        "submit_review" => {
            let id = id_arg(args, "card_id")?;
            let mut b = json!({ "rating": args["rating"] });
            if let Some(s) = args["duration_seconds"].as_f64() {
                b["duration_ms"] = json!((s * 1000.0).round() as i64);
            }
            let r = api.call("POST", &format!("/review/cards/{id}"), Some(&b))?;
            Ok(format!("已记录。\n\n{}", pretty(&json!({ "card_id": id, "rating": r["rating_label"], "next_review": r["state"]["due"], "retrievability": r["state"]["retrievability"] }))))
        }
        "delete_knowledge_point" => Ok(format!("已删除。\n\n{}", pretty(&api.call("DELETE", &format!("/knowledge/{}", id_arg(args, "id")?), None)?))),
        _ => Err(format!("未知工具：{name}")),
    }
}

// ---------------------------------------------------------------- JSON-RPC 主循环

fn handle(api: &Api, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg["method"].as_str().unwrap_or("");
    let id = id?; // 通知（无 id）不需要回复
    let result = match method {
        "initialize" => {
            let v = msg["params"]["protocolVersion"].as_str().unwrap_or(PROTOCOL_VERSION);
            Ok(json!({ "protocolVersion": v, "capabilities": { "tools": { "listChanged": false } }, "serverInfo": { "name": "nuonuo-knowledge", "title": "知识记忆", "version": env!("CARGO_PKG_VERSION") } }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = msg["params"].get("arguments").cloned().unwrap_or(json!({}));
            Ok(match call_tool(api, name, &args) {
                Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
                Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
            })
        }
        "resources/list" => Ok(json!({ "resources": [] })),
        "prompts/list" => Ok(json!({ "prompts": [] })),
        _ => Err(json!({ "code": -32601, "message": format!("Method not found: {method}") })),
    };
    Some(match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err(e) => json!({ "jsonrpc": "2.0", "id": id, "error": e }),
    })
}

pub fn run() -> i32 {
    // 令牌与地址：环境变量优先；否则自动读取知识记忆应用准备的本机连接信息
    let dir = crate::paths::data_dir();
    let env_token = std::env::var("KB_API_TOKEN").ok().filter(|t| !t.is_empty());
    let token_from_env = env_token.is_some();
    let token = env_token.or_else(|| crate::paths::read_token(&dir)).unwrap_or_default();
    let base = std::env::var("KB_API_URL")
        .ok()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| format!("http://127.0.0.1:{}/api/v1", std::env::var("KB_PORT").ok().and_then(|p| p.parse().ok()).or_else(|| crate::paths::read_runtime_port(&dir)).unwrap_or(5170)))
        .trim_end_matches('/')
        .to_string();
    if token.is_empty() {
        eprintln!("没有找到访问令牌：请先打开一次知识记忆应用（会自动准备本机连接），或设置环境变量 KB_API_TOKEN。");
    }
    // 访问本机服务时不走系统代理（代理会把"应用未运行"变成 502，导致无法自动启动）
    let local = ["://127.0.0.1", "://localhost", "://[::1]"].iter().any(|h| base.contains(h));
    let mut builder = reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(120));
    if local {
        builder = builder.no_proxy();
    }
    let http = builder.build().expect("HTTP 客户端初始化失败");
    let api = Api { base, token: Mutex::new(token), token_from_env, http };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Array(batch)) => {
                let r: Vec<Value> = batch.iter().filter_map(|m| handle(&api, m)).collect();
                if r.is_empty() { None } else { Some(json!(r)) }
            }
            Ok(msg) => handle(&api, &msg),
            Err(_) => Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })),
        };
        if let Some(r) = reply {
            let _ = writeln!(stdout, "{r}");
            let _ = stdout.flush();
        }
    }
    0
}
