import { useEffect, useRef } from "./html.js";

// 模块级弹层栈：只有最顶层的弹层响应 Esc / Enter。
// 全局监听器在模块加载时（早于各组件 effect）注册一次，因此能先于其它窗口级捕获监听器执行。
const stack = [];

function onKeyDown(e) {
  if (stack.length === 0) return;
  const top = stack[stack.length - 1];
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.ref.current.close();
    return;
  }
  if (e.key === "Enter" && top.ref.current.enter) {
    const tag = e.target?.tagName;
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

export function isTopModal(token) {
  return stack.length > 0 && stack[stack.length - 1] === token;
}

/**
 * 注册为弹层。handlers = { close, enter? }，始终使用最新引用，监听器只绑定一次。
 */
export function useModalStack(handlers) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const token = { ref };
    stack.push(token);
    return () => {
      const idx = stack.indexOf(token);
      if (idx !== -1) stack.splice(idx, 1);
    };
  }, []);
}
