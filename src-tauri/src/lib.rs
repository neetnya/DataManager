use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use datamanager_core::backup::{
    self, create_local_backup, create_local_backup_from_file, delete_local_backup,
    list_local_backups, prune_local_backups, remote_backup_file_name, replace_database,
    resolve_backup_file, stage_download_path, stage_upload_snapshot, validate_v2_sqlite,
};
use datamanager_core::config::{AppConfig, BackupConfig, GridConfig, WebDavConfig};
use datamanager_core::csv_io::{export_all_tables, import_csv_as_table};
use datamanager_core::db::Database;
use datamanager_core::models::{
    CellPatch, ColumnMeta, ColumnUpdateInput, ColumnWidthUpdate, DeleteRowsResult,
    DeletedGroupTagSnapshot, LocalBackupInfo, NewColumnInput, QuerySpec, QuickQueryResult,
    RemoteBackupInfo, TableMeta, TableViewData, Tag, TransferProgress, WebDavTestResult,
};
use datamanager_core::paths::{AppLog, AppPaths};
use datamanager_core::rows;
use datamanager_core::schema;
use datamanager_core::webdav::{build_http_client, validate_open_url, HttpClient, WebDavClient};
use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Size, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tokio_util::sync::CancellationToken;

/// 延迟初始化状态容器：确保 single-instance 拦截副实例前不触碰数据库或写入启动备份，
/// 同时避免首帧 IPC 与 `.setup()` 之间出现未注册状态的竞态。
struct AppState(OnceLock<AppStateInner>);

impl AppState {
    fn new() -> Self {
        Self(OnceLock::new())
    }
}

impl Deref for AppState {
    type Target = AppStateInner;

    fn deref(&self) -> &Self::Target {
        self.0.get_or_init(init_app_state)
    }
}

struct AppStateInner {
    paths: AppPaths,
    db: Mutex<Option<Database>>,
    config: Mutex<AppConfig>,
    http: OnceLock<HttpClient>,
    webdav_cancel: Mutex<Option<Arc<CancellationToken>>>,
    init_error: Option<String>,
}

impl AppStateInner {
    fn webdav_client(&self, webdav: &WebDavConfig) -> Result<WebDavClient, String> {
        let http = if let Some(client) = self.http.get() {
            client.clone()
        } else {
            let built = build_http_client().map_err(|e| e.to_string())?;
            let _ = self.http.set(built.clone());
            built
        };
        WebDavClient::with_client(http, &webdav.url, &webdav.user, &webdav.password)
            .map_err(|e| e.to_string())
    }

    fn with_db<T>(&self, f: impl FnOnce(&Database) -> datamanager_core::CoreResult<T>) -> Result<T, String> {
        let guard = self.db.lock().map_err(|_| "内部状态锁异常".to_string())?;
        if let Some(ref err) = self.init_error {
            return Err(err.clone());
        }
        let db = guard
            .as_ref()
            .ok_or_else(|| "数据库当前已关闭。".to_string())?;
        f(db).map_err(|e| e.to_string())
    }

    fn with_db_mut<T>(
        &self,
        f: impl FnOnce(&mut Database) -> datamanager_core::CoreResult<T>,
    ) -> Result<T, String> {
        let mut guard = self.db.lock().map_err(|_| "内部状态锁异常".to_string())?;
        if let Some(ref err) = self.init_error {
            return Err(err.clone());
        }
        let db = guard
            .as_mut()
            .ok_or_else(|| "数据库当前已关闭。".to_string())?;
        f(db).map_err(|e| e.to_string())
    }

    fn effective_sep(&self) -> String {
        self.config
            .lock()
            .map(|c| c.effective_group_separator())
            .unwrap_or_else(|_| " / ".to_string())
    }

    fn begin_webdav_token(&self) -> Arc<CancellationToken> {
        let token = Arc::new(CancellationToken::new());
        if let Ok(mut slot) = self.webdav_cancel.lock() {
            if let Some(prev) = slot.replace(Arc::clone(&token)) {
                prev.cancel();
            }
        }
        token
    }

    fn clear_webdav_token(&self, token: &Arc<CancellationToken>) {
        if let Ok(mut slot) = self.webdav_cancel.lock() {
            if slot.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, token)) {
                *slot = None;
            }
        }
    }

    fn prepare_and_replace_database(
        &self,
        source: &Path,
        remove_source_on_success: bool,
    ) -> Result<(), String> {
        validate_v2_sqlite(source).map_err(|e| e.to_string())?;
        let mut guard = self.db.lock().map_err(|_| "内部状态锁异常".to_string())?;

        if let Some(db) = guard.as_ref() {
            create_local_backup(db, &self.paths, "before_restore")
                .map_err(|e| format!("恢复前自动备份失败，已中止恢复：{e}"))?;
        }

        // 关闭连接后再替换主库文件
        *guard = None;
        if let Err(err) = replace_database(source, &self.paths) {
            AppLog::error(&self.paths.log_file, &format!("替换数据库失败：{err}"));
            match Database::open(&self.paths.database_file) {
                Ok(reopened) => *guard = Some(reopened),
                Err(reopen_err) => {
                    return Err(format!("替换失败（{err}），且重新打开原库失败：{reopen_err}"));
                }
            }
            return Err(err.to_string());
        }

        drop(guard);
        if remove_source_on_success {
            let _ = fs::remove_file(source);
        }
        AppLog::info(&self.paths.log_file, "数据库恢复成功，即将重启应用。");
        Ok(())
    }
}

#[derive(Serialize)]
struct BootstrapPayload {
    tables: Vec<TableMeta>,
    config: AppConfig,
    data_dir: String,
    backup_dir: String,
}

#[derive(Serialize)]
struct SessionPayload {
    tables: Vec<TableMeta>,
    config: AppConfig,
}

#[tauri::command(async)]
fn show_main_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command(async)]
fn get_bootstrap(state: State<'_, AppState>) -> Result<BootstrapPayload, String> {
    let tables = state.with_db_mut(|db| {
        let _ = db.rollback_settings_tx();
        schema::load_tables(db.conn())
    })?;
    let config = state
        .config
        .lock()
        .map_err(|_| "读取配置锁失败".to_string())?
        .clone();
    Ok(BootstrapPayload {
        tables,
        config,
        data_dir: state.paths.data_dir.to_string_lossy().into_owned(),
        backup_dir: state.paths.backup_dir.to_string_lossy().into_owned(),
    })
}

#[tauri::command(async)]
fn list_tables(state: State<'_, AppState>) -> Result<Vec<TableMeta>, String> {
    state.with_db(|db| schema::load_tables(db.conn()))
}

#[tauri::command(async)]
fn load_table_view(
    state: State<'_, AppState>,
    table_id: i64,
    spec: QuerySpec,
    apply_sort: bool,
) -> Result<TableViewData, String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::load_table_view(db.conn(), &table, &spec, &sep, apply_sort)
    })
}

#[tauri::command(async)]
fn insert_row(state: State<'_, AppState>, table_id: i64, values: Vec<String>) -> Result<i64, String> {
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::insert_row(db, &table, &values)
    })
}

#[tauri::command(async)]
fn update_cells_batch(
    state: State<'_, AppState>,
    table_id: i64,
    patches: Vec<CellPatch>,
) -> Result<Vec<DeletedGroupTagSnapshot>, String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::update_cells_batch(db, &table, &patches, &sep)
    })
}

#[tauri::command(async)]
fn undo_cells_batch(
    state: State<'_, AppState>,
    table_id: i64,
    patches: Vec<CellPatch>,
    group_tags: Vec<DeletedGroupTagSnapshot>,
) -> Result<(), String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::undo_cells_batch(db, &table, &patches, &group_tags, &sep)
    })
}

#[tauri::command(async)]
fn delete_rows(
    state: State<'_, AppState>,
    table_id: i64,
    row_ids: Vec<i64>,
) -> Result<DeleteRowsResult, String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::delete_rows(db, &table, &row_ids, &sep)
    })
}

#[tauri::command(async)]
fn restore_deleted_rows(
    state: State<'_, AppState>,
    table_id: i64,
    snapshot: DeleteRowsResult,
) -> Result<(), String> {
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::restore_deleted_rows(db, &table, &snapshot)
    })
}

#[tauri::command(async)]
fn restore_group_tags(
    state: State<'_, AppState>,
    table_id: i64,
    group_tags: Vec<DeletedGroupTagSnapshot>,
) -> Result<(), String> {
    state.with_db(|db| rows::restore_group_tags(db, table_id, &group_tags))
}

#[tauri::command(async)]
fn quick_query(
    app: AppHandle,
    state: State<'_, AppState>,
    table_id: i64,
) -> Result<QuickQueryResult, String> {
    // 刻意不做 trim / 去换行，严格按原始剪贴板文本查询
    let clip_text = app.clipboard().read_text().unwrap_or_default();
    let result = state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        rows::quick_query(db.conn(), &table, &clip_text)
    })?;
    if let QuickQueryResult::Exact {
        ref clipboard_value,
        ..
    } = result
    {
        if rows::should_copy_quick_query_value(clipboard_value) {
            app.clipboard()
                .write_text(clipboard_value.clone())
                .map_err(|e| format!("写回剪贴板失败：{e}"))?;
        }
    }
    Ok(result)
}

#[tauri::command(async)]
fn save_column_widths(
    state: State<'_, AppState>,
    table_id: i64,
    widths: Vec<ColumnWidthUpdate>,
) -> Result<(), String> {
    state.with_db(|db| {
        if db.has_open_transaction() {
            return Ok(());
        }
        schema::save_column_widths(db, table_id, &widths)
    })
}

#[tauri::command(async)]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if url.trim().is_empty() {
        return Ok(());
    }
    let safe_url = validate_open_url(&url).map_err(|e| e.to_string())?;
    app.opener()
        .open_url(safe_url, None::<&str>)
        .map_err(|e| format!("打开链接失败：{e}"))
}

// ---- 标签命令 ----

#[tauri::command(async)]
fn add_row_tag(
    state: State<'_, AppState>,
    table_id: i64,
    row_id: i64,
    tag_name: String,
) -> Result<Tag, String> {
    state.with_db(|db| schema::add_row_tag(db, table_id, row_id, &tag_name))
}

#[tauri::command(async)]
fn remove_row_tag(
    state: State<'_, AppState>,
    table_id: i64,
    row_id: i64,
    tag_id: i64,
) -> Result<(), String> {
    state.with_db(|db| schema::remove_row_tag(db, table_id, row_id, tag_id))
}

#[tauri::command(async)]
fn add_group_tag(
    state: State<'_, AppState>,
    table_id: i64,
    column_id: i64,
    group_value: String,
    tag_name: String,
) -> Result<Tag, String> {
    state.with_db(|db| schema::add_group_tag(db, table_id, column_id, &group_value, &tag_name))
}

#[tauri::command(async)]
fn remove_group_tag(
    state: State<'_, AppState>,
    table_id: i64,
    column_id: i64,
    group_value: String,
    tag_id: i64,
) -> Result<(), String> {
    state.with_db(|db| schema::remove_group_tag(db, table_id, column_id, &group_value, tag_id))
}

#[tauri::command(async)]
fn rename_tag(
    state: State<'_, AppState>,
    table_id: i64,
    tag_id: i64,
    new_name: String,
) -> Result<(), String> {
    state.with_db(|db| schema::rename_tag(db, table_id, tag_id, &new_name))
}

#[tauri::command(async)]
fn clear_tag_usages(state: State<'_, AppState>, table_id: i64, tag_id: i64) -> Result<(), String> {
    state.with_db(|db| schema::clear_tag_usages(db, table_id, tag_id))
}

#[tauri::command(async)]
fn delete_tag(state: State<'_, AppState>, table_id: i64, tag_id: i64) -> Result<(), String> {
    state.with_db(|db| schema::delete_tag(db, table_id, tag_id))
}

#[tauri::command(async)]
fn count_tag_affected_rows(
    state: State<'_, AppState>,
    table_id: i64,
    tag_id: i64,
) -> Result<usize, String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let table = schema::load_table(db.conn(), table_id)?;
        schema::count_tag_affected_rows(db.conn(), &table, tag_id, &sep)
    })
}

// ---- 设置会话事务与 Schema 命令 ----

#[tauri::command(async)]
fn begin_settings_session(state: State<'_, AppState>) -> Result<SessionPayload, String> {
    let tables = state.with_db_mut(|db| {
        let _ = db.rollback_settings_tx();
        db.begin_settings_tx()?;
        schema::load_tables(db.conn())
    })?;
    let config = state
        .config
        .lock()
        .map_err(|_| "读取配置锁失败".to_string())?
        .clone();
    Ok(SessionPayload { tables, config })
}

#[tauri::command(async)]
fn commit_settings_session(
    state: State<'_, AppState>,
    grid: GridConfig,
) -> Result<SessionPayload, String> {
    // 先校验，再写 config.json，最后提交数据库事务：任一步失败时设置会话仍保持打开，可重试。
    state.with_db(|db| schema::validate_quick_query_pairs(db.conn()))?;

    let mut cfg_guard = state.config.lock().map_err(|_| "配置锁异常".to_string())?;
    let prev_cfg = cfg_guard.clone();
    let mut next_cfg = prev_cfg.clone();
    next_cfg.grid = grid;
    next_cfg.sanitize();
    next_cfg
        .save(&state.paths.settings_file)
        .map_err(|e| format!("写入 config.json 失败，设置尚未保存：{e}"))?;

    let tables = match state.with_db_mut(|db| {
        db.commit_settings_tx()?;
        schema::load_tables(db.conn())
    }) {
        Ok(t) => t,
        Err(err) => {
            let _ = prev_cfg.save(&state.paths.settings_file);
            return Err(err);
        }
    };
    *cfg_guard = next_cfg.clone();

    Ok(SessionPayload {
        tables,
        config: next_cfg,
    })
}

#[tauri::command(async)]
fn rollback_settings_session(state: State<'_, AppState>) -> Result<SessionPayload, String> {
    let tables = state.with_db_mut(|db| {
        db.rollback_settings_tx()?;
        schema::load_tables(db.conn())
    })?;
    let config = state
        .config
        .lock()
        .map_err(|_| "读取配置锁失败".to_string())?
        .clone();
    Ok(SessionPayload { tables, config })
}

#[tauri::command(async)]
fn create_table(state: State<'_, AppState>, name: String) -> Result<TableMeta, String> {
    state.with_db(|db| schema::create_table(db, &name))
}

#[tauri::command(async)]
fn rename_table(state: State<'_, AppState>, table_id: i64, new_name: String) -> Result<(), String> {
    state.with_db(|db| schema::rename_table(db, table_id, &new_name))
}

#[tauri::command(async)]
fn reorder_tables(state: State<'_, AppState>, ordered_ids: Vec<i64>) -> Result<(), String> {
    state.with_db(|db| schema::reorder_tables(db, &ordered_ids))
}

#[tauri::command(async)]
fn drop_table(state: State<'_, AppState>, table_id: i64) -> Result<(), String> {
    state.with_db(|db| schema::drop_table(db, table_id))
}

#[tauri::command(async)]
fn count_table_rows(state: State<'_, AppState>, table_id: i64) -> Result<i64, String> {
    state.with_db(|db| schema::count_rows(db.conn(), table_id))
}

#[tauri::command(async)]
fn add_column(
    state: State<'_, AppState>,
    table_id: i64,
    input: NewColumnInput,
) -> Result<ColumnMeta, String> {
    state.with_db(|db| schema::add_column(db, table_id, &input))
}

#[tauri::command(async)]
fn drop_column(state: State<'_, AppState>, table_id: i64, column_id: i64) -> Result<(), String> {
    state.with_db(|db| schema::drop_column(db, table_id, column_id))
}

#[tauri::command(async)]
fn count_column_non_empty(
    state: State<'_, AppState>,
    table_id: i64,
    column_id: i64,
) -> Result<i64, String> {
    state.with_db(|db| schema::count_non_empty_cells(db.conn(), table_id, column_id))
}

#[tauri::command(async)]
fn update_columns(
    state: State<'_, AppState>,
    table_id: i64,
    updates: Vec<ColumnUpdateInput>,
) -> Result<(), String> {
    state.with_db(|db| schema::update_columns(db, table_id, &updates))
}

#[tauri::command(async)]
fn save_theme(state: State<'_, AppState>, theme: String) -> Result<AppConfig, String> {
    let mut cfg = state.config.lock().map_err(|_| "配置锁异常".to_string())?;
    let mut next = cfg.clone();
    next.grid.theme = theme;
    next.sanitize();
    next.save(&state.paths.settings_file)
        .map_err(|e| e.to_string())?;
    *cfg = next.clone();
    Ok(next)
}

#[tauri::command(async)]
fn save_window_size(state: State<'_, AppState>, width: f64, height: f64) -> Result<(), String> {
    let mut cfg = state.config.lock().map_err(|_| "配置锁异常".to_string())?;
    let mut next = cfg.clone();
    next.window.width = width;
    next.window.height = height;
    next.sanitize();
    next.save(&state.paths.settings_file)
        .map_err(|e| e.to_string())?;
    *cfg = next;
    Ok(())
}

#[tauri::command(async)]
fn save_backup_webdav_config(
    state: State<'_, AppState>,
    webdav: WebDavConfig,
    backup: BackupConfig,
) -> Result<AppConfig, String> {
    let mut cfg = state.config.lock().map_err(|_| "配置锁异常".to_string())?;
    let mut next = cfg.clone();
    next.webdav = webdav;
    next.backup = backup;
    next.sanitize();
    next.save(&state.paths.settings_file)
        .map_err(|e| e.to_string())?;
    *cfg = next.clone();
    Ok(next)
}

// ---- CSV 命令 ----

#[tauri::command(async)]
fn import_csv(state: State<'_, AppState>, path: String) -> Result<TableMeta, String> {
    state.with_db(|db| import_csv_as_table(db, &PathBuf::from(path)))
}

#[tauri::command(async)]
fn export_all_csv(state: State<'_, AppState>, target_dir: String) -> Result<Vec<String>, String> {
    let sep = state.effective_sep();
    state.with_db(|db| {
        let tables = schema::load_tables(db.conn())?;
        let written = export_all_tables(db, &tables, &PathBuf::from(target_dir), &sep)?;
        Ok(written
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect())
    })
}

// ---- 本地备份与恢复 ----

#[tauri::command(async)]
fn get_local_backups(state: State<'_, AppState>) -> Result<Vec<LocalBackupInfo>, String> {
    list_local_backups(&state.paths).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn trigger_local_backup(state: State<'_, AppState>) -> Result<LocalBackupInfo, String> {
    let info = state.with_db(|db| create_local_backup(db, &state.paths, "manual"))?;
    let keep = state.config.lock().map(|c| c.backup.keep_count).unwrap_or(0);
    let _ = prune_local_backups(&state.paths, keep);
    Ok(info)
}

#[tauri::command(async)]
fn remove_local_backup(state: State<'_, AppState>, file_name: String) -> Result<(), String> {
    delete_local_backup(&state.paths, &file_name).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn open_backup_dir(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.paths.ensure_created().map_err(|e| e.to_string())?;
    app.opener()
        .open_path(state.paths.backup_dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("打开备份目录失败：{e}"))
}

#[tauri::command(async)]
fn restore_local_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    file_name: String,
) -> Result<(), String> {
    let target = resolve_backup_file(&state.paths, &file_name).map_err(|e| e.to_string())?;
    state.prepare_and_replace_database(&target, false)?;
    app.restart();
}

// ---- WebDAV 命令 ----

#[tauri::command(async)]
fn cancel_webdav(state: State<'_, AppState>) {
    if let Ok(mut slot) = state.webdav_cancel.lock() {
        if let Some(token) = slot.take() {
            token.cancel();
        }
    }
}

#[tauri::command]
async fn webdav_test(
    state: State<'_, AppState>,
    webdav: WebDavConfig,
) -> Result<WebDavTestResult, String> {
    let client = state.webdav_client(&webdav)?;
    let token = state.begin_webdav_token();
    let res = client.test_connection(&webdav.directory, (*token).clone()).await;
    state.clear_webdav_token(&token);
    res.map_err(|e| e.to_string())
}

#[tauri::command]
async fn webdav_list(
    state: State<'_, AppState>,
    webdav: WebDavConfig,
) -> Result<Vec<RemoteBackupInfo>, String> {
    let client = state.webdav_client(&webdav)?;
    let token = state.begin_webdav_token();
    let res = client.list_backups(&webdav.directory, (*token).clone()).await;
    state.clear_webdav_token(&token);
    res.map_err(|e| e.to_string())
}

#[tauri::command]
async fn webdav_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    webdav: WebDavConfig,
) -> Result<String, String> {
    let client = state.webdav_client(&webdav)?;
    let snap_app = app.clone();
    let snapshot = tauri::async_runtime::spawn_blocking(move || {
        let st = snap_app.state::<AppState>();
        st.with_db(|db| stage_upload_snapshot(db, &st.paths))
    })
    .await
    .map_err(|e| format!("创建上传快照任务异常：{e}"))??;
    let remote_name = remote_backup_file_name(&webdav.file_name_prefix);
    let token = state.begin_webdav_token();
    let app_clone = app.clone();
    let name_clone = remote_name.clone();

    let res = client
        .upload_file(
            &snapshot,
            &webdav.directory,
            &remote_name,
            (*token).clone(),
            move |transferred, total| {
                let _ = app_clone.emit(
                    "webdav-progress",
                    TransferProgress {
                        op: "upload".to_string(),
                        transferred,
                        total,
                        file_name: name_clone.clone(),
                    },
                );
            },
        )
        .await;

    state.clear_webdav_token(&token);
    let _ = fs::remove_file(&snapshot);
    res.map_err(|e| e.to_string())?;
    Ok(remote_name)
}

#[tauri::command]
async fn webdav_restore(
    app: AppHandle,
    state: State<'_, AppState>,
    webdav: WebDavConfig,
    remote_name: String,
) -> Result<(), String> {
    if !remote_name.to_lowercase().ends_with(".sqlite") {
        return Err("只能恢复 .sqlite 备份文件。".to_string());
    }
    let client = state.webdav_client(&webdav)?;
    let downloaded = stage_download_path(&state.paths).map_err(|e| e.to_string())?;

    let token = state.begin_webdav_token();
    let app_clone = app.clone();
    let name_clone = remote_name.clone();
    let dl_res = client
        .download_file(
            &webdav.directory,
            &remote_name,
            &downloaded,
            (*token).clone(),
            move |transferred, total| {
                let _ = app_clone.emit(
                    "webdav-progress",
                    TransferProgress {
                        op: "download".to_string(),
                        transferred,
                        total,
                        file_name: name_clone.clone(),
                    },
                );
            },
        )
        .await;
    state.clear_webdav_token(&token);
    if let Err(err) = dl_res {
        let _ = fs::remove_file(&downloaded);
        return Err(err.to_string());
    }

    let restore_app = app.clone();
    let downloaded_for_task = downloaded.clone();
    let restore_res = tauri::async_runtime::spawn_blocking(move || {
        let st = restore_app.state::<AppState>();
        st.prepare_and_replace_database(&downloaded_for_task, true)
    })
    .await
    .map_err(|e| format!("恢复数据库任务异常：{e}"))
    .and_then(|inner| inner);
    if let Err(err) = restore_res {
        let _ = fs::remove_file(&downloaded);
        return Err(err);
    }
    app.restart();
}

fn resolve_app_paths() -> Result<AppPaths, String> {
    if let Ok(custom) = std::env::var("DATAMANAGER_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Ok(AppPaths::from_root(trimmed));
        }
    }
    AppPaths::from_current_exe().map_err(|e| e.to_string())
}

fn fallback_app_paths() -> AppPaths {
    let base = std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir());
    AppPaths::from_root(base)
}

fn init_app_state() -> AppStateInner {
    let mut init_error: Option<String> = None;
    let paths = match resolve_app_paths() {
        Ok(p) => p,
        Err(err) => {
            init_error = Some(format!("无法确定应用数据目录：{err}"));
            fallback_app_paths()
        }
    };

    if init_error.is_none() {
        if let Err(err) = paths.ensure_created() {
            init_error = Some(format!("无法创建 Data/Backup 目录：{err}"));
        }
    }

    let config = if init_error.is_none() {
        match AppConfig::load(&paths.settings_file) {
            Ok(cfg) => cfg,
            Err(err) => {
                let msg = format!("初始化配置失败：{err}");
                AppLog::error(&paths.log_file, &msg);
                init_error = Some(msg);
                AppConfig::default()
            }
        }
    } else {
        AppConfig::default()
    };

    let db = if init_error.is_none() {
        match Database::open(&paths.database_file) {
            Ok(db) => Some(db),
            Err(err) => {
                let msg = format!("初始化数据库失败：{err}");
                AppLog::error(&paths.log_file, &msg);
                init_error = Some(msg);
                None
            }
        }
    } else {
        None
    };

    AppStateInner {
        paths,
        db: Mutex::new(db),
        config: Mutex::new(config),
        http: OnceLock::new(),
        webdav_cancel: Mutex::new(None),
        init_error,
    }
}

pub fn run() {
    let mut builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::new())
        .setup(|app| {
            let state = app.state::<AppState>();
            let (initial_w, initial_h, keep_count) = state
                .config
                .lock()
                .map(|c| (c.window.width, c.window.height, c.backup.keep_count))
                .unwrap_or((1200.0, 760.0, 20));
            let has_db = state.init_error.is_none();
            let paths_bg = state.paths.clone();

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_size(Size::Logical(LogicalSize::new(initial_w, initial_h)));
                let _ = window.maximize();
            }

            // 兜底显示窗口（避免极端情况下前端脚本异常导致窗口长期隐藏），并在首屏就绪后于后台执行启动备份
            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                if let Some(window) = app_handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                }
                if !has_db {
                    return;
                }
                std::thread::sleep(Duration::from_millis(400));
                let _ = backup::clean_stale_partials(&paths_bg);
                if let Err(err) = create_local_backup_from_file(&paths_bg, "startup") {
                    AppLog::warn(&paths_bg.log_file, &format!("启动自动备份失败：{err}"));
                } else if let Err(err) = prune_local_backups(&paths_bg, keep_count) {
                    AppLog::warn(&paths_bg.log_file, &format!("清理旧备份失败：{err}"));
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            get_bootstrap,
            list_tables,
            load_table_view,
            insert_row,
            update_cells_batch,
            undo_cells_batch,
            delete_rows,
            restore_deleted_rows,
            restore_group_tags,
            quick_query,
            save_column_widths,
            open_url,
            add_row_tag,
            remove_row_tag,
            add_group_tag,
            remove_group_tag,
            rename_tag,
            clear_tag_usages,
            delete_tag,
            count_tag_affected_rows,
            begin_settings_session,
            commit_settings_session,
            rollback_settings_session,
            create_table,
            rename_table,
            reorder_tables,
            drop_table,
            count_table_rows,
            add_column,
            drop_column,
            count_column_non_empty,
            update_columns,
            save_theme,
            save_window_size,
            save_backup_webdav_config,
            import_csv,
            export_all_csv,
            get_local_backups,
            trigger_local_backup,
            remove_local_backup,
            open_backup_dir,
            restore_local_backup,
            cancel_webdav,
            webdav_test,
            webdav_list,
            webdav_upload,
            webdav_restore,
        ])
        .run(tauri::generate_context!())
        .expect("运行 DataManager 失败");
}
