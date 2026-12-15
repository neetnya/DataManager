use std::collections::{HashMap, HashSet};

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};

use crate::config::split_group_values;
use crate::db::{physical_table_name, quote_ident, Database};
use crate::error::{CoreError, CoreResult};
use crate::models::{
    ColumnMeta, ColumnUpdateInput, ColumnWidthUpdate, DeletedGroupTagSnapshot, GroupTagLink,
    NewColumnInput, RowTagLink, TableMeta, Tag,
};

fn unique_col_index_name(table_id: i64, col_name: &str) -> String {
    format!("ix_u_t_{table_id}_{col_name}")
}

fn create_unique_lookup_index(conn: &Connection, table_id: i64, col_name: &str) -> CoreResult<()> {
    let idx = quote_ident(&unique_col_index_name(table_id, col_name));
    let phys = quote_ident(&physical_table_name(table_id));
    let col = quote_ident(col_name);
    conn.execute(
        &format!("CREATE INDEX IF NOT EXISTS {idx} ON {phys}({col}) WHERE {col} IS NOT NULL AND {col} <> ''"),
        [],
    )?;
    Ok(())
}

fn drop_unique_lookup_index(conn: &Connection, table_id: i64, col_name: &str) -> CoreResult<()> {
    let idx = quote_ident(&unique_col_index_name(table_id, col_name));
    conn.execute(&format!("DROP INDEX IF EXISTS {idx}"), [])?;
    Ok(())
}

pub fn load_tables(conn: &Connection) -> CoreResult<Vec<TableMeta>> {
    let mut tables = Vec::new();
    let mut index_by_id = HashMap::new();

    {
        let mut stmt = conn.prepare(
            "SELECT id, name, sort_order, created_at, next_col_seq FROM tables ORDER BY sort_order, id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(TableMeta {
                id: r.get(0)?,
                name: r.get(1)?,
                sort_order: r.get(2)?,
                created_at: r.get(3)?,
                next_col_seq: r.get(4)?,
                columns: Vec::new(),
            })
        })?;
        for row in rows {
            let t = row?;
            index_by_id.insert(t.id, tables.len());
            tables.push(t);
        }
    }

    {
        let mut stmt = conn.prepare(
            "SELECT id, table_id, ordinal, col_name, is_quick, is_queried, is_unique, is_group,
                    is_sort, is_url, sort_desc, sort_prio, width_ratio
             FROM columns
             ORDER BY table_id, ordinal, id",
        )?;
        let cols = stmt.query_map([], |r| {
            Ok(ColumnMeta {
                id: r.get(0)?,
                table_id: r.get(1)?,
                ordinal: r.get(2)?,
                col_name: r.get(3)?,
                is_quick: r.get::<_, i64>(4)? != 0,
                is_queried: r.get::<_, i64>(5)? != 0,
                is_unique: r.get::<_, i64>(6)? != 0,
                is_group: r.get::<_, i64>(7)? != 0,
                is_sort: r.get::<_, i64>(8)? != 0,
                is_url: r.get::<_, i64>(9)? != 0,
                sort_desc: r.get::<_, i64>(10)? != 0,
                sort_prio: r.get(11)?,
                width_ratio: r.get(12)?,
            })
        })?;
        for col in cols {
            let c = col?;
            if let Some(&idx) = index_by_id.get(&c.table_id) {
                tables[idx].columns.push(c);
            }
        }
    }

    Ok(tables)
}

pub fn load_table(conn: &Connection, table_id: i64) -> CoreResult<TableMeta> {
    let mut table = conn
        .query_row(
            "SELECT id, name, sort_order, created_at, next_col_seq FROM tables WHERE id = ?1",
            params![table_id],
            |r| {
                Ok(TableMeta {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    sort_order: r.get(2)?,
                    created_at: r.get(3)?,
                    next_col_seq: r.get(4)?,
                    columns: Vec::new(),
                })
            },
        )
        .optional()?
        .ok_or_else(|| CoreError::Validation(format!("找不到数据表（id={table_id}）。")))?;
    let mut stmt = conn.prepare(
        "SELECT id, table_id, ordinal, col_name, is_quick, is_queried, is_unique, is_group,
                is_sort, is_url, sort_desc, sort_prio, width_ratio
         FROM columns WHERE table_id = ?1 ORDER BY ordinal, id",
    )?;
    let cols = stmt.query_map(params![table_id], |r| {
        Ok(ColumnMeta {
            id: r.get(0)?,
            table_id: r.get(1)?,
            ordinal: r.get(2)?,
            col_name: r.get(3)?,
            is_quick: r.get::<_, i64>(4)? != 0,
            is_queried: r.get::<_, i64>(5)? != 0,
            is_unique: r.get::<_, i64>(6)? != 0,
            is_group: r.get::<_, i64>(7)? != 0,
            is_sort: r.get::<_, i64>(8)? != 0,
            is_url: r.get::<_, i64>(9)? != 0,
            sort_desc: r.get::<_, i64>(10)? != 0,
            sort_prio: r.get(11)?,
            width_ratio: r.get(12)?,
        })
    })?;
    for col in cols {
        table.columns.push(col?);
    }
    Ok(table)
}

pub fn create_table(db: &Database, name: &str) -> CoreResult<TableMeta> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation("表名不能为空。".to_string()));
    }
    let table_id = db.with_savepoint(|conn| {
        let next_order: i64 = conn.query_row(
            "SELECT IFNULL(MAX(sort_order), -1) + 1 FROM tables",
            [],
            |r| r.get(0),
        )?;
        let created_at = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        conn.execute(
            "INSERT INTO tables (name, sort_order, created_at, next_col_seq) VALUES (?1, ?2, ?3, 0)",
            params![trimmed, next_order, created_at],
        )?;
        let id = conn.last_insert_rowid();
        let phys = quote_ident(&physical_table_name(id));
        conn.execute(
            &format!("CREATE TABLE {phys} (rid INTEGER PRIMARY KEY AUTOINCREMENT)"),
            [],
        )?;
        Ok(id)
    })?;
    load_table(db.conn(), table_id)
}

pub fn rename_table(db: &Database, table_id: i64, new_name: &str) -> CoreResult<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation("表名不能为空。".to_string()));
    }
    let changed = db.conn().execute(
        "UPDATE tables SET name = ?1 WHERE id = ?2",
        params![trimmed, table_id],
    )?;
    if changed == 0 {
        return Err(CoreError::Validation("找不到要重命名的数据表。".to_string()));
    }
    Ok(())
}

pub fn reorder_tables(db: &Database, ordered_ids: &[i64]) -> CoreResult<()> {
    if ordered_ids.is_empty() {
        return Ok(());
    }
    db.with_savepoint(|conn| {
        let mut stmt = conn.prepare("UPDATE tables SET sort_order = ?1 WHERE id = ?2")?;
        for (idx, table_id) in ordered_ids.iter().enumerate() {
            stmt.execute(params![idx as i64, table_id])?;
        }
        Ok(())
    })
}

pub fn drop_table(db: &Database, table_id: i64) -> CoreResult<()> {
    db.with_savepoint(|conn| {
        let phys = quote_ident(&physical_table_name(table_id));
        conn.execute(&format!("DROP TABLE IF EXISTS {phys}"), [])?;
        conn.execute("DELETE FROM tables WHERE id = ?1", params![table_id])?;
        Ok(())
    })
}

pub fn count_rows(conn: &Connection, table_id: i64) -> CoreResult<i64> {
    let phys = physical_table_name(table_id);
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![phys],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(0);
    }
    let count = conn.query_row(
        &format!("SELECT COUNT(*) FROM {}", quote_ident(&phys)),
        [],
        |r| r.get(0),
    )?;
    Ok(count)
}

pub fn count_non_empty_cells(conn: &Connection, table_id: i64, column_id: i64) -> CoreResult<i64> {
    let col_name: String = conn
        .query_row(
            "SELECT col_name FROM columns WHERE id = ?1 AND table_id = ?2",
            params![column_id, table_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::Validation("找不到指定的列。".to_string()))?;
    let phys = quote_ident(&physical_table_name(table_id));
    let col = quote_ident(&col_name);
    let count = conn.query_row(
        &format!("SELECT COUNT(*) FROM {phys} WHERE {col} IS NOT NULL AND {col} <> ''"),
        [],
        |r| r.get(0),
    )?;
    Ok(count)
}

pub fn add_column(db: &Database, table_id: i64, input: &NewColumnInput) -> CoreResult<ColumnMeta> {
    db.with_savepoint(|conn| {
        let seq: i64 = conn
            .query_row(
                "SELECT next_col_seq FROM tables WHERE id = ?1",
                params![table_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| CoreError::Validation("找不到目标数据表。".to_string()))?;

        if input.is_quick {
            conn.execute(
                "UPDATE columns SET is_quick = 0 WHERE table_id = ?1",
                params![table_id],
            )?;
        }
        if input.is_queried {
            conn.execute(
                "UPDATE columns SET is_queried = 0 WHERE table_id = ?1",
                params![table_id],
            )?;
        }

        let ordinal: i64 = conn.query_row(
            "SELECT IFNULL(MAX(ordinal), -1) + 1 FROM columns WHERE table_id = ?1",
            params![table_id],
            |r| r.get(0),
        )?;
        let sort_prio: i64 = conn.query_row(
            "SELECT IFNULL(MAX(sort_prio), -1) + 1 FROM columns WHERE table_id = ?1",
            params![table_id],
            |r| r.get(0),
        )?;
        let col_name = format!("c{seq}");
        let phys = quote_ident(&physical_table_name(table_id));

        conn.execute(
            &format!("ALTER TABLE {phys} ADD COLUMN {} TEXT", quote_ident(&col_name)),
            [],
        )?;
        if input.is_unique {
            create_unique_lookup_index(conn, table_id, &col_name)?;
        }
        conn.execute(
            "UPDATE tables SET next_col_seq = ?1 WHERE id = ?2",
            params![seq + 1, table_id],
        )?;
        conn.execute(
            "INSERT INTO columns (
                table_id, ordinal, col_name, is_quick, is_queried, is_unique,
                is_group, is_sort, is_url, sort_desc, sort_prio, width_ratio
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL)",
            params![
                table_id,
                ordinal,
                col_name,
                i64::from(input.is_quick),
                i64::from(input.is_queried),
                i64::from(input.is_unique),
                i64::from(input.is_group),
                i64::from(input.is_sort),
                i64::from(input.is_url),
                i64::from(input.sort_desc),
                sort_prio,
            ],
        )?;
        let id = conn.last_insert_rowid();
        Ok(ColumnMeta {
            id,
            table_id,
            ordinal,
            col_name,
            is_quick: input.is_quick,
            is_queried: input.is_queried,
            is_unique: input.is_unique,
            is_group: input.is_group,
            is_sort: input.is_sort,
            is_url: input.is_url,
            sort_desc: input.sort_desc,
            sort_prio,
            width_ratio: None,
        })
    })
}

pub fn drop_column(db: &Database, table_id: i64, column_id: i64) -> CoreResult<()> {
    db.with_savepoint(|conn| {
        let col_name: String = conn
            .query_row(
                "SELECT col_name FROM columns WHERE id = ?1 AND table_id = ?2",
                params![column_id, table_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| CoreError::Validation("找不到要删除的列。".to_string()))?;

        let phys = quote_ident(&physical_table_name(table_id));
        drop_unique_lookup_index(conn, table_id, &col_name)?;
        conn.execute(
            &format!("ALTER TABLE {phys} DROP COLUMN {}", quote_ident(&col_name)),
            [],
        )?;
        // 外键自动级联清理 group_tags 中关联该列的绑定
        conn.execute("DELETE FROM columns WHERE id = ?1", params![column_id])?;

        // 重排剩余列 ordinal，保持 0..N-1 连续
        let remaining: Vec<i64> = {
            let mut stmt =
                conn.prepare("SELECT id FROM columns WHERE table_id = ?1 ORDER BY ordinal, id")?;
            let ids = stmt
                .query_map(params![table_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            ids
        };
        for (idx, cid) in remaining.into_iter().enumerate() {
            conn.execute(
                "UPDATE columns SET ordinal = ?1 WHERE id = ?2",
                params![idx as i64, cid],
            )?;
        }

        purge_orphan_tags_conn(conn, table_id)?;
        Ok(())
    })
}

pub fn update_columns(db: &Database, table_id: i64, updates: &[ColumnUpdateInput]) -> CoreResult<()> {
    let quick_count = updates.iter().filter(|c| c.is_quick).count();
    let queried_count = updates.iter().filter(|c| c.is_queried).count();
    if quick_count > 1 || queried_count > 1 {
        return Err(CoreError::Validation(
            "每张表的快捷查询列与被查询列各最多只能勾选 1 个。".to_string(),
        ));
    }

    let mut ordered: Vec<&ColumnUpdateInput> = updates.iter().collect();
    ordered.sort_by_key(|c| c.ordinal);

    db.with_savepoint(|conn| {
        let total_cols: i64 = conn.query_row(
            "SELECT COUNT(*) FROM columns WHERE table_id = ?1",
            params![table_id],
            |r| r.get(0),
        )?;
        let distinct_ids: HashSet<i64> = updates.iter().map(|c| c.id).collect();
        if distinct_ids.len() != updates.len() || updates.len() as i64 != total_cols {
            return Err(CoreError::Validation(
                "列配置与当前表结构不一致，请重新打开设置后再试。".to_string(),
            ));
        }
        let mut existing_map: HashMap<i64, (String, bool, bool)> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT id, col_name, is_group, is_unique FROM columns WHERE table_id = ?1",
            )?;
            let rows = stmt.query_map(params![table_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)? != 0,
                ))
            })?;
            for row in rows {
                let (id, col_name, is_group, is_unique) = row?;
                existing_map.insert(id, (col_name, is_group, is_unique));
            }
        }

        let phys = quote_ident(&physical_table_name(table_id));
        for (idx, col) in ordered.iter().enumerate() {
            if let Some((col_name, _, was_unique)) = existing_map.get(&col.id) {
                if !was_unique && col.is_unique {
                    let col_ident = quote_ident(col_name);
                    let dup: Option<String> = conn
                        .query_row(
                            &format!(
                                "SELECT {col_ident} FROM {phys} WHERE {col_ident} IS NOT NULL AND {col_ident} <> '' GROUP BY {col_ident} HAVING COUNT(*) > 1 LIMIT 1"
                            ),
                            [],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(dup_val) = dup {
                        return Err(CoreError::Validation(format!(
                            "第 {} 列存在重复值「{dup_val}」，无法开启“唯一”约束，请先去重后再保存。",
                            idx + 1
                        )));
                    }
                }
            }
        }

        // 先清零 quick/queried，防止交换列标记时中途触发部分唯一索引冲突
        conn.execute(
            "UPDATE columns SET is_quick = 0, is_queried = 0 WHERE table_id = ?1",
            params![table_id],
        )?;

        let mut purged_any_group = false;
        let mut stmt = conn.prepare(
            "UPDATE columns
             SET ordinal = ?1, is_quick = ?2, is_queried = ?3, is_unique = ?4,
                 is_group = ?5, is_sort = ?6, is_url = ?7, sort_desc = ?8, sort_prio = ?9
             WHERE id = ?10 AND table_id = ?11",
        )?;
        for (idx, col) in ordered.iter().enumerate() {
            stmt.execute(params![
                idx as i64,
                i64::from(col.is_quick),
                i64::from(col.is_queried),
                i64::from(col.is_unique),
                i64::from(col.is_group),
                i64::from(col.is_sort),
                i64::from(col.is_url),
                i64::from(col.sort_desc),
                col.sort_prio,
                col.id,
                table_id,
            ])?;
            if existing_map.get(&col.id).is_some_and(|(_, was_group, _)| *was_group) && !col.is_group {
                conn.execute(
                    "DELETE FROM group_tags WHERE table_id = ?1 AND column_id = ?2",
                    params![table_id, col.id],
                )?;
                purged_any_group = true;
            }
            if let Some((col_name, _, was_unique)) = existing_map.get(&col.id) {
                if !was_unique && col.is_unique {
                    create_unique_lookup_index(conn, table_id, col_name)?;
                } else if *was_unique && !col.is_unique {
                    drop_unique_lookup_index(conn, table_id, col_name)?;
                }
            }
        }
        drop(stmt);

        if purged_any_group {
            purge_orphan_tags_conn(conn, table_id)?;
        }
        Ok(())
    })
}

/// 校验所有表的快捷查询列与被查询列必须成对配置（提交设置事务前调用）。
pub fn validate_quick_query_pairs(conn: &Connection) -> CoreResult<()> {
    for table in load_tables(conn)? {
        let has_quick = table.quick_column().is_some();
        let has_queried = table.queried_column().is_some();
        if has_quick != has_queried {
            return Err(CoreError::Validation(format!(
                "表「{}」的【快捷查询列】与【被查询列】必须成对勾选或同时取消。",
                table.name
            )));
        }
    }
    Ok(())
}

pub fn save_column_widths(db: &Database, table_id: i64, widths: &[ColumnWidthUpdate]) -> CoreResult<()> {
    if widths.is_empty() {
        return Ok(());
    }
    db.with_savepoint(|conn| {
        let mut stmt = conn.prepare(
            "UPDATE columns SET width_ratio = ?1 WHERE id = ?2 AND table_id = ?3",
        )?;
        for item in widths {
            let ratio = item
                .width_ratio
                .filter(|w| w.is_finite() && *w > 0.0 && *w <= 1.0);
            stmt.execute(params![ratio, item.column_id, table_id])?;
        }
        Ok(())
    })
}

pub fn next_untitled_table_name(conn: &Connection) -> CoreResult<String> {
    let mut stmt = conn.prepare("SELECT name FROM tables")?;
    let used: HashSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    for i in 1..100_000 {
        let candidate = format!("未命名{i:02}");
        if !used.contains(&candidate) {
            return Ok(candidate);
        }
    }
    Ok(format!("未命名_{}", Local::now().timestamp()))
}

// ---------------------------------------------------------------------------
// 标签与绑定
// ---------------------------------------------------------------------------

pub fn load_tags(conn: &Connection, table_id: i64) -> CoreResult<Vec<Tag>> {
    let mut stmt =
        conn.prepare("SELECT id, table_id, name FROM tags WHERE table_id = ?1 ORDER BY name")?;
    let tags = stmt
        .query_map(params![table_id], |r| {
            Ok(Tag {
                id: r.get(0)?,
                table_id: r.get(1)?,
                name: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(tags)
}

pub fn load_row_tags(conn: &Connection, table_id: i64) -> CoreResult<Vec<RowTagLink>> {
    let mut stmt = conn.prepare("SELECT table_id, tag_id, row_id FROM row_tags WHERE table_id = ?1")?;
    let links = stmt
        .query_map(params![table_id], |r| {
            Ok(RowTagLink {
                table_id: r.get(0)?,
                tag_id: r.get(1)?,
                row_id: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(links)
}

pub fn load_group_tags(conn: &Connection, table_id: i64) -> CoreResult<Vec<GroupTagLink>> {
    let mut stmt = conn.prepare(
        "SELECT table_id, tag_id, column_id, group_value FROM group_tags WHERE table_id = ?1",
    )?;
    let links = stmt
        .query_map(params![table_id], |r| {
            Ok(GroupTagLink {
                table_id: r.get(0)?,
                tag_id: r.get(1)?,
                column_id: r.get(2)?,
                group_value: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(links)
}

pub fn ensure_tag_conn(conn: &Connection, table_id: i64, name: &str) -> CoreResult<Tag> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation("标签名不能为空。".to_string()));
    }
    if let Some(tag) = conn
        .query_row(
            "SELECT id, table_id, name FROM tags WHERE table_id = ?1 AND name = ?2",
            params![table_id, trimmed],
            |r| {
                Ok(Tag {
                    id: r.get(0)?,
                    table_id: r.get(1)?,
                    name: r.get(2)?,
                })
            },
        )
        .optional()?
    {
        return Ok(tag);
    }
    conn.execute(
        "INSERT INTO tags (table_id, name) VALUES (?1, ?2)",
        params![table_id, trimmed],
    )?;
    Ok(Tag {
        id: conn.last_insert_rowid(),
        table_id,
        name: trimmed.to_string(),
    })
}

pub fn rename_tag(db: &Database, table_id: i64, tag_id: i64, new_name: &str) -> CoreResult<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation("标签名不能为空。".to_string()));
    }
    let dup: Option<i64> = db
        .conn()
        .query_row(
            "SELECT 1 FROM tags WHERE table_id = ?1 AND name = ?2 AND id <> ?3 LIMIT 1",
            params![table_id, trimmed, tag_id],
            |r| r.get(0),
        )
        .optional()?;
    if dup.is_some() {
        return Err(CoreError::Validation(format!("已存在同名标签「{trimmed}」。")));
    }
    db.conn().execute(
        "UPDATE tags SET name = ?1 WHERE id = ?2 AND table_id = ?3",
        params![trimmed, tag_id, table_id],
    )?;
    Ok(())
}

/// 清除标签在本表的所有绑定，但保留标签本身（对应右键菜单「移除标签」）。
pub fn clear_tag_usages(db: &Database, table_id: i64, tag_id: i64) -> CoreResult<()> {
    db.with_savepoint(|conn| {
        conn.execute(
            "DELETE FROM row_tags WHERE table_id = ?1 AND tag_id = ?2",
            params![table_id, tag_id],
        )?;
        conn.execute(
            "DELETE FROM group_tags WHERE table_id = ?1 AND tag_id = ?2",
            params![table_id, tag_id],
        )?;
        Ok(())
    })
}

/// 彻底删除标签及全部绑定（表格数据保持不变）。
pub fn delete_tag(db: &Database, table_id: i64, tag_id: i64) -> CoreResult<()> {
    db.conn().execute(
        "DELETE FROM tags WHERE id = ?1 AND table_id = ?2",
        params![tag_id, table_id],
    )?;
    Ok(())
}

pub fn add_row_tag(db: &Database, table_id: i64, row_id: i64, tag_name: &str) -> CoreResult<Tag> {
    db.with_savepoint(|conn| {
        let tag = ensure_tag_conn(conn, table_id, tag_name)?;
        conn.execute(
            "INSERT OR IGNORE INTO row_tags (table_id, tag_id, row_id) VALUES (?1, ?2, ?3)",
            params![table_id, tag.id, row_id],
        )?;
        Ok(tag)
    })
}

pub fn remove_row_tag(db: &Database, table_id: i64, row_id: i64, tag_id: i64) -> CoreResult<()> {
    db.with_savepoint(|conn| {
        conn.execute(
            "DELETE FROM row_tags WHERE table_id = ?1 AND row_id = ?2 AND tag_id = ?3",
            params![table_id, row_id, tag_id],
        )?;
        purge_orphan_tags_conn(conn, table_id)?;
        Ok(())
    })
}

pub fn add_group_tag(
    db: &Database,
    table_id: i64,
    column_id: i64,
    group_value: &str,
    tag_name: &str,
) -> CoreResult<Tag> {
    let gval = group_value.trim();
    if gval.is_empty() {
        return Err(CoreError::Validation("分组值为空，无法添加分组标签。".to_string()));
    }
    db.with_savepoint(|conn| {
        let tag = ensure_tag_conn(conn, table_id, tag_name)?;
        conn.execute(
            "INSERT OR IGNORE INTO group_tags (table_id, tag_id, column_id, group_value) VALUES (?1, ?2, ?3, ?4)",
            params![table_id, tag.id, column_id, gval],
        )?;
        Ok(tag)
    })
}

pub fn remove_group_tag(
    db: &Database,
    table_id: i64,
    column_id: i64,
    group_value: &str,
    tag_id: i64,
) -> CoreResult<()> {
    db.with_savepoint(|conn| {
        conn.execute(
            "DELETE FROM group_tags WHERE table_id = ?1 AND column_id = ?2 AND group_value = ?3 AND tag_id = ?4",
            params![table_id, column_id, group_value, tag_id],
        )?;
        purge_orphan_tags_conn(conn, table_id)?;
        Ok(())
    })
}

/// 核对某个分组列的标签绑定，删除已无任何数据行引用的旧分组标签并返回被清除快照（便于撤销恢复）。
pub fn reconcile_group_column_conn(
    conn: &Connection,
    table_id: i64,
    column: &ColumnMeta,
    eff_sep: &str,
) -> CoreResult<Vec<DeletedGroupTagSnapshot>> {
    let links: Vec<(i64, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT g.tag_id, t.name, g.group_value
             FROM group_tags g
             JOIN tags t ON t.id = g.tag_id
             WHERE g.table_id = ?1 AND g.column_id = ?2",
        )?;
        let rows = stmt
            .query_map(params![table_id, column.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if links.is_empty() {
        return Ok(Vec::new());
    }

    let phys = quote_ident(&physical_table_name(table_id));
    let col = quote_ident(&column.col_name);
    let mut existing = HashSet::new();
    {
        let mut stmt = conn.prepare(&format!(
            "SELECT {col} FROM {phys} WHERE {col} IS NOT NULL AND {col} <> ''"
        ))?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let raw = row?;
            for part in split_group_values(&raw, eff_sep) {
                existing.insert(part);
            }
        }
    }

    let mut purged = Vec::new();
    let mut del = conn.prepare(
        "DELETE FROM group_tags WHERE table_id = ?1 AND tag_id = ?2 AND column_id = ?3 AND group_value = ?4",
    )?;
    for (tag_id, tag_name, group_value) in links {
        if !existing.contains(&group_value) {
            del.execute(params![table_id, tag_id, column.id, group_value])?;
            purged.push(DeletedGroupTagSnapshot {
                column_id: column.id,
                group_value,
                tag_name,
            });
        }
    }
    Ok(purged)
}

pub fn purge_orphan_tags_conn(conn: &Connection, table_id: i64) -> CoreResult<()> {
    conn.execute(
        "DELETE FROM tags
         WHERE table_id = ?1
           AND id NOT IN (SELECT tag_id FROM row_tags WHERE table_id = ?1)
           AND id NOT IN (SELECT tag_id FROM group_tags WHERE table_id = ?1)",
        params![table_id],
    )?;
    Ok(())
}

/// 统计删除某标签会影响的整表去重行数（用于二次确认提示）。
pub fn count_tag_affected_rows(
    conn: &Connection,
    table: &TableMeta,
    tag_id: i64,
    eff_sep: &str,
) -> CoreResult<usize> {
    let mut affected = HashSet::new();
    {
        let mut stmt =
            conn.prepare("SELECT row_id FROM row_tags WHERE table_id = ?1 AND tag_id = ?2")?;
        for r in stmt.query_map(params![table.id, tag_id], |row| row.get::<_, i64>(0))? {
            affected.insert(r?);
        }
    }

    let mut group_targets: HashMap<i64, HashSet<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT column_id, group_value FROM group_tags WHERE table_id = ?1 AND tag_id = ?2",
        )?;
        for r in stmt.query_map(params![table.id, tag_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })? {
            let (cid, val) = r?;
            group_targets.entry(cid).or_default().insert(val);
        }
    }

    if !group_targets.is_empty() {
        let phys = quote_ident(&table.physical_name());
        for col in &table.columns {
            if let Some(targets) = group_targets.get(&col.id) {
                let col_ident = quote_ident(&col.col_name);
                let mut stmt = conn.prepare(&format!(
                    "SELECT rid, {col_ident} FROM {phys} WHERE {col_ident} IS NOT NULL AND {col_ident} <> ''"
                ))?;
                let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
                for row in rows {
                    let (rid, raw) = row?;
                    if split_group_values(&raw, eff_sep)
                        .iter()
                        .any(|p| targets.contains(p))
                    {
                        affected.insert(rid);
                    }
                }
            }
        }
    }

    Ok(affected.len())
}
