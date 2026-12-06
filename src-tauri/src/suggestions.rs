//! 关系建议：由规则匹配、内置 AI 或外部 AI 工具提出，经确认后才成为图谱中的关系。
//! 已确认的关系不会被建议覆盖；被拒绝的建议会保留，避免重复提出。

use crate::auth;
use crate::db::tx;
use crate::graph::{self, MAX_NODES, Origin, RelInput, Types, equivalent, id_arg, pair_connected};
use crate::knowledge::{bigrams, jaccard};
use crate::math::normalize_delimiters;
use crate::util::*;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const SELECT: &str = "SELECT r.id, r.source_id, a.title source_title, r.target_id, b.title target_title, r.type, r.explanation, r.evidence, r.confidence, r.provenance, r.created_by, r.status, r.relation_id, r.reviewed_by, r.created_at, r.updated_at \
     FROM relation_suggestions r JOIN knowledge_points a ON a.id = r.source_id JOIN knowledge_points b ON b.id = r.target_id";

fn get(c: &Connection, id: i64) -> R<Value> {
    let r = query_one(c, &format!("{SELECT} WHERE r.id = ?1"), [id])?.ok_or_else(|| ApiError::not_found(format!("关系建议不存在：{id}")))?;
    Ok(Types::load(c)?.decorate(r))
}

/// 两端满足条件的待确认建议（最多 1000 条，置信度高的优先）
pub fn pending_where(c: &Connection, kinds: &[String], keep: impl Fn(i64, i64) -> bool) -> R<Vec<Value>> {
    let types = Types::load(c)?;
    Ok(query_json(c, &format!("{SELECT} WHERE r.status = 'pending' ORDER BY r.confidence DESC, r.id"), [])?
        .into_iter()
        .filter(|s| keep(s.i("source_id"), s.i("target_id")) && (kinds.is_empty() || kinds.contains(&s.s("type"))))
        .take(1000)
        .map(|r| types.decorate(r))
        .collect())
}

pub fn list(c: &Connection, v: &Value) -> R<Value> {
    let types = Types::load(c)?;
    let status = v.opt_s("status").filter(|s| !s.is_empty()).unwrap_or_else(|| "pending".into());
    if !["pending", "accepted", "rejected"].contains(&status.as_str()) {
        return Err(invalid("status", "必须是 pending、accepted 或 rejected"));
    }
    let limit = opt_int_range(v, "limit", 1, MAX_NODES)?.unwrap_or(100);
    let cursor = opt_int_range(v, "cursor", 0, i64::MAX)?.unwrap_or(0);
    let item = id_arg(v, "item_id")?.unwrap_or(0);
    let mut rows = query_json(c, &format!("{SELECT} WHERE r.status = ?1 AND r.id > ?2 AND (?3 = 0 OR r.source_id = ?3 OR r.target_id = ?3) ORDER BY r.id LIMIT ?4"), params![status, cursor, item, limit + 1])?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next = if more { rows.last().map(|r| r["id"].clone()) } else { None };
    let total = query_i64(c, "SELECT COUNT(*) FROM relation_suggestions WHERE status = ?1 AND (?2 = 0 OR source_id = ?2 OR target_id = ?2)", params![status, item])?;
    let items: Vec<Value> = rows.into_iter().map(|r| if item > 0 { graph::relative(types.decorate(r), item) } else { types.decorate(r) }).collect();
    Ok(json!({ "total": total, "suggestions": items, "next_cursor": next }))
}

/// 保存一条建议（不开启事务）。已确认、待确认或曾被拒绝的等价关系不会重复提出
pub fn add_raw(c: &Connection, i: &RelInput, o: &Origin) -> R<Value> {
    let types = Types::load(c)?;
    i.check(c, &types)?;
    if let Some(id) = equivalent(c, "kp_relations", "", i, &types)? {
        return Ok(json!({ "status": "existing", "relationship": graph::get_relation(c, id)?, "warnings": [] }));
    }
    if let Some(id) = equivalent(c, "relation_suggestions", "AND status IN ('pending', 'rejected')", i, &types)? {
        let s = get(c, id)?;
        return Ok(json!({ "status": if s["status"] == "rejected" { "previously_rejected" } else { "existing_suggestion" }, "suggestion": s, "warnings": [] }));
    }
    c.execute(
        "INSERT INTO relation_suggestions(source_id, target_id, type, explanation, evidence, confidence, provenance, created_by, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
        params![i.source_id, i.target_id, i.kind, i.explanation, i.evidence, i.confidence, o.provenance, o.actor, now_iso()],
    )?;
    Ok(json!({ "status": "suggested", "suggestion": get(c, c.last_insert_rowid())?, "warnings": [] }))
}

// ---------------------------------------------------------------- 处理建议

/// accept（可同时修改内容）、edit（只修改，仍待确认）、reject
pub fn review(c: &Connection, id: i64, v: &Value, actor: &str) -> R<Value> {
    tx(c, || review_raw(c, id, v, actor))
}

fn review_raw(c: &Connection, id: i64, v: &Value, actor: &str) -> R<Value> {
    let decision = v.s("decision");
    if !["accept", "edit", "reject"].contains(&decision.as_str()) {
        return Err(invalid("decision", "必须是 accept、edit 或 reject"));
    }
    let cur = get(c, id)?;
    let status = cur.s("status");
    let result = |warnings: Vec<Value>| -> R<Value> {
        let s = get(c, id)?;
        let rel = s.opt_i("relation_id").map(|r| graph::get_relation(c, r)).transpose()?;
        Ok(json!({ "suggestion": s, "relationship": rel, "warnings": warnings }))
    };
    if (decision == "accept" && status == "accepted") || (decision == "reject" && status == "rejected") {
        return result(vec![]); // 重试
    }
    if status != "pending" {
        return Err(ApiError::conflict("该建议已处理").with_details(cur));
    }
    let t = now_iso();
    let mut warnings = vec![];
    if decision == "reject" {
        c.execute("UPDATE relation_suggestions SET status='rejected', reviewed_by=?1, updated_at=?2 WHERE id=?3", params![actor, t, id])?;
    } else {
        let i = RelInput::parse(v, Some(&cur))?;
        i.check(c, &Types::load(c)?)?;
        c.execute(
            "UPDATE relation_suggestions SET source_id=?1, target_id=?2, type=?3, explanation=?4, evidence=?5, confidence=?6, updated_at=?7 WHERE id=?8",
            params![i.source_id, i.target_id, i.kind, i.explanation, i.evidence, i.confidence, t, id],
        )?;
        if decision == "accept" {
            // 关系记录确认者；来源（AI / 规则）保持不变。等价关系已存在时只关联，不覆盖
            let (rel, _) = graph::create_raw(c, &i, &Origin { actor: actor.into(), provenance: cur.s("provenance") })?;
            c.execute("UPDATE relation_suggestions SET status='accepted', relation_id=?1, reviewed_by=?2, updated_at=?3 WHERE id=?4", params![rel, actor, t, id])?;
            warnings = graph::cycle_warning(c, i.source_id, i.target_id, &i.kind)?;
        }
    }
    auth::audit(c, actor, &format!("relation_suggestion.{decision}"), Some(&format!("suggestion:{id}")), Some(&json!({ "source_id": cur["source_id"], "target_id": cur["target_id"], "type": cur["type"] })))?;
    result(warnings)
}

pub fn review_many(c: &Connection, v: &Value, actor: &str) -> R<Value> {
    let ids = v["ids"].as_array().filter(|x| !x.is_empty() && x.len() <= 500).ok_or_else(|| invalid("ids", "需要 1-500 条建议"))?;
    let decision = v.s("decision");
    if !["accept", "reject"].contains(&decision.as_str()) {
        return Err(invalid("decision", "必须是 accept 或 reject"));
    }
    let results: Vec<Value> = ids
        .iter()
        .map(|x| {
            let r = as_id(x).ok_or_else(|| invalid("ids", "必须是正整数")).and_then(|id| review(c, id, &json!({ "decision": decision }), actor));
            match r {
                Ok(r) => json!({ "id": x, "status": r["suggestion"]["status"], "relationship_id": r["suggestion"]["relation_id"], "warnings": r["warnings"] }),
                Err(e) => json!({ "id": x, "status": "error", "error": e.message }),
            }
        })
        .collect();
    Ok(json!({ "processed": results.iter().filter(|r| r["status"] != "error").count(), "results": results }))
}

// ---------------------------------------------------------------- 发现关系

struct Item {
    id: i64,
    title: String,
    dir: Option<i64>,
    /// 全部正文（小写）
    text: String,
    tags: HashSet<String>,
    title_grams: HashSet<String>,
    text_grams: HashSet<String>,
}

fn load_items(c: &Connection) -> R<Vec<Item>> {
    let mut tags: HashMap<i64, HashSet<String>> = HashMap::new();
    for r in query_json(c, "SELECT kt.kp_id, t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id", [])? {
        tags.entry(r.i("kp_id")).or_default().insert(r.s("name"));
    }
    Ok(query_json(c, "SELECT id, title, directory_id, content, formula || ' ' || proof || ' ' || examples || ' ' || pitfalls || ' ' || notes rest FROM knowledge_points ORDER BY id", [])?
        .into_iter()
        .map(|k| {
            let (id, title, content) = (k.i("id"), k.s("title"), k.s("content"));
            Item {
                id,
                dir: k.opt_i("directory_id"),
                text: format!("{content} {}", k.s("rest")).to_lowercase(),
                tags: tags.remove(&id).unwrap_or_default(),
                title_grams: bigrams(&title),
                text_grams: bigrams(&truncate_chars(&content, 1000)),
                title,
            }
        })
        .collect())
}

/// 正文是否提到某个标题（英文按整词匹配）
fn mentions(text: &str, title: &str) -> bool {
    let t = title.trim().to_lowercase();
    if t.chars().count() < 2 {
        return false;
    }
    let word = |c: Option<char>| c.map(|c| c.is_ascii_alphanumeric()).unwrap_or(false);
    text.match_indices(&t).any(|(i, _)| {
        let before = word(text[..i].chars().next_back()) && word(t.chars().next());
        let after = word(text[i + t.len()..].chars().next()) && word(t.chars().next_back());
        !before && !after
    })
}

/// 规则打分：提及标题、共同标签、标题与内容相似度、同一目录
fn score(a: &Item, b: &Item) -> (f64, String) {
    let mut s = 0.0;
    let mut why = vec![];
    if mentions(&a.text, &b.title) {
        s += 0.55;
        why.push(format!("「{}」的内容提到了「{}」", a.title, b.title));
    }
    if mentions(&b.text, &a.title) {
        s += 0.5;
        why.push(format!("「{}」的内容提到了「{}」", b.title, a.title));
    }
    let mut shared: Vec<&str> = a.tags.intersection(&b.tags).map(|s| s.as_str()).collect();
    if !shared.is_empty() {
        shared.sort_unstable();
        s += (shared.len() as f64 * 0.15).min(0.3);
        why.push(format!("共同标签：{}", shared.join("、")));
    }
    let sim = jaccard(&a.title_grams, &b.title_grams) * 0.4 + jaccard(&a.text_grams, &b.text_grams) * 0.4;
    if sim >= 0.1 {
        why.push("标题或内容文字相似".into());
    }
    s += sim;
    if a.dir.is_some() && a.dir == b.dir {
        s += 0.1;
        why.push("位于同一目录".into());
    }
    ((s.min(0.9) * 100.0).round() / 100.0, why.join("；"))
}

fn ranked<'a>(items: &'a [Item], me: &Item, allowed: &HashSet<i64>) -> Vec<(f64, String, &'a Item)> {
    let mut v: Vec<_> = items
        .iter()
        .filter(|b| b.id != me.id && allowed.contains(&b.id))
        .map(|b| {
            let (s, why) = score(me, b);
            (s, why, b)
        })
        .collect();
    v.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.2.id.cmp(&b.2.id)));
    v
}

fn item_ids(c: &Connection, v: &Value, max: usize) -> R<Vec<i64>> {
    let mut ids: Vec<i64> = match v.get("item_ids") {
        Some(Value::Array(a)) => a.iter().map(|x| as_id(x).ok_or_else(|| invalid("item_ids", "必须是知识点 ID 数组"))).collect::<R<_>>()?,
        None | Some(Value::Null) => vec![],
        Some(_) => return Err(invalid("item_ids", "必须是数组")),
    };
    ids.extend(id_arg(v, "item_id")?);
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() || ids.len() > max {
        return Err(invalid("item_ids", &format!("需要 1-{max} 个知识点")));
    }
    for id in &ids {
        graph::require_kp(c, *id)?;
    }
    Ok(ids)
}

/// 不依赖 AI 的关系发现。文字相似不等于逻辑依赖，因此一律只建议"相关"，由用户确认或修改类型。
/// directory_id、tag 等筛选条件作用于候选知识点
pub fn by_rules(c: &Connection, v: &Value, at: DateTime<Utc>) -> R<Value> {
    let ids = item_ids(c, v, 50)?;
    let per = opt_int_range(v, "limit", 1, 50)?.unwrap_or(10) as usize;
    let min = opt_num_range(v, "min_confidence", 0.0, 1.0)?.unwrap_or(0.3);
    let allowed: HashSet<i64> = graph::matching_ids(c, v, at)?.into_iter().collect();
    let items = load_items(c)?;
    let origin = Origin { actor: "system".into(), provenance: "rule".into() };
    let mut out: Vec<Value> = vec![];
    let mut seen = HashSet::new();
    tx(c, || {
        for me in items.iter().filter(|i| ids.contains(&i.id)) {
            let mut n = 0;
            for (s, why, b) in ranked(&items, me, &allowed) {
                if s < min || n >= per {
                    break;
                }
                // 已有任何类型的关系，或这一对曾被拒绝：不再建议
                if pair_connected(c, me.id, b.id)? {
                    continue;
                }
                let prev: Option<(i64, String)> = c
                    .query_row(
                        "SELECT id, status FROM relation_suggestions WHERE ((source_id=?1 AND target_id=?2) OR (source_id=?2 AND target_id=?1)) AND status IN ('pending','rejected') ORDER BY status = 'rejected' DESC, id LIMIT 1",
                        [me.id, b.id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let sug = match prev {
                    Some((_, st)) if st == "rejected" => continue,
                    Some((id, _)) => get(c, id)?,
                    None => add_raw(c, &RelInput { explanation: why, confidence: Some(s), ..RelInput::new(me.id, b.id, "related_to") }, &origin)?["suggestion"].clone(),
                };
                n += 1;
                if seen.insert(sug.i("id")) {
                    out.push(sug);
                }
            }
        }
        Ok(())
    })?;
    Ok(json!({ "method": "rule", "suggestions": out }))
}

/// 为 AI 发现关系准备输入：知识点本身 + 最可能相关的候选（排除已有关系的）
pub fn ai_context(c: &Connection, v: &Value, at: DateTime<Utc>) -> R<Vec<(Value, Vec<Value>)>> {
    let ids = item_ids(c, v, 5)?;
    let allowed: HashSet<i64> = graph::matching_ids(c, v, at)?.into_iter().collect();
    let items = load_items(c)?;
    items
        .iter()
        .filter(|i| ids.contains(&i.id))
        .map(|me| {
            let mut cands = vec![];
            for (_, _, b) in ranked(&items, me, &allowed) {
                if cands.len() >= 30 {
                    break;
                }
                if !pair_connected(c, me.id, b.id)? {
                    cands.push(json!({ "id": b.id, "title": b.title, "summary": truncate_chars(b.text.trim(), 300) }));
                }
            }
            let kp = query_one(c, "SELECT * FROM knowledge_points WHERE id = ?1", [me.id])?.unwrap_or(Value::Null);
            Ok((kp, cands))
        })
        .collect()
}

/// 保存 AI 返回的关系。候选之外的 ID、未知类型等无效条目被忽略
pub fn save_ai(c: &Connection, kp_id: i64, cands: &[Value], reply: &Value, actor: &str) -> R<Vec<Value>> {
    let valid: HashSet<i64> = cands.iter().map(|x| x.i("id")).collect();
    let origin = Origin { actor: actor.into(), provenance: "ai".into() };
    tx(c, || {
        let mut out = vec![];
        for r in reply["relationships"].as_array().into_iter().flatten() {
            let other = r.i("candidate_id");
            if !valid.contains(&other) {
                continue;
            }
            let (s, t) = if r["direction"] == "candidate_to_item" { (other, kp_id) } else { (kp_id, other) };
            let i = RelInput {
                explanation: normalize_delimiters(&truncate_chars(&r.s("explanation"), 5000)),
                confidence: r["confidence"].as_f64().map(|x| x.clamp(0.0, 1.0)),
                ..RelInput::new(s, t, &r.s("type"))
            };
            if let Ok(x) = add_raw(c, &i, &origin) {
                if x["suggestion"]["status"] == "pending" {
                    out.push(x["suggestion"].clone());
                }
            }
        }
        Ok(out)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mention_matches_whole_words() {
        assert!(mentions("与二项分布区分", "二项分布"));
        assert!(mentions("the heap, a tree", "Heap"));
        assert!(!mentions("heaps of cheap things", "heap"));
    }

    #[test]
    fn rejected_pairs_are_not_suggested_again() {
        let c = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        c.execute_batch("INSERT INTO knowledge_points(title, content) VALUES('超几何分布', '与二项分布区分'), ('二项分布', '有放回抽样'), ('meticulous', 'adj.')").unwrap();
        let run = || by_rules(&c, &json!({ "item_id": 1 }), now()).unwrap()["suggestions"].as_array().unwrap().clone();
        let first = run();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0]["type"], "related_to");
        assert_eq!(run()[0]["id"], first[0]["id"], "重复运行返回同一条建议");
        review(&c, first[0].i("id"), &json!({ "decision": "reject" }), "owner").unwrap();
        assert!(run().is_empty());
    }

    #[test]
    fn ai_reply_is_validated() {
        let c = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        c.execute_batch("INSERT INTO knowledge_points(title) VALUES('A'), ('B'), ('C')").unwrap();
        let reply = json!({ "relationships": [
            { "candidate_id": 2, "direction": "candidate_to_item", "type": "prerequisite_of", "explanation": "x", "confidence": 3 },
            { "candidate_id": 3, "direction": "item_to_candidate", "type": "related_to" },
            { "candidate_id": 2, "direction": "item_to_candidate", "type": "made_up" }
        ] });
        let out = save_ai(&c, 1, &[json!({ "id": 2 })], &reply, "owner").unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!((out[0].i("source_id"), out[0].i("target_id"), out[0].f("confidence")), (2, 1, 1.0));
        assert_eq!(query_i64(&c, "SELECT COUNT(*) FROM kp_relations", []).unwrap(), 0);
    }
}
