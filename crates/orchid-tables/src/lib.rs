//! Fast, windowed table reading, sorting, and editing for Parquet and CSV/TSV files.
//!
//! Keeps large datasets out of WebView memory: Parquet files are read directly from
//! disk by row group, and CSV/TSV files are indexed by byte offset (`(from, to)` per
//! row) so only the visible viewport rows cross IPC.

mod cache;
mod csv;
mod parquet;
mod stats;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

use orchid_api::{CmdError, CmdResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use cache::LruCache;
use csv::{
    CsvCache, apply_csv_edit, compute_csv_sort, index_csv_rows, open_csv, read_csv_indices,
    read_csv_unsorted, refresh_csv_shape, update_csv_after_set_cell,
};
use parquet::{
    ParquetCache, compute_parquet_sort, open_parquet, read_parquet_indices, read_parquet_unsorted,
};
use stats::TableShape;

/// Rows sampled to infer column widths and numeric alignment.
const SAMPLE_ROWS: usize = 400;
/// Initial body rows returned alongside metadata so first paint takes one IPC call.
const INITIAL_WINDOW: usize = 200;
/// Maximum open table caches kept in memory.
const MAX_CACHED_TABLES: usize = 8;
/// Soft memory budget for cached table buffers (256 MiB).
const MAX_CACHED_BYTES: usize = 256 * 1024 * 1024;
/// Per-table soft memory budget for decoded Parquet row-group cache (64 MiB).
const MAX_RG_CACHE_BYTES: usize = 64 * 1024 * 1024;
/// Maximum decoded size of a single Parquet row group eligible for caching (64 MiB).
const MAX_SINGLE_RG_BYTES: usize = MAX_RG_CACHE_BYTES;
/// Maximum cached sort orders per table.
const MAX_CACHED_SORTS: usize = 4;
/// Share of filled cells in a column that must parse as numbers for numeric alignment.
const NUMERIC_SHARE: f64 = 0.9;

fn io_err(e: impl std::fmt::Display) -> CmdError {
    CmdError::Io(e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TableRow {
    /// 1-based row number in the file (body rows start at 1; header is 0).
    pub index: usize,
    pub cells: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TableMeta {
    pub headers: Vec<String>,
    pub columns: usize,
    /// Number of body rows (excluding the header).
    pub total_rows: usize,
    pub numeric: Vec<bool>,
    pub widths: Vec<u32>,
    pub editable: bool,
    pub initial: Vec<TableRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TableWindow {
    pub offset: usize,
    pub rows: Vec<TableRow>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub enum CsvEdit {
    SetCell {
        row: usize,
        col: usize,
        value: String,
    },
    ClearRange {
        rows: Vec<usize>,
        #[serde(rename = "colStart")]
        col_start: usize,
        #[serde(rename = "colEnd")]
        col_end: usize,
    },
    InsertRow {
        row: usize,
    },
    DeleteRow {
        row: usize,
    },
    InsertColumn {
        col: usize,
    },
    DeleteColumn {
        col: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FileStamp {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    fn of(path: &Path) -> CmdResult<Self> {
        let meta = fs::metadata(path).map_err(io_err)?;
        Ok(Self {
            path: path.to_path_buf(),
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SortKey {
    column: usize,
    descending: bool,
}

#[derive(Clone)]
enum TableData {
    Parquet(Arc<ParquetCache>),
    Csv(Arc<CsvCache>),
}

impl TableData {
    fn estimated_bytes(&self) -> usize {
        match self {
            TableData::Csv(csv) => {
                csv.bytes.len() + csv.rows.len() * std::mem::size_of::<(usize, usize)>()
            }
            TableData::Parquet(pq) => {
                (pq.row_group_starts.len() * std::mem::size_of::<usize>() * 2)
                    .saturating_add(pq.rg_cache_bytes.load(Ordering::Relaxed))
            }
        }
    }

    fn shape(&self) -> &TableShape {
        match self {
            TableData::Parquet(pq) => &pq.shape,
            TableData::Csv(csv) => &csv.shape,
        }
    }
}

struct CachedTable {
    data: TableData,
    sorts: LruCache<SortKey, Arc<stats::ComputedSort>>,
}

impl CachedTable {
    fn estimated_bytes(&self) -> usize {
        let sort_bytes: usize = self.sorts.values().map(|v| v.estimated_bytes()).sum();
        self.data.estimated_bytes().saturating_add(sort_bytes)
    }
}

struct TableEntry {
    bytes: AtomicUsize,
    inner: Mutex<CachedTable>,
}

impl TableEntry {
    fn refresh_bytes(&self, cached: &CachedTable) {
        self.bytes
            .store(cached.estimated_bytes(), Ordering::Relaxed);
    }
}

/// LRU cache of open Parquet and CSV tables.
pub struct Tables {
    inner: Mutex<LruCache<PathBuf, (FileStamp, Arc<TableEntry>)>>,
}

impl Default for Tables {
    fn default() -> Self {
        Self {
            inner: Mutex::new(LruCache::new(MAX_CACHED_TABLES, MAX_CACHED_BYTES)),
        }
    }
}

impl Tables {
    fn get_or_open(&self, path: &Path) -> CmdResult<Arc<TableEntry>> {
        let stamp = FileStamp::of(path)?;
        {
            let mut inner = self.inner.lock();
            if let Some((cached_stamp, entry)) = inner.get(path)
                && *cached_stamp == stamp
            {
                return Ok(Arc::clone(entry));
            }
            inner.remove(path);
        }

        let data = if is_parquet(path) {
            TableData::Parquet(Arc::new(open_parquet(path)?))
        } else {
            TableData::Csv(Arc::new(open_csv(path)?))
        };

        let new_bytes = data.estimated_bytes();
        let entry = Arc::new(TableEntry {
            bytes: AtomicUsize::new(new_bytes),
            inner: Mutex::new(CachedTable {
                data,
                sorts: LruCache::new(MAX_CACHED_SORTS, usize::MAX),
            }),
        });

        let mut inner = self.inner.lock();
        inner.insert_with_budget(path.to_path_buf(), (stamp, Arc::clone(&entry)), new_bytes);
        Ok(entry)
    }

    pub fn clear(&self) {
        self.inner.lock().clear();
    }

    pub fn open(&self, path: &Path) -> CmdResult<TableMeta> {
        let entry = self.get_or_open(path)?;
        let data = { entry.inner.lock().data.clone() };
        Ok(meta_of(&data))
    }

    fn read_ordered(
        entry: &TableEntry,
        offset: usize,
        limit: usize,
        sort_col: Option<usize>,
        descending: bool,
        refresh_parquet: bool,
    ) -> CmdResult<(TableData, Vec<TableRow>)> {
        let (data, cached_sort, opposite_sort) = {
            let mut guard = entry.inner.lock();
            let sort = sort_col
                .and_then(|column| guard.sorts.get(&SortKey { column, descending }).cloned());
            let opposite = if sort.is_none() {
                sort_col.and_then(|column| {
                    guard
                        .sorts
                        .get(&SortKey {
                            column,
                            descending: !descending,
                        })
                        .cloned()
                })
            } else {
                None
            };
            (guard.data.clone(), sort, opposite)
        };
        let rows = match sort_col {
            None => read_unsorted(&data, offset, limit)?,
            Some(col) => {
                let order = match cached_sort {
                    Some(order) => order,
                    None => {
                        let computed = if let Some(opp) = opposite_sort {
                            Arc::new(opp.reversed())
                        } else {
                            Arc::new(compute_sort(&data, col, descending)?)
                        };
                        let mut guard = entry.inner.lock();
                        if same_backing(&guard.data, &data) {
                            guard.sorts.insert_with_budget(
                                SortKey {
                                    column: col,
                                    descending,
                                },
                                Arc::clone(&computed),
                                0,
                            );
                            entry.refresh_bytes(&guard);
                        }
                        computed
                    }
                };
                let end = offset.saturating_add(limit).min(order.order.len());
                if offset >= end {
                    Vec::new()
                } else {
                    read_indices(&data, &order.order[offset..end])?
                }
            }
        };
        if refresh_parquet && matches!(data, TableData::Parquet(_)) {
            entry.refresh_bytes(&entry.inner.lock());
        }
        Ok((data, rows))
    }

    fn enforce_global_budget(&self, keep: &Path) {
        let keep_buf = keep.to_path_buf();
        self.inner
            .lock()
            .enforce_budget(|(_, e)| e.bytes.load(Ordering::Relaxed), Some(&keep_buf));
    }

    pub fn window(
        &self,
        path: &Path,
        offset: usize,
        limit: usize,
        sort_col: Option<usize>,
        descending: bool,
    ) -> CmdResult<TableWindow> {
        let entry = self.get_or_open(path)?;
        let (_, rows) = Self::read_ordered(&entry, offset, limit, sort_col, descending, true)?;
        self.enforce_global_budget(path);
        Ok(TableWindow { offset, rows })
    }

    /// Format a rectangular selection as TSV for clipboard copy.
    /// `row_start` / `row_end` are inclusive in the displayed order (`-1` is the header).
    #[allow(clippy::too_many_arguments)]
    pub fn copy_range(
        &self,
        path: &Path,
        row_start: i64,
        row_end: i64,
        col_start: usize,
        col_end: usize,
        sort_col: Option<usize>,
        descending: bool,
    ) -> CmdResult<String> {
        let entry = self.get_or_open(path)?;
        let mut lines = Vec::new();
        if row_end >= 0 {
            let start = row_start.max(0) as usize;
            let count = (row_end as usize).saturating_sub(start).saturating_add(1);
            let (data, body_rows) =
                Self::read_ordered(&entry, start, count, sort_col, descending, false)?;
            if row_start <= -1 {
                lines.push(format_tsv_row(&data.shape().headers, col_start, col_end));
            }
            for r in body_rows {
                lines.push(format_tsv_row(&r.cells, col_start, col_end));
            }
        } else if row_start <= -1 && row_end >= -1 {
            let data = entry.inner.lock().data.clone();
            lines.push(format_tsv_row(&data.shape().headers, col_start, col_end));
        }
        Ok(lines.join("\n"))
    }

    pub fn edit_csv(&self, path: &Path, edit: CsvEdit) -> CmdResult<TableMeta> {
        let entry = self.get_or_open(path)?;
        let mut guard = entry.inner.lock();
        let TableData::Csv(csv_arc) = &guard.data else {
            return Err(CmdError::InvalidPath(
                "Parquet files are read-only".to_string(),
            ));
        };
        let (updated, set_cell_delta) = apply_csv_edit(csv_arc, &edit);
        write_atomic(path, &updated)?;
        let stamp = FileStamp::of(path)?;
        let next_csv = match (&edit, set_cell_delta) {
            (CsvEdit::SetCell { row, col, .. }, Some(delta)) => {
                let mut next = csv_arc.with_bytes(updated, csv_arc.rows.clone());
                update_csv_after_set_cell(&mut next, *row, delta, *row <= SAMPLE_ROWS);
                guard.sorts.retain(|key, _| key.column != *col);
                next
            }
            (
                CsvEdit::ClearRange {
                    rows,
                    col_start,
                    col_end,
                },
                _,
            ) => {
                let touches_sample = rows.iter().any(|&r| r <= SAMPLE_ROWS);
                let new_rows = index_csv_rows(&updated, csv_arc.delimiter);
                let mut next = csv_arc.with_bytes(updated, new_rows);
                if touches_sample {
                    refresh_csv_shape(&mut next);
                }
                guard
                    .sorts
                    .retain(|key, _| key.column < *col_start || key.column > *col_end);
                next
            }
            _ => {
                let new_rows = index_csv_rows(&updated, csv_arc.delimiter);
                let mut next = csv_arc.with_bytes(updated, new_rows);
                refresh_csv_shape(&mut next);
                guard.sorts.clear();
                next
            }
        };
        guard.data = TableData::Csv(Arc::new(next_csv));
        entry.refresh_bytes(&guard);
        let meta = meta_of(&guard.data);
        drop(guard);

        let mut inner = self.inner.lock();
        if let Some((cached_stamp, cached_entry)) = inner.get_mut(path)
            && Arc::ptr_eq(cached_entry, &entry)
        {
            *cached_stamp = stamp;
        }
        Ok(meta)
    }
}

fn same_backing(a: &TableData, b: &TableData) -> bool {
    match (a, b) {
        (TableData::Parquet(pa), TableData::Parquet(pb)) => Arc::ptr_eq(pa, pb),
        (TableData::Csv(ca), TableData::Csv(cb)) => Arc::ptr_eq(ca, cb),
        _ => false,
    }
}

fn meta_of(data: &TableData) -> TableMeta {
    let (total_rows, editable, initial) = match data {
        TableData::Parquet(pq) => (pq.total_rows, false, pq.initial.clone()),
        TableData::Csv(csv) => {
            let total_rows = csv.rows.len().saturating_sub(1);
            let initial = read_csv_unsorted(csv, 0, INITIAL_WINDOW.min(total_rows));
            (total_rows, true, initial)
        }
    };
    let TableShape {
        headers,
        columns,
        numeric,
        widths,
    } = data.shape().clone();
    TableMeta {
        headers,
        columns,
        total_rows,
        numeric,
        widths,
        editable,
        initial,
    }
}

fn read_unsorted(data: &TableData, offset: usize, limit: usize) -> CmdResult<Vec<TableRow>> {
    match data {
        TableData::Parquet(pq) => read_parquet_unsorted(pq, offset, limit),
        TableData::Csv(csv) => Ok(read_csv_unsorted(csv, offset, limit)),
    }
}

fn compute_sort(data: &TableData, col: usize, descending: bool) -> CmdResult<stats::ComputedSort> {
    match data {
        TableData::Parquet(pq) => compute_parquet_sort(pq, col, descending),
        TableData::Csv(csv) => Ok(compute_csv_sort(csv, col, descending)),
    }
}

fn read_indices(data: &TableData, indices: &[usize]) -> CmdResult<Vec<TableRow>> {
    match data {
        TableData::Parquet(pq) => read_parquet_indices(pq, indices),
        TableData::Csv(csv) => Ok(read_csv_indices(csv, indices)),
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    orchid_api::fs::write_whole(path, bytes).map_err(io_err)
}

fn is_parquet(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("parquet"))
}

fn format_tsv_row(cells: &[String], col_start: usize, col_end: usize) -> String {
    let mut out = String::new();
    for c in col_start..=col_end {
        if c > col_start {
            out.push('\t');
        }
        let val = cells.get(c).map(String::as_str).unwrap_or("");
        if val.contains(['\t', '\n', '\r', '"']) {
            out.push('"');
            out.push_str(&val.replace('"', "\"\""));
            out.push('"');
        } else {
            out.push_str(val);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::sort_indices_full;

    #[test]
    fn reads_cities_parquet_fixture() {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../app/src/lib/table/fixtures/cities.parquet");
        let tables = Tables::default();
        let meta = tables.open(&fixture).unwrap();
        assert_eq!(
            meta.headers,
            vec!["city", "population", "area", "founded", "coastal"]
        );
        assert_eq!(meta.total_rows, 3);
        assert!(!meta.editable);
        assert_eq!(meta.numeric, vec![false, true, true, false, false]);
        assert_eq!(
            meta.initial
                .iter()
                .map(|r| r.cells.clone())
                .collect::<Vec<_>>(),
            vec![
                vec!["Oslo", "709000", "454", "1048-01-01", "true"],
                vec!["Bergen", "291000", "465.3", "1070-01-01", ""],
                vec!["Tromsø", "77000", "2521", "1794-01-01", "false"],
            ]
        );

        let asc = tables.window(&fixture, 0, 10, Some(1), false).unwrap();
        assert_eq!(
            asc.rows
                .iter()
                .map(|r| r.cells[0].as_str())
                .collect::<Vec<_>>(),
            vec!["Tromsø", "Bergen", "Oslo"]
        );
        let desc = tables.window(&fixture, 0, 10, Some(1), true).unwrap();
        assert_eq!(
            desc.rows
                .iter()
                .map(|r| r.cells[0].as_str())
                .collect::<Vec<_>>(),
            vec!["Oslo", "Bergen", "Tromsø"]
        );

        let tsv = tables
            .copy_range(&fixture, -1, 1, 0, 1, Some(1), false)
            .unwrap();
        assert_eq!(tsv, "city\tpopulation\nTromsø\t77000\nBergen\t291000");
    }

    #[test]
    fn csv_open_sort_and_byte_preserving_edits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data.csv");
        fs::write(&file, "name,score\n\"Alice\",10\nBob,2\nCara,100\n").unwrap();

        let tables = Tables::default();
        let meta = tables.open(&file).unwrap();
        assert_eq!(meta.headers, vec!["name", "score"]);
        assert_eq!(meta.total_rows, 3);
        assert!(meta.editable);
        assert_eq!(meta.numeric, vec![false, true]);

        let win = tables.window(&file, 0, 10, Some(1), false).unwrap();
        assert_eq!(
            win.rows
                .iter()
                .map(|r| (r.index, r.cells[0].as_str()))
                .collect::<Vec<_>>(),
            vec![(2, "Bob"), (1, "Alice"), (3, "Cara")]
        );

        // Byte-preserving cell edit: untouched `"Alice"` stays quoted!
        tables
            .edit_csv(
                &file,
                CsvEdit::SetCell {
                    row: 2,
                    col: 1,
                    value: "25".to_string(),
                },
            )
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,score\n\"Alice\",10\nBob,25\nCara,100\n"
        );

        tables
            .edit_csv(&file, CsvEdit::InsertRow { row: 2 })
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,score\n\"Alice\",10\n,\nBob,25\nCara,100\n"
        );
        tables
            .edit_csv(&file, CsvEdit::DeleteRow { row: 2 })
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,score\n\"Alice\",10\nBob,25\nCara,100\n"
        );

        tables
            .edit_csv(&file, CsvEdit::InsertColumn { col: 1 })
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,,score\n\"Alice\",,10\nBob,,25\nCara,,100\n"
        );
        tables
            .edit_csv(
                &file,
                CsvEdit::ClearRange {
                    rows: vec![1, 3],
                    col_start: 2,
                    col_end: 2,
                },
            )
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,,score\n\"Alice\",,\nBob,,25\nCara,,\n"
        );
        tables
            .edit_csv(&file, CsvEdit::DeleteColumn { col: 1 })
            .unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "name,score\n\"Alice\",\nBob,25\nCara,\n"
        );
    }

    #[test]
    fn csv_reads_quotes_line_breaks_and_the_files_own_separator() {
        let dir = tempfile::tempdir().unwrap();
        let tables = Tables::default();
        for (name, text, headers, row) in [
            (
                "quotes.csv",
                "a,\"b,c\",\"say \"\"hi\"\"\"\r\n1,\"two\nlines\",3\r\n",
                ["a", "b,c", "say \"hi\""],
                ["1", "two\nlines", "3"],
            ),
            (
                "tabs.tsv",
                "a,b\tc\td\n1\t2\t3\n",
                ["a,b", "c", "d"],
                ["1", "2", "3"],
            ),
            (
                "semis.csv",
                "a;b;c\n1;2;3\n",
                ["a", "b", "c"],
                ["1", "2", "3"],
            ),
            (
                "quoted.csv",
                "\"a;b;x;y\",c,d\n1,2,3\n",
                ["a;b;x;y", "c", "d"],
                ["1", "2", "3"],
            ),
        ] {
            let file = dir.path().join(name);
            fs::write(&file, text).unwrap();
            let meta = tables.open(&file).unwrap();
            assert_eq!(meta.headers, headers, "{name}");
            assert_eq!(meta.total_rows, 1, "{name}");
            assert_eq!(meta.initial[0].cells, row, "{name}");
        }
    }

    #[test]
    fn csv_edits_quote_pad_and_keep_the_files_line_endings() {
        let set = |row, col, value: &str| CsvEdit::SetCell {
            row,
            col,
            value: value.to_string(),
        };
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data.csv");
        let quoted = "name,  note\n\"Ann\",x\n";
        let crlf = "a,b\r\n1,2\r\n3,4";
        for (text, edit, want) in [
            (quoted, set(1, 1, "a, b"), "name,  note\n\"Ann\",\"a, b\"\n"),
            (quoted, set(1, 3, "z"), "name,  note\n\"Ann\",x,,z\n"),
            (quoted, set(3, 1, "new"), "name,  note\n\"Ann\",x\n\n,new\n"),
            ("a,b", set(1, 0, "c"), "a,b\nc\n"),
            (
                crlf,
                CsvEdit::InsertRow { row: 1 },
                "a,b\r\n,\r\n1,2\r\n3,4",
            ),
            (
                crlf,
                CsvEdit::InsertRow { row: 3 },
                "a,b\r\n1,2\r\n3,4\r\n,\r\n",
            ),
            (crlf, CsvEdit::DeleteRow { row: 2 }, "a,b\r\n1,2"),
            (
                crlf,
                CsvEdit::InsertColumn { col: 2 },
                "a,b,\r\n1,2,\r\n3,4,",
            ),
            (crlf, CsvEdit::DeleteColumn { col: 1 }, "a\r\n1\r\n3"),
            (
                "a,b,c\nx\ny,z",
                CsvEdit::DeleteColumn { col: 1 },
                "a,c\nx\ny",
            ),
        ] {
            fs::write(&file, text).unwrap();
            // A new cache each time: rewrites this quick can share a timestamp.
            Tables::default().edit_csv(&file, edit).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), want, "{text:?}");
        }
    }

    #[test]
    fn text_sort_handles_case_unicode_natural_numbers_and_blanks() {
        // Pure text (no digits): case-insensitive, Unicode, blanks last, stable ties.
        let words = vec!["élan", "", "apple", "Apple", "banana", "  ", "Äpfel"];
        assert_eq!(
            sort_indices_full(&words, false).order,
            vec![2, 3, 4, 6, 0, 1, 5]
        );
        assert_eq!(
            sort_indices_full(&words, true).order,
            vec![0, 6, 4, 2, 3, 1, 5]
        );

        // Natural number sorting with leading zeros and blanks last.
        let mixed = vec!["lesson 10", "Lesson 2", "", "lesson 02", "lesson 1"];
        assert_eq!(sort_indices_full(&mixed, false).order, vec![4, 1, 3, 0, 2]);
        assert_eq!(sort_indices_full(&mixed, true).order, vec![0, 1, 3, 4, 2]);
    }
}
