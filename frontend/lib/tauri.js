function getTauri() {
  const api = globalThis.__TAURI__;
  if (!api) {
    throw new Error(
      "未检测到 Tauri 运行时，请确认 src-tauri/tauri.conf.json 已启用 app.withGlobalTauri: true。",
    );
  }
  return api;
}

export function invoke(cmd, args) {
  return getTauri().core.invoke(cmd, args);
}

export function listen(event, handler) {
  return getTauri().event.listen(event, handler);
}

export function getCurrentWindow() {
  return getTauri().window.getCurrentWindow();
}

export function openDialog(options) {
  const dialog = getTauri().dialog;
  if (!dialog || typeof dialog.open !== "function") {
    throw new Error("Tauri dialog 插件全局接口不可用。");
  }
  return dialog.open(options);
}

export function readClipboardText() {
  const clipboard = getTauri().clipboardManager;
  if (!clipboard || typeof clipboard.readText !== "function") {
    throw new Error("Tauri clipboard-manager 插件全局接口不可用。");
  }
  return clipboard.readText();
}

export function writeClipboardText(text) {
  const clipboard = getTauri().clipboardManager;
  if (!clipboard || typeof clipboard.writeText !== "function") {
    throw new Error("Tauri clipboard-manager 插件全局接口不可用。");
  }
  return clipboard.writeText(text);
}
