use crate::util::{LineUtf16, trim_end_js, trim_js, trim_start_js, utf16_len};

// ASCII offsets can be used directly by CodeMirror. Non-ASCII documents
// stay on the Unicode-aware editor path for `links` and `python`.
fn skip(s: &[u8], mut i: usize, pred: impl Fn(u8) -> bool) -> usize {
    while i < s.len() && pred(s[i]) {
        i += 1
    }
    i
}

/// Bit 31 of a cell's `start` offset signals that the unescaped cell text lives
/// in `OUTPUT_BYTES` at `(start & 0x7fff_ffff)..end` rather than as a direct
/// UTF-16 slice of the input string.
pub const ESCAPED_CELL_FLAG: u32 = 0x8000_0000;

/// Find the end (exclusive) of a run of `run` backticks closing a code span,
/// starting from `from`. Matches `closingRun` in `app/src/lib/editor/blocks.ts`.
#[inline]
fn closing_backtick_run(line: &[u8], from: usize, run: usize) -> Option<usize> {
    let mut i = from;
    while let Some(rel) = memchr::memchr(b'`', &line[i..]) {
        let at = i + rel;
        let mut n = 1;
        while at + n < line.len() && line[at + n] == b'`' {
            n += 1;
        }
        if n == run {
            return Some(at + n);
        }
        i = at + n;
    }
    None
}

/// Find the next `]]` at or after `from`.
#[inline]
fn find_close_wikilink(line: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while let Some(rel) = memchr::memchr(b']', &line[i..]) {
        let at = i + rel;
        if line.get(at + 1) == Some(&b']') {
            return Some(at);
        }
        i = at + 1;
    }
    None
}

/// Find all `\|` escape positions (index of `\`) within `line[from..to]`.
#[inline]
fn collect_escaped_in(line: &[u8], from: usize, to: usize, escaped: &mut Vec<usize>) {
    let mut i = from;
    while i + 1 < to {
        let Some(rel) = memchr::memchr(b'\\', &line[i..to]) else {
            break;
        };
        let at = i + rel;
        if at + 1 < to && line[at + 1] == b'|' {
            escaped.push(at);
            i = at + 2;
        } else {
            i = at + 1;
        }
    }
}

/// Parse GFM table body rows, including escaped pipes (`\|`), inline code
/// spans, wikilinks (`[[...]]`), and non-ASCII text.
///
/// Output format in `out_u32`:
/// For each non-blank line: `[cell_count, start_0, end_0, start_1, end_1, ...]`.
/// - When `start_k & ESCAPED_CELL_FLAG == 0`: `start_k..end_k` are UTF-16 code
///   unit offsets into the input string.
/// - When `start_k & ESCAPED_CELL_FLAG != 0`: `(start_k & !ESCAPED_CELL_FLAG)..end_k`
///   are byte offsets into `out_bytes` holding the unescaped UTF-8 cell text.
pub fn table(s: &[u8], out_u32: &mut Vec<u32>, out_bytes: &mut Vec<u8>) {
    out_u32.clear();
    out_bytes.clear();
    let space = |c: &u8| matches!(c, 9..=13 | 32);
    let mut between: Vec<usize> = Vec::new();
    let mut escaped: Vec<usize> = Vec::new();
    let mut base_u16 = 0usize;

    for line in s.split(|&b| b == b'\n') {
        let has_non_ascii = !line.is_ascii();
        let line_u16 = if has_non_ascii {
            utf16_len(line)
        } else {
            line.len()
        };
        let has_special = memchr::memchr3(b'\\', b'`', b'[', line).is_some();

        if !has_non_ascii && !has_special {
            // Fast path: plain ASCII line with no escapes, backticks, or wikilinks.
            if let Some(mut start) = line.iter().position(|c| !space(c)) {
                let mut end = line.iter().rposition(|c| !space(c)).unwrap() + 1;
                start += usize::from(line[start] == b'|');
                end -= usize::from(line[end - 1] == b'|');
                let row = out_u32.len();
                out_u32.push(0);
                while start <= end {
                    let stop = memchr::memchr(b'|', &line[start..end]).map_or(end, |n| start + n);
                    while start < stop && space(&line[start]) {
                        start += 1;
                    }
                    let mut right = stop;
                    while right > start && space(&line[right - 1]) {
                        right -= 1;
                    }
                    out_u32.extend([(base_u16 + start) as u32, (base_u16 + right) as u32]);
                    out_u32[row] += 1;
                    start = stop + 1;
                }
            }
            base_u16 += line_u16 + 1;
            continue;
        }

        if trim_js(line).is_empty() {
            base_u16 += line_u16 + 1;
            continue;
        }

        between.clear();
        escaped.clear();
        let mut i = 0;
        while i < line.len() {
            let c = line[i];
            if c == b'\\' && line.get(i + 1) == Some(&b'|') {
                escaped.push(i);
                i += 2;
            } else if c == b'`' {
                let mut run = 1;
                while i + run < line.len() && line[i + run] == b'`' {
                    run += 1;
                }
                let end = closing_backtick_run(line, i + run, run).unwrap_or(i + run);
                collect_escaped_in(line, i, end, &mut escaped);
                i = end;
            } else if c == b'[' && line.get(i + 1) == Some(&b'[') {
                if let Some(close) = find_close_wikilink(line, i + 2) {
                    i = close + 2;
                } else {
                    i += 2;
                }
            } else if c == b'|' {
                between.push(i);
                i += 1;
            } else {
                i += 1;
            }
        }

        let mut open = 0usize;
        let mut close = line.len();
        let mut pipe_lo = 0usize;
        let mut pipe_hi = between.len();
        if pipe_lo < pipe_hi && trim_js(&line[..between[pipe_lo]]).is_empty() {
            open = between[pipe_lo] + 1;
            pipe_lo += 1;
        }
        if pipe_lo < pipe_hi && trim_js(&line[between[pipe_hi - 1] + 1..]).is_empty() {
            close = between[pipe_hi - 1];
            pipe_hi -= 1;
        }

        let pipes = &between[pipe_lo..pipe_hi];
        let count = pipes.len() + 1;
        out_u32.push(count as u32);

        let mut cursor = LineUtf16::new(line, base_u16, has_non_ascii);
        let mut e = 0usize;

        for cell_idx in 0..count {
            let start = if cell_idx == 0 {
                open
            } else {
                pipes[cell_idx - 1] + 1
            };
            let end = if cell_idx < pipes.len() {
                pipes[cell_idx]
            } else {
                close
            };
            let slice = &line[start..end];
            let trimmed_start = trim_start_js(slice);
            let from = start + (slice.len() - trimmed_start.len());
            let trimmed = trim_end_js(trimmed_start);
            let to = from + trimmed.len();

            while e < escaped.len() && escaped[e] < from {
                e += 1;
            }
            if e < escaped.len() && escaped[e] < to {
                // Cell contains one or more `\|` escapes: unescape into `out_bytes`.
                let out_start = out_bytes.len() as u32;
                let mut at = from;
                while e < escaped.len() && escaped[e] < to {
                    let esc = escaped[e];
                    out_bytes.extend_from_slice(&line[at..esc]);
                    at = esc + 1;
                    e += 1;
                }
                out_bytes.extend_from_slice(&line[at..to]);
                let out_end = out_bytes.len() as u32;
                out_u32.extend([ESCAPED_CELL_FLAG | out_start, out_end]);
            } else {
                let u_from = cursor.col(from);
                let u_to = cursor.col(to);
                out_u32.extend([u_from, u_to]);
            }
        }

        base_u16 += line_u16 + 1;
    }
}

/// Checks whether `cell` matches `INLINE_SYNTAX = /[*_~`[\]$\\<&=%!@]|https?:\/\/|www\./i`
/// or contains `\t`, `\r`, `\n`.
#[inline]
fn has_inline_syntax(cell: &[u8], check_ws: bool) -> bool {
    for (i, &b) in cell.iter().enumerate() {
        if check_ws && matches!(b, b'\t' | b'\r' | b'\n') {
            return true;
        }
        if matches!(
            b,
            b'*' | b'_'
                | b'~'
                | b'`'
                | b'['
                | b']'
                | b'$'
                | b'\\'
                | b'<'
                | b'&'
                | b'='
                | b'%'
                | b'!'
                | b'@'
        ) {
            return true;
        }
        if (b == b'h' || b == b'H') && cell.len() - i >= 7 {
            let tail = &cell[i..];
            if tail[..7].eq_ignore_ascii_case(b"http://")
                || (tail.len() >= 8 && tail[..8].eq_ignore_ascii_case(b"https://"))
            {
                return true;
            }
        } else if (b == b'w' || b == b'W')
            && cell.len() - i >= 4
            && cell[i..i + 4].eq_ignore_ascii_case(b"www.")
        {
            return true;
        }
    }
    false
}

/// Computes `columnWidths` directly from the output of `table()` (plus header
/// cells packed as `[header_count, h0_start, h0_end, ...]`).
///
/// Writes `f64` bits (little-endian pairs of `u32`, or `0` if invalid) into
/// `widths_out` and returns `true` when the table qualifies for fixed column
/// widths (`rows >= 500`, plain short cells, non-empty rows, valid header).
pub fn table_column_widths(
    body: &[u8],
    header_bytes: &[u8],
    header_count: usize,
    spans: &[u32],
    out_bytes: &[u8],
    widths_out: &mut Vec<f64>,
) -> bool {
    widths_out.clear();
    if header_count == 0 {
        return false;
    }
    // Check header cells (separated by `\0` in `header_bytes`).
    let mut header_non_empty = false;
    for cell in header_bytes.split(|&b| b == 0) {
        if !cell.is_empty() {
            header_non_empty = true;
        }
        let u16_len = if cell.is_ascii() {
            cell.len()
        } else {
            utf16_len(cell)
        };
        if u16_len > 32 || has_inline_syntax(cell, false) {
            return false;
        }
    }
    if !header_non_empty {
        return false;
    }

    // Count rows and check >= 500.
    // Because `spans` stores UTF-16 offsets for plain cells when `body` is non-ASCII,
    // handle both ASCII (direct byte slice) and non-ASCII (cursor) cleanly.
    let body_ascii = body.is_ascii();
    let mut widths = vec![0.0_f64; header_count];
    let mut row_count = 0usize;
    let mut idx = 0usize;
    // For non-ASCII bodies, track a byte cursor matching UTF-16 positions.
    let mut cur_byte = 0usize;
    let mut cur_u16 = 0usize;

    let slice_u16 = |target_u16: usize, cur_byte: &mut usize, cur_u16: &mut usize| -> usize {
        if target_u16 < *cur_u16 {
            *cur_byte = 0;
            *cur_u16 = 0;
        }
        while *cur_u16 < target_u16 && *cur_byte < body.len() {
            let b = body[*cur_byte];
            if b < 0x80 {
                *cur_byte += 1;
                *cur_u16 += 1;
            } else {
                let len = if b < 0xE0 {
                    2
                } else if b < 0xF0 {
                    3
                } else {
                    4
                };
                *cur_byte += len;
                *cur_u16 += if len == 4 { 2 } else { 1 };
            }
        }
        *cur_byte
    };

    while idx < spans.len() {
        let count = spans[idx] as usize;
        idx += 1;
        let cols = count.min(header_count);
        let mut row_non_empty = false;
        for (col, w) in widths.iter_mut().enumerate().take(cols) {
            let s_raw = spans[idx + 2 * col];
            let e_raw = spans[idx + 2 * col + 1];
            let cell: &[u8] = if s_raw & ESCAPED_CELL_FLAG != 0 {
                &out_bytes[(s_raw & !ESCAPED_CELL_FLAG) as usize..e_raw as usize]
            } else if body_ascii {
                &body[s_raw as usize..e_raw as usize]
            } else {
                let b_from = slice_u16(s_raw as usize, &mut cur_byte, &mut cur_u16);
                let b_to = slice_u16(e_raw as usize, &mut cur_byte, &mut cur_u16);
                &body[b_from..b_to]
            };
            if cell.is_empty() {
                continue;
            }
            row_non_empty = true;
            let u16_len = if cell.is_ascii() {
                cell.len()
            } else {
                utf16_len(cell)
            };
            if u16_len > 32 || has_inline_syntax(cell, true) {
                return false;
            }
            let mut em = 0.0_f64;
            if cell.is_ascii() {
                for &b in cell {
                    em += if b.is_ascii_digit() {
                        0.65
                    } else if b == b' ' {
                        0.35
                    } else if b.is_ascii_lowercase()
                        || matches!(b, b'.' | b',' | b':' | b';' | b'-')
                    {
                        0.68
                    } else {
                        1.0
                    };
                }
            } else if let Ok(s) = std::str::from_utf8(cell) {
                for c in s.chars() {
                    em += if c.is_ascii_digit() {
                        0.65
                    } else if c == ' ' {
                        0.35
                    } else if c.is_ascii_lowercase() || matches!(c, '.' | ',' | ':' | ';' | '-') {
                        0.68
                    } else {
                        1.0
                    };
                }
            }
            if em > *w {
                *w = em;
            }
        }
        if !row_non_empty {
            return false;
        }
        row_count += 1;
        idx += count * 2;
    }

    if row_count < 500 {
        return false;
    }
    *widths_out = widths;
    true
}

pub fn links(s: &[u8], out: &mut Vec<u32>) {
    for pos in memchr::memchr_iter(b'[', s) {
        let mut i = pos;
        while i > 0 && matches!(s[i - 1], b' ' | b'\t' | b'>') {
            i -= 1
        }
        if i > 0 && !matches!(s[i - 1], b'\r' | b'\n') {
            continue;
        }
        if let Some(n) = memchr::memchr2(b']', b'\n', &s[pos + 1..]) {
            let end = pos + 1 + n;
            if n > 0 && s[end..].starts_with(b"]:") {
                out.extend([(pos + 1) as u32, end as u32]);
            }
        }
    }
}

// Common Python signatures. A comment or quote needs the editor's full
// lexer, so fall back for the block instead of guessing at an end position.
fn params(s: &[u8], open: usize) -> Option<usize> {
    let mut depth = 1;
    for (i, &c) in s.iter().enumerate().skip(open + 1) {
        match c {
            b'#' | b'\'' | b'"' => return None,
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}
fn indent(c: u8) -> bool {
    matches!(c, b' ' | b'\t')
}

// Function and class records are kept in separate passes by the editor.
// A class with no constructor has zero parameter offsets.
pub fn python(s: &[u8], out: &mut Vec<u32>) {
    if python_headers(s, out).is_none() {
        out.clear();
        out.push(u32::MAX);
    }
}

fn python_headers(s: &[u8], out: &mut Vec<u32>) -> Option<()> {
    let mut class = None;
    for start in std::iter::once(0).chain(memchr::memchr_iter(b'\n', s).map(|i| i + 1)) {
        let Some(&first) = s.get(start) else { break };
        if indent(first) {
            if let Some(row) = class {
                let i = skip(s, start, indent);
                if !s[i..].starts_with(b"def") {
                    continue;
                }
                let a = skip(s, i + 3, indent);
                if a == i + 3 || !s[a..].starts_with(b"__init__") {
                    continue;
                }
                let open = skip(s, a + 8, indent);
                if s.get(open) == Some(&b'(') {
                    out[row + 2] = (open + 1) as u32;
                    let close = params(s, open)?;
                    if s[open..close].contains(&b'\n') {
                        return None;
                    }
                    out[row + 3] = close as u32;
                    class = None;
                }
            }
            continue;
        }
        if matches!(first, b'#' | b'\n') {
            continue;
        }
        class = None;
        if !matches!(first, b'd' | b'c' | b'a') {
            continue;
        }
        let mut i = start;
        if s[start..].starts_with(b"async") {
            i = skip(s, start + 5, indent);
            if i == start + 5 {
                continue;
            }
        }
        let is_class = i == start && s[i..].starts_with(b"class");
        if !is_class && !s[i..].starts_with(b"def") {
            continue;
        }
        i += if is_class { 5 } else { 3 };
        let a = skip(s, i, indent);
        if a == i
            || !s
                .get(a)
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
        {
            continue;
        }
        let b = skip(s, a, |c| c.is_ascii_alphanumeric() || c == b'_');
        let open = skip(s, b, indent);
        if is_class {
            // Generic classes, inheritance and decorators use the full parser.
            if s.get(open) != Some(&b':')
                || (start > 0
                    && s[..start - 1]
                        .rsplit(|&b| b == b'\n')
                        .next()?
                        .contains(&b'@'))
            {
                return None;
            }
            class = Some(out.len());
            out.extend([a as u32, b as u32, 0, 0, 1]);
        } else if s.get(open) == Some(&b'(') {
            out.extend([
                a as u32,
                b as u32,
                (open + 1) as u32,
                params(s, open)? as u32,
                0,
            ]);
        }
    }
    Some(())
}
