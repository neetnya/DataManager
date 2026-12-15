use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};

pub const CONFIG_VERSION: u32 = 2;

/// v2 本地配置（config.json），与 scripts/migrate_v1_to_v2.py 输出一一对应。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppConfig {
    pub version: u32,
    pub webdav: WebDavConfig,
    pub backup: BackupConfig,
    pub grid: GridConfig,
    pub window: WindowConfig,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            webdav: WebDavConfig::default(),
            backup: BackupConfig::default(),
            grid: GridConfig::default(),
            window: WindowConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct WebDavConfig {
    pub url: String,
    pub user: String,
    pub password: String,
    pub directory: String,
    pub file_name_prefix: String,
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            url: String::new(),
            user: String::new(),
            password: String::new(),
            directory: String::new(),
            file_name_prefix: "DataManager".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct BackupConfig {
    /// 本地备份保留份数，0 表示保留全部。
    pub keep_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct GridConfig {
    pub font_family: String,
    pub font_size: f64,
    pub font_bold: bool,
    pub font_italic: bool,
    pub row_height: f64,
    pub show_lines: bool,
    /// 分组列多值分隔符号（默认 "/"，实际匹配时前后各补一个空格；空串表示不拆分）。
    pub group_separator: String,
    /// UI 主题："light" | "dark"。
    pub theme: String,
}

impl Default for GridConfig {
    fn default() -> Self {
        Self {
            font_family: "Microsoft YaHei UI".to_string(),
            font_size: 13.0,
            font_bold: false,
            font_italic: false,
            row_height: 30.0,
            show_lines: true,
            group_separator: "/".to_string(),
            theme: "light".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct WindowConfig {
    pub width: f64,
    pub height: f64,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            width: 1180.0,
            height: 720.0,
        }
    }
}

impl AppConfig {
    pub fn load(path: &Path) -> CoreResult<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(path)?;
        let trimmed = raw.trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            return Ok(Self::default());
        }
        let val: serde_json::Value = serde_json::from_str(trimmed)?;
        let ver = val.get("version").and_then(|v| v.as_u64());
        if ver != Some(CONFIG_VERSION as u64) {
            return Err(CoreError::Config(
                "config.json 不是 v2 格式，请先运行 scripts/migrate_v1_to_v2.py 转换旧版配置。"
                    .to_string(),
            ));
        }
        let mut cfg: Self = serde_json::from_value(val)?;
        cfg.sanitize();
        Ok(cfg)
    }

    pub fn save(&self, path: &Path) -> CoreResult<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut copy = self.clone();
        copy.sanitize();
        copy.version = CONFIG_VERSION;

        let json = serde_json::to_string_pretty(&copy)?;
        let tmp = PathBuf::from(format!("{}.tmp", path.display()));
        if let Err(err) = fs::write(&tmp, format!("{json}\n")) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&tmp, path) {
            // Windows 上若目标存在，std::fs::rename 会调用 MoveFileExW(MOVEFILE_REPLACE_EXISTING)
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        Ok(())
    }

    pub fn sanitize(&mut self) {
        if self.webdav.file_name_prefix.trim().is_empty() {
            self.webdav.file_name_prefix = "DataManager".to_string();
        }
        if !self.grid.font_size.is_finite() || self.grid.font_size < 9.0 {
            self.grid.font_size = 13.0;
        }
        self.grid.font_size = self.grid.font_size.min(36.0);
        if !self.grid.row_height.is_finite() || self.grid.row_height < 20.0 {
            self.grid.row_height = 30.0;
        }
        self.grid.row_height = self.grid.row_height.min(96.0);
        if !self.window.width.is_finite() || self.window.width < 480.0 {
            self.window.width = 1180.0;
        }
        if !self.window.height.is_finite() || self.window.height < 360.0 {
            self.window.height = 720.0;
        }
        if !matches!(self.grid.theme.as_str(), "light" | "dark") {
            self.grid.theme = "light".to_string();
        }
    }

    pub fn effective_group_separator(&self) -> String {
        effective_group_separator(&self.grid.group_separator)
    }
}

/// 将配置里的分隔符号前后各补一个空格；空串或纯空白表示不拆分。
pub fn effective_group_separator(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!(" {trimmed} ")
    }
}

/// 拆分分组列单元格文本：去重、去首尾空白、过滤空段。
pub fn split_group_values(cell: &str, eff_sep: &str) -> Vec<String> {
    if cell.is_empty() {
        return Vec::new();
    }
    if eff_sep.is_empty() {
        let t = cell.trim();
        return if t.is_empty() {
            Vec::new()
        } else {
            vec![t.to_string()]
        };
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for part in cell.split(eff_sep) {
        let t = part.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    out
}
