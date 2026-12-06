//! 通用工具：错误类型、时间、JSON 与 SQL 辅助函数

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Utc};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, Params};
use serde_json::{Map, Value, json};

// ---------------------------------------------------------------- 错误

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
    pub details: Option<Value>,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into(), details: None }
    }
    pub fn bad(m: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, m)
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, m)
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, m)
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, m)
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, m)
    }
    pub fn upstream(m: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, m)
    }
    pub fn internal(m: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, m)
    }
    pub fn with_details(mut self, d: Value) -> Self {
        self.details = Some(d);
        self
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        eprintln!("[数据库错误] {e}");
        ApiError::internal("服务器内部错误")
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        eprintln!("[文件错误] {e}");
        ApiError::internal(format!("文件操作失败：{e}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = json!({ "error": self.message });
        if let Some(d) = self.details {
            body["details"] = d;
        }
        (self.status, axum::Json(body)).into_response()
    }
}

pub type R<T> = Result<T, ApiError>;

// ---------------------------------------------------------------- 时间

pub const DAY_MS: f64 = 86_400_000.0;

pub fn now() -> DateTime<Utc> {
    Utc::now()
}

/// 与 JavaScript `Date.toISOString()` 相同的格式
pub fn iso(dt: DateTime<Utc>) -> String {
    dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

pub fn now_iso() -> String {
    iso(now())
}

pub fn parse_time(s: &str) -> Option<DateTime<Utc>> {
    if let Ok(d) = DateTime::parse_from_rfc3339(s) {
        return Some(d.with_timezone(&Utc));
    }
    chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").ok().map(|n| n.and_utc())
}

pub fn ms_between(a: DateTime<Utc>, b: DateTime<Utc>) -> f64 {
    (b - a).num_milliseconds() as f64
}

/// 当前"学习日"的起止（本地时间 day_start_hour 点为一天的开始）
pub fn day_bounds(at: DateTime<Utc>, start_hour: u32) -> (DateTime<Utc>, DateTime<Utc>) {
    let local = at.with_timezone(&Local);
    let mut date = local.date_naive();
    let start_of = |d: NaiveDate| -> DateTime<Utc> {
        let naive = d.and_hms_opt(start_hour.min(23), 0, 0).unwrap();
        Local
            .from_local_datetime(&naive)
            .earliest()
            .unwrap_or_else(|| Local.from_utc_datetime(&naive))
            .with_timezone(&Utc)
    };
    let mut start = start_of(date);
    if at < start {
        date = date.pred_opt().unwrap();
        start = start_of(date);
    }
    let end = start_of(date.succ_opt().unwrap());
    (start, end)
}

/// 学习日的日期 "YYYY-MM-DD"
pub fn day_key(at: DateTime<Utc>, start_hour: u32) -> String {
    let (start, _) = day_bounds(at, start_hour);
    let l = start.with_timezone(&Local);
    format!("{:04}-{:02}-{:02}", l.year(), l.month(), l.day())
}

pub fn round_to(x: f64, decimals: i32) -> f64 {
    let f = 10f64.powi(decimals);
    js_round(x * f) / f
}

/// JavaScript 的 Math.round（.5 向正无穷方向舍入）
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

pub fn r3(x: f64) -> f64 {
    round_to(x, 3)
}

// ---------------------------------------------------------------- SQL

fn value_ref_to_json(v: ValueRef) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(_) => Value::Null,
    }
}

/// 查询并把每一行转换为 JSON 对象（列名为键）
pub fn query_json<P: Params>(c: &Connection, sql: &str, params: P) -> R<Vec<Value>> {
    let mut stmt = c.prepare_cached(sql)?;
    let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let rows = stmt.query_map(params, |row| {
        let mut m = Map::new();
        for (i, n) in names.iter().enumerate() {
            m.insert(n.clone(), value_ref_to_json(row.get_ref(i)?));
        }
        Ok(Value::Object(m))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn query_one<P: Params>(c: &Connection, sql: &str, params: P) -> R<Option<Value>> {
    Ok(query_json(c, sql, params)?.into_iter().next())
}

pub fn query_i64<P: Params>(c: &Connection, sql: &str, params: P) -> R<i64> {
    Ok(c.query_row(sql, params, |r| r.get::<_, Option<i64>>(0))?.unwrap_or(0))
}

pub fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

pub fn sql_ids(ids: &[i64]) -> Vec<SqlValue> {
    ids.iter().map(|i| SqlValue::Integer(*i)).collect()
}

// ---------------------------------------------------------------- JSON 取值

pub trait JsonExt {
    fn i(&self, k: &str) -> i64;
    fn f(&self, k: &str) -> f64;
    fn s(&self, k: &str) -> String;
    fn opt_i(&self, k: &str) -> Option<i64>;
    fn opt_s(&self, k: &str) -> Option<String>;
}

impl JsonExt for Value {
    fn i(&self, k: &str) -> i64 {
        self.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).unwrap_or(0)
    }
    fn f(&self, k: &str) -> f64 {
        self.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0)
    }
    fn s(&self, k: &str) -> String {
        self.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string()
    }
    fn opt_i(&self, k: &str) -> Option<i64> {
        self.get(k).and_then(|v| v.as_i64())
    }
    fn opt_s(&self, k: &str) -> Option<String> {
        self.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
    }
}

/// 把数字或数字字符串解析为正整数 ID
pub fn as_id(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
    .filter(|i| *i > 0)
}

pub fn parse_id(s: &str) -> R<i64> {
    s.trim().parse::<i64>().ok().filter(|i| *i > 0).ok_or_else(|| {
        ApiError::bad("参数校验失败").with_details(json!([{ "path": "id", "message": "必须是正整数" }]))
    })
}

pub fn invalid(path: &str, message: &str) -> ApiError {
    ApiError::bad("参数校验失败").with_details(json!([{ "path": path, "message": message }]))
}

/// 可选字符串字段（带长度上限）
pub fn opt_string(v: &Value, k: &str, max: usize) -> R<Option<String>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.chars().count() > max {
                Err(invalid(k, &format!("长度不能超过 {max}")))
            } else {
                Ok(Some(s.clone()))
            }
        }
        Some(_) => Err(invalid(k, "必须是字符串")),
    }
}

pub fn opt_bool(v: &Value, k: &str) -> R<Option<bool>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(invalid(k, "必须是布尔值")),
    }
}

pub fn opt_int_range(v: &Value, k: &str, lo: i64, hi: i64) -> R<Option<i64>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(x) => {
            let n = match x {
                Value::Number(n) => n.as_f64(),
                Value::String(s) => s.trim().parse::<f64>().ok(),
                _ => None,
            }
            .filter(|f| f.fract() == 0.0)
            .ok_or_else(|| invalid(k, "必须是整数"))? as i64;
            if n < lo || n > hi {
                return Err(invalid(k, &format!("取值范围 {lo}-{hi}")));
            }
            Ok(Some(n))
        }
    }
}

pub fn opt_num_range(v: &Value, k: &str, lo: f64, hi: f64) -> R<Option<f64>> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(x) => {
            let n = x.as_f64().ok_or_else(|| invalid(k, "必须是数字"))?;
            if n < lo || n > hi {
                return Err(invalid(k, &format!("取值范围 {lo}-{hi}")));
            }
            Ok(Some(n))
        }
    }
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("系统随机数不可用");
    hex::encode(buf)
}

pub fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
