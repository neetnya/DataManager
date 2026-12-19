import { invoke } from "@tauri-apps/api/core";
import type {
  AppConfig,
  BackupConfig,
  BootstrapPayload,
  CellPatch,
  ColumnMeta,
  ColumnUpdateInput,
  ColumnWidthUpdate,
  DeleteRowsResult,
  DeletedGroupTagSnapshot,
  GridConfig,
  LocalBackupInfo,
  NewColumnInput,
  QuerySpec,
  QuickQueryResult,
  RemoteBackupInfo,
  SessionPayload,
  TableMeta,
  TableViewData,
  Tag,
  WebDavConfig,
  WebDavTestResult,
} from "./types";

export const DEFAULT_GRID_CONFIG: GridConfig = {
  font_family: "Microsoft YaHei UI",
  font_size: 13,
  font_bold: false,
  font_italic: false,
  row_height: 30,
  show_lines: true,
  group_separator: "/",
  theme: "light",
};

export function emptyQuerySpec(): QuerySpec {
  return {
    column_filters: {},
    empty_columns: [],
    non_empty_columns: [],
    tag_filter: null,
    quick_filter_column_id: null,
    quick_filter_text: null,
  };
}

export function hasAnyFilter(spec: QuerySpec): boolean {
  if (spec.tag_filter && spec.tag_filter.length > 0) return true;
  if (
    spec.quick_filter_column_id !== null &&
    spec.quick_filter_text &&
    spec.quick_filter_text.length > 0
  ) {
    return true;
  }
  if (spec.empty_columns.length > 0) return true;
  if (spec.non_empty_columns.length > 0) return true;
  return Object.values(spec.column_filters).some((v) => v.length > 0);
}

export function columnDisplayName(col: Pick<ColumnMeta, "ordinal">): string {
  return `列 ${col.ordinal + 1}`;
}

export function hasQuickQueryPair(table: TableMeta | null | undefined): boolean {
  if (!table) return false;
  return table.columns.some((c) => c.is_quick) && table.columns.some((c) => c.is_queried);
}

export function effectiveGroupSeparator(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? "" : ` ${trimmed} `;
}

export function splitGroupValues(cell: string, rawSeparator: string): string[] {
  if (!cell) return [];
  const effSep = effectiveGroupSeparator(rawSeparator);
  if (!effSep) {
    const t = cell.trim();
    return t ? [t] : [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of cell.split(effSep)) {
    const t = part.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${text} ${units[idx]}`;
}

export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export const api = {
  showMainWindow: () => invoke<void>("show_main_window"),
  getBootstrap: () => invoke<BootstrapPayload>("get_bootstrap"),
  listTables: () => invoke<TableMeta[]>("list_tables"),
  loadTableView: (tableId: number, spec: QuerySpec, applySort: boolean) =>
    invoke<TableViewData>("load_table_view", { tableId, spec, applySort }),
  insertRow: (tableId: number, values: string[]) => invoke<number>("insert_row", { tableId, values }),
  updateCellsBatch: (tableId: number, patches: CellPatch[]) =>
    invoke<DeletedGroupTagSnapshot[]>("update_cells_batch", { tableId, patches }),
  undoCellsBatch: (
    tableId: number,
    patches: CellPatch[],
    groupTags: DeletedGroupTagSnapshot[],
  ) => invoke<void>("undo_cells_batch", { tableId, patches, groupTags }),
  deleteRows: (tableId: number, rowIds: number[]) =>
    invoke<DeleteRowsResult>("delete_rows", { tableId, rowIds }),
  restoreDeletedRows: (tableId: number, snapshot: DeleteRowsResult) =>
    invoke<void>("restore_deleted_rows", { tableId, snapshot }),
  restoreGroupTags: (tableId: number, groupTags: DeletedGroupTagSnapshot[]) =>
    invoke<void>("restore_group_tags", { tableId, groupTags }),
  quickQuery: (tableId: number) => invoke<QuickQueryResult>("quick_query", { tableId }),
  saveColumnWidths: (tableId: number, widths: ColumnWidthUpdate[]) =>
    invoke<void>("save_column_widths", { tableId, widths }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),

  addRowTag: (tableId: number, rowId: number, tagName: string) =>
    invoke<Tag>("add_row_tag", { tableId, rowId, tagName }),
  removeRowTag: (tableId: number, rowId: number, tagId: number) =>
    invoke<void>("remove_row_tag", { tableId, rowId, tagId }),
  addGroupTag: (tableId: number, columnId: number, groupValue: string, tagName: string) =>
    invoke<Tag>("add_group_tag", { tableId, columnId, groupValue, tagName }),
  removeGroupTag: (tableId: number, columnId: number, groupValue: string, tagId: number) =>
    invoke<void>("remove_group_tag", { tableId, columnId, groupValue, tagId }),
  renameTag: (tableId: number, tagId: number, newName: string) =>
    invoke<void>("rename_tag", { tableId, tagId, newName }),
  clearTagUsages: (tableId: number, tagId: number) =>
    invoke<void>("clear_tag_usages", { tableId, tagId }),
  deleteTag: (tableId: number, tagId: number) => invoke<void>("delete_tag", { tableId, tagId }),
  countTagAffectedRows: (tableId: number, tagId: number) =>
    invoke<number>("count_tag_affected_rows", { tableId, tagId }),

  beginSettingsSession: () => invoke<SessionPayload>("begin_settings_session"),
  commitSettingsSession: (grid: GridConfig) =>
    invoke<SessionPayload>("commit_settings_session", { grid }),
  rollbackSettingsSession: () => invoke<SessionPayload>("rollback_settings_session"),
  createTable: (name: string) => invoke<TableMeta>("create_table", { name }),
  renameTable: (tableId: number, newName: string) =>
    invoke<void>("rename_table", { tableId, newName }),
  reorderTables: (orderedIds: number[]) => invoke<void>("reorder_tables", { orderedIds }),
  dropTable: (tableId: number) => invoke<void>("drop_table", { tableId }),
  countTableRows: (tableId: number) => invoke<number>("count_table_rows", { tableId }),
  addColumn: (tableId: number, input: NewColumnInput) =>
    invoke<ColumnMeta>("add_column", { tableId, input }),
  dropColumn: (tableId: number, columnId: number) =>
    invoke<void>("drop_column", { tableId, columnId }),
  countColumnNonEmpty: (tableId: number, columnId: number) =>
    invoke<number>("count_column_non_empty", { tableId, columnId }),
  updateColumns: (tableId: number, updates: ColumnUpdateInput[]) =>
    invoke<void>("update_columns", { tableId, updates }),
  saveTheme: (theme: string) => invoke<AppConfig>("save_theme", { theme }),
  saveWindowSize: (width: number, height: number) =>
    invoke<void>("save_window_size", { width, height }),
  saveBackupWebDavConfig: (webdav: WebDavConfig, backup: BackupConfig) =>
    invoke<AppConfig>("save_backup_webdav_config", { webdav, backup }),

  importCsv: (path: string) => invoke<TableMeta>("import_csv", { path }),
  exportAllCsv: (targetDir: string) => invoke<string[]>("export_all_csv", { targetDir }),

  getLocalBackups: () => invoke<LocalBackupInfo[]>("get_local_backups"),
  triggerLocalBackup: () => invoke<LocalBackupInfo>("trigger_local_backup"),
  removeLocalBackup: (fileName: string) => invoke<void>("remove_local_backup", { fileName }),
  openBackupDir: () => invoke<void>("open_backup_dir"),
  restoreLocalBackup: (fileName: string) => invoke<void>("restore_local_backup", { fileName }),

  cancelWebDav: () => invoke<void>("cancel_webdav"),
  webdavTest: (webdav: WebDavConfig) => invoke<WebDavTestResult>("webdav_test", { webdav }),
  webdavList: (webdav: WebDavConfig) => invoke<RemoteBackupInfo[]>("webdav_list", { webdav }),
  webdavUpload: (webdav: WebDavConfig) => invoke<string>("webdav_upload", { webdav }),
  webdavRestore: (webdav: WebDavConfig, remoteName: string) =>
    invoke<void>("webdav_restore", { webdav, remoteName }),
};
