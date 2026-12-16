import { useEffect, useRef } from "preact/hooks";
import type { RefObject } from "preact";

export interface ModalHandlers {
  close: () => void;
  enter?: () => void;
}

interface ModalToken {
  ref: RefObject<ModalHandlers>;
}

const stack: ModalToken[] = [];

function onKeyDown(e: KeyboardEvent): void {
  if (stack.length === 0) return;
  const top = stack[stack.length - 1];
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.ref.current?.close();
    return;
  }
  if (e.key === "Enter" && top.ref.current?.enter) {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "BUTTON" || tag === "TEXTAREA" || tag === "A") return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.ref.current.enter();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("keydown", onKeyDown, true);
}

export function isTopModal(token: ModalToken): boolean {
  return stack.length > 0 && stack[stack.length - 1] === token;
}

export function useModalStack(handlers: ModalHandlers): void {
  const ref = useRef<ModalHandlers>(handlers);
  ref.current = handlers;
  useEffect(() => {
    const token: ModalToken = { ref };
    stack.push(token);
    return () => {
      const idx = stack.indexOf(token);
      if (idx !== -1) stack.splice(idx, 1);
    };
  }, []);
}
