import { Fragment, html, useCallback, useEffect, useMemo, useRef, useState } from "./lib/html.js";
import { getCurrentWindow, writeClipboardText } from "./lib/tauri.js";
import {
  FilterX,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Tag as TagIcon,
  Trash2,
} from "./lib/icons.js";
import { DataGrid } from "./components/DataGrid.js";
import { ConfirmDialog, ContextMenu, InputDialog } from "./components/Dialogs.js";
import { RowEditorModal } from "./components/RowEditorModal.js";
import { SettingsModal } from "./components/SettingsModal.js";
import { TagBar } from "./components/TagBar.js";
import { TagEditorModal } from "./components/TagEditorModal.js";
import { memoShallow } from "./lib/memo.js";
import {
  DEFAULT_GRID_CONFIG,
  api,
  emptyQuerySpec,
  errorMessage,
  hasAnyFilter,
  hasQuickQueryPair,
  splitGroupValues,
} from "./lib/api.js";

const MAX_UNDO = 10;

// 拖动 DataGrid / TagBar 的 props 未变时跳过重渲染（Toast、弹窗变化不再波及表格）
const MemoDataGrid = memoShallow(DataGrid);
const MemoTagBar = memoShallow(TagBar);

function useStableCallback(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args) => ref.current(...args), []);
}

// 独立的 Toast 组件：toast 文案变化只重渲染自身，不触发 App / DataGrid 重渲染
function ToastHost({ apiRef }) {
  const [msg, setMsg] = useState(null);
  const timerRef = useRef(null);
  useEffect(() => {
    apiRef.current = {
      show: (text) => {
        setMsg(text);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setMsg(null);
        }, 1800);
      },
    };
    return () => {
      apiRef.current = null;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [apiRef]);
  return msg ? html`<div class="toast">${msg}</div>` : null;
}

function columnsSignature(columns) {
  return JSON.stringify((columns ?? []).map((c) => ({ ...c, width_ratio: null })));
}

function applyGridAppearance(grid) {
  const root = document.documentElement;
  root.setAttribute("data-theme", grid.theme === "dark" ? "dark" : "light");
  const family = grid.font_family.trim()
    ? `"${grid.font_family.replace(/"/g, '\\"')}", "Segoe UI", system-ui, sans-serif`
    : `"Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif`;
  root.style.setProperty("--grid-font-family", family);
  root.style.setProperty("--grid-font-size", `${Math.min(36, Math.max(9, grid.font_size || 13))}px`);
  root.style.setProperty("--grid-font-weight", grid.font_bold ? "700" : "400");
  root.style.setProperty("--grid-font-style", grid.font_italic ? "italic" : "normal");
  root.style.setProperty("--grid-row-height", `${Math.min(96, Math.max(20, grid.row_height || 30))}px`);
}

function emptyView() {
  return {
    rows: [],
    total_count: 0,
    filtered: false,
    tags: [],
    tag_summaries: [],
    row_tags: [],
    group_tags: [],
    group_candidates: {},
  };
}

export default function App() {
  const gridRef = useRef(null);
  const filterTimerRef = useRef(null);
  const widthTimerRef = useRef(null);
  const toastApiRef = useRef(null);
  const loadSeqRef = useRef(0);
  const undoBusyRef = useRef(false);
  const themeBusyRef = useRef(false);
  const pendingWidthsRef = useRef(new Map());
  const dialogQueueRef = useRef([]);
  const dialogActiveRef = useRef(null);
  const dialogIdRef = useRef(0);

  const [ready, setReady] = useState(false);
  const [tables, setTables] = useState([]);
  const [activeGridConfig, setActiveGridConfig] = useState(DEFAULT_GRID_CONFIG);
  const [activeTableId, setActiveTableId] = useState(null);
  const [spec, setSpec] = useState(emptyQuerySpec);
  const [view, setView] = useState(emptyView);
  const [displayOrder, setDisplayOrder] = useState([]);
  const [focusedCell, setFocusedCell] = useState(null);
  const [selectedRowIds, setSelectedRowIds] = useState(() => new Set());
  const [undoStack, setUndoStack] = useState([]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rowEditorState, setRowEditorState] = useState(null);
  const [tagTarget, setTagTarget] = useState(null);
  const [contextMenu, setContextMenu] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [inputDialog, setInputDialog] = useState(null);

  const specRef = useRef(spec);
  specRef.current = spec;
  const activeTableIdRef = useRef(activeTableId);
  activeTableIdRef.current = activeTableId;
  const displayOrderRef = useRef(displayOrder);
  displayOrderRef.current = displayOrder;
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;
  const gridConfigRef = useRef(activeGridConfig);
  gridConfigRef.current = activeGridConfig;
  const tablesRef = useRef(tables);
  tablesRef.current = tables;
  const viewRowsRef = useRef(view.rows);
  viewRowsRef.current = view.rows;

  const showToast = useCallback((msg) => {
    toastApiRef.current?.show(msg);
  }, []);

  const flushPendingWidths = useCallback(async () => {
    if (widthTimerRef.current !== null) {
      window.clearTimeout(widthTimerRef.current);
      widthTimerRef.current = null;
    }
    const pending = pendingWidthsRef.current;
    if (pending.size === 0) return;
    const entries = Array.from(pending.entries());
    pending.clear();
    const results = await Promise.allSettled(
      entries.map(([tid, widths]) => api.saveColumnWidths(tid, widths)),
    );
    if (results.some((r) => r.status === "rejected")) {
      showToast("列宽保存失败");
    }
  }, [showToast]);

  const flushPendingWidthsRef = useRef(flushPendingWidths);
  flushPendingWidthsRef.current = flushPendingWidths;

  useEffect(() => {
    return () => {
      if (filterTimerRef.current !== null) window.clearTimeout(filterTimerRef.current);
      void flushPendingWidthsRef.current();
    };
  }, []);

  // 弹窗队列：同一时间只显示一个，alert 不会取消正在等待的 confirm（排队依次显示）
  const promptActions = useCallback(
    (title, message, actions) =>
      new Promise((resolve) => {
        const item = { id: ++dialogIdRef.current, title, message, actions, resolve };
        if (dialogActiveRef.current) {
          dialogQueueRef.current.push(item);
        } else {
          dialogActiveRef.current = item;
          setDialog(item);
        }
      }),
    [],
  );

  const closeDialog = useCallback((actionId) => {
    const cur = dialogActiveRef.current;
    if (!cur) return;
    const next = dialogQueueRef.current.shift() ?? null;
    dialogActiveRef.current = next;
    setDialog(next);
    cur.resolve(actionId);
  }, []);

  const showAlert = useCallback(
    (title, message) => {
      void promptActions(title, message, [{ id: "ok", label: "确定", variant: "primary" }]);
    },
    [promptActions],
  );

  const showConfirm = useCallback(
    async (title, message, confirmLabel = "确定", danger = false) => {
      const id = await promptActions(title, message, [
        { id: "cancel", label: "取消" },
        { id: "ok", label: confirmLabel, variant: danger ? "danger" : "primary" },
      ]);
      return id === "ok";
    },
    [promptActions],
  );

  const fetchTableView = useCallback(
    async (tableId, querySpec, resetSort) => {
      // 返回 null 表示：已过期（切表/被新请求取代）或加载失败；返回对象（rows 可为空）才代表真实结果。
      if (tableId !== activeTableIdRef.current) return null;
      const seq = ++loadSeqRef.current;
      try {
        const data = await api.loadTableView(tableId, querySpec, resetSort);
        if (seq !== loadSeqRef.current || tableId !== activeTableIdRef.current) return null;
        setView(data);
        const visibleIds = new Set(data.rows.map((r) => r.rid));
        setSelectedRowIds((prev) => {
          if (prev.size === 0) return prev;
          let changed = false;
          const next = new Set();
          for (const id of prev) {
            if (visibleIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
        setFocusedCell((prev) => (prev && !visibleIds.has(prev.rowId) ? null : prev));
        if (resetSort) {
          setDisplayOrder(data.rows.map((r) => r.rid));
        } else {
          setDisplayOrder((prev) => {
            if (prev.length === 0) return data.rows.map((r) => r.rid);
            // 未筛选时 data.rows 即全部行：清理已不存在的 rid；筛选时保留隐藏行的位置
            let base = prev;
            if (!data.filtered) {
              const present = new Set(data.rows.map((r) => r.rid));
              const pruned = prev.filter((id) => present.has(id));
              if (pruned.length !== prev.length) base = pruned;
            }
            const known = new Set(base);
            const appended = [];
            for (const row of data.rows) {
              if (!known.has(row.rid)) appended.push(row.rid);
            }
            return appended.length > 0 ? [...base, ...appended] : base;
          });
        }
        return data;
      } catch (err) {
        if (seq === loadSeqRef.current && tableId === activeTableIdRef.current) {
          showAlert("加载数据失败", errorMessage(err));
        }
        return null;
      }
    },
    [showAlert],
  );

  const switchTable = useCallback(
    async (tableId) => {
      if (filterTimerRef.current !== null) {
        window.clearTimeout(filterTimerRef.current);
        filterTimerRef.current = null;
      }
      // 切表前先把待保存的列宽落盘（不丢弃）
      void flushPendingWidthsRef.current();
      const seq = ++loadSeqRef.current;
      void seq;
      const nextSpec = emptyQuerySpec();
      setActiveTableId(tableId);
      activeTableIdRef.current = tableId;
      setSpec(nextSpec);
      specRef.current = nextSpec;
      setFocusedCell(null);
      setSelectedRowIds(new Set());
      setUndoStack([]);
      undoStackRef.current = [];
      setTagTarget(null);
      setRowEditorState(null);
      if (tableId === null) {
        setView(emptyView());
        setDisplayOrder([]);
        return;
      }
      await fetchTableView(tableId, nextSpec, true);
    },
    [fetchTableView],
  );

  // 初始化启动数据
  useEffect(() => {
    void api
      .getBootstrap()
      .then(async (payload) => {
        setTables(payload.tables);
        setActiveGridConfig(payload.config.grid);
        applyGridAppearance(payload.config.grid);
        const firstId = payload.tables[0]?.id ?? null;
        setActiveTableId(firstId);
        activeTableIdRef.current = firstId;
        if (firstId !== null) {
          await fetchTableView(firstId, emptyQuerySpec(), true);
        }
        setReady(true);
      })
      .catch((err) => {
        setReady(true);
        showAlert("初始化失败", errorMessage(err));
      })
      .finally(() => {
        window.requestAnimationFrame(() => {
          void api.showMainWindow().catch(() => undefined);
        });
      });
  }, [fetchTableView, showAlert]);

  // 监听非最大化状态下的窗口尺寸并防抖写入 config.json
  useEffect(() => {
    let disposed = false;
    let timer = null;
    let unlisten = null;
    let win;
    try {
      win = getCurrentWindow();
    } catch {
      return undefined;
    }
    void win
      .onResized(() => {
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(async () => {
          try {
            const maximized = await win.isMaximized();
            if (maximized || disposed) return;
            const [size, factor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
            const logicalW = Math.round(size.width / factor);
            const logicalH = Math.round(size.height / factor);
            if (logicalW >= 480 && logicalH >= 360) {
              await api.saveWindowSize(logicalW, logicalH);
            }
          } catch {
            // 忽略窗口关闭瞬间的 IPC 错误
          }
        }, 450);
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      if (unlisten) unlisten();
    };
  }, []);

  const activeTable = useMemo(
    () => tables.find((t) => t.id === activeTableId) ?? null,
    [activeTableId, tables],
  );

  // 严格维持 displayOrder，避免编辑/新增/筛选导致行顺序跳动
  const orderedRows = useMemo(() => {
    if (view.rows.length === 0) return [];
    const byId = new Map();
    for (const r of view.rows) byId.set(r.rid, r);
    const out = [];
    const placed = new Set();
    for (const rid of displayOrder) {
      const row = byId.get(rid);
      if (row) {
        out.push(row);
        placed.add(rid);
      }
    }
    for (const row of view.rows) {
      if (!placed.has(row.rid)) out.push(row);
    }
    return out;
  }, [displayOrder, view.rows]);

  const pushUndo = useCallback((entry) => {
    setUndoStack((prev) => {
      const next = [...prev, entry];
      const trimmed = next.length > MAX_UNDO ? next.slice(next.length - MAX_UNDO) : next;
      undoStackRef.current = trimmed;
      return trimmed;
    });
  }, []);

  const handleUndo = useCallback(async () => {
    if (undoBusyRef.current) return;
    const tableId = activeTableIdRef.current;
    const stack = undoStackRef.current;
    if (tableId === null || stack.length === 0) return;
    const entry = stack[stack.length - 1];
    undoBusyRef.current = true;
    try {
      if (entry.kind === "cells") {
        if (entry.revertPatches.length > 0 || entry.purgedGroupTags.length > 0) {
          await api.undoCellsBatch(tableId, entry.revertPatches, entry.purgedGroupTags);
        }
        if (activeTableIdRef.current !== tableId) return;
        setUndoStack((prev) => {
          const next = prev.filter((item) => item !== entry);
          undoStackRef.current = next;
          return next;
        });
        await fetchTableView(tableId, specRef.current, false);
        showToast("已撤销编辑");
      } else {
        await api.restoreDeletedRows(tableId, entry.snapshot);
        if (activeTableIdRef.current !== tableId) return;
        setDisplayOrder((prev) => {
          const base = [...entry.previousOrder];
          const seen = new Set(base);
          for (const id of prev) {
            if (!seen.has(id)) {
              seen.add(id);
              base.push(id);
            }
          }
          return base;
        });
        setUndoStack((prev) => {
          const next = prev.filter((item) => item !== entry);
          undoStackRef.current = next;
          return next;
        });
        const restoredIds = entry.snapshot.deleted_rows.map((r) => r.rid);
        const nextData = await fetchTableView(tableId, specRef.current, false);
        if (activeTableIdRef.current !== tableId) return;
        const visibleSet = new Set((nextData?.rows ?? []).map((r) => r.rid));
        const visibleRestored = restoredIds.filter((id) => visibleSet.has(id));
        if (visibleRestored.length > 0) {
          setSelectedRowIds(new Set(visibleRestored));
          setFocusedCell({ rowId: visibleRestored[0], colIndex: focusedCell?.colIndex ?? 0 });
        }
        showToast(`已恢复 ${restoredIds.length} 行`);
      }
    } catch (err) {
      if (activeTableIdRef.current === tableId) {
        showAlert("撤销失败", errorMessage(err));
      }
    } finally {
      undoBusyRef.current = false;
    }
  }, [fetchTableView, focusedCell?.colIndex, showAlert, showToast]);

  // 窗口级快捷键（对齐 WPF MainWindow.OnWindowPreviewKeyDown）：
  // Ctrl+F 快捷查询（同时阻止 WebView 原生查找）、Ctrl+Z 撤销、Ctrl+N 新建行、Ctrl+Shift+C 清除筛选
  const shortcutsRef = useRef({
    canQuickQuery: false,
    canAddRow: false,
    canEditRow: false,
    filteredActive: false,
    handleQuickQuery: () => {},
    handleClearFilters: () => {},
    handleOpenEditRow: () => {},
  });

  const hasModal = Boolean(
    settingsOpen || rowEditorState || tagTarget || dialog || inputDialog || contextMenu,
  );

  useEffect(() => {
    document.body.classList.toggle("modal-open", hasModal);
    return () => {
      document.body.classList.remove("modal-open");
    };
  }, [hasModal]);

  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const lower = (e.key || "").toLowerCase();
      const target = e.target;
      const isCellEditing = Boolean(target?.classList?.contains?.("cell-editor"));
      const isTextInput = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable),
      );

      if (mod && !e.altKey && !e.shiftKey && lower === "f") {
        // 阻止浏览器/WebView2 弹出原生查找栏
        e.preventDefault();
        e.stopPropagation();
        if (hasModal || isCellEditing) return;
        if (shortcutsRef.current.canQuickQuery) {
          void shortcutsRef.current.handleQuickQuery();
        }
        return;
      }

      if (hasModal) return;

      if (mod && e.shiftKey && !e.altKey && lower === "c") {
        if (isTextInput) return;
        if (shortcutsRef.current.filteredActive) {
          e.preventDefault();
          shortcutsRef.current.handleClearFilters();
        }
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && lower === "n") {
        if (isTextInput) return;
        if (shortcutsRef.current.canAddRow) {
          e.preventDefault();
          setRowEditorState({ mode: "add" });
        }
        return;
      }

      if (mod && !e.shiftKey && !e.altKey && lower === "e") {
        if (isTextInput) return;
        if (shortcutsRef.current.canEditRow) {
          e.preventDefault();
          shortcutsRef.current.handleOpenEditRow();
        }
        return;
      }

      if (isTextInput) return;

      if (mod && !e.shiftKey && !e.altKey && lower === "z") {
        e.preventDefault();
        void handleUndo();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleUndo, hasModal]);

  const scheduleFilterQuery = useCallback(
    (nextSpec, immediate) => {
      setSpec(nextSpec);
      specRef.current = nextSpec;
      const tableId = activeTableIdRef.current;
      if (tableId === null) return;
      if (filterTimerRef.current !== null) {
        window.clearTimeout(filterTimerRef.current);
        filterTimerRef.current = null;
      }
      if (immediate) {
        void fetchTableView(tableId, nextSpec, false);
      } else {
        filterTimerRef.current = window.setTimeout(() => {
          filterTimerRef.current = null;
          void fetchTableView(tableId, nextSpec, false);
        }, 120);
      }
    },
    [fetchTableView],
  );

  const handleColumnFilterChange = useCallback(
    (columnId, value, immediate = false) => {
      const prev = specRef.current;
      const nextFilters = { ...prev.column_filters };
      const key = String(columnId);
      if (value.length === 0) {
        delete nextFilters[key];
      } else {
        nextFilters[key] = value;
      }
      const clearQuick = prev.quick_filter_column_id === columnId;
      scheduleFilterQuery(
        {
          ...prev,
          column_filters: nextFilters,
          quick_filter_column_id: clearQuick ? null : prev.quick_filter_column_id,
          quick_filter_text: clearQuick ? null : prev.quick_filter_text,
        },
        immediate,
      );
    },
    [scheduleFilterQuery],
  );

  const handleToggleEmptyColumn = useCallback(
    (columnId) => {
      const prev = specRef.current;
      const exists = prev.empty_columns.includes(columnId);
      const nextEmpty = exists
        ? prev.empty_columns.filter((id) => id !== columnId)
        : [...prev.empty_columns, columnId];
      const nextFilters = { ...prev.column_filters };
      let nextQuickCol = prev.quick_filter_column_id;
      let nextQuickText = prev.quick_filter_text;
      if (!exists) {
        delete nextFilters[String(columnId)];
        if (nextQuickCol === columnId) {
          nextQuickCol = null;
          nextQuickText = null;
        }
      }
      scheduleFilterQuery(
        {
          ...prev,
          empty_columns: nextEmpty,
          column_filters: nextFilters,
          quick_filter_column_id: nextQuickCol,
          quick_filter_text: nextQuickText,
        },
        true,
      );
    },
    [scheduleFilterQuery],
  );

  const handleToggleTagFilter = useCallback(
    (tagName) => {
      const prev = specRef.current;
      const nextTag = prev.tag_filter === tagName ? null : tagName;
      scheduleFilterQuery({ ...prev, tag_filter: nextTag }, true);
    },
    [scheduleFilterQuery],
  );

  const handleClearFilters = useCallback(() => {
    scheduleFilterQuery(emptyQuerySpec(), true);
  }, [scheduleFilterQuery]);

  const handleInsertRow = useCallback(
    async (values) => {
      const tableId = activeTableIdRef.current;
      if (tableId === null) return;
      const newRid = await api.insertRow(tableId, values);
      setDisplayOrder((prev) => [...prev, newRid]);
      const data = await fetchTableView(tableId, specRef.current, false);
      if (data && data.rows.some((r) => r.rid === newRid)) {
        setFocusedCell({ rowId: newRid, colIndex: 0 });
        setSelectedRowIds(new Set([newRid]));
        window.requestAnimationFrame(() => gridRef.current?.scrollToRowId(newRid));
      } else if (data) {
        showToast("已添加行（当前筛选条件下已隐藏）");
      }
    },
    [fetchTableView, showToast],
  );

  const handleCommitCellEdit = useCallback(
    async (patches, options = {}) => {
      const table = tablesRef.current.find((t) => t.id === activeTableIdRef.current) ?? null;
      if (!table || patches.length === 0) return;
      const colIdxById = new Map();
      table.columns.forEach((c, idx) => colIdxById.set(c.id, idx));
      const rowById = new Map();
      viewRowsRef.current.forEach((r) => rowById.set(r.rid, r));

      const revertPatches = [];
      let skipped = 0;
      for (const p of patches) {
        const row = rowById.get(p.row_id);
        const colIdx = colIdxById.get(p.column_id);
        if (!row || colIdx === undefined) {
          skipped += 1;
          continue;
        }
        revertPatches.push({
          row_id: p.row_id,
          column_id: p.column_id,
          value: row.values[colIdx] ?? "",
        });
      }
      if (skipped > 0) {
        console.warn(`[DataManager] ${skipped} cell patch(es) had no local snapshot for undo`);
      }
      try {
        const purgedGroupTags = await api.updateCellsBatch(table.id, patches);
        if (activeTableIdRef.current !== table.id) return;
        if (revertPatches.length > 0 || purgedGroupTags.length > 0) {
          pushUndo({ kind: "cells", revertPatches, purgedGroupTags });
        }
        await fetchTableView(table.id, specRef.current, false);
      } catch (err) {
        if (options.rethrow) {
          throw err;
        }
        showAlert("保存单元格失败", errorMessage(err));
      }
    },
    [fetchTableView, pushUndo, showAlert],
  );

  const handleDeleteSelected = useCallback(async () => {
    const tableId = activeTableIdRef.current;
    if (tableId === null) return;
    const visibleIds = new Set(orderedRows.map((r) => r.rid));
    const rawTargets =
      selectedRowIds.size > 0
        ? Array.from(selectedRowIds)
        : focusedCell
          ? [focusedCell.rowId]
          : [];
    const targetIds = rawTargets.filter((id) => visibleIds.has(id));
    if (targetIds.length === 0) return;
    const prevOrder = [...displayOrderRef.current];
    const firstRemovedIdx = orderedRows.findIndex((r) => targetIds.includes(r.rid));
    const removedSet = new Set(targetIds);

    try {
      const snapshot = await api.deleteRows(tableId, targetIds);
      if (snapshot.deleted_rows.length === 0) return;
      if (activeTableIdRef.current !== tableId) return;
      pushUndo({ kind: "delete_rows", snapshot, previousOrder: prevOrder });
      setDisplayOrder((prev) => prev.filter((id) => !removedSet.has(id)));
      const nextData = await fetchTableView(tableId, specRef.current, false);
      if (!nextData || activeTableIdRef.current !== tableId) return;
      const remaining = nextData.rows.filter((r) => !removedSet.has(r.rid));
      if (remaining.length === 0) {
        setFocusedCell(null);
        setSelectedRowIds(new Set());
      } else {
        const nextRow =
          orderedRows.find((r, idx) => idx > firstRemovedIdx && !removedSet.has(r.rid)) ??
          [...orderedRows].reverse().find((r) => !removedSet.has(r.rid)) ??
          remaining[0];
        setFocusedCell({ rowId: nextRow.rid, colIndex: focusedCell?.colIndex ?? 0 });
        setSelectedRowIds(new Set([nextRow.rid]));
      }
    } catch (err) {
      showAlert("删除行失败", errorMessage(err));
    }
  }, [fetchTableView, focusedCell, orderedRows, pushUndo, selectedRowIds, showAlert]);

  const handleQuickQuery = useCallback(async () => {
    const tableId = activeTableIdRef.current;
    if (tableId === null) return;
    try {
      const res = await api.quickQuery(tableId);
      if (res.outcome === "exact") {
        const visible = orderedRows.some((r) => r.rid === res.row_id);
        if (!visible && hasAnyFilter(specRef.current)) {
          const cleared = emptyQuerySpec();
          setSpec(cleared);
          specRef.current = cleared;
          await fetchTableView(tableId, cleared, false);
        }
        const quickColIdx = Math.max(
          0,
          activeTable?.columns.findIndex((c) => c.is_quick) ?? 0,
        );
        setFocusedCell({ rowId: res.row_id, colIndex: quickColIdx });
        setSelectedRowIds(new Set([res.row_id]));
        window.requestAnimationFrame(() => {
          gridRef.current?.scrollToRowId(res.row_id);
          gridRef.current?.focus();
        });
      } else if (res.outcome === "fuzzy") {
        const nextSpec = {
          ...emptyQuerySpec(),
          quick_filter_column_id: res.column_id,
          quick_filter_text: res.filter_text,
        };
        scheduleFilterQuery(nextSpec, true);
      } else {
        showAlert("快捷查询", "未找到匹配记录。");
      }
    } catch (err) {
      showAlert("快捷查询失败", errorMessage(err));
    }
  }, [activeTable, fetchTableView, orderedRows, scheduleFilterQuery, showAlert]);

  const handleOpenEditRow = useCallback(
    (explicitRow = null) => {
      if (!activeTable || activeTable.columns.length === 0) return;
      let row = explicitRow;
      if (!row && focusedCell) {
        row = orderedRows.find((r) => r.rid === focusedCell.rowId) ?? null;
      }
      if (!row && selectedRowIds.size > 0) {
        row = orderedRows.find((r) => selectedRowIds.has(r.rid)) ?? null;
      }
      if (!row) return;
      setRowEditorState({ mode: "edit", rowId: row.rid, values: [...row.values] });
    },
    [activeTable, focusedCell, orderedRows, selectedRowIds],
  );

  const handleUpdateRow = useCallback(
    async (rowId, nextValues) => {
      const table = activeTable;
      if (!table) return;
      const existing = orderedRows.find((r) => r.rid === rowId);
      if (!existing) return;
      const patches = [];
      table.columns.forEach((col, idx) => {
        const nextVal = nextValues[idx] ?? "";
        if ((existing.values[idx] ?? "") !== nextVal) {
          patches.push({ row_id: rowId, column_id: col.id, value: nextVal });
        }
      });
      if (patches.length === 0) return;
      await handleCommitCellEdit(patches, { rethrow: true });
    },
    [activeTable, handleCommitCellEdit, orderedRows],
  );

  const handleOpenTagModal = useCallback(() => {
    if (!activeTable || !focusedCell) return;
    const colIdx = focusedCell.colIndex;
    const col = activeTable.columns[colIdx];
    if (!col) return;
    const rowIdx = orderedRows.findIndex((r) => r.rid === focusedCell.rowId);
    if (rowIdx === -1) return;
    const targetRows =
      selectedRowIds.size > 1 && selectedRowIds.has(focusedCell.rowId)
        ? orderedRows.filter((r) => selectedRowIds.has(r.rid))
        : [orderedRows[rowIdx]];
    setTagTarget({
      rowId: targetRows[0].rid,
      rowIds: targetRows.map((r) => r.rid),
      rowDisplayIndex: rowIdx + 1,
      column: col,
      cellValue: targetRows[0].values[colIdx] ?? "",
      cellValues: targetRows.map((r) => r.values[colIdx] ?? ""),
    });
  }, [activeTable, focusedCell, orderedRows, selectedRowIds]);

  const handleDeleteTagWithConfirm = useCallback(
    async (tag) => {
      const tableId = activeTableIdRef.current;
      if (tableId === null) return;
      const affected = await api.countTagAffectedRows(tableId, tag.id);
      const ok = await showConfirm(
        "删除标签",
        `确定彻底删除标签「${tag.name}」？共关联 ${affected} 行。`,
        "删除",
        true,
      );
      if (!ok) return;
      await api.deleteTag(tableId, tag.id);
      if (specRef.current.tag_filter === tag.name) {
        const nextSpec = { ...specRef.current, tag_filter: null };
        setSpec(nextSpec);
        specRef.current = nextSpec;
      }
      await fetchTableView(tableId, specRef.current, false);
    },
    [fetchTableView, showConfirm],
  );

  const handleTagContextMenu = useCallback(
    (e, tag) => {
      const tableId = activeTableIdRef.current;
      if (tableId === null) return;
      setContextMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          {
            type: "item",
            id: "rename",
            label: "重命名",
            onSelect: () => {
              setInputDialog({
                title: "重命名标签",
                initialValue: tag.name,
                placeholder: "输入新标签名",
                onConfirm: async (val) => {
                  try {
                    await api.renameTag(tableId, tag.id, val);
                    const trimmed = val.trim();
                    if (specRef.current.tag_filter === tag.name) {
                      const nextSpec = { ...specRef.current, tag_filter: trimmed };
                      setSpec(nextSpec);
                      specRef.current = nextSpec;
                    }
                    await fetchTableView(tableId, specRef.current, false);
                    setInputDialog(null);
                    return null;
                  } catch (err) {
                    return errorMessage(err);
                  }
                },
              });
            },
          },
          {
            type: "item",
            id: "clear",
            label: "移除标签",
            onSelect: () => {
              void (async () => {
                try {
                  await api.clearTagUsages(tableId, tag.id);
                  if (specRef.current.tag_filter === tag.name) {
                    const nextSpec = { ...specRef.current, tag_filter: null };
                    setSpec(nextSpec);
                    specRef.current = nextSpec;
                  }
                } finally {
                  await fetchTableView(tableId, specRef.current, false);
                }
              })().catch((err) => showAlert("移除标签失败", errorMessage(err)));
            },
          },
          { type: "separator", id: "sep" },
          {
            type: "item",
            id: "delete",
            label: "删除标签",
            danger: true,
            onSelect: () => {
              void handleDeleteTagWithConfirm(tag).catch((err) =>
                showAlert("删除标签失败", errorMessage(err)),
              );
            },
          },
        ],
      });
    },
    [fetchTableView, handleDeleteTagWithConfirm, showAlert],
  );

  const handleCellContextMenu = useCallback(
    (e, row, colIndex, col) => {
      const tableId = activeTableIdRef.current;
      if (tableId === null) return;
      const val = row.values[colIndex] ?? "";
      const rowDisplayIndex = orderedRows.findIndex((r) => r.rid === row.rid) + 1;
      const targetRows =
        selectedRowIds.size > 1 && selectedRowIds.has(row.rid)
          ? orderedRows.filter((r) => selectedRowIds.has(r.rid))
          : [row];
      const targetRowIds = targetRows.map((r) => r.rid);
      const targetCellValues = targetRows.map((r) => r.values[colIndex] ?? "");
      const tagById = new Map();
      view.tags.forEach((t) => tagById.set(t.id, t));

      const allGroupParts = [];
      if (col.is_group) {
        const seenParts = new Set();
        for (const rawVal of targetCellValues) {
          for (const part of splitGroupValues(rawVal, activeGridConfig.group_separator)) {
            if (!seenParts.has(part)) {
              seenParts.add(part);
              allGroupParts.push(part);
            }
          }
        }
      }

      const entries = [
        {
          type: "item",
          id: "edit-row",
          label: "编辑整行 (Ctrl+E / F2)",
          onSelect: () => handleOpenEditRow(row),
        },
        {
          type: "item",
          id: "edit",
          label: "编辑单元格 (Enter)",
          onSelect: () => gridRef.current?.startEditingFocused(),
        },
        { type: "separator", id: "sep-tag-top" },
        {
          type: "item",
          id: "add-tag",
          label: targetRowIds.length > 1 ? `添加标签（已选 ${targetRowIds.length} 行）` : "添加标签",
          disabled: col.is_group && allGroupParts.length === 0,
          onSelect: () => {
            setTagTarget({
              rowId: row.rid,
              rowIds: targetRowIds,
              rowDisplayIndex,
              column: col,
              cellValue: val,
              cellValues: targetCellValues,
            });
          },
        },
      ];

      if (col.is_group) {
        const partSet = new Set(allGroupParts);
        const tagToParts = new Map();
        for (const link of view.group_tags) {
          if (link.column_id === col.id && partSet.has(link.group_value)) {
            const list = tagToParts.get(link.tag_id) ?? [];
            list.push(link.group_value);
            tagToParts.set(link.tag_id, list);
          }
        }
        const groupEntries = [];
        for (const [tagId, matchedParts] of tagToParts.entries()) {
          const t = tagById.get(tagId);
          if (!t) continue;
          groupEntries.push({
            type: "item",
            id: `rm-g-${t.id}`,
            label:
              matchedParts.length > 1
                ? `移除标签：${t.name}（${matchedParts.length} 个分组值）`
                : `移除标签：${t.name}`,
            onSelect: () => {
              void (async () => {
                try {
                  for (const part of matchedParts) {
                    await api.removeGroupTag(tableId, col.id, part, t.id);
                  }
                } finally {
                  await fetchTableView(tableId, specRef.current, false);
                }
              })().catch((err) => showAlert("移除标签失败", errorMessage(err)));
            },
          });
        }
        if (groupEntries.length > 0) {
          entries.push({ type: "separator", id: "sep-tags" }, ...groupEntries);
        }
      } else {
        const rowIdSet = new Set(targetRowIds);
        const tagToRowIds = new Map();
        for (const link of view.row_tags) {
          if (rowIdSet.has(link.row_id)) {
            const list = tagToRowIds.get(link.tag_id) ?? [];
            list.push(link.row_id);
            tagToRowIds.set(link.tag_id, list);
          }
        }
        const rowEntries = [];
        for (const [tagId, matchedRowIds] of tagToRowIds.entries()) {
          const t = tagById.get(tagId);
          if (!t) continue;
          rowEntries.push({
            type: "item",
            id: `rm-r-${t.id}`,
            label:
              matchedRowIds.length > 1
                ? `移除标签：${t.name}（${matchedRowIds.length} 行）`
                : `移除标签：${t.name}`,
            onSelect: () => {
              void (async () => {
                try {
                  for (const rid of matchedRowIds) {
                    await api.removeRowTag(tableId, rid, t.id);
                  }
                } finally {
                  await fetchTableView(tableId, specRef.current, false);
                }
              })().catch((err) => showAlert("移除标签失败", errorMessage(err)));
            },
          });
        }
        if (rowEntries.length > 0) {
          entries.push({ type: "separator", id: "sep-tags" }, ...rowEntries);
        }
      }

      entries.push(
        { type: "separator", id: "sep-copy" },
        {
          type: "item",
          id: "copy",
          label: "复制 (Ctrl+C)",
          onSelect: () => {
            gridRef.current?.copySelection();
          },
        },
      );

      const selectedUrls =
        gridRef.current?.getSelectedUrls(row.rid, colIndex) ??
        (col.is_url && val.trim().length > 0 ? [val.trim()] : []);
      if (selectedUrls.length > 0) {
        entries.push({
          type: "item",
          id: "open-url",
          label: selectedUrls.length > 1 ? `打开链接 (${selectedUrls.length})` : "打开链接",
          onSelect: () => {
            void (async () => {
              if (selectedUrls.length > 10) {
                const ok = await showConfirm(
                  "批量打开链接",
                  `即将使用默认浏览器打开 ${selectedUrls.length} 个链接，确定继续吗？`,
                  "打开",
                );
                if (!ok) return;
              }
              const errors = [];
              for (const url of selectedUrls) {
                try {
                  await api.openUrl(url);
                } catch (err) {
                  errors.push(`${url}：${errorMessage(err)}`);
                }
              }
              if (errors.length > 0) {
                showAlert("部分链接打开失败", errors.slice(0, 5).join("\n"));
              }
            })();
          },
        });
      }

      entries.push(
        { type: "separator", id: "sep-del" },
        {
          type: "item",
          id: "delete-rows",
          label: selectedRowIds.size > 1 ? `删除选中行 (${selectedRowIds.size})` : "删除行",
          danger: true,
          onSelect: () => void handleDeleteSelected(),
        },
      );

      setContextMenu({ x: e.clientX, y: e.clientY, entries });
    },
    [
      activeGridConfig.group_separator,
      fetchTableView,
      handleDeleteSelected,
      handleOpenEditRow,
      orderedRows,
      selectedRowIds,
      showAlert,
      showConfirm,
      view.group_tags,
      view.row_tags,
      view.tags,
    ],
  );

  const handleSaveColumnWidths = useCallback((widths) => {
    const tableId = activeTableIdRef.current;
    if (tableId === null) return;
    const ratioMap = new Map(widths.map((w) => [w.column_id, w.width_ratio]));
    setTables((prev) =>
      prev.map((t) =>
        t.id === tableId
          ? {
              ...t,
              columns: t.columns.map((c) =>
                ratioMap.has(c.id) ? { ...c, width_ratio: ratioMap.get(c.id) ?? null } : c,
              ),
            }
          : t,
      ),
    );
    pendingWidthsRef.current.set(tableId, widths);
    if (widthTimerRef.current !== null) window.clearTimeout(widthTimerRef.current);
    widthTimerRef.current = window.setTimeout(() => {
      widthTimerRef.current = null;
      void flushPendingWidthsRef.current();
    }, 250);
  }, []);

  const handleOpenSettings = useCallback(async () => {
    await flushPendingWidthsRef.current();
    setSettingsOpen(true);
  }, []);

  const handleToggleTheme = useCallback(async () => {
    if (themeBusyRef.current) return;
    themeBusyRef.current = true;
    const prevGrid = gridConfigRef.current;
    const nextTheme = prevGrid.theme === "dark" ? "light" : "dark";
    const nextGrid = { ...prevGrid, theme: nextTheme };
    setActiveGridConfig(nextGrid);
    applyGridAppearance(nextGrid);
    try {
      await api.saveTheme(nextTheme);
    } catch {
      setActiveGridConfig((cur) => {
        const reverted = { ...cur, theme: prevGrid.theme };
        applyGridAppearance(reverted);
        return reverted;
      });
      showToast("主题保存失败");
    } finally {
      themeBusyRef.current = false;
    }
  }, [showToast]);

  const handleSettingsCommitted = useCallback(
    (payload, preferredTableId) => {
      const prevActiveId = activeTableIdRef.current;
      const prevTable = tablesRef.current.find((t) => t.id === prevActiveId) ?? null;
      const prevSep = gridConfigRef.current.group_separator;
      setSettingsOpen(false);
      setTables(payload.tables);
      setActiveGridConfig(payload.config.grid);
      applyGridAppearance(payload.config.grid);
      const nextId =
        preferredTableId !== null && payload.tables.some((t) => t.id === preferredTableId)
          ? preferredTableId
          : prevActiveId !== null && payload.tables.some((t) => t.id === prevActiveId)
            ? prevActiveId
            : (payload.tables[0]?.id ?? null);
      const nextTable = payload.tables.find((t) => t.id === nextId) ?? null;
      const sameTable = nextId !== null && nextId === prevActiveId && prevTable && nextTable;
      const sameColumns =
        sameTable && columnsSignature(prevTable.columns) === columnsSignature(nextTable.columns);
      const sameSep = prevSep === payload.config.grid.group_separator;
      if (sameTable && sameColumns && sameSep) {
        // 仅改了外观或其它表，保留当前筛选/选区/撤销栈
        return;
      }
      if (sameTable && sameColumns && !sameSep) {
        // 仅分隔符变化，刷新视图即可，不必清空选区与撤销栈
        void fetchTableView(nextId, specRef.current, false);
        return;
      }
      void switchTable(nextId);
    },
    [fetchTableView, switchTable],
  );

  const handleSettingsDiscarded = useCallback((payload) => {
    setSettingsOpen(false);
    setTables(payload.tables);
    setActiveGridConfig(payload.config.grid);
    applyGridAppearance(payload.config.grid);
  }, []);

  const stableSelectionChange = useStableCallback((focused, selected) => {
    setFocusedCell(focused);
    setSelectedRowIds(selected);
  });
  const stableDeleteSelected = useStableCallback(() => {
    void handleDeleteSelected();
  });
  const stableOpenUrl = useStableCallback((url) => {
    void api.openUrl(url).catch((err) => showAlert("打开链接失败", errorMessage(err)));
  });
  const stableCellContextMenu = useStableCallback((e, row, colIndex, col) => {
    handleCellContextMenu(e, row, colIndex, col);
  });
  const stableEditRow = useStableCallback(() => {
    handleOpenEditRow();
  });
  const stableGridAlert = useStableCallback((title, msg) => {
    showAlert(title, msg);
  });

  const canQuickQuery = hasQuickQueryPair(activeTable);
  const filteredActive = hasAnyFilter(spec);
  const canAddRow = Boolean(activeTable && activeTable.columns.length > 0);
  const orderedRowIdSet = useMemo(() => new Set(orderedRows.map((r) => r.rid)), [orderedRows]);
  const focusedVisible = Boolean(focusedCell && orderedRowIdSet.has(focusedCell.rowId));
  const canTag = Boolean(activeTable && focusedVisible);
  const canDelete = Boolean(activeTable && (selectedRowIds.size > 0 || focusedVisible));

  shortcutsRef.current = {
    canQuickQuery,
    canAddRow,
    canEditRow: Boolean(activeTable && activeTable.columns.length > 0 && (selectedRowIds.size > 0 || focusedCell)),
    filteredActive,
    handleQuickQuery,
    handleClearFilters,
    handleOpenEditRow,
  };

  return html`
    <div class="app-shell">
      <header class="toolbar">
        <div class="toolbar-group">
          <button
            type="button"
            class="btn btn-icon"
            title="设置"
            aria-label="设置"
            onClick=${handleOpenSettings}
          >
            <${Settings} size=${15} />
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            title=${activeGridConfig.theme === "dark" ? "切换浅色" : "切换深色"}
            aria-label="切换主题"
            onClick=${() => void handleToggleTheme()}
          >
            ${activeGridConfig.theme === "dark"
              ? html`<${Sun} size=${15} />`
              : html`<${Moon} size=${15} />`}
          </button>
        </div>

        <div class="toolbar-group">
          <button
            type="button"
            class="btn"
            title="添加新行 (Ctrl+N)"
            disabled=${!canAddRow}
            onClick=${() => setRowEditorState({ mode: "add" })}
          >
            <${Plus} size=${14} />
            添加
          </button>
          <button type="button" class="btn" disabled=${!canTag} onClick=${handleOpenTagModal}>
            <${TagIcon} size=${13} />
            添加标签
          </button>
          <button
            type="button"
            class="btn"
            disabled=${!canDelete}
            onClick=${() => void handleDeleteSelected()}
          >
            <${Trash2} size=${13} />
            删除行
          </button>
          ${canQuickQuery &&
          html`
            <button
              type="button"
              class="btn btn-primary"
              title="快捷查询 (Ctrl+F)"
              onClick=${() => void handleQuickQuery()}
            >
              <${Search} size=${13} />
              快捷查询
            </button>
          `}
          ${filteredActive &&
          html`
            <button
              type="button"
              class="btn"
              title="清除所有筛选 (Ctrl+Shift+C)"
              onClick=${handleClearFilters}
            >
              <${FilterX} size=${13} />
              清除筛选
            </button>
          `}
        </div>
      </header>

      <div class="app-body">
        <aside class="sidebar">
          ${!ready
            ? null
            : tables.length === 0
              ? html`<div class="sidebar-empty">点击齿轮建表</div>`
              : tables.map(
                  (t) => html`
                    <button
                      key=${t.id}
                      type="button"
                      class=${`sidebar-item ${t.id === activeTableId ? "active" : ""}`}
                      title=${t.name}
                      onClick=${() => {
                        if (t.id !== activeTableId) void switchTable(t.id);
                      }}
                    >
                      <span class="sidebar-item-label">${t.name}</span>
                    </button>
                  `,
                )}
        </aside>

        <main class="workspace">
          ${!activeTable
            ? html`<div class="workspace-empty">${ready ? "点击齿轮建表" : ""}</div>`
            : activeTable.columns.length === 0
              ? html`<div class="workspace-empty">当前表暂无列</div>`
              : html`
                  <${Fragment}>
                    <${MemoTagBar}
                      tags=${view.tag_summaries}
                      activeTag=${spec.tag_filter}
                      onToggleTag=${handleToggleTagFilter}
                      onTagContextMenu=${handleTagContextMenu}
                    />
                    <${MemoDataGrid}
                      apiRef=${gridRef}
                      tableId=${activeTable.id}
                      columns=${activeTable.columns}
                      rows=${orderedRows}
                      rowHeight=${activeGridConfig.row_height}
                      showLines=${activeGridConfig.show_lines}
                      groupSeparator=${activeGridConfig.group_separator}
                      columnFilters=${spec.column_filters}
                      emptyColumns=${spec.empty_columns}
                      quickFilterColumnId=${spec.quick_filter_column_id}
                      quickFilterText=${spec.quick_filter_text}
                      groupCandidates=${view.group_candidates}
                      tags=${view.tags}
                      rowTags=${view.row_tags}
                      groupTags=${view.group_tags}
                      focusedCell=${focusedCell}
                      selectedRowIds=${selectedRowIds}
                      onSelectionChange=${stableSelectionChange}
                      onColumnFilterChange=${handleColumnFilterChange}
                      onToggleEmptyColumn=${handleToggleEmptyColumn}
                      onCommitCellEdit=${handleCommitCellEdit}
                      onDeleteSelected=${stableDeleteSelected}
                      onOpenUrl=${stableOpenUrl}
                      onSaveColumnWidths=${handleSaveColumnWidths}
                      onCellContextMenu=${stableCellContextMenu}
                      onEditRow=${stableEditRow}
                      onAlert=${stableGridAlert}
                    />
                    <footer class="status-bar">
                      <div class="status-bar-group">
                        <span>
                          ${view.filtered
                            ? `${orderedRows.length} / ${view.total_count} 行`
                            : `${view.total_count} 行`}
                        </span>
                        ${selectedRowIds.size > 0 && html`<span>已选 ${selectedRowIds.size} 行</span>`}
                      </div>
                      <div class="status-bar-group">
                        ${undoStack.length > 0 && html`<span>可撤销 ${undoStack.length}</span>`}
                      </div>
                    </footer>
                  <//>
                `}
        </main>
      </div>

      ${rowEditorState &&
      activeTable &&
      html`
        <${RowEditorModal}
          mode=${rowEditorState.mode}
          initialValues=${rowEditorState.mode === "edit" ? rowEditorState.values : null}
          columns=${activeTable.columns}
          groupCandidates=${view.group_candidates}
          onSubmit=${(values) =>
            rowEditorState.mode === "edit"
              ? handleUpdateRow(rowEditorState.rowId, values)
              : handleInsertRow(values)}
          onClose=${() => setRowEditorState(null)}
        />
      `}

      ${tagTarget &&
      activeTable &&
      html`
        <${TagEditorModal}
          target=${tagTarget}
          view=${view}
          groupSeparator=${activeGridConfig.group_separator}
          onAddRowTags=${async (rowIds, name) => {
            const tid = activeTable.id;
            try {
              for (const rid of rowIds) {
                await api.addRowTag(tid, rid, name);
              }
            } finally {
              await fetchTableView(tid, specRef.current, false);
            }
          }}
          onRemoveRowTags=${async (rowIds, tagId) => {
            const tid = activeTable.id;
            try {
              for (const rid of rowIds) {
                await api.removeRowTag(tid, rid, tagId);
              }
            } finally {
              await fetchTableView(tid, specRef.current, false);
            }
          }}
          onAddGroupTags=${async (colId, groupValues, name) => {
            const tid = activeTable.id;
            try {
              for (const gv of groupValues) {
                await api.addGroupTag(tid, colId, gv, name);
              }
            } finally {
              await fetchTableView(tid, specRef.current, false);
            }
          }}
          onRemoveGroupTags=${async (colId, groupValues, tagId) => {
            const tid = activeTable.id;
            try {
              for (const gv of groupValues) {
                await api.removeGroupTag(tid, colId, gv, tagId);
              }
            } finally {
              await fetchTableView(tid, specRef.current, false);
            }
          }}
          onDeleteTag=${handleDeleteTagWithConfirm}
          onClose=${() => setTagTarget(null)}
        />
      `}

      ${settingsOpen &&
      html`
        <${SettingsModal}
          initialTableId=${activeTableId}
          onPreviewGrid=${(nextGrid) => {
            setActiveGridConfig(nextGrid);
            applyGridAppearance(nextGrid);
          }}
          onConfigMetaUpdated=${() => undefined}
          onCommitted=${handleSettingsCommitted}
          onClosedWithoutSave=${handleSettingsDiscarded}
        />
      `}

      ${contextMenu &&
      html`
        <${ContextMenu}
          x=${contextMenu.x}
          y=${contextMenu.y}
          entries=${contextMenu.entries}
          onClose=${() => setContextMenu(null)}
        />
      `}

      ${dialog &&
      html`
        <${ConfirmDialog}
          key=${dialog.id}
          title=${dialog.title}
          message=${dialog.message}
          actions=${dialog.actions}
          onAction=${closeDialog}
          onCancel=${() => closeDialog("cancel")}
        />
      `}

      ${inputDialog &&
      html`
        <${InputDialog}
          title=${inputDialog.title}
          initialValue=${inputDialog.initialValue}
          placeholder=${inputDialog.placeholder}
          onConfirm=${inputDialog.onConfirm}
          onCancel=${() => setInputDialog(null)}
        />
      `}

      <${ToastHost} apiRef=${toastApiRef} />
    </div>
  `;
}
