//! 题目独立于记忆卡片。错题状态由最后一条作答决定，历史只追加。
use crate::{db, math::normalize_delimiters, settings, util::*};
use chrono::{Days, NaiveDate};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;

pub const MISTAKES: [&str; 10] = [
    "知识遗忘",
    "概念理解错误",
    "定理使用错误",
    "方法识别失败",
    "思路中断",
    "计算错误",
    "审题错误",
    "时间不足",
    "偶然做对",
    "其他",
];

fn today(c: &Connection) -> R<String> {
    Ok(day_key(now(), settings::get(c)?.day_start_hour))
}
fn field(v: &Value, key: &str) -> R<String> {
    let max = match key {
        "title" => 200,
        "source" => 500,
        _ => 100_000,
    };
    let s = opt_string(v, key, max)?.unwrap_or_default();
    if matches!(key, "title" | "stem") && s.trim().is_empty() {
        return Err(invalid(key, "不能为空"));
    }
    Ok(if matches!(key, "title" | "source") {
        s.trim().into()
    } else {
        normalize_delimiters(&s)
    })
}
fn links(c: &Connection, id: i64, v: &Value) -> R<()> {
    let ids = v.as_array().ok_or_else(|| ApiError::bad("kp_ids 应为知识点编号数组"))?;
    c.execute("DELETE FROM question_links WHERE question_id=?", [id])?;
    for k in ids {
        let kp = k.as_i64().ok_or_else(|| ApiError::bad("知识点编号无效"))?;
        if query_i64(c, "SELECT count(*) FROM knowledge_points WHERE id=?", [kp])? == 0 {
            return Err(ApiError::bad("关联知识点不存在"));
        }
        c.execute("INSERT OR IGNORE INTO question_links VALUES(?,?)", [id, kp])?;
    }
    Ok(())
}

fn record(c: &Connection, id: i64, v: &Value, restore: bool) -> R<()> {
    let outcome = v["outcome"].as_str().unwrap_or("");
    if !matches!(outcome, "correct" | "wrong" | "hinted" | "guessed") {
        return Err(ApiError::bad("作答结果无效"));
    }
    let mut mistakes = vec![];
    if let Some(m) = v.get("mistakes") {
        for x in m.as_array().ok_or_else(|| ApiError::bad("错因需要使用数组"))? {
            let s = x.as_str().unwrap_or("");
            if !MISTAKES.contains(&s) || outcome == "correct" {
                return Err(ApiError::bad("错因或作答结果不匹配"));
            }
            if !mistakes.contains(&s) {
                mistakes.push(s)
            }
        }
    }
    let duration = opt_int_range(v, "duration_seconds", 0, 86400)?.unwrap_or(0);
    let at = if restore {
        v["attempted_at"]
            .as_str()
            .and_then(parse_time)
            .map(iso)
            .ok_or_else(|| ApiError::bad("作答时间无效"))?
    } else {
        now_iso()
    };
    let due = if outcome == "correct" {
        None
    } else {
        let date = if restore {
            v["due_day"].as_str().and_then(|d| d.parse::<NaiveDate>().ok())
        } else {
            today(c)?.parse::<NaiveDate>().ok().and_then(|d| d.checked_add_days(Days::new(1)))
        };
        Some(date.ok_or_else(|| ApiError::bad("重做日期无效"))?.to_string())
    };
    c.execute(
        "INSERT INTO attempts(question_id,outcome,answer,reason,mistakes,duration_seconds,attempted_at,due_day) VALUES(?,?,?,?,?,?,?,?)",
        params![
            id,
            outcome,
            field(v, "answer")?,
            field(v, "reason")?,
            json!(mistakes).to_string(),
            duration,
            at,
            due
        ],
    )?;
    Ok(())
}

fn exists(c: &Connection, id: i64) -> R<Value> {
    query_one(c, "SELECT * FROM questions WHERE id=?", [id])?.ok_or_else(|| ApiError::not_found("题目不存在"))
}
fn decode(a: &mut Value) {
    a["mistakes"] = a["mistakes"]
        .as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(json!([]));
}
pub fn get(c: &Connection, id: i64) -> R<Value> {
    let mut q = exists(c, id)?;
    q["knowledge_points"] = json!(query_json(
        c,
        "SELECT k.id,k.title FROM knowledge_points k JOIN question_links l ON k.id=l.kp_id WHERE l.question_id=? ORDER BY k.id",
        [id]
    )?);
    let mut attempts = query_json(c, "SELECT * FROM attempts WHERE question_id=? ORDER BY id DESC", [id])?;
    attempts.iter_mut().for_each(decode);
    q["attempts"] = Value::Array(attempts);
    Ok(q)
}

pub(crate) fn insert(c: &Connection, v: &Value, keep: bool) -> R<i64> {
    let stamp = now_iso();
    c.execute(
        "INSERT INTO questions(id,title,stem,solution,method,source,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
        params![
            if keep { v["id"].as_i64() } else { None },
            field(v, "title")?,
            field(v, "stem")?,
            field(v, "solution")?,
            field(v, "method")?,
            field(v, "source")?,
            v["created_at"].as_str().unwrap_or(&stamp),
            v["updated_at"].as_str().unwrap_or(&stamp)
        ],
    )?;
    Ok(c.last_insert_rowid())
}

pub fn save(c: &Connection, id: Option<i64>, v: &Value) -> R<Value> {
    let fields = v.as_object().ok_or_else(|| ApiError::bad("请输入题目"))?;
    for k in fields.keys() {
        if !matches!(k.as_str(), "title" | "stem" | "solution" | "method" | "source" | "kp_ids") && !(id.is_none() && k == "attempt") {
            return Err(invalid(k, "未知字段"));
        }
    }
    db::tx(c, || {
        let id = if let Some(id) = id {
            let mut q = exists(c, id)?;
            for (k, x) in fields {
                q[k] = x.clone();
            }
            c.execute(
                "UPDATE questions SET title=?,stem=?,solution=?,method=?,source=?,updated_at=? WHERE id=?",
                params![
                    field(&q, "title")?,
                    field(&q, "stem")?,
                    field(&q, "solution")?,
                    field(&q, "method")?,
                    field(&q, "source")?,
                    now_iso(),
                    id
                ],
            )?;
            id
        } else {
            insert(c, v, false)?
        };
        if let Some(ids) = v.get("kp_ids") {
            links(c, id, ids)?
        }
        if let Some(a) = v.get("attempt") {
            record(c, id, a, false)?
        }
        get(c, id)
    })
}

pub fn attempt(c: &Connection, id: i64, v: &Value) -> R<Value> {
    exists(c, id)?;
    record(c, id, v, false)?;
    get(c, id)
}

pub fn delete(c: &Connection, id: i64) -> R<Value> {
    if c.execute("DELETE FROM questions WHERE id=?", [id])? == 0 {
        return Err(ApiError::not_found("题目不存在"));
    }
    Ok(json!({"deleted":id}))
}

pub fn list(c: &Connection, v: &Value) -> R<Value> {
    let status = v["status"].as_str().unwrap_or("all");
    let filter = match status {
        "all" => "1",
        "new" => "a.id IS NULL",
        "due" => "a.due_day<=:today",
        "pending" => "a.due_day IS NOT NULL",
        "correct" => "a.outcome='correct'",
        "mistakes" => "EXISTS(SELECT 1 FROM attempts h WHERE h.question_id=q.id AND h.outcome!='correct')",
        _ => return Err(ApiError::bad("无效的题目状态")),
    };
    let num = |key: &str, default: i64| -> R<i64> {
        match v[key].as_str() {
            None => Ok(default),
            Some(s) => s.parse().map_err(|_| invalid(key, "应为整数")),
        }
    };
    let limit = num("limit", 30)?.clamp(1, 100);
    let offset = num("offset", 0)?.max(0);
    let kp = num("kp_id", 0)?;
    if v.get("kp_id").is_some() && kp <= 0 {return Err(invalid("kp_id","应为正整数"))}
    let search = v["q"].as_str().unwrap_or("").trim();
    let mistake = v["mistake"].as_str().unwrap_or("");
    let day = today(c)?;
    let from = format!(
        "FROM questions q LEFT JOIN attempts a ON a.id=(SELECT MAX(id) FROM attempts WHERE question_id=q.id)
        WHERE (:kp=0 OR EXISTS(SELECT 1 FROM question_links l WHERE l.question_id=q.id AND l.kp_id=:kp))
        AND (:s='' OR instr(lower(q.title||' '||q.stem||' '||q.source||' '||q.method),lower(:s))>0)
        AND (:m='' OR EXISTS(SELECT 1 FROM attempts h,json_each(h.mistakes) j WHERE h.question_id=q.id AND j.value=:m))
        AND ({filter})"
    );
    let bindings = rusqlite::named_params! {":today":day,":kp":kp,":s":search,":m":mistake};
    let sql = format!("SELECT q.id,q.title,q.source,a.outcome,a.due_day,a.attempted_at,
        (SELECT COUNT(*) FROM attempts WHERE question_id=q.id) AS attempts,
        (SELECT mistakes FROM attempts WHERE question_id=q.id AND outcome!='correct' ORDER BY id DESC LIMIT 1) AS mistakes,
        a.due_day<=:today AS due {from} ORDER BY a.due_day IS NULL,a.due_day,coalesce(a.attempted_at,q.updated_at) DESC,q.id DESC LIMIT {limit} OFFSET {offset}");
    let mut items = query_json(c, &sql, bindings)?;
    items.iter_mut().for_each(decode);
    let mut counts = query_one(c, &format!("SELECT COUNT(*) AS total, COUNT(CASE WHEN a.due_day<=:today THEN 1 END) AS due_count {from}"), bindings)?.unwrap();
    if status == "mistakes" {
        // 当前筛选范围内，每道题在每一类错因下只计一次。
        let since = iso(now() - chrono::Duration::days(30));
        counts["recent_mistakes"] = Value::Array(query_json(c, &format!(
            "SELECT j.value AS mistake, COUNT(DISTINCT h.question_id) AS questions
             FROM attempts h, json_each(h.mistakes) j
             WHERE h.attempted_at>=:since AND h.question_id IN (SELECT q.id {from})
             GROUP BY j.value ORDER BY questions DESC,j.value"),
             rusqlite::named_params! {":since":since,":kp":kp,":s":search,":m":mistake})?);
    }
    counts["items"] = Value::Array(items);
    Ok(counts)
}

pub fn export(c: &Connection, history: bool) -> R<Vec<Value>> {
    let mut rows = query_json(c, "SELECT * FROM questions ORDER BY id", [])?;
    for q in &mut rows {
        let id = q["id"].as_i64().unwrap();
        q["kp_ids"] = Value::Array(
            query_json(c, "SELECT kp_id FROM question_links WHERE question_id=?", [id])?
                .into_iter()
                .map(|k| k["kp_id"].clone())
                .collect(),
        );
        if history {
            let mut a = query_json(c, "SELECT * FROM attempts WHERE question_id=? ORDER BY id", [id])?;
            a.iter_mut().for_each(decode);
            q["attempts"] = Value::Array(a);
        }
    }
    Ok(rows)
}

// 在外层导入事务内执行，合并导入时重新分配关联编号。
pub fn restore(c: &Connection, data: &Value, map: &HashMap<i64, i64>, keep: bool) -> R<HashMap<i64,i64>> {
    let mut ids = HashMap::new();
    let Some(rows) = data.get("questions") else { return Ok(ids) };
    let rows = rows.as_array().ok_or_else(|| ApiError::bad("题库格式无效"))?;
    for q in rows {
        let id = insert(c, q, keep)?;
        let old = as_id(&q["id"]).ok_or_else(|| ApiError::bad("备份题目编号无效"))?;
        if ids.insert(old,id).is_some(){return Err(ApiError::bad("备份题目编号重复"))}
        let mut keys = vec![];
        for k in q["kp_ids"].as_array().ok_or_else(|| ApiError::bad("关联格式无效"))? {
            keys.push(
                k.as_i64()
                    .and_then(|i| map.get(&i))
                    .ok_or_else(|| ApiError::bad("题目关联的知识点缺失"))?,
            );
        }
        links(c, id, &json!(keys))?;
        if let Some(attempts) = q.get("attempts") {
            for a in attempts.as_array().ok_or_else(|| ApiError::bad("作答历史无效"))? {
                record(c, id, a, true)?
            }
        }
    }
    Ok(ids)
}
