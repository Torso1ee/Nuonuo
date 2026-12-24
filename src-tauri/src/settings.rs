//! 用户设置（以 JSON 值存储在 settings 表中，与旧版兼容）

use crate::util::R;
use chrono::{DateTime, Duration, NaiveDate, TimeZone, Utc};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct ExamScope {
    #[serde(default)]
    pub directory_id: Option<i64>,
    #[serde(default)]
    pub tag: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub target_retention: f64,
    pub daily_review_limit: i64,
    pub daily_new_limit: i64,
    pub daily_minutes: i64,
    pub time_zone: String,
    #[serde(skip)]
    pub zone: chrono_tz::Tz,
    pub day_start_hour: u32,
    pub exam_date: Option<String>,
    pub exam_scope: Option<ExamScope>,
    pub reminder_enabled: bool,
    pub reminder_time: String,
    pub maximum_interval: i64,
    pub enable_fuzz: bool,
    pub importance_weight: bool,
    pub ai_provider: String,
    pub ai_base_url: String,
    pub ai_api_key: String,
    pub ai_model: String,
    /// 允许本机 AI 工具通过 nuonuo.exe --mcp 自动连接（无需手动配置令牌）
    pub mcp_auto_connect: bool,
    /// 关闭窗口时：ask 每次询问 | tray 最小化到托盘 | exit 退出程序
    pub close_action: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            target_retention: 0.9,
            daily_review_limit: 200,
            daily_new_limit: 20,
            daily_minutes: 60,
            time_zone: "system".into(),
            zone: chrono_tz::UTC,
            day_start_hour: 4,
            exam_date: None,
            exam_scope: None,
            reminder_enabled: false,
            reminder_time: "20:00".into(),
            maximum_interval: 36500,
            enable_fuzz: true,
            importance_weight: true,
            ai_provider: "none".into(),
            ai_base_url: String::new(),
            ai_api_key: String::new(),
            ai_model: String::new(),
            mcp_auto_connect: true,
            close_action: "ask".into(),
        }
    }
}

pub const KEYS: &[&str] = &[
    "target_retention",
    "daily_review_limit",
    "daily_new_limit",
    "daily_minutes",
    "time_zone",
    "day_start_hour",
    "exam_date",
    "exam_scope",
    "reminder_enabled",
    "reminder_time",
    "maximum_interval",
    "enable_fuzz",
    "importance_weight",
    "ai_provider",
    "ai_base_url",
    "ai_api_key",
    "ai_model",
    "mcp_auto_connect",
    "close_action",
];

pub fn get(c: &Connection) -> R<Settings> {
    let mut base = serde_json::to_value(Settings::default()).unwrap();
    let mut stmt = c.prepare_cached("SELECT key, value FROM settings")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    for row in rows {
        let (k, v) = row?;
        if KEYS.contains(&k.as_str()) {
            if let Ok(val) = serde_json::from_str::<Value>(&v) {
                base[k] = val;
            }
        }
    }
    // 单个字段损坏时退回默认值
    let mut st: Settings = serde_json::from_value(base).unwrap_or_default();
    st.zone = st.time_zone.parse().unwrap_or_else(|_| system_zone());
    Ok(st)
}

pub fn public(c: &Connection) -> R<Value> {
    let s = get(c)?;
    let mut v = serde_json::to_value(&s).unwrap();
    v["resolved_time_zone"] = json!(s.zone.name());
    v["system_time_zone"] = json!(system_zone().name());
    v["ai_api_key"] = json!(if s.ai_api_key.is_empty() { "" } else { "********" });
    v["ai_api_key_set"] = json!(!s.ai_api_key.is_empty());
    Ok(v)
}

pub fn update(c: &Connection, patch: &Map<String, Value>) -> R<Value> {
    for (k, v) in patch {
        if !KEYS.contains(&k.as_str()) {
            continue;
        }
        if k == "ai_api_key" && v.as_str() == Some("********") {
            continue;
        }
        c.execute(
            "INSERT INTO settings(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![k, v.to_string()],
        )?;
    }
    public(c)
}

pub fn get_raw(c: &Connection, key: &str) -> R<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(c.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get::<_, String>(0)).optional()?)
}

pub fn set_raw(c: &Connection, key: &str, value: &str) -> R<()> {
    c.execute(
        "INSERT INTO settings(key, value) VALUES(?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn system_zone() -> chrono_tz::Tz {
    iana_time_zone::get_timezone().ok().and_then(|z| z.parse().ok()).unwrap_or(chrono_tz::UTC)
}

impl Settings {
    // Use the first occurrence of a repeated hour, or the first valid minute after a gap.
    pub fn start_of(&self, date: NaiveDate) -> DateTime<Utc> {
        let mut local = date.and_hms_opt(self.day_start_hour.min(23), 0, 0).unwrap();
        loop {
            if let Some(t) = self.zone.from_local_datetime(&local).earliest() {
                return t.with_timezone(&Utc);
            }
            local += Duration::minutes(1);
        }
    }

    pub fn study_date(&self, at: DateTime<Utc>) -> NaiveDate {
        let date = at.with_timezone(&self.zone).date_naive();
        if at < self.start_of(date) { date.pred_opt().unwrap() } else { date }
    }

    pub fn bounds(&self, at: DateTime<Utc>) -> (DateTime<Utc>, DateTime<Utc>) {
        let date = self.study_date(at);
        (self.start_of(date), self.start_of(date.succ_opt().unwrap()))
    }
}
