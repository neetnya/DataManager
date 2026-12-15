use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Local;

use crate::error::CoreResult;

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
static LOG_GATE: Mutex<()> = Mutex::new(());

/// 便携式数据目录布局（默认以可执行文件所在目录为根目录）。
#[derive(Debug, Clone)]
pub struct AppPaths {
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub backup_dir: PathBuf,
    pub restore_stage_dir: PathBuf,
    pub database_file: PathBuf,
    pub log_file: PathBuf,
    pub settings_file: PathBuf,
}

impl AppPaths {
    pub fn from_root(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let data_dir = root.join("Data");
        let backup_dir = root.join("Backup");
        let restore_stage_dir = data_dir.join("restore");
        let database_file = data_dir.join("data.sqlite");
        let log_file = data_dir.join("app.log");
        let settings_file = root.join("config.json");
        Self {
            root,
            data_dir,
            backup_dir,
            restore_stage_dir,
            database_file,
            log_file,
            settings_file,
        }
    }

    pub fn from_current_exe() -> CoreResult<Self> {
        let exe = std::env::current_exe()?;
        let root = exe
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Ok(Self::from_root(root))
    }

    pub fn ensure_created(&self) -> CoreResult<()> {
        fs::create_dir_all(&self.data_dir)?;
        fs::create_dir_all(&self.backup_dir)?;
        Ok(())
    }
}

/// 极简滚动文本日志（单文件上限 2 MB，超限轮转为 app.log.1）。
pub struct AppLog;

impl AppLog {
    pub fn info(log_path: &Path, message: &str) {
        Self::write(log_path, "INFO", message);
    }

    pub fn warn(log_path: &Path, message: &str) {
        Self::write(log_path, "WARN", message);
    }

    pub fn error(log_path: &Path, message: &str) {
        Self::write(log_path, "ERROR", message);
    }

    fn write(log_path: &Path, level: &str, message: &str) {
        let Ok(_guard) = LOG_GATE.lock() else {
            return;
        };
        if let Some(dir) = log_path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(meta) = fs::metadata(log_path) {
            if meta.len() >= MAX_LOG_BYTES {
                let rotated = PathBuf::from(format!("{}.1", log_path.display()));
                let _ = fs::remove_file(&rotated);
                let _ = fs::rename(log_path, rotated);
            }
        }
        let stamp = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
            let _ = writeln!(file, "[{stamp}] [{level}] {message}");
        }
    }
}
