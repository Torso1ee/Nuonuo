//! 一键连接 AI 工具：自动写入 Codex / Claude Desktop / Cursor / Claude Code 的 MCP 配置。
//! 配置只包含命令本身（nuonuo.exe --mcp）；令牌与端口由 --mcp 模式自动读取。
//! 修改已有配置文件前会先备份为 *.bak。

use crate::paths::home_dir;
use crate::util::{ApiError, R};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const SERVER_NAME: &str = "knowledge-base";

pub struct Client {
    pub id: &'static str,
    pub name: &'static str,
}

pub const CLIENTS: &[Client] = &[
    Client { id: "codex", name: "Codex" },
    Client { id: "claude_code", name: "Claude Code" },
    Client { id: "claude_desktop", name: "Claude Desktop" },
    Client { id: "cursor", name: "Cursor" },
];

pub fn exe() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default()
}

fn codex_path() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME").map(PathBuf::from).or_else(|| home_dir().map(|h| h.join(".codex"))).map(|d| d.join("config.toml"))
}

fn claude_desktop_path() -> Option<PathBuf> {
    if cfg!(windows) {
        // 微软商店版 Claude 使用打包目录
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            if let Ok(entries) = std::fs::read_dir(PathBuf::from(local).join("Packages")) {
                for e in entries.flatten() {
                    if e.file_name().to_string_lossy().starts_with("Claude_") {
                        let p = e.path().join("LocalCache/Roaming/Claude");
                        if p.exists() {
                            return Some(p.join("claude_desktop_config.json"));
                        }
                    }
                }
            }
        }
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("Claude").join("claude_desktop_config.json"))
    } else if cfg!(target_os = "macos") {
        home_dir().map(|h| h.join("Library/Application Support/Claude/claude_desktop_config.json"))
    } else {
        home_dir().map(|h| h.join(".config/Claude/claude_desktop_config.json"))
    }
}

fn cursor_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".cursor").join("mcp.json"))
}

fn config_path(id: &str) -> Option<PathBuf> {
    match id {
        "codex" => codex_path(),
        "claude_desktop" => claude_desktop_path(),
        "cursor" => cursor_path(),
        _ => None,
    }
}

fn backup(p: &Path) -> R<()> {
    if p.exists() {
        std::fs::copy(p, p.with_extension(format!("{}.bak", p.extension().and_then(|e| e.to_str()).unwrap_or("")).trim_start_matches('.')))?;
    }
    Ok(())
}

// ---------------------------------------------------------------- Codex（TOML）

fn toml_str(s: &str) -> String {
    if !s.contains('\'') && !s.contains('\n') {
        format!("'{s}'")
    } else {
        serde_json::to_string(s).unwrap()
    }
}

fn is_our_header(line: &str) -> bool {
    let t = line.trim().replace(' ', "");
    ["[mcp_servers.knowledge-base", "[mcp_servers.\"knowledge-base\"", "[mcp_servers.'knowledge-base'"]
        .iter()
        .any(|p| t.starts_with(p) && matches!(t[p.len()..].chars().next(), Some(']') | Some('.')))
}

/// 删除已有的 [mcp_servers.knowledge-base]（含其子表），返回 (新内容, 是否找到)
fn toml_remove(text: &str) -> (String, bool) {
    let mut out = vec![];
    let mut skipping = false;
    let mut found = false;
    for line in text.lines() {
        let t = line.trim_start();
        if t.starts_with('[') {
            skipping = is_our_header(line);
            found |= skipping;
        }
        if !skipping {
            out.push(line);
        }
    }
    let mut s = out.join("\n");
    while s.ends_with("\n\n") {
        s.pop();
    }
    (s, found)
}

fn toml_contains_exe(text: &str, exe: &str) -> bool {
    let mut inside = false;
    for line in text.lines() {
        if line.trim_start().starts_with('[') {
            inside = is_our_header(line);
        } else if inside && line.trim_start().starts_with("command") && line.contains(&exe.replace('\\', "\\\\")) | line.contains(exe) {
            return true;
        }
    }
    false
}

fn codex_connect(p: &Path, exe: &str) -> R<()> {
    let old = std::fs::read_to_string(p).unwrap_or_default();
    let (mut s, _) = toml_remove(&old);
    if !s.is_empty() && !s.ends_with('\n') {
        s.push('\n');
    }
    if !s.is_empty() {
        s.push('\n');
    }
    s.push_str(&format!("# 知识记忆（由知识记忆应用自动添加）\n[mcp_servers.{SERVER_NAME}]\ncommand = {}\nargs = [\"--mcp\"]\n", toml_str(exe)));
    write_config(p, &s)
}

fn codex_disconnect(p: &Path) -> R<()> {
    let old = std::fs::read_to_string(p).unwrap_or_default();
    let (s, found) = toml_remove(&old.replace("# 知识记忆（由知识记忆应用自动添加）\n", ""));
    if found {
        write_config(p, &format!("{s}\n"))?;
    }
    Ok(())
}

// ---------------------------------------------------------------- JSON 配置（Claude Desktop / Cursor）

fn read_json(p: &Path) -> R<Map<String, Value>> {
    match std::fs::read_to_string(p) {
        Ok(s) if !s.trim().is_empty() => serde_json::from_str::<Value>(&s)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .ok_or_else(|| ApiError::bad(format!("配置文件不是有效的 JSON，为避免损坏未做修改：{}", p.display()))),
        _ => Ok(Map::new()),
    }
}

fn json_connect(p: &Path, exe: &str) -> R<()> {
    let mut root = read_json(p)?;
    let servers = root.entry("mcpServers").or_insert_with(|| json!({}));
    if !servers.is_object() {
        *servers = json!({});
    }
    servers[SERVER_NAME] = json!({ "command": exe, "args": ["--mcp"] });
    write_config(p, &serde_json::to_string_pretty(&Value::Object(root)).unwrap())
}

fn json_disconnect(p: &Path) -> R<()> {
    let mut root = read_json(p)?;
    if let Some(s) = root.get_mut("mcpServers").and_then(|s| s.as_object_mut()) {
        if s.remove(SERVER_NAME).is_some() {
            write_config(p, &serde_json::to_string_pretty(&Value::Object(root)).unwrap())?;
        }
    }
    Ok(())
}

fn write_config(p: &Path, content: &str) -> R<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    backup(p)?;
    std::fs::write(p, content)?;
    Ok(())
}

// ---------------------------------------------------------------- Claude Code（通过 claude 命令行）

fn claude_cmd(args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut c = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg("claude");
        c
    } else {
        Command::new("claude")
    };
    c.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c.output()
}

fn claude_code_installed() -> bool {
    claude_cmd(&["--version"]).map(|o| o.status.success()).unwrap_or(false)
}

fn claude_code_status(exe: &str) -> (bool, bool) {
    match claude_cmd(&["mcp", "get", SERVER_NAME]) {
        Ok(o) if o.status.success() => {
            let out = String::from_utf8_lossy(&o.stdout);
            (true, out.contains(exe))
        }
        _ => (false, false),
    }
}

// ---------------------------------------------------------------- 对外接口

pub fn status() -> Vec<Value> {
    let exe = exe();
    CLIENTS
        .iter()
        .map(|c| {
            let (installed, configured, current, path) = if c.id == "claude_code" {
                let installed = claude_code_installed();
                let (configured, current) = if installed { claude_code_status(&exe) } else { (false, false) };
                (installed, configured, current, None)
            } else {
                let p = config_path(c.id);
                let installed = p.as_ref().and_then(|p| p.parent()).map(|d| d.exists()).unwrap_or(false);
                let text = p.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
                let (configured, current) = if c.id == "codex" {
                    (toml_remove(&text).1, toml_contains_exe(&text, &exe))
                } else {
                    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    let entry = &v["mcpServers"][SERVER_NAME];
                    (!entry.is_null(), entry["command"].as_str() == Some(exe.as_str()))
                };
                (installed, configured, current, p.map(|p| p.to_string_lossy().to_string()))
            };
            json!({ "id": c.id, "name": c.name, "installed": installed, "configured": configured, "current": current, "config_path": path })
        })
        .collect()
}

pub fn connect(id: &str) -> R<Value> {
    let exe = exe();
    match id {
        "codex" => codex_connect(&codex_path().ok_or_else(|| ApiError::bad("找不到用户目录"))?, &exe)?,
        "claude_desktop" | "cursor" => json_connect(&config_path(id).ok_or_else(|| ApiError::bad("找不到用户目录"))?, &exe)?,
        "claude_code" => {
            if !claude_code_installed() {
                return Err(ApiError::bad("没有找到 claude 命令，请先安装 Claude Code"));
            }
            let _ = claude_cmd(&["mcp", "remove", SERVER_NAME, "--scope", "user"]);
            let o = claude_cmd(&["mcp", "add", "--scope", "user", SERVER_NAME, "--", &exe, "--mcp"])?;
            if !o.status.success() {
                return Err(ApiError::internal(format!("claude mcp add 失败：{}", String::from_utf8_lossy(&o.stderr).trim())));
            }
        }
        _ => return Err(ApiError::bad("未知的 AI 工具")),
    }
    Ok(json!({ "connected": id }))
}

pub fn disconnect(id: &str) -> R<Value> {
    match id {
        "codex" => codex_disconnect(&codex_path().ok_or_else(|| ApiError::bad("找不到用户目录"))?)?,
        "claude_desktop" | "cursor" => json_disconnect(&config_path(id).ok_or_else(|| ApiError::bad("找不到用户目录"))?)?,
        "claude_code" => {
            let _ = claude_cmd(&["mcp", "remove", SERVER_NAME, "--scope", "user"]);
        }
        _ => return Err(ApiError::bad("未知的 AI 工具")),
    }
    Ok(json!({ "disconnected": id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toml_upsert_and_remove_keeps_other_sections() {
        let original = "model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"x\"\n\n[mcp_servers.knowledge-base]\ncommand = 'old.exe'\nargs = [\"--mcp\"]\n\n[mcp_servers.knowledge-base.env]\nKB_API_TOKEN = \"kb_1\"\n\n[profiles.fast]\nmodel = \"y\"\n";
        let (removed, found) = toml_remove(original);
        assert!(found);
        assert!(!removed.contains("knowledge-base"));
        assert!(removed.contains("[mcp_servers.other]") && removed.contains("[profiles.fast]"));
        let dir = std::env::temp_dir().join(format!("kb-codex-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("config.toml");
        std::fs::write(&p, original).unwrap();
        codex_connect(&p, r"C:\Apps\Nuonuo\nuonuo.exe").unwrap();
        let s = std::fs::read_to_string(&p).unwrap();
        assert_eq!(s.matches("[mcp_servers.knowledge-base]").count(), 1);
        assert!(s.contains(r"command = 'C:\Apps\Nuonuo\nuonuo.exe'"));
        assert!(!s.contains("old.exe") && !s.contains("kb_1"));
        assert!(s.contains("[profiles.fast]"));
        assert!(toml_contains_exe(&s, r"C:\Apps\Nuonuo\nuonuo.exe"));
        assert!(p.with_extension("toml.bak").exists());
        codex_disconnect(&p).unwrap();
        assert!(!std::fs::read_to_string(&p).unwrap().contains("knowledge-base"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn json_upsert_keeps_other_servers() {
        let dir = std::env::temp_dir().join(format!("kb-json-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("mcp.json");
        std::fs::write(&p, r#"{"mcpServers":{"other":{"command":"x"}},"theme":"dark"}"#).unwrap();
        json_connect(&p, "nuonuo.exe").unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["knowledge-base"]["args"][0], "--mcp");
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["theme"], "dark");
        json_disconnect(&p).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert!(v["mcpServers"]["knowledge-base"].is_null());
        std::fs::write(&p, "{ broken").unwrap();
        assert!(json_connect(&p, "x").is_err(), "损坏的配置文件不应被覆盖");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
