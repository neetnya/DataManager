import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { AppConfig, BackupConfig, LocalBackupInfo, RemoteBackupInfo, TableMeta, TransferProgress, WebDavConfig } from "../lib/types";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Download,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-preact";
import { api, errorMessage, formatBytes } from "../lib/api";

export interface BackupPanelProps {
  config: AppConfig;
  hasUnsavedSettings: boolean;
  onConfigSaved: (config: AppConfig) => void;
  onCsvImported: (table: TableMeta) => Promise<void> | void;
  onConfirm: (title: string, message: string, confirmLabel?: string, danger?: boolean) => Promise<boolean>;
  onAlert: (title: string, message: string) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}

interface StatusBanner {
  kind: "ok" | "err" | "info";
  text: string;
}

export function BackupPanel({
  config,
  hasUnsavedSettings,
  onConfigSaved,
  onCsvImported,
  onConfirm,
  onAlert,
  onBusyChange,
}: BackupPanelProps) {
  const [webdav, setWebdav] = useState(config.webdav);
  const [backup, setBackup] = useState(config.backup);
  const [keepCountText, setKeepCountText] = useState(String(config.backup.keep_count ?? 0));
  const [localList, setLocalList] = useState<LocalBackupInfo[]>([]);
  const [remoteList, setRemoteList] = useState<RemoteBackupInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [status, setStatus] = useState<StatusBanner | null>(null);
  const activeOpRef = useRef<string | null>(null);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    onBusyChangeRef.current?.(busy || transferring);
  }, [busy, transferring]);

  useEffect(() => () => onBusyChangeRef.current?.(false), []);

  useEffect(() => {
    setWebdav(config.webdav);
  }, [
    config.webdav.url,
    config.webdav.user,
    config.webdav.password,
    config.webdav.directory,
    config.webdav.file_name_prefix,
  ]);

  useEffect(() => {
    setBackup(config.backup);
    setKeepCountText(String(config.backup.keep_count ?? 0));
  }, [config.backup.keep_count]);

  const refreshLocal = useCallback(async () => {
    try {
      const items = await api.getLocalBackups();
      setLocalList(items);
    } catch (err) {
      onAlert("读取备份失败", errorMessage(err));
    }
  }, [onAlert]);

  useEffect(() => {
    void refreshLocal();
  }, [refreshLocal]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void listen<TransferProgress>("webdav-progress", (event) => {
      const payload = event.payload;
      if (!activeOpRef.current || payload?.op !== activeOpRef.current) return;
      setProgress(payload);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  const saveConfigPair = async (nextWebdav: WebDavConfig, nextBackup: BackupConfig, silent = false) => {
    try {
      const saved = await api.saveBackupWebDavConfig(nextWebdav, nextBackup);
      onConfigSaved(saved);
      if (!silent) {
        setStatus({ kind: "ok", text: "备份配置已保存（立即生效）。" });
      }
      return true;
    } catch (err) {
      onAlert("保存失败", errorMessage(err));
      return false;
    }
  };

  const handleSaveKeepCount = async () => {
    const parsed = Number.parseInt(keepCountText.trim(), 10);
    const clamped = Number.isFinite(parsed) ? Math.min(999, Math.max(0, parsed)) : 0;
    setKeepCountText(String(clamped));
    const nextBackup = { keep_count: clamped };
    setBackup(nextBackup);
    if (clamped === config.backup.keep_count) return true;
    // 仅保存保留份数，避免把未确认的 WebDAV 草稿静默写入磁盘
    return saveConfigPair(config.webdav, nextBackup, true);
  };

  const handleImportCsv = async () => {
    try {
      const selected = await openDialog({
        directory: false,
        multiple: false,
        filters: [{ name: "CSV 文件", extensions: ["csv", "txt"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      setBusy(true);
      const table = await api.importCsv(selected);
      await onCsvImported(table);
      setStatus({ kind: "ok", text: `已导入为新表「${table.name}」，点击底部“保存”后生效。` });
    } catch (err) {
      onAlert("导入失败", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportAllCsv = async () => {
    try {
      const selected = await openDialog({ directory: true, multiple: false });
      if (!selected || Array.isArray(selected)) return;
      setBusy(true);
      const written = await api.exportAllCsv(selected);
      setStatus({ kind: "ok", text: `已导出 ${written.length} 个 CSV 文件。` });
    } catch (err) {
      onAlert("导出失败", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTriggerLocalBackup = async () => {
    setBusy(true);
    try {
      const ok = await handleSaveKeepCount();
      if (!ok) return;
      const info = await api.triggerLocalBackup();
      await refreshLocal();
      setStatus({ kind: "ok", text: `已创建备份：${info.file_name}` });
    } catch (err) {
      onAlert("备份失败", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteLocal = async (fileName: string) => {
    const ok = await onConfirm("删除备份", `确定删除本地备份「${fileName}」？`, "删除", true);
    if (!ok) return;
    try {
      await api.removeLocalBackup(fileName);
      await refreshLocal();
    } catch (err) {
      onAlert("删除失败", errorMessage(err));
    }
  };

  const handleRestoreLocal = async (fileName: string) => {
    const extra = hasUnsavedSettings ? "\n当前未保存的设置改动将会丢失。" : "";
    const ok = await onConfirm(
      "恢复备份",
      `确定使用「${fileName}」覆盖当前数据库并重启应用？\n恢复前会自动备份当前库。${extra}`,
      "恢复",
      true,
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.restoreLocalBackup(fileName);
    } catch (err) {
      setBusy(false);
      onAlert("恢复失败", errorMessage(err));
    }
  };

  const handleWebDavTest = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await api.webdavTest(webdav);
      setStatus({
        kind: res.connected ? "ok" : "err",
        text: res.message,
      });
    } catch (err) {
      setStatus({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleWebDavList = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const items = await api.webdavList(webdav);
      setRemoteList(items);
      setStatus({ kind: "info", text: `共找到 ${items.length} 个远端备份。` });
    } catch (err) {
      onAlert("读取远端备份失败", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWebDavUpload = async () => {
    activeOpRef.current = "upload";
    setTransferring(true);
    setProgress({ op: "upload", transferred: 0, total: null, file_name: "" });
    setStatus(null);
    try {
      const savedOk = await saveConfigPair(webdav, backup, true);
      if (!savedOk) return;
      const name = await api.webdavUpload(webdav);
      setStatus({ kind: "ok", text: `已上传：${name}` });
      try {
        setRemoteList(await api.webdavList(webdav));
      } catch {
        // 上传已成功，刷新列表失败不覆盖结果
      }
    } catch (err) {
      onAlert("上传失败", errorMessage(err));
    } finally {
      activeOpRef.current = null;
      setTransferring(false);
      setProgress(null);
    }
  };

  const handleWebDavRestore = async (remoteName: string) => {
    const extra = hasUnsavedSettings ? "\n当前未保存的设置改动将会丢失。" : "";
    const ok = await onConfirm(
      "从 WebDAV 恢复",
      `确定下载「${remoteName}」覆盖当前数据库并重启应用？\n恢复前会自动备份当前库。${extra}`,
      "恢复",
      true,
    );
    if (!ok) return;
    activeOpRef.current = "download";
    setTransferring(true);
    setProgress({ op: "download", transferred: 0, total: null, file_name: remoteName });
    try {
      await api.webdavRestore(webdav, remoteName);
    } catch (err) {
      activeOpRef.current = null;
      setTransferring(false);
      setProgress(null);
      onAlert("恢复失败", errorMessage(err));
    }
  };

  const updateWebDavField = (field: keyof WebDavConfig) => (e: JSX.TargetedEvent<HTMLInputElement>) => {
    const value = e.currentTarget.value;
    setWebdav((prev) => ({ ...prev, [field]: value }));
  };

  const disabled = busy || transferring;
  const pct =
    progress && progress.total && progress.total > 0
      ? Math.min(100, Math.round((progress.transferred / progress.total) * 100))
      : null;

  return (
    <div>
      <section class="panel-section">
        <div class="panel-section-head">
          <h4 class="panel-section-title">CSV</h4>
          <div class="toolbar-group">
            <button
              type="button"
              class="btn btn-sm"
              disabled={disabled}
              onClick={() => void handleImportCsv()}
            >
              <Upload size={13} />
              导入 CSV
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={disabled}
              onClick={() => void handleExportAllCsv()}
            >
              <Download size={13} />
              导出全部
            </button>
          </div>
        </div>
      </section>

      <section class="panel-section">
        <div class="panel-section-head">
          <h4 class="panel-section-title">本地备份</h4>
          <div class="toolbar-group">
            <label
              class="form-label"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              保留份数（立即生效）
              <input
                type="number"
                min={0}
                max={999}
                class="prio-input"
                style={{ width: 58 }}
                value={keepCountText}
                onInput={(e) => {
                  const raw = e.currentTarget.value;
                  setKeepCountText(raw);
                  const parsed = Number.parseInt(raw, 10);
                  if (Number.isFinite(parsed)) {
                    setBackup({ keep_count: Math.min(999, Math.max(0, parsed)) });
                  }
                }}
                onBlur={() => void handleSaveKeepCount()}
              />
            </label>
            <button
              type="button"
              class="btn btn-sm"
              disabled={disabled}
              onClick={() => void handleTriggerLocalBackup()}
            >
              立即备份
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={disabled}
              onClick={() =>
                void api.openBackupDir().catch((e) => onAlert("打开目录失败", errorMessage(e)))}
            >
              <FolderOpen size={13} />
              打开目录
            </button>
            <button
              type="button"
              class="btn btn-sm btn-icon"
              title="刷新"
              disabled={disabled}
              onClick={() => void refreshLocal()}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        </div>

        <div class="backup-list-wrap">
          {localList.length === 0
            ? (<div class="backup-empty">暂无本地备份</div>)
            : (
                <table class="config-table">
                  <thead>
                    <tr>
                      <th class="left">文件名</th>
                      <th>大小</th>
                      <th>时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {localList.map(
                      (item) => (
                        <tr key={item.file_name}>
                          <td class="left">{item.file_name}</td>
                          <td>{formatBytes(item.size_bytes)}</td>
                          <td>{item.modified_at}</td>
                          <td>
                            <div class="toolbar-group" style={{ justifyContent: "center" }}>
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={disabled}
                                onClick={() => void handleRestoreLocal(item.file_name)}
                              >
                                <RotateCcw size={12} />
                                恢复
                              </button>
                              <button
                                type="button"
                                class="btn btn-sm btn-danger-ghost btn-icon"
                                title="删除"
                                disabled={disabled}
                                onClick={() => void handleDeleteLocal(item.file_name)}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              )}
        </div>
      </section>

      <section class="panel-section">
        <div class="panel-section-head">
          <h4 class="panel-section-title">WebDAV</h4>
          <button
            type="button"
            class="btn btn-sm"
            disabled={disabled}
            onClick={() => void saveConfigPair(webdav, backup, false)}
          >
            保存配置（立即生效）
          </button>
        </div>

        <div class="form-field">
          <label class="form-label">服务器地址</label>
          <input
            class="input input-sm"
            value={webdav.url}
            placeholder="https://example.com/dav/"
            onInput={updateWebDavField("url")}
          />
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="form-label">用户名</label>
            <input
              class="input input-sm"
              value={webdav.user}
              onInput={updateWebDavField("user")}
            />
          </div>
          <div class="form-field">
            <label class="form-label">密码</label>
            <input
              type="password"
              class="input input-sm"
              value={webdav.password}
              onInput={updateWebDavField("password")}
            />
          </div>
          <div class="form-field">
            <label class="form-label">远端目录</label>
            <input
              class="input input-sm"
              value={webdav.directory}
              onInput={updateWebDavField("directory")}
            />
          </div>
          <div class="form-field">
            <label class="form-label">文件名前缀</label>
            <input
              class="input input-sm"
              value={webdav.file_name_prefix}
              placeholder="DataManager"
              onInput={updateWebDavField("file_name_prefix")}
            />
          </div>
        </div>

        <div class="toolbar-group" style={{ marginTop: 10 }}>
          <button
            type="button"
            class="btn btn-sm"
            disabled={disabled}
            onClick={() => void handleWebDavTest()}
          >
            测试连接
          </button>
          <button
            type="button"
            class="btn btn-sm"
            disabled={disabled}
            onClick={() => void handleWebDavList()}
          >
            <RefreshCw size={12} />
            刷新列表
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={disabled}
            onClick={() => void handleWebDavUpload()}
          >
            <Upload size={12} />
            上传备份
          </button>
        </div>

        {transferring &&
        progress &&
        (
          <div class="progress-box">
            <div class="progress-row">
              <span>
                {progress.op === "upload" ? "上传中" : "下载中"}
                {progress.file_name ? ` · ${progress.file_name}` : ""}
              </span>
              <div class="toolbar-group">
                <span>
                  {formatBytes(progress.transferred)}
                  {progress.total ? ` / ${formatBytes(progress.total)}` : ""}
                  {pct !== null ? ` (${pct}%)` : ""}
                </span>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => void api.cancelWebDav()}
                >
                  取消
                </button>
              </div>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style={{ width: `${pct ?? 35}%` }} />
            </div>
          </div>
        )}

        <div class="backup-list-wrap">
          {remoteList.length === 0
            ? (<div class="backup-empty">暂无远端列表</div>)
            : (
                <table class="config-table">
                  <thead>
                    <tr>
                      <th class="left">文件名</th>
                      <th>大小</th>
                      <th>时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {remoteList.map(
                      (item) => (
                        <tr key={item.name}>
                          <td class="left">{item.name}</td>
                          <td>{formatBytes(item.size_bytes)}</td>
                          <td>{item.modified_at}</td>
                          <td>
                            <button
                              type="button"
                              class="btn btn-sm"
                              disabled={disabled}
                              onClick={() => void handleWebDavRestore(item.name)}
                            >
                              <RotateCcw size={12} />
                              恢复
                            </button>
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              )}
        </div>
      </section>

      {status && (<div class={`inline-status ${status.kind}`}>{status.text}</div>)}
    </div>
  );
}
