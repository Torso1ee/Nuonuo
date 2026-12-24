//! 知识图谱：知识点之间的类型化关系、有界遍历、前置链、图谱复习与统计。
//! REST 接口、MCP 工具和应用界面共用这里的校验规则；关系建议见 suggestions.rs。
//! 关系独立于目录：移动或重命名知识点不影响关系；关系的变化也不会影响卡片的记忆状态。

use crate::auth::{self, Actor};
use crate::db::tx;
use crate::directories::{self, PathMap, path_map};
use crate::knowledge::{mastery_of, tags_of};
use crate::math::normalize_delimiters;
use crate::review::{self, Scope};
use crate::settings;
use crate::suggestions;
use crate::util::*;
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::LazyLock;

pub const MAX_NODES: i64 = 500;
const MAX_EDGES: usize = 5000;
/// 路径搜索最多展开的步数，防止稠密图中组合爆炸
const MAX_PATH_STEPS: usize = 20_000;

// ---------------------------------------------------------------- 关系类型

#[derive(Clone)]
pub struct RelType {
    pub key: String,
    /// "源 <label> 目标"
    pub label: String,
    /// "目标 <inverse_label> 源"
    pub inverse_label: String,
    pub description: String,
    pub symmetric: bool,
    pub builtin: bool,
}

const BUILTIN: &[(&str, &str, &str, &str, bool)] = &[
    ("prerequisite_of", "前置于", "需要先学", "源是理解目标的前置知识", false),
    ("derived_from", "推导自", "可推导出", "源由目标推导而来", false),
    ("generalizes", "推广了", "被推广为", "源是目标的推广", false),
    ("special_case_of", "特例于", "有特例", "源是目标的特例", false),
    ("applies_to", "应用于", "可使用", "源（概念、方法或定理）可应用于目标", false),
    ("example_of", "例证", "有例子", "源是目标的一个例子", false),
    ("part_of", "属于", "包含", "源是目标的组成部分或子主题", false),
    ("contrasts_with", "对比", "对比", "两者值得对比区分（对称）", true),
    ("confused_with", "易混淆", "易混淆", "概念、适用条件或结论容易混淆，说明具体区别（对称）", true),
    ("related_to", "相关", "相关", "两者有一般的概念联系（对称）", true),
];

pub const PREREQUISITE: &str = "prerequisite_of";

/// A 推广了 B 等价于 B 特例于 A
fn inverse_of(kind: &str) -> Option<&'static str> {
    match kind {
        "generalizes" => Some("special_case_of"),
        "special_case_of" => Some("generalizes"),
        _ => None,
    }
}

pub struct Types(pub Vec<RelType>);

impl Types {
    pub fn load(c: &Connection) -> R<Self> {
        let mut v: Vec<RelType> = BUILTIN
            .iter()
            .map(|(k, l, i, d, s)| RelType { key: k.to_string(), label: l.to_string(), inverse_label: i.to_string(), description: d.to_string(), symmetric: *s, builtin: true })
            .collect();
        let mut stmt = c.prepare_cached("SELECT key, label, inverse_label, description, symmetric FROM relation_types ORDER BY created_at, key")?;
        for t in stmt.query_map([], |r| Ok(RelType { key: r.get(0)?, label: r.get(1)?, inverse_label: r.get(2)?, description: r.get(3)?, symmetric: r.get(4)?, builtin: false }))? {
            v.push(t?);
        }
        Ok(Types(v))
    }
    pub fn get(&self, k: &str) -> Option<&RelType> {
        self.0.iter().find(|t| t.key == k)
    }
    fn symmetric(&self, k: &str) -> bool {
        self.get(k).map(|t| t.symmetric).unwrap_or(false)
    }
    fn check(&self, k: &str) -> R<()> {
        if self.get(k).is_some() {
            return Ok(());
        }
        Err(invalid("type", &format!("未知的关系类型：{k}。可用类型：{}", self.0.iter().map(|t| t.key.as_str()).collect::<Vec<_>>().join("、"))))
    }
    /// 为关系或建议补充显示名称
    pub fn decorate(&self, mut r: Value) -> Value {
        let k = r.s("type");
        let t = self.get(&k);
        r["type_label"] = json!(t.map(|t| t.label.as_str()).unwrap_or(&k));
        r["inverse_label"] = json!(t.map(|t| t.inverse_label.as_str()).unwrap_or(&k));
        r["symmetric"] = json!(t.map(|t| t.symmetric).unwrap_or(false));
        r
    }
}

pub fn list_types(c: &Connection) -> R<Vec<Value>> {
    let mut counts: HashMap<String, i64> = query_json(c, "SELECT type, COUNT(*) n FROM kp_relations GROUP BY type", [])?.iter().map(|r| (r.s("type"), r.i("n"))).collect();
    Ok(Types::load(c)?
        .0
        .into_iter()
        .map(|t| json!({ "key": t.key, "label": t.label, "inverse_label": t.inverse_label, "description": t.description, "symmetric": t.symmetric, "builtin": t.builtin, "count": counts.remove(&t.key).unwrap_or(0) }))
        .collect())
}

static TYPE_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_]{1,39}$").unwrap());

/// 创建自定义关系类型；名称与对称性相同的类型已存在时直接返回（可安全重试）
pub fn create_type(c: &Connection, v: &Value, actor: &str) -> R<Value> {
    let key = opt_string(v, "key", 40)?.unwrap_or_default();
    if !TYPE_KEY.is_match(&key) {
        return Err(invalid("key", "只能使用小写字母、数字和下划线，以字母开头，2-40 个字符"));
    }
    let label = opt_string(v, "label", 30)?.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).ok_or_else(|| invalid("label", "不能为空"))?;
    let symmetric = opt_bool(v, "symmetric")?.unwrap_or(false);
    let inverse = opt_string(v, "inverse_label", 30)?.map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && !symmetric).unwrap_or_else(|| if symmetric { label.clone() } else { format!("{label}（反向）") });
    let description = opt_string(v, "description", 500)?.unwrap_or_default();
    let find = || -> R<Option<Value>> { Ok(list_types(c)?.into_iter().find(|t| t.s("key") == key)) };
    if let Some(t) = find()? {
        if t.s("label") == label && t["symmetric"] == symmetric {
            return Ok(t);
        }
        return Err(ApiError::conflict(format!("关系类型已存在：{key}")).with_details(t));
    }
    c.execute("INSERT INTO relation_types(key, label, inverse_label, description, symmetric) VALUES(?1,?2,?3,?4,?5)", params![key, label, inverse, description, symmetric])?;
    auth::audit(c, actor, "relation_type.create", Some(&key), Some(v))?;
    Ok(find()?.unwrap())
}

/// 只能删除未被使用的自定义类型
pub fn delete_type(c: &Connection, key: &str, actor: &str) -> R<Value> {
    if BUILTIN.iter().any(|t| t.0 == key) {
        return Err(ApiError::bad("内置关系类型不能删除"));
    }
    let used = query_i64(c, "SELECT (SELECT COUNT(*) FROM kp_relations WHERE type = ?1) + (SELECT COUNT(*) FROM relation_suggestions WHERE type = ?1 AND status = 'pending')", [key])?;
    if used > 0 {
        return Err(ApiError::conflict(format!("仍有 {used} 条关系或建议使用此类型，不能删除")));
    }
    tx(c, || {
        c.execute("DELETE FROM relation_suggestions WHERE type = ?1", [key])?;
        if c.execute("DELETE FROM relation_types WHERE key = ?1", [key])? == 0 {
            return Err(ApiError::not_found(format!("关系类型不存在：{key}")));
        }
        auth::audit(c, actor, "relation_type.delete", Some(key), None)
    })?;
    Ok(json!({ "deleted": key }))
}

// ---------------------------------------------------------------- 输入

/// 关系的来源：操作者，以及 manual 手动 / ai AI 生成 / rule 规则匹配
#[derive(Clone, Debug)]
pub struct Origin {
    pub actor: String,
    pub provenance: String,
}

impl Default for Origin {
    fn default() -> Self {
        Origin { actor: "owner".into(), provenance: "manual".into() }
    }
}

impl Origin {
    pub fn of(a: &Actor) -> Self {
        Origin { actor: a.name.clone(), provenance: if a.is_token() { "ai" } else { "manual" }.into() }
    }
    fn with(&self, v: &Value) -> R<Self> {
        let mut o = self.clone();
        if let Some(p) = opt_string(v, "provenance", 10)? {
            if !["manual", "ai"].contains(&p.as_str()) {
                return Err(invalid("provenance", "必须是 manual 或 ai"));
            }
            o.provenance = p;
        }
        Ok(o)
    }
}

#[derive(Clone, Debug)]
pub struct RelInput {
    pub source_id: i64,
    pub target_id: i64,
    pub kind: String,
    pub explanation: String,
    /// 支持该关系的来源或依据
    pub evidence: String,
    pub confidence: Option<f64>,
}

impl RelInput {
    pub fn new(source_id: i64, target_id: i64, kind: &str) -> Self {
        RelInput { source_id, target_id, kind: kind.into(), explanation: String::new(), evidence: String::new(), confidence: None }
    }

    /// base 不为空时用于修改：只覆盖出现的字段
    pub fn parse(v: &Value, base: Option<&Value>) -> R<Self> {
        if !v.is_object() {
            return Err(ApiError::bad("参数校验失败：关系必须是 JSON 对象"));
        }
        let id = |k: &str| -> R<i64> {
            match v.get(k).filter(|x| !x.is_null()) {
                Some(x) => as_id(x).ok_or_else(|| invalid(k, "必须是知识点 ID（正整数）")),
                None => base.map(|b| b.i(k)).ok_or_else(|| invalid(k, "不能为空")),
            }
        };
        let text = |k: &str, max: usize| -> R<String> { Ok(opt_string(v, k, max)?.map(|s| normalize_delimiters(&s)).unwrap_or_else(|| base.map(|b| b.s(k)).unwrap_or_default())) };
        Ok(RelInput {
            source_id: id("source_id")?,
            target_id: id("target_id")?,
            kind: opt_string(v, "type", 40)?.or_else(|| base.map(|b| b.s("type"))).filter(|s| !s.is_empty()).ok_or_else(|| invalid("type", "不能为空"))?,
            explanation: text("explanation", 20_000)?,
            evidence: text("evidence", 2000)?,
            confidence: match v.get("confidence") {
                Some(_) => opt_num_range(v, "confidence", 0.0, 1.0)?,
                None => base.and_then(|b| b["confidence"].as_f64()),
            },
        })
    }

    pub fn check(&self, c: &Connection, types: &Types) -> R<()> {
        types.check(&self.kind)?;
        if self.source_id == self.target_id {
            return Err(invalid("target_id", "不能与自身建立关系"));
        }
        for (k, id) in [("source_id", self.source_id), ("target_id", self.target_id)] {
            if !kp_exists(c, id)? {
                return Err(invalid(k, &format!("知识点不存在：{id}")));
            }
        }
        Ok(())
    }
}

fn kp_exists(c: &Connection, id: i64) -> R<bool> {
    Ok(c.prepare_cached("SELECT EXISTS(SELECT 1 FROM knowledge_points WHERE id = ?1)")?.query_row([id], |r| r.get(0))?)
}

pub fn require_kp(c: &Connection, id: i64) -> R<()> {
    if kp_exists(c, id)? { Ok(()) } else { Err(ApiError::not_found(format!("知识点不存在：{id}"))) }
}

/// 查找等价的关系：相同方向与类型；对称类型不分方向；互逆类型（推广 / 特例）反向也等价
pub fn equivalent(c: &Connection, table: &str, extra: &str, i: &RelInput, types: &Types) -> R<Option<i64>> {
    let back = if types.symmetric(&i.kind) { i.kind.as_str() } else { inverse_of(&i.kind).unwrap_or("") };
    Ok(c.prepare_cached(&format!("SELECT id FROM {table} WHERE ((source_id = ?1 AND target_id = ?2 AND type = ?3) OR (source_id = ?2 AND target_id = ?1 AND type = ?4)) {extra} ORDER BY id DESC LIMIT 1"))?
        .query_row(params![i.source_id, i.target_id, i.kind, back], |r| r.get(0))
        .optional()?)
}

pub fn pair_connected(c: &Connection, a: i64, b: i64) -> R<bool> {
    Ok(c.prepare_cached("SELECT EXISTS(SELECT 1 FROM kp_relations WHERE (source_id = ?1 AND target_id = ?2) OR (source_id = ?2 AND target_id = ?1))")?.query_row([a, b], |r| r.get(0))?)
}

/// 幂等执行：同一操作者用同一幂等键重试时，返回第一次的结果
fn idempotent(c: &Connection, actor: &str, v: &Value, f: impl FnOnce() -> R<Value>) -> R<Value> {
    let Some(key) = opt_string(v, "idempotency_key", 200)?.filter(|k| !k.is_empty()) else { return f() };
    let hash = hex::encode(Sha256::digest(v.to_string().as_bytes()));
    c.execute("DELETE FROM idempotency_keys WHERE created_at < ?1", [iso(now() - Duration::days(7))])?;
    let prev: Option<(String, String)> = c.query_row("SELECT request, response FROM idempotency_keys WHERE actor = ?1 AND key = ?2", [actor, &key], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    if let Some((req, res)) = prev {
        if req != hash {
            return Err(ApiError::conflict("此幂等键已用于内容不同的请求"));
        }
        let mut out: Value = serde_json::from_str(&res).map_err(|e| ApiError::internal(e.to_string()))?;
        out["replayed"] = json!(true);
        return Ok(out);
    }
    let out = f()?;
    c.execute("INSERT INTO idempotency_keys(actor, key, request, response, created_at) VALUES(?1,?2,?3,?4,?5)", params![actor, key, hash, out.to_string(), now_iso()])?;
    Ok(out)
}

// ---------------------------------------------------------------- 关系 CRUD

const REL_SELECT: &str = "SELECT r.id, r.source_id, a.title source_title, r.target_id, b.title target_title, r.type, r.explanation, r.evidence, r.confidence, r.provenance, r.created_by, r.version, r.created_at, r.updated_at, 'confirmed' status \
     FROM kp_relations r JOIN knowledge_points a ON a.id = r.source_id JOIN knowledge_points b ON b.id = r.target_id";

fn rel_by_id(c: &Connection, id: i64, types: &Types) -> R<Value> {
    Ok(types.decorate(query_one(c, &format!("{REL_SELECT} WHERE r.id = ?1"), [id])?.ok_or_else(|| ApiError::not_found(format!("关系不存在：{id}")))?))
}

pub fn get_relation(c: &Connection, id: i64) -> R<Value> {
    rel_by_id(c, id, &Types::load(c)?)
}

pub fn relations_of(c: &Connection, kp_id: i64) -> R<Vec<Value>> {
    let types = Types::load(c)?;
    Ok(query_json(c, &format!("{REL_SELECT} WHERE r.source_id = ?1 OR r.target_id = ?1 ORDER BY r.type, r.id"), [kp_id])?.into_iter().map(|r| relative(types.decorate(r), kp_id)).collect())
}

/// 补充相对于某个知识点的方向与对方信息
pub fn relative(mut r: Value, kp_id: i64) -> Value {
    let out = r.i("source_id") == kp_id;
    r["direction"] = json!(if r["symmetric"] == true { "symmetric" } else if out { "outgoing" } else { "incoming" });
    r["other_id"] = r[if out { "target_id" } else { "source_id" }].clone();
    r["other_title"] = r[if out { "target_title" } else { "source_title" }].clone();
    r
}

/// 创建关系（不开启事务）。等价关系已存在时返回已有关系，不做任何修改。返回 (id, 是否新建)
pub fn create_raw(c: &Connection, i: &RelInput, o: &Origin) -> R<(i64, bool)> {
    let types = Types::load(c)?;
    i.check(c, &types)?;
    if let Some(id) = equivalent(c, "kp_relations", "", i, &types)? {
        return Ok((id, false));
    }
    let t = now_iso();
    c.execute(
        "INSERT INTO kp_relations(source_id, target_id, type, explanation, evidence, confidence, provenance, created_by, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
        params![i.source_id, i.target_id, i.kind, i.explanation, i.evidence, i.confidence, o.provenance, o.actor, t],
    )?;
    let id = c.last_insert_rowid();
    // 等价的待确认建议随之视为已接受
    if let Some(s) = equivalent(c, "relation_suggestions", "AND status = 'pending'", i, &types)? {
        c.execute("UPDATE relation_suggestions SET status = 'accepted', relation_id = ?1, reviewed_by = ?2, updated_at = ?3 WHERE id = ?4", params![id, o.actor, t, s])?;
    }
    auth::audit(c, &o.actor, "relation.create", Some(&format!("relation:{id}")), Some(&json!({ "source_id": i.source_id, "target_id": i.target_id, "type": i.kind, "provenance": o.provenance })))?;
    Ok((id, true))
}

/// 前置关系形成的环（不阻止创建，只报告）
pub fn cycle_warning(c: &Connection, source: i64, target: i64, kind: &str) -> R<Vec<Value>> {
    if kind != PREREQUISITE {
        return Ok(vec![]);
    }
    let mut prev: HashMap<i64, i64> = HashMap::from([(target, 0)]);
    let mut q = VecDeque::from([target]);
    while let Some(n) = q.pop_front() {
        if n == source {
            let mut path = vec![source];
            let mut cur = source;
            while let Some(p) = prev.get(&cur).copied().filter(|p| *p != 0) {
                path.push(p);
                cur = p;
            }
            path.push(source);
            path.reverse(); // source → target → … → source
            return Ok(vec![cycle_json(c, &path)?]);
        }
        for e in edges_at(c, n)? {
            if e.kind == PREREQUISITE && e.s == n && !prev.contains_key(&e.t) {
                prev.insert(e.t, n);
                q.push_back(e.t);
            }
        }
    }
    Ok(vec![])
}

fn cycle_json(c: &Connection, path: &[i64]) -> R<Value> {
    let nodes = path.iter().map(|id| Ok(json!({ "id": id, "title": title(c, *id)? }))).collect::<R<Vec<_>>>()?;
    let text = nodes.iter().map(|n| n.s("title")).collect::<Vec<_>>().join(" → ");
    Ok(json!({ "type": "prerequisite_cycle", "message": format!("前置关系形成循环：{text}"), "path": nodes }))
}

fn title(c: &Connection, id: i64) -> R<String> {
    Ok(c.prepare_cached("SELECT title FROM knowledge_points WHERE id = ?1")?.query_row([id], |r| r.get(0)).optional()?.unwrap_or_default())
}

fn create_one(c: &Connection, v: &Value, o: &Origin) -> R<Value> {
    let i = RelInput::parse(v, None)?;
    let o = o.with(v)?;
    if opt_bool(v, "as_suggestion")?.unwrap_or(false) {
        return suggestions::add_raw(c, &i, &o);
    }
    let (id, created) = create_raw(c, &i, &o)?;
    Ok(json!({ "status": if created { "created" } else { "existing" }, "relationship": get_relation(c, id)?, "warnings": cycle_warning(c, i.source_id, i.target_id, &i.kind)? }))
}

pub fn create(c: &Connection, v: &Value, o: &Origin) -> R<Value> {
    tx(c, || idempotent(c, &o.actor, v, || create_one(c, v, o)))
}

pub fn update(c: &Connection, id: i64, v: &Value, actor: &str) -> R<Value> {
    tx(c, || update_raw(c, id, v, actor))
}

fn check_version(v: &Value, cur: &Value) -> R<()> {
    let expected = opt_int_range(v, "expected_version", 1, i64::MAX)?.ok_or_else(|| invalid("expected_version", "不能为空，请先读取关系获得当前 version"))?;
    if expected != cur.i("version") {
        return Err(ApiError::conflict(format!("关系已被修改（当前版本 {}，提供的版本 {expected}），请重新读取后再试", cur.i("version"))).with_details(cur.clone()));
    }
    Ok(())
}

fn update_raw(c: &Connection, id: i64, v: &Value, actor: &str) -> R<Value> {
    let cur = get_relation(c, id)?;
    check_version(v, &cur)?;
    let types = Types::load(c)?;
    let i = RelInput::parse(v, Some(&cur))?;
    i.check(c, &types)?;
    if let Some(dup) = equivalent(c, "kp_relations", &format!("AND id != {id}"), &i, &types)? {
        return Err(ApiError::conflict("已存在等价的关系").with_details(get_relation(c, dup)?));
    }
    c.execute(
        "UPDATE kp_relations SET source_id=?1, target_id=?2, type=?3, explanation=?4, evidence=?5, confidence=?6, version=version+1, updated_at=?7 WHERE id=?8",
        params![i.source_id, i.target_id, i.kind, i.explanation, i.evidence, i.confidence, now_iso(), id],
    )?;
    let new = get_relation(c, id)?;
    let brief = |r: &Value| json!({ "source_id": r["source_id"], "target_id": r["target_id"], "type": r["type"], "explanation": truncate_chars(&r.s("explanation"), 500), "version": r["version"] });
    auth::audit(c, actor, "relation.update", Some(&format!("relation:{id}")), Some(&json!({ "before": brief(&cur), "after": brief(&new) })))?;
    Ok(json!({ "status": "updated", "relationship": new, "warnings": cycle_warning(c, i.source_id, i.target_id, &i.kind)? }))
}

/// 删除关系。两端的知识点、卡片和复习记录不受影响
pub fn delete(c: &Connection, id: i64, v: &Value, actor: &str) -> R<Value> {
    tx(c, || {
        let cur = get_relation(c, id)?;
        check_version(v, &cur)?;
        c.execute("DELETE FROM kp_relations WHERE id = ?1", [id])?;
        auth::audit(c, actor, "relation.delete", Some(&format!("relation:{id}")), Some(&cur))?;
        Ok(json!({ "deleted": id, "relationship": cur }))
    })
}

/// 批量创建或修改：带 id 与 expected_version 的条目为修改，其余为创建。单条失败不影响其他条目
pub fn batch_upsert(c: &Connection, v: &Value, o: &Origin) -> R<Value> {
    let items = v["relationships"].as_array().filter(|x| !x.is_empty() && x.len() <= 500).ok_or_else(|| invalid("relationships", "需要 1-500 条关系"))?;
    tx(c, || {
        idempotent(c, &o.actor, v, || {
            let results: Vec<Value> = items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    let r = match item.get("id").filter(|x| !x.is_null()) {
                        Some(id) => as_id(id).ok_or_else(|| invalid("id", "必须是正整数")).and_then(|id| update_raw(c, id, item, &o.actor)),
                        None => create_one(c, item, o),
                    };
                    let mut out = r.unwrap_or_else(|e| json!({ "status": "error", "error": e.message, "details": e.details }));
                    out["index"] = json!(i);
                    out
                })
                .collect();
            let n = |s: &str| results.iter().filter(|r| r["status"] == s).count();
            Ok(json!({ "created": n("created"), "updated": n("updated"), "existing": n("existing"), "suggested": n("suggested"), "errors": n("error"), "results": results }))
        })
    })
}

// ---------------------------------------------------------------- 参数（查询字符串与 JSON 通用）

/// 逗号分隔的字符串或字符串数组
fn list_arg(v: &Value, k: &str) -> R<Vec<String>> {
    Ok(match v.get(k) {
        None | Some(Value::Null) => vec![],
        Some(Value::String(s)) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
        Some(Value::Array(a)) => a.iter().map(|x| x.as_str().map(|s| s.to_string()).ok_or_else(|| invalid(k, "必须是字符串数组"))).collect::<R<_>>()?,
        Some(_) => return Err(invalid(k, "必须是数组或逗号分隔的字符串")),
    })
}

fn types_arg(v: &Value, types: &Types) -> R<Vec<String>> {
    let l = list_arg(v, "types")?;
    for t in &l {
        types.check(t)?;
    }
    Ok(l)
}

pub fn id_arg(v: &Value, k: &str) -> R<Option<i64>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(x) => as_id(x).map(Some).ok_or_else(|| invalid(k, "必须是正整数")),
    }
}

fn flag(v: &Value, k: &str, default: bool) -> bool {
    match v.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) if !s.is_empty() => s != "false" && s != "0",
        _ => default,
    }
}

pub fn list_relations(c: &Connection, v: &Value) -> R<Value> {
    let types = Types::load(c)?;
    let limit = opt_int_range(v, "limit", 1, MAX_NODES)?.unwrap_or(100);
    let item = id_arg(v, "item_id")?;
    let mut w = vec!["r.id > ?".to_string()];
    let mut p = vec![SqlValue::Integer(opt_int_range(v, "cursor", 0, i64::MAX)?.unwrap_or(0))];
    if let Some(id) = item {
        require_kp(c, id)?;
        // 类型 key 只含小写字母、数字和下划线，可以直接拼接
        let sym = types.0.iter().filter(|t| t.symmetric).map(|t| format!("'{}'", t.key)).collect::<Vec<_>>().join(",");
        w.push(match direction_arg(v)? {
            Dir::Both => "(r.source_id = ? OR r.target_id = ?)".into(),
            Dir::Out => format!("(r.source_id = ? OR (r.target_id = ? AND r.type IN ({sym})))"),
            Dir::In => format!("(r.target_id = ? OR (r.source_id = ? AND r.type IN ({sym})))"),
        });
        p.extend([SqlValue::Integer(id), SqlValue::Integer(id)]);
    }
    let kinds = types_arg(v, &types)?;
    if !kinds.is_empty() {
        w.push(format!("r.type IN ({})", placeholders(kinds.len())));
        p.extend(kinds.into_iter().map(SqlValue::Text));
    }
    if let Some(x) = opt_string(v, "provenance", 10)?.filter(|s| !s.is_empty()) {
        w.push("r.provenance = ?".into());
        p.push(SqlValue::Text(x));
    }
    if let Some(d) = id_arg(v, "directory_id")? {
        let ids = directories::subtree_ids(c, d)?;
        let ph = placeholders(ids.len());
        w.push(format!("(a.directory_id IN ({ph}) OR b.directory_id IN ({ph}))"));
        p.extend(sql_ids(&ids));
        p.extend(sql_ids(&ids));
    }
    p.push(SqlValue::Integer(limit + 1));
    let mut rows = query_json(c, &format!("{REL_SELECT} WHERE {} ORDER BY r.id LIMIT ?", w.join(" AND ")), params_from_iter(p))?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next = if more { rows.last().map(|r| r["id"].clone()) } else { None };
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let r = types.decorate(r);
            match item {
                Some(id) => relative(r, id),
                None => r,
            }
        })
        .collect();
    Ok(json!({ "relationships": items, "next_cursor": next }))
}

// ---------------------------------------------------------------- 图查询

#[derive(Clone, Debug)]
struct Edge {
    id: i64,
    s: i64,
    t: i64,
    kind: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Dir {
    Out,
    In,
    Both,
}

fn direction_arg(v: &Value) -> R<Dir> {
    match v.s("direction").as_str() {
        "" | "both" => Ok(Dir::Both),
        "outgoing" => Ok(Dir::Out),
        "incoming" => Ok(Dir::In),
        _ => Err(invalid("direction", "必须是 outgoing、incoming 或 both")),
    }
}

fn edge_row(r: &rusqlite::Row) -> rusqlite::Result<Edge> {
    Ok(Edge { id: r.get(0)?, s: r.get(1)?, t: r.get(2)?, kind: r.get(3)? })
}

fn edges_at(c: &Connection, id: i64) -> R<Vec<Edge>> {
    let mut stmt = c.prepare_cached("SELECT id, source_id, target_id, type FROM kp_relations WHERE source_id = ?1 OR target_id = ?1 ORDER BY id")?;
    Ok(stmt.query_map([id], edge_row)?.collect::<Result<_, _>>()?)
}

fn all_edges(c: &Connection) -> R<Vec<Edge>> {
    let mut stmt = c.prepare_cached("SELECT id, source_id, target_id, type FROM kp_relations ORDER BY id")?;
    Ok(stmt.query_map([], edge_row)?.collect::<Result<_, _>>()?)
}

/// 从 from 沿边能到达的另一端；对称关系不受方向限制
fn step(e: &Edge, from: i64, dir: Dir, types: &Types) -> Option<i64> {
    let sym = types.symmetric(&e.kind);
    if e.s == from && (sym || dir != Dir::In) {
        Some(e.t)
    } else if e.t == from && (sym || dir != Dir::Out) {
        Some(e.s)
    } else {
        None
    }
}

/// 有界广度优先遍历，返回 (按发现顺序的 (id, 深度), 是否因数量上限截断)
fn traverse(c: &Connection, root: i64, depth: i64, kinds: &[String], dir: Dir, limit: usize, types: &Types) -> R<(Vec<(i64, i64)>, bool)> {
    let mut seen = HashSet::from([root]);
    let mut out = vec![(root, 0)];
    let mut i = 0;
    while i < out.len() {
        let (n, d) = out[i];
        i += 1;
        if d >= depth {
            continue;
        }
        for e in edges_at(c, n)? {
            if !kinds.is_empty() && !kinds.contains(&e.kind) {
                continue;
            }
            if let Some(m) = step(&e, n, dir, types).filter(|m| !seen.contains(m)) {
                if out.len() >= limit {
                    return Ok((out, true));
                }
                seen.insert(m);
                out.push((m, d + 1));
            }
        }
    }
    Ok((out, false))
}

fn node_json(c: &Connection, id: i64, paths: &PathMap, at: DateTime<Utc>) -> R<Value> {
    let mut n = query_one(
        c,
        "SELECT k.id, k.title, k.template, k.directory_id, k.importance, k.difficulty, (SELECT COUNT(*) FROM kp_relations r WHERE r.source_id = k.id OR r.target_id = k.id) degree FROM knowledge_points k WHERE k.id = ?1",
        [id],
    )?
    .ok_or_else(|| ApiError::not_found(format!("知识点不存在：{id}")))?;
    n["directory_path"] = json!(paths.get(n.opt_i("directory_id")));
    n["tags"] = json!(tags_of(c, id)?);
    n["mastery"] = mastery_of(c, id, at)?;
    n["pending_questions"] = json!(query_i64(c,
        "SELECT COUNT(*) FROM question_links l JOIN attempts a ON a.id =
         (SELECT MAX(id) FROM attempts WHERE question_id=l.question_id)
         WHERE l.kp_id=?1 AND a.due_day IS NOT NULL", [id])?);
    Ok(n)
}

/// 两端都在 ids 中的关系（完整信息）
fn edges_among(c: &Connection, ids: &HashSet<i64>, kinds: &[String], types: &Types) -> R<(Vec<Value>, bool)> {
    let mut out = vec![];
    let mut sorted: Vec<i64> = ids.iter().copied().collect();
    sorted.sort_unstable();
    for id in sorted {
        for e in edges_at(c, id)? {
            if e.s == id && ids.contains(&e.t) && (kinds.is_empty() || kinds.contains(&e.kind)) {
                if out.len() >= MAX_EDGES {
                    return Ok((out, true));
                }
                out.push(rel_by_id(c, e.id, types)?);
            }
        }
    }
    Ok((out, false))
}

/// 按目录、标签、掌握等级和复习状态筛选知识点 ID（升序）
pub fn matching_ids(c: &Connection, v: &Value, at: DateTime<Utc>) -> R<Vec<i64>> {
    let mut w = vec!["1 = 1".to_string()];
    let mut p: Vec<SqlValue> = vec![];
    if let Some(d) = id_arg(v, "directory_id")? {
        directories::get(c, d)?;
        let ids = if flag(v, "include_sub", true) { directories::subtree_ids(c, d)? } else { vec![d] };
        w.push(format!("k.directory_id IN ({})", placeholders(ids.len())));
        p.extend(sql_ids(&ids));
    }
    let mut tags = list_arg(v, "tags")?;
    tags.extend(v.opt_s("tag").filter(|t| !t.is_empty()));
    for t in tags {
        w.push("k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE t.name = ?)".into());
        p.push(SqlValue::Text(t));
    }
    let mut stmt = c.prepare(&format!("SELECT k.id FROM knowledge_points k WHERE {} ORDER BY k.id", w.join(" AND ")))?;
    let ids: Vec<i64> = stmt.query_map(params_from_iter(p), |r| r.get(0))?.collect::<Result<_, _>>()?;
    let levels = list_arg(v, "levels")?;
    let status = v.s("review_status");
    if !["", "due", "new", "reviewed", "none"].contains(&status.as_str()) {
        return Err(invalid("review_status", "必须是 due、new、reviewed 或 none"));
    }
    if levels.is_empty() && status.is_empty() {
        return Ok(ids);
    }
    let mut kept = vec![];
    for id in ids {
        let m = mastery_of(c, id, at)?;
        let ok = match status.as_str() {
            "due" => m.i("due_cards") > 0,
            "new" => m.i("new_cards") > 0,
            "reviewed" => m.i("reviewed_cards") > 0,
            "none" => m.i("cards") == 0,
            _ => true,
        };
        if ok && (levels.is_empty() || levels.contains(&m.s("level"))) {
            kept.push(id);
        }
    }
    Ok(kept)
}

/// 按知识点 ID 分页的图。每条边只在"较大端点"所在的页返回一次，合并各页即得到完整的图
pub fn get_graph(c: &Connection, v: &Value, at: DateTime<Utc>) -> R<Value> {
    let types = Types::load(c)?;
    let kinds = types_arg(v, &types)?;
    let limit = opt_int_range(v, "limit", 1, MAX_NODES)?.unwrap_or(200) as usize;
    let cursor = opt_int_range(v, "cursor", 0, i64::MAX)?.unwrap_or(0);
    let all = matching_ids(c, v, at)?;
    let set: HashSet<i64> = all.iter().copied().collect();
    let rest: Vec<i64> = all.iter().copied().filter(|i| *i > cursor).collect();
    let page = &rest[..rest.len().min(limit)];
    let paths = path_map(c)?;
    let nodes = page.iter().map(|id| node_json(c, *id, &paths, at)).collect::<R<Vec<_>>>()?;
    let mut edges = vec![];
    let mut truncated = false;
    'outer: for id in page {
        for e in edges_at(c, *id)? {
            let other = if e.s == *id { e.t } else { e.s };
            if other < *id && set.contains(&other) && (kinds.is_empty() || kinds.contains(&e.kind)) {
                if edges.len() >= MAX_EDGES {
                    truncated = true;
                    break 'outer;
                }
                edges.push(rel_by_id(c, e.id, &types)?);
            }
        }
    }
    let mut out = json!({
        "nodes": nodes, "edges": edges, "total_nodes": all.len(), "edges_truncated": truncated,
        "next_cursor": if rest.len() > page.len() { json!(page.last()) } else { Value::Null },
    });
    if flag(v, "include_suggestions", false) {
        let in_page: HashSet<i64> = page.iter().copied().collect();
        out["suggestions"] = json!(suggestions::pending_where(c, &kinds, |a, b| in_page.contains(&a.max(b)) && set.contains(&a.min(b)))?);
    }
    Ok(out)
}

pub fn neighbors(c: &Connection, id: i64, v: &Value, at: DateTime<Utc>) -> R<Value> {
    require_kp(c, id)?;
    let types = Types::load(c)?;
    let kinds = types_arg(v, &types)?;
    let depth = opt_int_range(v, "depth", 1, 5)?.unwrap_or(1);
    let limit = opt_int_range(v, "limit", 1, MAX_NODES)?.unwrap_or(100) as usize;
    let dir = direction_arg(v)?;
    let (mut found, mut truncated) = traverse(c, id, depth, &kinds, dir, limit, &types)?;
    // expand：另外展开这些知识点的直接相邻知识点（界面逐步展开时使用，按展开顺序）
    for e in list_arg(v, "expand")?.iter().take(100) {
        let e = parse_id(e)?;
        let Some(base) = found.iter().find(|x| x.0 == e).map(|x| x.1) else { continue };
        let (more, t) = traverse(c, e, 1, &kinds, dir, limit, &types)?;
        truncated |= t;
        for (n, d) in more {
            if found.iter().any(|x| x.0 == n) {
                continue;
            }
            if found.len() >= limit {
                truncated = true;
                break;
            }
            found.push((n, base + d));
        }
    }
    let paths = path_map(c)?;
    let nodes = found
        .iter()
        .map(|(n, d)| {
            let mut x = node_json(c, *n, &paths, at)?;
            x["depth"] = json!(d);
            Ok(x)
        })
        .collect::<R<Vec<_>>>()?;
    let ids: HashSet<i64> = found.iter().map(|x| x.0).collect();
    let (edges, et) = edges_among(c, &ids, &kinds, &types)?;
    let mut out = json!({ "center": id, "nodes": nodes, "edges": edges, "truncated": truncated, "edges_truncated": et });
    if flag(v, "include_suggestions", false) {
        out["suggestions"] = json!(suggestions::pending_where(c, &kinds, |a, b| ids.contains(&a) && ids.contains(&b))?);
    }
    Ok(out)
}

/// 两个知识点之间的关系路径（由短到长，不重复经过同一知识点）
pub fn find_paths(c: &Connection, v: &Value) -> R<Value> {
    let need = |k: &str| -> R<i64> { id_arg(v, k)?.ok_or_else(|| invalid(k, "不能为空")) };
    let (from, to) = (need("source_id")?, need("target_id")?);
    require_kp(c, from)?;
    require_kp(c, to)?;
    if from == to {
        return Err(invalid("target_id", "起点和终点不能相同"));
    }
    let types = Types::load(c)?;
    let kinds = types_arg(v, &types)?;
    let depth = opt_int_range(v, "depth", 1, 8)?.unwrap_or(4) as usize;
    let limit = opt_int_range(v, "limit", 1, 50)?.unwrap_or(5) as usize;
    let dir = if flag(v, "directed", false) { Dir::Out } else { Dir::Both };
    let mut cache: HashMap<i64, Vec<Edge>> = HashMap::new();
    let mut queue: VecDeque<(Vec<i64>, Vec<i64>)> = VecDeque::from([(vec![from], vec![])]);
    let mut paths = vec![];
    let mut steps = 0;
    let mut truncated = false;
    'search: while let Some((nodes, edges)) = queue.pop_front() {
        if edges.len() >= depth {
            continue;
        }
        let last = *nodes.last().unwrap();
        if !cache.contains_key(&last) {
            cache.insert(last, edges_at(c, last)?);
        }
        for e in &cache[&last] {
            if !kinds.is_empty() && !kinds.contains(&e.kind) {
                continue;
            }
            let Some(n) = step(e, last, dir, &types).filter(|n| !nodes.contains(n)) else { continue };
            steps += 1;
            if steps > MAX_PATH_STEPS || (n == to && paths.len() >= limit) {
                truncated = true;
                break 'search;
            }
            let mut np = nodes.clone();
            np.push(n);
            let mut ep = edges.clone();
            ep.push(e.id);
            if n == to {
                paths.push((np, ep));
            } else {
                queue.push_back((np, ep));
            }
        }
    }
    let out = paths
        .iter()
        .map(|(ns, es)| {
            Ok(json!({
                "length": es.len(),
                "nodes": ns.iter().map(|n| Ok(json!({ "id": n, "title": title(c, *n)? }))).collect::<R<Vec<_>>>()?,
                "relationships": es.iter().map(|e| rel_by_id(c, *e, &types)).collect::<R<Vec<_>>>()?,
            }))
        })
        .collect::<R<Vec<_>>>()?;
    Ok(json!({ "paths": out, "truncated": truncated }))
}

// ---------------------------------------------------------------- 前置链

/// 拓扑排序；存在环时返回 Err(环中及其下游的节点)。rank 用于同级排序（大者在前）
fn topo(ids: &[i64], edges: &[(i64, i64)], rank: &HashMap<i64, i64>) -> Result<Vec<i64>, HashSet<i64>> {
    let mut indeg: HashMap<i64, usize> = ids.iter().map(|i| (*i, 0)).collect();
    let mut next: HashMap<i64, Vec<i64>> = HashMap::new();
    for (a, b) in edges {
        *indeg.entry(*b).or_default() += 1;
        next.entry(*a).or_default().push(*b);
    }
    let key = |i: i64| (-rank.get(&i).copied().unwrap_or(0), i);
    let mut ready: BTreeSet<(i64, i64)> = indeg.iter().filter(|(_, d)| **d == 0).map(|(i, _)| key(*i)).collect();
    let mut out = vec![];
    while let Some(k) = ready.pop_first() {
        out.push(k.1);
        for n in next.get(&k.1).into_iter().flatten() {
            let d = indeg.get_mut(n).unwrap();
            *d -= 1;
            if *d == 0 {
                ready.insert(key(*n));
            }
        }
    }
    if out.len() == indeg.len() {
        return Ok(out);
    }
    let done: HashSet<i64> = out.into_iter().collect();
    Err(indeg.into_keys().filter(|i| !done.contains(i)).collect())
}

/// 在前置边中找出环（每个节点只报告一次，最多 max 个），每个环首尾为同一节点
fn find_cycles(edges: &[(i64, i64)], max: usize) -> Vec<Vec<i64>> {
    let ids: Vec<i64> = edges.iter().flat_map(|(a, b)| [*a, *b]).collect::<BTreeSet<_>>().into_iter().collect();
    let none = HashMap::new();
    // 先正反两次拓扑剥离，只留下环以及环之间的节点
    let Err(left) = topo(&ids, edges, &none) else { return vec![] };
    let rev: Vec<(i64, i64)> = edges.iter().filter(|(a, b)| left.contains(a) && left.contains(b)).map(|(a, b)| (*b, *a)).collect();
    let Err(core) = topo(&left.iter().copied().collect::<Vec<_>>(), &rev, &none) else { return vec![] };
    let mut next: HashMap<i64, Vec<i64>> = HashMap::new();
    for (a, b) in edges.iter().filter(|(a, b)| core.contains(a) && core.contains(b)) {
        next.entry(*a).or_default().push(*b);
    }
    let mut covered: HashSet<i64> = HashSet::new();
    let mut out = vec![];
    let mut starts: Vec<i64> = core.into_iter().collect();
    starts.sort_unstable();
    for s in starts {
        if covered.contains(&s) || out.len() >= max {
            continue;
        }
        let mut prev: HashMap<i64, i64> = HashMap::new();
        let mut q = VecDeque::from([s]);
        'bfs: while let Some(n) = q.pop_front() {
            for m in next.get(&n).into_iter().flatten() {
                if *m == s {
                    let mut path = vec![s, n];
                    let mut cur = n;
                    while cur != s {
                        cur = prev[&cur];
                        path.push(cur);
                    }
                    path.reverse();
                    covered.extend(path.iter().copied());
                    out.push(path);
                    break 'bfs;
                }
                if !prev.contains_key(m) {
                    prev.insert(*m, n);
                    q.push_back(*m);
                }
            }
        }
    }
    out
}

pub fn prerequisite_chain(c: &Connection, id: i64, v: &Value, at: DateTime<Utc>) -> R<Value> {
    require_kp(c, id)?;
    let types = Types::load(c)?;
    let depth = opt_int_range(v, "depth", 1, 50)?.unwrap_or(10);
    let limit = opt_int_range(v, "limit", 1, MAX_NODES)?.unwrap_or(200) as usize;
    let kinds = [PREREQUISITE.to_string()];
    let (found, truncated) = traverse(c, id, depth, &kinds, Dir::In, limit, &types)?;
    let ids: HashSet<i64> = found.iter().map(|x| x.0).collect();
    let paths = path_map(c)?;
    let mut nodes: HashMap<i64, Value> = HashMap::new();
    for (n, d) in &found {
        let mut x = node_json(c, *n, &paths, at)?;
        x["depth"] = json!(d);
        nodes.insert(*n, x);
    }
    let (edges, _) = edges_among(c, &ids, &kinds, &types)?;
    let pairs: Vec<(i64, i64)> = edges.iter().map(|e| (e.i("source_id"), e.i("target_id"))).collect();
    let rank: HashMap<i64, i64> = found.iter().copied().collect();
    let list: Vec<i64> = found.iter().map(|x| x.0).collect();
    let (order, warnings) = match topo(&list, &pairs, &rank) {
        Ok(o) => (json!(o.iter().enumerate().map(|(i, n)| json!({ "step": i + 1, "id": n, "title": nodes[n]["title"], "mastery": nodes[n]["mastery"] })).collect::<Vec<_>>()), vec![]),
        // 有循环依赖时不编造顺序，只报告
        Err(_) => (Value::Null, find_cycles(&pairs, 10).iter().map(|p| cycle_json(c, p)).collect::<R<Vec<_>>>()?),
    };
    Ok(json!({ "item_id": id, "nodes": list.iter().map(|i| nodes[i].clone()).collect::<Vec<_>>(), "edges": edges, "suggested_order": order, "warnings": warnings, "truncated": truncated }))
}

fn prerequisite_pairs(edges: &[Edge]) -> Vec<(i64, i64)> {
    edges.iter().filter(|e| e.kind == PREREQUISITE).map(|e| (e.s, e.t)).collect()
}

// ---------------------------------------------------------------- 图谱复习

/// scope：item（仅该知识点）、prerequisites（含全部前置）、neighborhood（邻域）；未提供 item_id 时按目录 / 标签等筛选。
/// 默认遵守每日复习上限；order=prerequisite 时新卡片按前置顺序排列
pub fn review_candidates(c: &Connection, v: &Value, at: DateTime<Utc>) -> R<Value> {
    let types = Types::load(c)?;
    let kinds = types_arg(v, &types)?;
    let mode = v.opt_s("mode").filter(|s| !s.is_empty()).unwrap_or_else(|| "all".into());
    if !["all", "due", "weak", "new"].contains(&mode.as_str()) {
        return Err(invalid("mode", "必须是 all、due、weak 或 new"));
    }
    let limit = opt_int_range(v, "limit", 1, 500)?.unwrap_or(50) as usize;
    let order = v.opt_s("order").unwrap_or_default();
    if !["", "default", "prerequisite"].contains(&order.as_str()) {
        return Err(invalid("order", "必须是 default 或 prerequisite"));
    }
    let matched = matching_ids(c, v, at)?;
    let mut truncated = false;
    let ids: Vec<i64> = match id_arg(v, "item_id")? {
        Some(id) => {
            require_kp(c, id)?;
            let scope = v.opt_s("scope").filter(|s| !s.is_empty()).unwrap_or_else(|| "neighborhood".into());
            let (found, t) = match scope.as_str() {
                "item" => (vec![(id, 0)], false),
                "prerequisites" => traverse(c, id, opt_int_range(v, "depth", 1, 50)?.unwrap_or(10), &[PREREQUISITE.to_string()], Dir::In, MAX_NODES as usize, &types)?,
                "neighborhood" => traverse(c, id, opt_int_range(v, "depth", 1, 5)?.unwrap_or(1), &kinds, direction_arg(v)?, MAX_NODES as usize, &types)?,
                _ => return Err(invalid("scope", "必须是 item、prerequisites 或 neighborhood")),
            };
            truncated = t;
            let keep: HashSet<i64> = matched.into_iter().collect();
            found.into_iter().map(|x| x.0).filter(|i| keep.contains(i)).collect()
        }
        None => matched,
    };
    // 按卡片 ID 查询，同一知识点经多条关系到达也只出现一次；分块以满足 SQLite 的参数数量上限
    let mut cards = vec![];
    for chunk in ids.chunks(30_000) {
        cards.extend(review::session_cards(c, &Scope { kp_ids: Some(chunk.to_vec()), ..Default::default() }, &mode, at)?);
    }
    let total = cards.len();

    let mut warnings = vec![];
    if order == "prerequisite" {
        let set: HashSet<i64> = ids.iter().copied().collect();
        let pairs: Vec<(i64, i64)> = prerequisite_pairs(&all_edges(c)?).into_iter().filter(|(a, b)| set.contains(a) && set.contains(b)).collect();
        match topo(&ids, &pairs, &HashMap::new()) {
            Ok(o) => {
                let pos: HashMap<i64, usize> = o.into_iter().enumerate().map(|(i, n)| (n, i)).collect();
                // 已学卡片保持原顺序在前，只重排新卡片
                cards.sort_by_key(|x| if x["kind"] == "new" { (1, pos[&x.i("kp_id")]) } else { (0, 0) });
            }
            Err(_) => {
                for p in find_cycles(&pairs, 5) {
                    warnings.push(cycle_json(c, &p)?);
                }
            }
        }
    }
    if flag(v, "respect_limits", true) {
        let l = review::daily_plan(c, &Scope::default(), false, false, at)?["limits"].clone();
        let mut new_left = l.i("remaining_new");
        cards.retain(|x| {
            if x["kind"] != "new" {
                return true;
            }
            new_left -= 1;
            new_left >= 0
        });
        cards.truncate(l.i("remaining_capacity") as usize);
        if cards.len() < total.min(limit) {
            warnings.push(json!({ "type": "daily_limit", "message": format!("受每日复习上限限制，{total} 张候选卡片中只安排 {} 张", cards.len()) }));
        }
    }
    cards.truncate(limit);
    Ok(json!({ "items": ids.len(), "total_candidates": total, "cards": cards, "warnings": warnings, "truncated": truncated }))
}

// ---------------------------------------------------------------- 统计

/// 图谱覆盖率、孤立知识点、连通主题的掌握度、薄弱的前置知识
pub fn stats(c: &Connection, at: DateTime<Utc>) -> R<Value> {
    let edges = all_edges(c)?;
    let mut adj: HashMap<i64, Vec<i64>> = HashMap::new();
    for e in &edges {
        adj.entry(e.s).or_default().push(e.t);
        adj.entry(e.t).or_default().push(e.s);
    }
    let mut stmt = c.prepare_cached("SELECT id, title FROM knowledge_points ORDER BY importance DESC, id")?;
    let kps: Vec<(i64, String)> = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
    let titles: HashMap<i64, &str> = kps.iter().map(|(i, t)| (*i, t.as_str())).collect();
    let isolated: Vec<&(i64, String)> = kps.iter().filter(|k| !adj.contains_key(&k.0)).collect();
    let mut mastery: HashMap<i64, Value> = HashMap::new();
    for id in adj.keys() {
        mastery.insert(*id, mastery_of(c, *id, at)?);
    }
    let mut seen = HashSet::new();
    let mut topics = vec![];
    for (id, _) in kps.iter().filter(|k| adj.contains_key(&k.0)) {
        if !seen.insert(*id) {
            continue;
        }
        let mut comp = vec![*id];
        let mut i = 0;
        while i < comp.len() {
            for n in &adj[&comp[i]] {
                if seen.insert(*n) {
                    comp.push(*n);
                }
            }
            i += 1;
        }
        // 以关系最多的知识点代表该主题
        let hub = *comp.iter().max_by_key(|i| (adj[i].len(), -**i)).unwrap();
        let with_cards: Vec<f64> = comp.iter().filter(|i| mastery[i].i("cards") > 0).map(|i| mastery[i].f("mastery")).collect();
        let avg = if with_cards.is_empty() { 0.0 } else { with_cards.iter().sum::<f64>() / with_cards.len() as f64 };
        topics.push((comp.len(), json!({ "id": hub, "title": titles[&hub], "items": comp.len(), "mastery": r3(avg), "due_items": comp.iter().filter(|i| mastery[i].i("due_cards") > 0).count() })));
    }
    topics.sort_by(|a, b| b.0.cmp(&a.0));
    let pairs = prerequisite_pairs(&edges);
    let mut dependents: HashMap<i64, usize> = HashMap::new();
    for (s, _) in &pairs {
        *dependents.entry(*s).or_default() += 1;
    }
    let mut weak: Vec<(usize, f64, i64)> = dependents
        .iter()
        .filter(|(i, _)| ["未学习", "薄弱", "一般"].contains(&mastery[i].s("level").as_str()))
        .map(|(i, n)| (*n, mastery[i].f("mastery"), *i))
        .collect();
    weak.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.total_cmp(&b.1)).then(a.2.cmp(&b.2)));
    Ok(json!({
        "relationships": edges.len(),
        "connected_items": adj.len(),
        "coverage": if kps.is_empty() { 0.0 } else { r3(adj.len() as f64 / kps.len() as f64) },
        "isolated_count": isolated.len(),
        "isolated": isolated.iter().take(20).map(|(i, t)| json!({ "id": i, "title": t })).collect::<Vec<_>>(),
        "pending_suggestions": query_i64(c, "SELECT COUNT(*) FROM relation_suggestions WHERE status = 'pending'", [])?,
        "topics": topics.into_iter().take(10).map(|x| x.1).collect::<Vec<_>>(),
        "weak_prerequisites": weak.into_iter().take(10).map(|(n, _, i)| json!({ "id": i, "title": titles[&i], "dependents": n, "mastery": mastery[&i] })).collect::<Vec<_>>(),
        "prerequisite_cycles": find_cycles(&pairs, 10).iter().map(|p| cycle_json(c, p)).collect::<R<Vec<_>>>()?,
    }))
}

/// 数据变化标记：界面据此发现 AI 工具或其他窗口所做的修改
pub fn revision(c: &Connection) -> R<Value> {
    let v = query_json(
        c,
        "SELECT (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COALESCE(SUM(version), 0) FROM kp_relations) a,
                (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COALESCE(MAX(updated_at), '') FROM relation_suggestions) b,
                (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COALESCE(MAX(updated_at), '') FROM knowledge_points) c,
                (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COALESCE(MAX(updated_at), '') FROM cards) d,
                (SELECT COALESCE(MAX(id), 0) FROM review_logs) e,
                (SELECT COALESCE(group_concat(id || ':' || COALESCE(parent_id, '') || ':' || name), '') FROM directories) f,
                (SELECT COUNT(*) FROM relation_types) g,
                (SELECT COALESCE(MAX(id), 0) FROM attempts) h,
                (SELECT group_concat(question_id || ':' || kp_id) FROM question_links) i",
        [],
    )?;
    Ok(json!({ "revision": &hex::encode(Sha256::digest(json!(v).to_string().as_bytes()))[..16] }))
}

/// 一次性迁移：旧版"关联知识点"链接转换为"相关"关系（原表保留，不再使用）
pub fn migrate_links(c: &Connection) -> R<usize> {
    if settings::get_raw(c, "links_migrated")?.is_some() {
        return Ok(0);
    }
    tx(c, || {
        let mut n = 0;
        for l in query_json(c, "SELECT from_id, to_id FROM kp_links WHERE from_id != to_id", [])? {
            n += create_raw(c, &RelInput::new(l.i("from_id"), l.i("to_id"), "related_to"), &Origin::default())?.1 as usize;
        }
        settings::set_raw(c, "links_migrated", "true")?;
        Ok(n)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let c = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        for t in ["A", "B", "C", "D"] {
            c.execute("INSERT INTO knowledge_points(title) VALUES(?1)", [t]).unwrap();
        }
        c
    }
    fn rel(c: &Connection, s: i64, t: i64, k: &str) -> Value {
        create(c, &json!({ "source_id": s, "target_id": t, "type": k }), &Origin::default()).unwrap()
    }

    #[test]
    fn equivalent_relations_are_not_duplicated() {
        let c = db();
        assert_eq!(rel(&c, 1, 2, "contrasts_with")["status"], "created");
        assert_eq!(rel(&c, 2, 1, "contrasts_with")["status"], "existing");
        assert_eq!(rel(&c, 1, 3, "generalizes")["status"], "created");
        assert_eq!(rel(&c, 3, 1, "special_case_of")["status"], "existing");
        // 有向关系的反方向是另一条关系
        assert_eq!(rel(&c, 1, 2, "part_of")["status"], "created");
        assert_eq!(rel(&c, 2, 1, "part_of")["status"], "created");
    }

    #[test]
    fn cycles_are_reported_without_inventing_an_order() {
        let c = db();
        rel(&c, 1, 2, PREREQUISITE);
        rel(&c, 2, 3, PREREQUISITE);
        let chain = prerequisite_chain(&c, 3, &json!({}), now()).unwrap();
        let order: Vec<i64> = chain["suggested_order"].as_array().unwrap().iter().map(|x| x.i("id")).collect();
        assert_eq!(order, [1, 2, 3]);
        let r = rel(&c, 3, 1, PREREQUISITE);
        let path: Vec<i64> = r["warnings"][0]["path"].as_array().unwrap().iter().map(|x| x.i("id")).collect();
        assert_eq!(path, [3, 1, 2, 3]);
        let chain = prerequisite_chain(&c, 3, &json!({}), now()).unwrap();
        assert!(chain["suggested_order"].is_null());
        assert_eq!(chain["warnings"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn finds_separate_cycles_only() {
        // 1→2→1，3→4→5→3，2→3 连接两个环，5→6 为下游
        let cycles = find_cycles(&[(1, 2), (2, 1), (2, 3), (3, 4), (4, 5), (5, 3), (5, 6)], 10);
        assert_eq!(cycles, vec![vec![1, 2, 1], vec![3, 4, 5, 3]]);
        assert!(find_cycles(&[(1, 2), (1, 3), (2, 3)], 10).is_empty());
    }

    #[test]
    fn graph_pages_cover_every_edge_once() {
        let c = db();
        rel(&c, 1, 4, "related_to");
        rel(&c, 3, 2, "part_of");
        rel(&c, 1, 2, "applies_to");
        let (mut cursor, mut edges, mut nodes) = (json!(0), vec![], 0);
        while !cursor.is_null() {
            let g = get_graph(&c, &json!({ "limit": 1, "cursor": cursor }), now()).unwrap();
            nodes += g["nodes"].as_array().unwrap().len();
            edges.extend(g["edges"].as_array().unwrap().iter().map(|e| e.i("id")));
            cursor = g["next_cursor"].clone();
        }
        edges.sort();
        assert_eq!((nodes, edges), (4, vec![1, 2, 3]));
    }

    #[test]
    fn migrates_legacy_links_once() {
        let c = db();
        c.execute_batch("INSERT INTO kp_links VALUES(1,2),(2,1),(1,3)").unwrap();
        assert_eq!(migrate_links(&c).unwrap(), 2);
        assert_eq!(migrate_links(&c).unwrap(), 0);
    }
}
