use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};
use url::Url;

use crate::csv_io::sanitize_filename;
use crate::db::{Database, SCHEMA_VERSION};
use crate::error::{CoreError, CoreResult};
use crate::models::LocalBackupInfo;
use crate::paths::AppPaths;

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];
const STALE_AGE: Duration = Duration::from_secs(3600);

pub fn remote_backup_file_name(prefix: &str) -> String {
    let mut safe = sanitize_filename(prefix);
    if safe.is_empty() || safe == "未命名" {
        safe = "DataManager".to_string();
    }
    let stamp = Local::now().format("%Y%m%d_%H%M%S");
    format!("{safe}_{stamp}.sqlite")
}

/// 从备份文件名（如 `DataManager_20261009_233045.sqlite`）解析本地时间毫秒戳。
pub fn parse_backup_timestamp_ms(file_name: &str) -> Option<i64> {
    let stem = Path::new(file_name).file_stem()?.to_str()?;
    let parts: Vec<&str> = stem.split('_').collect();
    if parts.len() < 2 {
        return None;
    }
    for i in (1..parts.len()).rev() {
        if parts[i - 1].len() == 8 && parts[i].len() == 6 {
            let combined = format!("{}_{}", parts[i - 1], parts[i]);
            if let Ok(naive) = NaiveDateTime::parse_from_str(&combined, "%Y%m%d_%H%M%S") {
                if let Some(dt) = Local.from_local_datetime(&naive).earliest() {
                    return Some(dt.timestamp_millis());
                }
            }
        }
    }
    None
}

fn allocate_unique_path(dir: &Path, prefix: &str) -> PathBuf {
    let mut safe = sanitize_filename(prefix);
    if safe.is_empty() {
        safe = "backup".to_string();
    }
    let now = Local::now();
    let candidate = dir.join(format!("{safe}_{}.sqlite", now.format("%Y%m%d_%H%M%S")));
    if !candidate.exists() {
        return candidate;
    }
    let ms = now.format("%Y%m%d_%H%M%S_%3f");
    let candidate = dir.join(format!("{safe}_{ms}.sqlite"));
    if !candidate.exists() {
        return candidate;
    }
    for seq in 1..10_000 {
        let c = dir.join(format!("{safe}_{ms}_{seq:02}.sqlite"));
        if !c.exists() {
            return c;
        }
    }
    dir.join(format!("{safe}_{}.sqlite", now.timestamp_nanos_opt().unwrap_or(0)))
}

pub fn create_local_backup(db: &Database, paths: &AppPaths, prefix: &str) -> CoreResult<LocalBackupInfo> {
    paths.ensure_created()?;
    let _ = clean_stale_partials(paths);
    let target = allocate_unique_path(&paths.backup_dir, prefix);
    db.backup_to(&target)?;
    file_to_backup_info(&target)
}

/// 通过独立只读连接执行在线备份，避免后台启动备份阻塞主连接锁。
pub fn create_local_backup_from_file(paths: &AppPaths, prefix: &str) -> CoreResult<LocalBackupInfo> {
    paths.ensure_created()?;
    let _ = clean_stale_partials(paths);
    let target = allocate_unique_path(&paths.backup_dir, prefix);
    let partial = PathBuf::from(format!("{}.partial", target.display()));
    let _ = fs::remove_file(&partial);

    let result = (|| -> CoreResult<()> {
        let ro = Connection::open_with_flags(
            &paths.database_file,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        ro.busy_timeout(Duration::from_millis(5000))?;
        let mut dest = Connection::open(&partial)?;
        {
            let backup = Backup::new(&ro, &mut dest)?;
            backup.run_to_completion(256, Duration::from_millis(5), None)?;
        }
        dest.execute_batch("PRAGMA journal_mode = DELETE;")?;
        Ok(())
    })();

    if let Err(err) = result {
        let _ = fs::remove_file(&partial);
        return Err(err);
    }
    if let Err(err) = fs::rename(&partial, &target) {
        let _ = fs::remove_file(&partial);
        return Err(err.into());
    }
    file_to_backup_info(&target)
}

pub fn stage_upload_snapshot(db: &Database, paths: &AppPaths) -> CoreResult<PathBuf> {
    fs::create_dir_all(&paths.restore_stage_dir)?;
    let snapshot = allocate_unique_path(&paths.restore_stage_dir, "upload_snapshot");
    db.backup_to(&snapshot)?;
    Ok(snapshot)
}

pub fn stage_download_path(paths: &AppPaths) -> CoreResult<PathBuf> {
    fs::create_dir_all(&paths.restore_stage_dir)?;
    Ok(allocate_unique_path(&paths.restore_stage_dir, "downloaded"))
}

pub fn clean_stale_partials(paths: &AppPaths) -> usize {
    let mut removed = 0;
    let now = SystemTime::now();
    for dir in [&paths.backup_dir, &paths.restore_stage_dir, &paths.data_dir] {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let is_stage_dir = dir == &paths.restore_stage_dir;
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            let removable = ext.eq_ignore_ascii_case("partial")
                || ext.eq_ignore_ascii_case("replace")
                || (is_stage_dir && ext.eq_ignore_ascii_case("sqlite"));
            if !removable {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let Ok(modified) = meta.modified() else {
                continue;
            };
            if now.duration_since(modified).unwrap_or_default() >= STALE_AGE
                && fs::remove_file(&path).is_ok()
            {
                removed += 1;
            }
        }
    }
    removed
}

pub fn list_local_backups(paths: &AppPaths) -> CoreResult<Vec<LocalBackupInfo>> {
    paths.ensure_created()?;
    let mut items = Vec::new();
    for entry in fs::read_dir(&paths.backup_dir)?.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_sqlite = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("sqlite"));
        if !is_sqlite {
            continue;
        }
        if let Ok(info) = file_to_backup_info(&path) {
            items.push(info);
        }
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
    Ok(items)
}

fn file_to_backup_info(path: &Path) -> CoreResult<LocalBackupInfo> {
    let meta = fs::metadata(path)?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
    let dt: DateTime<Local> = modified.into();
    Ok(LocalBackupInfo {
        file_name,
        path: path.to_string_lossy().into_owned(),
        size_bytes: meta.len(),
        modified_at: dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        timestamp_ms: dt.timestamp_millis(),
    })
}

/// 按保留份数清理本地备份（0 表示全部保留），优先保护最近最多 3 份 `before_restore_*.sqlite`。
pub fn prune_local_backups(paths: &AppPaths, keep_count: usize) -> CoreResult<usize> {
    if keep_count == 0 {
        return Ok(0);
    }
    let files = list_local_backups(paths)?;
    if files.len() <= keep_count {
        return Ok(0);
    }

    let mut keep = HashSet::new();
    if keep_count >= 2 {
        let max_protected = 3.min(keep_count - 1);
        let mut protected = 0;
        for f in &files {
            if protected >= max_protected {
                break;
            }
            if f.file_name.to_lowercase().starts_with("before_restore_") {
                keep.insert(f.path.clone());
                protected += 1;
            }
        }
    }
    for f in &files {
        if keep.len() >= keep_count {
            break;
        }
        keep.insert(f.path.clone());
    }

    let mut removed = 0;
    for f in &files {
        if !keep.contains(&f.path) && fs::remove_file(&f.path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

pub fn delete_local_backup(paths: &AppPaths, file_name: &str) -> CoreResult<()> {
    let target = resolve_backup_file(paths, file_name)?;
    fs::remove_file(target)?;
    Ok(())
}

pub fn resolve_backup_file(paths: &AppPaths, file_name: &str) -> CoreResult<PathBuf> {
    let base = Path::new(file_name)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| CoreError::Validation("无效的备份文件名。".to_string()))?;
    if base != file_name {
        return Err(CoreError::Validation("备份文件名不能包含路径分隔符。".to_string()));
    }
    let path = paths.backup_dir.join(base);
    if !path.is_file() {
        return Err(CoreError::Validation("找不到指定的备份文件。".to_string()));
    }
    Ok(path)
}

/// 校验备份文件是否为合法的 DataManager v2 SQLite 数据库（只读检查，不生成 sidecar）。
pub fn validate_v2_sqlite(path: &Path) -> CoreResult<()> {
    if !path.is_file() {
        return Err(CoreError::Validation("备份文件不存在。".to_string()));
    }
    if fs::metadata(path)?.len() < 100 {
        return Err(CoreError::Validation("文件过小，不是有效的 SQLite 数据库。".to_string()));
    }
    let mut header = [0u8; 16];
    File::open(path)?.read_exact(&mut header)?;
    if &header != SQLITE_MAGIC {
        return Err(CoreError::Validation("不是有效的 SQLite 数据库文件。".to_string()));
    }

    let uri_conn = fs::canonicalize(path)
        .ok()
        .and_then(|abs| {
            let mut u = Url::from_file_path(abs).ok()?;
            u.set_query(Some("immutable=1"));
            Some(u.to_string())
        })
        .and_then(|uri| {
            let c = Connection::open_with_flags(
                uri,
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_URI,
            )
            .ok()?;
            // 立即探测一次，确保 URI 真正可读（Windows 路径前缀等情况下回退普通只读打开）。
            c.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0)).ok()?;
            Some(c)
        });
    let conn = match uri_conn {
        Some(c) => c,
        None => Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?,
    };
    let qc: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if !qc.eq_ignore_ascii_case("ok") {
        return Err(CoreError::Validation(format!("数据库完整性检查未通过：{qc}")));
    }
    let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version != SCHEMA_VERSION {
        return Err(CoreError::IncompatibleVersion(version));
    }
    let meta_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('tables','columns','tags','row_tags','group_tags')",
        [],
        |r| r.get(0),
    )?;
    if meta_count < 5 {
        return Err(CoreError::Validation(
            "该 SQLite 文件缺少 DataManager v2 核心元数据表。".to_string(),
        ));
    }
    Ok(())
}

/// 用已校验的 sqlite 文件替换主库（调用方须先关闭所有数据库连接并在成功后重启进程）。
pub fn replace_database(source_sqlite: &Path, paths: &AppPaths) -> CoreResult<()> {
    validate_v2_sqlite(source_sqlite)?;
    paths.ensure_created()?;

    let dest = &paths.database_file;
    let tmp = PathBuf::from(format!("{}.replace", dest.display()));
    let _ = fs::remove_file(&tmp);
    if let Err(err) = fs::copy(source_sqlite, &tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    // 先清理旧库的 WAL/SHM 残留，再替换主库，避免替换成功后残留日志被套用到新库。
    for suffix in SIDECAR_SUFFIXES {
        let side = PathBuf::from(format!("{}{suffix}", dest.display()));
        if side.exists() {
            if let Err(e) = fs::remove_file(&side) {
                let _ = fs::remove_file(&tmp);
                return Err(CoreError::Io(format!(
                    "无法清理旧日志残留（{}）：{e}",
                    side.display()
                )));
            }
        }
    }
    if let Err(err) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}
