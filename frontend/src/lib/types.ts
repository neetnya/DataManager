export interface WebDavConfig {
  url: string;
  user: string;
  password: string;
  directory: string;
  file_name_prefix: string;
}

export interface BackupConfig {
  keep_count: number;
}

export type ThemeMode = "light" | "dark";

export interface GridConfig {
  font_family: string;
  font_size: number;
  font_bold: boolean;
  font_italic: boolean;
  row_height: number;
  show_lines: boolean;
  group_separator: string;
  theme: ThemeMode | string;
}

export interface WindowConfig {
  width: number;
  height: number;
}

export interface AppConfig {
  version: number;
  webdav: WebDavConfig;
  backup: BackupConfig;
  grid: GridConfig;
  window: WindowConfig;
}

export interface ColumnMeta {
  id: number;
  table_id: number;
  ordinal: number;
  col_name: string;
  is_quick: boolean;
  is_queried: boolean;
  is_unique: boolean;
  is_group: boolean;
  is_sort: boolean;
  is_url: boolean;
  sort_desc: boolean;
  sort_prio: number;
  width_ratio: number | null;
}

export interface TableMeta {
  id: number;
  name: string;
  sort_order: number;
  created_at: string;
  next_col_seq: number;
  columns: ColumnMeta[];
}

export interface NewColumnInput {
  is_quick: boolean;
  is_queried: boolean;
  is_unique: boolean;
  is_group: boolean;
  is_sort: boolean;
  is_url: boolean;
  sort_desc: boolean;
}

export interface ColumnUpdateInput {
  id: number;
  ordinal: number;
  is_quick: boolean;
  is_queried: boolean;
  is_unique: boolean;
  is_group: boolean;
  is_sort: boolean;
  is_url: boolean;
  sort_desc: boolean;
  sort_prio: number;
}

export interface ColumnWidthUpdate {
  column_id: number;
  width_ratio: number | null;
}

export interface DataRow {
  rid: number;
  values: string[];
}

export interface Tag {
  id: number;
  table_id: number;
  name: string;
}

export interface RowTagLink {
  table_id: number;
  tag_id: number;
  row_id: number;
}

export interface GroupTagLink {
  table_id: number;
  tag_id: number;
  column_id: number;
  group_value: string;
}

export interface TagSummary {
  id: number;
  name: string;
  count: number;
  has_row_links: boolean;
  has_group_links: boolean;
}

export interface QuerySpec {
  column_filters: Record<string, string>;
  empty_columns: number[];
  non_empty_columns: number[];
  tag_filter: string | null;
  quick_filter_column_id: number | null;
  quick_filter_text: string | null;
}

export interface TableViewData {
  rows: DataRow[];
  total_count: number;
  filtered: boolean;
  tags: Tag[];
  tag_summaries: TagSummary[];
  row_tags: RowTagLink[];
  group_tags: GroupTagLink[];
  group_candidates: Record<string, string[]>;
}

export interface CellPatch {
  row_id: number;
  column_id: number;
  value: string;
}

export interface DeletedRowSnapshot {
  rid: number;
  values: string[];
  row_tag_names: string[];
}

export interface DeletedGroupTagSnapshot {
  column_id: number;
  group_value: string;
  tag_name: string;
}

export interface DeleteRowsResult {
  deleted_rows: DeletedRowSnapshot[];
  purged_group_tags: DeletedGroupTagSnapshot[];
}

export type QuickQueryResult =
  | { outcome: "exact"; row_id: number; clipboard_value: string }
  | { outcome: "fuzzy"; column_id: number; filter_text: string; match_count: number }
  | { outcome: "none" };

export interface LocalBackupInfo {
  file_name: string;
  path: string;
  size_bytes: number;
  modified_at: string;
  timestamp_ms: number;
}

export interface RemoteBackupInfo {
  name: string;
  size_bytes: number;
  modified_at: string;
  timestamp_ms: number;
}

export interface WebDavTestResult {
  connected: boolean;
  directory_exists: boolean;
  message: string;
}

export interface TransferProgress {
  op: string;
  transferred: number;
  total: number | null;
  file_name: string;
}

export interface BootstrapPayload {
  tables: TableMeta[];
  config: AppConfig;
  data_dir: string;
  backup_dir: string;
}

export interface SessionPayload {
  tables: TableMeta[];
  config: AppConfig;
}
