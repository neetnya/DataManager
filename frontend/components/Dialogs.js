import { html, useEffect, useLayoutEffect, useRef, useState } from "../lib/html.js";
import { X } from "../lib/icons.js";

export function ConfirmDialog({ title, message, actions, onAction, onCancel }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return html`
    <div class="modal-backdrop high" onMouseDown=${onCancel}>
      <div
        class="modal"
        onMouseDown=${(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">${title}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick=${onCancel}
            aria-label="关闭"
          >
            <${X} size=${15} />
          </button>
        </div>
        <div class="modal-body">
          <p class="dialog-message">${message}</p>
        </div>
        <div class="modal-footer">
          ${actions.map(
            (act) => html`
              <button
                key=${act.id}
                type="button"
                class=${`btn ${
                  act.variant === "primary"
                    ? "btn-primary"
                    : act.variant === "danger"
                      ? "btn-danger"
                      : ""
                }`}
                onClick=${() => onAction(act.id)}
              >
                ${act.label}
              </button>
            `,
          )}
        </div>
      </div>
    </div>
  `;
}

export function InputDialog({
  title,
  label,
  initialValue = "",
  placeholder = "",
  confirmLabel = "确定",
  onConfirm,
  onCancel,
}) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const err = await onConfirm(value);
      if (err) {
        setError(err);
      }
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="modal-backdrop high" onMouseDown=${onCancel}>
      <form
        class="modal"
        onMouseDown=${(e) => e.stopPropagation()}
        onSubmit=${handleSubmit}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">${title}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick=${onCancel}
            aria-label="关闭"
          >
            <${X} size=${15} />
          </button>
        </div>
        <div class="modal-body">
          <div class="form-field">
            ${label && html`<label class="form-label">${label}</label>`}
            <input
              ref=${inputRef}
              class="input"
              value=${value}
              placeholder=${placeholder}
              onInput=${(e) => setValue(e.currentTarget.value)}
            />
          </div>
          ${error && html`<div class="form-error">${error}</div>`}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" onClick=${onCancel} disabled=${busy}>
            取消
          </button>
          <button type="submit" class="btn btn-primary" disabled=${busy}>
            ${confirmLabel}
          </button>
        </div>
      </form>
    </div>
  `;
}

export function ContextMenu({ x, y, entries, onClose }) {
  const menuRef = useRef(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 6;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [x, y, entries]);

  useEffect(() => {
    const onDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    const onScroll = () => onClose();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [onClose]);

  return html`
    <div
      ref=${menuRef}
      class="context-menu"
      style=${{ left: pos.left, top: pos.top }}
      onContextMenu=${(e) => e.preventDefault()}
    >
      ${entries.map((entry) => {
        if (entry.type === "separator") {
          return html`<div key=${entry.id} class="context-menu-sep" />`;
        }
        if (entry.type === "label") {
          return html`
            <div key=${entry.id} class="context-menu-label" title=${entry.text}>
              ${entry.text}
            </div>
          `;
        }
        return html`
          <button
            key=${entry.id}
            type="button"
            class=${`context-menu-item ${entry.danger ? "danger" : ""}`}
            disabled=${entry.disabled}
            onClick=${() => {
              onClose();
              entry.onSelect();
            }}
          >
            <span>${entry.label}</span>
          </button>
        `;
      })}
    </div>
  `;
}
