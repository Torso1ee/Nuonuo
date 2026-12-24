use crate::{db, review, scheduler, settings, util::*};
use rusqlite::Connection;
use serde_json::{Value, json};

// The same batch may arrive again if publishing the snapshot fails.
pub fn exchange(c: &Connection, input: &Value) -> R<Value> {
    db::tx(c, || {
        c.execute_batch("CREATE TABLE IF NOT EXISTS cloud_library(id TEXT PRIMARY KEY);
            INSERT INTO cloud_library SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS (SELECT 1 FROM cloud_library);
            CREATE TABLE IF NOT EXISTS cloud_receipts(id TEXT PRIMARY KEY);")?;
        let library: String = c.query_row("SELECT id FROM cloud_library", [], |r| r.get(0))?;
        let events = input["events"]
            .as_array()
            .ok_or_else(|| ApiError::bad("缺少复习记录"))?;
        if (!input["library"].is_null() || !events.is_empty()) && input.s("library") != library {
            return Err(ApiError::bad("云端已绑定其他桌面知识库，已停止同步"));
        }
        let mut applied = 0;
        let mut skipped = 0;
        for e in events {
            let id = e.s("id");
            let at = parse_time(&e.s("at")).ok_or_else(|| ApiError::bad("复习时间无效"))?;
            if id.len() != 36 || at > now() + chrono::Duration::minutes(5) {
                return Err(ApiError::bad("请检查设备时间和复习记录"));
            }
            if c.execute("INSERT OR IGNORE INTO cloud_receipts VALUES (?)", [id])? == 0 {
                continue;
            }
            let card = e.i("card");
            let rows = query_json(
                c,
                "SELECT s.last_review FROM cards c JOIN card_states s ON s.card_id=c.id WHERE c.id=? AND c.created_at=?",
                rusqlite::params![card, e.s("created")],
            )?;
            if rows.is_empty()
                || parse_time(&rows[0].s("last_review")).is_some_and(|last| last >= at)
            {
                skipped += 1;
                continue;
            }
            scheduler::record_review(c, card, e.i("rating"), e.i("duration_ms"), "cloud", at)?;
            applied += 1;
        }
        let st = settings::get(c)?;
        let mut points = query_json(
            c,
            "SELECT id,title,content,formula,proof,examples,pitfalls,notes,importance FROM knowledge_points ORDER BY id",
            [],
        )?;
        for p in &mut points {
            p["retention"] = json!(scheduler::retention_for(p.i("importance"), &st));
        }
        let cards = query_json(
            c,
            "SELECT c.kp_id,c.created_at,c.type,c.prompt,c.answer,c.hint,s.* FROM cards c JOIN card_states s ON c.id=s.card_id JOIN knowledge_points k ON k.id=c.kp_id WHERE c.suspended=0 ORDER BY k.importance DESC,k.created_at,c.sort_order,c.id",
            [],
        )?;
        let at = now();
        let (start, end) = st.bounds(at);
        let plan = review::daily_plan(c, &review::Scope::default(), true, false, at)?;
        let ids: Vec<_> = plan["queue"].as_array().into_iter().flatten().map(|r| r.i("card_id")).collect();
        let daily = json!({
            "start": iso(start), "end": iso(end), "queue": ids,
            "timeZone": st.zone.name(), "startHour": st.day_start_hour,
            "done": plan["done"]["reviews"], "capacity": plan["limits"]["remaining_capacity"],
            "newLeft": plan["limits"]["remaining_new"], "newLimit": st.daily_new_limit,
            "fullCapacity": st.daily_review_limit.min((st.daily_minutes as f64 * 60.0 / review::avg_seconds(c)?).floor() as i64),
            "minutes": st.daily_minutes, "untimed": plan["done"]["untimed"],
            "dailyCapacity": plan["limits"]["daily_capacity"]
        });
        Ok(
            json!({"applied":applied,"skipped":skipped,"library":library,
            "snapshot":{"points":points,"cards":cards,"daily":daily,"maximum_interval":st.maximum_interval,"published":iso(at)}}),
        )
    })
}

#[test]
fn cloud_exchange_is_bound_and_idempotent() {
    let c = db::open(std::path::Path::new(":memory:")).unwrap();
    c.execute_batch(
        "INSERT INTO knowledge_points(title) VALUES ('test');
        INSERT INTO cards(kp_id,type,created_at) VALUES(1,'qa','stamp');
        INSERT INTO card_states(card_id,due) VALUES(1,'2025-01-01T00:00:00Z');",
    )
    .unwrap();
    let first = exchange(&c, &json!({"events":[]})).unwrap();
    assert_eq!(first["snapshot"]["cards"][0]["card_id"], 1);
    let mut batch = json!({"library":"wrong","events":[{
        "id":"00000000-0000-0000-0000-000000000001","card":1,"rating":3,
        "at":"2025-01-02T00:00:00Z","created":"stamp"
    }]});
    assert!(exchange(&c, &batch).is_err());
    batch["library"] = first["library"].clone();
    assert_eq!(exchange(&c, &batch).unwrap()["applied"], 1);
    let retry = exchange(&c, &batch).unwrap();
    assert_eq!(retry["applied"], 0);
    assert_eq!(retry["snapshot"]["cards"][0]["reps"], 1);
    batch["events"][0]["id"] = json!("00000000-0000-0000-0000-000000000002");
    assert_eq!(exchange(&c, &batch).unwrap()["skipped"], 1);
}
