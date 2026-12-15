use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};

use crate::error::{CoreError, CoreResult};

pub const SCHEMA_VERSION: i32 = 2;
static SAVEPOINT_SEQ: AtomicU64 = AtomicU64::new(1);

pub const V2_SCHEMA_SQL: &str = r#"
PRAGMA foreign_keys = ON;

BEGIN IMMEDIATE;

CREATE TABLE tables (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    sort_order   INTEGER NOT NULL CHECK (sort_order >= 0),
    created_at   TEXT    NOT NULL,
    next_col_seq INTEGER NOT NULL CHECK (next_col_seq >= 0)
);

CREATE TABLE columns (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    table_id    INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    ordinal     INTEGER NOT NULL CHECK (ordinal >= 0),
    col_name    TEXT    NOT NULL,
    is_quick    INTEGER NOT NULL DEFAULT 0 CHECK (is_quick IN (0, 1)),
    is_queried  INTEGER NOT NULL DEFAULT 0 CHECK (is_queried IN (0, 1)),
    is_unique   INTEGER NOT NULL DEFAULT 0 CHECK (is_unique IN (0, 1)),
    is_group    INTEGER NOT NULL DEFAULT 0 CHECK (is_group IN (0, 1)),
    is_sort     INTEGER NOT NULL DEFAULT 0 CHECK (is_sort IN (0, 1)),
    is_url      INTEGER NOT NULL DEFAULT 0 CHECK (is_url IN (0, 1)),
    sort_desc   INTEGER NOT NULL DEFAULT 0 CHECK (sort_desc IN (0, 1)),
    sort_prio   INTEGER NOT NULL DEFAULT 0,
    width_ratio REAL    CHECK (width_ratio IS NULL OR (width_ratio > 0.0 AND width_ratio <= 1.0)),
    UNIQUE (table_id, col_name)
);

CREATE INDEX ix_columns_table_ordinal ON columns(table_id, ordinal);
CREATE UNIQUE INDEX ux_columns_quick   ON columns(table_id) WHERE is_quick = 1;
CREATE UNIQUE INDEX ux_columns_queried ON columns(table_id) WHERE is_queried = 1;

CREATE TABLE tags (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    name     TEXT    NOT NULL CHECK (length(trim(name)) > 0),
    UNIQUE (table_id, name)
);

CREATE TABLE row_tags (
    table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    tag_id   INTEGER NOT NULL REFERENCES tags(id)   ON DELETE CASCADE,
    row_id   INTEGER NOT NULL,
    PRIMARY KEY (tag_id, row_id)
);

CREATE INDEX ix_row_tags_table_row ON row_tags(table_id, row_id);

CREATE TABLE group_tags (
    table_id    INTEGER NOT NULL REFERENCES tables(id)  ON DELETE CASCADE,
    tag_id      INTEGER NOT NULL REFERENCES tags(id)    ON DELETE CASCADE,
    column_id   INTEGER NOT NULL REFERENCES columns(id) ON DELETE CASCADE,
    group_value TEXT    NOT NULL CHECK (length(trim(group_value)) > 0),
    PRIMARY KEY (tag_id, column_id, group_value)
);

CREATE INDEX ix_group_tags_table_col ON group_tags(table_id, column_id);

PRAGMA user_version = 2;
COMMIT;
"#;

/// SQLite v2 连接封装，支持可嵌套 savepoint、设置面板会话事务及防自锁在线快照。
pub struct Database {
    path: PathBuf,
    conn: Connection,
    in_settings_tx: bool,
}

impl Database {
    pub fn open(path: impl Into<PathBuf>) -> CoreResult<Self> {
        let path = path.into();
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(&path)?;
        conn.busy_timeout(Duration::from_millis(8000))?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        )?;

        let user_version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let has_any_table: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;

        if user_version == 0 && has_any_table == 0 {
            if let Err(err) = conn.execute_batch(V2_SCHEMA_SQL) {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(err.into());
            }
        } else if user_version != SCHEMA_VERSION {
            return Err(CoreError::IncompatibleVersion(user_version));
        } else {
            let core_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('tables','columns','tags','row_tags','group_tags')",
                [],
                |r| r.get(0),
            )?;
            if core_count < 5 {
                return Err(CoreError::Database(
                    "数据库缺少 v2 核心元数据表，文件可能已损坏。".to_string(),
                ));
            }
        }

        Ok(Self {
            path,
            conn,
            in_settings_tx: false,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn has_open_transaction(&self) -> bool {
        self.in_settings_tx || !self.conn.is_autocommit()
    }

    /// 打开设置面板时启动外层写事务；若用户取消则整批回滚。
    pub fn begin_settings_tx(&mut self) -> CoreResult<()> {
        if self.in_settings_tx {
            return Ok(());
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        self.in_settings_tx = true;
        Ok(())
    }

    pub fn commit_settings_tx(&mut self) -> CoreResult<()> {
        if !self.in_settings_tx {
            return Ok(());
        }
        let res = self.conn.execute_batch("COMMIT");
        if res.is_ok() || self.conn.is_autocommit() {
            self.in_settings_tx = false;
        }
        res?;
        Ok(())
    }

    pub fn rollback_settings_tx(&mut self) -> CoreResult<()> {
        if !self.in_settings_tx {
            return Ok(());
        }
        let res = self.conn.execute_batch("ROLLBACK");
        if res.is_ok() || self.conn.is_autocommit() {
            self.in_settings_tx = false;
        }
        res?;
        Ok(())
    }

    /// 在 savepoint 内执行闭包，无论外层是否处于设置事务中均可安全原子提交/回滚。
    pub fn with_savepoint<T, F>(&self, f: F) -> CoreResult<T>
    where
        F: FnOnce(&Connection) -> CoreResult<T>,
    {
        let name = format!("sp_{}", SAVEPOINT_SEQ.fetch_add(1, Ordering::Relaxed));
        self.conn.execute_batch(&format!("SAVEPOINT {name}"))?;
        match f(&self.conn) {
            Ok(val) => {
                if let Err(err) = self
                    .conn
                    .execute_batch(&format!("RELEASE SAVEPOINT {name}"))
                {
                    let _ = self.conn.execute_batch(&format!(
                        "ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name}"
                    ));
                    return Err(err.into());
                }
                Ok(val)
            }
            Err(err) => {
                let _ = self
                    .conn
                    .execute_batch(&format!("ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name}"));
                Err(err)
            }
        }
    }

    /// 在线一致性快照：先写入 `<target>.partial`，成功后原子替换。
    /// 若当前连接挂有未提交事务（如设置面板打开期间），另开只读连接备份已提交状态，避免自锁 SQLITE_BUSY。
    pub fn backup_to(&self, target: &Path) -> CoreResult<()> {
        if let Some(dir) = target.parent() {
            fs::create_dir_all(dir)?;
        }
        let partial = PathBuf::from(format!("{}.partial", target.display()));
        let _ = fs::remove_file(&partial);

        let result = (|| -> CoreResult<()> {
            let mut dest = Connection::open(&partial)?;
            if self.has_open_transaction() {
                let ro = Connection::open_with_flags(
                    &self.path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?;
                ro.busy_timeout(Duration::from_millis(5000))?;
                let backup = Backup::new(&ro, &mut dest)?;
                backup.run_to_completion(256, Duration::from_millis(5), None)?;
            } else {
                let backup = Backup::new(&self.conn, &mut dest)?;
                backup.run_to_completion(256, Duration::from_millis(5), None)?;
            }
            dest.execute_batch("PRAGMA journal_mode = DELETE;")?;
            Ok(())
        })();

        if let Err(err) = result {
            let _ = fs::remove_file(&partial);
            return Err(err);
        }

        if let Err(err) = fs::rename(&partial, target) {
            let _ = fs::remove_file(&partial);
            return Err(err.into());
        }
        Ok(())
    }
}

pub fn quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn sql_literal(val: &str) -> String {
    format!("'{}'", val.replace('\'', "''"))
}

/// 转义 LIKE 通配符 `%` `_` `\`，配合 `ESCAPE '\'` 使用。
pub fn escape_like(val: &str) -> String {
    let mut out = String::with_capacity(val.len() + 8);
    for ch in val.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

pub fn physical_table_name(table_id: i64) -> String {
    format!("t_{table_id}")
}
