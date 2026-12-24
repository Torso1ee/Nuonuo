//! 知识记忆 · 智能知识记忆与复习系统
//! 桌面端（Tauri）+ 内置 HTTP 服务（REST API / MCP 共用）

pub mod ai;
pub mod auth;
pub mod backup;
mod cloud;
pub mod clients;
pub mod db;
pub mod directories;
pub mod fsrs;
pub mod graph;
pub mod knowledge;
pub mod math;
pub mod mcp;
pub mod paths;
pub mod questions;
pub mod review;
pub mod scheduler;
pub mod seed;
pub mod server;
pub mod settings;
pub mod stats;
pub mod suggestions;
pub mod templates;
pub mod training;
pub mod util;

use server::{AppState, Desktop};
use std::net::{SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const DEFAULT_PORT: u16 = 5170;
const TO_TRAY: &str = "最小化到托盘";
const TO_EXIT: &str = "退出程序";

fn port() -> u16 {
    std::env::var("KB_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT)
}

fn bind(port: u16) -> std::io::Result<TcpListener> {
    let host = std::env::var("KB_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let addr: SocketAddr = format!("{host}:{port}").parse().map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{e}")))?;
    let l = TcpListener::bind(addr)?;
    l.set_nonblocking(true)?;
    Ok(l)
}

/// 无界面模式：只运行 HTTP 服务（测试与自动化使用）
pub fn run_headless() {
    let data_dir = std::env::var("KB_DATA_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("data"));
    let owner = std::env::var("KB_OWNER_TOKEN").ok().filter(|t| t.len() >= 16);
    let port = port();
    let state = match server::build_state(data_dir, owner, None, port) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    let rt = tokio::runtime::Runtime::new().expect("无法启动异步运行时");
    rt.block_on(async move {
        let listener = match bind(port).and_then(tokio::net::TcpListener::from_std) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("无法监听端口 {port}：{e}");
                std::process::exit(1);
            }
        };
        println!("知识记忆服务已启动：http://127.0.0.1:{port}/api/v1");
        server::serve(state, listener).await;
    });
}

// ---------------------------------------------------------------- 桌面端

struct TauriDesktop(AppHandle);

impl Desktop for TauriDesktop {
    fn save_file(&self, default_name: &str, bytes: Vec<u8>) -> Result<Option<String>, String> {
        let ext = default_name.rsplit('.').next().unwrap_or("").to_string();
        let mut dlg = self.0.dialog().file().set_title("导出").set_file_name(default_name);
        if !ext.is_empty() {
            dlg = dlg.add_filter(ext.to_uppercase(), &[ext.as_str()]);
        }
        let Some(path) = dlg.blocking_save_file() else { return Ok(None) };
        let path = path.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, bytes).map_err(|e| format!("写入文件失败：{e}"))?;
        Ok(Some(path.to_string_lossy().to_string()))
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn is_local(url: &tauri::Url, port: u16) -> bool {
    let host_ok = matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"));
    let port_ok = url.port().map(|p| p == port || (tauri::is_dev() && p == 5173)).unwrap_or(false);
    (url.scheme() == "http" && host_ok && port_ok) || url.scheme() == "about" || url.scheme() == "blob" || url.scheme() == "data"
}

/// 每分钟检查一次：到达提醒时间且还有待复习卡片时，发送一次系统通知
fn start_reminders(app: AppHandle, state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            let msg = (|| -> util::R<Option<String>> {
                let c = state.conn();
                let st = settings::get(&c)?;
                if !st.reminder_enabled {
                    return Ok(None);
                }
                let now = util::now().with_timezone(&st.zone);
                let today = now.format("%Y-%m-%d").to_string();
                let Ok(at) = chrono::NaiveTime::parse_from_str(&st.reminder_time, "%H:%M") else { return Ok(None) };
                if now.time() < at || settings::get_raw(&c, "last_reminder")?.as_deref() == Some(&format!("\"{today}\"")) {
                    return Ok(None);
                }
                settings::set_raw(&c, "last_reminder", &format!("\"{today}\""))?;
                let plan = review::daily_plan(&c, &review::Scope::default(), false, false, util::now())?;
                let n = plan["counts"]["remaining"].as_i64().unwrap_or(0);
                Ok((n > 0).then(|| format!("今天还有 {n} 张卡片待复习，预计 {} 分钟。", plan["estimated_minutes"])))
            })();
            if let Ok(Some(body)) = msg {
                let _ = app.notification().builder().title("该复习了").body(body).show();
            }
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // AI 工具自动启动（--minimized）时不打扰用户
            if !args.iter().any(|a| a == "--minimized") {
                show_main(app)
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = paths::data_dir();
            let minimized = std::env::args().any(|a| a == "--minimized");
            let port = port();
            let listener = match bind(port) {
                Ok(l) => l,
                Err(e) => {
                    handle
                        .dialog()
                        .message(format!("无法启动知识记忆：端口 {port} 已被占用（{e}）。\n\n请关闭占用该端口的程序（例如旧版 Node.js 服务）后重试，或设置环境变量 KB_PORT 使用其他端口。"))
                        .title("知识记忆")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    std::process::exit(1);
                }
            };
            let owner = util::random_hex(32);
            let desktop: Arc<dyn Desktop> = Arc::new(TauriDesktop(handle.clone()));
            let state = match server::build_state(data_dir.clone(), Some(owner.clone()), Some(desktop), port) {
                Ok(s) => s,
                Err(e) => {
                    handle.dialog().message(e).title("知识记忆").kind(MessageDialogKind::Error).blocking_show();
                    std::process::exit(1);
                }
            };
            // 本机连接信息：MCP（nuonuo.exe --mcp）据此自动找到端口与令牌
            paths::write_runtime(&data_dir, port);
            {
                let c = state.conn();
                let auto = settings::get(&c).map(|s| s.mcp_auto_connect).unwrap_or(true);
                if let Err(e) = auth::ensure_local_token(&c, &data_dir, auto) {
                    eprintln!("{}", e.message);
                }
            }
            let srv_state = state.clone();
            tauri::async_runtime::spawn(async move {
                match tokio::net::TcpListener::from_std(listener) {
                    Ok(l) => server::serve(srv_state, l).await,
                    Err(e) => eprintln!("HTTP 服务启动失败：{e}"),
                }
            });

            // 主窗口：开发时加载 Vite（热更新），发布时加载内置服务
            let url = if tauri::is_dev() { "http://127.0.0.1:5173/".to_string() } else { format!("http://127.0.0.1:{port}/") };
            let init = format!(
                "if (['127.0.0.1','localhost'].includes(location.hostname)) {{ window.__KB_OWNER__ = {owner:?}; window.__KB_DESKTOP__ = true; }}"
            );
            let nav_handle = handle.clone();
            let new_win_handle = handle.clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse().unwrap()))
                .title("知识记忆")
                .inner_size(1280.0, 840.0)
                .min_inner_size(900.0, 600.0)
                .center()
                .visible(!minimized)
                .initialization_script(init)
                .on_navigation(move |u| {
                    if is_local(u, port) {
                        return true;
                    }
                    let _ = nav_handle.opener().open_url(u.as_str(), None::<&str>);
                    false
                })
                .on_new_window(move |u, _| {
                    if !is_local(&u, port) {
                        let _ = new_win_handle.opener().open_url(u.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            // 关闭窗口：按设置最小化到托盘或退出；首次关闭时询问并记住选择
            let w2 = window.clone();
            let close_state = state.clone();
            let close_handle = handle.clone();
            window.on_window_event(move |e| {
                if let WindowEvent::CloseRequested { api, .. } = e {
                    api.prevent_close();
                    let action = settings::get(&close_state.conn()).map(|s| s.close_action).unwrap_or_else(|_| "ask".into());
                    match action.as_str() {
                        "exit" => close_handle.exit(0),
                        "tray" => {
                            let _ = w2.hide();
                        }
                        _ => {
                            let (w3, st, app) = (w2.clone(), close_state.clone(), close_handle.clone());
                            close_handle
                                .dialog()
                                .message("关闭窗口后，知识记忆可以继续在系统托盘中运行，以便按时发送复习提醒、供 AI 工具连接。

你的选择会被记住，之后可在\"设置 → 考试与提醒 → 窗口\"中修改。")
                                .title("关闭知识记忆")
                                .parent(&w2)
                                .buttons(MessageDialogButtons::YesNoCancelCustom(TO_TRAY.into(), TO_EXIT.into(), "取消".into()))
                                .show_with_result(move |r| {
                                    let choice = match r {
                                        MessageDialogResult::Yes => "tray",
                                        MessageDialogResult::No => "exit",
                                        MessageDialogResult::Custom(t) if t == TO_TRAY => "tray",
                                        MessageDialogResult::Custom(t) if t == TO_EXIT => "exit",
                                        _ => return,
                                    };
                                    let _ = settings::update(&st.conn(), &serde_json::from_value(serde_json::json!({ "close_action": choice })).unwrap());
                                    if choice == "exit" {
                                        app.exit(0);
                                    } else {
                                        let _ = w3.hide();
                                        let _ = app.notification().builder().title("知识记忆仍在后台运行").body("点击托盘图标可重新打开；右键托盘图标选择\"退出\"可完全关闭。").show();
                                    }
                                });
                        }
                    }
                }
            });

            let open = MenuItem::with_id(app, "open", "打开知识记忆", true, None::<&str>)?;
            let review = MenuItem::with_id(app, "review", "开始复习", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &review, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().cloned().unwrap())
                .tooltip("知识记忆")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "open" => show_main(app),
                    "review" => {
                        show_main(app);
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.eval("location.href = '/review'");
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            start_reminders(handle, state);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("知识记忆启动失败");
}
