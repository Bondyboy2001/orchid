//! Markdown lint passes for `app/src/lib/editor/format.ts`:
//! `typedBulletChanges`, `wideBulletChanges`, `inlineCodeChanges`, followed by
//! `noteChanges`, executed in Rust so `lintNote` and `Format Vault` avoid
//! Lezer parses on ordinary notes.

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

use crate::format::{Change, Lines, note_changes_bytes, parse_frontmatter};
use crate::js_space::js_space;
use crate::util::utf16_len;

/// One non-empty lint pass: `length` is the document's UTF-16 length *before*
/// applying `changes`, matching `lintPasses` in `format.ts`.
pub struct LintPass {
    pub length: usize,
    pub changes: Vec<Change>,
}

/// Returns whether `text` contains a list item indented as far as code
/// (`FAR_ITEM = /^(?: {4}| {0,3}\t)[ \t]*(?:[-*+]|\d{1,2}[.)])[ \t]/m`).
/// Notes matching this stay on the Lezer path because Orchid's `IndentedList`
/// extension diverges from CommonMark there.
pub fn has_far_item(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut start = 0usize;
    while start <= bytes.len() {
        let end = memchr::memchr(b'\n', &bytes[start..]).map_or(bytes.len(), |r| start + r);
        if is_far_item_line(&bytes[start..end]) {
            return true;
        }
        if end == bytes.len() {
            break;
        }
        start = end + 1;
    }
    false
}

fn is_far_item_line(line: &[u8]) -> bool {
    let mut spaces = 0usize;
    let mut i = 0usize;
    let mut far = false;
    while i < line.len() && i < 4 {
        match line[i] {
            b'\t' => {
                far = true;
                i += 1;
                break;
            }
            b' ' => {
                spaces += 1;
                i += 1;
                if spaces == 4 {
                    far = true;
                    break;
                }
            }
            _ => return false,
        }
    }
    if !far {
        return false;
    }
    while i < line.len() && matches!(line[i], b' ' | b'\t') {
        i += 1;
    }
    let Some(&b) = line.get(i) else {
        return false;
    };
    if matches!(b, b'-' | b'*' | b'+') {
        return line.get(i + 1).is_some_and(|&c| matches!(c, b' ' | b'\t'));
    }
    if b.is_ascii_digit() {
        let mut j = i + 1;
        if line.get(j).is_some_and(u8::is_ascii_digit) {
            j += 1;
        }
        return line.get(j).is_some_and(|&c| matches!(c, b'.' | b')'))
            && line.get(j + 1).is_some_and(|&c| matches!(c, b' ' | b'\t'));
    }
    false
}

/// `line` past its quote and list markers.
fn past_markers(line: &str) -> &str {
    let mut s = line;
    loop {
        s = s.trim_start_matches([' ', '\t', '>']);
        let digits = s.bytes().take_while(u8::is_ascii_digit).count();
        let after = if digits == 0 {
            s.strip_prefix(['-', '*', '+'])
        } else {
            s[digits..].strip_prefix(['.', ')'])
        };
        match after {
            Some(rest) if rest.starts_with([' ', '\t']) => s = rest,
            _ => return s,
        }
    }
}

/// Whether `text` may hold blocks that Orchid and CommonMark see differently:
/// - HTML, which Orchid ends at the closing tag and CommonMark at a blank line;
/// - `$$` or a fence on a list item's own line, which `find_block_math_ranges`
///   doesn't look for;
/// - a footnote's definition, which Orchid ends with its paragraph;
/// - a number other than 1 straight under an item's or a quote's text, which
///   starts a list only in CommonMark;
/// - a table straight under other text, or one starting with its `|---|` row.
pub(crate) fn reads_differently(text: &str) -> bool {
    let mut above_text = false;
    // The line above: nothing, a table's row, or other text.
    let (mut blank, mut row) = (true, false);
    text.lines().any(|line| {
        let quoted = line.trim_start_matches([' ', '\t', '>']);
        let s = past_markers(line);
        let digits = quoted.bytes().take_while(u8::is_ascii_digit).count();
        let numbered = digits > 0 && s.len() < quoted.len();
        let differs = s.starts_with('<')
            || s.starts_with("[^")
            || (s.len() < quoted.len()
                && ["$$", "```", "~~~"].iter().any(|open| s.starts_with(open)))
            || (numbered && above_text && &quoted[..digits] != "1");
        let is_row = quoted.starts_with('|');
        let differs = differs
            || (is_row && !row && (!blank || quoted.bytes().all(|b| b"|-: \t\r".contains(&b))));
        blank = quoted.trim_end().is_empty();
        row = is_row;
        above_text = !blank && !numbered;
        differs
    })
}

/// Whether a paragraph has both a backtick and a wikilink, a comment or a
/// dollar: a backtick in either of the first, or in maths, isn't code, and
/// Orchid has its own rules for which dollars are maths.
fn code_by_own_syntax(text: &str) -> bool {
    let (mut code, mut own) = (false, false);
    text.lines().any(|line| {
        if line.trim().is_empty() {
            (code, own) = (false, false);
        }
        code |= line.contains('`');
        own |= line.contains("[[") || line.contains("%%") || line.contains('$');
        code && own
    })
}

/// Run the 4 body lint passes (`typedBulletChanges`, `wideBulletChanges`,
/// `inlineCodeChanges`, `noteChanges`) on `text` (which must already have no
/// leading blank lines). Returns `None`, for the caller to fall back to the
/// Lezer implementation, where a pass has work in a note CommonMark reads
/// otherwise than Orchid (`has_far_item`, `reads_differently`, `code_by_own_syntax`).
pub fn lint_body_passes(text: &str) -> Option<Vec<LintPass>> {
    if has_far_item(text) {
        return None;
    }
    let mut owned: Option<String> = None;
    let mut passes: Vec<LintPass> = Vec::new();

    macro_rules! run_pass {
        ($fn_name:ident) => {{
            let cur: &str = owned.as_deref().unwrap_or(text);
            let changes = $fn_name(cur)?;
            if !changes.is_empty() {
                let u16_len = utf16_len(cur.as_bytes());
                let u16_changes = bytes_to_u16_changes(cur, &changes);
                let next = apply_byte_changes(cur, &changes);
                passes.push(LintPass {
                    length: u16_len,
                    changes: u16_changes,
                });
                owned = Some(next);
            }
        }};
    }

    run_pass!(typed_bullet_changes);
    run_pass!(wide_bullet_changes);
    run_pass!(inline_code_changes);
    {
        let cur: &str = owned.as_deref().unwrap_or(text);
        if reads_differently(cur) {
            return None;
        }
        let changes = note_changes_bytes(cur);
        if !changes.is_empty() {
            passes.push(LintPass {
                length: utf16_len(cur.as_bytes()),
                changes: bytes_to_u16_changes(cur, &changes),
            });
        }
    }

    Some(passes)
}

fn apply_byte_changes(text: &str, changes: &[Change]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0usize;
    for c in changes {
        out.push_str(&text[at..c.from]);
        out.push_str(&c.insert);
        at = c.to;
    }
    out.push_str(&text[at..]);
    out
}

fn bytes_to_u16_changes(text: &str, changes: &[Change]) -> Vec<Change> {
    if text.is_ascii() {
        return changes.to_vec();
    }
    let mut out = Vec::with_capacity(changes.len());
    let mut byte_at = 0usize;
    let mut u16_at = 0usize;
    let mut map_off = |target: usize| -> usize {
        if target > byte_at {
            u16_at += utf16_len(&text.as_bytes()[byte_at..target]);
            byte_at = target;
        }
        u16_at
    };
    for c in changes {
        let from = map_off(c.from);
        let to = map_off(c.to);
        out.push(Change {
            from,
            to,
            insert: c.insert.clone(),
        });
    }
    out
}

/// Find `$$...$$` display-math byte ranges (skipping fenced code blocks and
/// frontmatter), matching Orchid's `blockMath` extension.
fn find_block_math_ranges(lines: &Lines<'_>, start_line: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut fence: Option<(u8, usize, usize)> = None;
    let mut i = start_line;
    while i < lines.lines.len() {
        let line = lines.lines[i];
        // Strip leading blockquote markers / indentation for fence & math checks.
        let mut s = line;
        let mut quotes = 0usize;
        loop {
            let trimmed = s.trim_start_matches([' ', '\t']);
            if let Some(rest) = trimmed.strip_prefix('>') {
                s = rest;
                quotes += 1;
            } else {
                break;
            }
        }
        let trimmed = s.trim_start_matches(' ');
        let indent = s.len() - trimmed.len();
        // A fence ends with the quote it is in.
        fence = fence.filter(|&(.., depth)| quotes >= depth);
        if let Some((f_ch, f_len, _)) = fence {
            if indent < 4 && is_closing_fence(trimmed, f_ch, f_len) {
                fence = None;
            }
            i += 1;
            continue;
        }
        if indent < 4 {
            if let Some((f_ch, f_len)) = opening_fence(trimmed) {
                fence = Some((f_ch, f_len, quotes));
                i += 1;
                continue;
            }
            if let Some(after) = trimmed.strip_prefix("$$") {
                let block_start = lines.starts[i];
                let tail = after.trim_end();
                if tail.len() >= 2 && tail.ends_with("$$") {
                    out.push((block_start, block_start + line.len()));
                    i += 1;
                    continue;
                }
                let close = (i + 1..lines.lines.len())
                    .find(|&j| lines.lines[j].trim_end().ends_with("$$"))
                    .unwrap_or(lines.lines.len() - 1);
                let block_end = lines.starts[close] + lines.lines[close].len();
                out.push((block_start, block_end));
                i = close + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn opening_fence(trimmed: &str) -> Option<(u8, usize)> {
    let bytes = trimmed.as_bytes();
    let ch = *bytes.first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut len = 1;
    while len < bytes.len() && bytes[len] == ch {
        len += 1;
    }
    if len < 3 {
        return None;
    }
    if ch == b'`' && bytes[len..].contains(&b'`') {
        return None;
    }
    Some((ch, len))
}

fn is_closing_fence(trimmed: &str, ch: u8, min_len: usize) -> bool {
    let bytes = trimmed.as_bytes();
    let mut len = 0;
    while len < bytes.len() && bytes[len] == ch {
        len += 1;
    }
    len >= min_len
        && bytes[len..]
            .iter()
            .all(|&b| matches!(b, b' ' | b'\t' | b'\r'))
}

/// Build a same-byte-length masked copy of `text` with frontmatter and
/// `$$...$$` block math replaced by ASCII spaces (preserving `\n`), so
/// `pulldown_cmark` byte offsets map 1:1 back to `text`.
fn mask_same_len(text: &str, fm_end: usize, math_ranges: &[(usize, usize)]) -> String {
    let mut buf = text.as_bytes().to_vec();
    let len = buf.len();
    for b in &mut buf[..fm_end.min(len)] {
        if *b != b'\n' {
            *b = b' ';
        }
    }
    for &(s, e) in math_ranges {
        for b in &mut buf[s..e.min(len)] {
            if *b != b'\n' {
                *b = b' ';
            }
        }
    }
    // Safety: we only replaced ranges that start/end on line boundaries with ASCII spaces.
    String::from_utf8(buf).unwrap_or_else(|_| text.to_string())
}

// ---------------------------------------------------------------------------
// Pass 1: typedBulletChanges
// ---------------------------------------------------------------------------

#[inline]
fn is_bullet_char(c: char) -> bool {
    matches!(c, '•' | '●' | '◦' | '▪' | '‣' | '⁃' | '∙' | '·' | '○' | '■')
}

struct TypedBulletMatch {
    from: usize,
    to: usize,
    has_marker: bool,
}

fn match_typed_bullet_line(line: &str, line_start: usize) -> Option<TypedBulletMatch> {
    // `/^([ \t>]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?(?:•[ \t\xa0]*|[●◦▪‣⁃∙·○■][ \t\xa0]+)(?=[^\s•●◦▪‣⁃∙·○■])/`
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    let after_g1 = i;
    let mut has_marker = false;
    if let Some(&b) = bytes.get(i) {
        if matches!(b, b'-' | b'*' | b'+') {
            if bytes.get(i + 1).is_some_and(|&c| matches!(c, b' ' | b'\t')) {
                i += 1;
                while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                    i += 1;
                }
                has_marker = true;
            }
        } else if b.is_ascii_digit() {
            let mut j = i;
            while j < bytes.len() && j - i < 9 && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if bytes.get(j).is_some_and(|&c| matches!(c, b'.' | b')'))
                && bytes.get(j + 1).is_some_and(|&c| matches!(c, b' ' | b'\t'))
            {
                i = j + 1;
                while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                    i += 1;
                }
                has_marker = true;
            }
        }
    }
    let from_rel = if has_marker { i } else { after_g1 };
    let rest = &line[from_rel..];
    let ch = rest.chars().next()?;
    if !is_bullet_char(ch) {
        return None;
    }
    let mut pos = from_rel + ch.len_utf8();
    let mut ws_count = 0usize;
    while pos < line.len() {
        let b = bytes[pos];
        if b == b' ' || b == b'\t' {
            pos += 1;
            ws_count += 1;
        } else if b == 0xC2 && bytes.get(pos + 1) == Some(&0xA0) {
            pos += 2;
            ws_count += 1;
        } else {
            break;
        }
    }
    if ch != '•' && ws_count == 0 {
        return None;
    }
    // Lookahead `(?=[^\s•●◦▪‣⁃∙·○■])`
    let next = line[pos..].chars().next()?;
    if js_space(next) || is_bullet_char(next) {
        return None;
    }
    Some(TypedBulletMatch {
        from: line_start + from_rel,
        to: line_start + pos,
        has_marker,
    })
}

fn typed_bullet_changes(text: &str) -> Option<Vec<Change>> {
    if text.is_ascii() {
        return Some(Vec::new());
    }
    let lines = Lines::new(text);
    let mut candidates = Vec::new();
    for (line, &start) in lines.lines.iter().zip(lines.starts.iter()) {
        if !line.is_ascii()
            && let Some(m) = match_typed_bullet_line(line, start)
        {
            candidates.push(m);
        }
    }
    if candidates.is_empty() {
        return Some(Vec::new());
    }
    if reads_differently(text) {
        return None;
    }

    let fm = parse_frontmatter(&lines, text.len());
    let (fm_end, start_line) = fm.map_or((0, 0), |(l, e)| (e, l + 1));
    let math_ranges = find_block_math_ranges(&lines, start_line);
    let masked = mask_same_len(text, fm_end, &math_ranges);

    let mut verbatim: Vec<(usize, usize)> = Vec::new();
    if fm_end > 0 {
        verbatim.push((0, fm_end));
    }
    verbatim.extend_from_slice(&math_ranges);

    let opts = Options::ENABLE_TABLES | Options::ENABLE_FOOTNOTES | Options::ENABLE_TASKLISTS;
    for (ev, range) in Parser::new_ext(&masked, opts).into_offset_iter() {
        if let Event::Start(Tag::CodeBlock(_) | Tag::HtmlBlock) = ev {
            verbatim.push((range.start, range.end));
        }
    }

    let in_verbatim = |pos: usize| verbatim.iter().any(|&(s, e)| pos >= s && pos < e);
    let mut changes = Vec::new();
    for m in candidates {
        if !in_verbatim(m.from) {
            changes.push(Change {
                from: m.from,
                to: m.to,
                insert: if m.has_marker {
                    String::new()
                } else {
                    "- ".to_string()
                },
            });
        }
    }
    Some(changes)
}

// ---------------------------------------------------------------------------
// Pass 2: wideBulletChanges
// ---------------------------------------------------------------------------

struct WideBulletMatch {
    lead_cols: usize,
    mark: usize,
    to: usize,
}

fn columns_of(s: &[u8]) -> usize {
    let mut cols = 0usize;
    for &b in s {
        if b == b'\t' {
            cols += 4;
        } else {
            cols += 1;
        }
    }
    cols
}

fn match_wide_bullet_line(line: &str, line_start: usize) -> Option<WideBulletMatch> {
    // `/^([ \t>]*)[-*+] {2,4}(?=\S)/`
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'>') {
        i += 1;
    }
    let mark_rel = i;
    if !matches!(bytes.get(i), Some(b'-' | b'*' | b'+')) {
        return None;
    }
    i += 1;
    let sp_start = i;
    while i < bytes.len() && bytes[i] == b' ' {
        i += 1;
    }
    let spaces = i - sp_start;
    if !(2..=4).contains(&spaces) {
        return None;
    }
    let next = line[i..].chars().next()?;
    if js_space(next) {
        return None;
    }
    Some(WideBulletMatch {
        lead_cols: columns_of(&bytes[..mark_rel]),
        mark: line_start + mark_rel,
        to: line_start + i,
    })
}

fn wide_bullet_changes(text: &str) -> Option<Vec<Change>> {
    let bytes = text.as_bytes();
    let mut candidates = Vec::new();
    let mut start = 0usize;
    while start <= bytes.len() {
        let end = memchr::memchr(b'\n', &bytes[start..]).map_or(bytes.len(), |r| start + r);
        if let Some(m) = match_wide_bullet_line(&text[start..end], start) {
            candidates.push(m);
        }
        if end == bytes.len() {
            break;
        }
        start = end + 1;
    }
    if candidates.is_empty() {
        return Some(Vec::new());
    }
    if reads_differently(text) {
        return None;
    }
    let lines = Lines::new(text);

    let fm = parse_frontmatter(&lines, text.len());
    let (fm_end, start_line) = fm.map_or((0, 0), |(l, e)| (e, l + 1));
    let math_ranges = find_block_math_ranges(&lines, start_line);
    let masked = mask_same_len(text, fm_end, &math_ranges);

    // Collect every `Tag::Item` with its exact start, trimmed end, and whether it
    // holds a single Paragraph/Task child (and no block math or other blocks).
    struct ItemFrame {
        start: usize,
        end: usize,
        blocks: usize,
        non_para: bool,
        has_inline: bool,
    }
    let mut stack: Vec<ItemFrame> = Vec::new();
    let mut items: Vec<(usize, usize, usize, bool)> = Vec::new();

    let opts = Options::ENABLE_TABLES | Options::ENABLE_FOOTNOTES | Options::ENABLE_TASKLISTS;
    for (ev, range) in Parser::new_ext(&masked, opts).into_offset_iter() {
        match ev {
            Event::Start(Tag::Item) => {
                if let Some(parent) = stack.last_mut() {
                    parent.blocks += 1;
                    parent.non_para = true;
                }
                stack.push(ItemFrame {
                    start: range.start,
                    end: range.end,
                    blocks: 0,
                    non_para: false,
                    has_inline: false,
                });
            }
            Event::End(TagEnd::Item) => {
                if let Some(mut frame) = stack.pop() {
                    // Tight item emits text directly without `Tag::Paragraph`.
                    let total_blocks = if frame.blocks == 0 && frame.has_inline {
                        1
                    } else if frame.has_inline {
                        frame.blocks + 1
                    } else {
                        frame.blocks
                    };
                    // Trim trailing blank lines to match Lezer's `item.to`.
                    let reach = frame.end;
                    frame.end = frame.start + masked[frame.start..reach].trim_end().len();
                    let single_para = total_blocks == 1 && !frame.non_para;
                    items.push((frame.start, frame.end, reach, single_para));
                }
            }
            Event::Start(Tag::Paragraph) => {
                if let Some(frame) = stack.last_mut() {
                    frame.blocks += 1;
                }
            }
            Event::Start(
                Tag::List(_)
                | Tag::BlockQuote(_)
                | Tag::CodeBlock(_)
                | Tag::Heading { .. }
                | Tag::Table(_)
                | Tag::HtmlBlock,
            ) => {
                if let Some(frame) = stack.last_mut() {
                    frame.blocks += 1;
                    frame.non_para = true;
                }
            }
            Event::Rule => {
                if let Some(frame) = stack.last_mut() {
                    frame.blocks += 1;
                    frame.non_para = true;
                }
            }
            Event::Text(_) | Event::Code(_) | Event::TaskListMarker(_) => {
                if let Some(frame) = stack.last_mut()
                    && frame.blocks == 0
                {
                    frame.has_inline = true;
                }
            }
            _ => {}
        }
    }

    let bytes = text.as_bytes();
    let mut changes = Vec::new();
    for m in candidates {
        // Find the `Tag::Item` whose marker is at `m.mark`: one indented
        // starts at its indentation.
        let Some(&(start, item_end, reach, single_para)) = items.iter().find(|&&(s, ..)| {
            s <= m.mark
                && text[s..m.mark]
                    .bytes()
                    .all(|b| matches!(b, b' ' | b'\t' | b'>'))
        }) else {
            continue;
        };
        // Maths is blank in `masked`: whether it's in the item can't be told.
        if math_ranges.iter().any(|&(ms, _)| ms >= start && ms < reach) {
            return None;
        }
        if !single_para {
            continue;
        }
        // Match `/\n([ \t>]*)[^ \t>\n]/g` starting at `item_end`.
        let mut pos = item_end;
        let mut skip = false;
        while let Some(rel) = memchr::memchr(b'\n', &bytes[pos..]) {
            let nl = pos + rel;
            let mut j = nl + 1;
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'>') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] != b'\n' {
                if columns_of(&bytes[nl + 1..j]) >= m.lead_cols + 2 {
                    skip = true;
                }
                break;
            }
            pos = j;
        }
        if !skip {
            changes.push(Change {
                from: m.mark + 2,
                to: m.to,
                insert: String::new(),
            });
        }
    }
    Some(changes)
}

// ---------------------------------------------------------------------------
// Pass 3: inlineCodeChanges
// ---------------------------------------------------------------------------

#[inline]
fn is_unicode_letter(c: char) -> bool {
    // Matches `\p{L}` closely enough for the fast pre-check; exact script check
    // runs below for Latin/Greek/Cyrillic.
    c.is_alphabetic()
}

#[inline]
fn is_spaced_script_letter(c: char) -> bool {
    let u = c as u32;
    if u < 0x80 {
        return c.is_ascii_alphabetic();
    }
    // Latin-1 Supplement letters, Latin Extended-A/B, IPA, Latin Extended Additional,
    // Greek & Coptic, Greek Extended, Cyrillic & Supplement.
    match u {
        0x00C0..=0x00D6 | 0x00D8..=0x00F6 | 0x00F8..=0x02AF | 0x1E00..=0x1EFF => true,
        0x0370..=0x052F | 0x1F00..=0x1FFF => c.is_alphabetic(),
        _ => false,
    }
}

fn has_loose_code(text: &str) -> bool {
    // `/\`[ \t]|[ \t]\`|(?<!\`)\`(?!\`)\p{L}|\p{L}\`(?!\`)/u`
    let bytes = text.as_bytes();
    for pos in memchr::memchr_iter(b'`', bytes) {
        let prev = pos.checked_sub(1).map(|i| bytes[i]);
        let next = bytes.get(pos + 1).copied();
        if matches!(next, Some(b' ' | b'\t')) || matches!(prev, Some(b' ' | b'\t')) {
            return true;
        }
        if next != Some(b'`') {
            if prev != Some(b'`')
                && let Some(c) = text[pos + 1..].chars().next()
                && is_unicode_letter(c)
            {
                return true;
            }
            if let Some(c) = text[..pos].chars().next_back()
                && is_unicode_letter(c)
            {
                return true;
            }
        }
    }
    false
}

fn is_ending(word: &str) -> bool {
    const ENDINGS: &[&str] = &[
        "s", "es", "d", "ed", "ing", "ped", "ping", "ted", "ting", "er", "ers", "st", "nd", "rd",
        "th", "nth", "ly", "able", "ish", "like",
    ];
    ENDINGS.iter().any(|&e| word.eq_ignore_ascii_case(e))
}

fn is_beginning(word: &str) -> bool {
    const BEGINNINGS: &[&str] = &["non", "un", "re", "pre", "sub", "de"];
    BEGINNINGS.iter().any(|&b| word.eq_ignore_ascii_case(b))
}

/// Slice up to `max_u16` UTF-16 code units ending at `end` (clamped at `min_byte`).
fn slice_before_u16(text: &str, min_byte: usize, end: usize, max_u16: usize) -> &str {
    let mut u16_count = 0usize;
    let mut start = end;
    for (idx, c) in text[min_byte..end].char_indices().rev() {
        let w = c.len_utf16();
        if u16_count + w > max_u16 {
            break;
        }
        u16_count += w;
        start = min_byte + idx;
    }
    &text[start..end]
}

/// Slice up to `max_u16` UTF-16 code units starting at `start` (clamped at `max_byte`).
fn slice_after_u16(text: &str, start: usize, max_byte: usize, max_u16: usize) -> &str {
    let mut u16_count = 0usize;
    let mut end = start;
    for (idx, c) in text[start..max_byte].char_indices() {
        let w = c.len_utf16();
        if u16_count + w > max_u16 {
            break;
        }
        u16_count += w;
        end = start + idx + c.len_utf8();
    }
    &text[start..end]
}

fn inline_code_changes(text: &str) -> Option<Vec<Change>> {
    if !has_loose_code(text) {
        return Some(Vec::new());
    }
    if reads_differently(text) || code_by_own_syntax(text) {
        return None;
    }

    let masked_owned: Option<String>;
    let parse_src: &str = if text.starts_with("---") || text.contains("$$") {
        let lines = Lines::new(text);
        let fm = parse_frontmatter(&lines, text.len());
        let (fm_end, start_line) = fm.map_or((0, 0), |(l, e)| (e, l + 1));
        let math_ranges = find_block_math_ranges(&lines, start_line);
        if fm_end > 0 || !math_ranges.is_empty() {
            masked_owned = Some(mask_same_len(text, fm_end, &math_ranges));
            masked_owned.as_deref().unwrap()
        } else {
            text
        }
    } else {
        text
    };

    // Collect `InlineCode` spans grouped by enclosing inline block `(start, end)`.
    struct BlockEntry {
        start: usize,
        end: usize,
        is_item: bool,
        codes: Vec<(usize, usize)>,
    }
    let mut blocks: Vec<BlockEntry> = Vec::new();
    let mut block_stack: Vec<usize> = Vec::new(); // indices into `blocks`

    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_MATH;
    for (ev, range) in Parser::new_ext(parse_src, opts).into_offset_iter() {
        match ev {
            Event::Start(
                Tag::Paragraph
                | Tag::Heading { .. }
                | Tag::TableCell
                | Tag::FootnoteDefinition(_)
                | Tag::Item,
            ) => {
                // If an outer `Item` holds a child block, cap its inline span at that child.
                if let Some(&parent) = block_stack.last()
                    && blocks[parent].is_item
                    && range.start < blocks[parent].end
                {
                    blocks[parent].end = range.start;
                }
                let is_item = matches!(ev, Event::Start(Tag::Item));
                let idx = blocks.len();
                // Maths under it is blank in `parse_src`: no part of it.
                let held = parse_src[range.clone()].trim_end().len();
                blocks.push(BlockEntry {
                    start: range.start,
                    end: range.start + held,
                    is_item,
                    codes: Vec::new(),
                });
                block_stack.push(idx);
            }
            Event::Start(
                Tag::List(_)
                | Tag::BlockQuote(_)
                | Tag::CodeBlock(_)
                | Tag::Table(_)
                | Tag::HtmlBlock,
            ) => {
                if let Some(&parent) = block_stack.last()
                    && blocks[parent].is_item
                    && range.start < blocks[parent].end
                {
                    blocks[parent].end = range.start;
                }
            }
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::TableCell
                | TagEnd::FootnoteDefinition
                | TagEnd::Item,
            ) => {
                block_stack.pop();
            }
            Event::Code(_) => {
                if let Some(&idx) = block_stack.last() {
                    let s = range.start;
                    let e = range.end;
                    if text.as_bytes().get(s) == Some(&b'`')
                        && e > s + 1
                        && text.as_bytes().get(e - 1) == Some(&b'`')
                    {
                        blocks[idx].codes.push((s, e));
                    }
                }
            }
            _ => {}
        }
    }

    let mut changes = Vec::new();
    for block in blocks {
        if block.codes.is_empty() {
            continue;
        }
        let start = block.start;
        let end = block.end.min(text.len());
        // Skip block if any stray backtick appears outside the parsed `InlineCode` spans.
        let mut at = start;
        let mut stray = false;
        for &(from, to) in &block.codes {
            if from < at || from > end || to > end {
                stray = true;
                break;
            }
            if memchr::memchr(b'`', &text.as_bytes()[at..from]).is_some() {
                stray = true;
                break;
            }
            at = to;
        }
        if stray || memchr::memchr(b'`', &text.as_bytes()[at..end]).is_some() {
            continue;
        }

        for (from, to) in block.codes {
            let raw = &text[from..to];
            let rb = raw.as_bytes();
            let mut ticks = 0usize;
            while ticks < rb.len() && rb[ticks] == b'`' {
                ticks += 1;
            }
            let mut close_ticks = 0usize;
            while close_ticks < rb.len() - ticks && rb[rb.len() - 1 - close_ticks] == b'`' {
                close_ticks += 1;
            }
            if ticks == 0 || close_ticks == 0 || ticks + close_ticks >= rb.len() {
                continue;
            }
            let inner = &raw[ticks..rb.len() - close_ticks];
            let ib = inner.as_bytes();
            let mut lead = 0usize;
            while lead < ib.len() && matches!(ib[lead], b' ' | b'\t') {
                lead += 1;
            }
            let mut trail_end = ib.len();
            while trail_end > lead && matches!(ib[trail_end - 1], b' ' | b'\t') {
                trail_end -= 1;
            }
            let trail = ib.len() - trail_end;
            let body = &inner[lead..trail_end];
            if body.is_empty() {
                continue;
            }

            let before = slice_before_u16(text, start, from, 20);
            let after = slice_after_u16(text, to, end, 20);
            let single = ticks == 1 && !body.as_bytes().contains(&b'`');
            let moved_out = single
                && lead > 0
                && before.chars().next_back().is_some_and(|c| {
                    c.is_alphanumeric() || matches!(c, ',' | '.' | ';' | ':' | '!' | '?' | ')')
                });
            let moved_after = single
                && trail > 0
                && after
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_alphanumeric() || c == '(');
            let trims =
                single && (moved_out || moved_after || body.chars().any(char::is_alphanumeric));

            let word_before = {
                let mut ws = before.len();
                for (idx, c) in before.char_indices().rev() {
                    if is_spaced_script_letter(c) {
                        ws = idx;
                    } else {
                        break;
                    }
                }
                &before[ws..]
            };
            let word_after = {
                let mut we = 0usize;
                for (idx, c) in after.char_indices() {
                    if is_spaced_script_letter(c) {
                        we = idx + c.len_utf8();
                    } else {
                        break;
                    }
                }
                &after[..we]
            };

            if moved_out || (!word_before.is_empty() && !is_beginning(word_before)) {
                changes.push(Change {
                    from,
                    to: from,
                    insert: " ".to_string(),
                });
            }
            if trims && lead > 0 {
                changes.push(Change {
                    from: from + 1,
                    to: from + 1 + lead,
                    insert: String::new(),
                });
            }
            if trims && trail > 0 {
                changes.push(Change {
                    from: to - 1 - trail,
                    to: to - 1,
                    insert: String::new(),
                });
            }
            if moved_after || (!word_after.is_empty() && !is_ending(word_after)) {
                changes.push(Change {
                    from: to,
                    to,
                    insert: " ".to_string(),
                });
            }
        }
    }
    changes.sort_by_key(|c| c.from);
    Some(changes)
}
