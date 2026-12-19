import { Fragment, type JSX, type RefObject } from "preact";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "preact/hooks";
import { readText as readClipboardText, writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import { ChevronDown, ExternalLink, X } from "lucide-preact";
import { columnDisplayName, splitGroupValues } from "../lib/api";
import type {
  CellPatch,
  ColumnMeta,
  ColumnWidthUpdate,
  DataRow,
  GroupTagLink,
  RowTagLink,
  Tag,
} from "../lib/types";

export interface FocusedCell {
  rowId: number;
  colIndex: number;
}

export interface DataGridHandle {
  scrollToRowId: (rid: number) => void;
  focus: () => void;
  startEditingFocused: () => void;
  copySelection: () => void;
  getSelectedUrls: (fallbackRowId?: number, fallbackColIndex?: number) => string[];
  focusFilter: (colIndex?: number) => void;
}

export interface DataGridProps {
  apiRef: RefObject<DataGridHandle | null>;
  tableId: number | null;
  columns: ColumnMeta[];
  rows: DataRow[];
  rowHeight: number;
  showLines: boolean;
  groupSeparator: string;
  columnFilters: Record<string, string>;
  emptyColumns: number[];
  nonEmptyColumns: number[];
  quickFilterColumnId: number | null;
  quickFilterText: string;
  groupCandidates: Record<string, string[]>;
  tags: Tag[];
  rowTags: RowTagLink[];
  groupTags: GroupTagLink[];
  focusedCell: FocusedCell | null;
  selectedRowIds: Set<number>;
  onSelectionChange: (focused: FocusedCell | null, selected: Set<number>) => void;
  onColumnFilterChange: (colId: number, value: string, immediate: boolean) => void;
  onToggleEmptyColumn: (colId: number) => void;
  onCommitCellEdit: (patches: CellPatch[]) => Promise<void> | void;
  onDeleteSelected: () => void;
  onOpenUrl: (url: string) => void;
  onSaveColumnWidths: (widths: ColumnWidthUpdate[]) => Promise<void> | void;
  onCellContextMenu: (
    e: JSX.TargetedMouseEvent<HTMLDivElement>,
    row: DataRow,
    colIndex: number,
    col: ColumnMeta,
  ) => void;
  onEditRow?: () => void;
  onAlert?: (title: string, message: string) => void;
}

interface EditingState {
  rowId: number;
  colIndex: number;
  columnId: number;
  isGroup: boolean;
  initialValue: string;
  draft: string;
}

interface EditComboRect {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

interface CellRange {
  anchorRowId: number;
  anchorCol: number;
  focusRowId: number;
  focusCol: number;
  mode: "cells" | "rows";
}

interface NormalizedRange {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
  mode: "cells" | "rows";
}

interface OpenComboState {
  columnId: number;
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  showAll: boolean;
}

interface DragSelectState {
  anchorRowId: number;
  anchorCol: number;
  lastRow: number;
  lastCol: number;
  lastSet: Set<number> | null;
  lastSetKey: string;
}

interface LatestGridState {
  columns: ColumnMeta[];
  rows: DataRow[];
  rowIndexMap: Map<number, number>;
  focusedCell: FocusedCell | null;
  normalizedRange: NormalizedRange | null;
  selectedRowIds: Set<number>;
  copySelection: () => Promise<void>;
  scrollToIndex: (idx: number, opts?: { align?: "auto" | "center" }) => void;
  startEdit: (row: DataRow, colIndex: number) => void;
  colWidths: number[];
  safeRowHeight: number;
}

const ROW_NUM_WIDTH = 48;
const MIN_COL_WIDTH = 76;
const HEADER_HEIGHT = 36;
const OVERSCAN = 14;

// 读取失败返回 null；读取成功但为空返回 ""
async function readClipboardSafe(): Promise<string | null> {
  try {
    return (await readClipboardText()) ?? "";
  } catch {
    try {
      if (navigator.clipboard?.readText) {
        return (await navigator.clipboard.readText()) ?? "";
      }
    } catch {
      // fallthrough
    }
    return null;
  }
}

async function writeClipboardSafe(text: string): Promise<void> {
  try {
    await writeClipboardText(text);
  } catch (err) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw err;
    }
  }
}

// 含制表符/换行/引号的单元格以 CSV 风格加引号
function formatClipboardCell(value: string | undefined): string {
  const s = value ?? "";
  if (/[\t\r\n"]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// 解析 TSV（支持 CSV 风格引号包裹的多行单元格）
function parseClipboardMatrix(raw: string): string[][] {
  if (raw.length === 0) {
    return [[""]];
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let i = 0;
  const n = raw.length;
  let atCellStart = true;
  while (i < n) {
    const ch = raw[i];
    if (atCellStart && ch === '"') {
      // 引号单元格
      i += 1;
      let closed = false;
      while (i < n) {
        if (raw[i] === '"') {
          if (raw[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        cell += raw[i];
        i += 1;
      }
      atCellStart = false;
      if (!closed) continue;
      // 引号之后应为分隔符/换行/结尾；否则把剩余字符按普通文本追加
      continue;
    }
    if (ch === "\t") {
      row.push(cell);
      cell = "";
      atCellStart = true;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      atCellStart = true;
      if (ch === "\r" && raw[i + 1] === "\n") i += 1;
      i += 1;
      continue;
    }
    cell += ch;
    atCellStart = false;
    i += 1;
  }
  if (!atCellStart || cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.length > 0 ? rows : [[""]];
}

const groupSplitCache = new Map<string, string[]>();
function splitGroupValuesCached(val: string, sep: string | undefined): string[] {
  const key = `${sep ?? ""}\u0001${val}`;
  let parts = groupSplitCache.get(key);
  if (!parts) {
    parts = splitGroupValues(val, sep ?? "");
    if (groupSplitCache.size > 5000) groupSplitCache.clear();
    groupSplitCache.set(key, parts);
  }
  return parts;
}

function computePixelWidths(columns: ColumnMeta[], availableWidth: number): number[] {
  const n = columns.length;
  if (n === 0) return [];
  const avail = Math.floor(Math.max(0, availableWidth));
  const minTotal = n * MIN_COL_WIDTH;
  if (avail <= minTotal) {
    return Array(n).fill(MIN_COL_WIDTH);
  }

  const positives = columns
    .map((c) => c.width_ratio)
    .filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > 0);
  const fallbackWeight =
    positives.length > 0 ? positives.reduce((a, b) => a + b, 0) / positives.length : 1;
  const weights = columns.map((c) =>
    typeof c.width_ratio === "number" && Number.isFinite(c.width_ratio) && c.width_ratio > 0
      ? c.width_ratio
      : fallbackWeight,
  );

  // 对齐 WPF DataGrid Star 列语义：在满足每列 >= MIN_COL_WIDTH 的前提下，
  // 精确将可用宽度分配到整数像素，确保总宽严格等于视口宽度、不产生多余横向滚动条。
  const widths: number[] = new Array<number>(n).fill(0);
  const frozen: boolean[] = new Array<boolean>(n).fill(false);
  let remaining = avail;

  while (true) {
    let freeWeightSum = 0;
    let freeCount = 0;
    for (let i = 0; i < n; i += 1) {
      if (!frozen[i]) {
        freeWeightSum += weights[i];
        freeCount += 1;
      }
    }
    if (freeCount === 0) break;
    if (freeWeightSum <= 0) freeWeightSum = freeCount;

    let clampedAny = false;
    for (let i = 0; i < n; i += 1) {
      if (frozen[i]) continue;
      const share = (weights[i] / freeWeightSum) * remaining;
      if (share < MIN_COL_WIDTH) {
        widths[i] = MIN_COL_WIDTH;
        frozen[i] = true;
        remaining -= MIN_COL_WIDTH;
        clampedAny = true;
      }
    }
    if (!clampedAny) {
      const fracs: { idx: number; frac: number }[] = [];
      let used = 0;
      for (let i = 0; i < n; i += 1) {
        if (frozen[i]) continue;
        const exact = (weights[i] / freeWeightSum) * remaining;
        const floored = Math.max(MIN_COL_WIDTH, Math.floor(exact));
        widths[i] = floored;
        used += floored;
        fracs.push({ idx: i, frac: exact - floored });
      }
      let leftover = remaining - used;
      fracs.sort((a, b) => b.frac - a.frac);
      for (let k = 0; k < leftover && k < fracs.length; k += 1) {
        widths[fracs[k].idx] += 1;
      }
      break;
    }
  }
  return widths;
}

function isImeComposing(e: KeyboardEvent | JSX.TargetedKeyboardEvent<HTMLElement>): boolean {
  return Boolean(e.isComposing || e.keyCode === 229);
}

export function DataGrid({
  apiRef,
  tableId,
  columns,
  rows,
  rowHeight,
  showLines,
  groupSeparator,
  columnFilters,
  emptyColumns,
  nonEmptyColumns,
  quickFilterColumnId,
  quickFilterText,
  groupCandidates,
  tags,
  rowTags,
  groupTags,
  focusedCell,
  selectedRowIds,
  onSelectionChange,
  onColumnFilterChange,
  onToggleEmptyColumn,
  onCommitCellEdit,
  onDeleteSelected,
  onOpenUrl,
  onSaveColumnWidths,
  onCellContextMenu,
  onEditRow,
  onAlert,
}: DataGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLInputElement | null>(null);
  const comboRef = useRef<HTMLDivElement | null>(null);
  const filterInputRefs = useRef(new Map<number, HTMLInputElement>());
  const anchorRowIdRef = useRef<number | null>(null);
  const anchorColRef = useRef<number>(0);
  const dragSelectRef = useRef<DragSelectState | null>(null);
  const editComboRef = useRef<HTMLDivElement | null>(null);
  const editCommittedRef = useRef<boolean>(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const latestRef = useRef<LatestGridState | null>(null);
  const editingRef = useRef<EditingState | null>(null);
  const scrollRafRef = useRef<number>(0);
  const widthsTokenRef = useRef<number>(0);
  const dragApplyRef = useRef<((rowIdx: number, colIdx: number) => void) | null>(null);
  const onAlertRef = useRef(onAlert);
  onAlertRef.current = onAlert;

  const reportError = useCallback((err: unknown, prefix?: string) => {
    const title = prefix || "操作失败";
    const detail = err instanceof Error ? err.message : String(err);
    if (typeof onAlertRef.current === "function") {
      try {
        onAlertRef.current(title, detail);
        return;
      } catch {
        // fallthrough
      }
    }
    console.warn(`${title}：${detail}`, err);
  }, []);

  const [containerWidth, setContainerWidth] = useState(960);
  const [viewportHeight, setViewportHeight] = useState(600);
  // 仅保存首个可见行索引，滚动时索引不变则不触发重渲染
  const [scrollRow, setScrollRow] = useState(0);
  const [dragWidths, setDragWidths] = useState<number[] | null>(null);
  const [draggingCol, setDraggingCol] = useState<number | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [editComboRect, setEditComboRect] = useState<EditComboRect | null>(null);
  const [editComboActiveIdx, setEditComboActiveIdx] = useState(-1);
  const [editComboShowAll, setEditComboShowAll] = useState(true);
  const [cellRange, setCellRange] = useState<CellRange | null>(null);
  const [openCombo, setOpenCombo] = useState<OpenComboState | null>(null);
  const [comboActiveIdx, setComboActiveIdx] = useState(0);

  const safeRowHeight = Math.min(96, Math.max(20, rowHeight || 30));

  useEffect(() => {
    setEditing(null);
    setEditComboRect(null);
    setEditComboActiveIdx(-1);
    setCellRange(null);
    dragSelectRef.current = null;
    setOpenCombo(null);
    setDragWidths(null);
    widthsTokenRef.current += 1;
    setDraggingCol(null);
    anchorRowIdRef.current = null;
    anchorColRef.current = 0;
    if (resizeCleanupRef.current) {
      resizeCleanupRef.current();
      resizeCleanupRef.current = null;
    }
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setScrollRow(0);
  }, [tableId]);

  // 行高/行数变化后重新计算首个可见行
  useEffect(() => {
    const el = scrollRef.current;
    if (el) setScrollRow(Math.floor(el.scrollTop / safeRowHeight));
  }, [safeRowHeight, rows.length]);

  // 拖拽框选：鼠标释放结束；拖到容器边缘时自动滚动
  useEffect(() => {
    let raf = 0;
    let pointer: { x: number; y: number } | null = null;
    const stop = () => {
      dragSelectRef.current = null;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    const tick = () => {
      raf = 0;
      const drag = dragSelectRef.current;
      const el = scrollRef.current;
      if (!drag || !el || !pointer) return;
      const rect = el.getBoundingClientRect();
      const EDGE = 28;
      const top = rect.top + HEADER_HEIGHT;
      let dy = 0;
      if (pointer.y < top + EDGE) dy = -Math.min(30, Math.ceil((top + EDGE - pointer.y) / 3));
      else if (pointer.y > rect.bottom - EDGE) dy = Math.min(30, Math.ceil((pointer.y - (rect.bottom - EDGE)) / 3));
      let dx = 0;
      if (pointer.x < rect.left + ROW_NUM_WIDTH + EDGE) dx = -Math.min(30, Math.ceil((rect.left + ROW_NUM_WIDTH + EDGE - pointer.x) / 3));
      else if (pointer.x > rect.right - EDGE) dx = Math.min(30, Math.ceil((pointer.x - (rect.right - EDGE)) / 3));
      if (dy !== 0) el.scrollTop += dy;
      if (dx !== 0) el.scrollLeft += dx;
      const L = latestRef.current;
      if (L && L.rows.length > 0 && L.colWidths && dragApplyRef.current) {
        const h = L.safeRowHeight;
        const rowIdx = Math.max(
          0,
          Math.min(L.rows.length - 1, Math.floor((pointer.y - rect.top - HEADER_HEIGHT + el.scrollTop) / h)),
        );
        let x = pointer.x - rect.left + el.scrollLeft - ROW_NUM_WIDTH;
        let colIdx = 0;
        for (let c = 0; c < L.colWidths.length; c += 1) {
          if (x < L.colWidths[c] || c === L.colWidths.length - 1) {
            colIdx = c;
            break;
          }
          x -= L.colWidths[c];
        }
        dragApplyRef.current(rowIdx, colIdx);
      }
      if (dy !== 0 || dx !== 0) raf = requestAnimationFrame(tick);
    };
    const onMove = (e: MouseEvent) => {
      if (!dragSelectRef.current) return;
      if (!(e.buttons & 1)) {
        stop();
        return;
      }
      pointer = { x: e.clientX, y: e.clientY };
      if (!raf) raf = requestAnimationFrame(tick);
    };
    window.addEventListener("mouseup", stop);
    window.addEventListener("mousemove", onMove);
    return () => {
      window.removeEventListener("mouseup", stop);
      window.removeEventListener("mousemove", onMove);
      if (raf) cancelAnimationFrame(raf);
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (resizeCleanupRef.current) {
        resizeCleanupRef.current();
        resizeCleanupRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      setContainerWidth(el.clientWidth);
      setViewportHeight(el.clientHeight);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!openCombo) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && comboRef.current?.contains(target)) return;
      if (target?.closest?.(`[data-combo-col="${openCombo.columnId}"]`)) return;
      setOpenCombo(null);
    };
    const onResize = () => setOpenCombo(null);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [openCombo]);

  const baseWidths = useMemo(
    () => computePixelWidths(columns, Math.max(0, containerWidth - ROW_NUM_WIDTH)),
    [columns, containerWidth],
  );
  const colWidths = dragWidths && dragWidths.length === columns.length ? dragWidths : baseWidths;
  const totalWidth = useMemo(
    () => ROW_NUM_WIDTH + colWidths.reduce((a, b) => a + b, 0),
    [colWidths],
  );

  const emptySet = useMemo(() => new Set(emptyColumns), [emptyColumns]);
  const nonEmptySet = useMemo(() => new Set(nonEmptyColumns), [nonEmptyColumns]);
  const tagNameMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const t of tags) m.set(t.id, t.name);
    return m;
  }, [tags]);

  const rowTagNamesMap = useMemo(() => {
    const m = new Map<number, string[]>();
    for (const link of rowTags) {
      const name = tagNameMap.get(link.tag_id);
      if (!name) continue;
      const list = m.get(link.row_id);
      if (list) list.push(name);
      else m.set(link.row_id, [name]);
    }
    return m;
  }, [rowTags, tagNameMap]);

  const groupTagNamesMap = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const link of groupTags) {
      const name = tagNameMap.get(link.tag_id);
      if (!name) continue;
      const key = `${link.column_id}\u0000${link.group_value}`;
      const list = m.get(key);
      if (list) list.push(name);
      else m.set(key, [name]);
    }
    return m;
  }, [groupTags, tagNameMap]);

  const rowIndexMap = useMemo(() => {
    const m = new Map<number, number>();
    rows.forEach((r, idx) => m.set(r.rid, idx));
    return m;
  }, [rows]);

  // 固定行高轻量虚拟滚动（考虑 36px sticky 表头高度）
  const totalHeight = rows.length * safeRowHeight;
  const visibleBodyHeight = Math.max(safeRowHeight, viewportHeight - HEADER_HEIGHT);
  const maxFirstRow = Math.max(0, Math.floor(Math.max(0, totalHeight - visibleBodyHeight) / safeRowHeight));
  const firstRow = Math.max(0, Math.min(scrollRow, maxFirstRow));
  const startIndex = Math.max(0, firstRow - OVERSCAN);
  const endIndex = Math.min(
    rows.length - 1,
    firstRow + Math.ceil(visibleBodyHeight / safeRowHeight) + 1 + OVERSCAN,
  );

  const scrollToIndex = useCallback(
    (idx: number, { align = "auto" }: { align?: "auto" | "center" } = {}) => {
      const el = scrollRef.current;
      if (!el || idx < 0 || idx >= rows.length) return;
      const bodyHeight = Math.max(safeRowHeight, el.clientHeight - HEADER_HEIGHT);
      const maxScroll = Math.max(0, rows.length * safeRowHeight - bodyHeight);
      const rowTop = idx * safeRowHeight;
      const rowBottom = rowTop + safeRowHeight;
      let nextTop = el.scrollTop;
      if (align === "center") {
        nextTop = Math.round(rowTop - (bodyHeight - safeRowHeight) / 2);
      } else if (rowTop < el.scrollTop) {
        nextTop = rowTop;
      } else if (rowBottom > el.scrollTop + bodyHeight) {
        nextTop = rowBottom - bodyHeight;
      }
      nextTop = Math.max(0, Math.min(maxScroll, nextTop));
      if (nextTop !== el.scrollTop) {
        el.scrollTop = nextTop;
        setScrollRow(Math.floor(nextTop / safeRowHeight));
      }
    },
    [rows.length, safeRowHeight],
  );

  // 规范化局部单元格矩形选区：{ r1, r2, c1, c2, mode }
  const normalizedRange = useMemo(() => {
    if (!cellRange || rows.length === 0 || columns.length === 0) return null;
    const rA = rowIndexMap.get(cellRange.anchorRowId);
    const rB = rowIndexMap.get(cellRange.focusRowId);
    if (rA === undefined || rB === undefined) return null;
    const c1 = Math.max(0, Math.min(columns.length - 1, Math.min(cellRange.anchorCol, cellRange.focusCol)));
    const c2 = Math.max(0, Math.min(columns.length - 1, Math.max(cellRange.anchorCol, cellRange.focusCol)));
    return {
      r1: Math.min(rA, rB),
      r2: Math.max(rA, rB),
      c1,
      c2,
      mode: cellRange.mode,
    };
  }, [cellRange, columns.length, rowIndexMap, rows.length]);

  const startEdit = useCallback(
    (row: DataRow, colIndex: number) => {
      const col = columns[colIndex];
      if (!col) return;
      editCommittedRef.current = false;
      setOpenCombo(null);
      setEditComboActiveIdx(-1);
      setEditComboShowAll(true);
      const val = row.values[colIndex] ?? "";
      setEditing({
        rowId: row.rid,
        colIndex,
        columnId: col.id,
        isGroup: Boolean(col.is_group),
        initialValue: val,
        draft: val,
      });
    },
    [columns],
  );

  const updateEditComboRect = useCallback(() => {
    const cur = editingRef.current;
    if (!cur || !cur.isGroup) {
      setEditComboRect(null);
      return;
    }
    const input = editorRef.current;
    if (!input) {
      setEditComboRect(null);
      return;
    }
    const rect = input.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 160), Math.max(160, window.innerWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const maxHeight = Math.max(100, Math.min(240, spaceBelow));
    setEditComboRect({
      left: Math.max(6, Math.min(rect.left, window.innerWidth - width - 6)),
      top: rect.bottom + 2,
      width,
      maxHeight,
    });
  }, []);

  useEffect(() => {
    if (editing && editorRef.current) {
      editorRef.current.focus();
      editorRef.current.select();
      updateEditComboRect();
    } else {
      setEditComboRect(null);
    }
  }, [editing?.rowId, editing?.colIndex, editing?.isGroup]);

  // 窗口尺寸变化时重算编辑下拉位置
  useEffect(() => {
    if (!editing?.isGroup) return;
    const onResize = () => updateEditComboRect();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [editing?.isGroup, updateEditComboRect]);

  const editComboOptions = useMemo(() => {
    if (!editing?.isGroup) return [];
    const all = groupCandidates[String(editing.columnId)] ?? [];
    if (editComboShowAll) return all;
    const q = (editing.draft ?? "").trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => item.toLowerCase().includes(q));
  }, [editComboShowAll, editing?.columnId, editing?.draft, editing?.isGroup, groupCandidates]);

  useEffect(() => {
    if (!editing?.isGroup || !editComboRef.current || editComboActiveIdx < 0) return;
    const activeEl = editComboRef.current.querySelector?.(`[data-edit-combo-idx="${editComboActiveIdx}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [editComboActiveIdx, editing?.isGroup]);

  const commitEdit = useCallback(
    async (overrideValue?: string) => {
      if (!editing || editCommittedRef.current) return;
      editCommittedRef.current = true;
      const current = editing;
      const finalValue = overrideValue !== undefined ? overrideValue : current.draft;
      setEditing(null);
      setEditComboRect(null);
      setEditComboActiveIdx(-1);
      try {
        if (finalValue !== current.initialValue) {
          await onCommitCellEdit([
            {
              row_id: current.rowId,
              column_id: current.columnId,
              value: finalValue,
            },
          ]);
        }
      } catch (err) {
        reportError(err, "保存单元格失败");
      } finally {
        scrollRef.current?.focus({ preventScroll: true });
      }
    },
    [editing, onCommitCellEdit, reportError],
  );

  const cancelEdit = useCallback(() => {
    editCommittedRef.current = true;
    setEditing(null);
    setEditComboRect(null);
    setEditComboActiveIdx(-1);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  const copySelection = useCallback(async () => {
    if (selectedRowIds.size === 0 && !focusedCell) return;
    try {
      if (normalizedRange && normalizedRange.mode === "cells") {
        const lines: string[] = [];
        for (let r = normalizedRange.r1; r <= normalizedRange.r2; r += 1) {
          const row = rows[r];
          if (!row) continue;
          const slice: string[] = [];
          for (let c = normalizedRange.c1; c <= normalizedRange.c2; c += 1) {
            slice.push(formatClipboardCell(row.values[c]));
          }
          lines.push(slice.join("\t"));
        }
        await writeClipboardSafe(lines.join("\r\n"));
        return;
      }
      if (selectedRowIds.size <= 1 && focusedCell) {
        const idx = rowIndexMap.get(focusedCell.rowId);
        if (idx !== undefined) {
          await writeClipboardSafe(formatClipboardCell(rows[idx].values[focusedCell.colIndex]));
        }
      } else {
        const ordered = rows.filter((r) => selectedRowIds.has(r.rid));
        const text = ordered
          .map((r) => r.values.map((v) => formatClipboardCell(v)).join("\t"))
          .join("\r\n");
        await writeClipboardSafe(text);
      }
    } catch (err) {
      reportError(err, "复制失败");
    } finally {
      scrollRef.current?.focus({ preventScroll: true });
    }
  }, [focusedCell, normalizedRange, reportError, rowIndexMap, rows, selectedRowIds]);

  // 每次渲染更新最新状态引用，使 imperative handle 保持稳定
  latestRef.current = {
    columns,
    rows,
    rowIndexMap,
    focusedCell,
    normalizedRange,
    selectedRowIds,
    copySelection,
    scrollToIndex,
    startEdit,
    colWidths,
    safeRowHeight,
  };
  editingRef.current = editing;

  useImperativeHandle(
    apiRef,
    () => ({
      scrollToRowId: (rid: number) => {
        const L = latestRef.current;
        if (!L) return;
        const idx = L.rowIndexMap.get(rid);
        if (idx !== undefined) {
          L.scrollToIndex(idx, { align: "center" });
        }
      },
      focus: () => {
        scrollRef.current?.focus({ preventScroll: true });
      },
      startEditingFocused: () => {
        const L = latestRef.current;
        if (!L || !L.focusedCell) return;
        const idx = L.rowIndexMap.get(L.focusedCell.rowId);
        if (idx === undefined) return;
        const row = L.rows[idx];
        if (row) L.startEdit(row, L.focusedCell.colIndex);
      },
      copySelection: () => {
        if (latestRef.current) void latestRef.current.copySelection();
      },
      getSelectedUrls: (fallbackRowId?: number, fallbackColIndex?: number) => {
        const L = latestRef.current;
        if (!L) return [];
        const { columns, rows, rowIndexMap, normalizedRange, selectedRowIds } = L;
        const urls: string[] = [];
        const seen = new Set<string>();
        const pushUrl = (raw: string | undefined) => {
          const trimmed = (raw ?? "").trim();
          if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            urls.push(trimmed);
          }
        };
        if (normalizedRange && normalizedRange.mode === "cells") {
          for (let r = normalizedRange.r1; r <= normalizedRange.r2; r += 1) {
            const row = rows[r];
            if (!row) continue;
            for (let c = normalizedRange.c1; c <= normalizedRange.c2; c += 1) {
              if (columns[c]?.is_url) {
                pushUrl(row.values[c]);
              }
            }
          }
          return urls;
        }
        if (selectedRowIds.size > 1 || normalizedRange?.mode === "rows") {
          const urlCols =
            typeof fallbackColIndex === "number" && columns[fallbackColIndex]?.is_url
              ? [fallbackColIndex]
              : columns.map((c, idx) => (c.is_url ? idx : -1)).filter((idx) => idx >= 0);
          for (const row of rows) {
            if (!selectedRowIds.has(row.rid)) continue;
            for (const c of urlCols) {
              pushUrl(row.values[c]);
            }
          }
          return urls;
        }
        if (typeof fallbackRowId === "number" && typeof fallbackColIndex === "number" && columns[fallbackColIndex]?.is_url) {
          const idx = rowIndexMap.get(fallbackRowId);
          if (idx !== undefined) {
            pushUrl(rows[idx].values[fallbackColIndex]);
          }
        }
        return urls;
      },
      focusFilter: (colIndex?: number) => {
        const L = latestRef.current;
        if (!L) return;
        const { columns, focusedCell } = L;
        if (columns.length === 0) return;
        let targetCol: ColumnMeta | null = null;
        if (typeof colIndex === "number" && columns[colIndex]) {
          targetCol = columns[colIndex];
        } else if (focusedCell && columns[focusedCell.colIndex]) {
          targetCol = columns[focusedCell.colIndex];
        } else {
          targetCol = columns.find((c) => c.is_quick) ?? columns[0];
        }
        if (!targetCol) return;
        const input = filterInputRefs.current.get(targetCol.id);
        if (input && !input.disabled) {
          input.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          input.focus();
          input.select();
        }
      },
    }),
    [],
  );

  // 点击行号列：整行选择模式
  const selectRowHeaderWithModifiers = useCallback(
    (rowId: number, colIndex: number, e: JSX.TargetedMouseEvent<HTMLDivElement>) => {
      const nextFocused = { rowId, colIndex };
      if (e.shiftKey && anchorRowIdRef.current !== null) {
        const aIdx = rowIndexMap.get(anchorRowIdRef.current);
        const bIdx = rowIndexMap.get(rowId);
        if (aIdx !== undefined && bIdx !== undefined) {
          const start = Math.min(aIdx, bIdx);
          const end = Math.max(aIdx, bIdx);
          const next = new Set(e.ctrlKey || e.metaKey ? selectedRowIds : []);
          for (let i = start; i <= end; i += 1) {
            next.add(rows[i].rid);
          }
          setCellRange({
            anchorRowId: anchorRowIdRef.current,
            anchorCol: 0,
            focusRowId: rowId,
            focusCol: Math.max(0, columns.length - 1),
            mode: "rows",
          });
          onSelectionChange(nextFocused, next);
          return;
        }
      }
      if (e.ctrlKey || e.metaKey) {
        const next = new Set(selectedRowIds);
        if (next.has(rowId)) {
          next.delete(rowId);
        } else {
          next.add(rowId);
        }
        anchorRowIdRef.current = rowId;
        anchorColRef.current = 0;
        setCellRange(null);
        onSelectionChange(nextFocused, next);
        return;
      }
      anchorRowIdRef.current = rowId;
      anchorColRef.current = 0;
      setCellRange({
        anchorRowId: rowId,
        anchorCol: 0,
        focusRowId: rowId,
        focusCol: Math.max(0, columns.length - 1),
        mode: "rows",
      });
      onSelectionChange(nextFocused, new Set([rowId]));
    },
    [columns.length, onSelectionChange, rowIndexMap, rows, selectedRowIds],
  );

  // 点击单元格：单元格级矩形选区模式（支持 Shift 扩选与拖拽框选）
  const selectCellWithModifiers = useCallback(
    (rowId: number, colIndex: number, e: JSX.TargetedMouseEvent<HTMLDivElement>) => {
      const nextFocused = { rowId, colIndex };
      if (e.shiftKey && anchorRowIdRef.current !== null) {
        const aIdx = rowIndexMap.get(anchorRowIdRef.current);
        const bIdx = rowIndexMap.get(rowId);
        if (aIdx !== undefined && bIdx !== undefined) {
          const start = Math.min(aIdx, bIdx);
          const end = Math.max(aIdx, bIdx);
          const next = new Set<number>();
          for (let i = start; i <= end; i += 1) {
            next.add(rows[i].rid);
          }
          setCellRange({
            anchorRowId: anchorRowIdRef.current,
            anchorCol: anchorColRef.current,
            focusRowId: rowId,
            focusCol: colIndex,
            mode: "cells",
          });
          onSelectionChange(nextFocused, next);
          return;
        }
      }
      if (e.ctrlKey || e.metaKey) {
        const next = new Set(selectedRowIds);
        if (next.has(rowId)) {
          next.delete(rowId);
        } else {
          next.add(rowId);
        }
        anchorRowIdRef.current = rowId;
        anchorColRef.current = colIndex;
        setCellRange(null);
        onSelectionChange(nextFocused, next);
        return;
      }
      anchorRowIdRef.current = rowId;
      anchorColRef.current = colIndex;
      dragSelectRef.current = { anchorRowId: rowId, anchorCol: colIndex, lastRow: -1, lastCol: -1, lastSet: null, lastSetKey: "" };
      setCellRange({
        anchorRowId: rowId,
        anchorCol: colIndex,
        focusRowId: rowId,
        focusCol: colIndex,
        mode: "cells",
      });
      onSelectionChange(nextFocused, new Set([rowId]));
    },
    [onSelectionChange, rowIndexMap, rows, selectedRowIds],
  );

  const handleResizePointerDown = useCallback(
    (colIndex: number, e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (resizeCleanupRef.current) {
        resizeCleanupRef.current();
        resizeCleanupRef.current = null;
      }
      widthsTokenRef.current += 1;
      const startX = e.clientX;
      const startWidths = [...colWidths];
      let latestWidths = startWidths;
      setDraggingCol(colIndex);
      setDragWidths(startWidths);

      const onMove = (ev: PointerEvent) => {
        if (colIndex >= startWidths.length - 1) return;
        const delta = Math.round(ev.clientX - startX);
        const next = [...startWidths];
        if (delta > 0) {
          // 向右拉宽：依次从右侧各列借用宽度，保持总宽度恒定（不撑出横向滚动条）
          let maxGrow = 0;
          for (let j = colIndex + 1; j < startWidths.length; j += 1) {
            maxGrow += Math.max(0, startWidths[j] - MIN_COL_WIDTH);
          }
          const grow = Math.min(delta, maxGrow);
          next[colIndex] = startWidths[colIndex] + grow;
          let rem = grow;
          for (let j = colIndex + 1; j < startWidths.length && rem > 0; j += 1) {
            const take = Math.min(rem, Math.max(0, startWidths[j] - MIN_COL_WIDTH));
            next[j] = startWidths[j] - take;
            rem -= take;
          }
        } else if (delta < 0) {
          // 向左缩窄：将释放的宽度还给紧邻右侧列
          const shrink = Math.min(-delta, Math.max(0, startWidths[colIndex] - MIN_COL_WIDTH));
          next[colIndex] = startWidths[colIndex] - shrink;
          next[colIndex + 1] = startWidths[colIndex + 1] + shrink;
        }
        latestWidths = next;
        setDragWidths(next);
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };

      const onUp = () => {
        cleanup();
        resizeCleanupRef.current = null;
        setDraggingCol(null);
        const sum = latestWidths.reduce((a, b) => a + b, 0);
        if (sum > 0 && latestWidths !== startWidths) {
          const payload = columns.map((c, idx) => ({
            column_id: c.id,
            width_ratio: Number((latestWidths[idx] / sum).toFixed(6)),
          }));
          // 保存完成且 columns 更新后才释放 dragWidths，避免闪回旧宽度
          const token = widthsTokenRef.current;
          const release = () => {
            requestAnimationFrame(() => {
              if (widthsTokenRef.current === token) setDragWidths(null);
            });
          };
          Promise.resolve()
            .then(() => onSaveColumnWidths(payload))
            .catch((err) => reportError(err, "保存列宽失败"))
            .finally(release);
        } else {
          setDragWidths(null);
        }
      };

      const onCancel = () => {
        cleanup();
        resizeCleanupRef.current = null;
        setDraggingCol(null);
        setDragWidths(null);
      };

      resizeCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [colWidths, columns, onSaveColumnWidths, reportError],
  );

  const handleGridKeyDown = useCallback(
    async (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
      if (editing) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.body.classList.contains("modal-open")) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const lower = (e.key || "").toLowerCase();

      if (mod && !e.shiftKey && lower === "c") {
        if (selectedRowIds.size === 0 && !focusedCell) return;
        e.preventDefault();
        await copySelection();
        return;
      }

      if (mod && !e.shiftKey && lower === "v") {
        if (!focusedCell && !normalizedRange) return;
        const startRow = normalizedRange
          ? normalizedRange.r1
          : focusedCell ? rowIndexMap.get(focusedCell.rowId) : undefined;
        const startCol = normalizedRange
          ? normalizedRange.c1
          : focusedCell ? focusedCell.colIndex : 0;
        if (startRow === undefined) return;
        e.preventDefault();
        try {
          const raw = await readClipboardSafe();
          if (raw === null) {
            reportError("无法读取剪贴板", "粘贴失败");
            return;
          }
          if (raw.length === 0) {
            return;
          }
          const matrix = parseClipboardMatrix(raw);
          const patches: CellPatch[] = [];
          const isSingle = matrix.length === 1 && matrix[0].length === 1;
          const selMulti =
            normalizedRange &&
            (normalizedRange.r1 !== normalizedRange.r2 || normalizedRange.c1 !== normalizedRange.c2);
          if (isSingle && selMulti) {
            // 单值粘贴到多单元格选区：填充整个选区
            const nextVal = matrix[0][0];
            for (let r = normalizedRange.r1; r <= normalizedRange.r2; r += 1) {
              const row = rows[r];
              if (!row) continue;
              for (let c = normalizedRange.c1; c <= normalizedRange.c2; c += 1) {
                const col = columns[c];
                if (!col) continue;
                if ((row.values[c] ?? "") !== nextVal) {
                  patches.push({ row_id: row.rid, column_id: col.id, value: nextVal });
                }
              }
            }
          } else {
            for (let rOff = 0; rOff < matrix.length; rOff += 1) {
              const row = rows[startRow + rOff];
              if (!row) break;
              const cells = matrix[rOff];
              for (let cOff = 0; cOff < cells.length; cOff += 1) {
                const colIdx = startCol + cOff;
                const col = columns[colIdx];
                if (!col) break;
                const nextVal = cells[cOff];
                if ((row.values[colIdx] ?? "") !== nextVal) {
                  patches.push({ row_id: row.rid, column_id: col.id, value: nextVal });
                }
              }
            }
          }
          if (patches.length > 0) {
            await onCommitCellEdit(patches);
          }
        } catch (err) {
          reportError(err, "粘贴失败");
        } finally {
          scrollRef.current?.focus({ preventScroll: true });
        }
        return;
      }

      if (mod && lower === "a") {
        if (rows.length === 0) return;
        e.preventDefault();
        const all = new Set(rows.map((r) => r.rid));
        setCellRange({
          anchorRowId: rows[0].rid,
          anchorCol: 0,
          focusRowId: rows[rows.length - 1].rid,
          focusCol: Math.max(0, columns.length - 1),
          mode: "rows",
        });
        onSelectionChange(focusedCell ?? { rowId: rows[0].rid, colIndex: 0 }, all);
        return;
      }

      if (e.key === "Delete") {
        if (selectedRowIds.size > 0 || focusedCell) {
          e.preventDefault();
          onDeleteSelected();
        }
        return;
      }

      if (e.key === "F2" && !mod && !e.shiftKey && !e.altKey) {
        if (onEditRow && (selectedRowIds.size > 0 || focusedCell)) {
          e.preventDefault();
          onEditRow();
        }
        return;
      }

      if (e.key === "Enter") {
        if (!focusedCell) return;
        const idx = rowIndexMap.get(focusedCell.rowId);
        if (idx !== undefined) {
          e.preventDefault();
          startEdit(rows[idx], focusedCell.colIndex);
        }
        return;
      }

      if (
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight"
      ) {
        if (rows.length === 0 || columns.length === 0) return;
        e.preventDefault();
        const curRow = focusedCell ? (rowIndexMap.get(focusedCell.rowId) ?? 0) : 0;
        const curCol = focusedCell ? focusedCell.colIndex : 0;
        const nextRow =
          e.key === "ArrowUp"
            ? Math.max(0, curRow - 1)
            : e.key === "ArrowDown"
              ? Math.min(rows.length - 1, curRow + 1)
              : curRow;
        const nextCol =
          e.key === "ArrowLeft"
            ? Math.max(0, curCol - 1)
            : e.key === "ArrowRight"
              ? Math.min(columns.length - 1, curCol + 1)
              : curCol;
        const targetRid = rows[nextRow].rid;
        if (e.shiftKey && anchorRowIdRef.current !== null) {
          const aIdx = rowIndexMap.get(anchorRowIdRef.current) ?? curRow;
          const start = Math.min(aIdx, nextRow);
          const end = Math.max(aIdx, nextRow);
          const nextSel = new Set<number>();
          for (let i = start; i <= end; i += 1) nextSel.add(rows[i].rid);
          setCellRange({
            anchorRowId: anchorRowIdRef.current,
            anchorCol: anchorColRef.current,
            focusRowId: targetRid,
            focusCol: nextCol,
            mode: "cells",
          });
          onSelectionChange({ rowId: targetRid, colIndex: nextCol }, nextSel);
        } else {
          anchorRowIdRef.current = targetRid;
          anchorColRef.current = nextCol;
          setCellRange({
            anchorRowId: targetRid,
            anchorCol: nextCol,
            focusRowId: targetRid,
            focusCol: nextCol,
            mode: "cells",
          });
          onSelectionChange({ rowId: targetRid, colIndex: nextCol }, new Set([targetRid]));
        }
        scrollToIndex(nextRow, { align: "auto" });
      }
    },
    [
      columns,
      copySelection,
      editing,
      focusedCell,
      normalizedRange,
      onCommitCellEdit,
      onDeleteSelected,
      onEditRow,
      onSelectionChange,
      reportError,
      rowIndexMap,
      rows,
      scrollToIndex,
      selectedRowIds,
      startEdit,
    ],
  );

  // 滚动以 rAF 节流，仅首行索引变化时触发渲染；编辑行滚出窗口时自动提交，避免编辑状态残留
  const handleScroll = useCallback(() => {
    setOpenCombo(null);
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      const nextFirst = Math.floor(el.scrollTop / safeRowHeight);
      setScrollRow((prev) => (prev === nextFirst ? prev : nextFirst));
      const curEdit = editingRef.current;
      if (curEdit) {
        const editIdx = latestRef.current?.rowIndexMap?.get(curEdit.rowId);
        const bodyH = Math.max(safeRowHeight, el.clientHeight - HEADER_HEIGHT);
        const nextStart = Math.max(0, nextFirst - OVERSCAN);
        const nextEnd = nextFirst + Math.ceil(bodyH / safeRowHeight) + 1 + OVERSCAN;
        if (editIdx === undefined || editIdx < nextStart || editIdx > nextEnd) {
          void commitEdit();
        } else if (curEdit.isGroup) {
          updateEditComboRect();
        }
      }
    });
  }, [commitEdit, safeRowHeight, updateEditComboRect]);

  dragApplyRef.current = (rowIdx, colIdx) => {
    const drag = dragSelectRef.current;
    if (!drag) return;
    if (drag.lastRow === rowIdx && drag.lastCol === colIdx) return;
    drag.lastRow = rowIdx;
    drag.lastCol = colIdx;
    const row = rows[rowIdx];
    if (!row) return;
    const aIdx = rowIndexMap.get(drag.anchorRowId);
    if (aIdx === undefined) return;
    const start = Math.min(aIdx, rowIdx);
    const end = Math.max(aIdx, rowIdx);
    const setKey = `${start}:${end}`;
    let nextSel = drag.lastSet;
    if (drag.lastSetKey !== setKey || !nextSel) {
      nextSel = new Set<number>();
      for (let i = start; i <= end; i += 1) {
        nextSel.add(rows[i].rid);
      }
      drag.lastSetKey = setKey;
      drag.lastSet = nextSel;
    }
    setCellRange({
      anchorRowId: drag.anchorRowId,
      anchorCol: drag.anchorCol,
      focusRowId: row.rid,
      focusCol: colIdx,
      mode: "cells",
    });
    onSelectionChange({ rowId: row.rid, colIndex: colIdx }, nextSel);
  };

  const openComboFor = (colId: number, anchorEl: HTMLElement, showAll: boolean) => {
    const rect = anchorEl.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 160), Math.max(160, window.innerWidth - 12));
    const maxHeight = Math.max(120, Math.min(260, window.innerHeight - rect.bottom - 12));
    setOpenCombo({
      columnId: colId,
      left: Math.max(6, Math.min(rect.left, window.innerWidth - width - 6)),
      top: rect.bottom + 4,
      width,
      maxHeight,
      showAll,
    });
  };

  const comboOptions = useMemo(() => {
    if (!openCombo) return [];
    const all = groupCandidates[String(openCombo.columnId)] ?? [];
    if (openCombo.showAll) return all;
    const q = (columnFilters[String(openCombo.columnId)] ?? "").trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => item.toLowerCase().includes(q));
  }, [columnFilters, groupCandidates, openCombo]);

  useEffect(() => {
    if (!openCombo) return;
    const currentVal = columnFilters[String(openCombo.columnId)] ?? "";
    const curIdx = comboOptions.indexOf(currentVal);
    setComboActiveIdx(curIdx >= 0 ? curIdx : 0);
  }, [openCombo?.columnId, openCombo?.showAll, comboOptions]);

  useEffect(() => {
    if (!openCombo || !comboRef.current) return;
    const activeEl = comboRef.current.querySelector?.(`[data-combo-idx="${comboActiveIdx}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [comboActiveIdx, openCombo]);

  const renderedRows: JSX.Element[] = [];
  for (let rowIdx = startIndex; rowIdx <= endIndex; rowIdx += 1) {
    const row = rows[rowIdx];
    const isFullRowSelected =
      selectedRowIds.has(row.rid) && (!normalizedRange || normalizedRange.mode === "rows");
    const rowTagNames = rowTagNamesMap.get(row.rid);

    renderedRows.push((
      <div
        key={row.rid}
        class={`grid-row ${isFullRowSelected ? "selected" : ""}`}
        style={{
          transform: `translateY(${rowIdx * safeRowHeight}px)`,
          height: safeRowHeight,
          width: totalWidth,
        }}
      >
        <div
          class="grid-row-num"
          title={rowTagNames && rowTagNames.length > 0
            ? `行标签：${rowTagNames.join(" · ")}`
            : undefined}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            scrollRef.current?.focus({ preventScroll: true });
            selectRowHeaderWithModifiers(row.rid, focusedCell?.colIndex ?? 0, e);
          }}
        >
          {rowIdx + 1}
        </div>

        {columns.map((col, colIndex) => {
          const val = row.values[colIndex] ?? "";
          const isFocused = focusedCell?.rowId === row.rid && focusedCell?.colIndex === colIndex;
          const isEditing = editing?.rowId === row.rid && editing?.colIndex === colIndex;

          const cellGroupTags: string[] = [];
          if (col.is_group && val) {
            const seen = new Set<string>();
            for (const part of splitGroupValuesCached(val, groupSeparator)) {
              const names = groupTagNamesMap.get(`${col.id}\u0000${part}`);
              if (!names) continue;
              for (const name of names) {
                if (!seen.has(name)) {
                  seen.add(name);
                  cellGroupTags.push(name);
                }
              }
            }
          }

          // 对齐 WPF：分组列右侧展示分组标签文本，其余列右侧展示整行标签文本
          const cellTagText = col.is_group
            ? cellGroupTags.join(" · ")
            : rowTagNames && rowTagNames.length > 0
              ? rowTagNames.join(" · ")
              : "";

          const tooltipParts: string[] = [];
          if (val) tooltipParts.push(val);
          if (col.is_group && cellGroupTags.length > 0) {
            tooltipParts.push(`分组标签：${cellGroupTags.join(" · ")}`);
          } else if (!col.is_group && rowTagNames && rowTagNames.length > 0) {
            tooltipParts.push(`行标签：${rowTagNames.join(" · ")}`);
          }

          const isInCellRange = Boolean(
            normalizedRange &&
              normalizedRange.mode === "cells" &&
              (normalizedRange.r1 !== normalizedRange.r2 || normalizedRange.c1 !== normalizedRange.c2) &&
              rowIdx >= normalizedRange.r1 &&
              rowIdx <= normalizedRange.r2 &&
              colIndex >= normalizedRange.c1 &&
              colIndex <= normalizedRange.c2,
          );

          return (
            <div
              key={col.id}
              class={`grid-cell ${isInCellRange ? "in-range" : ""} ${isFocused ? "focused" : ""} ${
                isEditing ? "editing" : ""
              } ${col.is_url ? "is-url" : ""}`}
              style={{ width: colWidths[colIndex] }}
              title={!isEditing && tooltipParts.length > 0 ? tooltipParts.join("\n") : undefined}
              onMouseDown={(e) => {
                if (isEditing) return;
                if (e.button === 0) {
                  scrollRef.current?.focus({ preventScroll: true });
                  selectCellWithModifiers(row.rid, colIndex, e);
                } else if (e.button === 2) {
                  scrollRef.current?.focus({ preventScroll: true });
                  const inCurrentRange = normalizedRange
                    ? rowIdx >= normalizedRange.r1 &&
                      rowIdx <= normalizedRange.r2 &&
                      colIndex >= normalizedRange.c1 &&
                      colIndex <= normalizedRange.c2
                    : selectedRowIds.has(row.rid);
                  if (!inCurrentRange) {
                    anchorRowIdRef.current = row.rid;
                    anchorColRef.current = colIndex;
                    setCellRange({
                      anchorRowId: row.rid,
                      anchorCol: colIndex,
                      focusRowId: row.rid,
                      focusCol: colIndex,
                      mode: "cells",
                    });
                    onSelectionChange({ rowId: row.rid, colIndex }, new Set([row.rid]));
                  } else {
                    onSelectionChange({ rowId: row.rid, colIndex }, selectedRowIds);
                  }
                }
              }}
              onMouseEnter={(e) => {
                if (!dragSelectRef.current || !(e.buttons & 1)) return;
                dragApplyRef.current?.(rowIdx, colIndex);
              }}
              onDblClick={(e) => {
                if (isEditing) return;
                e.preventDefault();
                if (col.is_url && val.trim().length > 0) {
                  onOpenUrl(val.trim());
                } else {
                  startEdit(row, colIndex);
                }
              }}
              onContextMenu={(e) => {
                if (isEditing) return;
                e.preventDefault();
                onCellContextMenu(e, row, colIndex, col);
              }}
            >
              {isEditing
                ? (
                    <input
                      ref={editorRef}
                      class="cell-editor"
                      value={editing.draft}
                      onInput={(e) => {
                        const draft = e.currentTarget.value;
                        setEditing((prev) => (prev ? { ...prev, draft } : null));
                        if (editing.isGroup) {
                          setEditComboShowAll(false);
                          setEditComboActiveIdx(-1);
                        }
                      }}
                      onBlur={() => {
                        void commitEdit();
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (editing.isGroup && editComboOptions.length > 0 && e.key === "ArrowDown") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditComboActiveIdx((prev) => (prev + 1) % editComboOptions.length);
                          return;
                        }
                        if (editing.isGroup && editComboOptions.length > 0 && e.key === "ArrowUp") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditComboActiveIdx((prev) =>
                            prev <= 0 ? editComboOptions.length - 1 : prev - 1,
                          );
                          return;
                        }
                        if (e.key === "Enter") {
                          e.preventDefault();
                          e.stopPropagation();
                          if (
                            editing.isGroup &&
                            editComboActiveIdx >= 0 &&
                            editComboOptions[editComboActiveIdx] !== undefined
                          ) {
                            void commitEdit(editComboOptions[editComboActiveIdx]);
                          } else {
                            void commitEdit();
                          }
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelEdit();
                        }
                      }}
                    />
                  )
                : (
                    <Fragment>
                      <span class={`grid-cell-text ${val.trim() ? "has-value" : ""}`}>
                        {val}
                      </span>
                      {cellTagText && (<span class="cell-tag-text">{cellTagText}</span>)}
                      {col.is_url &&
                      val.trim().length > 0 &&
                      (
                        <button
                          type="button"
                          class="cell-url-btn"
                          tabIndex={-1}
                          title="打开链接"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenUrl(val.trim());
                          }}
                        >
                          <ExternalLink size={12} />
                        </button>
                      )}
                    </Fragment>
                  )}
            </div>
          );
        })}
      </div>
    ));
  }

  return (
    <div
      ref={scrollRef}
      class={`grid-container ${showLines ? "show-lines" : ""} ${
        totalWidth <= containerWidth ? "no-hscroll" : ""
      }`}
      tabIndex={0}
      onScroll={handleScroll}
      onKeyDown={handleGridKeyDown}
    >
      <div class="grid-canvas" style={{ width: totalWidth }}>
        <div class="grid-header" style={{ width: totalWidth }}>
          <div class="grid-header-corner" />
          {columns.map((col, idx) => {
            const key = String(col.id);
            const rawFilter = columnFilters[key] ?? "";
            const isQuickCol =
              quickFilterColumnId === col.id &&
              Boolean(quickFilterText && quickFilterText.length > 0);
            const displayFilter = rawFilter || (isQuickCol ? (quickFilterText ?? "") : "");
            const isEmptyActive = emptySet.has(col.id);
            const isNonEmptyActive = !isEmptyActive && nonEmptySet.has(col.id);
            const hasValue = displayFilter.length > 0;

            return (
              <div
                key={col.id}
                class="grid-header-cell"
                style={{ width: colWidths[idx] }}
                data-combo-col={col.is_group ? col.id : undefined}
              >
                <div class="header-filter-wrap">
                  <input
                    ref={(el) => {
                      if (el) filterInputRefs.current.set(col.id, el);
                      else filterInputRefs.current.delete(col.id);
                    }}
                    class={`header-filter-input ${hasValue && !isEmptyActive ? "active" : ""} ${
                      col.is_group && !isEmptyActive ? "has-dropdown" : ""
                    }`}
                    disabled={isEmptyActive}
                    value={isEmptyActive ? "" : displayFilter}
                    placeholder={columnDisplayName(col)}
                    onFocus={(e) => {
                      if (col.is_group && !isEmptyActive) {
                        const wrap = e.currentTarget.parentElement;
                        if (wrap) openComboFor(col.id, wrap, !hasValue);
                      }
                    }}
                    onClick={(e) => {
                      if (col.is_group && !isEmptyActive && openCombo?.columnId !== col.id) {
                        const wrap = e.currentTarget.parentElement;
                        if (wrap) openComboFor(col.id, wrap, !hasValue);
                      }
                    }}
                    onInput={(e) => {
                      const value = e.currentTarget.value;
                      const wrap = e.currentTarget.parentElement;
                      onColumnFilterChange(col.id, value, false);
                      if (col.is_group && wrap) {
                        openComboFor(col.id, wrap, false);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      const isThisComboOpen = col.is_group && openCombo?.columnId === col.id;
                      if (e.key === "ArrowDown" && col.is_group) {
                        e.preventDefault();
                        if (!isThisComboOpen) {
                          const wrap = e.currentTarget.parentElement;
                          if (wrap) openComboFor(col.id, wrap, true);
                        } else if (comboOptions.length > 0) {
                          setComboActiveIdx((prev) => (prev + 1) % comboOptions.length);
                        }
                      } else if (e.key === "ArrowUp" && isThisComboOpen) {
                        e.preventDefault();
                        if (comboOptions.length > 0) {
                          setComboActiveIdx((prev) => (prev - 1 + comboOptions.length) % comboOptions.length);
                        }
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        if (isThisComboOpen && comboOptions.length > 0 && comboOptions[comboActiveIdx] !== undefined) {
                          onColumnFilterChange(col.id, comboOptions[comboActiveIdx], true);
                          setOpenCombo(null);
                        } else {
                          onColumnFilterChange(col.id, e.currentTarget.value, true);
                        }
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        if (isThisComboOpen) {
                          setOpenCombo(null);
                        } else if (hasValue) {
                          onColumnFilterChange(col.id, "", true);
                        } else {
                          e.currentTarget.blur();
                          scrollRef.current?.focus({ preventScroll: true });
                        }
                      }
                    }}
                  />
                  {hasValue &&
                  !isEmptyActive &&
                  (
                    <button
                      type="button"
                      class={`header-inline-btn ${col.is_group ? "clear-shifted" : ""}`}
                      tabIndex={-1}
                      aria-label="清空"
                      onClick={() => {
                        onColumnFilterChange(col.id, "", true);
                        setOpenCombo(null);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                  {col.is_group &&
                  !isEmptyActive &&
                  (
                    <button
                      type="button"
                      class={`header-inline-btn header-combo-toggle ${
                        openCombo?.columnId === col.id ? "open" : ""
                      }`}
                      tabIndex={-1}
                      aria-label="选择分组"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        if (openCombo?.columnId === col.id && openCombo.showAll) {
                          setOpenCombo(null);
                          return;
                        }
                        const wrap = e.currentTarget.parentElement;
                        if (wrap) openComboFor(col.id, wrap, true);
                      }}
                    >
                      <ChevronDown size={13} />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  class={`header-empty-btn ${
                    isEmptyActive ? "active" : isNonEmptyActive ? "active non-empty" : ""
                  }`}
                  tabIndex={-1}
                  title={
                    isEmptyActive
                      ? "已启用：仅显示本列为空的行（点击切换为仅看非空）"
                      : isNonEmptyActive
                        ? "已启用：仅显示本列非空的行（再次点击取消）"
                        : "筛选本列为空的行（再点切换为仅看非空）"
                  }
                  onClick={() => {
                    if (!isEmptyActive && !isNonEmptyActive && openCombo?.columnId === col.id) {
                      setOpenCombo(null);
                    }
                    onToggleEmptyColumn(col.id);
                  }}
                >
                  {isNonEmptyActive ? "≠∅" : "∅"}
                </button>
                {idx < columns.length - 1 &&
                (
                  <div
                    class={`col-resizer ${draggingCol === idx ? "dragging" : ""}`}
                    onPointerDown={(e) => handleResizePointerDown(idx, e)}
                  />
                )}
              </div>
            );
          })}
        </div>

        <div class="grid-body" style={{ height: totalHeight, width: totalWidth }}>
          {renderedRows}
        </div>
      </div>

      {openCombo &&
      (
        <div
          ref={comboRef}
          class="combo-menu"
          style={{
            left: openCombo.left,
            top: openCombo.top,
            width: openCombo.width,
            maxHeight: openCombo.maxHeight,
          }}
        >
          {Boolean(columnFilters[String(openCombo.columnId)]) &&
          (<>
            <button
              type="button"
              class="combo-item combo-item-clear"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onColumnFilterChange(openCombo.columnId, "", true);
                setOpenCombo(null);
              }}
            >
              <span class="combo-item-label">全部（清空筛选）</span>
            </button>
            <div class="combo-divider" />
          </>)}
          {comboOptions.length === 0
            ? (<div class="combo-empty">无匹配分组</div>)
            : comboOptions.map((option, optIdx) => {
                const isSelected = (columnFilters[String(openCombo.columnId)] ?? "") === option;
                const isHighlighted = optIdx === comboActiveIdx;
                return (
                  <button
                    key={option}
                    type="button"
                    data-combo-idx={optIdx}
                    title={option}
                    class={`combo-item ${isSelected ? "selected" : ""} ${
                      isHighlighted ? "highlighted" : ""
                    }`}
                    onMouseEnter={() => setComboActiveIdx(optIdx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      onColumnFilterChange(openCombo.columnId, option, true);
                      setOpenCombo(null);
                    }}
                  >
                    <span class="combo-item-label">{option}</span>
                    {isSelected && (<span class="combo-item-check">✓</span>)}
                  </button>
                );
              })}
        </div>
      )}

      {editing?.isGroup &&
      editComboRect &&
      editComboOptions.length > 0 &&
      (
        <div
          ref={editComboRef}
          class="combo-menu"
          style={{
            left: editComboRect.left,
            top: editComboRect.top,
            width: editComboRect.width,
            maxHeight: editComboRect.maxHeight,
          }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {editComboOptions.map((option, optIdx) => {
            const isSelected = editing.draft === option;
            const isHighlighted = optIdx === editComboActiveIdx;
            return (
              <button
                key={option}
                type="button"
                data-edit-combo-idx={optIdx}
                title={option}
                class={`combo-item ${isSelected ? "selected" : ""} ${
                  isHighlighted ? "highlighted" : ""
                }`}
                onMouseEnter={() => setEditComboActiveIdx(optIdx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void commitEdit(option)}
              >
                <span class="combo-item-label">{option}</span>
                {isSelected && (<span class="combo-item-check">✓</span>)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
