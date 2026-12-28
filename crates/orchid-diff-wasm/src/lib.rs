//! Line-based Myers diff, unified diff, and editor-wins 3-way merge compiled
//! to WebAssembly, powered by `similar`.

use std::cell::RefCell;

use similar::DiffOp;
use similar::algorithms::{Capture, DiffHook, Replace, myers};

/// A run of `base` lines `[from, to)` replaced by `b[b_from..b_to)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HunkRange {
    pub from: usize,
    pub to: usize,
    pub b_from: usize,
    pub b_to: usize,
}

/// Split text into lines matching `app/src/lib/agent/diff.ts` (`splitLines`):
/// empty string -> `[]`, trailing empty line after final `\n` dropped.
pub fn split_diff_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

fn myers_ops(a: &[&str], b: &[&str]) -> Vec<DiffOp> {
    let mut d = Replace::new(Capture::new());
    let _ = myers::diff(&mut d, a, 0..a.len(), b, 0..b.len());
    let _ = d.finish();
    d.into_inner().into_ops()
}

/// Compute merged replacement hunks turning `a` into `b` using `similar`'s
/// Myers diff. Adjacent non-equal ops are coalesced into a single hunk.
pub fn diff_hunk_ranges(a: &[&str], b: &[&str]) -> Vec<HunkRange> {
    let ops = myers_ops(a, b);
    let mut hunks: Vec<HunkRange> = Vec::new();

    for op in &ops {
        let (from, to, b_from, b_to) = match *op {
            DiffOp::Equal { .. } => continue,
            DiffOp::Delete {
                old_index,
                old_len,
                new_index,
            } => (old_index, old_index + old_len, new_index, new_index),
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => (old_index, old_index, new_index, new_index + new_len),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => (
                old_index,
                old_index + old_len,
                new_index,
                new_index + new_len,
            ),
        };
        if let Some(last) = hunks.last_mut()
            && last.to == from
            && last.b_to == b_from
        {
            last.to = to;
            last.b_to = b_to;
        } else {
            hunks.push(HunkRange {
                from,
                to,
                b_from,
                b_to,
            });
        }
    }

    hunks
}

/// Unified diff (`@@ -1,3 +1,4 @@` hunks with `context` lines around each change);
/// returns `""` when `a` and `b` have identical lines.
pub fn unified_diff(a: &str, b: &str, context: usize) -> String {
    let x = split_diff_lines(a);
    let y = split_diff_lines(b);
    let ops = myers_ops(&x, &y);

    let mut lines: Vec<(u8, &str)> = Vec::with_capacity(x.len().max(y.len()));
    let mut any_change = false;
    for op in ops {
        match op {
            DiffOp::Equal { old_index, len, .. } => {
                for &line in &x[old_index..old_index + len] {
                    lines.push((b' ', line));
                }
            }
            DiffOp::Delete {
                old_index, old_len, ..
            } => {
                any_change = true;
                for &line in &x[old_index..old_index + old_len] {
                    lines.push((b'-', line));
                }
            }
            DiffOp::Insert {
                new_index, new_len, ..
            } => {
                any_change = true;
                for &line in &y[new_index..new_index + new_len] {
                    lines.push((b'+', line));
                }
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                any_change = true;
                for &line in &x[old_index..old_index + old_len] {
                    lines.push((b'-', line));
                }
                for &line in &y[new_index..new_index + new_len] {
                    lines.push((b'+', line));
                }
            }
        }
    }
    if !any_change {
        return String::new();
    }

    let n = lines.len();
    let mut near = vec![false; n];
    for (i, &(op, _)) in lines.iter().enumerate() {
        if op != b' ' {
            let lo = i.saturating_sub(context);
            let hi = (i + context + 1).min(n);
            near[lo..hi].fill(true);
        }
    }

    let mut out = String::new();
    let mut old_no: usize = 1;
    let mut new_no: usize = 1;
    let mut i = 0;
    while i < n {
        if !near[i] {
            let mut skipped = 0;
            while i < n && !near[i] {
                skipped += 1;
                i += 1;
            }
            old_no += skipped;
            new_no += skipped;
            continue;
        }
        let start = i;
        let mut olds = 0usize;
        let mut news = 0usize;
        while i < n && near[i] {
            let op = lines[i].0;
            if op != b'+' {
                olds += 1;
            }
            if op != b'-' {
                news += 1;
            }
            i += 1;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        let old_start = if olds > 0 { old_no } else { old_no - 1 };
        let new_start = if news > 0 { new_no } else { new_no - 1 };
        use std::fmt::Write;
        let _ = write!(out, "@@ -{old_start},{olds} +{new_start},{news} @@");
        for &(op, text) in &lines[start..i] {
            out.push('\n');
            out.push(op as char);
            out.push_str(text);
        }
        old_no += olds;
        new_no += news;
    }

    out
}

#[derive(Debug, Clone)]
struct SideHunk<'a> {
    from: usize,
    to: usize,
    lines: Vec<&'a str>,
    mine: bool,
}

fn hunks_overlap(x: &SideHunk<'_>, y: &SideHunk<'_>) -> bool {
    (x.from < y.to && y.from < x.to) || (x.from == y.from && x.from == x.to && y.from == y.to)
}

fn apply_span<'a>(
    base: &[&'a str],
    from: usize,
    to: usize,
    hunks: &[&SideHunk<'a>],
    out: &mut Vec<&'a str>,
) {
    let mut at = from;
    for h in hunks {
        out.extend_from_slice(&base[at..h.from]);
        out.extend_from_slice(&h.lines);
        at = h.to;
    }
    out.extend_from_slice(&base[at..to]);
}

/// Three-way line merge: keeps non-overlapping edits from both `mine` and
/// `theirs`, and lets `mine` (the editor) win where both sides edit the same lines.
pub fn merge3(base: &str, mine: &str, theirs: &str) -> String {
    if mine == theirs || theirs == base {
        return mine.to_owned();
    }
    if mine == base {
        return theirs.to_owned();
    }
    let base_lines: Vec<&str> = base.split('\n').collect();
    let mine_lines: Vec<&str> = mine.split('\n').collect();
    let theirs_lines: Vec<&str> = theirs.split('\n').collect();

    let mut all: Vec<SideHunk<'_>> = Vec::new();
    for h in diff_hunk_ranges(&base_lines, &mine_lines) {
        all.push(SideHunk {
            from: h.from,
            to: h.to,
            lines: mine_lines[h.b_from..h.b_to].to_vec(),
            mine: true,
        });
    }
    for h in diff_hunk_ranges(&base_lines, &theirs_lines) {
        all.push(SideHunk {
            from: h.from,
            to: h.to,
            lines: theirs_lines[h.b_from..h.b_to].to_vec(),
            mine: false,
        });
    }
    all.sort_by_key(|h| (h.from, h.to));

    let mut out: Vec<&str> = Vec::with_capacity(base_lines.len().max(mine_lines.len()));
    let mut at = 0usize;
    let mut k = 0usize;
    while k < all.len() {
        let group_start = k;
        k += 1;
        let mut to = all[group_start].to;
        while k < all.len()
            && all[group_start..k]
                .iter()
                .any(|h| hunks_overlap(h, &all[k]))
        {
            to = to.max(all[k].to);
            k += 1;
        }
        let group = &all[group_start..k];
        let from = group[0].from;
        out.extend_from_slice(&base_lines[at..from]);

        let has_mine = group.iter().any(|h| h.mine);
        let has_theirs = group.iter().any(|h| !h.mine);
        let same = group.len() == 2
            && group[0].from == group[1].from
            && group[0].to == group[1].to
            && group[0].lines == group[1].lines;

        if has_mine && has_theirs && !same {
            let mine_only: Vec<&SideHunk<'_>> = group.iter().filter(|h| h.mine).collect();
            apply_span(&base_lines, from, to, &mine_only, &mut out);
        } else if same {
            apply_span(&base_lines, from, to, &[&group[0]], &mut out);
        } else {
            let refs: Vec<&SideHunk<'_>> = group.iter().collect();
            apply_span(&base_lines, from, to, &refs, &mut out);
        }
        at = to;
    }
    out.extend_from_slice(&base_lines[at..]);
    out.join("\n")
}

// WebAssembly FFI (zero-JSON binary/UTF-8 protocol)

thread_local! {
    static INPUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_BYTES: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_U32: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// Resize the reusable UTF-8 input buffer to `len` bytes and return its pointer.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_input(len: usize) -> *mut u8 {
    INPUT_BUF.with(|buf| {
        let mut v = buf.borrow_mut();
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

/// Pointer to the UTF-8 output buffer (for `unified_diff_wasm` and `merge3_wasm`).
#[unsafe(no_mangle)]
pub extern "C" fn output_bytes_ptr() -> *const u8 {
    OUTPUT_BYTES.with(|buf| buf.borrow().as_ptr())
}

/// Pointer to the `u32` output buffer (for `diff_hunks_wasm` and `line_diff_hunks_wasm`).
#[unsafe(no_mangle)]
pub extern "C" fn output_u32_ptr() -> *const u32 {
    OUTPUT_U32.with(|buf| buf.borrow().as_ptr())
}

/// Diff two arrays of strings packed in `INPUT_BUF` as `a` (`a_len` bytes,
/// `sep`-delimited) followed by `b` (`b_len` bytes, `sep`-delimited).
/// `a_empty` / `b_empty` distinguish `[]` (1) from `[""]` (0).
/// Writes flat `[from, to, b_from, b_to, ...]` into `OUTPUT_U32` and returns
/// the number of `u32` elements written.
#[unsafe(no_mangle)]
pub extern "C" fn diff_hunks_wasm(
    a_len: usize,
    b_len: usize,
    a_empty: u32,
    b_empty: u32,
    sep: u32,
) -> usize {
    let sep_char = char::from_u32(sep).unwrap_or('\0');
    let ranges = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let total = a_len.saturating_add(b_len).min(v.len());
        let a_end = a_len.min(total);
        let a_str = std::str::from_utf8(&v[..a_end]).unwrap_or("");
        let b_str = std::str::from_utf8(&v[a_end..total]).unwrap_or("");
        let a_lines: Vec<&str> = if a_empty != 0 {
            Vec::new()
        } else {
            a_str.split(sep_char).collect()
        };
        let b_lines: Vec<&str> = if b_empty != 0 {
            Vec::new()
        } else {
            b_str.split(sep_char).collect()
        };
        diff_hunk_ranges(&a_lines, &b_lines)
    });

    OUTPUT_U32.with(|buf| {
        let mut out = buf.borrow_mut();
        out.clear();
        out.reserve(ranges.len() * 4);
        for r in ranges {
            out.push(r.from as u32);
            out.push(r.to as u32);
            out.push(r.b_from as u32);
            out.push(r.b_to as u32);
        }
        out.len()
    })
}

/// Line diff between `a` (`a_len` UTF-8 bytes) and `b` (`b_len` UTF-8 bytes)
/// packed contiguously in `INPUT_BUF`.
/// Writes flat `[from, to, b_from, b_to, ...]` hunk ranges (indexing into
/// `split_diff_lines(a)` and `split_diff_lines(b)`) into `OUTPUT_U32` and
/// returns the number of `u32` elements written.
#[unsafe(no_mangle)]
pub extern "C" fn line_diff_hunks_wasm(a_len: usize, b_len: usize) -> usize {
    let ranges = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let total = a_len.saturating_add(b_len).min(v.len());
        let a_end = a_len.min(total);
        let a_str = std::str::from_utf8(&v[..a_end]).unwrap_or("");
        let b_str = std::str::from_utf8(&v[a_end..total]).unwrap_or("");
        let a_lines = split_diff_lines(a_str);
        let b_lines = split_diff_lines(b_str);
        diff_hunk_ranges(&a_lines, &b_lines)
    });

    OUTPUT_U32.with(|buf| {
        let mut out = buf.borrow_mut();
        out.clear();
        out.reserve(ranges.len() * 4);
        for r in ranges {
            out.push(r.from as u32);
            out.push(r.to as u32);
            out.push(r.b_from as u32);
            out.push(r.b_to as u32);
        }
        out.len()
    })
}

/// Unified diff between `a` (`a_len` UTF-8 bytes) and `b` (`b_len` UTF-8 bytes)
/// packed contiguously in `INPUT_BUF`. Writes UTF-8 bytes into `OUTPUT_BYTES`
/// and returns its byte length.
#[unsafe(no_mangle)]
pub extern "C" fn unified_diff_wasm(a_len: usize, b_len: usize, context: usize) -> usize {
    let text = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let total = a_len.saturating_add(b_len).min(v.len());
        let a_end = a_len.min(total);
        let a_str = std::str::from_utf8(&v[..a_end]).unwrap_or("");
        let b_str = std::str::from_utf8(&v[a_end..total]).unwrap_or("");
        unified_diff(a_str, b_str, context)
    });

    OUTPUT_BYTES.with(|buf| {
        let mut out = buf.borrow_mut();
        *out = text.into_bytes();
        out.len()
    })
}

/// Three-way merge of `base` (`base_len`), `mine` (`mine_len`), and `theirs`
/// (`theirs_len`) packed contiguously in `INPUT_BUF`. Writes UTF-8 bytes into
/// `OUTPUT_BYTES` and returns its byte length.
#[unsafe(no_mangle)]
pub extern "C" fn merge3_wasm(base_len: usize, mine_len: usize, theirs_len: usize) -> usize {
    let text = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let b_end = base_len.min(v.len());
        let m_end = b_end.saturating_add(mine_len).min(v.len());
        let t_end = m_end.saturating_add(theirs_len).min(v.len());
        let base_str = std::str::from_utf8(&v[..b_end]).unwrap_or("");
        let mine_str = std::str::from_utf8(&v[b_end..m_end]).unwrap_or("");
        let theirs_str = std::str::from_utf8(&v[m_end..t_end]).unwrap_or("");
        merge3(base_str, mine_str, theirs_str)
    });

    OUTPUT_BYTES.with(|buf| {
        let mut out = buf.borrow_mut();
        *out = text.into_bytes();
        out.len()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge3_non_overlapping_and_conflict_editor_wins() {
        let base = "a\nb\nc\nd\ne\n";
        assert_eq!(
            merge3(base, "a\nB\nc\nd\ne\n", "a\nb\nc\nD\ne\n"),
            "a\nB\nc\nD\ne\n"
        );
        assert_eq!(
            merge3(base, "a\nmine\nc\nd\ne\n", "a\ntheirs\nc\nd\nE\n"),
            "a\nmine\nc\nd\nE\n"
        );
        assert_eq!(merge3("hello", "hello!", "sneaky\nhello"), "sneaky\nhello!");
        assert_eq!(
            merge3("a\nb\n", "a\nmine\nb\n", "a\ntheirs\nb\n"),
            "a\nmine\nb\n"
        );
    }

    #[test]
    fn unified_diff_matches_format() {
        assert_eq!(unified_diff("a\nb\nc\n", "a\nb\nc\n", 3), "");
        assert_eq!(
            unified_diff("a\nb\nc\n", "a\nB\nc\n", 1),
            "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c"
        );
        assert_eq!(unified_diff("", "hello\n", 3), "@@ -0,0 +1,1 @@\n+hello");
    }
}
