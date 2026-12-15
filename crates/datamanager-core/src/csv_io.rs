use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use encoding_rs::{GB18030, UTF_16BE, UTF_16LE, UTF_8};
use rusqlite::types::Value;

use crate::db::{quote_ident, Database};
use crate::error::{CoreError, CoreResult};
use crate::models::{NewColumnInput, QuerySpec, TableMeta};
use crate::rows::query_rows;
use crate::schema::{add_column, create_table, next_untitled_table_name};

pub const MAX_IMPORT_COLUMNS: usize = 1000;
const MAX_FILENAME_CHARS: usize = 100;

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 按 BOM（UTF-8 / UTF-32 / UTF-16）→ 严格 UTF-8 → GB18030 → UTF-8 替换兜底顺序解码字节。
pub fn decode_csv_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
        return decode_utf32(&bytes[4..], false);
    }
    if bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
        return decode_utf32(&bytes[4..], true);
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _) = UTF_16LE.decode_without_bom_handling(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _) = UTF_16BE.decode_without_bom_handling(&bytes[2..]);
        return cow.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let (gb18030_text, had_err) = GB18030.decode_without_bom_handling(bytes);
    if !had_err {
        return gb18030_text.into_owned();
    }
    let (fallback, _, _) = UTF_8.decode(bytes);
    fallback.into_owned()
}

fn decode_utf32(bytes: &[u8], big_endian: bool) -> String {
    let mut out = String::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks(4) {
        if chunk.len() < 4 {
            out.push(char::REPLACEMENT_CHARACTER);
            break;
        }
        let arr = [chunk[0], chunk[1], chunk[2], chunk[3]];
        let code = if big_endian {
            u32::from_be_bytes(arr)
        } else {
            u32::from_le_bytes(arr)
        };
        out.push(char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER));
    }
    out
}

pub fn read_csv_file(path: &Path) -> CoreResult<Vec<Vec<String>>> {
    let mut bytes = Vec::new();
    File::open(path)?.read_to_end(&mut bytes)?;
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let decoded = decode_csv_bytes(&bytes);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(decoded.as_bytes());
    let mut rows = Vec::new();
    for (idx, record) in reader.records().enumerate() {
        let rec = record.map_err(|e| CoreError::Csv(format!("第 {} 行格式错误：{e}", idx + 1)))?;
        rows.push(rec.iter().map(str::to_string).collect());
    }
    Ok(rows)
}

/// 导入 CSV 为一张新表：第一行也作为数据、所有字段写入前 trim、按 id 返回新表。
pub fn import_csv_as_table(db: &Database, csv_path: &Path) -> CoreResult<TableMeta> {
    let records = read_csv_file(csv_path)?;
    if records.is_empty() {
        return Err(CoreError::Validation("CSV 文件没有任何数据行。".to_string()));
    }
    let col_count = records.iter().map(Vec::len).max().unwrap_or(0);
    if col_count == 0 {
        return Err(CoreError::Validation("CSV 文件没有任何数据列。".to_string()));
    }
    if col_count > MAX_IMPORT_COLUMNS {
        return Err(CoreError::Validation(format!(
            "CSV 文件列数超过上限（最多支持 {MAX_IMPORT_COLUMNS} 列）。"
        )));
    }

    let stem = csv_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("");
    let table_name = if stem.is_empty() {
        next_untitled_table_name(db.conn())?
    } else {
        stem.to_string()
    };

    db.with_savepoint(|_| {
        let mut table = create_table(db, &table_name)?;
        let default_col = NewColumnInput::default();
        for _ in 0..col_count {
            table.columns.push(add_column(db, table.id, &default_col)?);
        }
        let col_names: Vec<String> = table.columns.iter().map(|c| quote_ident(&c.col_name)).collect();
        let marks = vec!["?"; col_count].join(", ");
        let sql = format!(
            "INSERT INTO {} ({}) VALUES ({marks})",
            quote_ident(&table.physical_name()),
            col_names.join(", ")
        );
        let mut stmt = db.conn().prepare(&sql)?;
        for rec in &records {
            let bind_vals: Vec<Value> = (0..col_count)
                .map(|i| match rec.get(i).map(|s| s.trim()) {
                    Some(s) if !s.is_empty() => Value::Text(s.to_string()),
                    _ => Value::Null,
                })
                .collect();
            stmt.execute(rusqlite::params_from_iter(bind_vals))?;
        }
        Ok(table)
    })
}

/// 导出全部表为 CSV（UTF-8 with BOM + CRLF），单文件先写临时文件再原子替换。
pub fn export_all_tables(
    db: &Database,
    tables: &[TableMeta],
    target_dir: &Path,
    eff_sep: &str,
) -> CoreResult<Vec<PathBuf>> {
    fs::create_dir_all(target_dir)?;
    let mut written = Vec::with_capacity(tables.len());
    let mut used = HashSet::new();
    let empty_spec = QuerySpec::default();

    for table in tables {
        let rows = query_rows(db.conn(), table, &empty_spec, eff_sep, true)?;
        let base = sanitize_filename(&table.name);
        let unique = make_unique_name(&base, &mut used);
        let dest = target_dir.join(format!("{unique}.csv"));
        let tmp = target_dir.join(format!("{unique}.csv.tmp"));

        let res = (|| -> CoreResult<()> {
            let file = File::create(&tmp)?;
            let mut buf = BufWriter::with_capacity(64 * 1024, file);
            buf.write_all(&[0xEF, 0xBB, 0xBF])?;
            let mut writer = csv::WriterBuilder::new()
                .terminator(csv::Terminator::CRLF)
                .from_writer(buf);
            for row in &rows {
                writer
                    .write_record(&row.values)
                    .map_err(|e| CoreError::Csv(e.to_string()))?;
            }
            writer.flush().map_err(|e| CoreError::Csv(e.to_string()))?;
            Ok(())
        })();

        if let Err(err) = res {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
        if let Err(err) = fs::rename(&tmp, &dest) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        written.push(dest);
    }

    Ok(written)
}

pub fn sanitize_filename(name: &str) -> String {
    let mut cleaned = String::with_capacity(name.len());
    for ch in name.chars() {
        if ch.is_control() {
            continue;
        }
        if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    let mut result = cleaned.trim().trim_end_matches('.').to_string();
    if result.is_empty() || result == "." || result == ".." {
        return "未命名".to_string();
    }
    let stem = result.split('.').next().unwrap_or("").trim().to_uppercase();
    if RESERVED_WINDOWS_NAMES.contains(&stem.as_str()) {
        result.insert(0, '_');
    }
    if result.chars().count() > MAX_FILENAME_CHARS {
        result = result
            .chars()
            .take(MAX_FILENAME_CHARS)
            .collect::<String>()
            .trim()
            .trim_end_matches('.')
            .to_string();
        if result.is_empty() {
            return "未命名".to_string();
        }
    }
    result
}

fn make_unique_name(base: &str, used: &mut HashSet<String>) -> String {
    let key = base.to_lowercase();
    if used.insert(key) {
        return base.to_string();
    }
    for i in 2..100_000 {
        let candidate = format!("{base}_{i}");
        if used.insert(candidate.to_lowercase()) {
            return candidate;
        }
    }
    format!("{base}_{}", chrono::Local::now().timestamp_millis())
}
