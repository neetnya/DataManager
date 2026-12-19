use std::collections::{HashMap, HashSet};

use rusqlite::{params, types::Value, Connection, OptionalExtension};

use crate::config::split_group_values;
use crate::db::{escape_like, quote_ident, Database};
use crate::error::{CoreError, CoreResult};
use crate::models::{
    CellPatch, ColumnMeta, DataRow, DeleteRowsResult, DeletedGroupTagSnapshot, DeletedRowSnapshot,
    QuerySpec, QuickQueryResult, TableMeta, TableViewData, TagSummary,
};
use crate::schema::{
    count_rows, ensure_tag_conn, load_group_tags, load_row_tags, load_tags, purge_orphan_tags_conn,
    reconcile_group_column_conn,
};

fn build_order_by(table: &TableMeta) -> String {
    let mut sort_cols: Vec<&ColumnMeta> = table.columns.iter().filter(|c| c.is_sort).collect();
    sort_cols.sort_by_key(|c| (c.sort_prio, c.ordinal));
    if sort_cols.is_empty() {
        return " ORDER BY rid ASC".to_string();
    }
    let mut parts = Vec::with_capacity(sort_cols.len() + 1);
    for col in sort_cols {
        let ident = quote_ident(&col.col_name);
        // 纯数字文本按数值比较（"2" < "10"），其余按文本比较；空值始终排最后。
        let num = format!(
            "({ident} IS NOT NULL AND {ident} GLOB '[0-9]*' AND {ident} NOT GLOB '*[^0-9.]*' AND {ident} NOT GLOB '*.*.*')"
        );
        parts.push(format!("CASE WHEN {ident} IS NULL THEN 1 ELSE 0 END"));
        if col.sort_desc {
            parts.push(format!("CASE WHEN {num} THEN 0 ELSE 1 END DESC"));
            parts.push(format!("CASE WHEN {num} THEN CAST({ident} AS REAL) END DESC"));
            parts.push(format!("{ident} DESC"));
        } else {
            parts.push(format!("CASE WHEN {num} THEN 0 ELSE 1 END ASC"));
            parts.push(format!("CASE WHEN {num} THEN CAST({ident} AS REAL) END ASC"));
            parts.push(format!("{ident} ASC"));
        }
    }
    parts.push("rid ASC".to_string());
    format!(" ORDER BY {}", parts.join(", "))
}

fn build_where(
    table: &TableMeta,
    spec: &QuerySpec,
    bind_vals: &mut Vec<Value>,
) -> String {
    let mut clauses = Vec::new();

    for col in &table.columns {
        if let Some(keyword) = spec.column_filters.get(&col.id) {
            if !keyword.is_empty() {
                clauses.push(format!("{} LIKE ? ESCAPE '\\'", quote_ident(&col.col_name)));
                bind_vals.push(Value::Text(format!("%{}%", escape_like(keyword))));
            }
        }
        if spec.empty_columns.contains(&col.id) {
            let ident = quote_ident(&col.col_name);
            clauses.push(format!("({ident} IS NULL OR TRIM({ident}) = '')"));
        } else if spec.non_empty_columns.contains(&col.id) {
            let ident = quote_ident(&col.col_name);
            clauses.push(format!("({ident} IS NOT NULL AND TRIM({ident}) != '')"));
        }
    }

    if let (Some(col_id), Some(text)) = (
        spec.quick_filter_column_id,
        spec.quick_filter_text.as_deref(),
    ) {
        if !text.is_empty() {
            if let Some(col) = table.columns.iter().find(|c| c.id == col_id) {
                clauses.push(format!("{} LIKE ? ESCAPE '\\'", quote_ident(&col.col_name)));
                bind_vals.push(Value::Text(format!("%{}%", escape_like(text))));
            }
        }
    }

    if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    }
}

pub fn query_rows(
    conn: &Connection,
    table: &TableMeta,
    spec: &QuerySpec,
    eff_sep: &str,
    apply_sort: bool,
) -> CoreResult<Vec<DataRow>> {
    let mut select_cols = Vec::with_capacity(table.columns.len() + 1);
    select_cols.push("rid".to_string());
    for col in &table.columns {
        select_cols.push(quote_ident(&col.col_name));
    }

    let tag_matcher = if let Some(tag_name) = spec.tag_filter.as_deref().filter(|s| !s.is_empty()) {
        let mut matched_rids = HashSet::new();
        {
            let mut stmt = conn.prepare(
                "SELECT rt.row_id FROM row_tags rt JOIN tags tg ON tg.id = rt.tag_id WHERE rt.table_id = ?1 AND tg.name = ?2",
            )?;
            for r in stmt.query_map(params![table.id, tag_name], |row| row.get::<_, i64>(0))? {
                matched_rids.insert(r?);
            }
        }
        let mut group_targets: HashMap<i64, HashSet<String>> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT gt.column_id, gt.group_value FROM group_tags gt JOIN tags tg ON tg.id = gt.tag_id WHERE gt.table_id = ?1 AND tg.name = ?2",
            )?;
            for r in stmt.query_map(params![table.id, tag_name], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })? {
                let (cid, val) = r?;
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    group_targets.entry(cid).or_default().insert(trimmed.to_string());
                }
            }
        }
        let has_group_match = table
            .columns
            .iter()
            .any(|c| c.is_group && group_targets.contains_key(&c.id));
        if matched_rids.is_empty() && !has_group_match {
            return Ok(Vec::new());
        }
        Some((matched_rids, group_targets))
    } else {
        None
    };

    let mut bind_vals = Vec::new();
    let where_sql = build_where(table, spec, &mut bind_vals);
    let order_sql = if apply_sort {
        build_order_by(table)
    } else {
        " ORDER BY rid ASC".to_string()
    };
    let sql = format!(
        "SELECT {} FROM {}{}{}",
        select_cols.join(", "),
        quote_ident(&table.physical_name()),
        where_sql,
        order_sql
    );

    let mut stmt = conn.prepare(&sql)?;
    let col_count = table.columns.len();
    let mut rows = stmt
        .query_map(rusqlite::params_from_iter(bind_vals), |r| {
            let rid: i64 = r.get(0)?;
            let mut values = Vec::with_capacity(col_count);
            for idx in 0..col_count {
                let v: Option<String> = r.get(idx + 1)?;
                values.push(v.unwrap_or_default());
            }
            Ok(DataRow { rid, values })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 复用 split_group_values 进行分组标签筛选，确保含额外空白时与计数/候选值完全一致
    if let Some((matched_rids, group_targets)) = tag_matcher {
        let group_cols: Vec<(usize, &HashSet<String>)> = table
            .columns
            .iter()
            .enumerate()
            .filter(|(_, c)| c.is_group)
            .filter_map(|(idx, c)| group_targets.get(&c.id).map(|targets| (idx, targets)))
            .collect();
        rows.retain(|row| {
            if matched_rids.contains(&row.rid) {
                return true;
            }
            group_cols.iter().any(|(idx, targets)| {
                row.values.get(*idx).is_some_and(|cell| {
                    !cell.is_empty()
                        && split_group_values(cell, eff_sep)
                            .iter()
                            .any(|part| targets.contains(part))
                })
            })
        });
    }
    Ok(rows)
}

pub fn distinct_group_values(
    conn: &Connection,
    table: &TableMeta,
    column: &ColumnMeta,
    eff_sep: &str,
) -> CoreResult<Vec<String>> {
    let ident = quote_ident(&column.col_name);
    let sql = format!(
        "SELECT DISTINCT {ident} FROM {} WHERE {ident} IS NOT NULL AND {ident} <> '' ORDER BY {ident}",
        quote_ident(&table.physical_name())
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let raw = row?;
        for part in split_group_values(&raw, eff_sep) {
            if seen.insert(part.clone()) {
                out.push(part);
            }
        }
    }
    out.sort();
    Ok(out)
}

pub fn load_table_view(
    conn: &Connection,
    table: &TableMeta,
    spec: &QuerySpec,
    eff_sep: &str,
    apply_sort: bool,
) -> CoreResult<TableViewData> {
    let rows = query_rows(conn, table, spec, eff_sep, apply_sort)?;
    let total_count = count_rows(conn, table.id)? as usize;
    let tags = load_tags(conn, table.id)?;
    let row_tags = load_row_tags(conn, table.id)?;
    let group_tags = load_group_tags(conn, table.id)?;

    let mut row_tag_map: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut tags_with_row = HashSet::new();
    for link in &row_tags {
        row_tag_map.entry(link.row_id).or_default().push(link.tag_id);
        tags_with_row.insert(link.tag_id);
    }

    let mut group_tag_map: HashMap<(i64, &str), Vec<i64>> = HashMap::new();
    let mut tags_with_group = HashSet::new();
    for link in &group_tags {
        group_tag_map
            .entry((link.column_id, link.group_value.as_str()))
            .or_default()
            .push(link.tag_id);
        tags_with_group.insert(link.tag_id);
    }

    let group_col_indices: Vec<(usize, i64)> = table
        .columns
        .iter()
        .enumerate()
        .filter(|(_, c)| c.is_group)
        .map(|(i, c)| (i, c.id))
        .collect();

    let mut counts: HashMap<i64, usize> = HashMap::new();
    let mut matched_in_row = HashSet::new();
    for row in &rows {
        matched_in_row.clear();
        if let Some(tids) = row_tag_map.get(&row.rid) {
            matched_in_row.extend(tids.iter().copied());
        }
        for &(col_idx, col_id) in &group_col_indices {
            if let Some(cell) = row.values.get(col_idx) {
                if !cell.is_empty() {
                    for part in split_group_values(cell, eff_sep) {
                        if let Some(tids) = group_tag_map.get(&(col_id, part.as_str())) {
                            matched_in_row.extend(tids.iter().copied());
                        }
                    }
                }
            }
        }
        for tid in &matched_in_row {
            *counts.entry(*tid).or_insert(0) += 1;
        }
    }

    let tag_summaries = tags
        .iter()
        .map(|t| TagSummary {
            id: t.id,
            name: t.name.clone(),
            count: counts.get(&t.id).copied().unwrap_or(0),
            has_row_links: tags_with_row.contains(&t.id),
            has_group_links: tags_with_group.contains(&t.id),
        })
        .collect();

    let mut group_candidates = HashMap::new();
    for col in table.columns.iter().filter(|c| c.is_group) {
        group_candidates.insert(col.id, distinct_group_values(conn, table, col, eff_sep)?);
    }

    Ok(TableViewData {
        rows,
        total_count,
        filtered: spec.has_any_filter(),
        tags,
        tag_summaries,
        row_tags,
        group_tags,
        group_candidates,
    })
}

fn validate_unique_conn(
    conn: &Connection,
    table: &TableMeta,
    column: &ColumnMeta,
    value: &str,
    exclude_row_id: Option<i64>,
) -> CoreResult<()> {
    if !column.is_unique || value.is_empty() {
        return Ok(());
    }
    let phys = quote_ident(&table.physical_name());
    let col = quote_ident(&column.col_name);
    let count: i64 = match exclude_row_id {
        Some(rid) => conn.query_row(
            &format!("SELECT COUNT(*) FROM {phys} WHERE {col} = ?1 AND rid <> ?2"),
            params![value, rid],
            |r| r.get(0),
        )?,
        None => conn.query_row(
            &format!("SELECT COUNT(*) FROM {phys} WHERE {col} = ?1"),
            params![value],
            |r| r.get(0),
        )?,
    };
    if count > 0 {
        return Err(CoreError::Validation(format!(
            "{} 已存在相同的值：{}\n该列配置为“唯一”，不能保存重复的值。",
            column.display_name(),
            value
        )));
    }
    Ok(())
}

pub fn insert_row(db: &Database, table: &TableMeta, values: &[String]) -> CoreResult<i64> {
    if table.columns.is_empty() {
        return Err(CoreError::Validation(
            "该表还没有任何列，无法添加数据。".to_string(),
        ));
    }
    db.with_savepoint(|conn| {
        for (i, col) in table.columns.iter().enumerate() {
            let v = values.get(i).map(String::as_str).unwrap_or("");
            validate_unique_conn(conn, table, col, v, None)?;
        }
        let col_names: Vec<String> = table.columns.iter().map(|c| quote_ident(&c.col_name)).collect();
        let marks: Vec<&str> = vec!["?"; table.columns.len()];
        let sql = format!(
            "INSERT INTO {} ({}) VALUES ({})",
            quote_ident(&table.physical_name()),
            col_names.join(", "),
            marks.join(", ")
        );
        let bind_vals: Vec<Value> = table
            .columns
            .iter()
            .enumerate()
            .map(|(i, _)| match values.get(i).map(String::as_str) {
                Some(s) if !s.is_empty() => Value::Text(s.to_string()),
                _ => Value::Null,
            })
            .collect();
        conn.execute(&sql, rusqlite::params_from_iter(bind_vals))?;
        Ok(conn.last_insert_rowid())
    })
}

/// 在单个事务内更新一个或多个单元格（单格编辑、批量粘贴、撤销均复用此路径）。
/// 返回因分组值变动被自动清除的分组标签快照，便于撤销恢复。
fn apply_cell_patches_conn(
    conn: &Connection,
    table: &TableMeta,
    patches: &[CellPatch],
    eff_sep: &str,
) -> CoreResult<Vec<DeletedGroupTagSnapshot>> {
    let col_by_id: HashMap<i64, &ColumnMeta> = table.columns.iter().map(|c| (c.id, c)).collect();
    let phys = quote_ident(&table.physical_name());

    let mut touched_group_cols = HashSet::new();
    let mut final_order = Vec::new();
    let mut final_values: HashMap<(i64, i64), &str> = HashMap::new();
    for patch in patches {
        let col = col_by_id
            .get(&patch.column_id)
            .copied()
            .ok_or_else(|| CoreError::Validation("目标列不存在或已被删除。".to_string()))?;
        let db_val: Option<&str> = if patch.value.is_empty() {
            None
        } else {
            Some(patch.value.as_str())
        };
        let changed = conn.execute(
            &format!("UPDATE {phys} SET {} = ?1 WHERE rid = ?2", quote_ident(&col.col_name)),
            params![db_val, patch.row_id],
        )?;
        if changed == 0 {
            return Err(CoreError::Validation("目标行不存在或已被删除。".to_string()));
        }
        let key = (patch.row_id, patch.column_id);
        if final_values.insert(key, patch.value.as_str()).is_none() {
            final_order.push(key);
        }
        if col.is_group {
            touched_group_cols.insert(col.id);
        }
    }

    // 仅对同单元格最终写入值校验唯一约束，避免同批互换或重复覆盖同格时误报冲突
    for key in final_order {
        let (row_id, col_id) = key;
        if let (Some(col), Some(val)) = (col_by_id.get(&col_id).copied(), final_values.get(&key)) {
            validate_unique_conn(conn, table, col, val, Some(row_id))?;
        }
    }

    let mut purged = Vec::new();
    for col in &table.columns {
        if col.is_group && touched_group_cols.contains(&col.id) {
            purged.extend(reconcile_group_column_conn(conn, table.id, col, eff_sep)?);
        }
    }
    if !purged.is_empty() {
        purge_orphan_tags_conn(conn, table.id)?;
    }
    Ok(purged)
}

pub fn update_cells_batch(
    db: &Database,
    table: &TableMeta,
    patches: &[CellPatch],
    eff_sep: &str,
) -> CoreResult<Vec<DeletedGroupTagSnapshot>> {
    if patches.is_empty() {
        return Ok(Vec::new());
    }
    db.with_savepoint(|conn| apply_cell_patches_conn(conn, table, patches, eff_sep))
}

/// 在单个事务内撤销单元格编辑并恢复被连带清除的分组标签，避免出现半撤销状态。
pub fn undo_cells_batch(
    db: &Database,
    table: &TableMeta,
    patches: &[CellPatch],
    group_tags: &[DeletedGroupTagSnapshot],
    eff_sep: &str,
) -> CoreResult<()> {
    if patches.is_empty() && group_tags.is_empty() {
        return Ok(());
    }
    db.with_savepoint(|conn| {
        if !patches.is_empty() {
            apply_cell_patches_conn(conn, table, patches, eff_sep)?;
        }
        if !group_tags.is_empty() {
            restore_group_tags_conn(conn, table.id, group_tags)?;
        }
        Ok(())
    })
}

pub fn delete_rows(
    db: &Database,
    table: &TableMeta,
    row_ids: &[i64],
    eff_sep: &str,
) -> CoreResult<DeleteRowsResult> {
    if row_ids.is_empty() {
        return Ok(DeleteRowsResult {
            deleted_rows: Vec::new(),
            purged_group_tags: Vec::new(),
        });
    }
    let phys = quote_ident(&table.physical_name());
    let mut select_cols = Vec::with_capacity(table.columns.len() + 1);
    select_cols.push("rid".to_string());
    for col in &table.columns {
        select_cols.push(quote_ident(&col.col_name));
    }
    let select_sql = format!(
        "SELECT {} FROM {phys} WHERE rid = ?1",
        select_cols.join(", ")
    );

    db.with_savepoint(|conn| {
        let mut seen = HashSet::new();
        let mut deleted_rows = Vec::new();
        let col_count = table.columns.len();

        let mut get_stmt = conn.prepare(&select_sql)?;
        let mut tag_stmt = conn.prepare(
            "SELECT t.name FROM row_tags rt JOIN tags t ON t.id = rt.tag_id WHERE rt.table_id = ?1 AND rt.row_id = ?2",
        )?;
        let mut del_row_stmt = conn.prepare(&format!("DELETE FROM {phys} WHERE rid = ?1"))?;
        let mut del_rt_stmt =
            conn.prepare("DELETE FROM row_tags WHERE table_id = ?1 AND row_id = ?2")?;

        for &rid in row_ids {
            if !seen.insert(rid) {
                continue;
            }
            let values_opt: Option<Vec<String>> = get_stmt
                .query_row(params![rid], |r| {
                    let mut vals = Vec::with_capacity(col_count);
                    for i in 0..col_count {
                        vals.push(r.get::<_, Option<String>>(i + 1)?.unwrap_or_default());
                    }
                    Ok(vals)
                })
                .optional()?;

            let Some(values) = values_opt else {
                continue;
            };
            let row_tag_names = tag_stmt
                .query_map(params![table.id, rid], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;

            del_row_stmt.execute(params![rid])?;
            del_rt_stmt.execute(params![table.id, rid])?;
            deleted_rows.push(DeletedRowSnapshot {
                rid,
                values,
                row_tag_names,
            });
        }
        drop(get_stmt);
        drop(tag_stmt);
        drop(del_row_stmt);
        drop(del_rt_stmt);

        let mut purged_group_tags = Vec::new();
        for col in table.columns.iter().filter(|c| c.is_group) {
            purged_group_tags.extend(reconcile_group_column_conn(conn, table.id, col, eff_sep)?);
        }
        purge_orphan_tags_conn(conn, table.id)?;

        Ok(DeleteRowsResult {
            deleted_rows,
            purged_group_tags,
        })
    })
}

/// 撤销删除行：尽量按原 rid 恢复行数据、行标签名及此前被连带清除的分组标签。
pub fn restore_deleted_rows(
    db: &Database,
    table: &TableMeta,
    snapshot: &DeleteRowsResult,
) -> CoreResult<()> {
    let phys = quote_ident(&table.physical_name());
    db.with_savepoint(|conn| {
        for row in &snapshot.deleted_rows {
            for (i, col) in table.columns.iter().enumerate() {
                let v = row.values.get(i).map(String::as_str).unwrap_or("");
                validate_unique_conn(conn, table, col, v, None)?;
            }

            let mut cols = vec!["rid".to_string()];
            let mut vals = vec![Value::Integer(row.rid)];
            for (i, col) in table.columns.iter().enumerate() {
                cols.push(quote_ident(&col.col_name));
                vals.push(match row.values.get(i).map(String::as_str) {
                    Some(s) if !s.is_empty() => Value::Text(s.to_string()),
                    _ => Value::Null,
                });
            }
            let marks = vec!["?"; cols.len()].join(", ");
            conn.execute(
                &format!("INSERT INTO {phys} ({}) VALUES ({marks})", cols.join(", ")),
                rusqlite::params_from_iter(vals),
            )?;

            for tag_name in &row.row_tag_names {
                let tag = ensure_tag_conn(conn, table.id, tag_name)?;
                conn.execute(
                    "INSERT OR IGNORE INTO row_tags (table_id, tag_id, row_id) VALUES (?1, ?2, ?3)",
                    params![table.id, tag.id, row.rid],
                )?;
            }
        }
        restore_group_tags_conn(conn, table.id, &snapshot.purged_group_tags)?;
        Ok(())
    })
}

pub fn restore_group_tags(
    db: &Database,
    table_id: i64,
    group_tags: &[DeletedGroupTagSnapshot],
) -> CoreResult<()> {
    if group_tags.is_empty() {
        return Ok(());
    }
    db.with_savepoint(|conn| restore_group_tags_conn(conn, table_id, group_tags))
}

fn restore_group_tags_conn(
    conn: &Connection,
    table_id: i64,
    group_tags: &[DeletedGroupTagSnapshot],
) -> CoreResult<()> {
    for gt in group_tags {
        let tag = ensure_tag_conn(conn, table_id, &gt.tag_name)?;
        conn.execute(
            "INSERT OR IGNORE INTO group_tags (table_id, tag_id, column_id, group_value) VALUES (?1, ?2, ?3, ?4)",
            params![table_id, tag.id, gt.column_id, gt.group_value],
        )?;
    }
    Ok(())
}

/// 快捷查询：对原始剪贴板文本（不做 trim / 去换行）在全表范围内先精确（大小写不敏感）后模糊匹配。
pub fn quick_query(
    conn: &Connection,
    table: &TableMeta,
    clipboard_text: &str,
) -> CoreResult<QuickQueryResult> {
    let (Some(source), Some(target)) = (table.quick_column(), table.queried_column()) else {
        return Ok(QuickQueryResult::None);
    };
    if clipboard_text.is_empty() {
        return Ok(QuickQueryResult::None);
    }

    let phys = quote_ident(&table.physical_name());
    let src_col = quote_ident(&source.col_name);
    let dst_col = quote_ident(&target.col_name);

    let exact_sql = format!(
        "SELECT rid, {dst_col} FROM {phys} WHERE {src_col} = ?1 COLLATE NOCASE{} LIMIT 1",
        build_order_by(table)
    );
    if let Some((row_id, val)) = conn
        .query_row(&exact_sql, params![clipboard_text], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()?
    {
        return Ok(QuickQueryResult::Exact {
            row_id,
            clipboard_value: val.unwrap_or_default(),
        });
    }

    let pattern = format!("%{}%", escape_like(clipboard_text));
    let fuzzy_sql = format!("SELECT COUNT(*) FROM {phys} WHERE {src_col} LIKE ?1 ESCAPE '\\'");
    let count: i64 = conn.query_row(&fuzzy_sql, params![pattern], |r| r.get(0))?;
    if count > 0 {
        return Ok(QuickQueryResult::Fuzzy {
            column_id: source.id,
            filter_text: clipboard_text.to_string(),
            match_count: count as usize,
        });
    }

    Ok(QuickQueryResult::None)
}

/// 判断快捷查询精确命中后的结果值是否需要写入剪贴板。
/// 空字符串、纯空白、常见表示空的占位文本（如 null/none/nil/undefined/n/a/na/无/空）
/// 以及仅由斜杠/反斜杠（可夹杂空白）组成的内容均不写入剪贴板。
pub fn should_copy_quick_query_value(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }

    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "null" | "none" | "nil" | "undefined" | "n/a" | "na" | "无" | "空"
    ) {
        return false;
    }

    if trimmed
        .chars()
        .all(|c| c == '/' || c == '\\' || c.is_whitespace())
    {
        return false;
    }

    true
}
