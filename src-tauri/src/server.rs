//! HTTP 服务：REST API（/api/v1）+ 内嵌的网页界面 + 上传的图片
//! 应用窗口、外部 AI 工具与 MCP 服务器共用这一套接口。

use crate::auth::{self, Actor};
use crate::review::Scope;
use crate::util::*;
use crate::graph::{self, Origin};
use crate::{ai, backup, clients, db, directories, knowledge, questions, review, scheduler, seed, settings, stats, suggestions, templates, training};
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use rusqlite::Connection;
use rust_embed::RustEmbed;
use serde_json::{Map, Value, json};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(RustEmbed)]
#[folder = "../dist"]
struct Assets;

/// 桌面端能力（无界面模式下为 None）
pub trait Desktop: Send + Sync {
    /// 弹出"另存为"对话框并写入文件，返回保存路径；用户取消时返回 None
    fn save_file(&self, default_name: &str, bytes: Vec<u8>) -> Result<Option<String>, String>;
}

pub struct AppState {
    pub db: Mutex<Connection>,
    pub data_dir: PathBuf,
    pub upload_dir: PathBuf,
    pub owner_token: Option<String>,
    pub desktop: Option<Arc<dyn Desktop>>,
    pub port: u16,
}

impl AppState {
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }
}

type St = State<Arc<AppState>>;
type Res = R<Json<Value>>;

/// 打开数据库、初始化示例数据、修复公式分隔符
pub fn build_state(data_dir: PathBuf, owner_token: Option<String>, desktop: Option<Arc<dyn Desktop>>, port: u16) -> Result<Arc<AppState>, String> {
    let upload_dir = data_dir.join("uploads");
    std::fs::create_dir_all(&upload_dir).map_err(|e| format!("无法创建数据目录 {}：{e}", data_dir.display()))?;
    let conn = db::open(&data_dir.join("knowledge.db")).map_err(|e| format!("无法打开数据库：{e}"))?;
    seed::seed_if_empty(&conn).map_err(|e| e.message)?;
    graph::migrate_links(&conn).map_err(|e| e.message)?;
    if let Ok(n) = knowledge::repair_math(&conn) {
        if n > 0 {
            eprintln!("已修正 {n} 条记录中的数学公式分隔符");
        }
    }
    Ok(Arc::new(AppState { db: Mutex::new(conn), data_dir, upload_dir, owner_token, desktop, port }))
}

pub async fn serve(state: Arc<AppState>, listener: tokio::net::TcpListener) {
    let app = router(state);
    if let Err(e) = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await {
        eprintln!("HTTP 服务异常退出：{e}");
    }
}

// ---------------------------------------------------------------- 请求辅助

fn body_json(b: &Bytes) -> R<Value> {
    if b.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(b).map_err(|e| ApiError::bad(format!("请求体不是有效的 JSON：{e}")))
}

fn obj(v: &Value) -> R<&Map<String, Value>> {
    v.as_object().ok_or_else(|| ApiError::bad("参数校验失败：请求体必须是 JSON 对象"))
}

fn qv(q: &Map<String, Value>, k: &str) -> Option<String> {
    q.get(k).and_then(|v| v.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty())
}

fn is_false(v: &Value, k: &str) -> bool {
    matches!(v.get(k), Some(Value::Bool(false))) || v.s(k) == "false"
}

fn scope_from(v: &Value) -> R<Scope> {
    let id = |k: &str| -> R<Option<i64>> {
        match v.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if s.is_empty() => Ok(None),
            Some(x) => as_id(x).map(Some).ok_or_else(|| invalid(k, "必须是正整数")),
        }
    };
    Ok(Scope { directory_id: id("directory_id")?, exclude_sub: is_false(v, "include_sub"), tag: v.opt_s("tag").filter(|t| !t.is_empty()), kp_id: id("kp_id")?, kp_ids: None })
}

// ---------------------------------------------------------------- 认证与日志中间件

static LOOPBACK_HOST: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$").unwrap());

async fn auth_layer(State(st): St, ConnectInfo(addr): ConnectInfo<SocketAddr>, req: Request, next: Next) -> Response {
    let headers = req.headers().clone();
    let actor: Result<Actor, ApiError> = (|| {
        if let Some(h) = headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok()) {
            if let Some(t) = h.strip_prefix("Bearer ") {
                return auth::verify_token(&st.conn(), t.trim())?.ok_or_else(|| ApiError::unauthorized("访问令牌无效或已撤销"));
            }
        }
        // 本机应用窗口：启动时注入的一次性所有者令牌；同时校验来源地址与 Host（防 DNS 重绑定）
        let owner = headers.get("x-kb-owner").and_then(|h| h.to_str().ok());
        let host_ok = headers.get(header::HOST).and_then(|h| h.to_str().ok()).map(|h| LOOPBACK_HOST.is_match(h)).unwrap_or(false);
        if let (Some(o), Some(expected)) = (owner, st.owner_token.as_deref()) {
            if addr.ip().is_loopback() && host_ok && auth::ct_eq(o, expected) {
                return Ok(Actor::owner());
            }
        }
        Err(ApiError::unauthorized("需要认证：请在请求头中提供 Authorization: Bearer <访问令牌>"))
    })();
    let actor = match actor {
        Ok(a) => a,
        Err(e) => return e.into_response(),
    };

    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| q.to_string());
    let is_multipart = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(|v| v.starts_with("multipart/")).unwrap_or(false);

    // 读取请求体以便记录摘要（不记录完整内容）
    let (mut req, summary) = if method != Method::GET && !is_multipart {
        let (parts, body) = req.into_parts();
        let bytes = match to_bytes(body, 60 * 1024 * 1024).await {
            Ok(b) => b,
            Err(_) => return ApiError::bad("请求体过大").into_response(),
        };
        let summary = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v.as_object().cloned()).map(|m| {
            Value::Object(
                m.into_iter()
                    .map(|(k, v)| {
                        let s = match v {
                            Value::String(s) => json!(truncate_chars(&s, 80)),
                            Value::Array(a) => json!(format!("[{}项]", a.len())),
                            Value::Object(_) => json!("{…}"),
                            other => other,
                        };
                        (k, s)
                    })
                    .collect(),
            )
        });
        (Request::from_parts(parts, Body::from(bytes)), summary)
    } else {
        (req, None)
    };
    req.extensions_mut().insert(actor.clone());
    let res = next.run(req).await;

    let status = res.status();
    let log = (status.is_success() || status == StatusCode::FORBIDDEN) && (method != Method::GET || actor.is_token());
    if log {
        let action = format!("{}{} /api/v1{}", if status == StatusCode::FORBIDDEN { "[拒绝] " } else { "" }, method, path);
        let target = path.split('/').filter_map(|s| s.parse::<i64>().ok()).next().map(|i| i.to_string());
        let detail = if method == Method::GET {
            query.map(|q| json!(q))
        } else {
            summary
        };
        let _ = auth::audit(&st.conn(), &actor.name, &action, target.as_deref(), detail.as_ref());
    }
    res
}

// ---------------------------------------------------------------- 路由

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/meta", get(meta))
        .route("/directories", get(dir_tree).post(dir_create))
        .route("/directories/flat", get(dir_flat))
        .route("/directories/resolve", get(dir_resolve))
        .route("/directories/suggest", get(dir_suggest))
        .route("/directories/{id}", get(dir_get).patch(dir_update).delete(dir_delete))
        .route("/directories/{id}/move", post(dir_move))
        .route("/directories/{id}/to-root", post(dir_to_root))
        .route("/tags", get(tags))
        .route("/training", get(training_list).post(training_create))
        .route("/training/{id}", axum::routing::put(training_update).delete(training_delete))
        .route("/training/queue", get(training_queue))
        .route("/training/submit", post(training_submit))
        .route("/training/examples", post(training_examples))
        .route("/questions", get(question_list).post(question_create))
        .route("/questions/{id}", get(question_get).patch(question_edit).delete(question_delete))
        .route("/questions/{id}/attempts", post(question_attempt))
        .route("/knowledge", get(kp_search).post(kp_create))
        .route("/knowledge/bulk", post(kp_bulk))
        .route("/knowledge/similar", post(kp_similar))
        .route("/knowledge/move", post(kp_move))
        .route("/knowledge/{id}", get(kp_get).patch(kp_update).delete(kp_delete))
        .route("/knowledge/{id}/mastery", get(kp_mastery))
        .route("/knowledge/{id}/favorite", post(kp_favorite))
        .route("/knowledge/{id}/cards", post(card_add))
        .route("/cards/{id}", get(card_get).patch(card_update).delete(card_delete))
        .route("/graph", get(graph_get))
        .route("/graph/revision", get(graph_revision))
        .route("/graph/stats", get(graph_stats))
        .route("/graph/types", get(graph_types).post(graph_type_create))
        .route("/graph/types/{key}", delete(graph_type_delete))
        .route("/graph/neighbors/{id}", get(graph_neighbors))
        .route("/graph/paths", get(graph_paths))
        .route("/graph/prerequisites/{id}", get(graph_prerequisites))
        .route("/graph/review-candidates", post(graph_review))
        .route("/graph/relationships", get(rel_list).post(rel_create))
        .route("/graph/relationships/batch", post(rel_batch))
        .route("/graph/relationships/{id}", get(rel_get).patch(rel_update).delete(rel_delete))
        .route("/graph/suggestions", get(sug_list))
        .route("/graph/suggestions/generate", post(sug_generate))
        .route("/graph/suggestions/review", post(sug_review_many))
        .route("/graph/suggestions/{id}/review", post(sug_review))
        .route("/review/plan", get(review_plan))
        .route("/review/forecast", get(review_forecast))
        .route("/review/session", post(review_session))
        .route("/review/cards/{id}", get(review_card).post(review_submit_one))
        .route("/review/submit", post(review_submit_many))
        .route("/cloud/exchange", post(cloud_exchange))
        .route("/ai/quiz", post(ai_quiz))
        .route("/ai/evaluate", post(ai_evaluate))
        .route("/stats/dashboard", get(stats_dashboard))
        .route("/stats/overview", get(stats_overview))
        .route("/stats/weak", get(stats_weak))
        .route("/settings", get(settings_get).patch(settings_update))
        .route("/tokens", get(tokens_list).post(tokens_create))
        .route("/tokens/info", get(tokens_info))
        .route("/mcp/clients", get(mcp_clients))
        .route("/mcp/clients/{id}/connect", post(mcp_connect))
        .route("/mcp/clients/{id}/disconnect", post(mcp_disconnect))
        .route("/tokens/{id}", delete(tokens_revoke))
        .route("/audit", get(audit_list))
        .route("/export/json", get(export_json))
        .route("/export/markdown", get(export_markdown))
        .route("/export/reviews.csv", get(export_csv))
        .route("/export/save", post(export_save))
        .route("/import/json", post(import_json))
        .route("/import/markdown", post(import_markdown))
        .route("/backup/file", post(backup_file))
        .route("/uploads", post(upload).layer(DefaultBodyLimit::max(20 * 1024 * 1024)))
        .fallback(|| async { ApiError::not_found("接口不存在") })
        .layer(middleware::from_fn_with_state(state.clone(), auth_layer))
        .layer(DefaultBodyLimit::max(60 * 1024 * 1024));

    Router::new()
        .nest("/api/v1", api)
        .route("/uploads/{name}", get(serve_upload))
        .fallback(static_asset)
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("same-origin"));
    res
}

async fn static_asset(uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.starts_with("api/") {
        return ApiError::not_found("接口不存在").into_response();
    }
    let (file, name) = match Assets::get(path).filter(|_| !path.is_empty()) {
        Some(f) => (f, path.to_string()),
        None => match Assets::get("index.html") {
            Some(f) => (f, "index.html".to_string()),
            None => return (StatusCode::OK, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], "网页界面尚未构建，请先运行 npm run build。").into_response(),
        },
    };
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let cache = if name == "index.html" { "no-cache" } else { "public, max-age=31536000, immutable" };
    ([(header::CONTENT_TYPE, mime.as_ref().to_string()), (header::CACHE_CONTROL, cache.to_string())], file.data.into_owned()).into_response()
}

async fn serve_upload(State(st): St, Path(name): Path<String>) -> Response {
    if name.contains(['/', '\\']) || name.contains("..") {
        return StatusCode::NOT_FOUND.into_response();
    }
    match tokio::fs::read(st.upload_dir.join(&name)).await {
        Ok(bytes) => {
            let mime = mime_guess::from_path(&name).first_or_octet_stream();
            (
                [
                    (header::CONTENT_TYPE, mime.as_ref().to_string()),
                    (header::CACHE_CONTROL, "public, max-age=2592000".to_string()),
                    (header::CONTENT_SECURITY_POLICY, "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox".to_string()),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

// ---------------------------------------------------------------- 元数据与目录

async fn meta(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    let c = st.conn();
    let mut m = templates::meta_json();
    let (ratings, states) = scheduler::labels_json();
    m["mistake_types"] = json!(questions::MISTAKES);
    m["ratings"] = ratings;
    m["states"] = states;
    m["scopes"] = auth::scopes_json();
    let prefs = settings::get(&c)?;
    m["time_zone"] = json!(prefs.zone.name());
    m["ai"] = ai::status(&prefs);
    m["desktop"] = json!(st.desktop.is_some() && a.kind == auth::ActorKind::Owner);
    Ok(Json(m))
}

async fn dir_tree(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(directories::tree(&st.conn())?))
}

async fn dir_flat(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(json!(directories::list_json(&st.conn())?)))
}

async fn dir_resolve(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    let create = qv(&q, "create").as_deref() == Some("true");
    if create && !a.has("write") {
        return Err(ApiError::forbidden("自动创建目录需要\"write\"权限"));
    }
    let c = st.conn();
    let (id, created) = db::tx(&c, || directories::resolve_path(&c, &qv(&q, "path").unwrap_or_default(), create))?;
    let mut d = directories::get(&c, id)?;
    d["created"] = json!(created);
    Ok(Json(d))
}

async fn dir_suggest(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    Ok(Json(json!(directories::suggest(&st.conn(), &qv(&q, "q").unwrap_or_default(), 5)?)))
}

async fn dir_get(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(directories::get(&st.conn(), parse_id(&id)?)?))
}

async fn dir_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let v = body_json(&b)?;
    let name = opt_string(&v, "name", 100)?;
    let path = opt_string(&v, "path", 500)?;
    if name.as_deref().unwrap_or("").trim().is_empty() && path.as_deref().unwrap_or("").trim().is_empty() {
        return Err(ApiError::bad("请提供 name 或 path"));
    }
    let parent = match v.get("parent_id") {
        None | Some(Value::Null) => None,
        Some(x) => Some(as_id(x).ok_or_else(|| invalid("parent_id", "必须是正整数"))?),
    };
    Ok((StatusCode::CREATED, Json(directories::create(&st.conn(), name.as_deref(), parent, path.as_deref())?)))
}

async fn dir_update(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let name = opt_string(&v, "name", 100)?;
    let parent = match v.get("parent_id") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(x) => Some(Some(as_id(x).ok_or_else(|| invalid("parent_id", "必须是正整数"))?)),
    };
    let sort = v.get("sort_order").and_then(|x| x.as_f64());
    Ok(Json(directories::update(&st.conn(), parse_id(&id)?, name.as_deref(), parent, sort)?))
}

async fn dir_move(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let target = v.get("target_id").and_then(as_id).ok_or_else(|| invalid("target_id", "必须是正整数"))?;
    let pos = v.s("position");
    if !["before", "after", "inside"].contains(&pos.as_str()) {
        return Err(invalid("position", "必须是 before、after 或 inside"));
    }
    Ok(Json(directories::move_to(&st.conn(), parse_id(&id)?, target, &pos)?))
}

async fn dir_to_root(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("write")?;
    Ok(Json(directories::update(&st.conn(), parse_id(&id)?, None, Some(None), None)?))
}

async fn dir_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("delete")?;
    let mode = if qv(&q, "mode").as_deref() == Some("delete") { "delete" } else { "move" };
    Ok(Json(directories::delete(&st.conn(), parse_id(&id)?, mode)?))
}

async fn tags(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(json!(knowledge::list_tags(&st.conn())?)))
}

// ---------------------------------------------------------------- 知识点

async fn training_list(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    Ok(Json(training::list(&st.conn(), &Value::Object(q))?))
}

async fn training_queue(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(training::queue(&st.conn())?))
}

async fn training_submit(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    a.require("read")?;
    Ok(Json(training::submit(&st.conn(), &body_json(&b)?)?))
}

async fn training_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(training::save(&st.conn(), &body_json(&b)?, None)?))
}

async fn training_update(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(training::save(&st.conn(), &body_json(&b)?, Some(parse_id(&id)?))?))
}

async fn training_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("delete")?;
    Ok(Json(training::delete(&st.conn(), parse_id(&id)?)?))
}

async fn training_examples(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("write")?;
    Ok(Json(training::examples(&st.conn())?))
}

async fn question_list(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    Ok(Json(questions::list(&st.conn(), &Value::Object(q))?))
}

async fn question_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let question = questions::save(&st.conn(), None, &body_json(&b)?)?;
    Ok((StatusCode::CREATED, Json(if a.has("read") { question } else { json!({"id": question["id"]}) })))
}

async fn question_get(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(questions::get(&st.conn(), parse_id(&id)?)?))
}

async fn question_edit(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let id = parse_id(&id)?;
    let question = questions::save(&st.conn(), Some(id), &body_json(&b)?)?;
    Ok(Json(if a.has("read") { question } else { json!({"id": id}) }))
}

async fn question_attempt(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let id = parse_id(&id)?;
    let question = questions::attempt(&st.conn(), id, &body_json(&b)?)?;
    Ok(Json(if a.has("read") { question } else { json!({"id": id}) }))
}

async fn question_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("delete")?;
    Ok(Json(questions::delete(&st.conn(), parse_id(&id)?)?))
}

async fn kp_search(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    Ok(Json(knowledge::search(&st.conn(), &q)?))
}

async fn kp_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let v = body_json(&b)?;
    let c = st.conn();
    let mut input = knowledge::parse_input(&c, &v, false)?;
    input.origin = Origin::of(&a);
    let id = knowledge::create(&c, input)?;
    // A failed local suggestion must never turn a successful save into a retry.
    let _ = suggestions::by_rules(&c, &json!({"item_id":id,"limit":3,"min_confidence":0.45}), now());
    let mut kp = knowledge::get(&c, id, false)?;
    kp["similar"] = json!(knowledge::find_similar(&c, &kp.s("title"), &kp.s("content"), Some(id), 0.6, 3)?);
    Ok((StatusCode::CREATED, Json(kp)))
}

async fn kp_bulk(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let v = body_json(&b)?;
    let items = v["items"].as_array().filter(|x| !x.is_empty() && x.len() <= 500).ok_or_else(|| invalid("items", "需要 1-500 个知识点"))?;
    let c = st.conn();
    Ok((StatusCode::CREATED, Json(knowledge::bulk_create(&c, items, v["skip_duplicates"].as_bool().unwrap_or(false), &Origin::of(&a))?)))
}

async fn kp_similar(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("read")?;
    let v = body_json(&b)?;
    let title = opt_string(&v, "title", 300)?.filter(|t| !t.is_empty()).ok_or_else(|| invalid("title", "不能为空"))?;
    let threshold = opt_num_range(&v, "threshold", 0.0, 1.0)?.unwrap_or(0.35);
    let limit = opt_int_range(&v, "limit", 1, 50)?.unwrap_or(10) as usize;
    let exclude = v.get("exclude_id").and_then(as_id);
    Ok(Json(json!(knowledge::find_similar(&st.conn(), &title, &v.s("content"), exclude, threshold, limit)?)))
}

async fn kp_move(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let ids: Vec<i64> = v["ids"].as_array().map(|x| x.iter().filter_map(as_id).collect()).unwrap_or_default();
    if ids.is_empty() {
        return Err(invalid("ids", "至少一个知识点"));
    }
    let dir = match v.get("directory_id") {
        Some(Value::Null) | None => None,
        Some(x) => Some(as_id(x).ok_or_else(|| invalid("directory_id", "必须是正整数"))?),
    };
    Ok(Json(knowledge::move_many(&st.conn(), &ids, dir)?))
}

async fn kp_get(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(knowledge::get(&st.conn(), parse_id(&id)?, true)?))
}

async fn kp_mastery(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    let id = parse_id(&id)?;
    let kp = knowledge::get(&st.conn(), id, false)?;
    let mut m = kp["mastery"].clone();
    m["id"] = json!(id);
    m["title"] = kp["title"].clone();
    m["cards"] = json!(kp["cards"].as_array().unwrap().iter().map(|c| {
        let mut x = c["memory"].clone();
        x["id"] = c["id"].clone();
        x["type"] = c["type"].clone();
        x
    }).collect::<Vec<_>>());
    Ok(Json(m))
}

async fn kp_update(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let c = st.conn();
    let mut input = knowledge::parse_input(&c, &v, true)?;
    input.origin = Origin::of(&a);
    Ok(Json(knowledge::update(&c, parse_id(&id)?, input)?))
}

async fn kp_favorite(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    Ok(Json(knowledge::toggle_favorite(&st.conn(), parse_id(&id)?, v["favorite"].as_bool())?))
}

async fn kp_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("delete")?;
    Ok(Json(knowledge::delete(&st.conn(), parse_id(&id)?)?))
}

async fn card_add(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let v = body_json(&b)?;
    let card = knowledge::parse_card(&v, false)?.unwrap();
    Ok((StatusCode::CREATED, Json(knowledge::add_card(&st.conn(), parse_id(&id)?, &card)?)))
}

async fn card_get(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(knowledge::card_full(&st.conn(), parse_id(&id)?)?))
}

async fn card_update(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    obj(&v)?;
    Ok(Json(knowledge::update_card(&st.conn(), parse_id(&id)?, &v)?))
}

async fn card_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("delete")?;
    Ok(Json(knowledge::delete_card(&st.conn(), parse_id(&id)?)?))
}

// ---------------------------------------------------------------- 知识图谱

type Q = Query<Map<String, Value>>;

async fn graph_get(State(st): St, Extension(a): Extension<Actor>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(graph::get_graph(&st.conn(), &Value::Object(q), now())?))
}

async fn graph_revision(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(graph::revision(&st.conn())?))
}

async fn graph_stats(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(graph::stats(&st.conn(), now())?))
}

async fn graph_types(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(json!(graph::list_types(&st.conn())?)))
}

async fn graph_type_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(graph::create_type(&st.conn(), &body_json(&b)?, &a.name)?))
}

async fn graph_type_delete(State(st): St, Extension(a): Extension<Actor>, Path(key): Path<String>) -> Res {
    a.require("delete")?;
    Ok(Json(graph::delete_type(&st.conn(), &key, &a.name)?))
}

async fn graph_neighbors(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(graph::neighbors(&st.conn(), parse_id(&id)?, &Value::Object(q), now())?))
}

async fn graph_paths(State(st): St, Extension(a): Extension<Actor>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(graph::find_paths(&st.conn(), &Value::Object(q))?))
}

async fn graph_prerequisites(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(graph::prerequisite_chain(&st.conn(), parse_id(&id)?, &Value::Object(q), now())?))
}

async fn graph_review(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("read")?;
    Ok(Json(graph::review_candidates(&st.conn(), &body_json(&b)?, now())?))
}

async fn rel_list(State(st): St, Extension(a): Extension<Actor>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(graph::list_relations(&st.conn(), &Value::Object(q))?))
}

async fn rel_get(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(graph::get_relation(&st.conn(), parse_id(&id)?)?))
}

async fn rel_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.require("write")?;
    let r = graph::create(&st.conn(), &body_json(&b)?, &Origin::of(&a))?;
    let new = ["created", "suggested"].contains(&r.s("status").as_str());
    Ok((if new { StatusCode::CREATED } else { StatusCode::OK }, Json(r)))
}

async fn rel_batch(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(graph::batch_upsert(&st.conn(), &body_json(&b)?, &Origin::of(&a))?))
}

async fn rel_update(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(graph::update(&st.conn(), parse_id(&id)?, &body_json(&b)?, &a.name)?))
}

async fn rel_delete(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, Query(q): Q) -> Res {
    a.require("delete")?;
    Ok(Json(graph::delete(&st.conn(), parse_id(&id)?, &Value::Object(q), &a.name)?))
}

async fn sug_list(State(st): St, Extension(a): Extension<Actor>, Query(q): Q) -> Res {
    a.require("read")?;
    Ok(Json(suggestions::list(&st.conn(), &Value::Object(q))?))
}

/// 默认按规则匹配；use_ai=true 时调用设置中配置的 AI 服务（等待期间不占用数据库）
async fn sug_generate(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    if !opt_bool(&v, "use_ai")?.unwrap_or(false) {
        return Ok(Json(suggestions::by_rules(&st.conn(), &v, now())?));
    }
    let (s, types, ctx) = {
        let c = st.conn();
        (settings::get(&c)?, graph::list_types(&c)?, suggestions::ai_context(&c, &v, now())?)
    };
    let mut out = vec![];
    for (kp, cands) in ctx.iter().filter(|x| !x.1.is_empty()) {
        let reply = ai::suggest_relations(&s, kp, cands, &types).await?;
        out.extend(suggestions::save_ai(&st.conn(), kp.i("id"), cands, &reply, &a.name)?);
    }
    Ok(Json(json!({ "method": "ai", "suggestions": out })))
}

async fn sug_review(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(suggestions::review(&st.conn(), parse_id(&id)?, &body_json(&b)?, &a.name)?))
}

async fn sug_review_many(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    Ok(Json(suggestions::review_many(&st.conn(), &body_json(&b)?, &a.name)?))
}

// ---------------------------------------------------------------- 复习

async fn review_plan(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    let q = Value::Object(q);
    let extra = q["extra"] == "true";
    Ok(Json(review::daily_plan(&st.conn(), &scope_from(&q)?, true, extra, now())?))
}

async fn review_forecast(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    let days = qv(&q, "days").and_then(|d| d.parse::<i64>().ok()).unwrap_or(30);
    Ok(Json(review::forecast(&st.conn(), days, now())?))
}

async fn review_session(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("read")?;
    let v = body_json(&b)?;
    let mode = v.opt_s("mode").unwrap_or_else(|| "all".into());
    if !["all", "due", "weak", "new"].contains(&mode.as_str()) {
        return Err(invalid("mode", "必须是 all、due、weak 或 new"));
    }
    let limit = opt_int_range(&v, "limit", 1, 500)?.unwrap_or(50) as usize;
    Ok(Json(json!(review::custom_session(&st.conn(), &scope_from(&v)?, &mode, limit, now())?)))
}

async fn review_card(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.require("read")?;
    Ok(Json(review::card_for_review(&st.conn(), parse_id(&id)?, now())?))
}

fn source_of(a: &Actor) -> String {
    if a.is_token() { a.name.clone() } else { "web".into() }
}

async fn cloud_exchange(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    if a.kind != auth::ActorKind::Owner {
        return Err(ApiError::forbidden("仅允许本机应用同步"));
    }
    Ok(Json(crate::cloud::exchange(&st.conn(), &body_json(&b)?)?))
}

async fn review_submit_one(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let rating = opt_int_range(&v, "rating", 1, 4)?.ok_or_else(|| invalid("rating", "评分必须是 1-4"))?;
    let dur = v["duration_ms"].as_i64().unwrap_or(0);
    Ok(Json(scheduler::record_review(&st.conn(), parse_id(&id)?, rating, dur, &source_of(&a), now())?))
}

async fn review_submit_many(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let list = v["results"].as_array().filter(|x| !x.is_empty() && x.len() <= 500).ok_or_else(|| invalid("results", "需要 1-500 条结果"))?;
    let c = st.conn();
    let out: Vec<Value> = list
        .iter()
        .map(|r| {
            let id = r.get("card_id").and_then(as_id).unwrap_or(0);
            let res = opt_int_range(r, "rating", 1, 4)
                .and_then(|x| x.ok_or_else(|| invalid("rating", "评分必须是 1-4")))
                .and_then(|rating| scheduler::record_review(&c, id, rating, r["duration_ms"].as_i64().unwrap_or(0), &a.name, now()));
            res.unwrap_or_else(|e| json!({ "card_id": id, "error": e.message }))
        })
        .collect();
    Ok(Json(json!(out)))
}

// ---------------------------------------------------------------- AI

async fn ai_quiz(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("read")?;
    let v = body_json(&b)?;
    let id = v.get("card_id").and_then(as_id).ok_or_else(|| invalid("card_id", "必须是正整数"))?;
    let (s, card) = {
        let c = st.conn();
        (settings::get(&c)?, review::card_for_review(&c, id, now())?)
    };
    let focus = if card.s("type") == "ai" { card.s("prompt_rendered") } else { String::new() };
    Ok(Json(ai::generate_quiz(&s, &card["kp"], &focus).await?))
}

async fn ai_evaluate(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("read")?;
    let v = body_json(&b)?;
    let id = v.get("card_id").and_then(as_id).ok_or_else(|| invalid("card_id", "必须是正整数"))?;
    let (s, card) = {
        let c = st.conn();
        (settings::get(&c)?, review::card_for_review(&c, id, now())?)
    };
    Ok(Json(ai::evaluate(&s, &card["kp"], &v.s("question"), &v.s("reference_answer"), &v.s("answer")).await?))
}

// ---------------------------------------------------------------- 统计与设置

async fn stats_dashboard(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(stats::dashboard(&st.conn(), now())?))
}

async fn stats_overview(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(stats::overview(&st.conn(), now())?))
}

async fn stats_weak(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.require("read")?;
    let limit = qv(&q, "limit").and_then(|l| l.parse::<usize>().ok()).unwrap_or(20).clamp(1, 200);
    Ok(Json(json!(stats::weak_points(&st.conn(), limit, now())?)))
}

async fn settings_get(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.require("read")?;
    Ok(Json(settings::public(&st.conn())?))
}

async fn settings_update(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.owner_only()?;
    let v = body_json(&b)?;
    let m = obj(&v)?;
    opt_num_range(&v, "target_retention", 0.7, 0.99)?;
    opt_int_range(&v, "daily_review_limit", 1, 5000)?;
    opt_int_range(&v, "daily_new_limit", 0, 1000)?;
    opt_int_range(&v, "daily_minutes", 1, 1440)?;
    opt_int_range(&v, "day_start_hour", 0, 23)?;
    if let Some(z) = v.get("time_zone") {
        if !z.as_str().is_some_and(|s| s == "system" || s.parse::<chrono_tz::Tz>().is_ok()) {
            return Err(invalid("time_zone", "请选择有效的时区"));
        }
    }
    opt_int_range(&v, "maximum_interval", 1, 36500)?;
    for k in ["reminder_enabled", "enable_fuzz", "importance_weight", "mcp_auto_connect"] {
        opt_bool(&v, k)?;
    }
    if let Some(d) = opt_string(&v, "exam_date", 10)? {
        if chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d").is_err() {
            return Err(invalid("exam_date", "日期格式应为 YYYY-MM-DD"));
        }
    }
    if let Some(t) = opt_string(&v, "reminder_time", 5)? {
        if chrono::NaiveTime::parse_from_str(&t, "%H:%M").is_err() {
            return Err(invalid("reminder_time", "时间格式应为 HH:MM"));
        }
    }
    if let Some(p) = opt_string(&v, "ai_provider", 40)? {
        if !["none", "anthropic", "openai_compatible"].contains(&p.as_str()) {
            return Err(invalid("ai_provider", "未知的 AI 服务类型"));
        }
    }
    if let Some(a) = opt_string(&v, "close_action", 10)? {
        if !["ask", "tray", "exit"].contains(&a.as_str()) {
            return Err(invalid("close_action", "必须是 ask、tray 或 exit"));
        }
    }
    opt_string(&v, "ai_base_url", 500)?;
    opt_string(&v, "ai_api_key", 500)?;
    opt_string(&v, "ai_model", 200)?;
    if let Some(s) = v.get("exam_scope").filter(|s| !s.is_null()) {
        if !s.is_object() {
            return Err(invalid("exam_scope", "必须是对象"));
        }
    }
    let c = st.conn();
    let out = settings::update(&c, m)?;
    if let Some(on) = v["mcp_auto_connect"].as_bool() {
        auth::ensure_local_token(&c, &st.data_dir, on)?;
    }
    Ok(Json(out))
}

async fn tokens_list(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.owner_only()?;
    Ok(Json(json!(auth::list_tokens(&st.conn())?)))
}

async fn tokens_create(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> R<impl IntoResponse> {
    a.owner_only()?;
    let v = body_json(&b)?;
    let scopes: Vec<String> = v["scopes"].as_array().map(|x| x.iter().filter_map(|s| s.as_str().map(|s| s.to_string())).collect()).unwrap_or_default();
    let name = opt_string(&v, "name", 100)?.unwrap_or_default();
    Ok((StatusCode::CREATED, Json(auth::create_token(&st.conn(), &name, &scopes)?)))
}

async fn tokens_revoke(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.owner_only()?;
    let id = parse_id(&id)?;
    let c = st.conn();
    // 撤销本机自动令牌即关闭"允许本机 AI 工具自动连接"
    if auth::is_local_token(&c, id)? {
        settings::update(&c, &serde_json::from_value(json!({ "mcp_auto_connect": false })).unwrap())?;
        crate::paths::remove_token(&st.data_dir);
    }
    Ok(Json(auth::revoke_token(&c, id)?))
}

/// MCP 配置所需信息：本程序路径 + --mcp 参数
async fn tokens_info(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.owner_only()?;
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    Ok(Json(json!({
        "command": exe,
        "args": ["--mcp"],
        "api_url": format!("http://127.0.0.1:{}/api/v1", st.port),
        "data_dir": st.data_dir.to_string_lossy(),
    })))
}

async fn audit_list(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> Res {
    a.owner_only()?;
    let limit = qv(&q, "limit").and_then(|l| l.parse::<i64>().ok()).unwrap_or(200).clamp(1, 2000);
    Ok(Json(json!(auth::list_audit(&st.conn(), limit, qv(&q, "actor").as_deref())?)))
}

// ---------------------------------------------------------------- 导入导出

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn attachment(name: String, ctype: &str, body: Vec<u8>) -> Response {
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_str(ctype).unwrap());
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")).unwrap());
    (h, body).into_response()
}

/// 生成导出文件：返回 (文件名, MIME, 内容)
fn make_export(c: &Connection, kind: &str, owner: bool) -> R<(String, &'static str, Vec<u8>)> {
    Ok(match kind {
        "json" => (format!("knowledge-backup-{}.json", today()), "application/json", serde_json::to_vec_pretty(&backup::export_json(c, true, owner)?).unwrap()),
        "json-content" => (format!("knowledge-content-{}.json", today()), "application/json", serde_json::to_vec_pretty(&backup::export_json(c, false, false)?).unwrap()),
        "markdown" => (format!("knowledge-{}.md", today()), "text/markdown; charset=utf-8", backup::export_markdown(c)?.into_bytes()),
        "csv" => (format!("review-history-{}.csv", today()), "text/csv; charset=utf-8", backup::export_review_csv(c)?.into_bytes()),
        _ => return Err(invalid("kind", "未知的导出类型")),
    })
}

async fn export_json(State(st): St, Extension(a): Extension<Actor>, Query(q): Query<Map<String, Value>>) -> R<Response> {
    a.require("read")?;
    let kind = if qv(&q, "reviews").as_deref() == Some("false") { "json-content" } else { "json" };
    let (n, t, b) = make_export(&st.conn(), kind, a.kind == auth::ActorKind::Owner)?;
    Ok(attachment(n, t, b))
}

async fn export_markdown(State(st): St, Extension(a): Extension<Actor>) -> R<Response> {
    a.require("read")?;
    let (n, t, b) = make_export(&st.conn(), "markdown", false)?;
    Ok(attachment(n, t, b))
}

async fn export_csv(State(st): St, Extension(a): Extension<Actor>) -> R<Response> {
    a.require("read")?;
    let (n, t, b) = make_export(&st.conn(), "csv", false)?;
    Ok(attachment(n, t, b))
}

/// 桌面端：弹出系统"另存为"对话框保存导出文件
async fn export_save(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.owner_only()?;
    let desktop = st.desktop.clone().ok_or_else(|| ApiError::bad("仅桌面应用支持此操作"))?;
    let v = body_json(&b)?;
    let (name, _, bytes) = make_export(&st.conn(), &v.s("kind"), true)?;
    let saved = tokio::task::spawn_blocking(move || desktop.save_file(&name, bytes)).await.map_err(|e| ApiError::internal(e.to_string()))?.map_err(ApiError::internal)?;
    Ok(Json(json!({ "file": saved })))
}

async fn import_json(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let replace = v["replace"].as_bool().unwrap_or(false);
    if replace && a.kind != auth::ActorKind::Owner {
        return Err(ApiError::forbidden("完整恢复（覆盖现有数据）仅允许在本机应用界面中进行"));
    }
    Ok(Json(backup::import_json(&st.conn(), &v["data"], replace)?))
}

async fn import_markdown(State(st): St, Extension(a): Extension<Actor>, b: Bytes) -> Res {
    a.require("write")?;
    let v = body_json(&b)?;
    let files: Vec<(String, String)> = v["files"]
        .as_array()
        .filter(|f| !f.is_empty() && f.len() <= 500)
        .ok_or_else(|| invalid("files", "需要 1-500 个文件"))?
        .iter()
        .map(|f| (f.s("name"), f.s("content")))
        .collect();
    let dir = opt_string(&v, "default_directory", 500)?.filter(|d| !d.trim().is_empty());
    Ok(Json(backup::import_markdown(&st.conn(), &files, dir.as_deref(), &Origin::of(&a))?))
}

async fn backup_file(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.owner_only()?;
    let dir = st.data_dir.join("backups");
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(format!("knowledge-{}.db", chrono::Local::now().format("%Y-%m-%d-%H%M%S")));
    backup::backup_file(&st.conn(), &file)?;
    Ok(Json(json!({ "file": file.to_string_lossy() })))
}

async fn upload(State(st): St, Extension(a): Extension<Actor>, mut mp: Multipart) -> R<impl IntoResponse> {
    a.require("write")?;
    while let Some(field) = mp.next_field().await.map_err(|e| ApiError::bad(format!("上传失败：{e}")))? {
        if field.name() != Some("file") {
            continue;
        }
        let ctype = field.content_type().unwrap_or("").to_string();
        let ext = match ctype.as_str() {
            "image/png" => "png",
            "image/jpeg" | "image/jpg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "image/bmp" => "bmp",
            _ => return Err(ApiError::bad("请上传图片文件（png/jpg/gif/webp/svg）")),
        };
        let data = field.bytes().await.map_err(|e| ApiError::bad(format!("上传失败：{e}")))?;
        let name = format!("{}-{}.{ext}", chrono::Utc::now().timestamp_millis(), random_hex(4));
        tokio::fs::write(st.upload_dir.join(&name), &data).await?;
        return Ok((StatusCode::CREATED, Json(json!({ "url": format!("/uploads/{name}") }))));
    }
    Err(ApiError::bad("请上传图片文件（png/jpg/gif/webp/svg）"))
}

// ---------------------------------------------------------------- 一键连接 AI 工具

async fn mcp_clients(State(st): St, Extension(a): Extension<Actor>) -> Res {
    a.owner_only()?;
    let list = tokio::task::spawn_blocking(clients::status).await.map_err(|e| ApiError::internal(e.to_string()))?;
    let auto = settings::get(&st.conn())?.mcp_auto_connect;
    Ok(Json(json!({
        "auto_connect": auto,
        "token_ready": crate::paths::read_token(&st.data_dir).is_some(),
        "command": clients::exe(),
        "args": ["--mcp"],
        "clients": list,
    })))
}

async fn mcp_connect(State(st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.owner_only()?;
    {
        // 连接时确保本机自动连接已开启
        let c = st.conn();
        if !settings::get(&c)?.mcp_auto_connect {
            settings::update(&c, &serde_json::from_value(json!({ "mcp_auto_connect": true })).unwrap())?;
        }
        auth::ensure_local_token(&c, &st.data_dir, true)?;
    }
    let r = tokio::task::spawn_blocking(move || clients::connect(&id)).await.map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(r))
}

async fn mcp_disconnect(State(_st): St, Extension(a): Extension<Actor>, Path(id): Path<String>) -> Res {
    a.owner_only()?;
    let r = tokio::task::spawn_blocking(move || clients::disconnect(&id)).await.map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(r))
}
