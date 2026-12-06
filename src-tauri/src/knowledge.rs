//! 知识点、复习卡片、标签、双向链接、搜索与重复检测

use crate::db::tx;
use crate::directories::{self, path_map};
use crate::graph::{self, Origin, RelInput};
use crate::math::{normalize_delimiters, normalize_field};
use crate::scheduler::{self, MemState, STATE_COLS, decorate, mastery_score, rating_label};
use crate::settings;
use crate::templates::{self, FIELD_KEYS, card_type_name, default_cards, is_card_type, is_template, render};
use crate::util::*;
use chrono::{DateTime, Utc};
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

// ---------------------------------------------------------------- 标签与链接

fn set_tags(c: &Connection, kp_id: i64, tags: &[String]) -> R<()> {
    c.execute("DELETE FROM kp_tags WHERE kp_id = ?1", [kp_id])?;
    let mut seen = HashSet::new();
    for t in tags {
        let name = t.trim().trim_start_matches('#').trim().to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        c.execute("INSERT OR IGNORE INTO tags(name) VALUES(?1)", [&name])?;
        c.execute("INSERT OR IGNORE INTO kp_tags(kp_id, tag_id) VALUES(?1, (SELECT id FROM tags WHERE name = ?2))", params![kp_id, name])?;
    }
    c.execute("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM kp_tags)", [])?;
    Ok(())
}

pub fn list_tags(c: &Connection) -> R<Vec<Value>> {
    query_json(c, "SELECT t.name, COUNT(kt.kp_id) count FROM tags t LEFT JOIN kp_tags kt ON kt.tag_id = t.id GROUP BY t.id ORDER BY count DESC, t.name", [])
}

pub fn tags_of(c: &Connection, kp_id: i64) -> R<Vec<String>> {
    let mut stmt = c.prepare_cached("SELECT t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE kt.kp_id = ?1 ORDER BY t.name")?;
    let rows = stmt.query_map([kp_id], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// links 是建立"相关"关系的简便写法：只增加，不删除（删除关系需要 delete 权限，见 graph.rs）
fn add_links(c: &Connection, kp_id: i64, ids: &[i64], origin: &Origin) -> R<()> {
    for to in ids.iter().collect::<HashSet<_>>() {
        if *to != kp_id && !graph::pair_connected(c, kp_id, *to)? {
            graph::create_raw(c, &RelInput::new(kp_id, *to, "related_to"), origin)?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 输入校验

#[derive(Default)]
pub struct KpInput {
    pub cols: Vec<(&'static str, SqlValue)>,
    pub tags: Option<Vec<String>>,
    pub links: Option<Vec<i64>>,
    pub cards: Option<Vec<CardInput>>,
    pub auto_cards: bool,
    pub origin: Origin,
}

#[derive(Clone)]
pub struct CardInput {
    pub kind: String,
    pub prompt: String,
    pub answer: String,
    pub hint: String,
}

fn str_array(v: &Value, k: &str, max_items: usize, max_len: usize) -> R<Option<Vec<String>>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(a)) => {
            if a.len() > max_items {
                return Err(invalid(k, &format!("最多 {max_items} 项")));
            }
            a.iter()
                .map(|x| {
                    let s = x.as_str().map(|s| s.trim().to_string()).ok_or_else(|| invalid(k, "必须是字符串数组"))?;
                    if s.is_empty() || s.chars().count() > max_len {
                        return Err(invalid(k, &format!("每项长度为 1-{max_len}")));
                    }
                    Ok(s)
                })
                .collect::<R<Vec<_>>>()
                .map(Some)
        }
        Some(_) => Err(invalid(k, "必须是数组")),
    }
}

pub fn parse_card(v: &Value, partial: bool) -> R<Option<CardInput>> {
    if !v.is_object() {
        return Err(invalid("cards", "卡片必须是对象"));
    }
    let kind = opt_string(v, "type", 20)?;
    if let Some(k) = &kind {
        if !is_card_type(k) {
            return Err(invalid("type", "未知的卡片类型"));
        }
    }
    let prompt = opt_string(v, "prompt", 50_000)?;
    let answer = opt_string(v, "answer", 50_000)?;
    let hint = opt_string(v, "hint", 10_000)?;
    if partial && kind.is_none() && prompt.is_none() && answer.is_none() {
        return Ok(None);
    }
    Ok(Some(CardInput { kind: kind.unwrap_or_else(|| "qa".into()), prompt: prompt.unwrap_or_default(), answer: answer.unwrap_or_default(), hint: hint.unwrap_or_default() }))
}

/// 解析并规范化知识点输入（partial=true 用于更新，只处理出现的字段）
pub fn parse_input(c: &Connection, v: &Value, partial: bool) -> R<KpInput> {
    if !v.is_object() {
        return Err(ApiError::bad("参数校验失败：请求体必须是 JSON 对象"));
    }
    let mut out = KpInput { auto_cards: v.get("auto_cards").and_then(|x| x.as_bool()).unwrap_or(true), ..Default::default() };
    match opt_string(v, "title", 1000)? {
        Some(t) => {
            let t = t.trim().to_string();
            if t.is_empty() {
                return Err(invalid("title", "标题不能为空"));
            }
            if t.chars().count() > 300 {
                return Err(invalid("title", "标题不能超过 300 字"));
            }
            out.cols.push(("title", SqlValue::Text(t)));
        }
        None if !partial => return Err(invalid("title", "标题不能为空")),
        None => {}
    }
    match opt_string(v, "template", 50)? {
        Some(t) if !is_template(&t) => return Err(invalid("template", "未知的模板")),
        Some(t) => out.cols.push(("template", SqlValue::Text(t))),
        None if !partial => out.cols.push(("template", SqlValue::Text("general".into()))),
        None => {}
    }
    for f in FIELD_KEYS {
        match opt_string(v, f, 200_000)? {
            Some(s) => out.cols.push((f, SqlValue::Text(normalize_field(f, &s)))),
            None if !partial => out.cols.push((f, SqlValue::Text(String::new()))),
            None => {}
        }
    }
    match opt_string(v, "source", 2000)? {
        Some(s) => out.cols.push(("source", SqlValue::Text(s))),
        None if !partial => out.cols.push(("source", SqlValue::Text(String::new()))),
        None => {}
    }
    for k in ["difficulty", "importance"] {
        match opt_int_range(v, k, 1, 5)? {
            Some(n) => out.cols.push((k, SqlValue::Integer(n))),
            None if !partial => out.cols.push((k, SqlValue::Integer(3))),
            None => {}
        }
    }
    match opt_bool(v, "favorite")? {
        Some(b) => out.cols.push(("favorite", SqlValue::Integer(b as i64))),
        None if !partial => out.cols.push(("favorite", SqlValue::Integer(0))),
        None => {}
    }
    // 目录：directory_path 优先（默认自动创建缺失层级）
    if let Some(p) = opt_string(v, "directory_path", 500)?.filter(|p| !p.trim().is_empty()) {
        let create = v.get("create_directories").and_then(|x| x.as_bool()).unwrap_or(true);
        let (id, _) = directories::resolve_path(c, &p, create)?;
        out.cols.push(("directory_id", SqlValue::Integer(id)));
    } else {
        match v.get("directory_id") {
            Some(Value::Null) => out.cols.push(("directory_id", SqlValue::Null)),
            Some(x) => {
                let id = as_id(x).ok_or_else(|| invalid("directory_id", "必须是正整数"))?;
                directories::get(c, id)?;
                out.cols.push(("directory_id", SqlValue::Integer(id)));
            }
            None if !partial => out.cols.push(("directory_id", SqlValue::Null)),
            None => {}
        }
    }
    out.tags = str_array(v, "tags", 50, 50)?;
    out.links = match v.get("links") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            if a.len() > 200 {
                return Err(invalid("links", "最多 200 项"));
            }
            Some(a.iter().map(|x| as_id(x).ok_or_else(|| invalid("links", "必须是知识点 ID 数组"))).collect::<R<Vec<_>>>()?)
        }
        Some(_) => return Err(invalid("links", "必须是数组")),
    };
    out.cards = match v.get("cards") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            if a.len() > 50 {
                return Err(invalid("cards", "最多 50 张卡片"));
            }
            Some(a.iter().map(|x| parse_card(x, false).map(|c| c.unwrap())).collect::<R<Vec<_>>>()?)
        }
        Some(_) => return Err(invalid("cards", "必须是数组")),
    };
    Ok(out)
}

// ---------------------------------------------------------------- 知识点 CRUD

fn add_card_raw(c: &Connection, kp_id: i64, card: &CardInput) -> R<i64> {
    let kind = if is_card_type(&card.kind) { card.kind.as_str() } else { "qa" };
    let max: f64 = c.query_row("SELECT COALESCE(MAX(sort_order), 0) FROM cards WHERE kp_id = ?1", [kp_id], |r| r.get(0))?;
    c.execute(
        "INSERT INTO cards(kp_id, type, prompt, answer, hint, sort_order) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
        params![kp_id, kind, normalize_delimiters(&card.prompt), normalize_delimiters(&card.answer), normalize_delimiters(&card.hint), max + 1.0],
    )?;
    let id = c.last_insert_rowid();
    scheduler::init_state(c, id)?;
    Ok(id)
}

pub fn create(c: &Connection, input: KpInput) -> R<i64> {
    tx(c, || {
        let cols: Vec<&str> = input.cols.iter().map(|(k, _)| *k).collect();
        c.execute(
            &format!("INSERT INTO knowledge_points({}) VALUES({})", cols.join(","), placeholders(cols.len())),
            params_from_iter(input.cols.iter().map(|(_, v)| v.clone())),
        )?;
        let id = c.last_insert_rowid();
        set_tags(c, id, input.tags.as_deref().unwrap_or(&[]))?;
        add_links(c, id, input.links.as_deref().unwrap_or(&[]), &input.origin)?;
        let cards = match &input.cards {
            Some(cs) if !cs.is_empty() => cs.clone(),
            _ if !input.auto_cards => vec![],
            _ => {
                let kp: Value = Value::Object(input.cols.iter().map(|(k, v)| (k.to_string(), sql_to_json(v))).collect());
                default_cards(&kp).into_iter().map(|(kind, prompt, answer)| CardInput { kind, prompt, answer, hint: String::new() }).collect()
            }
        };
        for card in &cards {
            add_card_raw(c, id, card)?;
        }
        Ok(id)
    })
}

fn sql_to_json(v: &SqlValue) -> Value {
    match v {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => json!(i),
        SqlValue::Real(f) => json!(f),
        SqlValue::Text(s) => json!(s),
        SqlValue::Blob(_) => Value::Null,
    }
}

pub fn update(c: &Connection, id: i64, input: KpInput) -> R<Value> {
    if c.query_row("SELECT id FROM knowledge_points WHERE id = ?1", [id], |r| r.get::<_, i64>(0)).optional()?.is_none() {
        return Err(ApiError::not_found(format!("知识点不存在：{id}")));
    }
    tx(c, || {
        if !input.cols.is_empty() || input.tags.is_some() {
            let sets: String = input.cols.iter().map(|(k, _)| format!("{k} = ?, ")).collect();
            let mut p: Vec<SqlValue> = input.cols.iter().map(|(_, v)| v.clone()).collect();
            p.push(SqlValue::Text(now_iso()));
            p.push(SqlValue::Integer(id));
            c.execute(&format!("UPDATE knowledge_points SET {sets}updated_at = ? WHERE id = ?"), params_from_iter(p))?;
        }
        if let Some(t) = &input.tags {
            set_tags(c, id, t)?;
        }
        if let Some(l) = &input.links {
            add_links(c, id, l, &input.origin)?;
        }
        Ok(())
    })?;
    get(c, id, true)
}

pub fn delete(c: &Connection, id: i64) -> R<Value> {
    let relations = query_i64(c, "SELECT COUNT(*) FROM kp_relations WHERE source_id = ?1 OR target_id = ?1", [id])?;
    if c.execute("DELETE FROM knowledge_points WHERE id = ?1", [id])? == 0 {
        return Err(ApiError::not_found(format!("知识点不存在：{id}")));
    }
    c.execute("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM kp_tags)", [])?;
    Ok(json!({ "deleted": id, "relationships_removed": relations }))
}

pub fn move_many(c: &Connection, ids: &[i64], dir: Option<i64>) -> R<Value> {
    if let Some(d) = dir {
        directories::get(c, d)?;
    }
    tx(c, || {
        for id in ids {
            c.execute("UPDATE knowledge_points SET directory_id = ?1, updated_at = ?2 WHERE id = ?3", params![dir, now_iso(), id])?;
        }
        Ok(())
    })?;
    Ok(json!({ "moved": ids.len() }))
}

pub fn toggle_favorite(c: &Connection, id: i64, value: Option<bool>) -> R<Value> {
    let cur: i64 = c
        .query_row("SELECT favorite FROM knowledge_points WHERE id = ?1", [id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("知识点不存在：{id}")))?;
    let v = value.unwrap_or(cur == 0);
    c.execute("UPDATE knowledge_points SET favorite = ?1 WHERE id = ?2", params![v as i64, id])?;
    Ok(json!({ "favorite": v }))
}

// ---------------------------------------------------------------- 卡片

pub fn render_card(card: &Value, kp: &Value) -> Value {
    let mut c = card.clone();
    c["prompt_rendered"] = json!(render(&card.s("prompt"), kp));
    c["answer_rendered"] = json!(render(&card.s("answer"), kp));
    c["hint_rendered"] = json!(render(&card.s("hint"), kp));
    c
}

pub fn cards_of(c: &Connection, kp: &Value, at: DateTime<Utc>) -> R<Vec<Value>> {
    let st = settings::get(c)?;
    let mut stmt = c.prepare_cached(&format!(
        "SELECT c.id, c.kp_id, c.type, c.prompt, c.answer, c.suspended, c.hint, {STATE_COLS} FROM cards c LEFT JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ?1 ORDER BY c.sort_order, c.id"
    ))?;
    let rows = stmt.query_map([kp.i("id")], |r| {
        let kind: String = r.get(2)?;
        let card = json!({
            "id": r.get::<_, i64>(0)?, "kp_id": r.get::<_, i64>(1)?, "type": kind, "type_label": card_type_name(&kind),
            "prompt": r.get::<_, String>(3)?, "answer": r.get::<_, String>(4)?, "suspended": r.get::<_, i64>(5)? != 0, "hint": r.get::<_, String>(6)?,
        });
        let state = if r.get::<_, Option<i64>>(7)?.is_some() { Some(MemState::from_row(r, 7)?) } else { None };
        Ok((card, state))
    })?;
    let mut out = vec![];
    for row in rows {
        let (card, state) = row?;
        let mut v = render_card(&card, kp);
        v["memory"] = state.map(|s| decorate(&s, at, &st)).unwrap_or(Value::Null);
        out.push(v);
    }
    Ok(out)
}

fn kp_row(c: &Connection, id: i64) -> R<Value> {
    query_one(c, "SELECT * FROM knowledge_points WHERE id = ?1", [id])?.ok_or_else(|| ApiError::not_found(format!("知识点不存在：{id}")))
}

pub fn card_row(c: &Connection, id: i64) -> R<Value> {
    query_one(c, "SELECT * FROM cards WHERE id = ?1", [id])?.ok_or_else(|| ApiError::not_found(format!("卡片不存在：{id}")))
}

pub fn card_full(c: &Connection, id: i64) -> R<Value> {
    let card = card_row(c, id)?;
    let kp = kp_row(c, card.i("kp_id"))?;
    cards_of(c, &kp, now())?.into_iter().find(|x| x.i("id") == id).ok_or_else(|| ApiError::not_found("卡片不存在"))
}

pub fn add_card(c: &Connection, kp_id: i64, card: &CardInput) -> R<Value> {
    kp_row(c, kp_id)?;
    let id = tx(c, || add_card_raw(c, kp_id, card))?;
    card_full(c, id)
}

pub fn update_card(c: &Connection, id: i64, v: &Value) -> R<Value> {
    let cur = card_row(c, id)?;
    let kind = opt_string(v, "type", 20)?.unwrap_or_else(|| cur.s("type"));
    if !is_card_type(&kind) {
        return Err(invalid("type", "未知的卡片类型"));
    }
    let prompt = opt_string(v, "prompt", 50_000)?.map(|s| normalize_delimiters(&s)).unwrap_or_else(|| cur.s("prompt"));
    let answer = opt_string(v, "answer", 50_000)?.map(|s| normalize_delimiters(&s)).unwrap_or_else(|| cur.s("answer"));
    let hint = opt_string(v, "hint", 10_000)?.map(|s| normalize_delimiters(&s)).unwrap_or_else(|| cur.s("hint"));
    let suspended = opt_bool(v, "suspended")?.map(|b| b as i64).unwrap_or(cur.i("suspended"));
    c.execute(
        "UPDATE cards SET type=?1, prompt=?2, answer=?3, suspended=?4, updated_at=?5, hint=?7 WHERE id=?6",
        params![kind, prompt, answer, suspended, now_iso(), id, hint],
    )?;
    if opt_bool(v, "reset")?.unwrap_or(false) {
        scheduler::reset(c, id)?;
    }
    card_full(c, id)
}

pub fn delete_card(c: &Connection, id: i64) -> R<Value> {
    card_row(c, id)?;
    c.execute("DELETE FROM cards WHERE id = ?1", [id])?;
    Ok(json!({ "deleted": id }))
}

// ---------------------------------------------------------------- 掌握度

pub fn mastery_level(m: f64, reviewed: usize) -> &'static str {
    if reviewed == 0 {
        "未学习"
    } else if m >= 0.9 {
        "牢固"
    } else if m >= 0.75 {
        "良好"
    } else if m >= 0.5 {
        "一般"
    } else {
        "薄弱"
    }
}

pub fn states_of_kp(c: &Connection, kp_id: i64) -> R<Vec<MemState>> {
    let mut stmt = c.prepare_cached(&format!("SELECT {STATE_COLS} FROM cards c JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ?1 AND c.suspended = 0"))?;
    let rows = stmt.query_map([kp_id], |r| MemState::from_row(r, 0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn mastery_of(c: &Connection, kp_id: i64, at: DateTime<Utc>) -> R<Value> {
    let states = states_of_kp(c, kp_id)?;
    if states.is_empty() {
        return Ok(json!({ "mastery": 0, "level": "无卡片", "cards": 0, "reviewed_cards": 0, "due_cards": 0, "new_cards": 0, "next_review": null, "lapses": 0 }));
    }
    let reviewed: Vec<&MemState> = states.iter().filter(|s| s.state != 0).collect();
    let m = states.iter().map(|s| mastery_score(s, at)).sum::<f64>() / states.len() as f64;
    let next = reviewed.iter().map(|s| s.due_raw.clone()).min();
    Ok(json!({
        "mastery": r3(m),
        "level": mastery_level(m, reviewed.len()),
        "cards": states.len(),
        "reviewed_cards": reviewed.len(),
        "due_cards": reviewed.iter().filter(|s| s.due <= at).count(),
        "new_cards": states.len() - reviewed.len(),
        "next_review": next,
        "lapses": states.iter().map(|s| s.lapses).sum::<i64>(),
    }))
}

// ---------------------------------------------------------------- 读取

pub fn get(c: &Connection, id: i64, with_history: bool) -> R<Value> {
    let mut kp = kp_row(c, id)?;
    let at = now();
    let paths = path_map(c)?;
    kp["favorite"] = json!(kp.i("favorite") != 0);
    kp["directory_path"] = json!(paths.get(kp.opt_i("directory_id")));
    kp["tags"] = json!(tags_of(c, id)?);
    // links / backlinks 由图谱关系得出（不区分类型）；完整信息见 relationships
    kp["links"] = json!(query_json(c, "SELECT DISTINCT k.id, k.title FROM kp_relations r JOIN knowledge_points k ON k.id = r.target_id WHERE r.source_id = ?1", [id])?);
    kp["backlinks"] = json!(query_json(c, "SELECT DISTINCT k.id, k.title FROM kp_relations r JOIN knowledge_points k ON k.id = r.source_id WHERE r.target_id = ?1", [id])?);
    kp["relationships"] = json!(graph::relations_of(c, id)?);
    kp["cards"] = json!(cards_of(c, &kp, at)?);
    kp["mastery"] = mastery_of(c, id, at)?;
    if with_history {
        let mut hist = query_json(
            c,
            "SELECT r.id, r.card_id, r.rating, r.review_at, r.duration_ms, r.scheduled_days, c.type FROM review_logs r JOIN cards c ON c.id = r.card_id WHERE c.kp_id = ?1 ORDER BY r.review_at DESC LIMIT 200",
            [id],
        )?;
        for h in hist.iter_mut() {
            h["rating_label"] = json!(rating_label(h.i("rating")));
        }
        kp["history"] = json!(hist);
        let mut stmt = c.prepare_cached(&format!("SELECT c.type, {STATE_COLS} FROM cards c JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ?1 AND s.state != 0"))?;
        let curves: Vec<Value> = stmt
            .query_map([id], |r| Ok((r.get::<_, String>(0)?, MemState::from_row(r, 1)?)))?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(|(kind, s)| {
                let days = ((s.stability * 3.0).ceil() as i64).clamp(30, 365);
                json!({ "card_id": s.card_id, "type": kind, "stability": s.stability, "last_review": s.last_review_raw, "points": scheduler::curve_points(&s, days) })
            })
            .collect();
        kp["curves"] = json!(curves);
    }
    Ok(kp)
}

/// 搜索 / 列表
pub fn search(c: &Connection, q: &Map<String, Value>) -> R<Value> {
    let qs = |k: &str| q.get(k).map(|v| v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string())).filter(|s| !s.is_empty());
    let mut where_: Vec<String> = vec![];
    let mut p: Vec<SqlValue> = vec![];
    match qs("directory_id").as_deref() {
        Some("none") | Some("null") => where_.push("k.directory_id IS NULL".into()),
        Some(d) => {
            let id = d.parse::<i64>().map_err(|_| invalid("directory_id", "必须是目录 ID"))?;
            let include_sub = qs("include_sub").map(|s| s != "false").unwrap_or(true);
            let ids = if include_sub { directories::subtree_ids(c, id)? } else { vec![id] };
            where_.push(format!("k.directory_id IN ({})", placeholders(ids.len())));
            p.extend(sql_ids(&ids));
        }
        None => {}
    }
    if let Some(tag) = qs("tag") {
        where_.push("k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE t.name = ?)".into());
        p.push(SqlValue::Text(tag));
    }
    if matches!(qs("favorite").as_deref(), Some("true") | Some("1")) {
        where_.push("k.favorite = 1".into());
    }
    if let Some(t) = qs("template") {
        where_.push("k.template = ?".into());
        p.push(SqlValue::Text(t));
    }
    let terms: Vec<String> = qs("q").unwrap_or_default().split_whitespace().map(|s| s.to_string()).collect();
    for t in &terms {
        where_.push("(k.title LIKE ? OR k.content LIKE ? OR k.formula LIKE ? OR k.proof LIKE ? OR k.examples LIKE ? OR k.pitfalls LIKE ? OR k.notes LIKE ? OR k.source LIKE ? OR k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags tg ON tg.id = kt.tag_id WHERE tg.name LIKE ?))".into());
        for _ in 0..9 {
            p.push(SqlValue::Text(format!("%{t}%")));
        }
    }
    let w = if where_.is_empty() { String::new() } else { format!("WHERE {}", where_.join(" AND ")) };
    let order = match qs("sort").as_deref() {
        Some("created") => "k.created_at DESC",
        Some("title") => "k.title COLLATE NOCASE",
        Some("importance") => "k.importance DESC, k.updated_at DESC",
        Some("manual") => "k.sort_order, k.id",
        _ => "k.updated_at DESC",
    };
    let total = c.query_row(&format!("SELECT COUNT(*) FROM knowledge_points k {w}"), params_from_iter(p.clone()), |r| r.get::<_, i64>(0))?;
    let boost = if terms.is_empty() { "" } else { "(CASE WHEN k.title LIKE ? THEN 0 ELSE 1 END), " };
    if let Some(t) = terms.first() {
        p.push(SqlValue::Text(format!("%{t}%")));
    }
    let limit = qs("limit").and_then(|s| s.parse::<i64>().ok()).unwrap_or(50).clamp(1, 500);
    let offset = qs("offset").and_then(|s| s.parse::<i64>().ok()).unwrap_or(0).max(0);
    p.push(SqlValue::Integer(limit));
    p.push(SqlValue::Integer(offset));
    let rows = query_json(
        c,
        &format!(
            "SELECT k.id, k.title, k.template, k.directory_id, k.difficulty, k.importance, k.favorite, k.source, k.updated_at, k.created_at, substr(k.content, 1, 200) snippet FROM knowledge_points k {w} ORDER BY {boost}{order} LIMIT ? OFFSET ?"
        ),
        params_from_iter(p),
    )?;
    let paths = path_map(c)?;
    let at = now();
    let items = rows
        .into_iter()
        .map(|mut r| {
            let id = r.i("id");
            r["favorite"] = json!(r.i("favorite") != 0);
            r["directory_path"] = json!(paths.get(r.opt_i("directory_id")));
            r["tags"] = json!(tags_of(c, id)?);
            r["mastery"] = mastery_of(c, id, at)?;
            Ok(r)
        })
        .collect::<R<Vec<_>>>()?;
    Ok(json!({ "total": total, "items": items }))
}

// ---------------------------------------------------------------- 相似 / 重复检测

pub fn bigrams(s: &str) -> HashSet<String> {
    let t: Vec<char> = s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect();
    let mut set = HashSet::new();
    if t.len() == 1 {
        set.insert(t[0].to_string());
    }
    for w in t.windows(2) {
        set.insert(w.iter().collect());
    }
    set
}

pub fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    inter / (a.len() as f64 + b.len() as f64 - inter)
}

pub fn find_similar(c: &Connection, title: &str, content: &str, exclude: Option<i64>, threshold: f64, limit: usize) -> R<Vec<Value>> {
    let ta = bigrams(title);
    let ca = bigrams(&truncate_chars(content, 3000));
    let paths = path_map(c)?;
    let mut stmt = c.prepare_cached("SELECT id, title, directory_id, substr(content, 1, 3000) FROM knowledge_points")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, String>(3)?)))?;
    let mut out = vec![];
    for row in rows {
        let (id, t, dir, body) = row?;
        if Some(id) == exclude {
            continue;
        }
        let ts = jaccard(&ta, &bigrams(&t));
        let cs = if ca.is_empty() { 0.0 } else { jaccard(&ca, &bigrams(&body)) };
        let exact = title.trim().to_lowercase() == t.trim().to_lowercase();
        let score = if exact { 1.0 } else if ca.is_empty() { ts } else { ts * 0.6 + cs * 0.4 };
        let score = (score * 100.0).round() / 100.0;
        let ts = (ts * 100.0).round() / 100.0;
        if score >= threshold || ts >= 0.6 {
            out.push((score, json!({ "id": id, "title": t, "directory_path": paths.get(dir), "score": score, "title_similarity": ts })));
        }
    }
    out.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    Ok(out.into_iter().take(limit).map(|x| x.1).collect())
}

/// 批量创建（单个失败不影响其他）
pub fn bulk_create(c: &Connection, items: &[Value], skip_duplicates: bool, origin: &Origin) -> R<Value> {
    let mut results = vec![];
    for (i, item) in items.iter().enumerate() {
        let r = (|| -> R<Value> {
            if skip_duplicates {
                if let Some(dup) = find_similar(c, &item.s("title"), &item.s("content"), None, 0.85, 1)?.into_iter().next() {
                    return Ok(json!({ "index": i, "status": "skipped", "reason": "疑似重复", "duplicate_of": dup }));
                }
            }
            let mut input = parse_input(c, item, false)?;
            input.origin = origin.clone();
            Ok(json!({ "index": i, "status": "created", "id": create(c, input)? }))
        })();
        results.push(r.unwrap_or_else(|e| json!({ "index": i, "status": "error", "error": e.message })));
    }
    let created = results.iter().filter(|r| r["status"] == "created").count();
    Ok(json!({ "created": created, "results": results }))
}

/// 启动时修复已保存的公式分隔符（幂等）
pub fn repair_math(c: &Connection) -> R<usize> {
    let mut fixed = 0;
    for k in query_json(c, "SELECT id, content, formula, proof, examples, pitfalls, notes FROM knowledge_points", [])? {
        let changed: Vec<(&str, String)> = FIELD_KEYS.iter().filter_map(|f| {
            let old = k.s(f);
            let new = normalize_field(f, &old);
            (new != old).then_some((*f, new))
        }).collect();
        if !changed.is_empty() {
            for (f, v) in &changed {
                c.execute(&format!("UPDATE knowledge_points SET {f} = ?1 WHERE id = ?2"), params![v, k.i("id")])?;
            }
            fixed += 1;
        }
    }
    for card in query_json(c, "SELECT id, prompt, answer FROM cards", [])? {
        let (p, a) = (normalize_delimiters(&card.s("prompt")), normalize_delimiters(&card.s("answer")));
        if p != card.s("prompt") || a != card.s("answer") {
            c.execute("UPDATE cards SET prompt = ?1, answer = ?2 WHERE id = ?3", params![p, a, card.i("id")])?;
            fixed += 1;
        }
    }
    Ok(fixed)
}

pub fn template_name(key: &str) -> &'static str {
    templates::template(key).name
}
