import { html, useEffect, useRef, useState } from "../lib/html.js";
import { X } from "../lib/icons.js";
import { columnDisplayName, errorMessage } from "../lib/api.js";

export function RowEditorModal({
  mode = "add",
  initialValues = null,
  columns,
  groupCandidates,
  onSubmit,
  onClose,
}) {
  const isEdit = mode === "edit";
  const [values, setValues] = useState(() =>
    columns.map((_, idx) => (initialValues ? (initialValues[idx] ?? "") : "")),
  );
  const [addedCount, setAddedCount] = useState(0);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const firstRef = useRef(null);

  useEffect(() => {
    firstRef.current?.focus();
    if (isEdit && firstRef.current?.select) {
      firstRef.current.select();
    }
  }, [isEdit]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const submitForm = async (keepOpen) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
      if (keepOpen && !isEdit) {
        setAddedCount((c) => c + 1);
        setValues(columns.map(() => ""));
        window.requestAnimationFrame(() => firstRef.current?.focus());
      } else {
        onClose();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    void submitForm(false);
  };

  return html`
    <div class="modal-backdrop" onMouseDown=${onClose}>
      <form
        class="modal modal-md"
        onMouseDown=${(e) => e.stopPropagation()}
        onSubmit=${handleSubmit}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">${isEdit ? "编辑整行" : "添加数据"}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick=${onClose}
            aria-label="关闭"
          >
            <${X} size=${15} />
          </button>
        </div>
        <div class="modal-body">
          ${columns.map((col, idx) => {
            const candidates = col.is_group ? (groupCandidates[String(col.id)] ?? []) : [];
            const listId = candidates.length > 0 ? `group-dl-${col.id}` : undefined;
            return html`
              <div key=${col.id} class="form-field">
                <label class="form-label">${columnDisplayName(col)}</label>
                <input
                  ref=${idx === 0 ? firstRef : undefined}
                  class="input"
                  value=${values[idx] ?? ""}
                  list=${listId}
                  onInput=${(e) => {
                    const val = e.currentTarget.value;
                    setValues((prev) => {
                      const next = [...prev];
                      next[idx] = val;
                      return next;
                    });
                  }}
                />
                ${listId &&
                html`
                  <datalist id=${listId}>
                    ${candidates.map((item) => html`<option key=${item} value=${item} />`)}
                  </datalist>
                `}
              </div>
            `;
          })}
          ${error && html`<div class="form-error">${error}</div>`}
        </div>
        <div class="modal-footer modal-footer-split">
          <span class="modal-footer-hint">
            ${!isEdit && addedCount > 0 ? `已添加 ${addedCount} 行` : ""}
          </span>
          <div class="modal-footer-actions">
            <button type="button" class="btn" onClick=${onClose} disabled=${busy}>
              取消
            </button>
            ${!isEdit &&
            html`
              <button
                type="button"
                class="btn"
                disabled=${busy}
                onClick=${() => void submitForm(true)}
              >
                继续添加
              </button>
            `}
            <button type="submit" class="btn btn-primary" disabled=${busy}>
              ${isEdit ? "保存" : "添加"}
            </button>
          </div>
        </div>
      </form>
    </div>
  `;
}
