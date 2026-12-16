import type { JSX } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ColumnMeta } from "../lib/types";
import { ChevronDown, X } from "lucide-preact";
import { columnDisplayName, errorMessage } from "../lib/api";
import { useModalStack } from "../lib/modalStack";

export interface RowEditorModalProps {
  mode?: "add" | "edit";
  initialValues?: string[] | null;
  columns: ColumnMeta[];
  groupCandidates: Record<string, string[]>;
  onSubmit: (values: string[]) => Promise<void> | void;
  onClose: () => void;
}

interface OpenComboState {
  colIndex: number;
  colId: number;
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  showAll: boolean;
}

export function RowEditorModal({
  mode = "add",
  initialValues = null,
  columns,
  groupCandidates,
  onSubmit,
  onClose,
}: RowEditorModalProps) {
  const isEdit = mode === "edit";
  const [values, setValues] = useState(() =>
    columns.map((_, idx) => (initialValues ? (initialValues[idx] ?? "") : "")),
  );
  const [addedCount, setAddedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [openCombo, setOpenCombo] = useState<OpenComboState | null>(null);
  const [comboActiveIdx, setComboActiveIdx] = useState(-1);

  const busyRef = useRef(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const comboRef = useRef<HTMLDivElement>(null);
  const openComboRef = useRef<OpenComboState | null>(null);
  openComboRef.current = openCombo;

  useEffect(() => {
    firstRef.current?.focus();
    if (isEdit) {
      firstRef.current?.select();
    }
  }, [isEdit]);

  const handleEscape = useCallback(() => {
    if (openComboRef.current) {
      setOpenCombo(null);
      setComboActiveIdx(-1);
      return;
    }
    onClose();
  }, [onClose]);

  useModalStack({ close: handleEscape });

  const openComboFor = useCallback((colIndex: number, colId: number, anchorEl: HTMLElement, showAll: boolean) => {
    const rect = anchorEl.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 160), Math.max(160, window.innerWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUpward = spaceBelow < 140 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(100, Math.min(240, openUpward ? spaceAbove : spaceBelow));
    const left = Math.max(6, Math.min(rect.left, window.innerWidth - width - 6));
    const top = openUpward ? Math.max(6, rect.top - maxHeight - 4) : rect.bottom + 4;
    setOpenCombo({ colIndex, colId, left, top, width, maxHeight, showAll });
    setComboActiveIdx(-1);
  }, []);

  useEffect(() => {
    if (!openCombo) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && comboRef.current?.contains(target)) return;
      if (target?.closest?.(`[data-row-combo-col="${openCombo.colId}"]`)) return;
      setOpenCombo(null);
      setComboActiveIdx(-1);
    };
    const onResize = () => {
      setOpenCombo(null);
      setComboActiveIdx(-1);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [openCombo]);

  const comboOptions = useMemo(() => {
    if (!openCombo) return [];
    const all = groupCandidates[String(openCombo.colId)] ?? [];
    if (openCombo.showAll) return all;
    const q = (values[openCombo.colIndex] ?? "").trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => item.toLowerCase().includes(q));
  }, [groupCandidates, openCombo, values]);

  useEffect(() => {
    if (!openCombo || !comboRef.current || comboActiveIdx < 0) return;
    const activeEl = comboRef.current.querySelector?.(`[data-row-combo-idx="${comboActiveIdx}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [comboActiveIdx, openCombo]);

  const applyComboOption = useCallback((colIndex: number, option: string) => {
    setValues((prev) => {
      const next = [...prev];
      next[colIndex] = option;
      return next;
    });
    setOpenCombo(null);
    setComboActiveIdx(-1);
  }, []);

  const submitForm = async (keepOpen: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setOpenCombo(null);
    try {
      await onSubmit(values);
      if (keepOpen && !isEdit) {
        setValues(columns.map(() => ""));
        setAddedCount((c) => c + 1);
        window.requestAnimationFrame(() => firstRef.current?.focus());
      } else {
        onClose();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleSubmit = (e: JSX.TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submitForm(false);
  };

  return (
    <div class="modal-backdrop" onMouseDown={onClose}>
      <form
        class="modal modal-md"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">{isEdit ? "编辑整行" : "添加数据"}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
        <div
          class="modal-body"
          onScroll={() => {
            if (openComboRef.current) {
              setOpenCombo(null);
              setComboActiveIdx(-1);
            }
          }}
        >
          {columns.map((col, idx) => {
            const candidates = col.is_group ? (groupCandidates[String(col.id)] ?? []) : [];
            const hasCombo = col.is_group && candidates.length > 0;
            const isThisOpen = openCombo?.colIndex === idx;
            const fieldValue = values[idx] ?? "";

            return (
              <div key={col.id} class="form-field">
                <label class="form-label">{columnDisplayName(col)}</label>
                {hasCombo ? (
                  <div class="form-combo-wrap" data-row-combo-col={col.id}>
                    <input
                      ref={idx === 0 ? firstRef : undefined}
                      class="input"
                      value={fieldValue}
                      onFocus={(e) => {
                        const wrap = e.currentTarget.parentElement;
                        if (wrap) openComboFor(idx, col.id, wrap, true);
                      }}
                      onClick={(e) => {
                        if (!isThisOpen) {
                          const wrap = e.currentTarget.parentElement;
                          if (wrap) openComboFor(idx, col.id, wrap, true);
                        }
                      }}
                      onInput={(e) => {
                        const val = e.currentTarget.value;
                        const wrap = e.currentTarget.parentElement;
                        setValues((prev) => {
                          const next = [...prev];
                          next[idx] = val;
                          return next;
                        });
                        if (wrap) openComboFor(idx, col.id, wrap, false);
                      }}
                      onKeyDown={(e) => {
                        if (e.isComposing || e.keyCode === 229) return;
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          if (!isThisOpen) {
                            const wrap = e.currentTarget.parentElement;
                            if (wrap) openComboFor(idx, col.id, wrap, true);
                          } else if (comboOptions.length > 0) {
                            setComboActiveIdx((prev) => (prev + 1) % comboOptions.length);
                          }
                        } else if (e.key === "ArrowUp" && isThisOpen && comboOptions.length > 0) {
                          e.preventDefault();
                          setComboActiveIdx((prev) =>
                            prev <= 0 ? comboOptions.length - 1 : prev - 1,
                          );
                        } else if (
                          e.key === "Enter" &&
                          isThisOpen &&
                          comboActiveIdx >= 0 &&
                          comboOptions[comboActiveIdx] !== undefined
                        ) {
                          e.preventDefault();
                          e.stopPropagation();
                          applyComboOption(idx, comboOptions[comboActiveIdx]);
                        } else if (e.key === "Escape" && isThisOpen) {
                          e.preventDefault();
                          e.stopPropagation();
                          setOpenCombo(null);
                          setComboActiveIdx(-1);
                        }
                      }}
                    />
                    <button
                      type="button"
                      class={`form-combo-toggle ${isThisOpen ? "open" : ""}`}
                      tabIndex={-1}
                      aria-label="选择分组"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        if (isThisOpen && openCombo?.showAll) {
                          setOpenCombo(null);
                          setComboActiveIdx(-1);
                          return;
                        }
                        const wrap = e.currentTarget.parentElement;
                        if (wrap) openComboFor(idx, col.id, wrap, true);
                      }}
                    >
                      <ChevronDown size={14} />
                    </button>
                  </div>
                ) : (
                  <input
                    ref={idx === 0 ? firstRef : undefined}
                    class="input"
                    value={fieldValue}
                    onInput={(e) => {
                      const val = e.currentTarget.value;
                      setValues((prev) => {
                        const next = [...prev];
                        next[idx] = val;
                        return next;
                      });
                    }}
                  />
                )}
              </div>
            );
          })}
          {error && (<div class="form-error">{error}</div>)}
        </div>
        <div class="modal-footer modal-footer-split">
          <span class="modal-footer-hint">
            {!isEdit && addedCount > 0 ? `已添加 ${addedCount} 行` : ""}
          </span>
          <div class="modal-footer-actions">
            <button type="button" class="btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            {!isEdit &&
            (
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => void submitForm(true)}
              >
                添加并继续
              </button>
            )}
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {isEdit ? "保存" : "添加"}
            </button>
          </div>
        </div>
      </form>

      {openCombo && (
        <div
          ref={comboRef}
          class="combo-menu combo-menu-modal"
          style={{
            left: openCombo.left,
            top: openCombo.top,
            width: openCombo.width,
            maxHeight: openCombo.maxHeight,
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {comboOptions.length === 0 ? (
            <div class="combo-empty">无匹配分组</div>
          ) : (
            comboOptions.map((option, optIdx) => {
              const isSelected = (values[openCombo.colIndex] ?? "") === option;
              const isHighlighted = optIdx === comboActiveIdx;
              return (
                <button
                  key={option}
                  type="button"
                  data-row-combo-idx={optIdx}
                  title={option}
                  class={`combo-item ${isSelected ? "selected" : ""} ${
                    isHighlighted ? "highlighted" : ""
                  }`}
                  onMouseEnter={() => setComboActiveIdx(optIdx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={() => applyComboOption(openCombo.colIndex, option)}
                >
                  <span class="combo-item-label">{option}</span>
                  {isSelected && <span class="combo-item-check">✓</span>}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
