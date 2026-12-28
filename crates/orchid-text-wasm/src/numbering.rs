//! Equation numbering across a note, matching `app/src/lib/math/numbering.ts`.
//! Zero `core::fmt`, zero per-edit heap allocations, single-pass output build.

use std::collections::HashMap;

use crate::util::{FnvBuildHasher, push_u32};

#[inline]
fn is_numbered_env(name: &[u8]) -> bool {
    matches!(
        name,
        b"equation" | b"align" | b"gather" | b"multline" | b"alignat" | b"flalign"
    )
}

#[inline]
fn find_brace_arg(s: &[u8], open: usize) -> Option<usize> {
    let bytes = &s[open..];
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'}' {
            return Some(open + i);
        }
        if b == b'{' {
            return None;
        }
    }
    None
}

/// Matches JS `hasNumbering`.
#[inline]
fn has_numbering(tex: &[u8]) -> bool {
    let mut i = 0;
    while let Some(rel) = memchr::memchr(b'\\', &tex[i..]) {
        let at = i + rel;
        let rest = &tex[at + 1..];
        if rest.starts_with(b"label{") || rest.starts_with(b"eqref{") || rest.starts_with(b"ref{") {
            return true;
        }
        if let Some(after_begin) = rest.strip_prefix(b"begin{")
            && let Some(close) = memchr::memchr(b'}', after_begin)
            && is_numbered_env(&after_begin[..close])
        {
            return true;
        }
        i = at + 1;
    }
    false
}

#[derive(Clone, Copy)]
enum Shown<'a> {
    Num(u32),
    Tag(&'a [u8]),
}

impl<'a> Shown<'a> {
    #[inline]
    fn write_to(self, out: &mut Vec<u8>) {
        match self {
            Shown::Num(n) => push_u32(out, n),
            Shown::Tag(t) => out.extend_from_slice(t),
        }
    }
}

struct Row<'a> {
    labels: Vec<&'a [u8]>,
    tag: Option<&'a [u8]>,
    unnumbered: bool,
    end: usize,
}

impl<'a> Row<'a> {
    #[inline]
    fn new(end: usize) -> Self {
        Self {
            labels: Vec::new(),
            tag: None,
            unnumbered: false,
            end,
        }
    }
}

struct OpenEnv<'a> {
    is_multline: bool,
    name: &'a [u8],
    rows: Vec<Row<'a>>,
}

#[derive(Clone, Copy)]
enum EditKind<'a> {
    Notag,
    Tag(Shown<'a>),
    Ref { label: &'a [u8], eq: bool },
}

struct Edit<'a> {
    formula_idx: u32,
    from: u32,
    to: u32,
    order: u32,
    kind: EditKind<'a>,
}

#[inline]
fn record_number<'a>(
    row: &Row<'a>,
    eq_count: &mut u32,
    label_order: &mut Vec<(&'a [u8], Shown<'a>)>,
    label_map: &mut HashMap<&'a [u8], usize, FnvBuildHasher>,
) -> Shown<'a> {
    let shown = match row.tag {
        Some(t) => Shown::Tag(t),
        None => {
            *eq_count += 1;
            Shown::Num(*eq_count)
        }
    };
    for &l in &row.labels {
        if let Some(&idx) = label_map.get(l) {
            label_order[idx].1 = shown;
        } else {
            let idx = label_order.len();
            label_map.insert(l, idx);
            label_order.push((l, shown));
        }
    }
    shown
}

/// Input format in `input`:
///   `[0 .. count * 4)`: u32 LE per formula: `(tex_byte_len << 1) | (display ? 1 : 0)`
///   `[count * 4 .. input.len())`: concatenated UTF-8 bytes of all formulas
///
/// Output format:
///   `out_u32`: `[key_start, key_len, (formula_idx, tex_start, tex_len)*]`
///   `out_bytes`: modified formulas' UTF-8 bytes, followed by `key` UTF-8 bytes.
pub(super) fn number_formulas(
    input: &[u8],
    count: usize,
    out_u32: &mut Vec<u32>,
    out_bytes: &mut Vec<u8>,
) {
    out_u32.clear();
    out_bytes.clear();
    if input.len() < count * 4 {
        out_u32.extend([0, 0]);
        return;
    }

    let mut formulas: Vec<(bool, &[u8])> = Vec::with_capacity(count);
    let mut pos = count * 4;
    for i in 0..count {
        let base = i * 4;
        let word = u32::from_le_bytes([
            input[base],
            input[base + 1],
            input[base + 2],
            input[base + 3],
        ]);
        let display = (word & 1) != 0;
        let len = (word >> 1) as usize;
        let end = pos.saturating_add(len).min(input.len());
        formulas.push((display, &input[pos..end]));
        pos = end;
    }

    let mut label_order: Vec<(&[u8], Shown<'_>)> = Vec::with_capacity(count);
    let mut label_map: HashMap<&[u8], usize, FnvBuildHasher> =
        HashMap::with_capacity_and_hasher(count, FnvBuildHasher);
    let mut all_edits: Vec<Edit<'_>> = Vec::with_capacity(count * 2);
    let mut assigned: Vec<u8> = Vec::with_capacity(count * 8);
    let mut open: Vec<OpenEnv<'_>> = Vec::with_capacity(4);
    let mut tags: Vec<Shown<'_>> = Vec::with_capacity(8);
    let mut eq_count: u32 = 0;

    for (i, &(display, tex)) in formulas.iter().enumerate() {
        if !has_numbering(tex) {
            continue;
        }
        let fi = i as u32;
        open.clear();
        tags.clear();
        let mut outside = Row::new(tex.len());
        let mut depth: usize = 0;
        let mut order: u32 = 0;

        let mut scan = 0;
        while let Some(rel) = memchr::memchr(b'\\', &tex[scan..]) {
            let at = scan + rel;
            let rest = &tex[at + 1..];
            let Some(&first) = rest.first() else { break };
            match first {
                b'\\' => {
                    if depth == 0
                        && let Some(env) = open.last_mut()
                    {
                        env.rows.last_mut().unwrap().end = at;
                        env.rows.push(Row::new(usize::MAX));
                    }
                    scan = at + 2;
                }
                b'b' if rest.starts_with(b"begin{") => {
                    let arg_start = at + 7;
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        let name = &tex[arg_start..close];
                        if is_numbered_env(name) && depth == 0 {
                            open.push(OpenEnv {
                                is_multline: name == b"multline",
                                name,
                                rows: vec![Row::new(usize::MAX)],
                            });
                        } else if !open.is_empty() {
                            depth += 1;
                        }
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b'e' if rest.starts_with(b"end{") => {
                    let arg_start = at + 5;
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        let name = &tex[arg_start..close];
                        if depth > 0 {
                            depth -= 1;
                        } else if let Some(mut env) = open.pop_if(|e| e.name == name) {
                            env.rows.last_mut().unwrap().end = at;
                            if env.is_multline {
                                let row_count = env.rows.len();
                                for r in &env.rows[..row_count - 1] {
                                    if !r.unnumbered && r.tag.is_none() {
                                        all_edits.push(Edit {
                                            formula_idx: fi,
                                            from: r.end as u32,
                                            to: r.end as u32,
                                            order,
                                            kind: EditKind::Notag,
                                        });
                                        order += 1;
                                    }
                                }
                                let last_end = env.rows[row_count - 1].end;
                                let mut combined = Row::new(last_end);
                                for r in env.rows {
                                    combined.labels.extend(r.labels);
                                    if combined.tag.is_none() {
                                        combined.tag = r.tag;
                                    }
                                    combined.unnumbered |= r.unnumbered;
                                }
                                if !combined.unnumbered {
                                    let shown = record_number(
                                        &combined,
                                        &mut eq_count,
                                        &mut label_order,
                                        &mut label_map,
                                    );
                                    if combined.tag.is_none() {
                                        all_edits.push(Edit {
                                            formula_idx: fi,
                                            from: combined.end as u32,
                                            to: combined.end as u32,
                                            order,
                                            kind: EditKind::Tag(shown),
                                        });
                                        order += 1;
                                    }
                                    tags.push(shown);
                                }
                            } else {
                                for r in &env.rows {
                                    if r.unnumbered {
                                        continue;
                                    }
                                    let shown = record_number(
                                        r,
                                        &mut eq_count,
                                        &mut label_order,
                                        &mut label_map,
                                    );
                                    if r.tag.is_none() {
                                        all_edits.push(Edit {
                                            formula_idx: fi,
                                            from: r.end as u32,
                                            to: r.end as u32,
                                            order,
                                            kind: EditKind::Tag(shown),
                                        });
                                        order += 1;
                                    }
                                    tags.push(shown);
                                }
                            }
                        }
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b'e' if rest.starts_with(b"eqref{") => {
                    let arg_start = at + 7;
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        all_edits.push(Edit {
                            formula_idx: fi,
                            from: at as u32,
                            to: (close + 1) as u32,
                            order,
                            kind: EditKind::Ref {
                                label: &tex[arg_start..close],
                                eq: true,
                            },
                        });
                        order += 1;
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b'r' if rest.starts_with(b"ref{") => {
                    let arg_start = at + 5;
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        all_edits.push(Edit {
                            formula_idx: fi,
                            from: at as u32,
                            to: (close + 1) as u32,
                            order,
                            kind: EditKind::Ref {
                                label: &tex[arg_start..close],
                                eq: false,
                            },
                        });
                        order += 1;
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b'l' if rest.starts_with(b"label{") => {
                    let arg_start = at + 7;
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        let row = open
                            .last_mut()
                            .and_then(|e| e.rows.last_mut())
                            .unwrap_or(&mut outside);
                        row.labels.push(&tex[arg_start..close]);
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b't' if rest.starts_with(b"tag{") || rest.starts_with(b"tag*{") => {
                    let arg_start = at + if rest.starts_with(b"tag*{") { 6 } else { 5 };
                    if let Some(close) = find_brace_arg(tex, arg_start) {
                        let row = open
                            .last_mut()
                            .and_then(|e| e.rows.last_mut())
                            .unwrap_or(&mut outside);
                        row.tag = Some(&tex[arg_start..close]);
                        scan = close + 1;
                    } else {
                        scan = at + 1;
                    }
                }
                b'n' if rest.starts_with(b"notag")
                    && !rest.get(5).is_some_and(u8::is_ascii_alphabetic) =>
                {
                    let row = open
                        .last_mut()
                        .and_then(|e| e.rows.last_mut())
                        .unwrap_or(&mut outside);
                    row.unnumbered = true;
                    scan = at + 6;
                }
                b'n' if rest.starts_with(b"nonumber")
                    && !rest.get(8).is_some_and(u8::is_ascii_alphabetic) =>
                {
                    let row = open
                        .last_mut()
                        .and_then(|e| e.rows.last_mut())
                        .unwrap_or(&mut outside);
                    row.unnumbered = true;
                    scan = at + 9;
                }
                _ => scan = at + 1,
            }
        }

        if !outside.labels.is_empty() || outside.tag.is_some() {
            let shown = record_number(&outside, &mut eq_count, &mut label_order, &mut label_map);
            if outside.tag.is_none() && display {
                all_edits.push(Edit {
                    formula_idx: fi,
                    from: tex.len() as u32,
                    to: tex.len() as u32,
                    order,
                    kind: EditKind::Tag(shown),
                });
            }
            tags.push(shown);
        }
        if !tags.is_empty() {
            if !assigned.is_empty() {
                assigned.push(b';');
            }
            push_u32(&mut assigned, fi);
            assigned.push(b':');
            for (ti, &t) in tags.iter().enumerate() {
                if ti > 0 {
                    assigned.push(b',');
                }
                t.write_to(&mut assigned);
            }
        }
    }

    // Reserve first two u32 slots for key_start, key_len.
    out_u32.extend([0, 0]);
    // Group edits by formula_idx (already emitted in ascending formula_idx order!).
    // Within each formula, edits are ordered in forward `from` order except maybe
    // duplicate `from` (unlikely); sort only if out of order.
    let mut ei = 0;
    while ei < all_edits.len() {
        let fi = all_edits[ei].formula_idx;
        let group_start = ei;
        while ei < all_edits.len() && all_edits[ei].formula_idx == fi {
            ei += 1;
        }
        let group = &mut all_edits[group_start..ei];
        let mut sorted = true;
        for w in group.windows(2) {
            if w[0].from > w[1].from || (w[0].from == w[1].from && w[0].order < w[1].order) {
                sorted = false;
                break;
            }
        }
        if !sorted {
            group.sort_by(|a, b| a.from.cmp(&b.from).then(b.order.cmp(&a.order)));
        }
        let tex = formulas[fi as usize].1;
        let start = out_bytes.len() as u32;
        let mut cursor = 0usize;
        for e in group.iter() {
            let ef = e.from as usize;
            let et = e.to as usize;
            if ef > cursor {
                out_bytes.extend_from_slice(&tex[cursor..ef]);
            }
            match e.kind {
                EditKind::Notag => out_bytes.extend_from_slice(b"\\notag"),
                EditKind::Tag(shown) => {
                    out_bytes.extend_from_slice(b"\\tag{");
                    shown.write_to(out_bytes);
                    out_bytes.push(b'}');
                }
                EditKind::Ref { label, eq } => {
                    out_bytes.extend_from_slice(if eq { b"\\text{(" } else { b"\\text{" });
                    if let Some(&idx) = label_map.get(label) {
                        label_order[idx].1.write_to(out_bytes);
                    } else {
                        out_bytes.extend_from_slice(b"??");
                    }
                    out_bytes.extend_from_slice(if eq { b")}" } else { b"}" });
                }
            }
            cursor = et;
        }
        if cursor < tex.len() {
            out_bytes.extend_from_slice(&tex[cursor..]);
        }
        let len = (out_bytes.len() as u32) - start;
        out_u32.extend([fi, start, len]);
    }

    let key_start = out_bytes.len() as u32;
    out_bytes.extend_from_slice(&assigned);
    out_bytes.push(b'|');
    for (li, &(k, v)) in label_order.iter().enumerate() {
        if li > 0 {
            out_bytes.push(b',');
        }
        out_bytes.extend_from_slice(k);
        out_bytes.push(b'=');
        v.write_to(out_bytes);
    }
    let key_len = (out_bytes.len() as u32) - key_start;
    out_u32[0] = key_start;
    out_u32[1] = key_len;
}
