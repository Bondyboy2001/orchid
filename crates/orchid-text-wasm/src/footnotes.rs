//! Rust/WASM scanners for Markdown footnotes (`[^label]` / `[^label]: body`)
//! and inline HTML superscript footnotes (`<sup>1</sup>`), matching
//! `app/src/lib/editor/footnotes.ts`.

use std::collections::{HashMap, HashSet};

use crate::js_space::js_space;
use crate::util::{
    Fence, FnvBuildHasher, LineUtf16, blank_inline_code, decode_utf8_at, is_ascii_ws, trim_js,
    utf16_len,
};

#[inline]
fn is_label_char(c: char) -> bool {
    !js_space(c) && !matches!(c, '[' | ']' | '^')
}

/// Scans `FOOTNOTE_LABEL = [^\s[\]^]+` starting at `start` in `bytes`.
/// Returns the byte end index if at least one valid character matched.
#[inline]
fn scan_footnote_label(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 {
            if is_ascii_ws(b) || matches!(b, b'[' | b']' | b'^') {
                break;
            }
            i += 1;
        } else {
            let c = decode_utf8_at(bytes, i)?;
            if !is_label_char(c) {
                break;
            }
            i += c.len_utf8();
        }
    }
    if i > start { Some(i) } else { None }
}

/// Matches `/^([ \t>]*)\[\^([^\s[\]^]+)\]:[ \t]*/` at the start of `line`.
/// Returns `(label_slice, body_start_byte)`.
#[inline]
fn match_footnote_def(line: &[u8]) -> Option<(&[u8], usize)> {
    let mut i = 0;
    while i < line.len() && matches!(line[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    if line.get(i) != Some(&b'[') || line.get(i + 1) != Some(&b'^') {
        return None;
    }
    let label_start = i + 2;
    let label_end = scan_footnote_label(line, label_start)?;
    if line.get(label_end) != Some(&b']') || line.get(label_end + 1) != Some(&b':') {
        return None;
    }
    let mut body = label_end + 2;
    while body < line.len() && matches!(line[body], b' ' | b'\t') {
        body += 1;
    }
    Some((&line[label_start..label_end], body))
}

struct OpenDef<'a> {
    label: &'a [u8],
    line_from_u16: u32,
    from_u16: u32,
    to_u16: u32,
    parts: Vec<&'a [u8]>,
}

/// Scans footnotes in `input` (UTF-8 lines separated by `\n`).
///
/// Output layout in `out_u32`:
/// - `[ref_count, def_count]`
/// - For each ref in order of first appearance (4 u32s):
///   `[from_u16, to_u16, label_byte_start, label_byte_len]`
/// - For each def in order of first appearance (7 u32s):
///   `[line_from_u16, from_u16, to_u16, label_byte_start, label_byte_len, raw_byte_start, raw_byte_len]`
pub fn scan_footnotes(input: &[u8], out_u32: &mut Vec<u32>, out_bytes: &mut Vec<u8>) {
    out_u32.clear();
    out_bytes.clear();
    if !has_bracket_caret(input) {
        out_u32.extend_from_slice(&[0, 0]);
        return;
    }

    let mut refs_seen: HashSet<&[u8], FnvBuildHasher> = HashSet::default();
    let mut defs_seen: HashSet<&[u8], FnvBuildHasher> = HashSet::default();
    let mut refs: Vec<(u32, u32, &[u8])> = Vec::new();
    let mut defs: Vec<OpenDef<'_>> = Vec::new();

    let mut open_idx: Option<usize> = None;
    let mut fence = Fence::default();
    let mut blanked: Vec<u8> = Vec::new();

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
        let line_to_u16 = line_from_u16 + line_u16_len;
        next_u16 = line_to_u16 + 1;

        let is_fenced = fence.covers(line);

        if is_fenced || trim_js(line).is_empty() {
            open_idx = None;
            continue;
        }

        let has_marker = has_bracket_caret(line);
        if open_idx.is_none() && !has_marker {
            continue;
        }

        let mut from_byte = 0usize;
        if has_marker && let Some((label, body_start)) = match_footnote_def(line) {
            open_idx = None;
            from_byte = body_start;
            if defs_seen.insert(label) {
                let mut u16_cur = LineUtf16::new(line, line_from_u16, has_non_ascii);
                let from_u16 = u16_cur.col(from_byte);
                defs.push(OpenDef {
                    label,
                    line_from_u16: line_from_u16 as u32,
                    from_u16,
                    to_u16: line_to_u16 as u32,
                    parts: Vec::new(),
                });
                open_idx = Some(defs.len() - 1);
            }
        }

        if let Some(idx) = open_idx {
            defs[idx].parts.push(&line[from_byte..]);
            defs[idx].to_u16 = line_to_u16 as u32;
        }

        if !has_marker {
            continue;
        }

        let tail = &line[from_byte..];
        let search_buf: &[u8] = if memchr::memchr(b'`', tail).is_some() {
            blank_inline_code(tail, &mut blanked);
            &blanked
        } else {
            tail
        };

        let mut u16_cur = LineUtf16::new(line, line_from_u16, has_non_ascii);
        let mut pos = 0usize;
        while let Some(rel) = memchr::memchr(b'[', &search_buf[pos..]) {
            let start = pos + rel;
            if search_buf.get(start + 1) != Some(&b'^') {
                pos = start + 1;
                continue;
            }
            if let Some(label_end) = scan_footnote_label(search_buf, start + 2)
                && search_buf.get(label_end) == Some(&b']')
            {
                let orig_label = &line[from_byte + start + 2..from_byte + label_end];
                if refs_seen.insert(orig_label) {
                    let at_u16 = u16_cur.col(from_byte + start);
                    let end_u16 = u16_cur.col(from_byte + label_end + 1);
                    refs.push((at_u16, end_u16, orig_label));
                }
                pos = label_end + 1;
            } else {
                pos = start + 2;
            }
        }
    }

    out_u32.reserve(2 + refs.len() * 4 + defs.len() * 7);
    out_u32.push(refs.len() as u32);
    out_u32.push(defs.len() as u32);

    for (from_u16, to_u16, label) in refs {
        let l_start = out_bytes.len() as u32;
        out_bytes.extend_from_slice(label);
        out_u32.extend_from_slice(&[from_u16, to_u16, l_start, label.len() as u32]);
    }

    let mut raw_tmp: Vec<u8> = Vec::new();
    for def in defs {
        let l_start = out_bytes.len() as u32;
        out_bytes.extend_from_slice(def.label);

        raw_tmp.clear();
        for (i, part) in def.parts.iter().enumerate() {
            if i > 0 {
                raw_tmp.push(b' ');
            }
            raw_tmp.extend_from_slice(part);
        }
        let trimmed = trim_js(&raw_tmp);
        let r_start = out_bytes.len() as u32;
        out_bytes.extend_from_slice(trimmed);

        out_u32.extend_from_slice(&[
            def.line_from_u16,
            def.from_u16,
            def.to_u16,
            l_start,
            def.label.len() as u32,
            r_start,
            trimmed.len() as u32,
        ]);
    }
}

#[inline]
fn has_bracket_caret(line: &[u8]) -> bool {
    let mut i = 0;
    while let Some(rel) = memchr::memchr(b'[', &line[i..]) {
        let pos = i + rel;
        if line.get(pos + 1) == Some(&b'^') {
            return true;
        }
        i = pos + 1;
    }
    false
}

/// Scans `<sup>N</sup>` superscript footnote pairs in `input` (UTF-8 lines separated by `\n`).
///
/// Output layout in `out_u32`:
/// Repeated records, each:
/// `[def_pos_u16, label_start, label_len, body_start, body_len, ref_count, ref_0, ..., ref_{k-1}]`
fn has_sup_tag(input: &[u8]) -> bool {
    let mut i = 0usize;
    while let Some(rel) = memchr::memchr(b'<', &input[i..]) {
        let pos = i + rel;
        if pos + 4 <= input.len() && input[pos + 1..pos + 4].eq_ignore_ascii_case(b"sup") {
            return true;
        }
        i = pos + 1;
    }
    false
}

pub fn scan_superscripts(input: &[u8], out_u32: &mut Vec<u32>, out_bytes: &mut Vec<u8>) {
    out_u32.clear();
    out_bytes.clear();
    if !has_sup_tag(input) {
        return;
    }

    let mut pending: HashMap<&[u8], Vec<u32>, FnvBuildHasher> = HashMap::default();
    let mut fence = Fence::default();
    let mut blanked: Vec<u8> = Vec::new();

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

        if is_fenced || memchr::memchr(b'<', line).is_none() {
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
        while let Some(rel) = memchr::memchr(b'<', &search_buf[pos..]) {
            let start = pos + rel;
            if start > 0 && search_buf[start - 1] == b'\\' {
                pos = start + 1;
                continue;
            }
            if let Some((digits_start, digits_end, tag_end)) = match_sup_tag(search_buf, start) {
                let label = &line[digits_start..digits_end];
                let pos_u16 = u16_cur.col(start);
                if !trim_js(&line[..start]).is_empty() {
                    pending.entry(label).or_default().push(pos_u16);
                } else {
                    let body = trim_js(&line[tag_end..]);
                    if !body.is_empty()
                        && let Some(refs) = pending.remove(label)
                        && !refs.is_empty()
                    {
                        let l_start = out_bytes.len() as u32;
                        out_bytes.extend_from_slice(label);
                        let b_start = out_bytes.len() as u32;
                        out_bytes.extend_from_slice(body);
                        out_u32.extend_from_slice(&[
                            pos_u16,
                            l_start,
                            label.len() as u32,
                            b_start,
                            body.len() as u32,
                            refs.len() as u32,
                        ]);
                        out_u32.extend_from_slice(&refs);
                    }
                }
                pos = tag_end;
            } else {
                pos = start + 1;
            }
        }
    }
}

/// Matches `<sup>(\d+)</sup>` (case-insensitive) at `start` where `bytes[start] == b'<'`.
/// Returns `(digits_start, digits_end, match_end)`.
#[inline]
fn match_sup_tag(bytes: &[u8], start: usize) -> Option<(usize, usize, usize)> {
    if bytes.len() < start + 12 {
        return None;
    }
    if !bytes[start..start + 5].eq_ignore_ascii_case(b"<sup>") {
        return None;
    }
    let digits_start = start + 5;
    let mut i = digits_start;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return None;
    }
    let digits_end = i;
    if bytes.len() < digits_end + 6
        || !bytes[digits_end..digits_end + 6].eq_ignore_ascii_case(b"</sup>")
    {
        return None;
    }
    Some((digits_start, digits_end, digits_end + 6))
}
