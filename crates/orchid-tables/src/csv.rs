//! Byte-offset indexed CSV/TSV reader, sorter, and byte-preserving editor.

use std::borrow::Cow;
use std::fs;
use std::path::Path;

use orchid_api::CmdResult;

use crate::stats::TableShape;
use crate::{CsvEdit, SAMPLE_ROWS, TableRow, io_err};

#[derive(Clone)]
pub(crate) struct CsvCache {
    pub(crate) bytes: Vec<u8>,
    pub(crate) delimiter: u8,
    eol: &'static str,
    /// `(start, end)` byte offsets for every row in the file (row 0 is header).
    pub(crate) rows: Vec<(usize, usize)>,
    pub(crate) shape: TableShape,
}

impl CsvCache {
    /// Clone small metadata fields while replacing `bytes` and `rows` without copying the old file buffer.
    pub(crate) fn with_bytes(&self, bytes: Vec<u8>, rows: Vec<(usize, usize)>) -> Self {
        Self {
            bytes,
            delimiter: self.delimiter,
            eol: self.eol,
            rows,
            shape: self.shape.clone(),
        }
    }
}

fn detect_delimiter(path: &Path, bytes: &[u8]) -> u8 {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("tsv"))
    {
        return b'\t';
    }
    // Scan the first line outside quotes, matching `delimiterFor` in csv.ts.
    let mut end = 0;
    while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
        end += 1;
    }
    let mut in_quotes = false;
    let (mut commas, mut semis, mut tabs) = (0usize, 0usize, 0usize);
    for &b in &bytes[..end] {
        if b == b'"' {
            in_quotes = !in_quotes;
        } else if !in_quotes {
            match b {
                b',' => commas += 1,
                b';' => semis += 1,
                b'\t' => tabs += 1,
                _ => {}
            }
        }
    }
    let mut best = b',';
    let mut best_count = commas;
    if semis > best_count {
        best = b';';
        best_count = semis;
    }
    if tabs > best_count {
        best = b'\t';
    }
    best
}

fn detect_eol(bytes: &[u8]) -> &'static str {
    if let Some(pos) = memchr::memchr(b'\n', bytes)
        && pos > 0
        && bytes[pos - 1] == b'\r'
    {
        "\r\n"
    } else {
        "\n"
    }
}

/// Scan the file once to record `(start, end)` byte offsets for every row.
pub(crate) fn index_csv_rows(bytes: &[u8], delimiter: u8) -> Vec<(usize, usize)> {
    let len = bytes.len();
    let mut rows = Vec::with_capacity((len / 64).min(1_048_576));
    let mut i = 0;
    while i < len {
        let row_start = i;
        while i < len {
            match memchr::memchr3(b'"', b'\n', b'\r', &bytes[i..]) {
                Some(rel) => {
                    i += rel;
                    if bytes[i] != b'"' {
                        break;
                    }
                    if i == row_start || bytes[i - 1] == delimiter {
                        i += 1;
                        while i < len {
                            match memchr::memchr(b'"', &bytes[i..]) {
                                Some(qrel) => {
                                    i += qrel + 1;
                                    if i < len && bytes[i] == b'"' {
                                        i += 1;
                                    } else {
                                        break;
                                    }
                                }
                                None => {
                                    i = len;
                                    break;
                                }
                            }
                        }
                        if i < len {
                            match memchr::memchr3(delimiter, b'\n', b'\r', &bytes[i..]) {
                                Some(drel) => i += drel,
                                None => i = len,
                            }
                        }
                        if i < len && bytes[i] == delimiter {
                            i += 1;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                None => {
                    i = len;
                    break;
                }
            }
        }
        let row_end = i;
        if i < len && bytes[i] == b'\r' {
            i += 1;
        }
        if i < len && bytes[i] == b'\n' {
            i += 1;
        }
        rows.push((row_start, row_end));
    }
    rows
}

struct CsvCellSpan {
    value: String,
    from: usize,
    to: usize,
}

/// Scan a quoted cell starting right after the opening `"`, returning the decoded
/// value (zero-copy when there are no `""` escapes or trailing bytes) and end offset.
fn read_quoted_cell(
    bytes: &[u8],
    start_after_quote: usize,
    row_end: usize,
    delimiter: u8,
) -> (Cow<'_, str>, usize) {
    let mut i = start_after_quote;
    let mut has_escape = false;
    let mut close_end = row_end;
    while i < row_end {
        match memchr::memchr(b'"', &bytes[i..row_end]) {
            Some(rel) => {
                let q = i + rel;
                if q + 1 < row_end && bytes[q + 1] == b'"' {
                    has_escape = true;
                    i = q + 2;
                } else {
                    close_end = q;
                    i = q + 1;
                    break;
                }
            }
            None => {
                i = row_end;
                break;
            }
        }
    }
    let tail_start = i;
    if i < row_end {
        match memchr::memchr(delimiter, &bytes[i..row_end]) {
            Some(rel) => i += rel,
            None => i = row_end,
        }
    }
    if !has_escape && tail_start == i {
        return (
            String::from_utf8_lossy(&bytes[start_after_quote..close_end]),
            i,
        );
    }
    let mut buf = Vec::with_capacity(i - start_after_quote);
    let mut cur = start_after_quote;
    while cur < close_end {
        match memchr::memchr(b'"', &bytes[cur..close_end]) {
            Some(rel) => {
                buf.extend_from_slice(&bytes[cur..cur + rel]);
                buf.push(b'"');
                cur += rel + 2;
            }
            None => {
                buf.extend_from_slice(&bytes[cur..close_end]);
                break;
            }
        }
    }
    if tail_start < i {
        buf.extend_from_slice(&bytes[tail_start..i]);
    }
    (Cow::Owned(String::from_utf8_lossy(&buf).into_owned()), i)
}

/// Skip over one cell starting at `i`, returning the byte offset of the delimiter or `row_end`.
#[inline]
fn skip_csv_cell(bytes: &[u8], mut i: usize, row_end: usize, delimiter: u8) -> usize {
    if i < row_end && bytes[i] == b'"' {
        i += 1;
        while i < row_end {
            match memchr::memchr(b'"', &bytes[i..row_end]) {
                Some(rel) => {
                    i += rel + 1;
                    if i < row_end && bytes[i] == b'"' {
                        i += 1;
                    } else {
                        break;
                    }
                }
                None => return row_end,
            }
        }
    }
    if i < row_end {
        match memchr::memchr(delimiter, &bytes[i..row_end]) {
            Some(rel) => i + rel,
            None => row_end,
        }
    } else {
        row_end
    }
}

enum ColByteSpan {
    Found {
        from: usize,
        to: usize,
        prev_to: Option<usize>,
        next_from: Option<usize>,
        total_cols: usize,
    },
    Missing {
        col_count: usize,
    },
}

/// Zero-allocation lookup of column `target_col`'s byte span within a row.
fn csv_col_byte_span(
    bytes: &[u8],
    row_start: usize,
    row_end: usize,
    delimiter: u8,
    target_col: usize,
) -> ColByteSpan {
    let mut i = row_start;
    let mut c = 0usize;
    let mut prev_to = None;
    loop {
        let from = i;
        let to = skip_csv_cell(bytes, i, row_end, delimiter);
        if c == target_col {
            let has_next = to < row_end && bytes[to] == delimiter;
            let next_from = has_next.then_some(to + 1);
            let total_cols = c + 1 + usize::from(has_next);
            return ColByteSpan::Found {
                from,
                to,
                prev_to,
                next_from,
                total_cols,
            };
        }
        if to < row_end && bytes[to] == delimiter {
            prev_to = Some(to);
            i = to + 1;
            c += 1;
        } else {
            return ColByteSpan::Missing { col_count: c + 1 };
        }
    }
}

fn parse_csv_row_spans(
    bytes: &[u8],
    row_start: usize,
    row_end: usize,
    delimiter: u8,
) -> Vec<CsvCellSpan> {
    let mut cells = Vec::new();
    let mut i = row_start;
    loop {
        let from = i;
        if i < row_end && bytes[i] == b'"' {
            let (val, end) = read_quoted_cell(bytes, i + 1, row_end, delimiter);
            i = end;
            cells.push(CsvCellSpan {
                value: val.into_owned(),
                from,
                to: i,
            });
        } else {
            i = match memchr::memchr(delimiter, &bytes[from..row_end]) {
                Some(rel) => from + rel,
                None => row_end,
            };
            cells.push(CsvCellSpan {
                value: String::from_utf8_lossy(&bytes[from..i]).into_owned(),
                from,
                to: i,
            });
        }
        if i < row_end && bytes[i] == delimiter {
            i += 1;
        } else {
            break;
        }
    }
    cells
}

fn parse_csv_row_values(
    bytes: &[u8],
    row_start: usize,
    row_end: usize,
    delimiter: u8,
) -> Vec<String> {
    parse_csv_row_spans(bytes, row_start, row_end, delimiter)
        .into_iter()
        .map(|c| c.value)
        .collect()
}

fn parse_csv_cell_at(
    bytes: &[u8],
    row_start: usize,
    row_end: usize,
    delimiter: u8,
    col: usize,
) -> Cow<'_, str> {
    let mut i = row_start;
    let mut c = 0;
    loop {
        if c == col {
            if i < row_end && bytes[i] == b'"' {
                return read_quoted_cell(bytes, i + 1, row_end, delimiter).0;
            }
            let end = match memchr::memchr(delimiter, &bytes[i..row_end]) {
                Some(rel) => i + rel,
                None => row_end,
            };
            return String::from_utf8_lossy(&bytes[i..end]);
        }
        i = skip_csv_cell(bytes, i, row_end, delimiter);
        if i < row_end && bytes[i] == delimiter {
            i += 1;
            c += 1;
        } else {
            return Cow::Borrowed("");
        }
    }
}

pub(crate) fn open_csv(path: &Path) -> CmdResult<CsvCache> {
    let bytes = fs::read(path).map_err(io_err)?;
    let delimiter = detect_delimiter(path, &bytes);
    let eol = detect_eol(&bytes);
    let rows = index_csv_rows(&bytes, delimiter);

    let shape = csv_shape(&bytes, &rows, delimiter);
    Ok(CsvCache {
        bytes,
        delimiter,
        eol,
        rows,
        shape,
    })
}

fn csv_shape(bytes: &[u8], rows: &[(usize, usize)], delimiter: u8) -> TableShape {
    let mut rows = rows
        .iter()
        .map(|&(s, e)| parse_csv_row_values(bytes, s, e, delimiter));
    let headers = rows.next().unwrap_or_default();
    let sample: Vec<_> = rows.take(SAMPLE_ROWS).collect();
    TableShape::of(headers, &sample)
}

pub(crate) fn read_csv_unsorted(csv: &CsvCache, offset: usize, limit: usize) -> Vec<TableRow> {
    let body_count = csv.rows.len().saturating_sub(1);
    if limit == 0 || offset >= body_count {
        return Vec::new();
    }
    let end = offset.saturating_add(limit).min(body_count);
    (offset..end)
        .map(|i| {
            let (s, e) = csv.rows[i + 1];
            TableRow {
                index: i + 1,
                cells: parse_csv_row_values(&csv.bytes, s, e, csv.delimiter),
            }
        })
        .collect()
}

pub(crate) fn compute_csv_sort(
    csv: &CsvCache,
    col: usize,
    descending: bool,
) -> crate::stats::ComputedSort {
    use rayon::prelude::*;
    let body = csv.rows.get(1..).unwrap_or(&[]);
    let values: Vec<_> = if body.len() >= 16_384 {
        body.par_iter()
            .map(|&(s, e)| parse_csv_cell_at(&csv.bytes, s, e, csv.delimiter, col))
            .collect()
    } else {
        body.iter()
            .map(|&(s, e)| parse_csv_cell_at(&csv.bytes, s, e, csv.delimiter, col))
            .collect()
    };
    crate::stats::sort_indices_full(&values, descending)
}

pub(crate) fn read_csv_indices(csv: &CsvCache, indices: &[usize]) -> Vec<TableRow> {
    indices
        .iter()
        .filter_map(|&idx| {
            let &(s, e) = csv.rows.get(idx + 1)?;
            Some(TableRow {
                index: idx + 1,
                cells: parse_csv_row_values(&csv.bytes, s, e, csv.delimiter),
            })
        })
        .collect()
}

fn quote_csv(value: &str, delimiter: u8) -> String {
    let delim_char = delimiter as char;
    if value.contains(delim_char) || value.contains(['"', '\r', '\n']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn apply_splices(bytes: &[u8], mut splices: Vec<(usize, usize, String)>) -> Vec<u8> {
    if splices.is_empty() {
        return bytes.to_vec();
    }
    splices.sort_by_key(|&(from, _, _)| from);
    let mut out = Vec::with_capacity(bytes.len());
    let mut pos = 0;
    for (from, to, insert) in splices {
        if from > pos {
            out.extend_from_slice(&bytes[pos..from]);
        }
        out.extend_from_slice(insert.as_bytes());
        pos = to;
    }
    if pos < bytes.len() {
        out.extend_from_slice(&bytes[pos..]);
    }
    out
}

fn shifted(offset: usize, delta: isize) -> usize {
    offset
        .checked_add_signed(delta)
        .expect("a row offset stays within the file")
}

/// Refresh the shape from the rows the first open samples.
pub(crate) fn refresh_csv_shape(csv: &mut CsvCache) {
    csv.shape = csv_shape(&csv.bytes, &csv.rows, csv.delimiter);
}

/// Update the row index for the single splice a `SetCell` edit makes on an
/// existing row. Rows before it keep their offsets; its end moves by `delta`
/// and every later row shifts by `delta`.
pub(crate) fn update_csv_after_set_cell(
    csv: &mut CsvCache,
    row: usize,
    delta: isize,
    refresh_shape: bool,
) {
    csv.rows[row].1 = shifted(csv.rows[row].1, delta);
    for after in row + 1..csv.rows.len() {
        csv.rows[after].0 = shifted(csv.rows[after].0, delta);
        csv.rows[after].1 = shifted(csv.rows[after].1, delta);
    }
    if refresh_shape {
        refresh_csv_shape(csv);
    }
}

/// Returns the updated CSV bytes and, for a `SetCell` on an existing row, the
/// signed byte delta applied to that row so callers can shift offsets in place.
pub(crate) fn apply_csv_edit(csv: &CsvCache, edit: &CsvEdit) -> (Vec<u8>, Option<isize>) {
    let delim = csv.delimiter as char;
    match edit {
        CsvEdit::SetCell { row, col, value } => {
            let (row, col) = (*row, *col);
            let cell = quote_csv(value, csv.delimiter);
            let Some(&(row_start, row_end)) = csv.rows.get(row) else {
                let mut out = csv.bytes.clone();
                if !out.is_empty() && !out.ends_with(b"\n") {
                    out.extend_from_slice(csv.eol.as_bytes());
                }
                for _ in csv.rows.len()..row {
                    out.extend_from_slice(csv.eol.as_bytes());
                }
                for _ in 0..col {
                    out.push(csv.delimiter);
                }
                out.extend_from_slice(cell.as_bytes());
                out.extend_from_slice(csv.eol.as_bytes());
                return (out, None);
            };
            let spans = parse_csv_row_spans(&csv.bytes, row_start, row_end, csv.delimiter);
            if let Some(span) = spans.get(col) {
                let delta = cell.len() as isize - (span.to - span.from) as isize;
                (
                    apply_splices(&csv.bytes, vec![(span.from, span.to, cell)]),
                    Some(delta),
                )
            } else {
                let pad_len = col - spans.len() + 1;
                let pad: String = std::iter::repeat_n(delim, pad_len).collect();
                let delta = (pad.len() + cell.len()) as isize;
                (
                    apply_splices(&csv.bytes, vec![(row_end, row_end, format!("{pad}{cell}"))]),
                    Some(delta),
                )
            }
        }
        CsvEdit::ClearRange {
            rows,
            col_start,
            col_end,
        } => {
            if *col_start > *col_end {
                return (csv.bytes.clone(), None);
            }
            let mut splices = Vec::new();
            for &row in rows {
                let Some(&(row_start, row_end)) = csv.rows.get(row) else {
                    continue;
                };
                let mut i = row_start;
                let mut c = 0usize;
                while c <= *col_end {
                    let from = i;
                    let to = skip_csv_cell(&csv.bytes, i, row_end, csv.delimiter);
                    if c >= *col_start && to > from {
                        splices.push((from, to, String::new()));
                    }
                    if to < row_end && csv.bytes[to] == csv.delimiter {
                        i = to + 1;
                        c += 1;
                    } else {
                        break;
                    }
                }
            }
            (apply_splices(&csv.bytes, splices), None)
        }
        CsvEdit::InsertRow { row } => {
            let row = *row;
            let blank: String =
                std::iter::repeat_n(delim, csv.shape.columns.saturating_sub(1)).collect();
            let out = if let Some(&(row_start, _)) = csv.rows.get(row) {
                apply_splices(
                    &csv.bytes,
                    vec![(row_start, row_start, format!("{blank}{}", csv.eol))],
                )
            } else {
                let mut out = csv.bytes.clone();
                if !out.is_empty() && !out.ends_with(b"\n") {
                    out.extend_from_slice(csv.eol.as_bytes());
                }
                out.extend_from_slice(blank.as_bytes());
                out.extend_from_slice(csv.eol.as_bytes());
                out
            };
            (out, None)
        }
        CsvEdit::DeleteRow { row } => {
            let row = *row;
            let Some(&(row_start, row_end)) = csv.rows.get(row) else {
                return (csv.bytes.clone(), None);
            };
            let out = if let Some(&(next_start, _)) = csv.rows.get(row + 1) {
                apply_splices(&csv.bytes, vec![(row_start, next_start, String::new())])
            } else if row > 0 {
                let prev_end = csv.rows[row - 1].1;
                apply_splices(&csv.bytes, vec![(prev_end, row_end, String::new())])
            } else {
                apply_splices(
                    &csv.bytes,
                    vec![(row_start, csv.bytes.len(), String::new())],
                )
            };
            (out, None)
        }
        CsvEdit::InsertColumn { col } => {
            let col = *col;
            let mut splices = Vec::with_capacity(csv.rows.len());
            for &(s, e) in &csv.rows {
                match csv_col_byte_span(&csv.bytes, s, e, csv.delimiter, col) {
                    ColByteSpan::Found { from, .. } => {
                        splices.push((from, from, delim.to_string()));
                    }
                    ColByteSpan::Missing { col_count } => {
                        let pad: String = std::iter::repeat_n(delim, col - col_count + 1).collect();
                        splices.push((e, e, pad));
                    }
                }
            }
            (apply_splices(&csv.bytes, splices), None)
        }
        CsvEdit::DeleteColumn { col } => {
            let col = *col;
            let mut splices = Vec::with_capacity(csv.rows.len());
            for &(s, e) in &csv.rows {
                match csv_col_byte_span(&csv.bytes, s, e, csv.delimiter, col) {
                    ColByteSpan::Found {
                        from,
                        to,
                        prev_to,
                        next_from,
                        total_cols,
                    } => {
                        if total_cols == 1 {
                            splices.push((from, to, String::new()));
                        } else if let Some(nf) = next_from {
                            splices.push((from, nf, String::new()));
                        } else if let Some(pt) = prev_to {
                            splices.push((pt, to, String::new()));
                        }
                    }
                    ColByteSpan::Missing { .. } => {}
                }
            }
            (apply_splices(&csv.bytes, splices), None)
        }
    }
}
