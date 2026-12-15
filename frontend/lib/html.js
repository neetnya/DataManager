import { h, Fragment, render, Component } from "../vendor/preact.module.js";
import htm from "../vendor/htm.module.js";

export {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "../vendor/hooks.module.js";

export { h, Fragment, render, Component };
export const html = htm.bind(h);
