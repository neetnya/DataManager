use std::fmt;

pub type CoreResult<T> = Result<T, CoreError>;

/// 核心层统一错误类型，对外消息均为简洁中文。
#[derive(Debug)]
pub enum CoreError {
    Validation(String),
    Database(String),
    IncompatibleVersion(i32),
    Io(String),
    Config(String),
    Csv(String),
    WebDav(String),
    Cancelled,
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Validation(msg) => f.write_str(msg),
            Self::Database(msg) => write!(f, "数据库错误：{msg}"),
            Self::IncompatibleVersion(ver) => write!(
                f,
                "数据库版本不兼容（期望 user_version = 2，实际为 {ver}），请先使用 scripts/migrate_v1_to_v2.py 转换旧版数据。"
            ),
            Self::Io(msg) => write!(f, "文件读写失败：{msg}"),
            Self::Config(msg) => write!(f, "配置解析失败：{msg}"),
            Self::Csv(msg) => write!(f, "CSV 处理失败：{msg}"),
            Self::WebDav(msg) => write!(f, "WebDAV {msg}"),
            Self::Cancelled => f.write_str("操作已取消"),
        }
    }
}

impl std::error::Error for CoreError {}

impl From<rusqlite::Error> for CoreError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Database(err.to_string())
    }
}

impl From<std::io::Error> for CoreError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

impl From<serde_json::Error> for CoreError {
    fn from(err: serde_json::Error) -> Self {
        Self::Config(err.to_string())
    }
}
