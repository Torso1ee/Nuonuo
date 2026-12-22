//! SQLite 数据库。可以直接打开旧版（包括 Node.js 版）的 knowledge.db：缺少的表和列会在启动时补齐。

use rusqlite::Connection;
use std::path::Path;

const SCHEMA: &str = r#"
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS directories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER REFERENCES directories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_dir_parent ON directories(parent_id);

CREATE TABLE IF NOT EXISTS knowledge_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  directory_id INTEGER REFERENCES directories(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT 'general',
  content TEXT NOT NULL DEFAULT '',
  formula TEXT NOT NULL DEFAULT '',
  proof TEXT NOT NULL DEFAULT '',
  examples TEXT NOT NULL DEFAULT '',
  pitfalls TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  difficulty INTEGER NOT NULL DEFAULT 3,
  importance INTEGER NOT NULL DEFAULT 3,
  favorite INTEGER NOT NULL DEFAULT 0,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_kp_dir ON knowledge_points(directory_id);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, stem TEXT NOT NULL, solution TEXT NOT NULL,
  method TEXT NOT NULL, source TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS question_links (
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  kp_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  PRIMARY KEY(question_id,kp_id)
);
CREATE INDEX IF NOT EXISTS idx_question_kp ON question_links(kp_id);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL, answer TEXT NOT NULL, reason TEXT NOT NULL,
  mistakes TEXT NOT NULL, duration_seconds INTEGER NOT NULL,
  attempted_at TEXT NOT NULL, due_day TEXT
);
CREATE INDEX IF NOT EXISTS idx_attempt_question ON attempts(question_id,id);

CREATE TABLE IF NOT EXISTS training_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('method','claim')),
  title TEXT NOT NULL, cues TEXT NOT NULL, explanation TEXT NOT NULL,
  pitfalls TEXT NOT NULL, truth INTEGER, updated_at TEXT NOT NULL,
  UNIQUE(kind,title)
);
CREATE TABLE IF NOT EXISTS training_kps (
  item_id INTEGER NOT NULL REFERENCES training_items(id) ON DELETE CASCADE,
  kp_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  PRIMARY KEY(item_id,kp_id)
);
CREATE INDEX IF NOT EXISTS idx_training_kp ON training_kps(kp_id);
CREATE TABLE IF NOT EXISTS training_questions (
  item_id INTEGER NOT NULL REFERENCES training_items(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  PRIMARY KEY(item_id,question_id)
);
CREATE INDEX IF NOT EXISTS idx_training_question ON training_questions(question_id);
CREATE TABLE IF NOT EXISTS training_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER REFERENCES questions(id) ON DELETE CASCADE,
  claim_id INTEGER REFERENCES training_items(id) ON DELETE CASCADE,
  mode TEXT NOT NULL, prompt TEXT NOT NULL, response TEXT NOT NULL, reference TEXT NOT NULL,
  correct INTEGER NOT NULL, seconds INTEGER NOT NULL, created_at TEXT NOT NULL,
  CHECK((question_id IS NULL) != (claim_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_training_logs_q ON training_logs(question_id,id);
CREATE INDEX IF NOT EXISTS idx_training_logs_c ON training_logs(claim_id,id);

CREATE TABLE IF NOT EXISTS kp_tags (
  kp_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (kp_id, tag_id)
);
CREATE TABLE IF NOT EXISTS kp_links (
  from_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  PRIMARY KEY (from_id, to_id)
);

-- 知识图谱：自定义关系类型（内置类型定义在 graph.rs 中）
CREATE TABLE IF NOT EXISTS relation_types (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  inverse_label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  symmetric INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- 已确认的关系。对称关系与互逆类型的去重由 graph.rs 统一处理
CREATE TABLE IF NOT EXISTS kp_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  confidence REAL,
  provenance TEXT NOT NULL DEFAULT 'manual',
  created_by TEXT NOT NULL DEFAULT 'owner',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (source_id != target_id),
  UNIQUE (source_id, target_id, type)
);
CREATE INDEX IF NOT EXISTS idx_rel_target ON kp_relations(target_id);
-- 待确认的关系建议。被拒绝的建议会保留，避免重复提出
CREATE TABLE IF NOT EXISTS relation_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  confidence REAL,
  provenance TEXT NOT NULL DEFAULT 'ai',
  created_by TEXT NOT NULL DEFAULT 'owner',
  status TEXT NOT NULL DEFAULT 'pending',
  relation_id INTEGER REFERENCES kp_relations(id) ON DELETE SET NULL,
  reviewed_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (source_id != target_id)
);
CREATE INDEX IF NOT EXISTS idx_sug_source ON relation_suggestions(source_id);
CREATE INDEX IF NOT EXISTS idx_sug_target ON relation_suggestions(target_id);
CREATE INDEX IF NOT EXISTS idx_sug_status ON relation_suggestions(status);
-- 幂等键：重试同一请求时返回第一次的结果
CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor TEXT NOT NULL,
  key TEXT NOT NULL,
  request TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor, key)
);

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kp_id INTEGER NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'qa',
  prompt TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  suspended INTEGER NOT NULL DEFAULT 0,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_card_kp ON cards(kp_id);

CREATE TABLE IF NOT EXISTS card_states (
  card_id INTEGER PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  due TEXT NOT NULL,
  stability REAL NOT NULL DEFAULT 0,
  difficulty REAL NOT NULL DEFAULT 0,
  elapsed_days REAL NOT NULL DEFAULT 0,
  scheduled_days REAL NOT NULL DEFAULT 0,
  learning_steps INTEGER NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  state INTEGER NOT NULL DEFAULT 0,
  last_review TEXT
);
CREATE INDEX IF NOT EXISTS idx_state_due ON card_states(due);

CREATE TABLE IF NOT EXISTS review_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL,
  state INTEGER NOT NULL,
  due TEXT,
  stability REAL,
  difficulty REAL,
  elapsed_days REAL,
  last_elapsed_days REAL,
  scheduled_days REAL,
  learning_steps INTEGER,
  review_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'web'
);
CREATE INDEX IF NOT EXISTS idx_log_card ON review_logs(card_id);
CREATE INDEX IF NOT EXISTS idx_log_time ON review_logs(review_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'read',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
"#;

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let c = Connection::open(path)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch(SCHEMA)?;
    add_column(&c, "knowledge_points", "notes", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "cards", "hint", "TEXT NOT NULL DEFAULT ''")?;
    Ok(c)
}

/// 为旧数据库补充新增的列
fn add_column(c: &Connection, table: &str, column: &str, def: &str) -> rusqlite::Result<()> {
    let exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)", [table, column], |r| r.get(0))?;
    if !exists {
        c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {def}"))?;
    }
    Ok(())
}

/// 在事务中执行
pub fn tx<T>(c: &Connection, f: impl FnOnce() -> crate::util::R<T>) -> crate::util::R<T> {
    c.execute_batch("BEGIN")?;
    match f() {
        Ok(v) => {
            c.execute_batch("COMMIT")?;
            Ok(v)
        }
        Err(e) => {
            let _ = c.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}
