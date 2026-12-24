//! 每日复习计划、自定义复习、复习量预测

use crate::directories::{self, path_map};
use crate::knowledge::render_card;
use crate::scheduler::{self, MemState, STATE_COLS, decorate, retention_for, retrievability};
use crate::settings::{self, Settings};
use crate::templates::card_type_name;
use crate::util::*;
use chrono::{DateTime, Duration, NaiveDate, Utc};
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, params_from_iter};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Scope {
    pub directory_id: Option<i64>,
    /// 只包含目录本身，不含子目录
    pub exclude_sub: bool,
    pub tag: Option<String>,
    pub kp_id: Option<i64>,
    /// 限定一组知识点（图谱复习）
    pub kp_ids: Option<Vec<i64>>,
}

struct Row {
    card_id: i64,
    kind: String,
    kp_id: i64,
    title: String,
    directory_id: Option<i64>,
    importance: i64,
    state: MemState,
}

fn filter(c: &Connection, s: &Scope) -> R<(String, Vec<SqlValue>)> {
    let mut w = vec!["c.suspended = 0".to_string()];
    let mut p = vec![];
    if let Some(d) = s.directory_id {
        let ids = if s.exclude_sub { vec![d] } else { directories::subtree_ids(c, d)? };
        w.push(format!("k.directory_id IN ({})", placeholders(ids.len())));
        p.extend(sql_ids(&ids));
    }
    if let Some(t) = s.tag.as_ref().filter(|t| !t.is_empty()) {
        w.push("k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE t.name = ?)".into());
        p.push(SqlValue::Text(t.clone()));
    }
    if let Some(k) = s.kp_id {
        w.push("k.id = ?".into());
        p.push(SqlValue::Integer(k));
    }
    if let Some(ids) = &s.kp_ids {
        w.push(format!("k.id IN ({})", placeholders(ids.len())));
        p.extend(sql_ids(ids));
    }
    Ok((w.join(" AND "), p))
}

fn rows(c: &Connection, where_: &str, extra: &str, p: Vec<SqlValue>) -> R<Vec<Row>> {
    let sql = format!(
        "SELECT c.id, c.type, k.id, k.title, k.directory_id, k.importance, {STATE_COLS} FROM cards c JOIN knowledge_points k ON k.id = c.kp_id JOIN card_states s ON s.card_id = c.id WHERE {where_} {extra}"
    );
    let mut stmt = c.prepare(&sql)?;
    let it = stmt.query_map(params_from_iter(p), |r| {
        Ok(Row { card_id: r.get(0)?, kind: r.get(1)?, kp_id: r.get(2)?, title: r.get(3)?, directory_id: r.get(4)?, importance: r.get(5)?, state: MemState::from_row(r, 6)? })
    })?;
    Ok(it.collect::<Result<Vec<_>, _>>()?)
}

/// 平均每张卡片用时（秒）
pub fn avg_seconds(c: &Connection) -> R<f64> {
    avg_before(c, None)
}

fn avg_before(c: &Connection, before: Option<String>) -> R<f64> {
    let (avg, n): (Option<f64>, i64) = c.query_row(
        "SELECT AVG(duration_ms), COUNT(*) FROM (SELECT duration_ms FROM review_logs WHERE duration_ms > 0 AND (?1 IS NULL OR review_at < ?1) ORDER BY id DESC LIMIT 500)",
        [before],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(if n >= 10 { (avg.unwrap_or(25000.0) / 1000.0).max(5.0) } else { 25.0 })
}

/// 今日已完成情况
pub fn today_progress(c: &Connection, st: &Settings, at: DateTime<Utc>) -> R<Value> {
    let (start, end) = st.bounds(at);
    let (reviews, cards, ms, new_cards, untimed): (i64, i64, i64, Option<i64>, i64) = c.query_row(
        "SELECT COUNT(*), COUNT(DISTINCT card_id), COALESCE(SUM(duration_ms),0), SUM(CASE WHEN state = 0 THEN 1 ELSE 0 END), COUNT(CASE WHEN duration_ms <= 0 THEN 1 END) FROM review_logs WHERE review_at >= ?1 AND review_at < ?2",
        [iso(start), iso(end)],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    Ok(json!({ "reviews": reviews, "cards": cards, "new_cards": new_cards.unwrap_or(0),
        "untimed": untimed, "minutes": (ms as f64 / 600.0).round() / 100.0 }))
}

/// 达到每日上限后继续复习时，每组的卡片数量
const EXTRA_BATCH: i64 = 50;

/// 生成今日复习计划：到期卡片按"遗忘风险 × 重要程度 × 逾期程度"排序；受每日上限约束，未完成的自动顺延。
/// extra：计划完成或达到上限后继续复习，不受每日上限约束，每次一组
pub fn daily_plan(c: &Connection, scope: &Scope, include_cards: bool, extra: bool, at: DateTime<Utc>) -> R<Value> {
    let st = settings::get(c)?;
    let (start, end) = st.bounds(at);
    let (w, p) = filter(c, scope)?;
    let done = today_progress(c, &st, at)?;
    let done_reviews = done.i("reviews");
    let done_new = done.i("new_cards");
    let done_minutes = done.f("minutes");

    let mut pd = p.clone();
    pd.push(SqlValue::Text(iso(end)));
    let mut due: Vec<(Row, f64, f64, f64)> = rows(c, &w, "AND s.state != 0 AND s.due < ?", pd)?
        .into_iter()
        .map(|r| {
            let rr = retrievability(&r.state, at);
            let overdue = (ms_between(r.state.due, at) / DAY_MS).max(0.0);
            let _target = retention_for(r.importance, &st);
            let pri = (1.0 - rr) * (0.6 + r.importance as f64 * 0.2) + overdue.min(30.0) * 0.02 + if scheduler::is_learning(r.state.state) { 0.5 } else { 0.0 };
            (r, rr, overdue, pri)
        })
        .collect();
    due.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap());

    let total_new: i64 = c.query_row(
        &format!("SELECT COUNT(*) FROM cards c JOIN knowledge_points k ON k.id = c.kp_id JOIN card_states s ON s.card_id = c.id WHERE {w} AND s.state = 0"),
        params_from_iter(p.clone()),
        |r| r.get(0),
    )?;

    // 考试模式：根据剩余天数提高新卡片配额
    let mut new_limit = (st.daily_new_limit - done_new).max(0);
    let mut exam = Value::Null;
    if let Some(d) = st.exam_date.as_deref().and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()) {
        let days_left = (d - st.study_date(at)).num_days();
        if days_left > 0 {
            let needed = (total_new as f64 / (days_left - 1).max(1) as f64).ceil() as i64;
            exam = json!({ "exam_date": st.exam_date, "days_left": days_left, "new_cards_remaining": total_new, "suggested_new_per_day": needed });
            if needed > st.daily_new_limit {
                new_limit = new_limit.max(needed - done_new);
            }
        } else {
            exam = json!({ "exam_date": st.exam_date, "days_left": days_left, "passed": days_left < 0 });
        }
    }

    if extra {
        new_limit = EXTRA_BATCH;
    }

    let new_rows = if new_limit > 0 {
        let mut pn = p.clone();
        pn.push(SqlValue::Integer(new_limit));
        rows(c, &w, "AND s.state = 0 ORDER BY k.importance DESC, k.created_at, c.sort_order, c.id LIMIT ?", pn)?
    } else {
        vec![]
    };

    // Freeze the time-based quota for the study day. Missing timings consume a
    // slot but are never written back as measured time.
    let secs = avg_before(c, Some(iso(start)))?;
    let budget = st.daily_minutes as f64 * 60.0;
    let quota = st.daily_review_limit.min((budget / secs).floor() as i64);
    let by_time = ((budget - done_minutes * 60.0) / secs).floor() as i64 - done.i("untimed");
    let by_count = quota - done_reviews;
    let capacity = if extra { EXTRA_BATCH } else { by_count.min(by_time).max(0) } as usize;

    let review_n = due.len().min(capacity);
    let new_n = new_rows.len().min(capacity.saturating_sub(review_n));
    let deferred = due.len() - review_n;
    let paths = path_map(c)?;
    let brief = |r: &Row, kind: &str, rr: f64, overdue: f64| {
        json!({
            "card_id": r.card_id, "kp_id": r.kp_id, "title": r.title, "type": r.kind, "type_label": card_type_name(&r.kind),
            "directory_path": paths.get(r.directory_id), "kind": kind, "due": r.state.due_raw,
            "retrievability": r3(rr), "overdue_days": (overdue * 10.0).round() / 10.0, "importance": r.importance,
        })
    };
    // 交错安排：每复习 4 张旧卡插入 1 张新卡
    let mut queue = vec![];
    let mut ni = 0;
    for (i, (r, rr, od, _)) in due.iter().take(review_n).enumerate() {
        queue.push(brief(r, "review", *rr, *od));
        if (i + 1) % 4 == 0 && ni < new_n {
            queue.push(brief(&new_rows[ni], "new", 0.0, 0.0));
            ni += 1;
        }
    }
    while ni < new_n {
        queue.push(brief(&new_rows[ni], "new", 0.0, 0.0));
        ni += 1;
    }
    let remaining = queue.len();
    let mut out = json!({
        "date": iso(at), "study_date": st.study_date(at).to_string(), "day_end": iso(end), "time_zone": st.zone.name(),
        "done": done,
        "counts": {
            "due_total": due.len(),
            "overdue": due.iter().filter(|x| x.2 >= 1.0).count(),
            "planned_review": review_n,
            "planned_new": new_n,
            "deferred": deferred,
            "deferred_new": total_new - new_n as i64,
            "remaining": remaining,
        },
        "limits": { "daily_review_limit": st.daily_review_limit, "daily_new_limit": st.daily_new_limit, "daily_minutes": st.daily_minutes, "avg_seconds_per_card": secs.round(), "remaining_capacity": capacity, "remaining_new": new_limit, "daily_capacity": quota, "day_start_hour": st.day_start_hour },
        "estimated_minutes": (remaining as f64 * secs / 60.0).round(),
        "exam": exam,
    });
    if include_cards {
        out["queue"] = json!(queue);
    }
    Ok(out)
}

/// 自定义复习：mode = all | due | weak | new
pub fn custom_session(c: &Connection, scope: &Scope, mode: &str, limit: usize, at: DateTime<Utc>) -> R<Vec<Value>> {
    let mut list = session_cards(c, scope, mode, at)?;
    list.truncate(limit.clamp(1, 500));
    Ok(list)
}

/// 范围内符合条件的全部卡片（已排序，不限数量）
pub fn session_cards(c: &Connection, scope: &Scope, mode: &str, at: DateTime<Utc>) -> R<Vec<Value>> {
    let st = settings::get(c)?;
    let (w, p) = filter(c, scope)?;
    let (_, end) = st.bounds(at);
    let mut list: Vec<(Row, f64)> = rows(c, &w, "", p)?.into_iter().map(|r| {
        let rr = retrievability(&r.state, at);
        (r, rr)
    }).collect();
    match mode {
        "due" => list.retain(|(r, _)| r.state.state != 0 && r.state.due <= end),
        "new" => list.retain(|(r, _)| r.state.state == 0),
        "weak" => list.retain(|(r, _)| r.state.state != 0),
        _ => {}
    }
    if mode == "weak" {
        list.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap().then(b.0.state.lapses.cmp(&a.0.state.lapses)));
    } else if mode != "new" {
        list.sort_by(|a, b| ((a.0.state.state == 0) as i32).cmp(&((b.0.state.state == 0) as i32)).then(a.1.partial_cmp(&b.1).unwrap()));
    }
    let paths = path_map(c)?;
    Ok(list
        .into_iter()
        .map(|(r, rr)| {
            json!({
                "card_id": r.card_id, "kp_id": r.kp_id, "title": r.title, "type": r.kind, "type_label": card_type_name(&r.kind),
                "directory_path": paths.get(r.directory_id), "kind": if r.state.state == 0 { "new" } else { "review" }, "retrievability": r3(rr),
                "due": if r.state.state == 0 { Value::Null } else { json!(r.state.due_raw) }, "is_due": r.state.state != 0 && r.state.due < end,
            })
        })
        .collect())
}

/// 复习用的卡片：渲染后的问题 / 答案 + 四个评分的预览间隔
pub fn card_for_review(c: &Connection, card_id: i64, at: DateTime<Utc>) -> R<Value> {
    let st = settings::get(c)?;
    let card = crate::knowledge::card_row(c, card_id)?;
    let kp = query_one(c, "SELECT * FROM knowledge_points WHERE id = ?1", [card.i("kp_id")])?.ok_or_else(|| ApiError::not_found("知识点不存在"))?;
    let state = scheduler::load_state(c, card_id)?.ok_or_else(|| ApiError::not_found("卡片状态不存在"))?;
    let paths = path_map(c)?;
    let kind = card.s("type");
    let base = json!({ "id": card_id, "kp_id": kp.i("id"), "type": kind, "type_label": card_type_name(&kind), "prompt": card.s("prompt"), "answer": card.s("answer"), "hint": card.s("hint") });
    let mut out = render_card(&base, &kp);
    out["kp"] = json!({
        "id": kp.i("id"), "title": kp.s("title"), "template": kp.s("template"), "content": kp.s("content"), "formula": kp.s("formula"),
        "proof": kp.s("proof"), "examples": kp.s("examples"), "pitfalls": kp.s("pitfalls"), "notes": kp.s("notes"), "importance": kp.i("importance"),
        "difficulty": kp.i("difficulty"), "directory_path": paths.get(kp.opt_i("directory_id")),
    });
    out["memory"] = decorate(&state, at, &st);
    out["preview"] = scheduler::preview(c, card_id, at)?;
    Ok(out)
}

/// 未来 N 天每日到期卡片数量
pub fn forecast(c: &Connection, days: i64, at: DateTime<Utc>) -> R<Value> {
    let st = settings::get(c)?;
    let today = st.study_date(at);
    let days = days.clamp(1, 365);
    let mut buckets: Vec<(String, i64)> = (0..days)
        .map(|i| {
            ((today + Duration::days(i)).to_string(), 0)
        })
        .collect();
    let mut stmt = c.prepare_cached("SELECT s.due FROM card_states s JOIN cards c ON c.id = s.card_id WHERE c.suspended = 0 AND s.state != 0")?;
    for due in stmt.query_map([], |r| r.get::<_, String>(0))? {
        if let Some(d) = parse_time(&due?) {
            let idx = (st.study_date(d) - today).num_days();
            if idx < days {
                buckets[idx.max(0) as usize].1 += 1;
            }
        }
    }
    let limit = st.daily_review_limit;
    Ok(json!({
        "days": buckets.iter().map(|(d, n)| json!({ "date": d, "count": n })).collect::<Vec<_>>(),
        "daily_limit": limit,
        "overloaded_days": buckets.iter().filter(|(_, n)| *n > limit).map(|(d, _)| d.clone()).collect::<Vec<_>>(),
    }))
}
