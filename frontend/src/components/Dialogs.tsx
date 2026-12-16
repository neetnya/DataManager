import type { JSX } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { X } from "lucide-preact";
import { errorMessage } from "../lib/api";
import { useModalStack } from "../lib/modalStack";


export interface DialogAction {
  id: string;
  label: string;
  variant?: "primary" | "danger" | "default";
}

export interface ConfirmDialogProps {
  title: string;
  message: string;
  actions: DialogAction[];
  onAction: (id: string) => void;
  onCancel: () => void;
}

export interface InputDialogProps {
  title: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => Promise<string | null | void> | string | null | void;
  onCancel: () => void;
}

export type ContextMenuEntry =
  | { id: string; type: "separator" }
  | { id: string; type: "label"; text: string }
  | { id: string; type?: "item"; label: string; danger?: boolean; disabled?: boolean; onSelect: () => void };

export interface ContextMenuProps {
  x: number;
  y: number;
  entries: ContextMenuEntry[];
  onClose: () => void;
}

export function ConfirmDialog({ title, message, actions, onAction, onCancel }: ConfirmDialogProps) {
  const primaryRef = useRef<HTMLButtonElement>(null);
  const primaryId = (actions.find((a) => a.variant === "primary") ?? actions.find((a) => a.variant === "danger") ?? actions[actions.length - 1])?.id;

  useModalStack({
    close: onCancel,
    enter: () => {
      if (primaryId !== undefined) onAction(primaryId);
    },
  });

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    primaryRef.current?.focus();
    return () => {
      if (prev && typeof prev.focus === "function" && document.contains(prev)) {
        prev.focus();
      }
    };
  }, []);

  return (
    <div class="modal-backdrop high" onMouseDown={onCancel}>
      <div
        class="modal"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">{title}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick={onCancel}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
        <div class="modal-body">
          <p class="dialog-message">{message}</p>
        </div>
        <div class="modal-footer">
          {actions.map(
            (act) => (
              <button
                key={act.id}
                ref={act.id === primaryId ? primaryRef : undefined}
                type="button"
                class={`btn ${
                  act.variant === "primary"
                    ? "btn-primary"
                    : act.variant === "danger"
                      ? "btn-danger"
                      : ""
                }`}
                onClick={() => onAction(act.id)}
              >
                {act.label}
              </button>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

export function InputDialog({
  title,
  label,
  initialValue = "",
  placeholder = "",
  confirmLabel = "确定",
  onConfirm,
  onCancel,
}: InputDialogProps) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useModalStack({ close: onCancel });

  const handleSubmit = async (e: JSX.TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const err = await onConfirm(value);
      if (err) {
        setError(err);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div class="modal-backdrop high" onMouseDown={onCancel}>
      <form
        class="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">{title}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick={onCancel}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
        <div class="modal-body">
          <div class="form-field">
            {label && (<label class="form-label">{label}</label>)}
            <input
              ref={inputRef}
              class="input"
              value={value}
              placeholder={placeholder}
              onInput={(e) => setValue(e.currentTarget.value)}
            />
          </div>
          {error && (<div class="form-error">{error}</div>)}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy}>
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ContextMenu({ x, y, entries, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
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

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useModalStack({ close: () => onCloseRef.current() });

  useEffect(() => {
    const close = () => onCloseRef.current();
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) close();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, []);

  return (
    <div
      ref={menuRef}
      class="context-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((entry) => {
        if (entry.type === "separator") {
          return (<div key={entry.id} class="context-menu-sep" />);
        }
        if (entry.type === "label") {
          return (
            <div key={entry.id} class="context-menu-label" title={entry.text}>
              {entry.text}
            </div>
          );
        }
        return (
          <button
            key={entry.id}
            type="button"
            class={`context-menu-item ${entry.danger ? "danger" : ""}`}
            disabled={entry.disabled}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
          >
            <span>{entry.label}</span>
          </button>
        );
      })}
    </div>
  );
}
