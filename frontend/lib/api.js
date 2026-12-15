import { invoke } from "./tauri.js";

export const DEFAULT_GRID_CONFIG = {
  font_family: "Microsoft YaHei UI",
  font_size: 13,
  font_bold: false,
  font_italic: false,
  row_height: 30,
  show_lines: true,
  group_separator: "/",
  theme: "light",
};

export function emptyQuerySpec() {
  return {
    column_filters: {},
    empty_columns: [],
    tag_filter: null,
    quick_filter_column_id: null,
    quick_filter_text: null,
  };
}

export function hasAnyFilter(spec) {
  if (spec.tag_filter && spec.tag_filter.length > 0) return true;
  if (
    spec.quick_filter_column_id !== null &&
    spec.quick_filter_text &&
    spec.quick_filter_text.length > 0
  ) {
    return true;
  }
  if (spec.empty_columns.length > 0) return true;
  return Object.values(spec.column_filters).some((v) => v.length > 0);
}

export function columnDisplayName(col) {
  return `列 ${col.ordinal + 1}`;
}

export function hasQuickQueryPair(table) {
  if (!table) return false;
  return table.columns.some((c) => c.is_quick) && table.columns.some((c) => c.is_queried);
}

export function effectiveGroupSeparator(raw) {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? "" : ` ${trimmed} `;
}

export function splitGroupValues(cell, rawSeparator) {
  if (!cell) return [];
  const effSep = effectiveGroupSeparator(rawSeparator);
  if (!effSep) {
    const t = cell.trim();
    return t ? [t] : [];
  }
  const seen = new Set();
  const out = [];
  for (const part of cell.split(effSep)) {
    const t = part.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function formatBytes(bytes) {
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

export function errorMessage(err) {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export const api = {
  showMainWindow: () => invoke("show_main_window"),
  getBootstrap: () => invoke("get_bootstrap"),
  listTables: () => invoke("list_tables"),
  loadTableView: (tableId, spec, applySort) =>
    invoke("load_table_view", { tableId, spec, applySort }),
  insertRow: (tableId, values) => invoke("insert_row", { tableId, values }),
  updateCellsBatch: (tableId, patches) => invoke("update_cells_batch", { tableId, patches }),
  undoCellsBatch: (tableId, patches, groupTags) =>
    invoke("undo_cells_batch", { tableId, patches, groupTags }),
  deleteRows: (tableId, rowIds) => invoke("delete_rows", { tableId, rowIds }),
  restoreDeletedRows: (tableId, snapshot) => invoke("restore_deleted_rows", { tableId, snapshot }),
  restoreGroupTags: (tableId, groupTags) => invoke("restore_group_tags", { tableId, groupTags }),
  quickQuery: (tableId) => invoke("quick_query", { tableId }),
  saveColumnWidths: (tableId, widths) => invoke("save_column_widths", { tableId, widths }),
  openUrl: (url) => invoke("open_url", { url }),

  addRowTag: (tableId, rowId, tagName) => invoke("add_row_tag", { tableId, rowId, tagName }),
  removeRowTag: (tableId, rowId, tagId) => invoke("remove_row_tag", { tableId, rowId, tagId }),
  addGroupTag: (tableId, columnId, groupValue, tagName) =>
    invoke("add_group_tag", { tableId, columnId, groupValue, tagName }),
  removeGroupTag: (tableId, columnId, groupValue, tagId) =>
    invoke("remove_group_tag", { tableId, columnId, groupValue, tagId }),
  renameTag: (tableId, tagId, newName) => invoke("rename_tag", { tableId, tagId, newName }),
  clearTagUsages: (tableId, tagId) => invoke("clear_tag_usages", { tableId, tagId }),
  deleteTag: (tableId, tagId) => invoke("delete_tag", { tableId, tagId }),
  countTagAffectedRows: (tableId, tagId) => invoke("count_tag_affected_rows", { tableId, tagId }),

  beginSettingsSession: () => invoke("begin_settings_session"),
  commitSettingsSession: (grid) => invoke("commit_settings_session", { grid }),
  rollbackSettingsSession: () => invoke("rollback_settings_session"),
  createTable: (name) => invoke("create_table", { name }),
  renameTable: (tableId, newName) => invoke("rename_table", { tableId, newName }),
  reorderTables: (orderedIds) => invoke("reorder_tables", { orderedIds }),
  dropTable: (tableId) => invoke("drop_table", { tableId }),
  countTableRows: (tableId) => invoke("count_table_rows", { tableId }),
  addColumn: (tableId, input) => invoke("add_column", { tableId, input }),
  dropColumn: (tableId, columnId) => invoke("drop_column", { tableId, columnId }),
  countColumnNonEmpty: (tableId, columnId) =>
    invoke("count_column_non_empty", { tableId, columnId }),
  updateColumns: (tableId, updates) => invoke("update_columns", { tableId, updates }),
  saveTheme: (theme) => invoke("save_theme", { theme }),
  saveWindowSize: (width, height) => invoke("save_window_size", { width, height }),
  saveBackupWebDavConfig: (webdav, backup) =>
    invoke("save_backup_webdav_config", { webdav, backup }),

  importCsv: (path) => invoke("import_csv", { path }),
  exportAllCsv: (targetDir) => invoke("export_all_csv", { targetDir }),

  getLocalBackups: () => invoke("get_local_backups"),
  triggerLocalBackup: () => invoke("trigger_local_backup"),
  removeLocalBackup: (fileName) => invoke("remove_local_backup", { fileName }),
  openBackupDir: () => invoke("open_backup_dir"),
  restoreLocalBackup: (fileName) => invoke("restore_local_backup", { fileName }),

  cancelWebDav: () => invoke("cancel_webdav"),
  webdavTest: (webdav) => invoke("webdav_test", { webdav }),
  webdavList: (webdav) => invoke("webdav_list", { webdav }),
  webdavUpload: (webdav) => invoke("webdav_upload", { webdav }),
  webdavRestore: (webdav, remoteName) => invoke("webdav_restore", { webdav, remoteName }),
};
