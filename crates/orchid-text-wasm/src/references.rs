//! Cross-reference scanner matching `app/src/lib/editor/crossReferences.ts`.
//! Uses a single-pass byte-flag line scanner + incremental UTF-16 offset cursor
//! + lookup-table keyword dispatch to avoid redundant passes over each line.

use crate::util::{
    LineUtf16, blank_backtick_at, blank_inline_code, fence_marker, is_js_ws_byte_at, swar_has_byte,
    swar_has_digit_ascii, trim_end_js, trim_js, trim_start_js, utf16_len,
};

// Output record tags in `OUTPUT_U32`:
// 1: TARGET_EQUATION_TAG   [1, math_from, label_from, label_to]
// 2: TARGET_EQUATION_LABEL [2, math_from, label_from, label_to]
// 3: MATH_END              [3, math_end]
// 4: TARGET_HEADING        [4, from, to, num_from, num_to, title_from, title_to]
// 5: TARGET_FIG_TABLE      [5, kind(0=F,1=T), from, to, title_from, title_to, label_from, label_to]
// 6: TARGET_BOX            [6, from, to, title_from, title_to, kind_from, kind_to, label_from, label_to]
// 7: MENTION_FIG_TABLE     [7, kind(0=F,1=T), from, to, label_from, label_to]
// 8: MENTION_EQ            [8, from, to, label_from, label_to]
// 9: MENTION_BOX           [9, from, to, kind_from, kind_to, label_from, label_to]
// 10: MENTION_SEC          [10, from, to, label_from, label_to]
// 11: MENTION_EQREF        [11, from, to, label_from, label_to]

const F_NON_ASCII: u8 = 1 << 0;
const F_BACKTICK: u8 = 1 << 1;
const F_TILDE: u8 = 1 << 2;
const F_DOLLAR: u8 = 1 << 3;
const F_HASH: u8 = 1 << 4;
const F_LBRACK: u8 = 1 << 5;
const F_BACKSLASH: u8 = 1 << 6;
const F_DIGIT: u8 = 1 << 7;

const LINE_FLAGS: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        let mut f = 0u8;
        if i >= 128 {
            f |= F_NON_ASCII;
        } else {
            let b = i as u8;
            if b == b'`' {
                f |= F_BACKTICK;
            } else if b == b'~' {
                f |= F_TILDE;
            } else if b == b'$' {
                f |= F_DOLLAR;
            } else if b == b'#' {
                f |= F_HASH;
            } else if b == b'[' {
                f |= F_LBRACK;
            } else if b == b'\\' {
                f |= F_BACKSLASH;
            } else if b.is_ascii_digit() {
                f |= F_DIGIT;
            }
        }
        t[i] = f;
        i += 1;
    }
    t
};

// Trigger byte class for prose scanning: 0 = skip immediately.
const K_FIG_TAB: u8 = 1; // f, t
const K_EQ_EX: u8 = 2; // e
const K_PAREN: u8 = 3; // (
const K_BOX_SEC: u8 = 4; // d, l, p, c, s

const KW_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    t[b'f' as usize] = K_FIG_TAB;
    t[b'F' as usize] = K_FIG_TAB;
    t[b't' as usize] = K_FIG_TAB;
    t[b'T' as usize] = K_FIG_TAB;
    t[b'e' as usize] = K_EQ_EX;
    t[b'E' as usize] = K_EQ_EX;
    t[b'(' as usize] = K_PAREN;
    t[b'd' as usize] = K_BOX_SEC;
    t[b'D' as usize] = K_BOX_SEC;
    t[b'l' as usize] = K_BOX_SEC;
    t[b'L' as usize] = K_BOX_SEC;
    t[b'p' as usize] = K_BOX_SEC;
    t[b'P' as usize] = K_BOX_SEC;
    t[b'c' as usize] = K_BOX_SEC;
    t[b'C' as usize] = K_BOX_SEC;
    t[b's' as usize] = K_BOX_SEC;
    t[b'S' as usize] = K_BOX_SEC;
    t
};

#[inline]
fn scan_line(input: &[u8], start: usize) -> (usize, u8) {
    let len = input.len();
    let mut p = start;
    let mut flags = 0u8;
    while p + 8 <= len {
        let w = u64::from_le_bytes([
            input[p],
            input[p + 1],
            input[p + 2],
            input[p + 3],
            input[p + 4],
            input[p + 5],
            input[p + 6],
            input[p + 7],
        ]);
        let non_ascii = w & 0x8080_8080_8080_8080;
        let hit = swar_has_byte(w, b'\n')
            | swar_has_byte(w, b'`')
            | swar_has_byte(w, b'~')
            | swar_has_byte(w, b'$')
            | swar_has_byte(w, b'#')
            | swar_has_byte(w, b'\\')
            | swar_has_byte(w, b'[')
            | non_ascii
            | if non_ascii == 0 {
                swar_has_digit_ascii(w)
            } else {
                0
            };
        if hit == 0 {
            p += 8;
            continue;
        }
        let end = p + 8;
        while p < end {
            let b = input[p];
            if b == b'\n' {
                return (p, flags);
            }
            flags |= LINE_FLAGS[b as usize];
            p += 1;
        }
    }
    while p < len {
        let b = input[p];
        if b == b'\n' {
            return (p, flags);
        }
        flags |= LINE_FLAGS[b as usize];
        p += 1;
    }
    (p, flags)
}

#[inline]
fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_wb_start(s: &[u8], i: usize) -> bool {
    i == 0 || !is_word(s[i - 1])
}

#[inline]
fn is_wb_end(s: &[u8], i: usize) -> bool {
    i == s.len() || !is_word(s[i])
}

#[inline]
fn skip_ht(s: &[u8], mut i: usize) -> usize {
    while i < s.len() && matches!(s[i], b' ' | b'\t') {
        i += 1;
    }
    i
}

#[inline]
fn skip_ws(s: &[u8], mut i: usize) -> usize {
    while let Some(n) = is_js_ws_byte_at(s, i) {
        i += n;
    }
    i
}

#[inline]
fn scan_digits(s: &[u8], mut i: usize) -> usize {
    while i < s.len() && s[i].is_ascii_digit() {
        i += 1;
    }
    i
}

#[inline]
fn scan_dotted_num(s: &[u8], i: usize) -> Option<usize> {
    let mut end = scan_digits(s, i);
    if end == i {
        return None;
    }
    while s.get(end) == Some(&b'.') {
        let next = scan_digits(s, end + 1);
        if next == end + 1 {
            break;
        }
        end = next;
    }
    Some(end)
}

#[inline]
fn scan_num_opt_letter(s: &[u8], i: usize) -> Option<usize> {
    let mut end = scan_dotted_num(s, i)?;
    if s.get(end).is_some_and(u8::is_ascii_alphabetic) {
        end += 1;
    }
    Some(end)
}

#[inline]
fn scan_fig_label(s: &[u8], i: usize, allow_space_e: bool) -> Option<usize> {
    if let Some(&b) = s.get(i) {
        let prefix_ok = matches!(b.to_ascii_lowercase(), b'f' | b't')
            || (allow_space_e && (b == b' ' || b.eq_ignore_ascii_case(&b'e')));
        if prefix_ok {
            let mut j = i + 1;
            if s.get(j) == Some(&b'.') {
                j += 1;
            }
            let alnum_start = j;
            while j < s.len() && s[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j > alnum_start && s.get(j) == Some(&b'.') {
                let d_start = j + 1;
                let mut d_end = scan_digits(s, d_start);
                if d_end > d_start {
                    if s.get(d_end).is_some_and(u8::is_ascii_alphabetic) {
                        d_end += 1;
                    }
                    return Some(d_end);
                }
            }
        }
    }
    scan_num_opt_letter(s, i)
}

#[inline]
fn scan_eq_tag_label(s: &[u8], i: usize) -> Option<usize> {
    let try_prefix = |start: usize| -> Option<usize> {
        let mut j = start;
        while j < s.len() && s[j].is_ascii_alphanumeric() {
            j += 1;
        }
        if j > start && s.get(j) == Some(&b'.') {
            let d_end = scan_digits(s, j + 1);
            if d_end > j + 1 {
                return Some(d_end);
            }
        }
        None
    };
    if s.get(i).is_some_and(|b| b.eq_ignore_ascii_case(&b'e')) {
        let after_e = i + 1 + usize::from(s.get(i + 1) == Some(&b'.'));
        if let Some(end) = try_prefix(after_e) {
            return Some(end);
        }
    }
    try_prefix(i).or_else(|| scan_dotted_num(s, i))
}

#[inline]
fn scan_eq_text_label(s: &[u8], i: usize) -> Option<usize> {
    if !s.get(i).is_some_and(|b| b.eq_ignore_ascii_case(&b'e')) {
        return None;
    }
    let mut j = i + 1;
    if s.get(j) == Some(&b'.') {
        j += 1;
    }
    let alnum = j;
    while j < s.len() && s[j].is_ascii_alphanumeric() {
        j += 1;
    }
    if j > alnum && s.get(j) == Some(&b'.') {
        let d_end = scan_digits(s, j + 1);
        if d_end > j + 1 {
            return Some(d_end);
        }
    }
    None
}

fn find_equation_tag(line: &[u8]) -> Option<(usize, usize)> {
    let mut i = 0;
    while let Some(rel) = memchr::memchr2(b'\\', b'(', &line[i..]) {
        let at = i + rel;
        let rest = &line[at..];
        if rest[0] == b'\\' {
            if rest.len() >= 6 && rest[..4].eq_ignore_ascii_case(b"\\tag") {
                let open = if rest.get(4) == Some(&b'{') {
                    Some(5)
                } else if rest.get(4) == Some(&b'*') && rest.get(5) == Some(&b'{') {
                    Some(6)
                } else {
                    None
                };
                if let Some(off) = open
                    && let Some(end) = scan_eq_tag_label(line, at + off)
                    && line.get(end) == Some(&b'}')
                {
                    return Some((at + off, end));
                }
            }
        } else if rest.len() >= 12 && rest[..7].eq_ignore_ascii_case(b"(\\text{") {
            let lstart = at + 7;
            if let Some(end) = scan_eq_text_label(line, lstart)
                && line[end..].starts_with(b"})")
            {
                return Some((lstart, end));
            }
        }
        i = at + 1;
    }
    None
}

fn match_heading_num(line: &[u8]) -> Option<(usize, usize, usize, usize)> {
    let mut i = skip_ht(line, 0);
    if line.get(i) != Some(&b'#') {
        return None;
    }
    let hstart = i;
    while i < line.len() && line[i] == b'#' {
        i += 1;
    }
    if i - hstart > 6 {
        return None;
    }
    let after_h = skip_ht(line, i);
    if after_h == i {
        return None;
    }
    let mut j = after_h;
    if line[j..].len() >= 8
        && (line[j..j + 7].eq_ignore_ascii_case(b"chapter")
            || line[j..j + 7].eq_ignore_ascii_case(b"section"))
    {
        let k = skip_ws(line, j + 7);
        if k > j + 7 {
            j = k;
        }
    }
    let nend = scan_dotted_num(line, j)?;
    if nend < line.len() {
        let next = &line[nend..];
        let ok = matches!(next[0], b'.' | b':' | b')' | b'|' | b'-')
            || is_js_ws_byte_at(next, 0).is_some()
            || next.starts_with("\u{2014}".as_bytes())
            || next.starts_with("\u{2013}".as_bytes());
        if !ok {
            return None;
        }
    }
    let title = trim_js(&line[after_h..]);
    let ts = title.as_ptr() as usize - line.as_ptr() as usize;
    let te = ts + title.len();
    Some((j, nend, ts, te))
}

#[inline]
fn try_blank_md_link(out: &mut [u8], start: usize, bracket: usize) -> Option<usize> {
    let rb = bracket + 1 + memchr::memchr(b']', &out[bracket + 1..])?;
    if out.get(rb + 1) != Some(&b'(') || out[rb + 2..].starts_with(b"#)") {
        return None;
    }
    let end = rb + 2 + memchr::memchr(b')', &out[rb + 2..])? + 1;
    out[start..end].fill(b' ');
    Some(end)
}

/// Where the first `$$` in TeX `line` from `at` on is; `\$` is a dollar in the TeX
/// (`closeAt` in `syntax.ts`).
fn dollars_at(line: &[u8], at: usize) -> Option<usize> {
    let mut i = at;
    while i < line.len() {
        if line[i..].starts_with(b"$$") {
            return Some(i);
        }
        i += if line[i] == b'\\' { 2 } else { 1 };
    }
    None
}

/// Whether a `$$` at `at` starts a block (`opensMathBlock` in `syntax.ts`).
fn opens_math_block(line: &[u8], at: usize) -> bool {
    line[at..].starts_with(b"$$")
        && dollars_at(line, at + 2).is_none_or(|close| trim_end_js(&line[close + 2..]).is_empty())
}

fn blank_prose(line: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.extend_from_slice(line);
    let len = out.len();
    let mut i = 0;
    while i < len {
        match out[i] {
            b'`' => i = blank_backtick_at(out, i),
            b'$' => {
                if i + 1 < len
                    && out[i + 1] != b'$'
                    && let Some(rel) = memchr::memchr(b'$', &out[i + 1..])
                {
                    let end = i + 1 + rel + 1;
                    out[i..end].fill(b' ');
                    i = end;
                    continue;
                }
                i += 1;
            }
            b'!' if out.get(i + 1) == Some(&b'[') => {
                i = try_blank_md_link(out, i, i + 1).unwrap_or(i + 1);
            }
            b'[' => {
                if let Some(end) = try_blank_md_link(out, i, i) {
                    i = end;
                    continue;
                }
                if out.get(i + 1) == Some(&b'[')
                    && let Some(rel) = memchr::memchr(b']', &out[i + 2..])
                {
                    let mut p = i + 2 + rel;
                    while p + 1 < len {
                        if out[p] == b']' && out[p + 1] == b']' {
                            out[i..p + 2].fill(b' ');
                            i = p + 2;
                            break;
                        }
                        if let Some(r2) = memchr::memchr(b']', &out[p + 1..]) {
                            p = p + 1 + r2;
                        } else {
                            p = len;
                        }
                    }
                    if p + 1 < len {
                        continue;
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
}

#[inline]
fn caption_lookahead(s: &[u8], pos: usize, allow_ws_or_eof: bool) -> bool {
    if pos == s.len() {
        return allow_ws_or_eof;
    }
    let rest = &s[pos..];
    if rest.starts_with(b"**") || rest[0] == b':' {
        return true;
    }
    if rest[0] == b'.' && is_js_ws_byte_at(rest, 1).is_some() {
        return true;
    }
    allow_ws_or_eof && is_js_ws_byte_at(rest, 0).is_some()
}

fn match_fig_table_body(
    s: &[u8],
    i: usize,
    allow_ws_or_eof: bool,
) -> Option<(u32, usize, usize, usize, usize, usize)> {
    let (kind, klen) = if s[i..].len() >= 6 && s[i..i + 6].eq_ignore_ascii_case(b"figure") {
        (0u32, 6usize)
    } else if s[i..].len() >= 5 && s[i..i + 5].eq_ignore_ascii_case(b"table") {
        (1u32, 5usize)
    } else {
        return None;
    };
    let ls = skip_ws(s, i + klen);
    if ls == i + klen {
        return None;
    }
    let le = scan_fig_label(s, ls, false)?;
    if !caption_lookahead(s, le, allow_ws_or_eof) {
        return None;
    }
    Some((kind, i, le, ls, le, le))
}

fn match_caption_callout(s: &[u8]) -> Option<(u32, usize, usize, usize, usize, usize)> {
    let mut i = 0;
    while i < s.len() && matches!(s[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    let rest = &s[i..];
    let after_tag = if rest.len() >= 9 && rest[..9].eq_ignore_ascii_case(b"[!figure]") {
        i + 9
    } else if rest.len() >= 8 && rest[..8].eq_ignore_ascii_case(b"[!table]") {
        i + 8
    } else {
        return None;
    };
    let mut j = skip_ht(s, after_tag);
    if j == after_tag {
        return None;
    }
    if s[j..].starts_with(b"**") {
        j += 2;
    }
    match_fig_table_body(s, j, true)
}

fn match_caption(s: &[u8]) -> Option<(u32, usize, usize, usize, usize, usize)> {
    let mut i = 0;
    while i < s.len() && matches!(s[i], b' ' | b'\t' | b'>' | b'#') {
        i += 1;
    }
    if s[i..].starts_with(b"**") {
        i += 2;
    }
    match_fig_table_body(s, i, false)
}

const BOX_KINDS: [&[u8]; 6] = [
    b"theorem",
    b"definition",
    b"lemma",
    b"proposition",
    b"corollary",
    b"example",
];

#[inline]
fn match_box_kind(s: &[u8], i: usize) -> Option<usize> {
    let rest = &s[i..];
    for &k in &BOX_KINDS {
        if rest.len() >= k.len() && rest[..k.len()].eq_ignore_ascii_case(k) {
            return Some(i + k.len());
        }
    }
    None
}

fn match_box_target(s: &[u8]) -> Option<(usize, usize, usize, usize, usize, usize, usize)> {
    let mut i = 0;
    while i < s.len() && matches!(s[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    if s[i..].starts_with(b"[!")
        && let Some(rel) = memchr::memchr(b']', &s[i + 2..])
    {
        let after = i + 2 + rel + 1;
        let j = skip_ht(s, after);
        if j > after {
            i = j;
        }
    }
    if s[i..].starts_with(b"**") {
        i += 2;
    }
    let kend = match_box_kind(s, i)?;
    let ls = skip_ws(s, kend);
    if ls == kend {
        return None;
    }
    let le = scan_num_opt_letter(s, ls)?;
    if !caption_lookahead(s, le, true) {
        return None;
    }
    Some((i, le, i, kend, ls, le, le))
}

fn match_more_mention(s: &[u8], mut i: usize) -> Option<(usize, usize, usize)> {
    if s[i..].starts_with(b" (") {
        for dir in [b"left)".as_slice(), b"right)", b"center)", b"middle)"] {
            if s[i + 2..].len() >= dir.len()
                && s[i + 2..i + 2 + dir.len()].eq_ignore_ascii_case(dir)
            {
                i += 2 + dir.len();
                break;
            }
        }
    }
    let after_sep = if s.get(i) == Some(&b',') {
        let j = skip_ws(s, i + 1);
        if j == i + 1 {
            return None;
        }
        let mut k = j;
        if s[k..].len() >= 4 && s[k..k + 3].eq_ignore_ascii_case(b"and") {
            let k2 = skip_ws(s, k + 3);
            if k2 > k + 3 {
                k = k2;
            }
        } else if s[k..].len() >= 3 && s[k..k + 2].eq_ignore_ascii_case(b"or") {
            let k2 = skip_ws(s, k + 2);
            if k2 > k + 2 {
                k = k2;
            }
        }
        k
    } else if s.get(i) == Some(&b'-') {
        i + 1
    } else if s[i..].starts_with("\u{2013}".as_bytes()) || s[i..].starts_with("\u{2014}".as_bytes())
    {
        i + 3
    } else {
        let j = skip_ws(s, i);
        if j == i {
            return None;
        }
        if s[j..].len() >= 4 && s[j..j + 3].eq_ignore_ascii_case(b"and") {
            let k = skip_ws(s, j + 3);
            if k > j + 3 { k } else { return None }
        } else if s[j..].len() >= 3 && s[j..j + 2].eq_ignore_ascii_case(b"or") {
            let k = skip_ws(s, j + 2);
            if k > j + 2 { k } else { return None }
        } else {
            return None;
        }
    };
    let le = scan_num_opt_letter(s, after_sep)?;
    if !is_wb_end(s, le) {
        return None;
    }
    Some((after_sep, le, le))
}

#[inline]
fn try_emit_box(
    prose: &[u8],
    i: usize,
    skip_until: usize,
    cur: &mut LineUtf16<'_>,
    out: &mut Vec<u32>,
) -> Option<usize> {
    let kend = match_box_kind(prose, i)?;
    let ls = skip_ht(prose, kend);
    if ls == kend {
        return None;
    }
    let le = scan_num_opt_letter(prose, ls)?;
    if !is_wb_end(prose, le) {
        return None;
    }
    if i >= skip_until {
        let p_i = cur.col(i);
        let p_k = cur.col(kend);
        let p_ls = cur.col(ls);
        let p_le = cur.col(le);
        out.extend([9, p_i, p_le, p_i, p_k, p_ls, p_le]);
    }
    Some(le)
}

/// Scans a full Markdown note for cross-reference targets and mentions, emitting
/// UTF-16 offset event records into `out`.
pub(super) fn scan_references(input: &[u8], out: &mut Vec<u32>) {
    out.clear();
    let mut prose_buf: Vec<u8> = Vec::new();
    let mut no_code_buf: Vec<u8> = Vec::new();

    let mut fence: Option<(u8, usize)> = None;
    let mut math_from: Option<usize> = None;

    let mut line_start_byte = 0;
    let mut line_start_u16 = 0;
    loop {
        let (line_end_byte, flags) = scan_line(input, line_start_byte);
        let line = &input[line_start_byte..line_end_byte];
        let non_ascii = (flags & F_NON_ASCII) != 0;
        let line_len_u16 = if non_ascii {
            utf16_len(line)
        } else {
            line.len()
        };
        let line_end_u16 = line_start_u16 + line_len_u16;

        let marker = if (flags & (F_BACKTICK | F_TILDE)) != 0 {
            fence_marker(line)
        } else {
            None
        };

        if let Some((fch, flen)) = fence {
            if let Some((mch, mlen)) = marker
                && mch == fch
                && mlen >= flen
            {
                fence = None;
            }
        } else if let Some(m) = marker {
            fence = Some(m);
        } else {
            // Where a `$$` closing the block may be in this line.
            let mut close_from = 0;
            if math_from.is_none() && (flags & F_DOLLAR) != 0 {
                let mut i = 0;
                while i < line.len() && matches!(line[i], b' ' | b'\t' | b'>') {
                    i += 1;
                }
                if opens_math_block(line, i) {
                    close_from = i + 2;
                    let mut cur = LineUtf16::new(line, line_start_u16, non_ascii);
                    math_from = Some(cur.col(i) as usize);
                }
            }

            if let Some(mfrom) = math_from {
                let mut cur = LineUtf16::new(line, line_start_u16, non_ascii);
                if (flags & (F_BACKSLASH | F_DIGIT)) != 0
                    && let Some((ls, le)) = find_equation_tag(line)
                {
                    let lf = cur.col(ls);
                    let lt = cur.col(le);
                    out.extend([1, mfrom as u32, lf, lt]);
                }
                if (flags & F_BACKSLASH) != 0 {
                    let mut i = 0;
                    while let Some(rel) = memchr::memchr(b'\\', &line[i..]) {
                        let at = i + rel;
                        if line[at + 1..].starts_with(b"label{") {
                            let ls = at + 7;
                            let mut j = ls;
                            while j < line.len()
                                && line[j] != b'}'
                                && is_js_ws_byte_at(line, j).is_none()
                            {
                                j += if line[j] < 0x80 {
                                    1
                                } else {
                                    let mut n = 1;
                                    while j + n < line.len() && (line[j + n] & 0xC0) == 0x80 {
                                        n += 1;
                                    }
                                    n
                                };
                            }
                            if j > ls && line.get(j) == Some(&b'}') {
                                let lf = cur.col(ls);
                                let lt = cur.col(j);
                                out.extend([2, mfrom as u32, lf, lt]);
                                i = j + 1;
                                continue;
                            }
                        }
                        i = at + 1;
                    }
                }
                if (flags & F_DOLLAR) != 0
                    && let Some(at) = dollars_at(line, close_from)
                {
                    out.extend([3, cur.col(at)]);
                    math_from = None;
                }
            } else {
                let h_num = if (flags & F_HASH) != 0 && (flags & F_DIGIT) != 0 {
                    match_heading_num(line)
                } else {
                    None
                };
                if let Some((ns, ne, ts, te)) = h_num {
                    let mut cur = LineUtf16::new(line, line_start_u16, non_ascii);
                    let p_ns = cur.col(ns);
                    let p_ne = cur.col(ne);
                    let p_ts = cur.col(ts);
                    let p_te = cur.col(te);
                    out.extend([
                        4,
                        line_start_u16 as u32,
                        line_end_u16 as u32,
                        p_ns,
                        p_ne,
                        p_ts,
                        p_te,
                    ]);
                }

                // A line without any digit and without `\eqref{` cannot contain any target, mention, or eqRef!
                if (flags & F_DIGIT) != 0 || (flags & F_BACKSLASH) != 0 {
                    let prose: &[u8] = if (flags & (F_BACKTICK | F_DOLLAR | F_LBRACK)) != 0 {
                        blank_prose(line, &mut prose_buf);
                        &prose_buf
                    } else {
                        line
                    };

                    let mut cur = LineUtf16::new(line, line_start_u16, non_ascii);
                    let mut skip_until = 0;

                    if (flags & F_DIGIT) != 0 {
                        let heading = match_caption_callout(prose).or_else(|| match_caption(prose));
                        if let Some((kind, ts, te, ls, le, mend)) = heading {
                            skip_until = mend;
                            let p_ts = cur.col(ts);
                            let p_mend = cur.col(mend);
                            let p_te = cur.col(te);
                            let p_ls = cur.col(ls);
                            let p_le = cur.col(le);
                            out.extend([5, kind, p_ts, p_mend, p_ts, p_te, p_ls, p_le]);
                        } else if let Some((ts, te, ks, ke, ls, le, mend)) = match_box_target(prose)
                        {
                            skip_until = mend;
                            let p_ts = cur.col(ts);
                            let p_mend = cur.col(mend);
                            let p_te = cur.col(te);
                            let p_ks = cur.col(ks);
                            let p_ke = cur.col(ke);
                            let p_ls = cur.col(ls);
                            let p_le = cur.col(le);
                            out.extend([6, p_ts, p_mend, p_ts, p_te, p_ks, p_ke, p_ls, p_le]);
                        }

                        if h_num.is_none() {
                            let plen = prose.len();
                            let mut i = 0;
                            while i < plen {
                                let k = KW_LUT[prose[i] as usize];
                                if k == 0 {
                                    i += 1;
                                    continue;
                                }
                                let mut matched_end = None;
                                match k {
                                    K_FIG_TAB if is_wb_start(prose, i) => {
                                        let b = prose[i];
                                        let fig_end = if plen - i >= 6
                                            && prose[i..i + 6].eq_ignore_ascii_case(b"figure")
                                        {
                                            let plural = prose
                                                .get(i + 6)
                                                .is_some_and(|c| c.eq_ignore_ascii_case(&b's'));
                                            Some((0u32, i + 6 + usize::from(plural), plural))
                                        } else if plen - i >= 5
                                            && prose[i..i + 5].eq_ignore_ascii_case(b"table")
                                        {
                                            let plural = prose
                                                .get(i + 5)
                                                .is_some_and(|c| c.eq_ignore_ascii_case(&b's'));
                                            Some((1u32, i + 5 + usize::from(plural), plural))
                                        } else {
                                            None
                                        };
                                        if let Some((kind, after_kw, plural)) = fig_end {
                                            let mut j = skip_ht(prose, after_kw);
                                            if j > after_kw {
                                                let has_br = prose.get(j) == Some(&b'[');
                                                if has_br {
                                                    j += 1;
                                                }
                                                let fig_match = scan_fig_label(prose, j, true)
                                                    .map(|le| (j, le))
                                                    .or_else(|| {
                                                        if !has_br && j > after_kw + 1 {
                                                            scan_fig_label(prose, j - 1, true)
                                                                .map(|le| (j - 1, le))
                                                        } else {
                                                            None
                                                        }
                                                    });
                                                if let Some((mj, le)) = fig_match
                                                    && is_wb_end(prose, le)
                                                {
                                                    if i >= skip_until {
                                                        let trimmed = trim_start_js(&prose[mj..le]);
                                                        let ls = mj + (le - mj - trimmed.len());
                                                        let from_b = if has_br { ls } else { i };
                                                        let p_from = cur.col(from_b);
                                                        let p_ls = cur.col(ls);
                                                        let p_le = cur.col(le);
                                                        out.extend([
                                                            7, kind, p_from, p_le, p_ls, p_le,
                                                        ]);
                                                        if plural {
                                                            let mut mp = le;
                                                            while let Some((mls, mle, mend)) =
                                                                match_more_mention(prose, mp)
                                                            {
                                                                let p_mls = cur.col(mls);
                                                                let p_mle = cur.col(mle);
                                                                let p_mend = cur.col(mend);
                                                                out.extend([
                                                                    7, kind, p_mls, p_mend, p_mls,
                                                                    p_mle,
                                                                ]);
                                                                mp = mend;
                                                            }
                                                        }
                                                    }
                                                    matched_end = Some(le);
                                                }
                                            }
                                        }
                                        if matched_end.is_none() && matches!(b, b't' | b'T') {
                                            matched_end =
                                                try_emit_box(prose, i, skip_until, &mut cur, out);
                                        }
                                    }
                                    K_EQ_EX if is_wb_start(prose, i) => {
                                        let eq_kw = if plen - i >= 3
                                            && prose[i..i + 3].eq_ignore_ascii_case(b"eq.")
                                        {
                                            Some(i + 3)
                                        } else if plen - i >= 8
                                            && prose[i..i + 8].eq_ignore_ascii_case(b"equation")
                                        {
                                            Some(i + 8)
                                        } else {
                                            None
                                        };
                                        if let Some(after_kw) = eq_kw {
                                            let lp = skip_ws(prose, after_kw);
                                            if prose.get(lp) == Some(&b'(')
                                                && let Some(le) = scan_dotted_num(prose, lp + 1)
                                                && prose.get(le) == Some(&b')')
                                            {
                                                let end = le + 1;
                                                if i >= skip_until {
                                                    let p_i = cur.col(i);
                                                    let p_ls = cur.col(lp + 1);
                                                    let p_le = cur.col(le);
                                                    let p_end = cur.col(end);
                                                    out.extend([8, p_i, p_end, p_ls, p_le]);
                                                }
                                                matched_end = Some(end);
                                            }
                                        }
                                        if matched_end.is_none() {
                                            matched_end =
                                                try_emit_box(prose, i, skip_until, &mut cur, out);
                                        }
                                    }
                                    K_PAREN => {
                                        let ls = i + 1;
                                        let le = scan_eq_text_label(prose, ls).or_else(|| {
                                            let b = *prose.get(ls)?;
                                            if b.is_ascii_alphabetic() {
                                                if prose.get(ls + 1) == Some(&b'.') {
                                                    let de = scan_digits(prose, ls + 2);
                                                    if de > ls + 2 { Some(de) } else { None }
                                                } else {
                                                    None
                                                }
                                            } else if b.is_ascii_digit() {
                                                let de = scan_digits(prose, ls);
                                                if prose.get(de) == Some(&b'.') {
                                                    let fe = scan_digits(prose, de + 1);
                                                    if fe > de + 1 { Some(fe) } else { None }
                                                } else {
                                                    None
                                                }
                                            } else {
                                                None
                                            }
                                        });
                                        if let Some(le) = le
                                            && prose.get(le) == Some(&b')')
                                        {
                                            let end = le + 1;
                                            if i >= skip_until {
                                                let p_i = cur.col(i);
                                                let p_ls = cur.col(ls);
                                                let p_le = cur.col(le);
                                                let p_end = cur.col(end);
                                                out.extend([8, p_i, p_end, p_ls, p_le]);
                                            }
                                            matched_end = Some(end);
                                        }
                                    }
                                    K_BOX_SEC if is_wb_start(prose, i) => {
                                        matched_end =
                                            try_emit_box(prose, i, skip_until, &mut cur, out);
                                        if matched_end.is_none()
                                            && plen - i >= 7
                                            && (prose[i..i + 7].eq_ignore_ascii_case(b"section")
                                                || prose[i..i + 7].eq_ignore_ascii_case(b"chapter"))
                                        {
                                            let ls = skip_ht(prose, i + 7);
                                            if ls > i + 7
                                                && let Some(le) = scan_dotted_num(prose, ls)
                                                && is_wb_end(prose, le)
                                            {
                                                if i >= skip_until {
                                                    let p_i = cur.col(i);
                                                    let p_ls = cur.col(ls);
                                                    let p_le = cur.col(le);
                                                    out.extend([10, p_i, p_le, p_ls, p_le]);
                                                }
                                                matched_end = Some(le);
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                                i = matched_end.unwrap_or(i + 1);
                            }
                        }
                    }

                    if (flags & F_BACKSLASH) != 0 {
                        let no_code: &[u8] = if (flags & F_BACKTICK) != 0 {
                            blank_inline_code(line, &mut no_code_buf);
                            &no_code_buf
                        } else {
                            line
                        };
                        let mut i = 0;
                        while let Some(rel) = memchr::memchr(b'\\', &no_code[i..]) {
                            let bs = i + rel;
                            if no_code[bs + 1..].starts_with(b"eqref{") {
                                let ls = bs + 7;
                                let mut j = ls;
                                while j < no_code.len()
                                    && no_code[j] != b'}'
                                    && is_js_ws_byte_at(no_code, j).is_none()
                                {
                                    j += if no_code[j] < 0x80 {
                                        1
                                    } else {
                                        let mut n = 1;
                                        while j + n < no_code.len()
                                            && (no_code[j + n] & 0xC0) == 0x80
                                        {
                                            n += 1;
                                        }
                                        n
                                    };
                                }
                                if j > ls && no_code.get(j) == Some(&b'}') {
                                    let from_b = if bs > 0 && no_code[bs - 1] == b'$' {
                                        bs - 1
                                    } else {
                                        bs
                                    };
                                    let to_b =
                                        j + 1 + usize::from(no_code.get(j + 1) == Some(&b'$'));
                                    let pf = cur.col(from_b);
                                    let pls = cur.col(ls);
                                    let plt = cur.col(j);
                                    let pt = cur.col(to_b);
                                    out.extend([11, pf, pt, pls, plt]);
                                    i = to_b;
                                    continue;
                                }
                            }
                            i = bs + 1;
                        }
                    }
                }
            }
        }

        if line_end_byte >= input.len() {
            break;
        }
        line_start_byte = line_end_byte + 1;
        line_start_u16 = line_end_u16 + 1;
    }
}
