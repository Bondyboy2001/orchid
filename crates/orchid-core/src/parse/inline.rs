//! Scanner for Obsidian inline syntax on text outside excluded ranges.

use std::ops::Range;

use super::{LineIndex, Link, LinkKind, ParsedNote, Tag};

/// `%%comment%%` ranges (possibly multi-line) that start outside code.
/// An unclosed `%%` comments out the rest of the note, as in Obsidian.
pub(super) fn comment_ranges(body: &str, code: &[Range<usize>]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut ci = 0;
    while let Some(found) = body[i..].find("%%") {
        let start = i + found;
        while ci < code.len() && code[ci].end <= start {
            ci += 1;
        }
        if let Some(r) = code.get(ci).filter(|r| r.contains(&start)) {
            i = r.end.max(start + 2);
            continue;
        }
        let end = match body[start + 2..].find("%%") {
            Some(e) => start + 2 + e + 2,
            None => body.len(),
        };
        out.push(start..end);
        i = end;
    }
    out
}

/// A combining mark counts: a decomposed `é` is a letter.
pub(super) fn is_tag_char(c: char) -> bool {
    c.is_alphanumeric()
        || matches!(c, '_' | '-' | '/')
        || unicode_normalization::char::is_combining_mark(c)
}

pub(super) fn scan(
    body: &str,
    base: usize,
    excluded: &[Range<usize>],
    lines: &LineIndex<'_>,
    note: &mut ParsedNote,
) {
    let bytes = body.as_bytes();
    let mut ex = excluded.iter().peekable();
    let mut i = 0;
    while i < bytes.len() {
        while ex.peek().is_some_and(|r| r.end <= i) {
            ex.next();
        }
        if let Some(r) = ex.peek()
            && r.start <= i
        {
            i = r.end;
            continue;
        }
        let next_excluded = ex.peek().map_or(bytes.len(), |r| r.start);
        while i < next_excluded {
            let Some(rel) = memchr::memchr3(b'[', b'!', b'#', &bytes[i..next_excluded]) else {
                i = next_excluded;
                break;
            };
            i += rel;
            match bytes[i] {
                b'[' if i + 1 < next_excluded && bytes[i + 1] == b'[' => {
                    if let Some(end) = wikilink(body, i, false, next_excluded, base, lines, note) {
                        i = end;
                        continue;
                    }
                }
                b'!' if i + 2 < next_excluded && bytes[i + 1] == b'[' && bytes[i + 2] == b'[' => {
                    if let Some(end) = wikilink(body, i + 1, true, next_excluded, base, lines, note)
                    {
                        i = end;
                        continue;
                    }
                }
                b'#' => {
                    if let Some(end) = tag(body, i, note) {
                        i = end;
                        continue;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
}

/// Offset of the `]]` closing a wikilink whose text starts at `from`, or
/// `None` if a newline or another `[[` comes first. Stopping there keeps
/// scanning linear: the outer loop resumes at that next `[[`.
fn find_close(bytes: &[u8], from: usize, limit: usize) -> Option<usize> {
    let mut i = from;
    while i + 1 < limit {
        let rel = memchr::memchr3(b'\n', b']', b'[', &bytes[i..limit - 1])?;
        i += rel;
        match (bytes[i], bytes[i + 1]) {
            (b'\n', _) => return None,
            (b']', b']') => return Some(i),
            (b'[', b'[') => return None,
            _ => i += 1,
        }
    }
    None
}

/// `start` points at the first `[` of `[[`. Returns the byte offset after `]]`.
fn wikilink(
    body: &str,
    start: usize,
    embed: bool,
    limit: usize,
    base: usize,
    lines: &LineIndex<'_>,
    note: &mut ParsedNote,
) -> Option<usize> {
    let inner_start = start + 2;
    let close = find_close(body.as_bytes(), inner_start, limit)?;
    let inner = &body[inner_start..close];
    // `|alias` is not part of the target; `\|` is the table-safe separator.
    let written = inner.find('|').map_or(inner, |p| &inner[..p]);
    let target_part = written.strip_suffix('\\').unwrap_or(written);
    // Nor is `#subpath`, but `[[#Heading]]` alone links to this note.
    let (target_raw, has_subpath) = match target_part.find('#') {
        Some(p) => (&target_part[..p], true),
        None => (target_part, false),
    };
    let lead = target_raw.len() - target_raw.trim_start().len();
    let target = target_raw.trim();
    if target.is_empty() && !has_subpath {
        return None;
    }
    let span_start = base + inner_start + lead;
    let (line, col) = lines.locate(base + if embed { start - 1 } else { start });
    note.links.push(Link {
        kind: if embed {
            LinkKind::Embed
        } else {
            LinkKind::Wiki
        },
        target: target.to_string(),
        line,
        col,
        target_span: span_start..span_start + target.len(),
        is_wiki_syntax: true,
    });
    Some(close + 2)
}

/// `#tag`: preceded by start or whitespace; letters, digits, `_`, `-`, `/`;
/// not purely numeric (so `#1` and `#2024` are not tags, matching Obsidian).
fn tag(body: &str, start: usize, note: &mut ParsedNote) -> Option<usize> {
    let rest = &body[start + 1..];
    let first = *rest.as_bytes().first()?;
    if first < 0x80 && !(first.is_ascii_alphanumeric() || matches!(first, b'_' | b'-' | b'/')) {
        return None;
    }
    if !after_space(body, start) {
        return None;
    }
    let len: usize = rest
        .chars()
        .take_while(|&c| is_tag_char(c))
        .map(char::len_utf8)
        .sum();
    let name = rest[..len].trim_end_matches('/');
    if !super::is_tag_name(name) {
        return None;
    }
    note.tags.push(Tag {
        tag: name.to_string(),
    });
    Some(start + 1 + len)
}

/// Whether the byte at `at` starts the text or follows whitespace.
fn after_space(body: &str, at: usize) -> bool {
    body[..at]
        .chars()
        .next_back()
        .is_none_or(char::is_whitespace)
}
