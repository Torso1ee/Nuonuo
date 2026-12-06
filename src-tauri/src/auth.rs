//! 开放接口的访问令牌、权限与操作日志

use crate::util::*;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const SCOPES: &[(&str, &str)] = &[
    ("read", "读取知识库、目录、知识图谱、掌握度和复习任务"),
    ("write", "创建和修改知识点、目录、关系，处理关系建议，提交复习结果"),
    ("delete", "删除知识点、目录、卡片和关系"),
];

pub fn scope_desc(s: &str) -> &'static str {
    SCOPES.iter().find(|(k, _)| *k == s).map(|(_, d)| *d).unwrap_or("")
}

pub fn scopes_json() -> Value {
    Value::Object(SCOPES.iter().map(|(k, d)| (k.to_string(), json!(d))).collect())
}

fn hash(t: &str) -> String {
    hex::encode(Sha256::digest(t.as_bytes()))
}

#[derive(Clone, Debug)]
pub struct Actor {
    pub kind: ActorKind,
    pub name: String,
    pub scopes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ActorKind {
    Owner,
    Token,
}

impl Actor {
    pub fn owner() -> Self {
        Actor { kind: ActorKind::Owner, name: "owner".into(), scopes: SCOPES.iter().map(|(k, _)| k.to_string()).collect() }
    }
    pub fn has(&self, s: &str) -> bool {
        self.scopes.iter().any(|x| x == s)
    }
    pub fn require(&self, s: &str) -> R<()> {
        if self.has(s) {
            Ok(())
        } else {
            Err(ApiError::forbidden(format!("权限不足：此操作需要\"{s}\"权限（{}）", scope_desc(s))))
        }
    }
    pub fn owner_only(&self) -> R<()> {
        if self.kind == ActorKind::Owner { Ok(()) } else { Err(ApiError::forbidden("此操作仅允许在本机应用界面中进行")) }
    }
    pub fn is_token(&self) -> bool {
        self.kind == ActorKind::Token
    }
}

pub fn verify_token(c: &Connection, token: &str) -> R<Option<Actor>> {
    let row: Option<(i64, String, String)> = c
        .query_row("SELECT id, name, scopes FROM api_tokens WHERE token_hash = ?1 AND revoked = 0", [hash(token)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    Ok(match row {
        Some((id, name, scopes)) => {
            c.execute("UPDATE api_tokens SET last_used_at = ?1 WHERE id = ?2", params![now_iso(), id])?;
            Some(Actor { kind: ActorKind::Token, name: format!("token:{name}"), scopes: scopes.split(',').map(|s| s.to_string()).collect() })
        }
        None => None,
    })
}

pub fn create_token(c: &Connection, name: &str, scopes: &[String]) -> R<Value> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::bad("令牌名称不能为空"));
    }
    let mut valid: Vec<String> = vec![];
    for s in scopes {
        if SCOPES.iter().any(|(k, _)| k == s) && !valid.contains(s) {
            valid.push(s.clone());
        }
    }
    if valid.is_empty() {
        return Err(ApiError::bad("至少选择一个权限"));
    }
    let token = format!("kb_{}", random_hex(24));
    c.execute("INSERT INTO api_tokens(name, token_hash, prefix, scopes) VALUES(?1, ?2, ?3, ?4)", params![name, hash(&token), &token[..10], valid.join(",")])?;
    let id = c.last_insert_rowid();
    audit(c, "owner", "token.create", Some(&format!("token:{id}")), Some(&json!({ "name": name, "scopes": valid })))?;
    Ok(json!({ "id": id, "name": name, "scopes": valid, "token": token }))
}

pub fn list_tokens(c: &Connection) -> R<Vec<Value>> {
    let mut rows = query_json(c, "SELECT id, name, prefix, scopes, created_at, last_used_at, revoked FROM api_tokens ORDER BY id DESC", [])?;
    for r in rows.iter_mut() {
        r["scopes"] = json!(r.s("scopes").split(',').collect::<Vec<_>>());
        r["revoked"] = json!(r.i("revoked") != 0);
    }
    Ok(rows)
}

pub fn revoke_token(c: &Connection, id: i64) -> R<Value> {
    c.execute("UPDATE api_tokens SET revoked = 1 WHERE id = ?1", [id])?;
    audit(c, "owner", "token.revoke", Some(&format!("token:{id}")), None)?;
    Ok(json!({ "revoked": id }))
}

pub fn audit(c: &Connection, actor: &str, action: &str, target: Option<&str>, detail: Option<&Value>) -> R<()> {
    let d = detail.map(|d| truncate_chars(&d.to_string(), 4000));
    c.execute("INSERT INTO audit_log(actor, action, target, detail) VALUES(?1, ?2, ?3, ?4)", params![actor, action, target, d])?;
    Ok(())
}

pub fn list_audit(c: &Connection, limit: i64, actor: Option<&str>) -> R<Vec<Value>> {
    let mut rows = match actor {
        Some(a) => query_json(c, "SELECT * FROM audit_log WHERE actor = ?1 ORDER BY id DESC LIMIT ?2", params![a, limit])?,
        None => query_json(c, "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?1", [limit])?,
    };
    for r in rows.iter_mut() {
        let d = r.s("detail");
        r["detail"] = if d.is_empty() { Value::Null } else { serde_json::from_str(&d).unwrap_or(Value::String(d)) };
    }
    Ok(rows)
}

pub const LOCAL_TOKEN_NAME: &str = "本机 AI 工具（自动）";

/// 准备本机自动连接令牌（读取 + 写入权限，不含删除）：
/// 令牌文件存在且仍有效时沿用，否则生成新令牌。enabled=false 时撤销并删除令牌文件。
pub fn ensure_local_token(c: &Connection, dir: &std::path::Path, enabled: bool) -> R<Option<String>> {
    let existing = crate::paths::read_token(dir);
    if !enabled {
        if let Some(t) = existing {
            c.execute("UPDATE api_tokens SET revoked = 1 WHERE token_hash = ?1", [hash(&t)])?;
        }
        crate::paths::remove_token(dir);
        return Ok(None);
    }
    if let Some(t) = existing {
        let valid: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM api_tokens WHERE token_hash = ?1 AND revoked = 0)", [hash(&t)], |r| r.get(0))?;
        if valid {
            return Ok(Some(t));
        }
    }
    let token = format!("kb_{}", random_hex(24));
    c.execute("INSERT INTO api_tokens(name, token_hash, prefix, scopes) VALUES(?1, ?2, ?3, 'read,write')", params![LOCAL_TOKEN_NAME, hash(&token), &token[..10]])?;
    crate::paths::write_token(dir, &token).map_err(|e| ApiError::internal(format!("无法写入本机连接令牌：{e}")))?;
    Ok(Some(token))
}

/// 撤销的令牌如果是本机自动令牌，返回 true
pub fn is_local_token(c: &Connection, id: i64) -> R<bool> {
    Ok(c.query_row("SELECT name = ?1 FROM api_tokens WHERE id = ?2", params![LOCAL_TOKEN_NAME, id], |r| r.get::<_, bool>(0)).optional()?.unwrap_or(false))
}

/// 常量时间比较，避免时序攻击
pub fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
