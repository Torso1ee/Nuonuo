//! 复习调度：在 FSRS 之上加入重要程度、考试模式、复习日志与掌握度

use crate::fsrs::{self, Card, Fsrs, STATE_LEARNING, STATE_NEW, STATE_RELEARNING};
use crate::settings::{self, Settings};
use crate::util::{ApiError, DAY_MS, R, iso, ms_between, now, parse_time, r3};
use chrono::{DateTime, Duration, Local, NaiveDate, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};

pub fn rating_label(r: i64) -> &'static str {
    match r {
        1 => "完全忘记",
        2 => "回忆困难",
        3 => "正常回忆",
        4 => "轻松掌握",
        _ => "",
    }
}

pub fn state_label(s: i64) -> &'static str {
    match s {
        0 => "新卡片",
        1 => "学习中",
        2 => "复习中",
        3 => "重新学习",
        _ => "",
    }
}

pub fn labels_json() -> (Value, Value) {
    (
        json!({ "1": "完全忘记", "2": "回忆困难", "3": "正常回忆", "4": "轻松掌握" }),
        json!({ "0": "新卡片", "1": "学习中", "2": "复习中", "3": "重新学习" }),
    )
}

/// card_states 表中的一行
#[derive(Clone, Debug)]
pub struct MemState {
    pub card_id: i64,
    pub due: DateTime<Utc>,
    pub due_raw: String,
    pub stability: f64,
    pub difficulty: f64,
    pub elapsed_days: f64,
    pub scheduled_days: f64,
    pub learning_steps: i64,
    pub reps: i64,
    pub lapses: i64,
    pub state: i64,
    pub last_review: Option<DateTime<Utc>>,
    pub last_review_raw: Option<String>,
}

pub const STATE_COLS: &str = "s.card_id, s.due, s.stability, s.difficulty, s.elapsed_days, s.scheduled_days, s.learning_steps, s.reps, s.lapses, s.state, s.last_review";

impl MemState {
    /// 从以 STATE_COLS 开头（偏移 offset）的查询行读取
    pub fn from_row(r: &Row, o: usize) -> rusqlite::Result<Self> {
        let due_raw: String = r.get(o + 1)?;
        let lr: Option<String> = r.get(o + 10)?;
        Ok(MemState {
            card_id: r.get(o)?,
            due: parse_time(&due_raw).unwrap_or_else(now),
            due_raw,
            stability: r.get(o + 2)?,
            difficulty: r.get(o + 3)?,
            elapsed_days: r.get(o + 4)?,
            scheduled_days: r.get(o + 5)?,
            learning_steps: r.get(o + 6)?,
            reps: r.get(o + 7)?,
            lapses: r.get(o + 8)?,
            state: r.get(o + 9)?,
            last_review: lr.as_deref().and_then(parse_time),
            last_review_raw: lr,
        })
    }

    pub fn to_card(&self) -> Card {
        Card {
            due: self.due,
            stability: self.stability,
            difficulty: self.difficulty,
            elapsed_days: self.elapsed_days,
            scheduled_days: self.scheduled_days,
            learning_steps: self.learning_steps,
            reps: self.reps,
            lapses: self.lapses,
            state: self.state,
            last_review: self.last_review,
        }
    }
}

pub fn load_state(c: &Connection, card_id: i64) -> R<Option<MemState>> {
    Ok(c.query_row(&format!("SELECT {STATE_COLS} FROM card_states s WHERE s.card_id = ?1"), [card_id], |r| MemState::from_row(r, 0)).optional()?)
}

/// 当前估计的记忆保持概率（新卡片为 0）
pub fn retrievability(s: &MemState, at: DateTime<Utc>) -> f64 {
    match s.last_review {
        Some(lr) if s.state != STATE_NEW && s.stability > 0.0 => {
            let elapsed = (ms_between(lr, at) / DAY_MS).max(0.0);
            fsrs::forgetting_curve(&fsrs::DEFAULT_W, elapsed, s.stability)
        }
        _ => 0.0,
    }
}

/// 掌握度（0-1）：当前回忆概率 × 记忆稳定性系数（稳定性约 30 天时系数为 1）
pub fn mastery_score(s: &MemState, at: DateTime<Utc>) -> f64 {
    let r = retrievability(s, at);
    if r == 0.0 {
        return 0.0;
    }
    r * (s.stability.max(0.0).ln_1p() / 30f64.ln_1p()).min(1.0)
}

/// 遗忘曲线采样点
pub fn curve_points(s: &MemState, days: i64) -> Vec<Value> {
    if s.stability <= 0.0 || s.last_review.is_none() {
        return vec![];
    }
    let step = ((days as f64) / 40.0).round().max(1.0) as i64;
    (0..=days)
        .step_by(step as usize)
        .map(|t| json!({ "day": t, "r": r3(fsrs::forgetting_curve(&fsrs::DEFAULT_W, t as f64, s.stability)) }))
        .collect()
}

/// 根据重要程度调整目标保持率
pub fn retention_for(importance: i64, st: &Settings) -> f64 {
    let base = if st.target_retention > 0.0 { st.target_retention } else { 0.9 };
    if !st.importance_weight {
        return base;
    }
    let r = base + (importance as f64 - 3.0) * 0.02;
    (r.clamp(0.7, 0.97) * 1000.0).round() / 1000.0
}

fn scheduler_for(importance: i64, st: &Settings) -> Fsrs {
    Fsrs::new(retention_for(importance, st), if st.maximum_interval > 0 { st.maximum_interval as f64 } else { 36500.0 }, st.enable_fuzz)
}

fn exam_start(st: &Settings) -> Option<DateTime<Utc>> {
    let d = NaiveDate::parse_from_str(st.exam_date.as_deref()?, "%Y-%m-%d").ok()?;
    let naive = d.and_hms_opt(st.day_start_hour.min(23), 0, 0)?;
    Local.from_local_datetime(&naive).earliest().map(|t| t.with_timezone(&Utc))
}

/// 考试模式：确保考试前至少复习一次
fn apply_exam_cap(due: DateTime<Utc>, at: DateTime<Utc>, st: &Settings, in_scope: bool) -> DateTime<Utc> {
    let Some(exam) = exam_start(st).filter(|_| in_scope) else { return due };
    if exam <= at || due <= exam {
        return due;
    }
    let day_before = exam - Duration::days(1);
    if day_before > at { day_before } else { (at + Duration::minutes(1)).max(exam - Duration::hours(1)) }
}

pub fn card_in_exam_scope(c: &Connection, card_id: i64, st: &Settings) -> R<bool> {
    if st.exam_date.is_none() {
        return Ok(false);
    }
    let scope = st.exam_scope.clone().unwrap_or_default();
    if scope.directory_id.is_none() && scope.tag.as_deref().unwrap_or("").is_empty() {
        return Ok(true);
    }
    let kp: Option<(i64, Option<i64>)> = c
        .query_row("SELECT k.id, k.directory_id FROM cards c JOIN knowledge_points k ON k.id = c.kp_id WHERE c.id = ?1", [card_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((kp_id, dir)) = kp else { return Ok(false) };
    if let Some(sd) = scope.directory_id {
        let inside: bool = c
            .query_row(
                "WITH RECURSIVE t(id) AS (SELECT ?1 UNION ALL SELECT d.id FROM directories d JOIN t ON d.parent_id = t.id) SELECT EXISTS(SELECT 1 FROM t WHERE id = ?2)",
                params![sd, dir],
                |r| r.get(0),
            )?;
        if !inside {
            return Ok(false);
        }
    }
    if let Some(tag) = scope.tag.filter(|t| !t.is_empty()) {
        let has: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE kt.kp_id = ?1 AND t.name = ?2)",
            params![kp_id, tag],
            |r| r.get(0),
        )?;
        if !has {
            return Ok(false);
        }
    }
    Ok(true)
}

fn context(c: &Connection, card_id: i64) -> R<(MemState, i64)> {
    c.query_row(
        &format!("SELECT {STATE_COLS}, k.importance FROM card_states s JOIN cards c ON c.id = s.card_id JOIN knowledge_points k ON k.id = c.kp_id WHERE s.card_id = ?1"),
        [card_id],
        |r| Ok((MemState::from_row(r, 0)?, r.get::<_, i64>(11)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError::not_found(format!("卡片不存在：{card_id}")))
}

pub fn init_state(c: &Connection, card_id: i64) -> R<()> {
    c.execute(
        "INSERT OR IGNORE INTO card_states(card_id, due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review) VALUES(?1, ?2, 0, 0, 0, 0, 0, 0, 0, 0, NULL)",
        params![card_id, iso(now())],
    )?;
    Ok(())
}

/// 预览四个评分分别对应的下次复习时间
pub fn preview(c: &Connection, card_id: i64, at: DateTime<Utc>) -> R<Value> {
    let st = settings::get(c)?;
    let (state, importance) = context(c, card_id)?;
    let f = scheduler_for(importance, &st);
    let in_scope = card_in_exam_scope(c, card_id, &st)?;
    let mut out = serde_json::Map::new();
    for g in 1..=4 {
        let (card, _) = f.next(&state.to_card(), at, g);
        let due = apply_exam_cap(card.due, at, &st, in_scope);
        out.insert(g.to_string(), json!({ "due": iso(due), "interval_ms": ms_between(at, due) }));
    }
    Ok(Value::Object(out))
}

/// 提交一次复习评分
pub fn record_review(c: &Connection, card_id: i64, rating: i64, duration_ms: i64, source: &str, at: DateTime<Utc>) -> R<Value> {
    if !(1..=4).contains(&rating) {
        return Err(ApiError::bad("评分必须是 1-4：1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握"));
    }
    let st = settings::get(c)?;
    let (state, importance) = context(c, card_id)?;
    let f = scheduler_for(importance, &st);
    let (card, log) = f.next(&state.to_card(), at, rating);
    let due = apply_exam_cap(card.due, at, &st, card_in_exam_scope(c, card_id, &st)?);
    c.execute(
        "UPDATE card_states SET due=?1, stability=?2, difficulty=?3, elapsed_days=?4, scheduled_days=?5, learning_steps=?6, reps=?7, lapses=?8, state=?9, last_review=?10 WHERE card_id=?11",
        params![iso(due), card.stability, card.difficulty, card.elapsed_days, card.scheduled_days, card.learning_steps, card.reps, card.lapses, card.state, iso(card.last_review.unwrap_or(at)), card_id],
    )?;
    c.execute(
        "INSERT INTO review_logs(card_id, rating, state, due, stability, difficulty, elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review_at, duration_ms, source) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            card_id,
            rating,
            log.state,
            iso(log.due),
            log.stability,
            log.difficulty,
            log.elapsed_days,
            log.last_elapsed_days,
            log.scheduled_days,
            log.learning_steps,
            iso(at),
            duration_ms.clamp(0, 30 * 60_000),
            source
        ],
    )?;
    let s = load_state(c, card_id)?.unwrap();
    Ok(json!({ "card_id": card_id, "rating": rating, "rating_label": rating_label(rating), "state": decorate(&s, at, &st) }))
}

/// 重置卡片记忆状态（内容与复习记录保留）
pub fn reset(c: &Connection, card_id: i64) -> R<()> {
    c.execute(
        "UPDATE card_states SET due=?1, stability=0, difficulty=0, elapsed_days=0, scheduled_days=0, learning_steps=0, reps=0, lapses=0, state=0, last_review=NULL WHERE card_id=?2",
        params![iso(now()), card_id],
    )?;
    Ok(())
}

pub fn decorate(s: &MemState, at: DateTime<Utc>, st: &Settings) -> Value {
    let r = retrievability(s, at);
    let (_, end) = st.bounds(at);
    json!({
        "due": s.due_raw,
        "state": s.state,
        "state_label": state_label(s.state),
        "stability": (s.stability * 100.0).round() / 100.0,
        "difficulty": (s.difficulty * 100.0).round() / 100.0,
        "reps": s.reps,
        "lapses": s.lapses,
        "last_review": s.last_review_raw,
        "retrievability": r3(r),
        "is_due": s.state != STATE_NEW && s.due < end,
    })
}

pub fn is_learning(state: i64) -> bool {
    state == STATE_LEARNING || state == STATE_RELEARNING
}
