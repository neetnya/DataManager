import { Component, h } from "./html.js";

// 浅比较 props 的 memo 包装（vendor 中无 preact/compat）。
export function memoShallow(Inner) {
  class Memo extends Component {
    shouldComponentUpdate(next) {
      const prev = this.props;
      const keys = Object.keys(next);
      if (keys.length !== Object.keys(prev).length) return true;
      for (const k of keys) {
        if (next[k] !== prev[k]) return true;
      }
      return false;
    }
    render(props) {
      return h(Inner, props);
    }
  }
  Memo.displayName = `Memo(${Inner.name || "Component"})`;
  return Memo;
}
