use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableMeta {
    pub id: i64,
    pub name: String,
    pub sort_order: i64,
    pub created_at: String,
    pub next_col_seq: i64,
    pub columns: Vec<ColumnMeta>,
}

impl TableMeta {
    pub fn physical_name(&self) -> String {
        format!("t_{}", self.id)
    }

    pub fn quick_column(&self) -> Option<&ColumnMeta> {
        self.columns.iter().find(|c| c.is_quick)
    }

    pub fn queried_column(&self) -> Option<&ColumnMeta> {
        self.columns.iter().find(|c| c.is_queried)
    }

    pub fn has_quick_query(&self) -> bool {
        self.quick_column().is_some() && self.queried_column().is_some()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnMeta {
    pub id: i64,
    pub table_id: i64,
    pub ordinal: i64,
    pub col_name: String,
    pub is_quick: bool,
    pub is_queried: bool,
    pub is_unique: bool,
    pub is_group: bool,
    pub is_sort: bool,
    pub is_url: bool,
    pub sort_desc: bool,
    pub sort_prio: i64,
    pub width_ratio: Option<f64>,
}

impl ColumnMeta {
    pub fn display_name(&self) -> String {
        format!("列 {}", self.ordinal + 1)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NewColumnInput {
    pub is_quick: bool,
    pub is_queried: bool,
    pub is_unique: bool,
    pub is_group: bool,
    pub is_sort: bool,
    pub is_url: bool,
    pub sort_desc: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnUpdateInput {
    pub id: i64,
    pub ordinal: i64,
    pub is_quick: bool,
    pub is_queried: bool,
    pub is_unique: bool,
    pub is_group: bool,
    pub is_sort: bool,
    pub is_url: bool,
    pub sort_desc: bool,
    pub sort_prio: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnWidthUpdate {
    pub column_id: i64,
    pub width_ratio: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataRow {
    pub rid: i64,
    /// 按列 ordinal 顺序排列的字符串值，NULL 统一映射为空串 ""。
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tag {
    pub id: i64,
    pub table_id: i64,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RowTagLink {
    pub table_id: i64,
    pub tag_id: i64,
    pub row_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GroupTagLink {
    pub table_id: i64,
    pub tag_id: i64,
    pub column_id: i64,
    pub group_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagSummary {
    pub id: i64,
    pub name: String,
    pub count: usize,
    pub has_row_links: bool,
    pub has_group_links: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct QuerySpec {
    /// column_id -> 模糊关键字（大小写不敏感）
    pub column_filters: HashMap<i64, String>,
    /// 需要筛选“为空（NULL 或空/纯空白）”的列 id 集合
    pub empty_columns: HashSet<i64>,
    /// 需要筛选“非空（非 NULL 且非纯空白）”的列 id 集合
    pub non_empty_columns: HashSet<i64>,
    /// 精确匹配的标签名
    pub tag_filter: Option<String>,
    /// 快捷查询模糊命中后附加的筛选条件
    pub quick_filter_column_id: Option<i64>,
    pub quick_filter_text: Option<String>,
}

impl QuerySpec {
    pub fn has_any_filter(&self) -> bool {
        self.tag_filter.as_deref().is_some_and(|s| !s.is_empty())
            || (self.quick_filter_column_id.is_some()
                && self
                    .quick_filter_text
                    .as_deref()
                    .is_some_and(|s| !s.is_empty()))
            || !self.empty_columns.is_empty()
            || !self.non_empty_columns.is_empty()
            || self.column_filters.values().any(|v| !v.is_empty())
    }
}

/// 一次表格视图加载的完整快照，减少前后端往返次数。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableViewData {
    pub rows: Vec<DataRow>,
    pub total_count: usize,
    pub filtered: bool,
    pub tags: Vec<Tag>,
    pub tag_summaries: Vec<TagSummary>,
    pub row_tags: Vec<RowTagLink>,
    pub group_tags: Vec<GroupTagLink>,
    /// 分组列 id -> 去重候选值列表
    pub group_candidates: HashMap<i64, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CellPatch {
    pub row_id: i64,
    pub column_id: i64,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeletedRowSnapshot {
    pub rid: i64,
    pub values: Vec<String>,
    pub row_tag_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeletedGroupTagSnapshot {
    pub column_id: i64,
    pub group_value: String,
    pub tag_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteRowsResult {
    pub deleted_rows: Vec<DeletedRowSnapshot>,
    pub purged_group_tags: Vec<DeletedGroupTagSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum QuickQueryResult {
    Exact {
        row_id: i64,
        clipboard_value: String,
    },
    Fuzzy {
        column_id: i64,
        filter_text: String,
        match_count: usize,
    },
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalBackupInfo {
    pub file_name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_at: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteBackupInfo {
    pub name: String,
    pub size_bytes: u64,
    pub modified_at: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebDavTestResult {
    pub connected: bool,
    pub directory_exists: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferProgress {
    pub op: String,
    pub transferred: u64,
    pub total: Option<u64>,
    pub file_name: String,
}
