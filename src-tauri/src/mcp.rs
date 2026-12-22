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
            "PUT" => self.http.put(&url),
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
        "notes": { "type": "string", "description": "个人笔记、补充说明" },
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
            "answer": { "type": "string", "description": "答案（Markdown，公式写在 $...$ 或 $$...$$ 中），可用 {{kp.content}}、{{kp.formula}}、{{kp.proof}} 等占位符" },
            "hint": { "type": "string", "description": "可选提示，复习时由用户主动点开，不要直接包含答案" }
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

/// 关系字段（创建、修改、批量、处理建议共用）
fn rel_props() -> Value {
    json!({
        "source_id": { "type": "integer", "description": "源知识点 id" },
        "target_id": { "type": "integer", "description": "目标知识点 id" },
        "type": { "type": "string", "description": "关系类型，方向为 源 → 目标：prerequisite_of 源是目标的前置知识；derived_from 源由目标推导而来；generalizes 源是目标的推广；special_case_of 源是目标的特例；applies_to 源可应用于目标；example_of 源是目标的例子；part_of 源是目标的组成部分；contrasts_with 对比（对称）；related_to 一般联系（对称）；或自定义类型（见 list_relationship_types）。仅凭文字相似时只能用 related_to" },
        "explanation": { "type": "string", "description": "说明为什么有此关系（Markdown，公式写在 $...$ 中）" },
        "evidence": { "type": "string", "description": "支持该关系的来源，如教材章节或网址" },
        "confidence": { "type": ["number", "null"], "minimum": 0, "maximum": 1, "description": "置信度" }
    })
}

fn rel_create_props() -> Value {
    with(rel_props(), json!({
        "provenance": { "type": "string", "enum": ["manual", "ai"], "description": "manual：用户明确指定的关系；ai：由 AI 推断（默认）" },
        "as_suggestion": { "type": "boolean", "description": "true 时只提出建议，等待用户在应用中确认。用户没有明确要求建立、或你不确定时请使用" }
    }))
}

/// 图谱范围筛选
fn scope_props() -> Value {
    json!({
        "directory_path": { "type": "string", "description": "限定目录（含子目录）" },
        "tags": { "type": "array", "items": { "type": "string" }, "description": "同时具有这些标签" },
        "types": { "type": "array", "items": { "type": "string" }, "description": "只考虑这些关系类型" },
        "levels": { "type": "array", "items": { "type": "string", "enum": ["未学习", "薄弱", "一般", "良好", "牢固", "无卡片"] }, "description": "掌握等级" },
        "review_status": { "type": "string", "enum": ["due", "new", "reviewed", "none"], "description": "due 有到期卡片、new 有未学卡片、reviewed 已复习过、none 无卡片" }
    })
}

fn graph_tools() -> Vec<Value> {
    let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required });
    let int = |lo: i64, hi: i64, d: &str| json!({ "type": "integer", "minimum": lo, "maximum": hi, "description": d });
    let id = |d: &str| json!({ "type": "integer", "description": d });
    let dir = json!({ "type": "string", "enum": ["outgoing", "incoming", "both"], "description": "沿关系的方向；对称关系不受限制。默认 both" });
    let types = scope_props()["types"].clone();
    let cursor = int(0, i64::MAX, "上一页返回的 next_cursor");
    let key = json!({ "type": "string", "description": "幂等键：重试同一请求时使用相同的值，不会重复执行" });
    vec![
        json!({ "name": "get_knowledge_graph", "title": "查看知识图谱", "description": "按目录、标签、关系类型等筛选，分页返回知识点（nodes）与它们之间的关系（edges）。只看某个知识点附近请用 get_knowledge_neighbors。", "inputSchema": obj(with(scope_props(), json!({ "cursor": cursor, "limit": int(1, 500, "每页知识点数量，默认 100") })), &[]) }),
        json!({ "name": "get_knowledge_neighbors", "title": "查看相邻知识点", "description": "返回某个知识点周围的局部图谱。", "inputSchema": obj(json!({ "item_id": id("知识点 id"), "depth": int(1, 5, "层数，默认 1"), "types": types, "direction": dir, "limit": int(1, 500, "知识点数量上限，默认 100") }), &["item_id"]) }),
        json!({ "name": "list_knowledge_relationships", "title": "列出关系", "description": "列出某个知识点的全部传入和传出关系，或按条件分页列出整个图谱的关系。", "inputSchema": obj(json!({ "item_id": id("知识点 id；不提供则列出全部"), "types": types, "direction": dir, "provenance": { "type": "string", "enum": ["manual", "ai", "rule"] }, "directory_path": { "type": "string" }, "cursor": cursor, "limit": int(1, 500, "默认 100") }), &[]) }),
        json!({ "name": "get_knowledge_relationship", "title": "查看关系", "description": "返回一条关系的完整信息，包括修改和删除时需要的 version。", "inputSchema": obj(json!({ "relationship_id": id("关系 id") }), &["relationship_id"]) }),
        json!({ "name": "create_knowledge_relationship", "title": "建立关系", "description": "在两个已有知识点之间建立类型化关系，可以跨目录。等价关系已存在时返回已有关系，不会覆盖。前置关系形成循环时会在 warnings 中报告。", "inputSchema": obj(with(rel_create_props(), json!({ "idempotency_key": key })), &["source_id", "target_id", "type"]) }),
        json!({ "name": "update_knowledge_relationship", "title": "修改关系", "description": "修改关系的类型、方向或说明。需要提供当前 version，若期间被他人修改会返回冲突。", "inputSchema": obj(with(rel_props(), json!({ "relationship_id": id("关系 id"), "expected_version": id("读取时的 version") })), &["relationship_id", "expected_version"]) }),
        json!({ "name": "delete_knowledge_relationship", "title": "删除关系", "description": "删除一条关系，不会影响两端的知识点和复习记录。需要令牌具有 delete 权限。删除前请先向用户确认。", "inputSchema": obj(json!({ "relationship_id": id("关系 id"), "expected_version": id("读取时的 version") }), &["relationship_id", "expected_version"]) }),
        json!({ "name": "batch_upsert_knowledge_relationships", "title": "批量建立或修改关系", "description": "一次处理最多 500 条关系，逐条返回结果，单条失败不影响其他。带 id 和 expected_version 的条目为修改，其余为建立；等价关系已存在时保持不变。", "inputSchema": obj(json!({ "relationships": { "type": "array", "minItems": 1, "maxItems": 500, "items": obj(with(rel_create_props(), json!({ "id": id("修改已有关系时提供"), "expected_version": id("修改时提供") })), &[]) }, "idempotency_key": key }), &["relationships"]) }),
        json!({ "name": "suggest_knowledge_relationships", "title": "发现可能的关系", "description": "根据正文提及、共同标签和文字相似度，为知识点找出可能相关的已有知识点，保存为待确认建议。结果只是线索（类型均为 related_to），请阅读内容判断真正的关系，再用 review_relationship_suggestion 修改、接受或拒绝。", "inputSchema": obj(json!({ "item_ids": { "type": "array", "minItems": 1, "maxItems": 50, "items": { "type": "integer" }, "description": "知识点 id" }, "directory_path": { "type": "string", "description": "候选知识点所在目录" }, "tags": { "type": "array", "items": { "type": "string" }, "description": "候选知识点的标签" }, "limit": int(1, 50, "每个知识点的建议数量，默认 10"), "min_confidence": { "type": "number", "minimum": 0, "maximum": 1, "description": "默认 0.3" } }), &["item_ids"]) }),
        json!({ "name": "list_relationship_suggestions", "title": "列出关系建议", "description": "列出待确认（默认）、已接受或已拒绝的关系建议。", "inputSchema": obj(json!({ "item_id": id("限定知识点"), "status": { "type": "string", "enum": ["pending", "accepted", "rejected"] }, "cursor": cursor, "limit": int(1, 500, "默认 100") }), &[]) }),
        json!({ "name": "review_relationship_suggestion", "title": "处理关系建议", "description": "accept 接受（可同时修改类型、方向和说明），edit 只修改、仍等待确认，reject 拒绝。接受或拒绝前请征得用户同意。", "inputSchema": obj(with(rel_props(), json!({ "suggestion_id": id("建议 id"), "decision": { "type": "string", "enum": ["accept", "edit", "reject"] } })), &["suggestion_id", "decision"]) }),
        json!({ "name": "find_knowledge_paths", "title": "查找关系路径", "description": "查找两个知识点之间的关系路径，由短到长。", "inputSchema": obj(json!({ "source_id": id("起点知识点 id"), "target_id": id("终点知识点 id"), "types": types, "directed": { "type": "boolean", "description": "true 时只沿关系方向前进；默认 false" }, "depth": int(1, 8, "最大长度，默认 4"), "limit": int(1, 50, "路径数量，默认 5") }), &["source_id", "target_id"]) }),
        json!({ "name": "get_prerequisite_chain", "title": "查看前置知识链", "description": "返回学习某个知识点之前需要掌握的全部前置知识、建议学习顺序和各自的掌握情况。存在循环依赖时 suggested_order 为 null，并在 warnings 中说明。", "inputSchema": obj(json!({ "item_id": id("知识点 id"), "depth": int(1, 50, "默认 10"), "limit": int(1, 500, "默认 200") }), &["item_id"]) }),
        json!({ "name": "get_graph_review_candidates", "title": "获取图谱复习卡片", "description": "按图谱范围获取去重后的复习卡片及到期状态：某个知识点、它的全部前置知识或相邻知识点，或按目录 / 标签筛选。用 submit_review 逐张提交评分。", "inputSchema": obj(with(scope_props(), json!({ "item_id": id("中心知识点 id；不提供则按筛选条件"), "scope": { "type": "string", "enum": ["item", "prerequisites", "neighborhood"], "description": "默认 neighborhood" }, "depth": int(1, 50, "层数；neighborhood 默认 1、最多 5，prerequisites 默认 10"), "direction": dir, "mode": { "type": "string", "enum": ["all", "due", "weak", "new"], "description": "默认 all" }, "order": { "type": "string", "enum": ["default", "prerequisite"], "description": "prerequisite：新卡片按前置顺序排列" }, "respect_limits": { "type": "boolean", "description": "遵守每日复习上限，默认 true" }, "limit": int(1, 500, "默认 50") })), &[]) }),
        json!({ "name": "list_relationship_types", "title": "列出关系类型", "description": "返回内置与自定义关系类型的含义、是否对称和使用数量。", "inputSchema": obj(json!({}), &[]) }),
        json!({ "name": "create_relationship_type", "title": "创建关系类型", "description": "内置类型都不合适时，创建自定义关系类型。", "inputSchema": obj(json!({ "key": { "type": "string", "pattern": "^[a-z][a-z0-9_]{1,39}$", "description": "标识，如 proved_by" }, "label": { "type": "string", "description": "显示名称，读作 源 <名称> 目标，如 证明于" }, "inverse_label": { "type": "string", "description": "反向名称，如 用于证明" }, "description": { "type": "string" }, "symmetric": { "type": "boolean", "description": "是否对称（不分方向）" } }), &["key", "label"]) }),
    ]
}

fn training_tools() -> Value {
    let obj = |props: Value, required: &[&str]| json!({"type":"object","properties":props,"required":required,"additionalProperties":false});
    let id = json!({"type":"integer","minimum":1});
    let refs = json!({"type":"array","items":id});
    let kind = json!({"type":"string","enum":["method","claim"]});
    let text = json!({"type":"string"});
    let fields = json!({"kind":kind,"title":text,"cues":text,"explanation":text,"pitfalls":text,"truth":{"type":"boolean"},"kp_ids":refs,"question_ids":refs});
    json!([
        {"name":"search_training_items","description":"搜索解题方法或辨析命题。返回关联的 knowledge_points 和 questions，默认最多 30 条。","inputSchema":obj(json!({"kind":kind,"q":text,"kp_id":id,"question_id":id,"limit":{"type":"integer","minimum":1,"maximum":200}}),&[])},
        {"name":"create_training_item","description":"创建 method 方法（cues 识别特征必填，question_ids 表示可用该法的题目）或 claim 辨析命题（title 为命题，truth 必填）。explanation 填步骤、证明或反例，pitfalls 填易错点，kp_ids 关联知识点。","inputSchema":obj(fields.clone(),&["kind","title","explanation"])},
        {"name":"replace_training_item","description":"完整替换条目，kind 不可变。先查询，保留原关联时需传回 kp_ids 和 question_ids，省略会清空。","inputSchema":obj(with(fields,json!({"id":id})),&["id","kind","title","explanation","kp_ids","question_ids"])},
        {"name":"delete_training_item","description":"删除方法或辨析命题，命题的训练记录随之删除。需 delete 权限，先确认。","inputSchema":obj(json!({"id":id}),&["id"])},
        {"name":"get_training_queue","description":"获取可训练题目、方法选项、命题、分模式统计和最近 50 条记录。作答前不要展示历史答案。","inputSchema":obj(json!({}),&[])},
        {"name":"submit_training","description":"记录真实作答。choice 传题目 id 和 method_id，recall 传题目 id、note 和用户 self_correct 自评，judgment 传命题 id 和 truth。未答出用 skip。","inputSchema":obj(json!({"mode":{"type":"string","enum":["choice","recall","judgment"]},"id":id,"method_id":id,"note":text,"truth":{"type":"boolean"},"skip":{"type":"boolean"},"self_correct":{"type":"boolean"},"seconds":{"type":"integer","minimum":0,"maximum":86400}}),&["mode","id"])}
    ])
}

fn question_tools() -> Value {
    let obj = |props: Value, required: &[&str]| json!({"type":"object","properties":props,"required":required,"additionalProperties":false});
    let id = json!({"type":"integer","minimum":1});
    let text = json!({"type":"string"});
    let mistake = json!({"type":"string","enum":crate::questions::MISTAKES});
    let attempt = json!({
        "outcome":{"type":"string","enum":["correct","wrong","hinted","guessed"],"description":"独立答对、答错、提示后答对、猜对"},
        "answer":text,"reason":{"type":"string","description":"错误原因、解题警示或复盘笔记"},
        "mistakes":{"type":"array","items":mistake},"duration_seconds":{"type":"integer","minimum":0,"maximum":86400}
    });
    let fields = json!({"title":text,"stem":text,"source":text,"solution":text,"method":text,
        "kp_ids":{"type":"array","items":id,"description":"关联知识点 id 列表，更新时整组替换"}});
    json!([
        {"name":"search_questions","description":"按关键词 q、知识点 kp_id、历史错因或状态搜索题库。mistakes 为所有曾经出错的题，pending 待重做，due 已到期。","inputSchema":obj(json!({"q":text,"kp_id":id,"mistake":mistake,"status":{"type":"string","enum":["all","mistakes","pending","due","correct","new"]},"limit":{"type":"integer","minimum":1,"maximum":100},"offset":{"type":"integer","minimum":0}}),&[])},
        {"name":"get_question","description":"读取题干、参考解答、解题方法、关联知识点和历次作答。","inputSchema":obj(json!({"id":id}),&["id"])},
        {"name":"create_question","description":"保存题目。stem 为题干，solution 为解答，method 为解题技巧，支持 Markdown 和 $公式$。先搜索去重，使用 search_knowledge 查找知识点。仅在已知实际作答时附带 attempt。","inputSchema":obj(with(fields.clone(),json!({"attempt":obj(attempt.clone(),&["outcome"])})),&["title","stem"])},
        {"name":"update_question","description":"部分修改题目或关联，不修改作答历史。","inputSchema":obj(with(fields,json!({"id":id})),&["id"])},
        {"name":"record_attempt","description":"追加一次实际作答。仅独立答对用 correct，其余结果自动安排次日重做。","inputSchema":obj(with(attempt,json!({"id":id})),&["id","outcome"])},
        {"name":"delete_question","description":"永久删除题目及其作答记录，需要 delete 权限，请先确认。","inputSchema":obj(json!({"id":id}),&["id"])}
    ])
}

fn tools() -> Value {
    let mut all = base_tools();
    all.as_array_mut().unwrap().extend(graph_tools());
    all.as_array_mut().unwrap().append(training_tools().as_array_mut().unwrap());
    all.as_array_mut().unwrap().append(question_tools().as_array_mut().unwrap());
    all
}

fn base_tools() -> Value {
    let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required });
    json!([
        { "name": "list_directories", "title": "查看目录结构", "description": "获取知识库的多级目录树（含每个目录的 id 和知识点数量）。保存知识点前先调用此工具，选择最合适的已有目录。", "inputSchema": obj(json!({}), &[]) },
        { "name": "create_directory", "title": "创建目录", "description": "按路径创建目录（自动创建缺失的上级目录），如 \"数学/概率论/概率分布\"。", "inputSchema": obj(json!({ "path": { "type": "string", "description": "目录路径，用 / 分隔" } }), &["path"]) },
        { "name": "update_directory", "title": "修改目录", "description": "重命名目录或移动到新的上级目录。", "inputSchema": obj(json!({ "id": { "type": "integer", "description": "目录 id" }, "name": { "type": "string", "description": "新名称" }, "parent_id": { "type": ["integer", "null"], "description": "新的上级目录 id；null 表示移到顶层" } }), &["id"]) },
        { "name": "search_knowledge", "title": "搜索知识点", "description": "按关键词、目录或标签搜索知识点，返回标题、目录、标签和掌握度。", "inputSchema": obj(json!({ "query": { "type": "string", "description": "关键词，多个用空格分隔" }, "directory_path": { "type": "string", "description": "限定目录（含子目录）" }, "tag": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100 } }), &[]) },
        { "name": "get_knowledge_point", "title": "查看知识点", "description": "获取知识点的完整内容、复习卡片、记忆状态和图谱关系（relationships，含方向、类型与说明）。", "inputSchema": obj(json!({ "id": { "type": "integer" } }), &["id"]) },
        {
            "name": "create_knowledge_point", "title": "保存知识点",
            "description": "把整理好的知识保存为一个知识点。会先检查是否已有相似知识点：若发现高度相似的，默认不创建并返回候选，此时可改用 update_knowledge_point 更新已有知识点，或设置 force=true 仍然创建。若不提供 cards，将按模板自动生成复习卡片。建议为每个独立的记忆点（如定义、期望、方差、适用条件、推导）各生成一张卡片。保存后可用 search_knowledge 查找相关的已有知识点，再用 create_knowledge_relationship 建立联系。所有文本字段均为 Markdown，数学公式一律写在 $...$（行内）或 $$...$$（独立）中。",
            "inputSchema": obj(with(kp_props(), json!({ "cards": { "type": "array", "items": card_schema(), "description": "复习卡片；每张卡片独立安排复习" }, "force": { "type": "boolean", "description": "即使存在相似知识点也创建" } })), &["title"])
        },
        {
            "name": "create_knowledge_points_bulk", "title": "批量保存知识点", "description": "一次保存多个知识点（最多 500 个）。skip_duplicates=true 时跳过高度相似的已有知识点。",
            "inputSchema": obj(json!({ "items": { "type": "array", "minItems": 1, "maxItems": 500, "items": obj(with(kp_props(), json!({ "cards": { "type": "array", "items": card_schema() } })), &["title"]) }, "skip_duplicates": { "type": "boolean" } }), &["items"])
        },
        { "name": "update_knowledge_point", "title": "更新知识点", "description": "修改已有知识点的内容、目录、标签、难度等。只需提供要修改的字段。", "inputSchema": obj(with(kp_props(), json!({ "id": { "type": "integer" } })), &["id"]) },
        { "name": "add_review_card", "title": "添加复习卡片", "description": "为已有知识点增加一张复习卡片。", "inputSchema": obj(json!({ "knowledge_point_id": { "type": "integer" }, "card": card_schema() }), &["knowledge_point_id", "card"]) },
        { "name": "get_review_card", "title": "查看复习卡片", "description": "返回一张卡片的问题、答案、提示和独立的记忆状态。", "inputSchema": obj(json!({ "card_id": { "type": "integer" } }), &["card_id"]) },
        { "name": "update_review_card", "title": "修改复习卡片", "description": "修改卡片的类型、问题、答案或提示，或暂停 / 恢复复习。不影响记忆状态和其他卡片。", "inputSchema": obj(json!({ "card_id": { "type": "integer" }, "type": { "type": "string", "enum": CARD_TYPES }, "prompt": { "type": "string" }, "answer": { "type": "string" }, "hint": { "type": "string" }, "suspended": { "type": "boolean" } }), &["card_id"]) },
        { "name": "delete_review_card", "title": "删除复习卡片", "description": "永久删除一张卡片及其复习记录。需要令牌具有 delete 权限。删除前请先向用户确认。", "inputSchema": obj(json!({ "card_id": { "type": "integer" } }), &["card_id"]) },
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

const KP_KEYS: [&str; 13] = ["title", "directory_path", "template", "content", "formula", "proof", "examples", "pitfalls", "notes", "tags", "difficulty", "importance", "source"];

fn id_arg(args: &Value, k: &str) -> Result<i64, String> {
    args[k].as_i64().ok_or_else(|| format!("缺少参数 {k}"))
}

/// 参数 → 查询字符串（数组用逗号连接）
fn query(v: &Value) -> String {
    let parts: Vec<String> = v
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| {
            let s = match v {
                Value::String(s) => s.clone(),
                Value::Array(a) => a.iter().map(|x| x.as_str().map(|s| s.to_string()).unwrap_or_else(|| x.to_string())).collect::<Vec<_>>().join(","),
                other => other.to_string(),
            };
            format!("{k}={}", urlencode(&s))
        })
        .collect();
    if parts.is_empty() { String::new() } else { format!("?{}", parts.join("&")) }
}

/// 精简图谱中的知识点，只保留 AI 需要的字段
fn slim_nodes(mut r: Value) -> Value {
    for n in r["nodes"].as_array_mut().into_iter().flatten() {
        let m = &n["mastery"];
        let mut x = json!({ "id": n["id"], "title": n["title"], "directory": n["directory_path"], "tags": n["tags"], "level": m["level"], "mastery": m["mastery"], "due_cards": m["due_cards"], "new_cards": m["new_cards"], "degree": n["degree"] });
        if !n["depth"].is_null() {
            x["depth"] = n["depth"].clone();
        }
        *n = x;
    }
    r
}

fn call_resource_tool(api: &Api, name: &str, args: &Value) -> Result<Value, String> {
    // 目录路径 → directory_id；其余参数原样交给 REST 接口校验
    let mut a = args.clone();
    if let Some(m) = a.as_object_mut() {
        m.retain(|_, v| !v.is_null());
        if let Some(p) = m.remove("directory_path") {
            m.insert("directory_id".into(), json!(api.resolve_dir(p.as_str().unwrap_or(""))?));
        }
    }
    let mut take = |k: &str| -> Result<i64, String> {
        let id = id_arg(&a, k)?;
        a.as_object_mut().unwrap().remove(k);
        Ok(id)
    };
    match name {
        "search_training_items" => {
            if a["limit"].is_null() { a["limit"] = json!(30); }
            api.call("GET", &format!("/training{}", query(&a)), None)
        }
        "create_training_item" => api.call("POST", "/training", Some(&a)),
        "replace_training_item" => api.call("PUT", &format!("/training/{}", take("id")?), Some(&a)),
        "delete_training_item" => api.call("DELETE", &format!("/training/{}", take("id")?), None),
        "get_training_queue" => api.call("GET", "/training/queue", None),
        "submit_training" => api.call("POST", "/training/submit", Some(&a)),
        "search_questions" => api.call("GET", &format!("/questions{}", query(&a)), None),
        "create_question" => api.call("POST", "/questions", Some(&a)),
        "get_question" => api.call("GET", &format!("/questions/{}", take("id")?), None),
        "delete_question" => api.call("DELETE", &format!("/questions/{}", take("id")?), None),
        "update_question" => api.call("PATCH", &format!("/questions/{}", take("id")?), Some(&a)),
        "record_attempt" => api.call("POST", &format!("/questions/{}/attempts", take("id")?), Some(&a)),
        "get_knowledge_graph" => {
            if a["limit"].is_null() {
                a["limit"] = json!(100);
            }
            Ok(slim_nodes(api.call("GET", &format!("/graph{}", query(&a)), None)?))
        }
        "get_knowledge_neighbors" => {
            let id = take("item_id")?;
            Ok(slim_nodes(api.call("GET", &format!("/graph/neighbors/{id}{}", query(&a)), None)?))
        }
        "list_knowledge_relationships" => api.call("GET", &format!("/graph/relationships{}", query(&a)), None),
        "get_knowledge_relationship" => api.call("GET", &format!("/graph/relationships/{}", take("relationship_id")?), None),
        "create_knowledge_relationship" => api.call("POST", "/graph/relationships", Some(&a)),
        "update_knowledge_relationship" => {
            let id = take("relationship_id")?;
            // confidence: null 表示清除，需要保留
            if args.get("confidence").is_some_and(|c| c.is_null()) {
                a["confidence"] = Value::Null;
            }
            api.call("PATCH", &format!("/graph/relationships/{id}"), Some(&a))
        }
        "delete_knowledge_relationship" => {
            let id = take("relationship_id")?;
            api.call("DELETE", &format!("/graph/relationships/{id}{}", query(&a)), None)
        }
        "batch_upsert_knowledge_relationships" => api.call("POST", "/graph/relationships/batch", Some(&a)),
        "suggest_knowledge_relationships" => api.call("POST", "/graph/suggestions/generate", Some(&a)),
        "list_relationship_suggestions" => api.call("GET", &format!("/graph/suggestions{}", query(&a)), None),
        "review_relationship_suggestion" => {
            let id = take("suggestion_id")?;
            api.call("POST", &format!("/graph/suggestions/{id}/review"), Some(&a))
        }
        "find_knowledge_paths" => api.call("GET", &format!("/graph/paths{}", query(&a)), None),
        "get_prerequisite_chain" => {
            let id = take("item_id")?;
            Ok(slim_nodes(api.call("GET", &format!("/graph/prerequisites/{id}{}", query(&a)), None)?))
        }
        "get_graph_review_candidates" => api.call("POST", "/graph/review-candidates", Some(&a)),
        "list_relationship_types" => api.call("GET", "/graph/types", None),
        "create_relationship_type" => api.call("POST", "/graph/types", Some(&a)),
        _ => Err(format!("未知工具：{name}")),
    }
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
        "get_review_card" => Ok(pretty(&api.call("GET", &format!("/cards/{}", id_arg(args, "card_id")?), None)?)),
        "update_review_card" => Ok(pretty(&api.call("PATCH", &format!("/cards/{}", id_arg(args, "card_id")?), Some(&pick(args, &["type", "prompt", "answer", "hint", "suspended"])))?)),
        "delete_review_card" => Ok(format!("已删除。\n\n{}", pretty(&api.call("DELETE", &format!("/cards/{}", id_arg(args, "card_id")?), None)?))),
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
        _ => call_resource_tool(api, name, args).map(|v| pretty(&v)),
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
