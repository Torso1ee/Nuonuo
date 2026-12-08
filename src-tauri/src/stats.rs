//! 学习统计

use crate::directories::{self, path_map};
use crate::knowledge::mastery_level;
use crate::review::{self, Scope, today_progress};
use crate::scheduler::{MemState, STATE_COLS, mastery_score, retrievability};
use crate::settings;
use crate::util::*;
use chrono::{DateTime, Duration, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

struct CardRow {
    kp_id: i64,
    directory_id: Option<i64>,
    s: MemState,
}

fn active_cards(c: &Connection) -> R<Vec<CardRow>> {
    let mut stmt = c.prepare_cached(&format!(
        "SELECT c.kp_id, k.directory_id, {STATE_COLS} FROM cards c JOIN card_states s ON s.card_id = c.id JOIN knowledge_points k ON k.id = c.kp_id WHERE c.suspended = 0"
    ))?;
    let rows = stmt.query_map([], |r| Ok(CardRow { kp_id: r.get(0)?, directory_id: r.get(1)?, s: MemState::from_row(r, 2)? }))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn overview(c: &Connection, at: DateTime<Utc>) -> R<Value> {
    let st = settings::get(c)?;
    let kps = query_i64(c, "SELECT COUNT(*) FROM knowledge_points", [])?;
    let cards = active_cards(c)?;
    let reviewed: Vec<&CardRow> = cards.iter().filter(|x| x.s.state != 0).collect();
    let avg_r = if reviewed.is_empty() { 0.0 } else { reviewed.iter().map(|x| retrievability(&x.s, at)).sum::<f64>() / reviewed.len() as f64 };

    let mut by_kp: HashMap<i64, (f64, usize, usize)> = HashMap::new();
    for x in &cards {
        let e = by_kp.entry(x.kp_id).or_default();
        e.0 += mastery_score(&x.s, at);
        e.1 += 1;
        if x.s.state != 0 {
            e.2 += 1;
        }
    }
    let mut dist: BTreeMap<&str, i64> = ["未学习", "薄弱", "一般", "良好", "牢固"].iter().map(|l| (*l, 0)).collect();
    let mut mastered = 0;
    for (sum, n, rev) in by_kp.values() {
        let lvl = mastery_level(sum / *n as f64, *rev);
        *dist.entry(lvl).or_default() += 1;
        if lvl == "良好" || lvl == "牢固" {
            mastered += 1;
        }
    }
    let plan = review::daily_plan(c, &Scope::default(), false, false, at)?;
    let (_, end) = st.bounds(at);
    Ok(json!({
        "knowledge_points": kps,
        "cards": cards.len(),
        "new_cards": cards.len() - reviewed.len(),
        "due_today": reviewed.iter().filter(|x| x.s.due < end).count(),
        "planned_today": plan["counts"]["remaining"],
        "done_today": today_progress(c, &st, at)?,
        "estimated_retention": r3(avg_r),
        "target_retention": st.target_retention,
        "mastery_rate": if by_kp.is_empty() { 0.0 } else { r3(mastered as f64 / by_kp.len() as f64) },
        "mastery_distribution": dist,
        "streak": streak(c, at)?,
        "exam": plan["exam"],
    }))
}

fn streak(c: &Connection, at: DateTime<Utc>) -> R<i64> {
    let st = settings::get(c)?;
    let since = iso(at - Duration::days(400));
    let mut stmt = c.prepare_cached("SELECT review_at FROM review_logs WHERE review_at >= ?1")?;
    let days: HashSet<String> = stmt
        .query_map([since], |r| r.get::<_, String>(0))?
        .filter_map(|x| x.ok().and_then(|s| parse_time(&s)))
        .map(|t| day_key(t, st.day_start_hour))
        .collect();
    let mut n = 0;
    let mut d = at;
    if !days.contains(&day_key(d, st.day_start_hour)) {
        d -= Duration::days(1);
    }
    while days.contains(&day_key(d, st.day_start_hour)) {
        n += 1;
        d -= Duration::days(1);
    }
    Ok(n)
}

/// 历史复习趋势
pub fn history(c: &Connection, days: i64, at: DateTime<Utc>) -> R<Vec<Value>> {
    let st = settings::get(c)?;
    let mut map: BTreeMap<String, (i64, i64, f64, i64, i64)> = BTreeMap::new();
    let mut order = vec![];
    for i in (0..days).rev() {
        let k = day_key(at - Duration::days(i), st.day_start_hour);
        if !map.contains_key(&k) {
            order.push(k.clone());
            map.insert(k, (0, 0, 0.0, 0, 0));
        }
    }
    let since = iso(at - Duration::days(days));
    let mut stmt = c.prepare_cached("SELECT review_at, rating, state, duration_ms FROM review_logs WHERE review_at >= ?1")?;
    let rows = stmt.query_map([since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))?;
    for row in rows {
        let (t, rating, state, ms) = row?;
        let Some(t) = parse_time(&t) else { continue };
        if let Some(e) = map.get_mut(&day_key(t, st.day_start_hour)) {
            e.0 += 1;
            if state == 0 {
                e.1 += 1;
            }
            e.2 += ms as f64 / 60000.0;
            if state == 2 {
                e.4 += 1;
                if rating > 1 {
                    e.3 += 1;
                }
            }
        }
    }
    Ok(order
        .iter()
        .map(|k| {
            let (reviews, new_cards, minutes, success, total) = map[k];
            json!({
                "date": k, "reviews": reviews, "new_cards": new_cards, "minutes": (minutes * 10.0).round() / 10.0,
                "success": success, "recall_total": total,
                "retention": if total > 0 { json!(r3(success as f64 / total as f64)) } else { Value::Null },
            })
        })
        .collect())
}

/// 各目录掌握度（含子目录汇总）
pub fn by_directory(c: &Connection, at: DateTime<Utc>) -> R<Vec<Value>> {
    let dirs = directories::list(c)?;
    let paths = path_map(c)?;
    let parent: HashMap<i64, Option<i64>> = dirs.iter().map(|d| (d.id, d.parent_id)).collect();
    #[derive(Default)]
    struct Agg {
        sum: f64,
        n: i64,
        reviewed: i64,
        kps: HashSet<i64>,
        due: i64,
    }
    let mut agg: HashMap<i64, Agg> = dirs.iter().map(|d| (d.id, Agg::default())).collect();
    for x in active_cards(c)? {
        let m = mastery_score(&x.s, at);
        let mut d = x.directory_id;
        let mut guard = 0;
        while let Some(id) = d {
            let Some(e) = agg.get_mut(&id) else { break };
            e.sum += m;
            e.n += 1;
            e.kps.insert(x.kp_id);
            if x.s.state != 0 {
                e.reviewed += 1;
                if x.s.due <= at {
                    e.due += 1;
                }
            }
            d = parent.get(&id).copied().flatten();
            guard += 1;
            if guard > 1000 {
                break;
            }
        }
    }
    Ok(dirs
        .iter()
        .filter_map(|d| {
            let e = &agg[&d.id];
            if e.n == 0 {
                return None;
            }
            let path = paths.get(Some(d.id));
            Some(json!({
                "id": d.id, "parent_id": d.parent_id, "name": d.name, "path": path, "depth": path.matches(" / ").count(),
                "knowledge_points": e.kps.len(), "cards": e.n, "reviewed": e.reviewed, "due": e.due, "mastery": r3(e.sum / e.n as f64),
            }))
        })
        .collect())
}

/// 容易遗忘的知识点
pub fn weak_points(c: &Connection, limit: usize, at: DateTime<Utc>) -> R<Vec<Value>> {
    let paths = path_map(c)?;
    let mut stmt = c.prepare_cached(&format!(
        "SELECT k.id, k.title, k.directory_id, k.importance, {STATE_COLS} FROM cards c JOIN card_states s ON s.card_id = c.id JOIN knowledge_points k ON k.id = c.kp_id WHERE c.suspended = 0 AND s.state != 0"
    ))?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, i64>(3)?, MemState::from_row(r, 4)?)))?;
    let mut map: HashMap<i64, (String, Option<i64>, i64, i64, f64, i64, f64)> = HashMap::new();
    for row in rows {
        let (id, title, dir, imp, s) = row?;
        let rr = retrievability(&s, at);
        let e = map.entry(id).or_insert((title, dir, imp, 0, 0.0, 0, 1.0));
        e.3 += s.lapses;
        e.4 += rr;
        e.5 += 1;
        e.6 = e.6.min(rr);
    }
    let mut out: Vec<(f64, Value)> = map
        .into_iter()
        .filter_map(|(id, (title, dir, imp, lapses, sum, n, min))| {
            let avg = sum / n as f64;
            if lapses == 0 && avg >= 0.85 {
                return None;
            }
            let risk = (1.0 - avg) + lapses as f64 * 0.08;
            Some((risk, json!({ "id": id, "title": title, "directory_path": paths.get(dir), "importance": imp, "lapses": lapses, "retrievability": r3(avg), "weakest_card": r3(min), "risk": risk })))
        })
        .collect();
    out.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    Ok(out.into_iter().take(limit).map(|x| x.1).collect())
}

pub fn dashboard(c: &Connection, at: DateTime<Utc>) -> R<Value> {
    Ok(json!({
        "overview": overview(c, at)?,
        "history": history(c, 90, at)?,
        "forecast": review::forecast(c, 30, at)?,
        "directories": by_directory(c, at)?,
        "weak": weak_points(c, 20, at)?,
        "graph": crate::graph::stats(c, at)?,
    }))
}
