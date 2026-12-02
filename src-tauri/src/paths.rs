//! 应用数据位置与"本机连接"信息。
//! 桌面应用启动时把当前端口写入 runtime.json，并为本机 AI 工具准备一个自动连接令牌（mcp-token），
//! 这样 MCP 配置只需要一行命令（nuonuo.exe --mcp），用户无需复制令牌和地址。

use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub const IDENTIFIER: &str = "com.nuonuo.knowledge";
pub const RUNTIME_FILE: &str = "runtime.json";
pub const TOKEN_FILE: &str = "mcp-token";

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// 与 Tauri 的 app_data_dir 一致：Windows 为 %APPDATA%\com.nuonuo.knowledge
fn app_data_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join(IDENTIFIER))
    } else if cfg!(target_os = "macos") {
        home_dir().map(|h| h.join("Library/Application Support").join(IDENTIFIER))
    } else {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| home_dir().map(|h| h.join(".local/share"))).map(|p| p.join(IDENTIFIER))
    }
}

/// 数据目录：环境变量 KB_DATA_DIR 优先
pub fn data_dir() -> PathBuf {
    std::env::var_os("KB_DATA_DIR").map(PathBuf::from).or_else(|| app_data_dir().map(|d| d.join("data"))).unwrap_or_else(|| PathBuf::from("data"))
}

pub fn write_runtime(dir: &Path, port: u16) {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let _ = std::fs::write(dir.join(RUNTIME_FILE), json!({ "port": port, "pid": std::process::id(), "exe": exe }).to_string());
}

pub fn read_runtime_port(dir: &Path) -> Option<u16> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(RUNTIME_FILE)).ok()?).ok()?;
    v["port"].as_u64().map(|p| p as u16)
}

pub fn read_token(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join(TOKEN_FILE)).ok().map(|s| s.trim().to_string()).filter(|s| s.starts_with("kb_"))
}

pub fn write_token(dir: &Path, token: &str) -> std::io::Result<()> {
    std::fs::write(dir.join(TOKEN_FILE), token)
}

pub fn remove_token(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(TOKEN_FILE));
}
