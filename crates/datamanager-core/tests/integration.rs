use std::fs;
use std::process::Command;

use datamanager_core::backup::{
    clean_stale_partials, create_local_backup, create_local_backup_from_file, list_local_backups, prune_local_backups,
    replace_database, stage_download_path, validate_v2_sqlite,
};
use datamanager_core::config::AppConfig;
use datamanager_core::csv_io::{decode_csv_bytes, export_all_tables, import_csv_as_table};
use datamanager_core::db::Database;
use datamanager_core::models::{
    CellPatch, ColumnUpdateInput, ColumnWidthUpdate, NewColumnInput, QuerySpec, QuickQueryResult,
};
use datamanager_core::paths::AppPaths;
use datamanager_core::rows::{
    delete_rows, insert_row, load_table_view, query_rows, quick_query, restore_deleted_rows,
    undo_cells_batch, update_cells_batch,
};
use datamanager_core::schema::{
    add_column, add_group_tag, add_row_tag, clear_tag_usages, count_non_empty_cells,
    count_tag_affected_rows, create_table, drop_column, load_table, rename_tag, save_column_widths,
    update_columns, validate_quick_query_pairs,
};
use datamanager_core::webdav::{combine_remote_path, normalize_base_url, parse_propfind_xml, validate_open_url};
use tempfile::TempDir;

#[test]
fn full_crud_tags_undo_quick_query_and_tx_backup() {
    let dir = TempDir::new().unwrap();
    let paths = AppPaths::from_root(dir.path());
    paths.ensure_created().unwrap();

    let cfg = AppConfig::default();
    cfg.save(&paths.settings_file).unwrap();
    let loaded_cfg = AppConfig::load(&paths.settings_file).unwrap();
    assert_eq!(cfg, loaded_cfg);
    let sep = loaded_cfg.effective_group_separator();

    let mut db = Database::open(&paths.database_file).unwrap();
    let t = create_table(&db, "账号").unwrap();
    let c0 = add_column(
        &db,
        t.id,
        &NewColumnInput {
            is_quick: true,
            is_unique: true,
            is_sort: true,
            ..Default::default()
        },
    )
    .unwrap();
    let c1 = add_column(
        &db,
        t.id,
        &NewColumnInput {
            is_queried: true,
            is_group: true,
            ..Default::default()
        },
    )
    .unwrap();
    validate_quick_query_pairs(db.conn()).unwrap();

    save_column_widths(
        &db,
        t.id,
        &[ColumnWidthUpdate {
            column_id: c0.id,
            width_ratio: Some(0.45),
        }],
    )
    .unwrap();
    let t = load_table(db.conn(), t.id).unwrap();
    assert_eq!(t.columns[0].width_ratio, Some(0.45));

    let r1 = insert_row(&db, &t, &["Alpha_1".into(), "工作 / 常用".into()]).unwrap();
    let _r2 = insert_row(&db, &t, &["beta".into(), "常用".into()]).unwrap();
    let _r3 = insert_row(&db, &t, &["".into(), "".into()]).unwrap();
    // 空值不参与唯一约束
    let _r4 = insert_row(&db, &t, &["".into(), "个人".into()]).unwrap();
    // 非空重复应报错
    assert!(insert_row(&db, &t, &["Alpha_1".into(), "x".into()]).is_err());

    // 同时给 r1 打行标签与分组标签“重点”，计数应去重（r1 + r2 = 2）
    let tag = add_row_tag(&db, t.id, r1, "重点").unwrap();
    add_group_tag(&db, t.id, c1.id, "常用", "重点").unwrap();

    let view = load_table_view(db.conn(), &t, &QuerySpec::default(), &sep, true).unwrap();
    assert_eq!(view.total_count, 4);
    assert_eq!(view.tag_summaries.len(), 1);
    assert_eq!(view.tag_summaries[0].count, 2);
    assert_eq!(count_tag_affected_rows(db.conn(), &t, tag.id, &sep).unwrap(), 2);
    assert_eq!(
        view.group_candidates.get(&c1.id).unwrap(),
        &vec!["个人".to_string(), "工作".to_string(), "常用".to_string()]
    );

    // 快捷查询：精确命中（大小写不敏感）与模糊命中
    match quick_query(db.conn(), &t, "alpha_1").unwrap() {
        QuickQueryResult::Exact {
            row_id,
            clipboard_value,
        } => {
            assert_eq!(row_id, r1);
            assert_eq!(clipboard_value, "工作 / 常用");
        }
        other => panic!("unexpected: {other:?}"),
    }
    match quick_query(db.conn(), &t, "pha_").unwrap() {
        QuickQueryResult::Fuzzy { match_count, .. } => assert_eq!(match_count, 1),
        other => panic!("unexpected: {other:?}"),
    }

    // 删除 r1 并撤销：恢复原 rid 与行标签
    let del_snap = delete_rows(&db, &t, &[r1], &sep).unwrap();
    assert_eq!(del_snap.deleted_rows.len(), 1);
    restore_deleted_rows(&db, &t, &del_snap).unwrap();
    let after_restore = load_table_view(db.conn(), &t, &QuerySpec::default(), &sep, true).unwrap();
    assert_eq!(after_restore.total_count, 4);
    assert!(after_restore.row_tags.iter().any(|rt| rt.row_id == r1));

    // 同批互换两行唯一值不应触发冲突
    update_cells_batch(
        &db,
        &t,
        &[
            CellPatch {
                row_id: r1,
                column_id: c0.id,
                value: "beta".into(),
            },
            CellPatch {
                row_id: _r2,
                column_id: c0.id,
                value: "Alpha_1".into(),
            },
        ],
        &sep,
    )
    .unwrap();

    // 互换 quick / queried 列也不应触发部分唯一索引冲突
    update_columns(
        &db,
        t.id,
        &[
            ColumnUpdateInput {
                id: c0.id,
                ordinal: 0,
                is_quick: false,
                is_queried: true,
                is_unique: true,
                is_group: false,
                is_sort: true,
                is_url: false,
                sort_desc: false,
                sort_prio: 0,
            },
            ColumnUpdateInput {
                id: c1.id,
                ordinal: 1,
                is_quick: true,
                is_queried: false,
                is_unique: false,
                is_group: true,
                is_sort: false,
                is_url: false,
                sort_desc: false,
                sort_prio: 1,
            },
        ],
    )
    .unwrap();

    // 设置事务未提交期间执行在线快照，不应 SQLITE_BUSY，且快照只包含已提交数据
    db.begin_settings_tx().unwrap();
    let _temp_table = create_table(&db, "未提交临时表").unwrap();
    let backup = create_local_backup(&db, &paths, "manual").unwrap();
    validate_v2_sqlite(std::path::Path::new(&backup.path)).unwrap();
    let snap_db = Database::open(&backup.path).unwrap();
    assert_eq!(
        datamanager_core::schema::load_tables(snap_db.conn())
            .unwrap()
            .len(),
        1
    );
    drop(snap_db);
    db.rollback_settings_tx().unwrap();

    // 标签重命名、清除使用（保留标签）与删列计数
    rename_tag(&db, t.id, tag.id, "星标").unwrap();
    clear_tag_usages(&db, t.id, tag.id).unwrap();
    assert_eq!(
        datamanager_core::schema::load_tags(db.conn(), t.id)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(count_non_empty_cells(db.conn(), t.id, c0.id).unwrap(), 2);
    drop_column(&db, t.id, c1.id).unwrap();
    drop(db);

    replace_database(std::path::Path::new(&backup.path), &paths).unwrap();
    let reopened = Database::open(&paths.database_file).unwrap();
    assert_eq!(load_table(reopened.conn(), t.id).unwrap().columns.len(), 2);
}

#[test]
fn csv_encoding_and_backup_prune() {
    let dir = TempDir::new().unwrap();
    let paths = AppPaths::from_root(dir.path());
    let db = Database::open(&paths.database_file).unwrap();

    // GBK 编码 CSV（第一行也是数据，写入前 trim）
    let (gbk_bytes, _, _) = encoding_rs::GBK.encode(" 姓名 , 备注 \r\n 张三 , 测试 \r\n");
    assert!(decode_csv_bytes(&gbk_bytes).contains("张三"));
    let csv_in = dir.path().join("客户清单.csv");
    fs::write(&csv_in, &gbk_bytes).unwrap();

    let table = import_csv_as_table(&db, &csv_in).unwrap();
    assert_eq!(table.name, "客户清单");
    let view = load_table_view(db.conn(), &table, &QuerySpec::default(), " / ", true).unwrap();
    assert_eq!(view.total_count, 2);
    assert_eq!(view.rows[0].values, vec!["姓名", "备注"]);
    assert_eq!(view.rows[1].values, vec!["张三", "测试"]);

    let export_dir = dir.path().join("exports");
    let exported = export_all_tables(&db, &[table], &export_dir, " / ").unwrap();
    let out_bytes = fs::read(&exported[0]).unwrap();
    assert!(out_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));

    // 备份保留策略优先保护 before_restore_
    create_local_backup(&db, &paths, "before_restore").unwrap();
    for _ in 0..4 {
        create_local_backup(&db, &paths, "startup").unwrap();
    }
    prune_local_backups(&paths, 3).unwrap();
    let kept = list_local_backups(&paths).unwrap();
    assert_eq!(kept.len(), 3);
    assert!(kept.iter().any(|b| b.file_name.starts_with("before_restore_")));
}

#[test]
fn webdav_helpers_and_propfind_xml() {
    let base = normalize_base_url("dav.jianguoyun.com/dav").unwrap();
    assert_eq!(base.as_str(), "https://dav.jianguoyun.com/dav/");
    assert_eq!(combine_remote_path("/a/../b\\", "foo.sqlite"), "a/b/foo.sqlite");

    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response>
        <d:href>/dav/DataManager/</d:href>
        <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
      </d:response>
      <d:response>
        <d:href>/dav/DataManager/DataManager_20261214_120000.sqlite</d:href>
        <d:propstat><d:prop>
          <d:resourcetype/>
          <d:getcontentlength>4096</d:getcontentlength>
          <d:getlastmodified>Mon, 14 Dec 2026 03:00:00 GMT</d:getlastmodified>
        </d:prop></d:propstat>
      </d:response>
    </d:multistatus>"#;
    let entries = parse_propfind_xml(xml).unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries[0].is_collection);
    assert_eq!(entries[1].name, "DataManager_20261214_120000.sqlite");
    assert_eq!(entries[1].length, 4096);
    assert!(entries[1].last_modified_ms.is_some());
}

#[test]
fn opens_output_generated_by_python_migrator() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../scripts/migrate_v1_to_v2.py");
    if !script.is_file() {
        return;
    }
    let dir = TempDir::new().unwrap();
    let v1 = dir.path().join("v1");
    let v2 = dir.path().join("v2");
    fs::create_dir_all(v1.join("Data")).unwrap();
    fs::write(
        v1.join("config.json"),
        r#"{"WebDavUrl":"https://dav.example.com/dav","WebDavFileName":"Old.sqlite","ColumnWidths":{"1":{"c0":0.5}}}"#,
    )
    .unwrap();

    let raw = rusqlite::Connection::open(v1.join("Data/data.sqlite")).unwrap();
    raw.execute_batch(
        "CREATE TABLE meta_table (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sort_order INTEGER NOT NULL, created_at TEXT NOT NULL);
         CREATE TABLE meta_column (id INTEGER PRIMARY KEY AUTOINCREMENT, table_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, col_name TEXT NOT NULL, is_quick INTEGER DEFAULT 0, is_queried INTEGER DEFAULT 0, is_unique INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0, is_sort INTEGER DEFAULT 0, sort_desc INTEGER DEFAULT 0);
         CREATE TABLE meta_tag (id INTEGER PRIMARY KEY AUTOINCREMENT, table_id INTEGER NOT NULL, name TEXT NOT NULL);
         CREATE TABLE meta_tag_link (id INTEGER PRIMARY KEY AUTOINCREMENT, tag_id INTEGER NOT NULL, table_id INTEGER NOT NULL, scope INTEGER DEFAULT 0, row_id INTEGER DEFAULT 0, column_id INTEGER DEFAULT 0, group_value TEXT);
         INSERT INTO meta_table (id, name, sort_order, created_at) VALUES (1, '旧表', 0, '2025-01-01 00:00:00');
         INSERT INTO meta_column (id, table_id, ordinal, col_name, is_group) VALUES (1, 1, 0, 'c0', 1);
         CREATE TABLE t_1 (rid INTEGER PRIMARY KEY AUTOINCREMENT, c0 TEXT);
         INSERT INTO t_1 (rid, c0) VALUES (1, '分组A / 分组B');
         INSERT INTO meta_tag (id, table_id, name) VALUES (1, 1, '已迁移');
         INSERT INTO meta_tag_link (tag_id, table_id, scope, row_id, column_id, group_value) VALUES (1, 1, 1, 0, 1, '分组A');",
    )
    .unwrap();
    drop(raw);

    let python_bin = find_python().expect("未找到可用的 python3 / python 解释器");
    let status = Command::new(python_bin)
        .arg(&script)
        .arg(&v1)
        .arg(&v2)
        .status()
        .unwrap();
    assert!(status.success());

    let paths = AppPaths::from_root(&v2);
    let cfg = AppConfig::load(&paths.settings_file).unwrap();
    assert_eq!(cfg.webdav.file_name_prefix, "Old");

    let db = Database::open(&paths.database_file).unwrap();
    let table = load_table(db.conn(), 1).unwrap();
    assert_eq!(table.name, "旧表");
    assert_eq!(table.columns[0].width_ratio, Some(0.5));
    let view = load_table_view(
        db.conn(),
        &table,
        &QuerySpec::default(),
        &cfg.effective_group_separator(),
        true,
    )
    .unwrap();
    assert_eq!(view.rows[0].values, vec!["分组A / 分组B"]);
    assert_eq!(view.tag_summaries[0].name, "已迁移");
    assert_eq!(view.tag_summaries[0].count, 1);
}

fn find_python() -> Option<&'static str> {
    ["python3", "python"].into_iter().find(|&bin| {
        Command::new(bin)
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success())
    })
}

#[test]
fn webdav_url_validation_and_propfind_hierarchy() {
    // 多字节 UTF-8 不应因字节切片 panic
    assert!(normalize_base_url("坚果云").is_ok());
    assert!(normalize_base_url("坚果云/dav").is_ok());
    assert_eq!(
        normalize_base_url("localhost:8080/dav").unwrap().as_str(),
        "https://localhost:8080/dav/"
    );
    assert_eq!(
        normalize_base_url("//dav.example.com/root").unwrap().as_str(),
        "https://dav.example.com/root/"
    );
    assert_eq!(
        normalize_base_url("HTTP://Example.COM/dav").unwrap().as_str(),
        "http://example.com/dav/"
    );
    let ftp_err = normalize_base_url("ftp://example.com/dav").unwrap_err().to_string();
    assert!(ftp_err.contains("http"), "unexpected err: {ftp_err}");
    assert!(normalize_base_url("file:///etc/passwd").is_err());

    // 外部链接协议白名单
    assert!(validate_open_url("https://example.com/path?a=1").is_ok());
    assert!(validate_open_url("http://127.0.0.1:8080").is_ok());
    assert!(validate_open_url("mailto:test@example.com").is_ok());
    assert!(validate_open_url("file:///C:/Windows/win.ini").is_err());
    assert!(validate_open_url("javascript:alert(1)").is_err());
    assert!(validate_open_url("ms-msdt:/id").is_err());
    assert!(validate_open_url("https://example.com/\r\nbad").is_err());

    // 忽略嵌套 <owner><href>、兄弟 <href> 与非 2xx <propstat>
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
    <D:multistatus xmlns:D="DAV:">
      <D:response>
        <D:href>/dav/backups/DataManager_20261214_101500.sqlite</D:href>
        <D:href>/dav/backups/should_ignore.sqlite</D:href>
        <D:propstat>
          <D:status>HTTP/1.1 200 OK</D:status>
          <D:prop>
            <D:owner><D:href>/dav/users/alice</D:href></D:owner>
            <D:resourcetype/>
            <D:getcontentlength>8192</D:getcontentlength>
          </D:prop>
        </D:propstat>
        <D:propstat>
          <D:status>HTTP/1.1 404 Not Found</D:status>
          <D:prop>
            <D:resourcetype><D:collection/></D:resourcetype>
            <D:getcontentlength>999999</D:getcontentlength>
          </D:prop>
        </D:propstat>
      </D:response>
    </D:multistatus>"#;
    let entries = parse_propfind_xml(xml).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "DataManager_20261214_101500.sqlite");
    assert_eq!(entries[0].href, "/dav/backups/DataManager_20261214_101500.sqlite");
    assert_eq!(entries[0].length, 8192);
    assert!(!entries[0].is_collection);
}

#[test]
fn group_filter_whitespace_batch_dedup_undo_and_schema_guards() {
    let dir = TempDir::new().unwrap();
    let paths = AppPaths::from_root(dir.path());
    let db = Database::open(&paths.database_file).unwrap();
    let sep = " / ";

    let t = create_table(&db, "测试").unwrap();
    let c0 = add_column(
        &db,
        t.id,
        &NewColumnInput {
            is_unique: true,
            ..Default::default()
        },
    )
    .unwrap();
    let c1 = add_column(
        &db,
        t.id,
        &NewColumnInput {
            is_group: true,
            ..Default::default()
        },
    )
    .unwrap();
    let t = load_table(db.conn(), t.id).unwrap();

    let r1 = insert_row(&db, &t, &["k1".into(), "A  /  B".into()]).unwrap();
    let r2 = insert_row(&db, &t, &["k2".into(), "  B ".into()]).unwrap();
    let _r3 = insert_row(&db, &t, &["k3".into(), "C".into()]).unwrap();
    add_group_tag(&db, t.id, c1.id, "B", "目标").unwrap();

    // 带多余空格的 "A  /  B" 与 "  B " 均应命中分组标签筛选
    let spec = QuerySpec {
        tag_filter: Some("目标".into()),
        ..Default::default()
    };
    let filtered = query_rows(db.conn(), &t, &spec, sep, true).unwrap();
    let rids: Vec<i64> = filtered.iter().map(|r| r.rid).collect();
    assert_eq!(rids, vec![r1, r2]);

    // 同一批 patch 重复覆盖同一单元格时，仅校验最终值
    update_cells_batch(
        &db,
        &t,
        &[
            CellPatch { row_id: r1, column_id: c0.id, value: "k2".into() },
            CellPatch { row_id: r1, column_id: c0.id, value: "k1_new".into() },
        ],
        sep,
    )
    .unwrap();

    // 修改掉最后含 "B" 的两行以触发分组标签清理，再通过 undo_cells_batch 单事务恢复
    let purged = update_cells_batch(
        &db,
        &t,
        &[
            CellPatch { row_id: r1, column_id: c1.id, value: "C".into() },
            CellPatch { row_id: r2, column_id: c1.id, value: "C".into() },
        ],
        sep,
    )
    .unwrap();
    assert_eq!(purged.len(), 1);
    assert!(datamanager_core::schema::load_group_tags(db.conn(), t.id).unwrap().is_empty());

    // 若唯一约束导致撤销失败，分组标签也不应被部分恢复
    let bad_undo = undo_cells_batch(
        &db,
        &t,
        &[CellPatch { row_id: r1, column_id: c0.id, value: "k2".into() }],
        &purged,
        sep,
    );
    assert!(bad_undo.is_err());
    assert!(datamanager_core::schema::load_group_tags(db.conn(), t.id).unwrap().is_empty());

    undo_cells_batch(
        &db,
        &t,
        &[
            CellPatch { row_id: r1, column_id: c1.id, value: "A  /  B".into() },
            CellPatch { row_id: r2, column_id: c1.id, value: "  B ".into() },
        ],
        &purged,
        sep,
    )
    .unwrap();
    assert_eq!(datamanager_core::schema::load_group_tags(db.conn(), t.id).unwrap().len(), 1);

    // c1 存在重复非空值 "C"（先写入 r2 = "C"）时，开启唯一约束必须被拒绝
    update_cells_batch(
        &db,
        &t,
        &[CellPatch { row_id: r2, column_id: c1.id, value: "C".into() }],
        sep,
    )
    .unwrap();
    let dup_unique_err = update_columns(
        &db,
        t.id,
        &[
            ColumnUpdateInput {
                id: c0.id,
                ordinal: 0,
                is_quick: false,
                is_queried: false,
                is_unique: true,
                is_group: false,
                is_sort: false,
                is_url: false,
                sort_desc: false,
                sort_prio: 0,
            },
            ColumnUpdateInput {
                id: c1.id,
                ordinal: 1,
                is_quick: false,
                is_queried: false,
                is_unique: true,
                is_group: true,
                is_sort: false,
                is_url: false,
                sort_desc: false,
                sort_prio: 1,
            },
        ],
    );
    assert!(dup_unique_err.is_err());

    // update_columns 应按传入 ordinal 排序而非忽略 ordinal
    update_columns(
        &db,
        t.id,
        &[
            ColumnUpdateInput {
                id: c0.id,
                ordinal: 5,
                is_quick: false,
                is_queried: false,
                is_unique: true,
                is_group: false,
                is_sort: false,
                is_url: false,
                sort_desc: false,
                sort_prio: 0,
            },
            ColumnUpdateInput {
                id: c1.id,
                ordinal: 1,
                is_quick: false,
                is_queried: false,
                is_unique: false,
                is_group: true,
                is_sort: false,
                is_url: false,
                sort_desc: false,
                sort_prio: 1,
            },
        ],
    )
    .unwrap();
    let reloaded = load_table(db.conn(), t.id).unwrap();
    assert_eq!(reloaded.columns[0].id, c1.id);
    assert_eq!(reloaded.columns[1].id, c0.id);
}

#[test]
fn backup_replace_preserves_wal_on_failure_and_validates_immutably() {
    let dir = TempDir::new().unwrap();
    let paths = AppPaths::from_root(dir.path());
    let db = Database::open(&paths.database_file).unwrap();
    create_table(&db, "保留").unwrap();
    let bg_snap = create_local_backup_from_file(&paths, "startup").unwrap();
    validate_v2_sqlite(std::path::Path::new(&bg_snap.path)).unwrap();
    let snap = create_local_backup(&db, &paths, "manual").unwrap();
    drop(db);

    // 校验备份不应生成 -wal / -shm sidecar
    let snap_path = std::path::Path::new(&snap.path);
    validate_v2_sqlite(snap_path).unwrap();
    assert!(!std::path::PathBuf::from(format!("{}-wal", snap.path)).exists());
    assert!(!std::path::PathBuf::from(format!("{}-shm", snap.path)).exists());

    // 伪造 sidecar，传入非法源路径时原库与 sidecar 不应被删除
    let fake_wal = std::path::PathBuf::from(format!("{}-wal", paths.database_file.display()));
    fs::write(&fake_wal, b"keep-me").unwrap();
    let bad_src = dir.path().join("invalid.sqlite");
    fs::write(&bad_src, b"not a sqlite file").unwrap();
    assert!(replace_database(&bad_src, &paths).is_err());
    assert!(fake_wal.exists());

    // stage_download_path 生成唯一暂存路径，新文件不会被 clean_stale_partials 误删
    let dl1 = stage_download_path(&paths).unwrap();
    fs::write(&dl1, b"tmp").unwrap();
    let dl2 = stage_download_path(&paths).unwrap();
    assert_ne!(dl1, dl2);
    assert_eq!(clean_stale_partials(&paths), 0);
    assert!(dl1.exists());
}

#[test]
fn python_migrator_handles_duplicate_tags_whitespace_and_col_collision() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../scripts/migrate_v1_to_v2.py");
    if !script.exists() {
        return;
    }
    let Some(python_bin) = find_python() else {
        return;
    };
    let dir = TempDir::new().unwrap();
    let v1 = dir.path().join("v1");
    let v2 = dir.path().join("v2");
    fs::create_dir_all(v1.join("Data")).unwrap();

    let raw = rusqlite::Connection::open(v1.join("Data/data.sqlite")).unwrap();
    raw.execute_batch(
        "CREATE TABLE meta_table (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sort_order INTEGER NOT NULL, created_at TEXT NOT NULL);
         CREATE TABLE meta_column (id INTEGER PRIMARY KEY AUTOINCREMENT, table_id INTEGER NOT NULL, ordinal INTEGER NOT NULL, col_name TEXT NOT NULL, is_quick INTEGER DEFAULT 0, is_queried INTEGER DEFAULT 0, is_unique INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0, is_sort INTEGER DEFAULT 0, sort_desc INTEGER DEFAULT 0);
         CREATE TABLE meta_tag (id INTEGER PRIMARY KEY AUTOINCREMENT, table_id INTEGER NOT NULL, name TEXT NOT NULL);
         CREATE TABLE meta_tag_link (id INTEGER PRIMARY KEY AUTOINCREMENT, tag_id INTEGER NOT NULL, table_id INTEGER NOT NULL, scope INTEGER DEFAULT 0, row_id INTEGER DEFAULT 0, column_id INTEGER DEFAULT 0, group_value TEXT);
         INSERT INTO meta_table (id, name, sort_order, created_at) VALUES (1, '边界表', 0, '2025-01-01 00:00:00');
         INSERT INTO meta_column (id, table_id, ordinal, col_name, is_group) VALUES (1, 1, 0, 'c1', 1);
         INSERT INTO meta_column (id, table_id, ordinal, col_name, is_group) VALUES (2, 1, 1, 'C1', 0);
         CREATE TABLE t_1 (rid INTEGER PRIMARY KEY AUTOINCREMENT, c1 TEXT);
         INSERT INTO t_1 (rid, c1) VALUES (1, '组一'), (2, '组二');
         INSERT INTO meta_tag (id, table_id, name) VALUES (1, 1, '重名'), (2, 1, '重名');
         INSERT INTO meta_tag_link (tag_id, table_id, scope, row_id, column_id, group_value) VALUES (1, 1, 0, 1, 0, NULL);
         INSERT INTO meta_tag_link (tag_id, table_id, scope, row_id, column_id, group_value) VALUES (2, 1, 0, 2, 0, NULL);
         INSERT INTO meta_tag_link (tag_id, table_id, scope, row_id, column_id, group_value) VALUES (2, 1, 1, 0, 1, '  组一  ');",
    )
    .unwrap();
    drop(raw);

    let output = Command::new(python_bin)
        .arg(&script)
        .arg(&v1)
        .arg(&v2)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "migrator failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let paths = AppPaths::from_root(&v2);
    let db = Database::open(&paths.database_file).unwrap();
    let table = load_table(db.conn(), 1).unwrap();
    assert_eq!(table.columns.len(), 2);
    assert_ne!(table.columns[0].col_name.to_lowercase(), table.columns[1].col_name.to_lowercase());
    let tags = datamanager_core::schema::load_tags(db.conn(), 1).unwrap();
    assert_eq!(tags.len(), 1);
    let row_tags = datamanager_core::schema::load_row_tags(db.conn(), 1).unwrap();
    assert_eq!(row_tags.len(), 2);
    let group_tags = datamanager_core::schema::load_group_tags(db.conn(), 1).unwrap();
    assert_eq!(group_tags.len(), 1);
    assert_eq!(group_tags[0].group_value, "组一");
}

#[test]
fn quick_query_clipboard_value_filter() {
    use datamanager_core::rows::should_copy_quick_query_value;

    for skipped in [
        "",
        "   ",
        "\t\r\n",
        "null",
        "NULL",
        " Null ",
        "none",
        "None",
        "nil",
        "undefined",
        "n/a",
        "N/A",
        "na",
        "NA",
        "无",
        " 空 ",
        "/",
        "\\",
        "//",
        "\\\\",
        "/ \\",
        " / / ",
    ] {
        assert!(
            !should_copy_quick_query_value(skipped),
            "expected skipped for {skipped:?}"
        );
    }

    for copied in [
        "0",
        "abc",
        "a/b",
        "工作 / 常用",
        "https://example.com",
        "\\\\server\\share",
        "nullify",
        "空值测试",
        "-",
    ] {
        assert!(
            should_copy_quick_query_value(copied),
            "expected copied for {copied:?}"
        );
    }
}

#[test]
fn empty_and_non_empty_column_filter() {
    let dir = tempfile::tempdir().unwrap();
    let paths = AppPaths::from_root(dir.path());
    let db = Database::open(&paths.database_file).unwrap();

    let t = create_table(&db, "空值筛选测试").unwrap();
    let c0 = add_column(
        &db,
        t.id,
        &datamanager_core::models::NewColumnInput {
            is_quick: false,
            is_queried: false,
            is_unique: false,
            is_group: false,
            is_sort: false,
            is_url: false,
            sort_desc: false,
        },
    )
    .unwrap();
    let t = load_table(db.conn(), t.id).unwrap();

    let r_empty = insert_row(&db, &t, &["".into()]).unwrap();
    let r_spaces = insert_row(&db, &t, &["   ".into()]).unwrap();
    let r_val1 = insert_row(&db, &t, &["hello".into()]).unwrap();
    let r_val2 = insert_row(&db, &t, &[" world ".into()]).unwrap();

    let mut empty_spec = QuerySpec::default();
    empty_spec.empty_columns.insert(c0.id);
    assert!(empty_spec.has_any_filter());
    let empty_view = load_table_view(db.conn(), &t, &empty_spec, "", true).unwrap();
    assert!(empty_view.filtered);
    let empty_ids: Vec<i64> = empty_view.rows.iter().map(|r| r.rid).collect();
    assert_eq!(empty_ids, vec![r_empty, r_spaces]);

    let mut non_empty_spec = QuerySpec::default();
    non_empty_spec.non_empty_columns.insert(c0.id);
    assert!(non_empty_spec.has_any_filter());
    let non_empty_view = load_table_view(db.conn(), &t, &non_empty_spec, "", true).unwrap();
    assert!(non_empty_view.filtered);
    let non_empty_ids: Vec<i64> = non_empty_view.rows.iter().map(|r| r.rid).collect();
    assert_eq!(non_empty_ids, vec![r_val1, r_val2]);
}
