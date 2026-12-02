//! 多级目录：目录树、路径解析、移动与拖拽排序

use crate::db::tx;
use crate::util::{ApiError, JsonExt, R, placeholders, query_i64, query_json, query_one, sql_ids};
use rusqlite::{Connection, params, params_from_iter};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone)]
pub struct Dir {
    pub id: i64,
    pub parent_id: Option<i64>,
    pub name: String,
    pub sort_order: f64,
}

pub fn list(c: &Connection) -> R<Vec<Dir>> {
    let mut stmt = c.prepare_cached("SELECT id, parent_id, name, sort_order FROM directories ORDER BY sort_order, id")?;
    let rows = stmt.query_map([], |r| Ok(Dir { id: r.get(0)?, parent_id: r.get(1)?, name: r.get(2)?, sort_order: r.get(3)? }))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn list_json(c: &Connection) -> R<Vec<Value>> {
    let p = path_map(c)?;
    Ok(list(c)?.iter().map(|d| json!({ "id": d.id, "parent_id": d.parent_id, "name": d.name, "sort_order": d.sort_order, "path": p.get(Some(d.id)) })).collect())
}

/// 目录树，附带每个目录（含子目录）的知识点数量
pub fn tree(c: &Connection) -> R<Value> {
    let dirs = list(c)?;
    let mut counts: HashMap<Option<i64>, i64> = HashMap::new();
    let mut stmt = c.prepare_cached("SELECT directory_id, COUNT(*) FROM knowledge_points GROUP BY directory_id")?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, i64>(1)?)))? {
        let (k, v) = row?;
        counts.insert(k, v);
    }
    let mut children: HashMap<Option<i64>, Vec<&Dir>> = HashMap::new();
    let ids: std::collections::HashSet<i64> = dirs.iter().map(|d| d.id).collect();
    for d in &dirs {
        let parent = d.parent_id.filter(|p| ids.contains(p));
        children.entry(parent).or_default().push(d);
    }
    fn build(d: &Dir, children: &HashMap<Option<i64>, Vec<&Dir>>, counts: &HashMap<Option<i64>, i64>) -> (Value, i64) {
        let own = *counts.get(&Some(d.id)).unwrap_or(&0);
        let mut total = own;
        let kids: Vec<Value> = children
            .get(&Some(d.id))
            .map(|v| v.iter().map(|k| {
                let (node, cnt) = build(k, children, counts);
                total += cnt;
                node
            }).collect())
            .unwrap_or_default();
        (json!({ "id": d.id, "parent_id": d.parent_id, "name": d.name, "sort_order": d.sort_order, "own_count": own, "count": total, "children": kids }), total)
    }
    let roots: Vec<Value> = children.get(&None).map(|v| v.iter().map(|d| build(d, &children, &counts).0).collect()).unwrap_or_default();
    Ok(json!({ "roots": roots, "unfiled": counts.get(&None).copied().unwrap_or(0) }))
}

pub struct PathMap(HashMap<i64, String>);

impl PathMap {
    pub fn get(&self, id: Option<i64>) -> String {
        id.and_then(|i| self.0.get(&i).cloned()).unwrap_or_default()
    }
}

/// 所有目录的完整路径，如 "数学 / 概率论 / 概率分布"
pub fn path_map(c: &Connection) -> R<PathMap> {
    let dirs = list(c)?;
    let by_id: HashMap<i64, &Dir> = dirs.iter().map(|d| (d.id, d)).collect();
    let mut out = HashMap::new();
    for d in &dirs {
        let mut parts = vec![d.name.clone()];
        let mut cur = d.parent_id;
        let mut guard = 0;
        while let Some(p) = cur.and_then(|id| by_id.get(&id)) {
            parts.push(p.name.clone());
            cur = p.parent_id;
            guard += 1;
            if guard > 1000 {
                break;
            }
        }
        parts.reverse();
        out.insert(d.id, parts.join(" / "));
    }
    Ok(PathMap(out))
}

pub fn get(c: &Connection, id: i64) -> R<Value> {
    let d = query_one(c, "SELECT id, parent_id, name, sort_order FROM directories WHERE id = ?1", [id])?.ok_or_else(|| ApiError::not_found(format!("目录不存在：{id}")))?;
    let mut d = d;
    d["path"] = json!(path_map(c)?.get(Some(id)));
    Ok(d)
}

/// 目录 id 及所有后代目录 id
pub fn subtree_ids(c: &Connection, id: i64) -> R<Vec<i64>> {
    let mut stmt = c.prepare_cached("WITH RECURSIVE t(id) AS (SELECT ?1 UNION ALL SELECT d.id FROM directories d JOIN t ON d.parent_id = t.id) SELECT id FROM t")?;
    let rows = stmt.query_map([id], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn split_path(s: &str) -> Vec<String> {
    s.split(['/', '／', '>', '›', '»']).map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect()
}

fn norm(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect()
}

fn children_of(c: &Connection, parent: Option<i64>) -> R<Vec<(i64, String)>> {
    let rows = match parent {
        None => query_json(c, "SELECT id, name FROM directories WHERE parent_id IS NULL", [])?,
        Some(p) => query_json(c, "SELECT id, name FROM directories WHERE parent_id = ?1", [p])?,
    };
    Ok(rows.iter().map(|r| (r.i("id"), r.s("name"))).collect())
}

/// 按路径查找目录（忽略大小写和空格）；create=true 时自动创建缺失层级
pub fn resolve_path(c: &Connection, path: &str, create: bool) -> R<(i64, Vec<String>)> {
    let parts = split_path(path);
    if parts.is_empty() {
        return Err(ApiError::bad("目录路径不能为空"));
    }
    let mut parent: Option<i64> = None;
    let mut created = vec![];
    for name in &parts {
        let hit = children_of(c, parent)?.into_iter().find(|(_, n)| norm(n) == norm(name));
        if let Some((id, _)) = hit {
            parent = Some(id);
        } else if create {
            parent = Some(create_one(c, name, parent)?);
            created.push(name.clone());
        } else {
            return Err(ApiError::not_found(format!("找不到目录：{}（缺少\"{}\"）", parts.join(" / "), name)).with_details(json!({ "suggestions": suggest(c, path, 5)? })));
        }
    }
    Ok((parent.unwrap(), created))
}

/// 根据名称相似度推荐目录
pub fn suggest(c: &Connection, query: &str, limit: usize) -> R<Vec<Value>> {
    let last = norm(split_path(query).last().map(|s| s.as_str()).unwrap_or(query));
    let p = path_map(c)?;
    let mut out: Vec<(f64, Value)> = list(c)?
        .iter()
        .map(|d| {
            let n = norm(&d.name);
            let score = if n == last {
                1.0
            } else if !last.is_empty() && (n.contains(&last) || last.contains(&n)) {
                0.7
            } else {
                let a: std::collections::HashSet<char> = last.chars().collect();
                let b: std::collections::HashSet<char> = n.chars().collect();
                let inter = a.intersection(&b).count() as f64;
                inter / (a.len().max(b.len()).max(1) as f64) * 0.6
            };
            let score = (score * 100.0).round() / 100.0;
            (score, json!({ "id": d.id, "path": p.get(Some(d.id)), "score": score }))
        })
        .filter(|(s, _)| *s > 0.2)
        .collect();
    out.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    Ok(out.into_iter().take(limit).map(|(_, v)| v).collect())
}

fn create_one(c: &Connection, name: &str, parent: Option<i64>) -> R<i64> {
    let max: f64 = match parent {
        None => c.query_row("SELECT COALESCE(MAX(sort_order), 0) FROM directories WHERE parent_id IS NULL", [], |r| r.get(0))?,
        Some(p) => c.query_row("SELECT COALESCE(MAX(sort_order), 0) FROM directories WHERE parent_id = ?1", [p], |r| r.get(0))?,
    };
    c.execute("INSERT INTO directories(name, parent_id, sort_order) VALUES(?1, ?2, ?3)", params![name, parent, max + 1.0])?;
    Ok(c.last_insert_rowid())
}

pub fn create(c: &Connection, name: Option<&str>, parent_id: Option<i64>, path: Option<&str>) -> R<Value> {
    if let Some(p) = path.filter(|p| !p.trim().is_empty()) {
        let (id, created) = tx(c, || resolve_path(c, p, true))?;
        let mut d = get(c, id)?;
        d["created"] = json!(created);
        return Ok(d);
    }
    let name = name.unwrap_or("").trim();
    if name.is_empty() {
        return Err(ApiError::bad("目录名称不能为空"));
    }
    if let Some(p) = parent_id {
        get(c, p)?;
    }
    let id = create_one(c, name, parent_id)?;
    get(c, id)
}

pub fn update(c: &Connection, id: i64, name: Option<&str>, parent_id: Option<Option<i64>>, sort_order: Option<f64>) -> R<Value> {
    let cur = get(c, id)?;
    tx(c, || {
        if let Some(n) = name {
            if n.trim().is_empty() {
                return Err(ApiError::bad("目录名称不能为空"));
            }
            c.execute("UPDATE directories SET name = ?1 WHERE id = ?2", params![n.trim(), id])?;
        }
        if let Some(p) = parent_id {
            if p != cur.opt_i("parent_id") {
                if let Some(pid) = p {
                    get(c, pid)?;
                    if subtree_ids(c, id)?.contains(&pid) {
                        return Err(ApiError::bad("不能把目录移动到它自己的子目录中"));
                    }
                }
                c.execute("UPDATE directories SET parent_id = ?1 WHERE id = ?2", params![p, id])?;
            }
        }
        if let Some(s) = sort_order {
            c.execute("UPDATE directories SET sort_order = ?1 WHERE id = ?2", params![s, id])?;
        }
        Ok(())
    })?;
    get(c, id)
}

/// 拖拽排序：把 id 放到 target 的前 / 后 / 内部
pub fn move_to(c: &Connection, id: i64, target_id: i64, position: &str) -> R<Value> {
    let target = get(c, target_id)?;
    get(c, id)?;
    if id == target_id {
        return get(c, id);
    }
    if position == "inside" {
        let max: f64 = c.query_row("SELECT COALESCE(MAX(sort_order), 0) FROM directories WHERE parent_id = ?1", [target_id], |r| r.get(0))?;
        return update(c, id, None, Some(Some(target_id)), Some(max + 1.0));
    }
    let tparent = target.opt_i("parent_id");
    let sibs: Vec<i64> = match tparent {
        None => query_json(c, "SELECT id FROM directories WHERE parent_id IS NULL AND id != ?1 ORDER BY sort_order, id", [id])?,
        Some(p) => query_json(c, "SELECT id FROM directories WHERE parent_id = ?1 AND id != ?2 ORDER BY sort_order, id", params![p, id])?,
    }
    .iter()
    .map(|r| r.i("id"))
    .collect();
    let idx = sibs.iter().position(|s| *s == target_id).unwrap_or(0);
    let mut order = sibs.clone();
    order.insert(if position == "before" { idx } else { idx + 1 }, id);
    tx(c, || {
        if let Some(p) = tparent {
            if subtree_ids(c, id)?.contains(&p) {
                return Err(ApiError::bad("不能把目录移动到它自己的子目录中"));
            }
        }
        c.execute("UPDATE directories SET parent_id = ?1 WHERE id = ?2", params![tparent, id])?;
        for (i, s) in order.iter().enumerate() {
            c.execute("UPDATE directories SET sort_order = ?1 WHERE id = ?2", params![(i + 1) as f64, s])?;
        }
        Ok(())
    })?;
    get(c, id)
}

/// 删除目录。mode=move：知识点移到上级目录；mode=delete：连同知识点一起删除
pub fn delete(c: &Connection, id: i64, mode: &str) -> R<Value> {
    let d = get(c, id)?;
    let ids = subtree_ids(c, id)?;
    let ph = placeholders(ids.len());
    tx(c, || {
        if mode == "delete" {
            c.execute(&format!("DELETE FROM knowledge_points WHERE directory_id IN ({ph})"), params_from_iter(sql_ids(&ids)))?;
        } else {
            let mut p = vec![rusqlite::types::Value::from(d.opt_i("parent_id"))];
            p.extend(sql_ids(&ids));
            c.execute(&format!("UPDATE knowledge_points SET directory_id = ? WHERE directory_id IN ({ph})"), params_from_iter(p))?;
        }
        c.execute("DELETE FROM directories WHERE id = ?1", [id])?;
        Ok(())
    })?;
    let _ = query_i64(c, "SELECT 1", [])?;
    Ok(json!({ "deleted": ids.len() }))
}
