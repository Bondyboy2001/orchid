//! Reading a book's Markdown a line at a time.

/// What a line is to the fenced code (`` ``` `` or `~~~`) around it.
pub(super) enum FenceLine<'a> {
    Outside,
    Open { info: &'a str },
    Inside,
    Close,
}

impl FenceLine<'_> {
    pub(super) fn is_fenced(&self) -> bool {
        !matches!(self, Self::Outside)
    }
}

#[derive(Default)]
pub(super) struct FenceState {
    active: Option<(char, usize)>,
}

impl FenceState {
    pub(super) fn step<'a>(&mut self, line: &'a str) -> FenceLine<'a> {
        let trimmed = line.trim();
        if let Some((ch, min_len)) = self.active {
            let run = trimmed.chars().take_while(|&c| c == ch).count();
            if run >= min_len && trimmed[run..].trim().is_empty() {
                self.active = None;
                return FenceLine::Close;
            }
            return FenceLine::Inside;
        }
        if let Some(first @ ('`' | '~')) = trimmed.chars().next() {
            let run = trimmed.chars().take_while(|&c| c == first).count();
            if run >= 3 {
                self.active = Some((first, run));
                return FenceLine::Open {
                    info: trimmed[run..].trim(),
                };
            }
        }
        FenceLine::Outside
    }
}

/// A fenced block's rows. One left open at the end of the note has no `close`.
pub(super) struct FencedBlock<'a> {
    pub open: usize,
    pub close: Option<usize>,
    pub info: &'a str,
}

pub(super) fn fenced_blocks<S: AsRef<str>>(lines: &[S]) -> Vec<FencedBlock<'_>> {
    let mut blocks: Vec<FencedBlock> = Vec::new();
    let mut fence = FenceState::default();
    for (row, line) in lines.iter().enumerate() {
        match fence.step(line.as_ref()) {
            FenceLine::Open { info } => blocks.push(FencedBlock {
                open: row,
                close: None,
                info,
            }),
            FenceLine::Close => blocks.last_mut().unwrap().close = Some(row),
            FenceLine::Inside | FenceLine::Outside => {}
        }
    }
    blocks
}

pub(super) fn iter_unfenced_lines(text: &str) -> Vec<(usize, &str)> {
    unfenced_rows(text.lines())
}

fn unfenced_rows<'a>(lines: impl Iterator<Item = &'a str>) -> Vec<(usize, &'a str)> {
    let mut out = Vec::new();
    let mut fence = FenceState::default();
    for (idx, raw) in lines.enumerate() {
        if fence.step(raw).is_fenced() {
            continue;
        }
        out.push((idx + 1, raw));
    }
    out
}

pub(super) fn unfenced(lines: &[String]) -> Vec<bool> {
    let mut flags = vec![false; lines.len()];
    for (n, _) in unfenced_rows(lines.iter().map(String::as_str)) {
        flags[n - 1] = true;
    }
    flags
}

/// The row after leading YAML front matter, or 0 without any.
pub(super) fn front_matter_end<S: AsRef<str>>(lines: &[S]) -> usize {
    let rule = |line: &S| line.as_ref().trim() == "---";
    if !lines.first().is_some_and(rule) {
        return 0;
    }
    lines[1..].iter().position(rule).map_or(0, |end| end + 2)
}

/// The first row from `from` on with text, or the number of rows.
pub(super) fn next_content(lines: &[String], from: usize) -> usize {
    (from..lines.len())
        .find(|&i| !lines[i].trim().is_empty())
        .unwrap_or(lines.len())
}

pub(super) fn parse_atx_heading(raw: &str) -> Option<(usize, &str)> {
    let trimmed = raw.trim_start();
    let level = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let after = &trimmed[level..];
    if !after.is_empty() && !after.starts_with([' ', '\t']) {
        return None;
    }
    Some((level, after.trim()))
}

pub(super) fn is_table_row(trimmed: &str) -> bool {
    trimmed.starts_with('|') && trimmed.ends_with('|') && trimmed.len() >= 2
}

pub(super) fn is_external_target(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with('#')
}

pub(super) fn is_standalone_local_image(block: &str) -> bool {
    let Some(rest) = block.strip_prefix("![") else {
        return false;
    };
    let Some(alt_end) = rest.find(']') else {
        return false;
    };
    let Some(target) = rest[alt_end + 1..]
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    !target.is_empty() && !target.contains('\n') && !is_external_target(target)
}

pub(super) fn is_box_caption(line: &str) -> bool {
    line.trim_start_matches('*')
        .strip_prefix("Box ")
        .and_then(|rest| rest.split_whitespace().next())
        .is_some_and(|id| id.contains(|c: char| c.is_ascii_digit()))
}

pub(super) fn is_numbered_caption(block: &str) -> bool {
    let s = block.strip_prefix("**").unwrap_or(block);
    let lower = s.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("figure")
        .or_else(|| lower.strip_prefix("fig."))
        .or_else(|| lower.strip_prefix("fig"))
        .or_else(|| lower.strip_prefix("plate"));
    let Some(rest) = rest else {
        return false;
    };
    let ws_count = rest.bytes().take_while(u8::is_ascii_whitespace).count();
    if ws_count == 0 {
        return false;
    }
    let token: String = rest[ws_count..]
        .chars()
        .take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))
        .collect();
    token.chars().any(|c| c.is_ascii_digit())
}

pub(super) fn read_fig_number(s: &str) -> Option<&str> {
    let end = s
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'.')
        .count();
    let token = s[..end].trim_end_matches('.');
    if token.is_empty() || !token.bytes().any(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(token)
}

pub(super) fn caption(line: &str, kind: &str) -> Option<(String, String)> {
    let bold = line.starts_with("**");
    let text = line.strip_prefix("**").unwrap_or(line);
    let (label, rest) = text.split_once(char::is_whitespace)?;
    if !label.eq_ignore_ascii_case(kind) {
        return None;
    }
    let rest = rest.trim_start();
    let number = read_fig_number(rest)?;
    let tail = &rest[number.len()..];
    // Exclude prose such as "Figure 2 shows …" and keep emphasis in the caption.
    let body = if bold {
        tail.strip_prefix(":**")
            .or_else(|| tail.strip_prefix(".**"))
            .or_else(|| {
                tail.strip_prefix("**")
                    .map(|s| s.trim_start_matches([':', '.']))
            })?
    } else {
        tail.strip_prefix(':').or_else(|| tail.strip_prefix(". "))?
    };
    let body = body.trim();
    (!body.is_empty()).then(|| (format!("{kind} {number}"), body.to_owned()))
}

pub(super) fn is_common_textbook_label(trimmed: &str) -> bool {
    let norm = trimmed
        .trim_matches('*')
        .trim_matches('_')
        .trim_end_matches(['.', ':'])
        .trim()
        .to_ascii_lowercase();
    matches!(
        norm.as_str(),
        "proof"
            | "solution"
            | "solutions"
            | "exercise"
            | "exercises"
            | "remark"
            | "remarks"
            | "summary"
            | "important"
            | "do not miss"
            | "note"
            | "notes"
            | "example"
            | "examples"
            | "references"
            | "bibliography"
            | "contents"
            | "index"
            | "hint"
            | "answer"
    )
}

/// Whether a section starts with a paragraph to read, as no part of a table of contents does.
pub(super) fn opens_prose<'a>(lines: impl Iterator<Item = &'a str>) -> bool {
    lines
        .take_while(|line| parse_atx_heading(line).is_none())
        .take(60)
        .any(|line| {
            let line = line.trim();
            let digits = line.bytes().filter(u8::is_ascii_digit).count();
            line.len() >= 160
                && !line.starts_with(['|', '<', '!'])
                && line.ends_with(['.', '?', '!', ':', '”', '"'])
                && !line.contains(". . .")
                && !line.contains("....")
                && digits * 20 < line.len()
        })
}

pub(super) fn is_contents_heading(title: &str) -> bool {
    let lower = title.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "contents"
            | "table of contents"
            | "contents in detail"
            | "detailed contents"
            | "brief contents"
            | "list of figures"
            | "list of tables"
    )
}

pub(super) fn list_item(s: &str) -> bool {
    s.starts_with("- ") || s.starts_with("* ") || s.starts_with("+ ") || is_ordered_list_item(s)
}

pub(super) fn is_ordered_list_item(trimmed: &str) -> bool {
    let digits = trimmed.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0
        && trimmed[digits..]
            .strip_prefix(". ")
            .or_else(|| trimmed[digits..].strip_prefix(") "))
            .is_some()
}

pub(super) fn is_horizontal_rule(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    bytes.len() >= 3
        && matches!(bytes[0], b'-' | b'*' | b'_')
        && bytes.iter().all(|&b| b == bytes[0] || b == b' ')
        && bytes.iter().filter(|&&b| b == bytes[0]).count() >= 3
}

pub(super) fn is_plain_prose_line(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() || raw.starts_with([' ', '\t', '>']) {
        return false;
    }
    if parse_atx_heading(raw).is_some()
        || is_table_row(t)
        || is_standalone_local_image(t)
        || (is_numbered_caption(t)
            && !t.strip_prefix("Figure ").is_some_and(|rest| {
                read_fig_number(rest).is_some_and(|id| {
                    rest[id.len()..]
                        .strip_prefix(' ')
                        .is_some_and(|tail| tail.starts_with(char::is_lowercase))
                })
            }))
        || is_horizontal_rule(t)
        || is_ordered_list_item(t)
        || is_common_textbook_label(t)
    {
        return false;
    }
    if t.starts_with("$$")
        || t.starts_with("<sup>")
        || is_box_caption(t)
        || t.ends_with("$$")
        || t.starts_with("```")
        || t.starts_with("~~~")
        || t.starts_with("- ")
        || t.starts_with("* ")
        || t.starts_with("+ ")
        || (t.starts_with("[^") && t.contains("]:"))
    {
        return false;
    }
    true
}
