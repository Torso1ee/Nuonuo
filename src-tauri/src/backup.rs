//! 备份、恢复、导入、导出

use crate::db::tx;
use crate::directories::path_map;
use crate::knowledge;
use crate::settings;
use crate::templates::{self, FIELD_KEYS};
use crate::util::*;
use regex::Regex;
use rusqlite::{Connection, params};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

pub const FORMAT: &str = "nuonuo-knowledge-base";

pub fn export_json(c: &Connection, include_reviews: bool, include_settings: bool) -> R<Value> {
    let mut tags: HashMap<i64, Vec<Value>> = HashMap::new();
    for r in query_json(c, "SELECT kt.kp_id, t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id", [])? {
        tags.entry(r.i("kp_id")).or_default().push(r["name"].clone());
    }
    let mut links: HashMap<i64, Vec<Value>> = HashMap::new();
    for r in query_json(c, "SELECT from_id, to_id FROM kp_links", [])? {
        links.entry(r.i("from_id")).or_default().push(r["to_id"].clone());
    }
    let mut cards: HashMap<i64, Vec<Value>> = HashMap::new();
    for r in query_json(
        c,
        "SELECT c.*, s.due, s.stability, s.difficulty s_difficulty, s.elapsed_days, s.scheduled_days, s.learning_steps, s.reps, s.lapses, s.state, s.last_review FROM cards c LEFT JOIN card_states s ON s.card_id = c.id ORDER BY c.kp_id, c.sort_order, c.id",
        [],
    )? {
        let mut card = json!({ "id": r["id"], "type": r["type"], "prompt": r["prompt"], "answer": r["answer"], "suspended": r.i("suspended") != 0, "created_at": r["created_at"] });
        if include_reviews {
            card["memory"] = json!({
                "due": r["due"], "stability": r["stability"], "difficulty": r["s_difficulty"], "elapsed_days": r["elapsed_days"],
                "scheduled_days": r["scheduled_days"], "learning_steps": r["learning_steps"], "reps": r["reps"], "lapses": r["lapses"],
                "state": r["state"], "last_review": r["last_review"],
            });
        }
        cards.entry(r.i("kp_id")).or_default().push(card);
    }
    let kps: Vec<Value> = query_json(c, "SELECT * FROM knowledge_points ORDER BY id", [])?
        .into_iter()
        .map(|mut k| {
            let id = k.i("id");
            k["favorite"] = json!(k.i("favorite") != 0);
            k["tags"] = json!(tags.remove(&id).unwrap_or_default());
            k["links"] = json!(links.remove(&id).unwrap_or_default());
            k["cards"] = json!(cards.remove(&id).unwrap_or_default());
            k
        })
        .collect();
    let mut out = json!({
        "format": FORMAT,
        "version": 1,
        "exported_at": now_iso(),
        "directories": query_json(c, "SELECT id, parent_id, name, sort_order FROM directories ORDER BY id", [])?,
        "knowledge_points": kps,
        "review_logs": if include_reviews { json!(query_json(c, "SELECT * FROM review_logs ORDER BY id", [])?) } else { json!([]) },
    });
    if include_settings {
        let mut s = serde_json::to_value(settings::get(c)?).unwrap();
        s.as_object_mut().unwrap().remove("ai_api_key");
        out["settings"] = s;
    }
    Ok(out)
}

fn opt_val(v: &Value) -> rusqlite::types::Value {
    match v {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => (*b as i64).into(),
        Value::Number(n) => n.as_i64().map(Into::into).unwrap_or_else(|| n.as_f64().unwrap_or(0.0).into()),
        Value::String(s) => s.clone().into(),
        other => other.to_string().into(),
    }
}

/// 从 JSON 备份导入：replace=true 清空后完整恢复，否则合并（ID 重新分配）
pub fn import_json(c: &Connection, data: &Value, replace: bool) -> R<Value> {
    if data["format"] != FORMAT {
        return Err(ApiError::bad("不是有效的知识库备份文件"));
    }
    let mut stats = (0, 0, 0, 0);
    tx(c, || {
        if replace {
            for t in ["review_logs", "card_states", "cards", "kp_links", "kp_tags", "tags", "knowledge_points", "directories"] {
                c.execute(&format!("DELETE FROM {t}"), [])?;
            }
        }
        // 目录：按父子顺序插入
        let mut dir_map: HashMap<i64, i64> = HashMap::new();
        let mut pending: Vec<Value> = data["directories"].as_array().cloned().unwrap_or_default();
        let all_ids: std::collections::HashSet<i64> = pending.iter().map(|d| d.i("id")).collect();
        let mut guard = 0;
        while !pending.is_empty() && guard < 1_000_000 {
            guard += 1;
            let d = pending.remove(0);
            let parent = d.opt_i("parent_id");
            let new_parent = match parent {
                Some(p) if dir_map.contains_key(&p) => Some(dir_map[&p]),
                Some(p) if all_ids.contains(&p) => {
                    pending.push(d);
                    continue;
                }
                _ => None,
            };
            c.execute("INSERT INTO directories(name, parent_id, sort_order) VALUES(?1, ?2, ?3)", params![d.s("name"), new_parent, d.f("sort_order")])?;
            dir_map.insert(d.i("id"), c.last_insert_rowid());
            stats.0 += 1;
        }
        let mut kp_map: HashMap<i64, i64> = HashMap::new();
        let mut card_map: HashMap<i64, i64> = HashMap::new();
        let kps = data["knowledge_points"].as_array().cloned().unwrap_or_default();
        for k in &kps {
            let title = k.opt_s("title").filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "未命名".into());
            let dir = k.opt_i("directory_id").and_then(|d| dir_map.get(&d).copied());
            let now = now_iso();
            c.execute(
                "INSERT INTO knowledge_points(directory_id, title, template, content, formula, proof, examples, pitfalls, source, difficulty, importance, favorite, sort_order, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
                params![
                    dir, title, templates::template(&k.s("template")).key, k.s("content"), k.s("formula"), k.s("proof"), k.s("examples"), k.s("pitfalls"), k.s("source"),
                    k.opt_i("difficulty").unwrap_or(3), k.opt_i("importance").unwrap_or(3), k["favorite"].as_bool().unwrap_or(false) as i64, k.f("sort_order"),
                    k.opt_s("created_at").unwrap_or_else(|| now.clone()), k.opt_s("updated_at").unwrap_or(now),
                ],
            )?;
            let id = c.last_insert_rowid();
            kp_map.insert(k.i("id"), id);
            stats.1 += 1;
            for t in k["tags"].as_array().cloned().unwrap_or_default() {
                if let Some(name) = t.as_str() {
                    c.execute("INSERT OR IGNORE INTO tags(name) VALUES(?1)", [name])?;
                    c.execute("INSERT OR IGNORE INTO kp_tags(kp_id, tag_id) VALUES(?1, (SELECT id FROM tags WHERE name = ?2))", params![id, name])?;
                }
            }
            for card in k["cards"].as_array().cloned().unwrap_or_default() {
                c.execute(
                    "INSERT INTO cards(kp_id, type, prompt, answer, suspended, created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                    params![id, card.opt_s("type").unwrap_or_else(|| "qa".into()), card.s("prompt"), card.s("answer"), card["suspended"].as_bool().unwrap_or(false) as i64, card.opt_s("created_at").unwrap_or_else(now_iso)],
                )?;
                let cid = c.last_insert_rowid();
                card_map.insert(card.i("id"), cid);
                let m = &card["memory"];
                c.execute(
                    "INSERT INTO card_states(card_id, due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                    params![cid, m.opt_s("due").unwrap_or_else(now_iso), m.f("stability"), m.f("difficulty"), m.f("elapsed_days"), m.f("scheduled_days"), m.i("learning_steps"), m.i("reps"), m.i("lapses"), m.i("state"), m.opt_s("last_review")],
                )?;
                stats.2 += 1;
            }
        }
        for k in &kps {
            for to in k["links"].as_array().cloned().unwrap_or_default() {
                if let (Some(a), Some(b)) = (kp_map.get(&k.i("id")), to.as_i64().and_then(|t| kp_map.get(&t))) {
                    c.execute("INSERT OR IGNORE INTO kp_links(from_id, to_id) VALUES(?1, ?2)", params![a, b])?;
                }
            }
        }
        for l in data["review_logs"].as_array().cloned().unwrap_or_default() {
            let Some(cid) = card_map.get(&l.i("card_id")) else { continue };
            c.execute(
                "INSERT INTO review_logs(card_id, rating, state, due, stability, difficulty, elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review_at, duration_ms, source) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![
                    cid, l.i("rating"), l.i("state"), opt_val(&l["due"]), opt_val(&l["stability"]), opt_val(&l["difficulty"]), opt_val(&l["elapsed_days"]),
                    opt_val(&l["last_elapsed_days"]), opt_val(&l["scheduled_days"]), l.i("learning_steps"), l.s("review_at"), l.i("duration_ms"),
                    l.opt_s("source").unwrap_or_else(|| "import".into()),
                ],
            )?;
            stats.3 += 1;
        }
        Ok(())
    })?;
    if replace {
        if let Some(s) = data["settings"].as_object() {
            settings::update(c, s)?;
        }
    }
    Ok(json!({ "directories": stats.0, "knowledge_points": stats.1, "cards": stats.2, "review_logs": stats.3 }))
}

// ---------------------------------------------------------------- Markdown

fn yaml_str(s: &str) -> String {
    static NEED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[:#\[\]{},"'\n]|^\s|\s$"#).unwrap());
    if NEED.is_match(s) { serde_json::to_string(s).unwrap() } else { s.to_string() }
}

pub fn export_markdown(c: &Connection) -> R<String> {
    let paths = path_map(c)?;
    let mut out = vec![];
    for k in query_json(c, "SELECT * FROM knowledge_points ORDER BY directory_id, sort_order, id", [])? {
        let tags = knowledge::tags_of(c, k.i("id"))?;
        let tpl = templates::template(&k.s("template"));
        let mut lines = vec![
            "---".to_string(),
            format!("title: {}", yaml_str(&k.s("title"))),
            format!("directory: {}", yaml_str(&paths.get(k.opt_i("directory_id")).replace(" / ", "/"))),
            format!("template: {}", k.s("template")),
            format!("tags: [{}]", tags.iter().map(|t| yaml_str(t)).collect::<Vec<_>>().join(", ")),
            format!("difficulty: {}", k.i("difficulty")),
            format!("importance: {}", k.i("importance")),
        ];
        if !k.s("source").is_empty() {
            lines.push(format!("source: {}", yaml_str(&k.s("source"))));
        }
        lines.extend(["---".into(), String::new(), format!("# {}", k.s("title")), String::new()]);
        for (i, f) in FIELD_KEYS.iter().enumerate() {
            let v = k.s(f);
            if !v.trim().is_empty() {
                let label = if tpl.labels[i].is_empty() { ["内容", "公式", "证明 / 推导", "例题", "易错点"][i] } else { tpl.labels[i] };
                lines.extend([format!("## {label}"), String::new(), v.trim().to_string(), String::new()]);
            }
        }
        out.push(lines.join("\n"));
    }
    Ok(out.join("\n"))
}

fn parse_frontmatter(text: &str) -> Map<String, Value> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\w+):\s*(.*)$").unwrap());
    let mut meta = Map::new();
    for line in text.lines() {
        let Some(m) = LINE.captures(line) else { continue };
        let raw = m[2].trim().to_string();
        let v = if raw.starts_with('[') && raw.ends_with(']') {
            json!(raw[1..raw.len() - 1].split(',').map(|s| s.trim().trim_matches(['"', '\'']).to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>())
        } else if raw.starts_with('"') {
            serde_json::from_str::<Value>(&raw).unwrap_or(json!(raw))
        } else {
            json!(raw)
        };
        meta.insert(m[1].to_string(), v);
    }
    meta
}

fn heading_field(name: &str, tpl: &templates::Template) -> Option<&'static str> {
    if let Some(i) = tpl.labels.iter().position(|l| !l.is_empty() && *l == name) {
        return Some(FIELD_KEYS[i]);
    }
    static PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        vec![
            (Regex::new(r"(?i)^(内容|详细说明|说明|定义|定理陈述.*|释义|题目|含义.*|content)$").unwrap(), "content"),
            (Regex::new(r"(?i)^(公式|核心公式|数学表达|音标.*|语法.*|涉及公式|formula)$").unwrap(), "formula"),
            (Regex::new(r"(?i)^(证明.*|推导|正确解答|原理|proof)$").unwrap(), "proof"),
            (Regex::new(r"(?i)^(例题|典型例题|例子.*|例句|代码示例|典型应用|我的错误答案|examples?)$").unwrap(), "examples"),
            (Regex::new(r"(?i)^(易错点.*|常见误解|注意事项|易混词.*|常见坑|错误原因.*|使用条件.*|pitfalls?)$").unwrap(), "pitfalls"),
        ]
    });
    PATTERNS.iter().find(|(re, _)| re.is_match(name)).map(|(_, f)| *f)
}

fn body_to_fields(body: &str, tpl_key: &str) -> Map<String, Value> {
    static H1: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*#\s+.+\n?").unwrap());
    let tpl = templates::template(tpl_key);
    let body = H1.replace(body, "");
    let mut buf: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut cur = "content";
    for line in body.lines() {
        if let Some(name) = line.strip_prefix("## ") {
            if let Some(f) = heading_field(name.trim(), tpl) {
                cur = f;
                continue;
            }
        }
        buf.entry(cur).or_default().push(line);
    }
    let mut m = Map::new();
    m.insert("content".into(), json!(""));
    for (k, v) in buf {
        m.insert(k.into(), json!(v.join("\n").trim()));
    }
    m
}

/// 解析 Markdown：带 frontmatter 的多知识点文件，或按一级标题拆分
pub fn parse_markdown(text: &str, filename: &str, default_dir: Option<&str>) -> Vec<Value> {
    static FM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^---\n([\s\S]*?)\n---\n").unwrap());
    static H1_SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^#\s+(.+)$").unwrap());
    let text = text.replace("\r\n", "\n");
    let blocks: Vec<(usize, usize, Map<String, Value>)> = FM
        .captures_iter(&text)
        .filter(|c| c[1].lines().any(|l| l.starts_with("title:")))
        .map(|c| {
            let m = c.get(0).unwrap();
            (m.start(), m.end(), parse_frontmatter(&c[1]))
        })
        .collect();
    let mut items = vec![];
    if !blocks.is_empty() {
        for (i, (_, end, meta)) in blocks.iter().enumerate() {
            let next = blocks.get(i + 1).map(|b| b.0).unwrap_or(text.len());
            let tpl = templates::template(meta.get("template").and_then(|v| v.as_str()).unwrap_or("general")).key;
            let mut item = body_to_fields(&text[*end..next], tpl);
            item.insert("title".into(), meta.get("title").cloned().unwrap_or(json!("未命名")));
            item.insert("template".into(), json!(tpl));
            let dir = meta.get("directory").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string()).or(default_dir.map(|s| s.to_string()));
            if let Some(d) = dir {
                item.insert("directory_path".into(), json!(d));
            }
            item.insert("tags".into(), match meta.get("tags") {
                Some(Value::Array(a)) => json!(a),
                Some(Value::String(s)) if !s.is_empty() => json!([s]),
                _ => json!([]),
            });
            for k in ["difficulty", "importance"] {
                if let Some(n) = meta.get(k).and_then(|v| v.as_str().and_then(|s| s.parse::<i64>().ok()).or(v.as_i64())) {
                    item.insert(k.into(), json!(n));
                }
            }
            item.insert("source".into(), meta.get("source").cloned().unwrap_or(json!("")));
            items.push(Value::Object(item));
        }
        return items;
    }
    let heads: Vec<(usize, String)> = H1_SPLIT.captures_iter(&text).map(|c| (c.get(0).unwrap().start(), c[1].trim().to_string())).collect();
    if !heads.is_empty() {
        for (i, (start, title)) in heads.iter().enumerate() {
            let end = heads.get(i + 1).map(|h| h.0).unwrap_or(text.len());
            let mut item = body_to_fields(&text[*start..end], "general");
            item.insert("title".into(), json!(title));
            if let Some(d) = default_dir {
                item.insert("directory_path".into(), json!(d));
            }
            items.push(Value::Object(item));
        }
    } else {
        let title = filename.trim_end_matches(".md").trim_end_matches(".markdown");
        let mut item = Map::new();
        item.insert("title".into(), json!(if title.is_empty() { "未命名" } else { title }));
        item.insert("content".into(), json!(text.trim()));
        if let Some(d) = default_dir {
            item.insert("directory_path".into(), json!(d));
        }
        items.push(Value::Object(item));
    }
    items
}

pub fn import_markdown(c: &Connection, files: &[(String, String)], default_dir: Option<&str>) -> R<Value> {
    let mut results = vec![];
    for (name, content) in files {
        for item in parse_markdown(content, name, default_dir) {
            let title = item.s("title");
            let r = knowledge::parse_input(c, &item, false).and_then(|i| knowledge::create(c, i));
            results.push(match r {
                Ok(id) => json!({ "title": title, "id": id, "status": "created" }),
                Err(e) => json!({ "title": title, "status": "error", "error": e.message }),
            });
        }
    }
    let created = results.iter().filter(|r| r["status"] == "created").count();
    Ok(json!({ "created": created, "results": results }))
}

pub fn export_review_csv(c: &Connection) -> R<String> {
    let paths = path_map(c)?;
    let esc = |v: String| format!("\"{}\"", v.replace('"', "\"\""));
    let mut lines = vec![["复习时间", "评分", "复习前状态", "计划间隔(天)", "用时(秒)", "卡片ID", "卡片类型", "知识点ID", "知识点", "目录"].map(|s| esc(s.into())).join(",")];
    for r in query_json(
        c,
        "SELECT r.review_at, r.rating, r.state, r.scheduled_days, r.duration_ms, r.card_id, c.type, k.id kp_id, k.title, k.directory_id FROM review_logs r JOIN cards c ON c.id = r.card_id JOIN knowledge_points k ON k.id = c.kp_id ORDER BY r.review_at",
        [],
    )? {
        let cell = |k: &str| match &r[k] {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            v => v.to_string(),
        };
        lines.push(
            [
                cell("review_at"), cell("rating"), cell("state"), cell("scheduled_days"), ((r.f("duration_ms") / 1000.0).round() as i64).to_string(),
                cell("card_id"), cell("type"), cell("kp_id"), cell("title"), paths.get(r.opt_i("directory_id")),
            ]
            .map(esc)
            .join(","),
        );
    }
    Ok(format!("\u{FEFF}{}", lines.join("\n")))
}

/// SQLite 数据库文件级备份
pub fn backup_file(c: &Connection, dest: &Path) -> R<()> {
    c.execute("VACUUM INTO ?1", [dest.to_string_lossy().to_string()])?;
    Ok(())
}
