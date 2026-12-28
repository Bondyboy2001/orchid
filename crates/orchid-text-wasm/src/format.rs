use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub from: usize,
    pub to: usize,
    pub insert: String,
}

#[derive(Debug, Clone, Copy, Default)]
struct Unit {
    from_pos: usize,
    to_pos: usize,
    spaced: bool,
    frontmatter: bool,
    after_list: bool,
    // A numbered item run split from a paragraph (`num` its last item's
    // number): reads back as a list, not a paragraph.
    numbered: bool,
    num: u32,
}

#[derive(Debug, Clone, Copy)]
struct FencedInfo {
    open_line: usize,
    is_top: bool,
    last_byte: usize,
    quotes: usize,
    fence_byte: u8,
    fence_len: usize,
}

#[inline]
fn is_blank_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r')
}

#[inline]
fn is_ws_nl_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n')
}

fn blank_line(line: &str) -> bool {
    line.as_bytes().iter().all(|&b| is_blank_byte(b))
}

/// Blank as Markdown quote depth reads it: up to `depth` leading `>` prefixes plus spaces/tabs.
fn quoted_blank(line: &str, depth: usize) -> bool {
    let bytes = line.as_bytes();
    let mut i = 0;
    for _ in 0..depth {
        let mut j = i;
        while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'>' {
            i = j + 1;
        } else {
            break;
        }
    }
    bytes[i..].iter().all(|&b| is_blank_byte(b))
}

#[inline]
fn is_code_indent(line: &str) -> bool {
    let bytes = line.as_bytes();
    let mut spaces = 0usize;
    for &b in bytes.iter().take(4) {
        if b == b'\t' {
            return true;
        }
        if b == b' ' {
            spaces += 1;
        } else {
            return false;
        }
    }
    spaces == 4
}

/// The number of a numbered item line as written (`3. `, `10) `), whatever it
/// starts at; two digits at most, so `1986. A year` stays prose.
fn numbered_item(line: &str) -> Option<u32> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] == b' ' && i < 3 {
        i += 1;
    }
    let mut num: u32 = 0;
    let mut digits = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() && digits < 2 {
        num = num * 10 + u32::from(bytes[i] - b'0');
        i += 1;
        digits += 1;
    }
    if digits == 0 || i >= bytes.len() || !matches!(bytes[i], b'.' | b')') {
        return None;
    }
    i += 1;
    (i < bytes.len() && matches!(bytes[i], b' ' | b'\t')).then_some(num)
}

fn leading_blanks(text: &str) -> usize {
    let bytes = text.as_bytes();
    let Some(first) = bytes.iter().position(|&b| !is_ws_nl_byte(b)) else {
        return 0;
    };
    bytes[..first]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |nl| nl + 1)
}

fn edge_changes(text: &str) -> Vec<Change> {
    let bytes = text.as_bytes();
    let Some(last_ink) = bytes.iter().rposition(|&b| !is_ws_nl_byte(b)) else {
        return if text.is_empty() {
            Vec::new()
        } else {
            vec![Change {
                from: 0,
                to: text.len(),
                insert: String::new(),
            }]
        };
    };
    let mut changes = Vec::new();
    let lead = bytes[..last_ink]
        .iter()
        .position(|&b| !is_ws_nl_byte(b))
        .and_then(|first| {
            bytes[..first]
                .iter()
                .rposition(|&b| b == b'\n')
                .map(|p| p + 1)
        })
        .unwrap_or(0);
    if lead > 0 {
        changes.push(Change {
            from: 0,
            to: lead,
            insert: String::new(),
        });
    }
    let after_ink = last_ink + 1;
    if let Some(rel) = memchr::memchr(b'\n', &bytes[after_ink..]) {
        let end = after_ink + rel;
        if end < bytes.len() - 1 {
            changes.push(Change {
                from: end,
                to: bytes.len(),
                insert: "\n".to_string(),
            });
        }
    }
    changes
}

pub(crate) struct Lines<'a> {
    pub(crate) lines: Vec<&'a str>,
    pub(crate) starts: Vec<usize>,
}

impl<'a> Lines<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        let mut lines = Vec::new();
        let mut starts = Vec::new();
        let bytes = text.as_bytes();
        let mut at = 0usize;
        while let Some(rel) = memchr::memchr(b'\n', &bytes[at..]) {
            lines.push(&text[at..at + rel]);
            starts.push(at);
            at += rel + 1;
        }
        lines.push(&text[at..]);
        starts.push(at);
        Self { lines, starts }
    }

    fn line_at(&self, pos: usize) -> usize {
        self.starts.partition_point(|&s| s <= pos).saturating_sub(1)
    }
}

/// Detect optional YAML frontmatter at the start of `text` (which has no leading blank lines),
/// returning `(end_line_inclusive, next_line_byte_start)`.
pub(crate) fn parse_frontmatter(lines: &Lines<'_>, text_len: usize) -> Option<(usize, usize)> {
    if lines.lines.len() < 2 {
        return None;
    }
    let first = lines.lines[0].trim_end_matches([' ', '\t', '\r']);
    if first != "---" {
        return None;
    }
    let is_fence = |l: &str| {
        let t = l.trim_end_matches([' ', '\t', '\r']);
        t == "---" || t == "..."
    };
    let next = lines.lines[1];
    let looks_yaml = is_fence(next) || {
        let b = next.as_bytes();
        let starts_key =
            !b.is_empty() && (b[0].is_ascii_alphanumeric() || matches!(b[0], b'_' | b'"' | b'\''));
        starts_key
            && memchr::memchr(b':', b).is_some_and(|c| {
                b.get(c + 1)
                    .is_none_or(|&n| matches!(n, b' ' | b'\t' | b'\r'))
            })
    };
    if !looks_yaml {
        return None;
    }
    for (i, line) in lines.lines.iter().enumerate().skip(1) {
        if is_fence(line) {
            let next_start = lines.starts.get(i + 1).copied().unwrap_or(text_len);
            return Some((i, next_start));
        }
    }
    Some((lines.lines.len() - 1, text_len))
}

/// Find end byte of a `![[...]]` or `![...](...)` image starting at `i`, or None.
fn match_image_at(bytes: &[u8], i: usize) -> Option<usize> {
    if i + 2 >= bytes.len() || bytes[i] != b'!' || bytes[i + 1] != b'[' {
        return None;
    }
    if bytes[i + 2] == b'[' {
        // `![[[^\]\n]+]]`
        let mut j = i + 3;
        while j < bytes.len() && bytes[j] != b']' && bytes[j] != b'\n' {
            j += 1;
        }
        if j > i + 3 && bytes.get(j) == Some(&b']') && bytes.get(j + 1) == Some(&b']') {
            return Some(j + 2);
        }
        return None;
    }
    // `![alt](path "title")`
    let mut j = i + 2;
    while j < bytes.len() && bytes[j] != b']' && bytes[j] != b'\n' {
        j += 1;
    }
    if bytes.get(j) != Some(&b']') || bytes.get(j + 1) != Some(&b'(') {
        return None;
    }
    match_image_target(bytes, j + 2)
}

/// Find the end of `path "title")` starting at `start`. A `)` in a quoted title
/// or a balanced pair in the path doesn't end it; anything else runs to the
/// first `)`. Same as `MD_IMAGE_SRC` in `app/src/lib/editor/embeds.ts`.
fn match_image_target(bytes: &[u8], start: usize) -> Option<usize> {
    let mut balanced = None;
    let mut k = start;
    while let Some(&b) = bytes.get(k) {
        match b {
            b'\n' => break,
            b')' => {
                balanced = Some(k + 1);
                break;
            }
            b'(' => {
                let Some(len) = bytes[k + 1..].iter().position(|b| b"()\n".contains(b)) else {
                    break;
                };
                if bytes[k + 1 + len] != b')' {
                    break;
                }
                k += len + 2;
            }
            b' ' | b'\t' => {
                if let Some(end) = match_title_close(bytes, k + 1) {
                    return Some(end);
                }
                k += 1;
            }
            _ => k += 1,
        }
    }
    balanced.or_else(|| {
        let len = bytes[start..].iter().position(|b| b")\n".contains(b))?;
        (bytes[start + len] == b')').then_some(start + len + 1)
    })
}

/// Find the end of a quoted title at `i` and the `)` after it.
fn match_title_close(bytes: &[u8], i: usize) -> Option<usize> {
    let quote = *bytes.get(i).filter(|b| matches!(b, b'"' | b'\''))?;
    let mut j = i + 1;
    loop {
        match *bytes.get(j)? {
            b'\n' => return None,
            b'\\' if bytes.get(j + 1) != Some(&b'\n') => j += 2,
            b if b == quote => break,
            _ => j += 1,
        }
    }
    j += 1;
    while matches!(bytes.get(j), Some(b' ' | b'\t')) {
        j += 1;
    }
    (bytes.get(j) == Some(&b')')).then_some(j + 1)
}

fn find_images(line: &str) -> Vec<(usize, usize)> {
    let bytes = line.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0;
    while let Some(rel) = memchr::memchr(b'!', &bytes[i..]) {
        let pos = i + rel;
        if let Some(end) = match_image_at(bytes, pos) {
            spans.push((pos, end));
            i = end;
        } else {
            i = pos + 1;
        }
    }
    spans
}

fn strip_trailing_block_id_len(line: &str) -> usize {
    let bytes = line.as_bytes();
    let mut end = bytes.len();
    while end > 0 && (bytes[end - 1] == b' ' || bytes[end - 1] == b'\t') {
        end -= 1;
    }
    let Some(caret) = bytes[..end].iter().rposition(|&b| b == b'^') else {
        return bytes.len();
    };
    let tail = &bytes[caret + 1..end];
    if tail.is_empty() || !tail.iter().all(|&b| b.is_ascii_alphanumeric() || b == b'-') {
        return bytes.len();
    }
    let mut ws = caret;
    while ws > 0 && (bytes[ws - 1] == b' ' || bytes[ws - 1] == b'\t') {
        ws -= 1;
    }
    if ws < caret { ws } else { bytes.len() }
}

fn image_line(line: &str) -> bool {
    let without_id_len = strip_trailing_block_id_len(line);
    let sub = &line[..without_id_len];
    let spans = find_images(sub);
    if spans.is_empty() {
        return false;
    }
    let mut cursor = 0;
    for (s, e) in spans {
        if !sub[cursor..s].trim().is_empty() {
            return false;
        }
        cursor = e;
    }
    sub[cursor..].trim().is_empty()
}

fn match_leading_image(line: &str) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    let mut img_end = match_image_at(bytes, i)?;
    loop {
        let mut j = img_end;
        while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
            j += 1;
        }
        if j == img_end {
            break;
        }
        if let Some(next_end) = match_image_at(bytes, j) {
            img_end = next_end;
        } else {
            break;
        }
    }
    let mut rest_start = img_end;
    while rest_start < bytes.len() && (bytes[rest_start] == b' ' || bytes[rest_start] == b'\t') {
        rest_start += 1;
    }
    (rest_start < bytes.len()).then_some((img_end, rest_start))
}

fn match_trailing_image(line: &str) -> Option<(usize, usize, usize)> {
    let bytes = line.as_bytes();
    let mut trim_end = bytes.len();
    while trim_end > 0 && (bytes[trim_end - 1] == b' ' || bytes[trim_end - 1] == b'\t') {
        trim_end -= 1;
    }
    let no_id_end = strip_trailing_block_id_len(&line[..trim_end]);
    let spans = find_images(&line[..no_id_end]);
    let &(_, last_end) = spans.last()?;
    if last_end != no_id_end {
        return None;
    }
    let mut first_idx = spans.len() - 1;
    while first_idx > 0 {
        let prev_end = spans[first_idx - 1].1;
        let curr_start = spans[first_idx].0;
        if curr_start > prev_end
            && bytes[prev_end..curr_start]
                .iter()
                .all(|&b| b == b' ' || b == b'\t')
        {
            first_idx -= 1;
        } else {
            break;
        }
    }
    let img_start = spans[first_idx].0;
    let mut before_end = img_start;
    while before_end > 0 && (bytes[before_end - 1] == b' ' || bytes[before_end - 1] == b'\t') {
        before_end -= 1;
    }
    (before_end > 0).then_some((before_end, img_start, trim_end))
}

fn md_options() -> Options {
    Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_MATH
}

/// Whether a top-level `tag` is the block `part` reads as: a list for a
/// numbered part, a paragraph for any other.
fn reads_as_part(tag: &Tag<'_>, part: &Unit) -> bool {
    if part.numbered {
        matches!(tag, Tag::List(Some(_)))
    } else {
        matches!(tag, Tag::Paragraph)
    }
}

/// Whether separated `parts` still parse as themselves when separated by `\n\n`:
/// plain `Paragraph`s, except a numbered part, which reads as a list.
fn read_apart(parts: &[Unit], text: &str) -> bool {
    let total_len: usize = parts.iter().map(|p| p.to_pos - p.from_pos + 2).sum();
    let mut apart = String::with_capacity(total_len);
    for (idx, p) in parts.iter().enumerate() {
        if idx > 0 {
            apart.push_str("\n\n");
        }
        apart.push_str(&text[p.from_pos..p.to_pos]);
    }
    let mut count = 0usize;
    let mut depth = 0usize;
    let mut non_para = false;
    for event in Parser::new_ext(&apart, md_options()) {
        match event {
            Event::Start(tag) => {
                if depth > 0 {
                    depth += 1;
                    continue;
                }
                if !parts.get(count).is_some_and(|p| reads_as_part(&tag, p)) {
                    non_para = true;
                    break;
                }
                count += 1;
                depth += 1;
            }
            Event::End(_) => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    !non_para && count == parts.len()
}

fn push_text_part(parts: &mut Vec<Unit>, from_pos: usize, to_pos: usize) {
    if let Some(last) = parts.last_mut()
        && !last.spaced
        && last.to_pos + 1 == from_pos
    {
        last.to_pos = to_pos;
        return;
    }
    parts.push(Unit {
        from_pos,
        to_pos,
        spaced: false,
        ..Default::default()
    });
}

fn split_paragraph_units(
    text: &str,
    lines: &Lines<'_>,
    from: usize,
    to: usize,
    units: &mut Vec<Unit>,
) {
    let mut parts: Vec<Unit> = Vec::new();
    let mut i = from;
    while i <= to {
        let line_start = lines.starts[i];
        let line_end = line_start + lines.lines[i].len();
        let line = lines.lines[i];
        let indent_math = is_code_indent(line);

        // Single-line or multi-line `$$...$$` display math block inside a top-level Paragraph.
        if !indent_math && line.trim_start().starts_with("$$") {
            let trimmed = line.trim_start();
            let after_open = trimmed[2..].trim_end();
            if after_open.len() >= 2 && after_open.ends_with("$$") {
                parts.push(Unit {
                    from_pos: line_start,
                    to_pos: line_end,
                    spaced: true,
                    ..Default::default()
                });
                i += 1;
                continue;
            }
            if let Some(close_line) =
                (i + 1..=to).find(|&j| lines.lines[j].trim_end().ends_with("$$"))
            {
                let close_end = lines.starts[close_line] + lines.lines[close_line].len();
                parts.push(Unit {
                    from_pos: line_start,
                    to_pos: close_end,
                    spaced: true,
                    ..Default::default()
                });
                i = close_line + 1;
                continue;
            }
        }

        if let Some(last) = parts.last_mut()
            && indent_math
        {
            last.to_pos = line_end;
            i += 1;
            continue;
        }
        if image_line(line) {
            parts.push(Unit {
                from_pos: line_start,
                to_pos: line_end,
                spaced: true,
                ..Default::default()
            });
            i += 1;
            continue;
        }
        if !indent_math && let Some((img_rel_end, rest_rel_start)) = match_leading_image(line) {
            parts.push(Unit {
                from_pos: line_start,
                to_pos: line_start + img_rel_end,
                spaced: true,
                ..Default::default()
            });
            push_text_part(&mut parts, line_start + rest_rel_start, line_end);
            i += 1;
            continue;
        }
        if let Some((before_rel_end, img_rel_start, img_rel_end)) = match_trailing_image(line) {
            push_text_part(&mut parts, line_start, line_start + before_rel_end);
            parts.push(Unit {
                from_pos: line_start + img_rel_start,
                to_pos: line_start + img_rel_end,
                spaced: true,
                ..Default::default()
            });
            i += 1;
            continue;
        }
        // A numbered item after paragraph text (only a list starting at 1 is
        // parsed as one there) starts a spaced part, so it gets its blank line
        // and reads as a list; the run's next items and their continuation
        // lines stay in it. After an image part it is left as text, above.
        let item = numbered_item(line);
        let after_text = parts.last().is_some_and(|p| !p.spaced);
        if let Some(num) = item
            && after_text
        {
            parts.push(Unit {
                from_pos: line_start,
                to_pos: line_end,
                spaced: true,
                frontmatter: false,
                numbered: true,
                after_list: true,
                num,
            });
            i += 1;
            continue;
        }
        if let Some(last) = parts.last_mut()
            && last.numbered
            && (item.is_some() || line.starts_with(char::is_whitespace))
        {
            if item == Some(last.num + 1) {
                last.num = item.unwrap();
            }
            last.to_pos = line_end;
            i += 1;
            continue;
        }
        push_text_part(&mut parts, line_start, line_end);
        i += 1;
    }

    if parts.len() == 1 || read_apart(&parts, text) {
        units.extend(parts);
    } else {
        units.push(Unit {
            from_pos: lines.starts[from],
            to_pos: lines.starts[to] + lines.lines[to].len(),
            spaced: false,
            ..Default::default()
        });
    }
}

/// Whether unindented text under a list, set apart from it, would become a heading (by an
/// `===` in it) or a list of its own (`1986. A year`).
fn changes_apart(text: &str) -> bool {
    matches!(
        Parser::new_ext(text, md_options()).next(),
        Some(Event::Start(Tag::Heading { .. } | Tag::List(_)))
    )
}

/// A rule that would make text just above it a heading.
fn underline(line: &str) -> bool {
    let dashes = line.trim_start_matches(' ');
    let rest = dashes.trim_start_matches('-');
    line.len() - dashes.len() < 4 && rest.len() < dashes.len() && blank_line(rest)
}

fn parse_fence_opener(line: &str, quotes: usize) -> Option<(u8, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    for _ in 0..quotes {
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'>' {
            i += 1;
            if i < bytes.len() && bytes[i] == b' ' {
                i += 1;
            }
        }
    }
    while i < bytes.len() && !matches!(bytes[i], b'`' | b'~') {
        i += 1;
    }
    let ch = *bytes.get(i)?;
    let count = bytes[i..].iter().take_while(|&&b| b == ch).count();
    (count >= 3).then_some((ch, count))
}

fn closing_fence_offset(
    line: &str,
    quotes: usize,
    fence_byte: u8,
    fence_len: usize,
) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    for _ in 0..quotes {
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'>' {
            i += 1;
        } else {
            return None;
        }
    }
    let mut spaces = 0;
    while i < bytes.len() && bytes[i] == b' ' && spaces < 4 {
        i += 1;
        spaces += 1;
    }
    let fence_start = i;
    let count = bytes[i..].iter().take_while(|&&b| b == fence_byte).count();
    if count < fence_len {
        return None;
    }
    i += count;
    bytes[i..]
        .iter()
        .all(|&b| is_blank_byte(b))
        .then_some(fence_start)
}

fn code_block_changes(text: &str, fences: &[FencedInfo], lines: &Lines<'_>) -> Vec<Change> {
    let mut changes = Vec::new();
    for info in fences {
        let open = info.open_line;
        let close_candidate = lines.line_at(info.last_byte);
        let closed_fence_col = if close_candidate > open {
            closing_fence_offset(
                lines.lines[close_candidate],
                info.quotes,
                info.fence_byte,
                info.fence_len,
            )
        } else {
            None
        };
        let closed = closed_fence_col.is_some();
        let close = if closed {
            close_candidate
        } else if info.is_top {
            lines.lines.len()
        } else {
            lines.line_at(info.last_byte) + 1
        };

        let is_blank = |line: &str| {
            if info.quotes > 0 {
                quoted_blank(line, info.quotes)
            } else {
                blank_line(line)
            }
        };

        let mut from = open + 1;
        while from < close && is_blank(lines.lines[from]) {
            from += 1;
        }
        if from == close {
            if !closed {
                if info.is_top && from > open + 1 {
                    let to_pos = lines.starts.get(from).copied().unwrap_or(text.len());
                    changes.push(Change {
                        from: lines.starts[open + 1],
                        to: to_pos,
                        insert: String::new(),
                    });
                }
            } else if close == open + 1 {
                let prefix = &lines.lines[close][..closed_fence_col.unwrap()];
                changes.push(Change {
                    from: lines.starts[close],
                    to: lines.starts[close],
                    insert: format!("{prefix}\n"),
                });
            } else if close > open + 2 {
                changes.push(Change {
                    from: lines.starts[open + 2],
                    to: lines.starts[close],
                    insert: String::new(),
                });
            }
            continue;
        }
        if from > open + 1 {
            let to_pos = lines.starts.get(from).copied().unwrap_or(text.len());
            changes.push(Change {
                from: lines.starts[open + 1],
                to: to_pos,
                insert: String::new(),
            });
        }
        if !closed && !info.is_top {
            continue;
        }
        let mut to = close;
        while to > from && is_blank(lines.lines[to - 1]) {
            to -= 1;
        }
        let end = if closed {
            lines.starts[close]
        } else {
            text.len()
        };
        if to < close && lines.starts[to] < end {
            changes.push(Change {
                from: lines.starts[to],
                to: end,
                insert: String::new(),
            });
        }
    }
    changes
}

#[derive(Default)]
struct ParsedDoc {
    units: Vec<Unit>,
    fences: Vec<FencedInfo>,
}

fn push_unit(units: &mut Vec<Unit>, lines: &Lines<'_>, from: usize, to: usize, spaced: bool) {
    // Emit any non-blank lines skipped silently by pulldown-cmark (e.g. LinkReference definitions).
    let prev_line_after = units.last().map_or(0, |u| lines.line_at(u.to_pos) + 1);
    if prev_line_after < from {
        let mut s = prev_line_after;
        while s < from && blank_line(lines.lines[s]) {
            s += 1;
        }
        if s < from {
            let mut e = from - 1;
            while e > s && blank_line(lines.lines[e]) {
                e -= 1;
            }
            units.push(Unit {
                from_pos: lines.starts[s],
                to_pos: lines.starts[e] + lines.lines[e].len(),
                spaced: false,
                ..Default::default()
            });
        }
    }
    units.push(Unit {
        from_pos: lines.starts[from],
        to_pos: lines.starts[to] + lines.lines[to].len(),
        spaced,
        ..Default::default()
    });
}

fn trim_end_line(lines: &Lines<'_>, from: usize, mut to: usize) -> usize {
    while to > from && blank_line(lines.lines[to]) {
        to -= 1;
    }
    to
}

fn record_fence(
    out: &mut ParsedDoc,
    lines: &Lines<'_>,
    f_start: usize,
    abs_end: usize,
    qd: usize,
    is_top: bool,
) {
    let open_line = lines.line_at(f_start);
    let last_byte = abs_end.saturating_sub(1).max(f_start);
    if let Some((fb, fl)) = parse_fence_opener(lines.lines[open_line], qd) {
        out.fences.push(FencedInfo {
            open_line,
            is_top,
            last_byte,
            quotes: qd,
            fence_byte: fb,
            fence_len: fl,
        });
    }
}

/// Mask top-level `$$...$$` display-math blocks as `<!-- ... -->` HTML blocks preserving
/// exact 1:1 line indices, returning `(masked_string, sorted_math_start_lines)`.
fn mask_block_math(lines: &Lines<'_>, start_line: usize) -> Option<(String, Vec<usize>)> {
    let mut math_ranges: Vec<(usize, usize)> = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    let mut i = start_line;
    while i < lines.lines.len() {
        let line = lines.lines[i];
        let trimmed_start = line.trim_start_matches(' ');
        let indent = line.len() - trimmed_start.len();
        if let Some((f_ch, f_len)) = fence {
            if indent < 4 && closing_fence_offset(line, 0, f_ch, f_len).is_some() {
                fence = None;
            }
            i += 1;
            continue;
        }
        if indent < 4 {
            if let Some((f_ch, f_len)) = parse_fence_opener(trimmed_start, 0)
                && (trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~"))
            {
                fence = Some((f_ch, f_len));
                i += 1;
                continue;
            }
            if let Some(after_prefix) = trimmed_start.strip_prefix("$$") {
                let after = after_prefix.trim_end();
                if after.len() >= 2 && after.ends_with("$$") {
                    math_ranges.push((i, i));
                    i += 1;
                    continue;
                }
                let close = (i + 1..lines.lines.len())
                    .find(|&j| lines.lines[j].trim_end().ends_with("$$"))
                    .unwrap_or(lines.lines.len() - 1);
                math_ranges.push((i, close));
                i = close + 1;
                continue;
            }
        }
        i += 1;
    }
    if math_ranges.is_empty() {
        return None;
    }

    let mut masked = String::new();
    let mut math_lines = Vec::with_capacity(math_ranges.len());
    let mut next_math = 0;
    let mut line_idx = start_line;
    while line_idx < lines.lines.len() {
        if line_idx > start_line {
            masked.push('\n');
        }
        if let Some(&(s, e)) = math_ranges.get(next_math)
            && line_idx == s
        {
            math_lines.push(s);
            // As indented as the maths, to stay in the list item holding it.
            let line = lines.lines[s];
            let indent = &line[..line.len() - line.trim_start_matches(' ').len()];
            masked.push_str(indent);
            if s == e {
                masked.push_str("<!-- -->");
            } else {
                masked.push_str("<!--");
                for _ in s + 1..e {
                    masked.push('\n');
                    masked.push_str(indent);
                    masked.push_str("math");
                }
                masked.push('\n');
                masked.push_str(indent);
                masked.push_str("-->");
            }
            next_math += 1;
            line_idx = e + 1;
            continue;
        }
        masked.push_str(lines.lines[line_idx]);
        line_idx += 1;
    }
    Some((masked, math_lines))
}

struct ParseCursor<'a> {
    body: &'a str,
    lines: &'a Lines<'a>,
    parse_start: usize,
    sub_lines: Option<Lines<'a>>,
    line_offset: usize,
    math_lines: Vec<usize>,
    depth: usize,
    quote_depth: usize,
    top_spaced: bool,
    top_para: bool,
    fence_stack: Vec<(usize, usize, usize, bool)>,
    out: ParsedDoc,
}

impl<'a> ParseCursor<'a> {
    fn to_doc_line(&self, pos: usize) -> usize {
        match &self.sub_lines {
            Some(sl) => self.line_offset + sl.line_at(pos),
            None => self.lines.line_at(self.parse_start + pos),
        }
    }

    fn finish_top_unit(&mut self, from: usize, to: usize) {
        if !self.top_para {
            push_unit(&mut self.out.units, self.lines, from, to, self.top_spaced);
            return;
        }
        let mut para_units = Vec::new();
        split_paragraph_units(self.body, self.lines, from, to, &mut para_units);
        if let Some(first) = para_units.first() {
            let first_line = self.lines.line_at(first.from_pos);
            let first_end = self.lines.line_at(first.to_pos);
            push_unit(
                &mut self.out.units,
                self.lines,
                first_line,
                first_end,
                first.spaced,
            );
            self.out.units.pop();
        }
        self.out.units.extend(para_units);
    }

    fn on_start(&mut self, tag: &Tag<'_>, start: usize) {
        if self.depth == 0 {
            let math_start = matches!(tag, Tag::HtmlBlock)
                && self
                    .math_lines
                    .binary_search(&self.to_doc_line(start))
                    .is_ok();
            self.top_spaced = matches!(
                tag,
                Tag::Heading { .. } | Tag::CodeBlock(_) | Tag::List(Some(_))
            ) || math_start;
            self.top_para = matches!(tag, Tag::Paragraph);
        }
        if matches!(tag, Tag::BlockQuote(_)) {
            self.quote_depth += 1;
        }
        if matches!(tag, Tag::CodeBlock(CodeBlockKind::Fenced(_))) {
            self.fence_stack
                .push((start, self.quote_depth, self.depth, self.depth == 0));
        }
        self.depth += 1;
    }

    fn on_end(&mut self, tag_end: TagEnd, start: usize, end: usize) {
        self.depth = self.depth.saturating_sub(1);
        if matches!(tag_end, TagEnd::BlockQuote(_)) {
            self.quote_depth = self.quote_depth.saturating_sub(1);
        }
        if matches!(tag_end, TagEnd::CodeBlock)
            && let Some(&(f_start, qd, f_depth, is_top)) = self.fence_stack.last()
            && f_depth == self.depth
        {
            self.fence_stack.pop();
            let f_doc = self.to_doc_line(f_start);
            let end_doc = self.to_doc_line(end.saturating_sub(1).max(f_start));
            let abs_end = self.lines.starts[end_doc] + self.lines.lines[end_doc].len();
            record_fence(
                &mut self.out,
                self.lines,
                self.lines.starts[f_doc],
                abs_end,
                qd,
                is_top,
            );
        }
        if self.depth == 0 {
            let from = self.to_doc_line(start);
            let to = trim_end_line(
                self.lines,
                from,
                self.to_doc_line(end.saturating_sub(1).max(start)),
            );
            if matches!(tag_end, TagEnd::List(_)) {
                // Keep indented continuations with the item, separate trailing flush-left prose.
                let mut last = to;
                while last > from {
                    let line = self.lines.lines[last];
                    let marker = line.trim_start_matches(|c: char| c.is_ascii_digit());
                    let bullet = marker == line && line.starts_with(['-', '+', '*']);
                    let ordered = marker != line && marker.starts_with(['.', ')']);
                    if line.is_empty()
                        || line.starts_with(char::is_whitespace)
                        || (bullet || ordered)
                            && (marker.len() == 1 || marker[1..].starts_with(char::is_whitespace))
                    {
                        break;
                    }
                    last -= 1;
                }
                if last < to
                    && changes_apart(
                        &self.body[self.lines.starts[last + 1]
                            ..self.lines.starts[to] + self.lines.lines[to].len()],
                    )
                {
                    last = to;
                }
                self.finish_top_unit(from, last);
                self.out.units.last_mut().unwrap().after_list = true;
                if last < to {
                    split_paragraph_units(self.body, self.lines, last + 1, to, &mut self.out.units);
                    if self.lines.lines.get(to + 1).is_some_and(|l| underline(l)) {
                        self.out.units.last_mut().unwrap().after_list = true;
                    }
                }
            } else {
                self.finish_top_unit(from, to);
            }
        }
    }
}

fn parse_blocks(body: &str, lines: &Lines<'_>) -> ParsedDoc {
    let mut out = ParsedDoc::default();
    let fm = parse_frontmatter(lines, body.len());
    let (start_line, parse_start) = if let Some((fm_end_line, next_start)) = fm {
        out.units.push(Unit {
            from_pos: 0,
            to_pos: lines.starts[fm_end_line] + lines.lines[fm_end_line].len(),
            spaced: false,
            frontmatter: true,
            ..Default::default()
        });
        (fm_end_line + 1, next_start)
    } else {
        (0, 0)
    };

    if parse_start < body.len() {
        let masked_pair = body[parse_start..]
            .contains("$$")
            .then(|| mask_block_math(lines, start_line))
            .flatten();
        let (sub_str, math_lines): (&str, Vec<usize>) = match &masked_pair {
            Some((s, ml)) => (s.as_str(), ml.clone()),
            None => (&body[parse_start..], Vec::new()),
        };
        let mut cur = ParseCursor {
            body,
            lines,
            parse_start,
            sub_lines: masked_pair.as_ref().map(|_| Lines::new(sub_str)),
            line_offset: start_line,
            math_lines,
            depth: 0,
            quote_depth: 0,
            top_spaced: false,
            top_para: false,
            fence_stack: Vec::new(),
            out,
        };
        for (event, range) in Parser::new_ext(sub_str, md_options()).into_offset_iter() {
            match event {
                Event::Start(ref tag) => cur.on_start(tag, range.start),
                Event::End(tag_end) => cur.on_end(tag_end, range.start, range.end),
                Event::Rule | Event::Html(_) if cur.depth == 0 => {
                    let from = cur.to_doc_line(range.start);
                    let to = trim_end_line(
                        cur.lines,
                        from,
                        cur.to_doc_line(range.end.saturating_sub(1).max(range.start)),
                    );
                    let is_math = matches!(event, Event::Html(_))
                        && cur.math_lines.binary_search(&from).is_ok();
                    push_unit(&mut cur.out.units, cur.lines, from, to, is_math);
                }
                _ => {}
            }
        }
        out = cur.out;
    }

    // Record trailing non-blank lines skipped by pulldown-cmark (e.g. LinkReference definitions).
    let tail_from = out.units.last().map_or(0, |u| lines.line_at(u.to_pos) + 1);
    if tail_from < lines.lines.len() {
        let mut s = tail_from;
        while s < lines.lines.len() && blank_line(lines.lines[s]) {
            s += 1;
        }
        if s < lines.lines.len() {
            let mut e = lines.lines.len() - 1;
            while e > s && blank_line(lines.lines[e]) {
                e -= 1;
            }
            out.units.push(Unit {
                from_pos: lines.starts[s],
                to_pos: lines.starts[e] + lines.lines[e].len(),
                spaced: false,
                ..Default::default()
            });
        }
    }
    out
}

pub(crate) fn note_changes_bytes(text: &str) -> Vec<Change> {
    let lead = leading_blanks(text);
    if lead > 0 {
        let mut inner = note_changes_bytes(&text[lead..]);
        let mut out = Vec::with_capacity(1 + inner.len());
        out.push(Change {
            from: 0,
            to: lead,
            insert: String::new(),
        });
        for c in inner.drain(..) {
            out.push(Change {
                from: c.from + lead,
                to: c.to + lead,
                insert: c.insert,
            });
        }
        return out;
    }

    if text.as_bytes().iter().all(|&b| is_ws_nl_byte(b)) {
        return edge_changes(text);
    }

    let lines = Lines::new(text);
    let parsed = parse_blocks(text, &lines);

    let mut all = Vec::new();
    for pair in parsed.units.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        if a.frontmatter {
            if a.to_pos <= b.from_pos {
                let gap = &text[a.to_pos..b.from_pos];
                if gap != "\n" && gap.as_bytes().iter().all(|&c| is_ws_nl_byte(c)) {
                    all.push(Change {
                        from: a.to_pos,
                        to: b.from_pos,
                        insert: "\n".to_string(),
                    });
                }
            }
            continue;
        }
        if !a.spaced && !a.after_list && !b.spaced {
            continue;
        }
        if a.to_pos > b.from_pos {
            continue;
        }
        let gap = &text[a.to_pos..b.from_pos];
        if gap == "\n\n" || !gap.as_bytes().iter().all(|&c| is_ws_nl_byte(c)) {
            continue;
        }
        all.push(Change {
            from: a.to_pos,
            to: b.from_pos,
            insert: "\n\n".to_string(),
        });
    }
    all.extend(code_block_changes(text, &parsed.fences, &lines));
    all.extend(edge_changes(text));
    all.sort_by_key(|c| c.from);

    let mut deduped: Vec<Change> = Vec::with_capacity(all.len());
    for c in all {
        if deduped.last().is_none_or(|prev| c.from >= prev.to) {
            deduped.push(c);
        }
    }
    deduped
}

/// Compute `noteChanges` with UTF-16 code-unit offsets for JS `String` / CodeMirror `ChangeSet`.
pub fn note_changes(text: &str) -> Vec<Change> {
    let mut changes = note_changes_bytes(text);
    if changes.is_empty() || text.is_ascii() {
        return changes;
    }
    // Map sorted byte offsets to UTF-16 code unit offsets in a single pass.
    let mut byte_at = 0usize;
    let mut u16_at = 0usize;
    let map_offset = |target: usize, byte_at: &mut usize, u16_at: &mut usize| -> usize {
        if target > *byte_at {
            *u16_at += text[*byte_at..target]
                .chars()
                .map(char::len_utf16)
                .sum::<usize>();
            *byte_at = target;
        }
        *u16_at
    };
    for c in &mut changes {
        c.from = map_offset(c.from, &mut byte_at, &mut u16_at);
        c.to = map_offset(c.to, &mut byte_at, &mut u16_at);
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply_utf16(text: &str, changes: &[Change]) -> String {
        if changes.is_empty() {
            return text.to_string();
        }
        let u16: Vec<u16> = text.encode_utf16().collect();
        let mut out: Vec<u16> = Vec::with_capacity(u16.len());
        let mut at = 0;
        for c in changes {
            out.extend_from_slice(&u16[at..c.from]);
            out.extend(c.insert.encode_utf16());
            at = c.to;
        }
        out.extend_from_slice(&u16[at..]);
        String::from_utf16(&out).unwrap()
    }

    fn tidy(text: &str) -> String {
        apply_utf16(text, &note_changes(text))
    }

    #[test]
    fn blank_after_lists() {
        for list in [
            "- first\n- second",
            "1. a\n2. b",
            "- task\n  - nested\n  more",
            "* [ ] task",
        ] {
            let expected = format!("{list}\n\nAfter.");
            assert_eq!(tidy(&format!("{list}\nAfter.")), expected);
            assert_eq!(tidy(&expected), expected);
        }
    }

    #[test]
    fn adjacent_fences() {
        let text = "Text\n~~~py\nx=1\n~~~\n~~~ts\ny=2\n~~~\n> ~~~py\n> x=1\n> ~~~\n~~~\ny=2\n~~~\n~~~python\nx=3";
        assert_eq!(tidy(&tidy(text)), tidy(text));
    }

    #[test]
    fn headings_and_blocks() {
        assert_eq!(
            tidy("# Title\ntext\n## Next\n\n\n\nmore"),
            "# Title\n\ntext\n\n## Next\n\nmore"
        );
        assert_eq!(tidy("Title\n===\ntext"), "Title\n===\n\ntext");
        assert_eq!(
            tidy("text\n```js\nx\n\n\ny\n```\nafter"),
            "text\n\n```js\nx\n\n\ny\n```\n\nafter"
        );
        assert_eq!(
            tidy("text\n$$\na+b\n$$\nafter"),
            "text\n\n$$\na+b\n$$\n\nafter"
        );
        assert_eq!(tidy("text\n$$a+b$$\n\n\nafter"), "text\n\n$$a+b$$\n\nafter");
        assert_eq!(
            tidy("text\n1. one\n2. two\n\nafter"),
            "text\n\n1. one\n2. two\n\nafter"
        );
        assert_eq!(
            tidy("text\n\n\n3. three\n\n\n\nafter"),
            "text\n\n3. three\n\nafter"
        );
        assert_eq!(tidy("1. one\n2. two\n\ntext"), "1. one\n2. two\n\ntext");
        assert_eq!(
            tidy("text\n3. three\n4. four\n\nafter"),
            "text\n\n3. three\n4. four\n\nafter"
        );
        assert_eq!(
            tidy("intro\n3. 🌟\n```rust\nx\n```"),
            "intro\n\n3. 🌟\n\n```rust\nx\n```"
        );
        assert_eq!(tidy("text\n1986. A year"), "text\n1986. A year");
        assert_eq!(tidy("text\n3.5 litres"), "text\n3.5 litres");
        assert_eq!(
            tidy("- item\n  1. nested\n- next"),
            "- item\n  1. nested\n- next"
        );
    }

    #[test]
    fn text_under_a_list_and_maths_in_one() {
        assert_eq!(tidy("- one\ntext\n---"), "- one\n\ntext\n\n---");
        assert_eq!(tidy("- one\ntext\n==="), "- one\ntext\n===");
        let maths = "- one\n  $$\n  a\n  $$\n- two";
        assert_eq!(tidy(maths), maths);
    }

    #[test]
    fn images_and_indents() {
        assert_eq!(
            tidy("before\n![[pic.png]]\nafter"),
            "before\n\n![[pic.png]]\n\nafter"
        );
        assert_eq!(
            tidy("a\nb\n![x](p.png) ![[q.png]]\nc\nd"),
            "a\nb\n\n![x](p.png) ![[q.png]]\n\nc\nd"
        );
        assert_eq!(
            tidy("pipeline steps.![[g71.svg]]\n\nA diagram"),
            "pipeline steps.\n\n![[g71.svg]]\n\nA diagram"
        );
        assert_eq!(
            tidy("pipeline steps. ![[g71.svg]]\nnext"),
            "pipeline steps.\n\n![[g71.svg]]\n\nnext"
        );
        assert_eq!(tidy("![[g71.svg]]A diagram"), "![[g71.svg]]\n\nA diagram");
        assert_eq!(
            tidy("before\n![[g71.svg]] ^fig-1\nafter"),
            "before\n\n![[g71.svg]] ^fig-1\n\nafter"
        );
        for image in [
            r#"![a](p.png "Parsing (top to bottom).")"#,
            "![a](p.png 'Parsing (top to bottom).')",
            r#"![a](p.png "say \"hi :)\" (ok).")"#,
            "![a](Foo_(bar).png)",
            "![a](b(c.png)",
        ] {
            assert_eq!(tidy(image), image);
            assert_eq!(tidy(&format!("{image}after")), format!("{image}\n\nafter"));
        }
        let kept = "see ![[pic.png]] here\nnext\n- item\n  ![[pic.png]]\n  more";
        assert_eq!(tidy(kept), kept);
        for s in [
            "![[p.png]]\n\ttabbed",
            "![[p.png]]\n    four",
            "text\n    ![[p.png]]",
        ] {
            assert_eq!(tidy(s), s);
        }
        assert_eq!(
            tidy("![[p.png]]\n    four\nnext"),
            "![[p.png]]\n    four\n\nnext"
        );
    }

    #[test]
    fn code_blocks_edges_and_fuzz_cases() {
        assert_eq!(tidy("\n  \n\npara\n\n\n- list\n\n\n"), "para\n\n\n- list\n");
        assert_eq!(tidy("# Title\n\n\n"), "# Title\n");
        assert_eq!(tidy("text\n  "), "text\n");
        assert_eq!(tidy("\n\n \n"), "");
        assert_eq!(tidy(""), "");
        assert_eq!(tidy("```js\n\n\nx\n\ny\n  \n\n```"), "```js\nx\n\ny\n```");
        assert_eq!(
            tidy("- item\n  ```\n  \n  x\n\n  ```\n- next"),
            "- item\n  ```\n  x\n  ```\n- next"
        );
        assert_eq!(tidy("```\n\nx\n\n"), "```\nx\n");
        assert_eq!(tidy("```\n\n\n"), "```\n");
        assert_eq!(tidy("```\ncode\n"), "```\ncode\n");
        assert_eq!(tidy("```\n```\n"), "```\n\n```\n");
        assert_eq!(tidy("~~~\n\n~~~\n"), "~~~\n\n~~~\n");
        assert_eq!(tidy("```\n\n\n```\n"), "```\n\n```\n");
        assert_eq!(tidy("> ```\n> ```\n"), "> ```\n> \n> ```\n");
        assert_eq!(
            tidy("- item\n\n  ```\n  ```\n- next"),
            "- item\n\n  ```\n  \n  ```\n- next"
        );
        assert_eq!(tidy("# Title\n   \ntext"), "# Title\n\ntext");
        assert_eq!(tidy("> ```\n\n> next"), "> ```\n\n> next");
        assert_eq!(tidy("- ```\n\ntext"), "- ```\n\ntext");
        assert_eq!(tidy("> ```\n## Next"), "> ```\n\n## Next");
        assert_eq!(tidy("- ```\n$$\nx\n$$"), "- ```\n\n$$\nx\n$$");
        assert_eq!(tidy("- ```\n\n  x\n\ntext"), "- ```\n  x\n\ntext");
        for s in [
            "![[p.png]]\n1986. A year",
            "![[p.png]]\n[ref]: http://x",
            "text\n![[p.png]]\n2. two",
        ] {
            assert_eq!(tidy(s), s);
        }
        assert_eq!(tidy("\n---\ntags: a\n---\ntext"), "---\ntags: a\n---\ntext");
        assert_eq!(
            tidy("> ```js\n>\n> x\n>\n> y\n> \n> ```"),
            "> ```js\n> x\n>\n> y\n> ```"
        );
        assert_eq!(tidy("> ```\n>\n> \n> ```"), "> ```\n>\n> ```");
        for s in ["```\n>\nx\n>\n```", "> ```\n> >\n> x\n> >\n> ```"] {
            assert_eq!(tidy(s), s);
        }
        for s in [
            "\u{00a0}\ntext\n\u{00a0}",
            "# H\n\n\u{00a0}\n\n![[p.png]]",
            "```\n\u{00a0}\nx\n```",
        ] {
            assert_eq!(tidy(s), s);
        }
        assert_eq!(tidy("$$x$$\n\u{00a0}"), "$$x$$\n\n\u{00a0}");
    }
}
