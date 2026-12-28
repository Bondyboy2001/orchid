//! Bare names in code with strings and comments already masked by CodeMirror.
//! ASCII byte offsets are also UTF-16 offsets. The caller handles Unicode.
pub(super) fn scan(code: &[u8], r: bool, rust: bool, spans: &mut Vec<u32>) {
    let mut i = 0;
    while i < code.len() {
        let start = i;
        let first = code[i];
        i += 1;
        if !word(first, r) {
            continue;
        }
        while i < code.len() && word(code[i], r) {
            i += 1;
        }
        if first.is_ascii_digit() || (r && first == b'_') {
            continue;
        }
        let prefix = &code[..start];
        if (r || rust) && prefix.ends_with(b"::") {
            continue;
        }
        if r {
            if matches!(prefix.last(), Some(b'$' | b'@')) {
                continue;
            }
        } else if prefix.ends_with(b".") && !prefix.ends_with(b"..") {
            continue;
        }
        spans.push(start as u32);
        spans.push(i as u32);
    }
}

#[inline]
fn word(b: u8, r: bool) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || (r && b == b'.')
}

use std::collections::HashMap;

use crate::util::FnvBuildHasher;

#[inline]
fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

#[inline]
fn is_py_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_py_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_not_called(word: &[u8]) -> bool {
    matches!(
        word,
        b"False"
            | b"None"
            | b"True"
            | b"and"
            | b"as"
            | b"assert"
            | b"async"
            | b"await"
            | b"break"
            | b"case"
            | b"class"
            | b"continue"
            | b"def"
            | b"del"
            | b"elif"
            | b"else"
            | b"except"
            | b"finally"
            | b"for"
            | b"from"
            | b"global"
            | b"if"
            | b"import"
            | b"in"
            | b"is"
            | b"lambda"
            | b"match"
            | b"nonlocal"
            | b"not"
            | b"or"
            | b"pass"
            | b"raise"
            | b"return"
            | b"try"
            | b"while"
            | b"with"
            | b"yield"
    )
}

fn open_paren(code: &[u8], at: usize, from: usize) -> Option<usize> {
    let mut depth = 0u32;
    let mut quote = 0u8;
    let mut i = at;
    while i > from {
        i -= 1;
        let ch = code[i];
        if quote != 0 {
            if (ch == quote && (i == 0 || code[i - 1] != b'\\')) || ch == b'\n' {
                quote = 0;
            }
            continue;
        }
        if ch == b'\'' && i + 1 < code.len() && is_py_start(code[i + 1]) {
            continue;
        }
        if matches!(ch, b'"' | b'\'' | b'`') {
            quote = ch;
        } else if matches!(ch, b')' | b']' | b'}') {
            depth += 1;
        } else if matches!(ch, b'(' | b'[' | b'{') {
            if depth > 0 {
                depth -= 1;
            } else {
                return (ch == b'(').then_some(i);
            }
        }
    }
    None
}

fn ends_with_def_or_class_ws(prefix: &[u8]) -> bool {
    let mut end = prefix.len();
    if end == 0 || !is_ws(prefix[end - 1]) {
        return false;
    }
    while end > 0 && is_ws(prefix[end - 1]) {
        end -= 1;
    }
    let kw_len = if prefix[..end].ends_with(b"def") {
        3
    } else if prefix[..end].ends_with(b"class") {
        5
    } else {
        return false;
    };
    let start = end - kw_len;
    start == 0 || !is_py_cont(prefix[start - 1])
}

fn callee_before(code: &[u8], open: usize) -> Option<(u32, u32)> {
    let lead_start = open.saturating_sub(200);
    let lead = &code[lead_start..open];
    if lead.is_empty() {
        return None;
    }
    // Parse backwards over `ident (. ident)*` ending at `lead.len()`.
    let mut pos = lead.len();
    let mut last_seg_start = pos;
    let mut first_iter = true;
    loop {
        let seg_end = pos;
        while pos > 0 && is_py_cont(lead[pos - 1]) {
            pos -= 1;
        }
        if pos == seg_end || !is_py_start(lead[pos]) {
            return None;
        }
        if first_iter {
            last_seg_start = pos;
            first_iter = false;
        }
        if pos > 0 && lead[pos - 1] == b'.' {
            // Check if the dot is preceded by an identifier char (more dotted segments)
            // or by a closing bracket/quote (chained call).
            if pos >= 2 && matches!(lead[pos - 2], b')' | b']' | b'}' | b'"' | b'\'') {
                return (!is_not_called(&lead[last_seg_start..]))
                    .then_some((u32::MAX, (lead_start + last_seg_start) as u32));
            }
            if pos >= 2 && is_py_cont(lead[pos - 2]) {
                pos -= 1;
                continue;
            }
            // Otherwise `lead[pos - 1] == b'.'` fails the negative lookbehind of CALLEE.
            return None;
        }
        break;
    }
    // Negative lookbehind of CALLEE: `(?<![A-Za-z0-9_.)\]}"'])`
    if pos > 0 {
        let prev = lead[pos - 1];
        if is_py_cont(prev) || matches!(prev, b'.' | b')' | b']' | b'}' | b'"' | b'\'') {
            return None;
        }
    }
    let callee = &lead[pos..];
    (!is_not_called(callee) && !ends_with_def_or_class_ws(&lead[..pos])).then_some((
        (lead_start + pos) as u32,
        (lead_start + last_seg_start) as u32,
    ))
}

// Offsets into the masked ASCII window. u32::MAX represents a missing callee or index.
pub(super) fn call(text: &str, out: &mut Vec<u32>) {
    use super::arguments::{identifier, parts};
    let code = text.as_bytes();
    let Some(open) = open_paren(code, code.len(), code.len().saturating_sub(4000)) else {
        return;
    };
    let Some((callee, method)) = callee_before(code, open) else {
        return;
    };
    out.extend([open as u32, callee, method, 0, 0, 0]);
    let mut args = parts(&text[open + 1..], b',').peekable();
    while let Some(part) = args.next() {
        let part = part.trim();
        let keyword = part
            .split_once('=')
            .filter(|(name, rhs)| identifier(name.trim_end()) && !rhs.starts_with('='));
        if let Some((name, rhs)) = keyword {
            let name = name.trim_end();
            let start = (name.as_ptr() as usize - text.as_ptr() as usize) as u32;
            let span = [start, start + name.len() as u32];
            out[3] = u32::MAX;
            if args.peek().is_some() {
                out.extend(span);
            } else if rhs.is_empty() {
                out[4..6].copy_from_slice(&span);
            } else {
                out.clear();
                return;
            }
        } else if args.peek().is_none() {
            if !part.is_empty() {
                out.clear();
            }
        } else if part.starts_with('*') {
            out[3] = u32::MAX;
        } else {
            out[3] = out[3].saturating_add(1);
        }
    }
}

fn is_python_keyword_arg(code: &[u8], from: usize, to: usize) -> bool {
    let mut j = to;
    while j < code.len() && is_ws(code[j]) {
        j += 1;
    }
    if j >= code.len() || code[j] != b'=' || code.get(j + 1) == Some(&b'=') {
        return false;
    }
    let mut i = from;
    while i > 0 && is_ws(code[i - 1]) {
        i -= 1;
    }
    if i == 0 || !matches!(code[i - 1], b'(' | b',') {
        return false;
    }
    let Some(open) = open_paren(code, from, from.saturating_sub(4000)) else {
        return false;
    };
    callee_before(code, open).is_some()
}

/// A use this many lines from the caret counts half as much as one on its line.
const NEAR_LINES: f64 = 3.0;

// Reuse the filtered name spans. Count each spelling once, a use counting
// more the nearer the caret's line, retaining its first position to break
// ties and its first call for brackets.
pub(super) fn rank(
    code: &[u8],
    spans: &mut Vec<u32>,
    token: &[u8],
    filter_python_kw: bool,
    caret: usize,
) {
    struct Entry {
        start: u32,
        count: u32,
        score: f64,
        call: u32,
    }
    let newlines = |bytes: &[u8]| bytes.iter().filter(|&&c| c == b'\n').count();
    let caret_line = newlines(&code[..caret.min(code.len())]);
    let (mut line, mut seen) = (0usize, 0usize);
    let mut entries: HashMap<&[u8], Entry, FnvBuildHasher> = HashMap::default();
    for pair in spans.as_chunks::<2>().0 {
        let (a, b) = (pair[0] as usize, pair[1] as usize);
        if filter_python_kw {
            let next = code.get(b).copied().unwrap_or(0);
            if (next <= 32 || next == b'=') && is_python_keyword_arg(code, a, b) {
                continue;
            }
        }
        line += newlines(&code[seen..a]);
        seen = a;
        let name = &code[a..b];
        let entry = entries.entry(name).or_insert(Entry {
            start: a as u32,
            count: 0,
            score: 0.0,
            call: 0,
        });
        entry.count += 1;
        entry.score += NEAR_LINES / (NEAR_LINES + line.abs_diff(caret_line) as f64);
        if entry.call == 0 && (a == 0 || !b".$@:".contains(&code[a - 1])) {
            let mut tail = code[b..]
                .iter()
                .copied()
                .filter(|c| !c.is_ascii_whitespace() && *c != 11);
            if tail.next() == Some(b'(') {
                entry.call = if tail.next() == Some(b')') { 1 } else { 2 };
            }
        }
    }
    if let Some(e) = entries.get_mut(token) {
        e.count -= 1;
        e.score -= 1.0;
    }
    let mut ranked: Vec<_> = entries.into_iter().collect();
    ranked
        .sort_unstable_by(|(_, x), (_, y)| y.score.total_cmp(&x.score).then(x.start.cmp(&y.start)));
    spans.clear();
    for (name, e) in ranked {
        spans.extend([
            e.start,
            e.start + name.len() as u32,
            e.call,
            u32::from(e.count != 0),
        ]);
    }
}
