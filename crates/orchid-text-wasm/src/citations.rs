//! Rust/WASM scanner for Markdown bibliography sections and bare `[key]`
//! citations, matching `app/src/lib/editor/citations.ts`.

use std::collections::{HashMap, HashSet};

use crate::util::{
    Fence, FnvBuildHasher, LineUtf16, blank_inline_code, trim_end_js, trim_start_js, utf16_len,
};

/// Normalizes a citation label: replaces `<sup>+</sup>` (case-insensitive) and `⁺`
/// with `+`, and strips ASCII space and tab.
fn normalize_key(src: &[u8], strip_double_dollar: bool, out: &mut Vec<u8>) {
    out.clear();
    let mut i = 0;
    while i < src.len() {
        if strip_double_dollar && src[i] == b'$' && src.get(i + 1) == Some(&b'$') {
            i += 2;
            continue;
        }
        if src[i] == b' ' || src[i] == b'\t' {
            i += 1;
            continue;
        }
        if src[i] == b'<'
            && src.len() >= i + 12
            && src[i..i + 12].eq_ignore_ascii_case(b"<sup>+</sup>")
        {
            out.push(b'+');
            i += 12;
            continue;
        }
        // UTF-8 for U+207A (⁺) is [0xE2, 0x81, 0xBA].
        if src[i] == 0xE2 && src.get(i + 1) == Some(&0x81) && src.get(i + 2) == Some(&0xBA) {
            out.push(b'+');
            i += 3;
            continue;
        }
        out.push(src[i]);
        i += 1;
    }
}

/// Matches `/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/` on a single line.
/// Returns `(level, title_bytes)`.
fn match_heading(line: &[u8]) -> Option<(usize, &[u8])> {
    let trimmed = trim_start_js(line);
    if trimmed.first() != Some(&b'#') {
        return None;
    }
    let mut hashes = 0;
    while hashes < trimmed.len() && trimmed[hashes] == b'#' {
        hashes += 1;
    }
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let after_hashes = &trimmed[hashes..];
    let after_ws = trim_start_js(after_hashes);
    if after_ws.len() == after_hashes.len() || after_ws.is_empty() {
        return None;
    }
    let mut end = trim_end_js(after_ws).len();
    while end > 0 && after_ws[end - 1] == b'#' {
        end -= 1;
    }
    let title = trim_end_js(&after_ws[..end]);
    if title.is_empty() {
        None
    } else {
        Some((hashes, title))
    }
}

#[inline]
fn is_bib_title(title: &[u8]) -> bool {
    title.eq_ignore_ascii_case(b"bibliography")
        || title.eq_ignore_ascii_case(b"references")
        || title.eq_ignore_ascii_case(b"works cited")
}

/// Matches `/^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)\[([^\[\]]+)\]\s+(.+)/` on a single line.
/// Returns `(bracket_byte_offset, label_slice, body_slice)`.
fn match_bib_entry(line: &[u8]) -> Option<(usize, &[u8], &[u8])> {
    let lead_trimmed = trim_start_js(line);
    let ws1 = line.len() - lead_trimmed.len();
    let mut i = ws1;

    // Optional list marker: `[-*+]` or `\d+[.)]`, followed by `\s+`.
    if let Some(&b) = line.get(i) {
        let marker_end = if matches!(b, b'-' | b'*' | b'+') {
            Some(i + 1)
        } else if b.is_ascii_digit() {
            let mut j = i + 1;
            while j < line.len() && line[j].is_ascii_digit() {
                j += 1;
            }
            if matches!(line.get(j), Some(b'.' | b')')) {
                Some(j + 1)
            } else {
                None
            }
        } else {
            None
        };
        if let Some(me) = marker_end {
            let after_m = trim_start_js(&line[me..]);
            if after_m.len() < line.len() - me && after_m.first() == Some(&b'[') {
                i = line.len() - after_m.len();
            }
        }
    }

    if line.get(i) != Some(&b'[') {
        return None;
    }
    let bracket_pos = i;
    let label_start = i + 1;
    let mut j = label_start;
    while j < line.len() && line[j] != b'[' && line[j] != b']' {
        j += 1;
    }
    if j == label_start || line.get(j) != Some(&b']') {
        return None;
    }
    let label = &line[label_start..j];
    let after_close = &line[j + 1..];
    let body = trim_start_js(after_close);
    if body.len() == after_close.len() || body.is_empty() {
        return None;
    }
    Some((bracket_pos, label, body))
}

/// Matches `/^[\p{L}\d][\p{L}\d.+_-]*$/u`.
fn is_valid_key(key: &[u8]) -> bool {
    let Ok(s) = std::str::from_utf8(key) else {
        return false;
    };
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_alphabetic() || first.is_ascii_digit()) {
        return false;
    }
    chars.all(|c| c.is_alphabetic() || c.is_ascii_digit() || matches!(c, '.' | '+' | '_' | '-'))
}

fn has_bib_heading(input: &[u8]) -> bool {
    let mut i = 0usize;
    while let Some(rel) = memchr::memchr(b'#', &input[i..]) {
        let pos = i + rel;
        let line_start = memchr::memrchr(b'\n', &input[..pos]).map_or(0, |n| n + 1);
        let line_end = memchr::memchr(b'\n', &input[pos..]).map_or(input.len(), |n| pos + n);
        if let Some((_, title)) = match_heading(&input[line_start..line_end])
            && is_bib_title(title)
        {
            return true;
        }
        i = line_end.saturating_add(1).min(input.len());
    }
    false
}

/// Scans bibliography entries and their first in-text reference in `input`.
///
/// Output layout in `out_u32`:
/// Repeated 6-u32 records:
/// `[from_u16, first_u16_or_u32_max, key_start, key_len, body_start, body_len]`
pub fn scan_bibliography(input: &[u8], out_u32: &mut Vec<u32>, out_bytes: &mut Vec<u8>) {
    out_u32.clear();
    out_bytes.clear();
    if !has_bib_heading(input) {
        return;
    }

    let mut refs: HashMap<Vec<u8>, u32, FnvBuildHasher> = HashMap::default();
    let mut entries_seen: HashSet<Vec<u8>, FnvBuildHasher> = HashSet::default();
    let mut depth = 0usize;
    let mut fence = Fence::default();
    let mut blanked: Vec<u8> = Vec::new();
    let mut key_buf: Vec<u8> = Vec::new();

    let mut line_start_byte = 0usize;
    let mut next_u16 = 0usize;

    for end_byte in memchr::memchr_iter(b'\n', input).chain(std::iter::once(input.len())) {
        let line = &input[line_start_byte..end_byte];
        line_start_byte = end_byte + 1;

        let has_non_ascii = !line.is_ascii();
        let line_u16_len = if has_non_ascii {
            utf16_len(line)
        } else {
            line.len()
        };
        let line_from_u16 = next_u16;
        next_u16 = line_from_u16 + line_u16_len + 1;

        let is_fenced = fence.covers(line);
        if is_fenced {
            continue;
        }

        if memchr::memchr(b'#', line).is_some()
            && let Some((level, title)) = match_heading(line)
        {
            if is_bib_title(title) {
                depth = level;
            } else if level <= depth {
                depth = 0;
            }
            continue;
        }

        if depth == 0 {
            if memchr::memchr(b'[', line).is_none() {
                continue;
            }
            let search_buf: &[u8] = if memchr::memchr(b'`', line).is_some() {
                blank_inline_code(line, &mut blanked);
                &blanked
            } else {
                line
            };
            let mut u16_cur = LineUtf16::new(line, line_from_u16, has_non_ascii);
            let mut pos = 0usize;
            while let Some(rel) = memchr::memchr(b'[', &search_buf[pos..]) {
                let start = pos + rel;
                if start > 0 && matches!(search_buf[start - 1], b'!' | b'\\') {
                    pos = start + 1;
                    continue;
                }
                let inner_start = start + 1;
                let mut j = inner_start;
                while j < search_buf.len() && search_buf[j] != b'[' && search_buf[j] != b']' {
                    j += 1;
                }
                if j == inner_start || search_buf.get(j) != Some(&b']') {
                    pos = start + 1;
                    continue;
                }
                // Lookahead: `(?!\]|\[|\((?!#\)))`
                let next_b = search_buf.get(j + 1);
                let blocked = match next_b {
                    Some(b']' | b'[') => true,
                    Some(b'(') => {
                        !(search_buf.get(j + 2) == Some(&b'#')
                            && search_buf.get(j + 3) == Some(&b')'))
                    }
                    _ => false,
                };
                if blocked {
                    pos = start + 1;
                    continue;
                }
                let inner = &search_buf[inner_start..j];
                let mut p_start = 0usize;
                for p_end in
                    memchr::memchr2_iter(b',', b';', inner).chain(std::iter::once(inner.len()))
                {
                    if p_end > p_start {
                        let part = &inner[p_start..p_end];
                        normalize_key(part, true, &mut key_buf);
                        if !refs.contains_key(&key_buf) {
                            let ref_u16 = u16_cur.col(inner_start + p_start);
                            refs.insert(key_buf.clone(), ref_u16);
                        }
                    }
                    p_start = p_end + 1;
                }
                pos = j + 1;
            }
            continue;
        }

        if let Some((bracket_pos, label, body)) = match_bib_entry(line) {
            normalize_key(label, false, &mut key_buf);
            if is_valid_key(&key_buf) && !entries_seen.contains(&key_buf) {
                let mut u16_cur = LineUtf16::new(line, line_from_u16, has_non_ascii);
                let from_u16 = u16_cur.col(bracket_pos);
                let first_u16 = refs.get(&key_buf).copied().unwrap_or(u32::MAX);
                let k_start = out_bytes.len() as u32;
                out_bytes.extend_from_slice(&key_buf);
                let b_start = out_bytes.len() as u32;
                out_bytes.extend_from_slice(body);
                out_u32.extend_from_slice(&[
                    from_u16,
                    first_u16,
                    k_start,
                    key_buf.len() as u32,
                    b_start,
                    body.len() as u32,
                ]);
                entries_seen.insert(key_buf.clone());
            }
        }
    }
}
