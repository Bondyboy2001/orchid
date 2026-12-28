//! Shared byte/UTF-16 scanning helpers for `orchid-text-wasm`.

use std::hash::{BuildHasher, Hasher};

use crate::js_space::js_space;

#[derive(Default)]
pub(super) struct FnvHasher(u64);

impl Hasher for FnvHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = if self.0 == 0 {
            0xcbf2_9ce4_8422_2325
        } else {
            self.0
        };
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        self.0 = h;
    }
}

#[derive(Default, Clone, Copy)]
pub(super) struct FnvBuildHasher;

impl BuildHasher for FnvBuildHasher {
    type Hasher = FnvHasher;
    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FnvHasher::default()
    }
}

/// Number of UTF-16 code units in a valid UTF-8 byte slice.
/// Computes `len - continuation_bytes + four_byte_leads`.
#[inline]
pub(super) fn utf16_len(bytes: &[u8]) -> usize {
    let mut len = bytes.len();
    for &b in bytes {
        if b >= 0x80 {
            if (b & 0xC0) == 0x80 {
                len -= 1;
            } else if b >= 0xF0 {
                len += 1;
            }
        }
    }
    len
}

#[inline]
pub(super) fn is_ascii_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\x0b' | b'\x0c' | b'\r')
}

#[inline]
pub(super) fn decode_utf8_at(bytes: &[u8], i: usize) -> Option<char> {
    let b = *bytes.get(i)?;
    if b < 0x80 {
        return Some(b as char);
    }
    let width = if b < 0xE0 {
        2
    } else if b < 0xF0 {
        3
    } else {
        4
    };
    let end = (i + width).min(bytes.len());
    std::str::from_utf8(&bytes[i..end]).ok()?.chars().next()
}

#[inline]
pub(super) fn is_js_ws_byte_at(bytes: &[u8], i: usize) -> Option<usize> {
    let b = *bytes.get(i)?;
    if b < 0x80 {
        if is_ascii_ws(b) { Some(1) } else { None }
    } else {
        let c = decode_utf8_at(bytes, i)?;
        if js_space(c) {
            Some(c.len_utf8())
        } else {
            None
        }
    }
}

#[inline]
pub(super) fn trim_start_js(bytes: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 {
            if is_ascii_ws(b) {
                i += 1;
                continue;
            }
            return &bytes[i..];
        }
        let Some(c) = decode_utf8_at(bytes, i) else {
            return &bytes[i..];
        };
        if js_space(c) {
            i += c.len_utf8();
            continue;
        }
        return &bytes[i..];
    }
    &[]
}

#[inline]
pub(super) fn trim_end_js(bytes: &[u8]) -> &[u8] {
    let mut end = bytes.len();
    while end > 0 {
        let b = bytes[end - 1];
        if b < 0x80 {
            if is_ascii_ws(b) {
                end -= 1;
                continue;
            }
            return &bytes[..end];
        }
        // Step back at most 4 bytes to the UTF-8 lead byte of the last codepoint.
        let mut start = end - 1;
        while start > 0 && end - start < 4 && (bytes[start] & 0xC0) == 0x80 {
            start -= 1;
        }
        let Ok(s) = std::str::from_utf8(&bytes[start..end]) else {
            return &bytes[..end];
        };
        let Some(c) = s.chars().next_back() else {
            return &bytes[..end];
        };
        if js_space(c) {
            end -= c.len_utf8();
            continue;
        }
        return &bytes[..end];
    }
    &[]
}

#[inline]
pub(super) fn trim_js(bytes: &[u8]) -> &[u8] {
    trim_end_js(trim_start_js(bytes))
}

/// Matches `/^[ \t>]*(`{3,}|~{3,})/` and returns `(marker_byte, marker_len)`.
#[inline]
pub(super) fn fence_marker(line: &[u8]) -> Option<(u8, usize)> {
    let mut i = 0;
    while i < line.len() && matches!(line[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    let ch = *line.get(i)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut len = 1;
    while i + len < line.len() && line[i + len] == ch {
        len += 1;
    }
    if len >= 3 { Some((ch, len)) } else { None }
}

/// Tracks fenced code line by line (matches the frontend's `fenceReader()`).
#[derive(Default)]
pub(super) struct Fence(Option<(u8, usize)>);

impl Fence {
    /// Whether `line` is part of a fenced block, its opening and closing
    /// markers included.
    #[inline]
    pub(super) fn covers(&mut self, line: &[u8]) -> bool {
        let Some((ch, width)) = fence_marker(line) else {
            return self.0.is_some();
        };
        match self.0 {
            None => self.0 = Some((ch, width)),
            Some((open, min)) if open == ch && width >= min => self.0 = None,
            Some(_) => {}
        }
        true
    }
}

/// Matches JS `` /(`+)[^`]*?\1/g `` starting at a backtick at `start`, blanking the
/// matched span with spaces and returning the next index to inspect.
#[inline]
pub(super) fn blank_backtick_at(out: &mut [u8], start: usize) -> usize {
    let len = out.len();
    let mut run = 1;
    while start + run < len && out[start + run] == b'`' {
        run += 1;
    }
    let after_open = start + run;
    if let Some(rel) = memchr::memchr(b'`', &out[after_open..]) {
        let close = after_open + rel;
        let mut close_run = 1;
        while close + close_run < len && out[close + close_run] == b'`' {
            close_run += 1;
        }
        if close_run >= run {
            out[start..close + run].fill(b' ');
            return close + run;
        }
    }
    if run >= 2 {
        let m_end = start + (run / 2) * 2;
        out[start..m_end].fill(b' ');
        m_end
    } else {
        after_open
    }
}

/// Matches JS `` /(`+)[^`]*?\1/g `` and replaces matched spans with ASCII spaces
/// (preserving byte offsets of all unmatched text).
/// Always compute UTF-16 offsets from the ORIGINAL slice, not the blanked copy.
#[inline]
pub(super) fn blank_inline_code(line: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.extend_from_slice(line);
    let mut i = 0;
    while let Some(rel) = memchr::memchr(b'`', &out[i..]) {
        i = blank_backtick_at(out, i + rel);
    }
}

/// Incremental UTF-16 offset cursor within a single line slice.
/// Avoids re-scanning `line[..col]` from 0 for every match on a non-ASCII line.
pub(super) struct LineUtf16<'a> {
    line: &'a [u8],
    base_u16: usize,
    has_non_ascii: bool,
    last_byte: usize,
    last_u16: usize,
}

impl<'a> LineUtf16<'a> {
    #[inline]
    pub(super) fn new(line: &'a [u8], base_u16: usize, has_non_ascii: bool) -> Self {
        Self {
            line,
            base_u16,
            has_non_ascii,
            last_byte: 0,
            last_u16: 0,
        }
    }

    #[inline]
    pub(super) fn col(&mut self, byte_col: usize) -> u32 {
        if !self.has_non_ascii {
            return (self.base_u16 + byte_col) as u32;
        }
        if byte_col >= self.last_byte {
            self.last_u16 += utf16_len(&self.line[self.last_byte..byte_col]);
        } else {
            self.last_u16 = utf16_len(&self.line[..byte_col]);
        }
        self.last_byte = byte_col;
        (self.base_u16 + self.last_u16) as u32
    }
}

/// Appends decimal representation of `n` to `out` without `core::fmt`.
#[inline]
pub(super) fn push_u32(out: &mut Vec<u8>, mut n: u32) {
    if n < 10 {
        out.push(b'0' + n as u8);
        return;
    }
    let mut tmp = [0u8; 10];
    let mut i = 10;
    while n > 0 {
        i -= 1;
        tmp[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    out.extend_from_slice(&tmp[i..]);
}

#[inline]
pub(super) fn swar_has_byte(w: u64, b: u8) -> u64 {
    let v = w ^ (b as u64).wrapping_mul(0x0101_0101_0101_0101);
    v.wrapping_sub(0x0101_0101_0101_0101) & !v & 0x8080_8080_8080_8080
}

#[inline]
pub(super) fn swar_has_digit_ascii(w: u64) -> u64 {
    let ge_30 = (w | 0x8080_8080_8080_8080).wrapping_sub(0x3030_3030_3030_3030);
    let le_39 = !w.wrapping_add(0x4646_4646_4646_4646);
    ge_30 & le_39 & 0x8080_8080_8080_8080
}
