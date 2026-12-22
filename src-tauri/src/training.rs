//! 解题方法、辨析命题和独立的短练习记录。
use crate::{db, math::normalize_delimiters, util::*};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Deserialize)]
struct Item {
    kind: String,
    title: String,
    #[serde(default)]
    cues: String,
    explanation: String,
    #[serde(default)]
    pitfalls: String,
    truth: Option<bool>,
    #[serde(default)]
    kp_ids: Vec<i64>,
    #[serde(default)]
    question_ids: Vec<i64>,
}

fn parse(v: &Value) -> R<Item> {
    let mut i: Item = serde_json::from_value(v.clone()).map_err(|_| ApiError::bad("请填写类型、标题、解析及有效的关联编号"))?;
    i.title = i.title.trim().to_owned();
    if i.title.is_empty() || i.explanation.trim().is_empty() {
        return Err(ApiError::bad("标题和解析不能为空"));
    }
    if i.title.chars().count() > 5000 || [&i.explanation, &i.cues, &i.pitfalls].iter().any(|s| s.chars().count() > 100000) {
        return Err(ApiError::bad("标题或正文过长"));
    }
    match i.kind.as_str() {
        "method" if i.truth.is_none() && !i.cues.trim().is_empty() => (),
        "claim" if i.truth.is_some() => (),
        _ => return Err(ApiError::bad("方法需要识别特征，辨析命题需要指定真假")),
    }
    for s in [&mut i.title, &mut i.cues, &mut i.explanation, &mut i.pitfalls] {
        *s = normalize_delimiters(s)
    }
    Ok(i)
}

fn write(c: &Connection, mut item: Item, edit: Option<i64>, keep: Option<i64>, merge: bool) -> R<i64> {
    if let Some(id) = edit {
        let old =
            query_one(c, "SELECT kind FROM training_items WHERE id=?", [id])?.ok_or_else(|| ApiError::not_found("条目不存在"))?;
        if old["kind"] != item.kind {
            return Err(ApiError::bad("不能修改条目类型"));
        }
    }
    let base = item.title.clone();
    let mut n = 1;
    while query_i64(
        c,
        "SELECT COUNT(*) FROM training_items WHERE kind=? AND title=? AND id!=?",
        params![item.kind, item.title, edit.unwrap_or(0)],
    )? > 0
    {
        if !merge {
            return Err(ApiError::conflict("同名条目已存在，请编辑已有条目"));
        }
        n += 1;
        item.title = format!("{}（导入 {n}）", truncate_chars(&base, 4970));
    }
    let sql = if edit.is_some() {
        "UPDATE training_items SET kind=?1,title=?2,cues=?3,explanation=?4,pitfalls=?5,truth=?6,updated_at=?7 WHERE id=?8"
    } else {
        "INSERT INTO training_items(kind,title,cues,explanation,pitfalls,truth,updated_at,id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)"
    };
    c.execute(
        sql,
        params![
            item.kind,
            item.title,
            item.cues,
            item.explanation,
            item.pitfalls,
            item.truth,
            now_iso(),
            edit.or(keep)
        ],
    )?;
    let id = edit.unwrap_or_else(|| c.last_insert_rowid());
    for (table, key, target, ids) in [
        ("training_questions", "question_id", "questions", item.question_ids),
        ("training_kps", "kp_id", "knowledge_points", item.kp_ids),
    ] {
        c.execute(&format!("DELETE FROM {table} WHERE item_id=?"), [id])?;
        for target_id in ids {
            if query_i64(c, &format!("SELECT COUNT(*) FROM {target} WHERE id=?"), [target_id])? == 0 {
                return Err(ApiError::bad("关联的题目或知识点不存在"));
            }
            c.execute(
                &format!("INSERT OR IGNORE INTO {table}(item_id,{key}) VALUES(?,?)"),
                [id, target_id],
            )?;
        }
    }
    Ok(id)
}

pub fn save(c: &Connection, v: &Value, id: Option<i64>) -> R<Value> {
    let draft = parse(v)?;
    let id = db::tx(c, || write(c, draft, id, None, false))?;
    Ok(json!({"id":id}))
}
pub fn delete(c: &Connection, id: i64) -> R<Value> {
    if c.execute("DELETE FROM training_items WHERE id=?", [id])? == 0 {
        return Err(ApiError::not_found("条目不存在"));
    }
    Ok(json!({"deleted":id}))
}

fn items(c: &Connection) -> R<Vec<Value>> {
    let mut rows = query_json(c, "SELECT * FROM training_items ORDER BY updated_at DESC,id DESC", [])?;
    let mut index: HashMap<i64, &mut Value> = HashMap::new();
    for row in &mut rows {
        if row["kind"] == "claim" {
            row["truth"] = json!(row.i("truth") == 1)
        }
        row["knowledge_points"] = json!([]);
        row["questions"] = json!([]);
        index.insert(row.i("id"), row);
    }
    for (key, sql) in [
        (
            "knowledge_points",
            "SELECT l.item_id,k.id,k.title FROM training_kps l JOIN knowledge_points k ON k.id=l.kp_id ORDER BY k.id",
        ),
        (
            "questions",
            "SELECT l.item_id,q.id,q.title FROM training_questions l JOIN questions q ON q.id=l.question_id ORDER BY q.id",
        ),
    ] {
        for link in query_json(c, sql, [])? {
            if let Some(row) = index.get_mut(&link.i("item_id")) {
                row[key]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"id":link["id"],"title":link["title"]}));
            }
        }
    }
    Ok(rows)
}

pub fn list(c: &Connection, v: &Value) -> R<Value> {
    let mut rows = items(c)?;
    let query = v.s("q").to_lowercase();
    for (filter, key) in [("kp_id", "knowledge_points"), ("question_id", "questions")] {
        if let Some(value) = v.get(filter) {
            let id = as_id(value).ok_or_else(|| invalid(filter, "编号无效"))?;
            rows.retain(|r| r[key].as_array().unwrap().iter().any(|k| k["id"] == id));
        }
    }
    rows.retain(|r| {
        (v["kind"].is_null() || r["kind"] == v["kind"])
            && (query.is_empty()
                || ["title", "cues", "explanation", "pitfalls"]
                    .iter()
                    .any(|k| r.s(k).to_lowercase().contains(&query)))
    });
    let total = rows.len();
    if let Some(n) = as_id(&v["limit"]) {
        rows.truncate(n.min(200) as usize)
    }
    Ok(json!({"items":rows,"total":total}))
}

pub fn queue(c: &Connection) -> R<Value> {
    let questions=query_json(c,"SELECT q.id,q.stem,
        (SELECT correct FROM training_logs WHERE question_id=q.id ORDER BY id DESC LIMIT 1) AS last_correct
        FROM questions q WHERE EXISTS(SELECT 1 FROM training_questions t JOIN training_items i ON t.item_id=i.id WHERE t.question_id=q.id AND i.kind='method') ORDER BY q.id",[])?;
    let claims = query_json(
        c,
        "SELECT i.id,i.title AS stem,
        (SELECT correct FROM training_logs WHERE claim_id=i.id ORDER BY id DESC LIMIT 1) AS last_correct
        FROM training_items i WHERE kind='claim' ORDER BY i.id",
        [],
    )?;
    let methods = query_json(c, "SELECT id,title FROM training_items WHERE kind='method' ORDER BY id", [])?;
    let history = query_json(c, "SELECT * FROM training_logs ORDER BY id DESC LIMIT 50", [])?;
    let stats = query_json(
        c,
        "SELECT mode,COUNT(*) AS total,SUM(correct) AS hits,ROUND(AVG(seconds),1) AS seconds FROM training_logs GROUP BY mode",
        [],
    )?;
    Ok(json!({"questions":questions,"claims":claims,"methods":methods,"history":history,"stats":stats}))
}

fn log(c: &Connection, v: &Value) -> R<()> {
    if !matches!(v.s("mode").as_str(), "choice" | "recall" | "judgment")
        || (v["mode"] == "judgment") != v.opt_i("claim_id").is_some()
        || v.opt_i("claim_id").is_some() == v.opt_i("question_id").is_some()
        || !matches!(v.opt_i("correct"), Some(0 | 1))
        || !matches!(v.opt_i("seconds"), Some(0..=86400))
        || parse_time(&v.s("created_at")).is_none()
    {
        return Err(ApiError::bad("训练记录无效"));
    }
    c.execute("INSERT INTO training_logs(question_id,claim_id,mode,prompt,response,reference,correct,seconds,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        params![v.opt_i("question_id"),v.opt_i("claim_id"),v.s("mode"),v.s("prompt"),v.s("response"),v.s("reference"),v.i("correct"),v.i("seconds"),v.s("created_at")])?;
    Ok(())
}

// 选择题和判断题由服务端核对，开放式回忆由学习者看过解析后自评。
pub fn submit(c: &Connection, v: &Value) -> R<Value> {
    let id = as_id(&v["id"]).ok_or_else(|| ApiError::bad("缺少训练目标"))?;
    let mode = v.s("mode");
    let seconds = opt_int_range(v, "seconds", 0, 86400)?.unwrap_or(0);
    let skip = opt_bool(v, "skip")?.unwrap_or(false);
    let note = opt_string(v, "note", 10000)?.unwrap_or_default();
    let mut row = json!({"mode":mode,"seconds":seconds,"created_at":now_iso()});
    let mut response = String::new();
    let mut correct = false;
    match mode.as_str() {
        "judgment" => {
            let claim = query_one(c, "SELECT * FROM training_items WHERE id=? AND kind='claim'", [id])?
                .ok_or_else(|| ApiError::not_found("命题不存在"))?;
            let truth = claim.i("truth") == 1;
            row["claim_id"] = json!(id);
            row["prompt"] = claim["title"].clone();
            row["reference"] = json!(format!(
                "**{}**\n\n{}\n\n{}\n\n{}",
                if truth { "正确" } else { "错误" },
                claim.s("explanation"),
                claim.s("cues"),
                claim.s("pitfalls")
            ));
            if !skip {
                let answer = v["truth"].as_bool().ok_or_else(|| ApiError::bad("请选择正确或错误"))?;
                correct = answer == truth;
                response = if answer { "正确" } else { "错误" }.to_string();
            }
        }
        "choice" | "recall" => {
            let q = query_one(c, "SELECT stem,method FROM questions WHERE id=?", [id])?
                .ok_or_else(|| ApiError::not_found("题目不存在"))?;
            let methods = query_json(
                c,
                "SELECT i.* FROM training_items i JOIN training_questions t ON i.id=t.item_id WHERE t.question_id=? AND i.kind='method' ORDER BY i.id",
                [id],
            )?;
            if methods.is_empty() {
                return Err(ApiError::bad("请先给题目关联解题方法"));
            }
            row["question_id"] = json!(id);
            row["prompt"] = q["stem"].clone();
            let mut refs: Vec<_> = methods
                .iter()
                .map(|m| {
                    format!(
                        "### {}\n\n{}\n\n{}\n\n{}",
                        m.s("title"),
                        m.s("cues"),
                        m.s("explanation"),
                        m.s("pitfalls")
                    )
                })
                .collect();
            refs.push(q.s("method"));
            row["reference"] = json!(refs.join("\n\n"));
            if !skip && mode == "choice" {
                let pick = as_id(&v["method_id"]).ok_or_else(|| ApiError::bad("请选择方法"))?;
                let m = query_one(c, "SELECT title FROM training_items WHERE id=? AND kind='method'", [pick])?
                    .ok_or_else(|| ApiError::bad("方法不存在"))?;
                correct = methods.iter().any(|m| m.i("id") == pick);
                response = m.s("title");
            } else if !skip {
                if note.trim().is_empty() {
                    return Err(ApiError::bad("请填写回忆内容"));
                }
                correct = v["self_correct"].as_bool().ok_or_else(|| ApiError::bad("请先自评"))?;
            }
        }
        _ => return Err(ApiError::bad("训练模式无效")),
    }
    if skip {
        response = "未答出".into()
    }
    row["response"] = json!(format!("{response}\n\n{note}").trim());
    row["correct"] = json!(i64::from(correct));
    log(c, &row)?;
    row["id"] = json!(c.last_insert_rowid());
    Ok(row)
}

pub fn export(c: &Connection, history: bool) -> R<Value> {
    let mut rows = items(c)?;
    for r in &mut rows {
        for (field, key) in [("questions", "question_ids"), ("knowledge_points", "kp_ids")] {
            let links = r.as_object_mut().unwrap().remove(field).unwrap();
            r[key] = Value::Array(links.as_array().unwrap().iter().map(|l| l["id"].clone()).collect());
        }
    }
    let logs = if history {
        query_json(c, "SELECT * FROM training_logs ORDER BY id", [])?
    } else {
        vec![]
    };
    Ok(json!({"items":rows,"logs":logs}))
}

type IdMap = HashMap<i64, i64>;
fn remap(map: &IdMap, id: i64) -> R<i64> {
    map.get(&id).copied().ok_or_else(|| ApiError::bad("训练数据的关联编号缺失"))
}

pub fn restore(c: &Connection, data: &Value, kps: &IdMap, questions: &IdMap, keep: bool) -> R<()> {
    let Some(training) = data.get("training") else { return Ok(()) };
    let mut claims = IdMap::new();
    let mut seen = std::collections::HashSet::new();
    for v in training["items"].as_array().ok_or_else(|| ApiError::bad("训练条目格式无效"))? {
        let old = as_id(&v["id"]).ok_or_else(|| ApiError::bad("训练编号无效"))?;
        if !seen.insert(old) {
            return Err(ApiError::bad("训练编号重复"));
        }
        let mut i = parse(v)?;
        for k in &mut i.kp_ids {
            *k = remap(kps, *k)?
        }
        for q in &mut i.question_ids {
            *q = remap(questions, *q)?
        }
        let id = write(c, i, None, keep.then_some(old), !keep)?;
        if v["kind"] == "claim" {
            claims.insert(old, id);
        }
    }
    for v in training["logs"].as_array().ok_or_else(|| ApiError::bad("训练历史格式无效"))? {
        let mut row = v.clone();
        for (key, map) in [("question_id", questions), ("claim_id", &claims)] {
            if !row[key].is_null() {
                row[key] = json!(remap(map, row.i(key))?)
            }
        }
        log(c, &row)?;
    }
    Ok(())
}

pub fn examples(c: &Connection) -> R<Value> {
    db::tx(c, || {
        let pairs = [
            (
                "泰勒展开",
                "相减后低阶项抵消，需继续展开。",
                "先看分母的阶，再决定展开到哪一项。",
                "求 $\\lim_{x\\to 0} (x-\\sin x)/x^3$。",
                "由 $\\sin x=x-x^3/6+o(x^3)$ 得 $1/6$。",
            ),
            (
                "夹逼准则",
                "振荡因子有界，其余因子趋于零。",
                "取绝对值，找一个趋于零的上界。",
                "求 $\\lim_{x\\to0}x^2\\sin(1/x)$。",
                "绝对值不超过 $x^2$，故极限为零。",
            ),
            (
                "导数定义",
                "函数值之差与自变量增量同时出现。",
                "配出自变量的实际增量，保留常数因子。",
                "设 $f$ 在 $a$ 可导，求 $\\lim_{h\\to0} [f(a+3h)-f(a)]/h$。",
                "分母配成 $3h$，得到 $3f'(a)$。",
            ),
        ];
        for (idx, (name, cues, explanation, stem, solution)) in pairs.iter().enumerate() {
            let title = format!("极限练习 · 示例 {}", idx + 1);
            let q = crate::questions::insert(c, &json!({"title":title,"stem":stem,"solution":solution}), false)?;
            write(
                c,
                parse(&json!({"kind":"method","title":name,"cues":cues,"explanation":explanation,"question_ids":[q]}))?,
                None,
                None,
                false,
            )?;
        }
        for (title, truth, explanation) in [
            (
                "无界数列的绝对值一定趋于无穷大。",
                false,
                "令 $a_{2n}=0$，$a_{2n-1}=n$。奇数项无界，偶数项恒为零。",
            ),
            (
                "若数列收敛，则它必有界。",
                true,
                "充分靠后的项与极限的距离小于 1，前面有限项的绝对值也有最大值。",
            ),
            (
                "若 $f$ 在某点可导，则它在该点连续。",
                true,
                "函数增量等于差商乘自变量增量。差商有有限极限，自变量增量趋于零。",
            ),
            (
                "若求导后的商没有极限，原来的商也必定没有极限。",
                false,
                "当 $x\\to+\\infty$ 时，$(x+\\sin x)/x\\to1$，但求导后的商 $1+\\cos x$ 没有极限。",
            ),
        ] {
            write(
                c,
                parse(&json!({"kind":"claim","title":title,"truth":truth,"explanation":explanation}))?,
                None,
                None,
                false,
            )?;
        }
        Ok(json!({"methods":3,"questions":3,"claims":4}))
    })
}
