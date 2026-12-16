import { Fragment } from "preact";
import type { AppConfig, ColumnMeta, ColumnUpdateInput, GridConfig, TableMeta } from "../lib/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Database,
  Palette,
  Pencil,
  Plus,
  Table2,
  Trash2,
  X,
} from "lucide-preact";
import { DEFAULT_GRID_CONFIG, api, columnDisplayName, errorMessage } from "../lib/api";
import { BackupPanel } from "./BackupPanel";
import { ConfirmDialog, InputDialog, type DialogAction } from "./Dialogs";
import { useModalStack } from "../lib/modalStack";

function clampFontSize(v: number): number {
  return Number.isFinite(v) ? Math.min(36, Math.max(9, v)) : DEFAULT_GRID_CONFIG.font_size;
}

function clampRowHeight(v: number): number {
  return Number.isFinite(v) ? Math.min(96, Math.max(20, v)) : DEFAULT_GRID_CONFIG.row_height;
}

function toColumnUpdate(col: ColumnMeta, ordinal: number): ColumnUpdateInput {
  return {
    id: col.id,
    ordinal,
    is_quick: col.is_quick,
    is_queried: col.is_queried,
    is_unique: col.is_unique,
    is_group: col.is_group,
    is_sort: col.is_sort,
    is_url: col.is_url,
    sort_desc: col.sort_desc,
    sort_prio: col.sort_prio,
  };
}

function sameGrid(a: GridConfig, b: GridConfig): boolean {
  return (
    a.font_family === b.font_family &&
    a.font_size === b.font_size &&
    a.font_bold === b.font_bold &&
    a.font_italic === b.font_italic &&
    a.row_height === b.row_height &&
    a.show_lines === b.show_lines &&
    a.group_separator === b.group_separator &&
    a.theme === b.theme
  );
}

export interface SettingsModalProps {
  initialTableId: number | null;
  onPreviewGrid: (grid: GridConfig) => void;
  onConfigMetaUpdated: (config: AppConfig) => void;
  onCommitted: (payload: { tables: TableMeta[]; config: AppConfig }, selectedTableId: number | null) => void;
  onClosedWithoutSave: (payload: { tables: TableMeta[]; config: Partial<AppConfig> & { grid: GridConfig } } | null) => void;
}

interface PendingDialog {
  id: number;
  title: string;
  message: string;
  actions: DialogAction[];
  resolve: (actionId: string) => void;
}

interface PendingInputDialog {
  title: string;
  label?: string;
  initialValue: string;
  placeholder: string;
  onConfirm: (val: string) => Promise<string | null | void> | string | null | void;
}

export function SettingsModal({
  initialTableId,
  onPreviewGrid,
  onConfigMetaUpdated,
  onCommitted,
  onClosedWithoutSave,
}: SettingsModalProps) {
  const [tab, setTab] = useState("schema");
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const themeSelectRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [tables, setTables] = useState<TableMeta[]>([]);
  const [selectedTableId, setSelectedTableId] = useState<number | null>(initialTableId);
  const [importedTableId, setImportedTableId] = useState<number | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [initialGrid, setInitialGrid] = useState(DEFAULT_GRID_CONFIG);
  const [gridDraft, setGridDraft] = useState(DEFAULT_GRID_CONFIG);
  const [fontSizeInput, setFontSizeInput] = useState(String(DEFAULT_GRID_CONFIG.font_size));
  const [rowHeightInput, setRowHeightInput] = useState(String(DEFAULT_GRID_CONFIG.row_height));
  const [prioDrafts, setPrioDrafts] = useState<Record<number, string>>({});
  const [schemaDirty, setSchemaDirty] = useState(false);
  const [confirmState, setConfirmState] = useState<PendingDialog | null>(null);
  const [inputState, setInputState] = useState<PendingInputDialog | null>(null);

  const startedRef = useRef(false);
  const closingRef = useRef(false);
  const previewTimerRef = useRef<number | null>(null);
  const confirmQueueRef = useRef<PendingDialog[]>([]);
  const confirmActiveRef = useRef<PendingDialog | null>(null);
  const confirmIdRef = useRef(0);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (themeSelectRef.current?.contains(e.target as Node)) return;
      setThemeMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setThemeMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [themeMenuOpen]);

  useEffect(() => {
    return () => {
      if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
    };
  }, []);
  const tablesRef = useRef(tables);
  tablesRef.current = tables;
  const gridDraftRef = useRef(gridDraft);
  gridDraftRef.current = gridDraft;
  const colPersistQueueRef = useRef(Promise.resolve());

  const promptActions = useCallback(
    (title: string, message: string, actions: DialogAction[]) =>
      new Promise<string>((resolve) => {
        const item = { id: ++confirmIdRef.current, title, message, actions, resolve };
        if (confirmActiveRef.current) {
          confirmQueueRef.current.push(item);
        } else {
          confirmActiveRef.current = item;
          setConfirmState(item);
        }
      }),
    [],
  );

  const closeConfirm = useCallback((actionId: string) => {
    const cur = confirmActiveRef.current;
    if (!cur) return;
    const next = confirmQueueRef.current.shift() ?? null;
    confirmActiveRef.current = next;
    setConfirmState(next);
    cur.resolve(actionId);
  }, []);

  const showAlert = useCallback(
    async (title: string, message: string): Promise<void> => {
      await promptActions(title, message, [{ id: "ok", label: "确定", variant: "primary" }]);
    },
    [promptActions],
  );

  const showConfirm = useCallback(
    async (title: string, message: string, confirmLabel = "确定", danger = false): Promise<boolean> => {
      const id = await promptActions(title, message, [
        { id: "cancel", label: "取消" },
        { id: "ok", label: confirmLabel, variant: danger ? "danger" : "primary" },
      ]);
      return id === "ok";
    },
    [promptActions],
  );

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void api
      .beginSettingsSession()
      .then((payload) => {
        setTables(payload.tables);
        tablesRef.current = payload.tables;
        setConfig(payload.config);
        setInitialGrid(payload.config.grid);
        setGridDraft(payload.config.grid);
        setFontSizeInput(String(payload.config.grid.font_size));
        setRowHeightInput(String(payload.config.grid.row_height));
        gridDraftRef.current = payload.config.grid;
        setSelectedTableId((prev) =>
          prev !== null && payload.tables.some((t) => t.id === prev)
            ? prev
            : (payload.tables[0]?.id ?? null),
        );
        setLoading(false);
      })
      .catch((err) => {
        setLoading(false);
        void promptActions("无法打开设置", errorMessage(err), [
          { id: "ok", label: "确定", variant: "primary" },
        ]).then(() => {
          void api
            .rollbackSettingsSession()
            .then(onClosedWithoutSave)
            .catch(() => {
              onClosedWithoutSave({
                tables: tablesRef.current,
                config: { grid: gridDraftRef.current },
              });
            });
        });
      });
  }, [onClosedWithoutSave, promptActions]);

  const reloadTables = useCallback(async (preferId?: number | null) => {
    const next = await api.listTables();
    tablesRef.current = next;
    setTables(next);
    if (preferId !== undefined) {
      setSelectedTableId(preferId);
    } else {
      setSelectedTableId((prev) =>
        prev !== null && next.some((t) => t.id === prev) ? prev : (next[0]?.id ?? null),
      );
    }
  }, []);

  const gridDirty = useMemo(() => !sameGrid(gridDraft, initialGrid), [gridDraft, initialGrid]);
  const isDirty = schemaDirty || gridDirty;

  const schedulePreviewGrid = useCallback(
    (next: GridConfig) => {
      if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null;
        onPreviewGrid({
          ...next,
          font_size: clampFontSize(next.font_size),
          row_height: clampRowHeight(next.row_height),
        });
      }, 60);
    },
    [onPreviewGrid],
  );

  const updateGridDraft = (patch: Partial<GridConfig>, immediate = false) => {
    const next = { ...gridDraftRef.current, ...patch };
    gridDraftRef.current = next;
    setGridDraft(next);
    if (immediate) {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      onPreviewGrid({
        ...next,
        font_size: clampFontSize(next.font_size),
        row_height: clampRowHeight(next.row_height),
      });
    } else {
      schedulePreviewGrid(next);
    }
  };

  const handleSave = useCallback(async () => {
    if (saving || backupBusy || closingRef.current) return;
    setSaving(true);
    try {
      await colPersistQueueRef.current;
      const sanitizedGrid = {
        ...gridDraftRef.current,
        font_size: clampFontSize(gridDraftRef.current.font_size),
        row_height: clampRowHeight(gridDraftRef.current.row_height),
      };
      gridDraftRef.current = sanitizedGrid;
      setGridDraft(sanitizedGrid);
      const payload = await api.commitSettingsSession(sanitizedGrid);
      closingRef.current = true;
      onCommitted(payload, importedTableId ?? selectedTableId);
    } catch (err) {
      setSaving(false);
      showAlert("无法保存", errorMessage(err));
    }
  }, [backupBusy, importedTableId, onCommitted, saving, selectedTableId, showAlert]);

  const discardAndClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    try {
      await colPersistQueueRef.current;
      const payload = await api.rollbackSettingsSession();
      onPreviewGrid(payload.config.grid);
      onClosedWithoutSave(payload);
    } catch (err) {
      closingRef.current = false;
      showAlert("回滚失败", errorMessage(err));
    }
  }, [onClosedWithoutSave, onPreviewGrid, showAlert]);

  const requestClose = useCallback(async () => {
    if (themeMenuOpen) {
      setThemeMenuOpen(false);
      return;
    }
    if (saving || backupBusy || closingRef.current || confirmState || inputState) return;
    if (!isDirty) {
      await discardAndClose();
      return;
    }
    const choice = await promptActions("未保存的改动", "是否保存当前设置改动？", [
      { id: "cancel", label: "取消" },
      { id: "discard", label: "不保存" },
      { id: "save", label: "保存", variant: "primary" },
    ]);
    if (choice === "save") {
      await handleSave();
    } else if (choice === "discard") {
      await discardAndClose();
    }
  }, [
    backupBusy,
    confirmState,
    discardAndClose,
    handleSave,
    inputState,
    isDirty,
    promptActions,
    saving,
    themeMenuOpen,
  ]);

  useModalStack({ close: () => void requestClose() });

  const activeTable = useMemo(
    () => tables.find((t) => t.id === selectedTableId) ?? null,
    [selectedTableId, tables],
  );

  const handleCreateTable = () => {
    setInputState({
      title: "新建表",
      initialValue: "",
      placeholder: "输入表名",
      onConfirm: async (val: string) => {
        try {
          const created = await api.createTable(val);
          setSchemaDirty(true);
          await reloadTables(created.id);
          setInputState(null);
          return null;
        } catch (err) {
          return errorMessage(err);
        }
      },
    });
  };

  const handleRenameTable = (table: TableMeta) => {
    setInputState({
      title: "重命名表",
      initialValue: table.name,
      placeholder: "输入新表名",
      onConfirm: async (val: string) => {
        try {
          await api.renameTable(table.id, val);
          setSchemaDirty(true);
          await reloadTables(table.id);
          setInputState(null);
          return null;
        } catch (err) {
          return errorMessage(err);
        }
      },
    });
  };

  const handleMoveTable = async (index: number, delta: number) => {
    const current = tablesRef.current;
    const target = index + delta;
    if (target < 0 || target >= current.length) return;
    const next = [...current];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    tablesRef.current = next;
    setTables(next);
    try {
      await api.reorderTables(next.map((t) => t.id));
      setSchemaDirty(true);
    } catch (err) {
      await reloadTables();
      showAlert("调整顺序失败", errorMessage(err));
    }
  };

  const handleDropTable = async (table: TableMeta) => {
    try {
      const count = await api.countTableRows(table.id);
      const ok = await showConfirm(
        "删除表",
        `确定删除表「${table.name}」？该表共有 ${count} 行数据。`,
        "删除",
        true,
      );
      if (!ok) return;
      await api.dropTable(table.id);
      setSchemaDirty(true);
      await reloadTables();
    } catch (err) {
      showAlert("删除表失败", errorMessage(err));
    }
  };

  const handleAddColumn = async () => {
    if (!activeTable) return;
    try {
      await colPersistQueueRef.current;
      await api.addColumn(activeTable.id, {
        is_quick: false,
        is_queried: false,
        is_unique: false,
        is_group: false,
        is_sort: false,
        is_url: false,
        sort_desc: false,
      });
      setSchemaDirty(true);
      await reloadTables(activeTable.id);
    } catch (err) {
      showAlert("添加列失败", errorMessage(err));
    }
  };

  const persistColumns = (tableId: number, nextCols: ColumnMeta[]) => {
    const updates = nextCols.map((c, idx) => toColumnUpdate(c, idx));
    const reindexed = nextCols.map((c, idx) => ({ ...c, ordinal: idx }));
    const nextTables = tablesRef.current.map((t) =>
      t.id === tableId ? { ...t, columns: reindexed } : t,
    );
    tablesRef.current = nextTables;
    setTables(nextTables);

    colPersistQueueRef.current = colPersistQueueRef.current
      .then(async () => {
        try {
          await api.updateColumns(tableId, updates);
          setSchemaDirty(true);
        } catch (err) {
          try {
            await reloadTables(tableId);
          } catch {
            // 避免刷新失败导致持久化队列永久 rejected
          }
          showAlert("更新列配置失败", errorMessage(err));
        }
      })
      .catch(() => undefined);
  };

  const handleToggleColumnFlag = (colIndex: number, flag: "is_unique" | "is_group" | "is_sort" | "is_url" | "is_quick" | "is_queried" | "sort_desc", checked: boolean) => {
    const current = tablesRef.current.find((t) => t.id === selectedTableId);
    if (!current) return;
    const nextCols = current.columns.map((c, idx) => {
      if (idx === colIndex) {
        return { ...c, [flag]: checked };
      }
      if (checked && (flag === "is_quick" || flag === "is_queried")) {
        return { ...c, [flag]: false };
      }
      return c;
    });
    persistColumns(current.id, nextCols);
  };

  const commitSortPrio = (colId: number, colIndex: number, raw: string | number | undefined) => {
    setPrioDrafts((prev) => {
      if (!(colId in prev)) return prev;
      const next = { ...prev };
      delete next[colId];
      return next;
    });
    const current = tablesRef.current.find((t) => t.id === selectedTableId);
    if (!current || !current.columns[colIndex]) return;
    const trimmed = String(raw ?? "").trim();
    const prio = trimmed === "" ? 0 : Number.parseInt(trimmed, 10);
    const safePrio = Number.isFinite(prio) ? Math.max(0, prio) : current.columns[colIndex].sort_prio;
    if (safePrio === current.columns[colIndex].sort_prio) return;
    const nextCols = current.columns.map((c, idx) =>
      idx === colIndex ? { ...c, sort_prio: safePrio } : c,
    );
    persistColumns(current.id, nextCols);
  };

  const handleMoveColumn = (colIndex: number, delta: number) => {
    const current = tablesRef.current.find((t) => t.id === selectedTableId);
    if (!current) return;
    const target = colIndex + delta;
    if (target < 0 || target >= current.columns.length) return;
    const nextCols = [...current.columns];
    const [moved] = nextCols.splice(colIndex, 1);
    nextCols.splice(target, 0, moved);
    persistColumns(current.id, nextCols);
  };

  const handleDropColumn = async (col: ColumnMeta) => {
    if (!activeTable) return;
    try {
      await colPersistQueueRef.current;
      const nonEmpty = await api.countColumnNonEmpty(activeTable.id, col.id);
      const ok = await showConfirm(
        "删除列",
        `确定删除「${columnDisplayName(col)}」？该列共有 ${nonEmpty} 个非空单元格。`,
        "删除",
        true,
      );
      if (!ok) return;
      await api.dropColumn(activeTable.id, col.id);
      setSchemaDirty(true);
      await reloadTables(activeTable.id);
    } catch (err) {
      showAlert("删除列失败", errorMessage(err));
    }
  };

  return (
    <div class="modal-backdrop" onMouseDown={() => void requestClose()}>
      <div
        class="modal modal-settings"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">设置</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick={() => void requestClose()}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div class="settings-layout">
          <nav class="settings-nav">
            <button
              type="button"
              class={`settings-nav-item ${tab === "schema" ? "active" : ""}`}
              onClick={() => setTab("schema")}
            >
              <Table2 size={14} />
              列配置
            </button>
            <button
              type="button"
              class={`settings-nav-item ${tab === "backup" ? "active" : ""}`}
              onClick={() => setTab("backup")}
            >
              <Database size={14} />
              数据与备份
            </button>
            <button
              type="button"
              class={`settings-nav-item ${tab === "appearance" ? "active" : ""}`}
              onClick={() => setTab("appearance")}
            >
              <Palette size={14} />
              外观
            </button>
          </nav>

          <div class="settings-content">
            {loading || !config
              ? (<div class="workspace-empty">加载中...</div>)
              : (
                  <Fragment>
                    <div
                      class="schema-split"
                      style={{ display: tab === "schema" ? undefined : "none" }}
                    >
                      <div class="schema-pane">
                        <div class="schema-pane-bar">
                          <span class="schema-pane-title">表</span>
                          <button type="button" class="btn btn-sm" onClick={handleCreateTable}>
                            <Plus size={12} />
                            新建
                          </button>
                        </div>
                        <div class="schema-pane-body">
                          {tables.length === 0
                            ? (<div class="sidebar-empty">暂无表</div>)
                            : tables.map(
                                (t, idx) => (
                                  <div
                                    key={t.id}
                                    class={`schema-table-item ${
                                      t.id === selectedTableId ? "active" : ""
                                    }`}
                                    onClick={() => setSelectedTableId(t.id)}
                                  >
                                    <span class="schema-table-name" title={t.name}>
                                      {t.name}
                                    </span>
                                    <div
                                      class="schema-table-actions"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <button
                                        type="button"
                                        class="btn btn-ghost btn-sm btn-icon"
                                        title="重命名"
                                        onClick={() => handleRenameTable(t)}
                                      >
                                        <Pencil size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        class="btn btn-ghost btn-sm btn-icon"
                                        title="上移"
                                        disabled={idx === 0}
                                        onClick={() => void handleMoveTable(idx, -1)}
                                      >
                                        <ArrowUp size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        class="btn btn-ghost btn-sm btn-icon"
                                        title="下移"
                                        disabled={idx === tables.length - 1}
                                        onClick={() => void handleMoveTable(idx, 1)}
                                      >
                                        <ArrowDown size={11} />
                                      </button>
                                      <button
                                        type="button"
                                        class="btn btn-danger-ghost btn-sm btn-icon"
                                        title="删除"
                                        onClick={() => void handleDropTable(t)}
                                      >
                                        <Trash2 size={11} />
                                      </button>
                                    </div>
                                  </div>
                                ),
                              )}
                        </div>
                      </div>

                      <div class="schema-pane">
                        <div class="schema-pane-bar">
                          <span class="schema-pane-title">
                            {activeTable ? activeTable.name : "列"}
                          </span>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={!activeTable}
                            onClick={() => void handleAddColumn()}
                          >
                            <Plus size={12} />
                            添加列
                          </button>
                        </div>
                        <div class="schema-pane-body" style={{ padding: 0 }}>
                          {!activeTable
                            ? (<div class="workspace-empty">请先新建或选择表</div>)
                            : activeTable.columns.length === 0
                              ? (<div class="workspace-empty">暂无列</div>)
                              : (
                                  <table class="config-table">
                                    <thead>
                                      <tr>
                                        <th class="left">列</th>
                                        <th>快捷</th>
                                        <th>被查</th>
                                        <th>唯一</th>
                                        <th>分组</th>
                                        <th>排序</th>
                                        <th>降序</th>
                                        <th>优先级</th>
                                        <th>链接</th>
                                        <th>操作</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {activeTable.columns.map(
                                        (col, idx) => (
                                          <tr key={col.id}>
                                            <td class="left">{columnDisplayName(col)}</td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_quick}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_quick",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_queried}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_queried",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_unique}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_unique",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_group}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_group",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_sort}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_sort",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.sort_desc}
                                                disabled={!col.is_sort}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "sort_desc",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="number"
                                                min={0}
                                                class="prio-input"
                                                value={col.id in prioDrafts ? prioDrafts[col.id] : col.sort_prio}
                                                disabled={!col.is_sort}
                                                onInput={(e) => {
                                                  const v = e.currentTarget.value;
                                                  setPrioDrafts((prev) => ({ ...prev, [col.id]: v }));
                                                }}
                                                onBlur={(e) =>
                                                  commitSortPrio(col.id, idx, e.currentTarget.value)}
                                                onKeyDown={(e) => {
                                                  if (e.key === "Enter") {
                                                    e.currentTarget.blur();
                                                  }
                                                }}
                                              />
                                            </td>
                                            <td>
                                              <input
                                                type="checkbox"
                                                checked={col.is_url}
                                                onChange={(e) =>
                                                  handleToggleColumnFlag(
                                                    idx,
                                                    "is_url",
                                                    e.currentTarget.checked,
                                                  )}
                                              />
                                            </td>
                                            <td>
                                              <div
                                                class="toolbar-group"
                                                style={{ justifyContent: "center", gap: 2 }}
                                              >
                                                <button
                                                  type="button"
                                                  class="btn btn-ghost btn-sm btn-icon"
                                                  title="上移"
                                                  disabled={idx === 0}
                                                  onClick={() => handleMoveColumn(idx, -1)}
                                                >
                                                  <ArrowUp size={12} />
                                                </button>
                                                <button
                                                  type="button"
                                                  class="btn btn-ghost btn-sm btn-icon"
                                                  title="下移"
                                                  disabled={idx === activeTable.columns.length - 1}
                                                  onClick={() => handleMoveColumn(idx, 1)}
                                                >
                                                  <ArrowDown size={12} />
                                                </button>
                                                <button
                                                  type="button"
                                                  class="btn btn-danger-ghost btn-sm btn-icon"
                                                  title="删除"
                                                  onClick={() => void handleDropColumn(col)}
                                                >
                                                  <Trash2 size={12} />
                                                </button>
                                              </div>
                                            </td>
                                          </tr>
                                        ),
                                      )}
                                    </tbody>
                                  </table>
                                )}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: tab === "backup" ? undefined : "none" }}>
                      <BackupPanel
                        config={config}
                        hasUnsavedSettings={isDirty}
                        onConfigSaved={(saved) => {
                          setConfig(saved);
                          onConfigMetaUpdated(saved);
                        }}
                        onCsvImported={async (table) => {
                          setSchemaDirty(true);
                          setImportedTableId(table.id);
                          await reloadTables(table.id);
                        }}
                        onConfirm={showConfirm}
                        onAlert={showAlert}
                        onBusyChange={setBackupBusy}
                      />
                    </div>

                    <div
                      style={{
                        display: tab === "appearance" ? undefined : "none",
                      }}
                    >
                      <div class="panel-section">
                        <div class="panel-section-head">
                          <h3 class="panel-section-title">表格与主题</h3>
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => {
                              setFontSizeInput(String(DEFAULT_GRID_CONFIG.font_size));
                              setRowHeightInput(String(DEFAULT_GRID_CONFIG.row_height));
                              updateGridDraft({ ...DEFAULT_GRID_CONFIG }, true);
                            }}
                          >
                            恢复默认外观
                          </button>
                        </div>
                        <div class="form-grid-2">
                          <div class="form-field">
                            <label class="form-label">主题</label>
                            <div ref={themeSelectRef} class="custom-select-wrap">
                              <button
                                type="button"
                                class={`custom-select-trigger ${themeMenuOpen ? "open" : ""}`}
                                aria-expanded={themeMenuOpen}
                                onClick={() => setThemeMenuOpen((prev) => !prev)}
                              >
                                <span>{gridDraft.theme === "dark" ? "深色" : "浅色"}</span>
                                <ChevronDown size={14} class="custom-select-chevron" />
                              </button>
                              {themeMenuOpen &&
                              (
                                <div class="custom-select-menu">
                                  {[
                                    { value: "light", label: "浅色" },
                                    { value: "dark", label: "深色" },
                                  ].map((opt) => {
                                    const selected = gridDraft.theme === opt.value;
                                    return (
                                      <button
                                        key={opt.value}
                                        type="button"
                                        class={`combo-item ${selected ? "selected" : ""}`}
                                        onClick={() => {
                                          updateGridDraft({ theme: opt.value }, true);
                                          setThemeMenuOpen(false);
                                        }}
                                      >
                                        <span class="combo-item-label">{opt.label}</span>
                                        {selected && (<span class="combo-item-check">✓</span>)}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          </div>
                          <div class="form-field">
                            <label class="form-label">字体</label>
                            <input
                              class="input"
                              value={gridDraft.font_family}
                              onInput={(e) =>
                                updateGridDraft({ font_family: e.currentTarget.value })}
                            />
                          </div>
                          <div class="form-field">
                            <label class="form-label">字号 (9 - 36)</label>
                            <input
                              type="number"
                              min={9}
                              max={36}
                              class="input"
                              value={fontSizeInput}
                              onInput={(e) => {
                                const raw = e.currentTarget.value;
                                setFontSizeInput(raw);
                                if (raw.trim() === "") return;
                                const v = Number(raw);
                                if (Number.isFinite(v)) updateGridDraft({ font_size: v });
                              }}
                              onBlur={() => {
                                const v = fontSizeInput.trim() === "" ? DEFAULT_GRID_CONFIG.font_size : Number(fontSizeInput);
                                const clamped = clampFontSize(v);
                                setFontSizeInput(String(clamped));
                                updateGridDraft({ font_size: clamped }, true);
                              }}
                            />
                          </div>
                          <div class="form-field">
                            <label class="form-label">行高 (20 - 96)</label>
                            <input
                              type="number"
                              min={20}
                              max={96}
                              class="input"
                              value={rowHeightInput}
                              onInput={(e) => {
                                const raw = e.currentTarget.value;
                                setRowHeightInput(raw);
                                if (raw.trim() === "") return;
                                const v = Number(raw);
                                if (Number.isFinite(v)) updateGridDraft({ row_height: v });
                              }}
                              onBlur={() => {
                                const v = rowHeightInput.trim() === "" ? DEFAULT_GRID_CONFIG.row_height : Number(rowHeightInput);
                                const clamped = clampRowHeight(v);
                                setRowHeightInput(String(clamped));
                                updateGridDraft({ row_height: clamped }, true);
                              }}
                            />
                          </div>
                          <div class="form-field">
                            <label class="form-label">分组分隔符</label>
                            <input
                              class="input"
                              value={gridDraft.group_separator}
                              placeholder="留空不拆分"
                              onInput={(e) =>
                                updateGridDraft({ group_separator: e.currentTarget.value })}
                            />
                          </div>
                        </div>

                        <div class="check-row" style={{ marginTop: 12 }}>
                          <label class="check-label">
                            <input
                              type="checkbox"
                              checked={gridDraft.font_bold}
                              onChange={(e) =>
                                updateGridDraft({ font_bold: e.currentTarget.checked })}
                            />
                            粗体
                          </label>
                          <label class="check-label">
                            <input
                              type="checkbox"
                              checked={gridDraft.font_italic}
                              onChange={(e) =>
                                updateGridDraft({ font_italic: e.currentTarget.checked })}
                            />
                            斜体
                          </label>
                          <label class="check-label">
                            <input
                              type="checkbox"
                              checked={gridDraft.show_lines}
                              onChange={(e) =>
                                updateGridDraft({ show_lines: e.currentTarget.checked })}
                            />
                            显示网格线
                          </label>
                        </div>

                      </div>

                      <div class="panel-section">
                        <div class="panel-section-head">
                          <h3 class="panel-section-title">实时预览</h3>
                        </div>
                        <div
                          class={`appearance-preview ${gridDraft.show_lines ? "show-lines" : ""}`}
                        >
                          <div class="appearance-preview-head">
                            <div class="appearance-preview-cell row-num">#</div>
                            <div class="appearance-preview-cell">列 1</div>
                            <div class="appearance-preview-cell">列 2</div>
                            <div class="appearance-preview-cell">列 3</div>
                          </div>
                          {[
                            ["1", "示例名称 A", `分组1${gridDraft.group_separator ? ` ${gridDraft.group_separator.trim()} ` : ""}分组2`, "https://example.com"],
                            ["2", "示例名称 B", "默认分组", "备注文本 123"],
                          ].map(
                            ([num, c1, c2, c3]) => (
                              <div
                                key={num}
                                class="appearance-preview-row"
                                style={{
                                  height: Math.min(96, Math.max(20, gridDraft.row_height || 30)),
                                }}
                              >
                                <div class="appearance-preview-cell row-num">{num}</div>
                                <div class="appearance-preview-cell">{c1}</div>
                                <div class="appearance-preview-cell">{c2}</div>
                                <div class="appearance-preview-cell">{c3}</div>
                              </div>
                            ),
                          )}
                        </div>
                      </div>
                    </div>
                  </Fragment>
                )}
          </div>
        </div>

        <div class="modal-footer spread">
          <div>{isDirty && (<span class="dirty-badge">有未保存的改动</span>)}</div>
          <div class="toolbar-group">
            <button
              type="button"
              class="btn"
              disabled={saving || backupBusy}
              onClick={() => void requestClose()}
            >
              取消
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled={loading || saving || backupBusy}
              onClick={() => void handleSave()}
            >
              保存
            </button>
          </div>
        </div>
      </div>

      {confirmState &&
      (
        <ConfirmDialog
          key={confirmState.id}
          title={confirmState.title}
          message={confirmState.message}
          actions={confirmState.actions}
          onAction={closeConfirm}
          onCancel={() => closeConfirm("cancel")}
        />
      )}

      {inputState &&
      (
        <InputDialog
          title={inputState.title}
          initialValue={inputState.initialValue}
          placeholder={inputState.placeholder}
          onConfirm={inputState.onConfirm}
          onCancel={() => setInputState(null)}
        />
      )}
    </div>
  );
}
