//! Obsidian-flavored Markdown scanner.
//!
//! pulldown-cmark supplies block structure (headings, code, math, Markdown
//! links); a hand-written scanner finds Obsidian syntax (`[[wikilinks]]`,
//! `![[embeds]]`, `#tags`, `^block-ids`) outside code, math and `%%comments%%`.
//! Lines and columns are 0-based; columns are byte offsets within the line.

pub(crate) mod assets;
pub mod frontmatter;
mod headings;
mod inline;
mod properties;

use std::ops::Range;

use pulldown_cmark::{Event, Parser, Tag as MdTag};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Wiki,
    Markdown,
    Embed,
}

/// A link's target as written, split into the part that names a file and
/// the subpath (`heading`, `^block`) after its first `#`. A Markdown href
/// (`markdown`) may sit in `<…>`, and is split before it is percent-decoded,
/// so `C%23%20notes.md` names `C# notes.md`; a bad escape stays as written.
/// A wikilink target loses the `\` of the table-safe `[[a\|b]]`.
/// The UI keeps a copy for live preview (`splitLink` in `state/resolver.ts`);
/// both are tested against `tests/fixtures/link-targets.json`.
pub fn split_target(raw: &str, markdown: bool) -> (String, String) {
    let target = if markdown {
        let raw = raw.trim();
        raw.strip_prefix('<')
            .and_then(|r| r.strip_suffix('>'))
            .unwrap_or(raw)
    } else {
        raw.strip_suffix('\\').unwrap_or(raw)
    };
    let (file, subpath) = target.split_once('#').unwrap_or((target, ""));
    let part = |s: &str| {
        if markdown {
            percent_encoding::percent_decode_str(s)
                .decode_utf8_lossy()
                .trim()
                .to_string()
        } else {
            s.trim().to_string()
        }
    };
    (part(file), part(subpath))
}

impl LinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            LinkKind::Wiki => "wiki",
            LinkKind::Markdown => "markdown",
            LinkKind::Embed => "embed",
        }
    }

    pub fn from_db(s: &str) -> LinkKind {
        match s {
            "markdown" => LinkKind::Markdown,
            "embed" => LinkKind::Embed,
            _ => LinkKind::Wiki,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Link {
    pub kind: LinkKind,
    /// Target as written, minus `#subpath` and `|alias`. `""` means "this note".
    pub target: String,
    pub line: u32,
    pub col: u32,
    /// Byte range of the target text in the source (used to rewrite links on rename).
    #[serde(skip)]
    pub target_span: Range<usize>,
    /// True for `[[x]]` and `![[x]]`, which name a vault path or file name.
    /// False for `[t](x)` and `![](x)`, whose targets are percent-encoded
    /// paths relative to the note.
    #[serde(skip)]
    pub is_wiki_syntax: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Tag {
    /// Without the leading `#`.
    pub tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Callout {
    pub title: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ParsedNote {
    pub aliases: Vec<String>,
    pub tags: Vec<Tag>,
    pub links: Vec<Link>,
    pub headings: Vec<Heading>,
    /// The titles written on callouts (`> [!theorem] Title`).
    pub callouts: Vec<Callout>,
    /// How many `- [ ] …` tasks are still to do (those with nothing written
    /// after the box aside).
    pub open_tasks: u32,
    /// Byte offset of the body (text after frontmatter).
    pub body_start: usize,
}

/// Maps byte offsets to (line, col). Built lazily on first lookup so notes
/// without links or headings skip scanning newlines and allocating a Vec.
pub(crate) struct LineIndex<'a> {
    text: &'a str,
    starts: std::cell::OnceCell<Vec<usize>>,
}

impl<'a> LineIndex<'a> {
    pub(crate) fn new(text: &'a str) -> LineIndex<'a> {
        LineIndex {
            text,
            starts: std::cell::OnceCell::new(),
        }
    }

    pub(crate) fn locate(&self, offset: usize) -> (u32, u32) {
        let starts = self.starts.get_or_init(|| {
            let mut v = Vec::with_capacity(self.text.len() / 48 + 1);
            v.push(0);
            for i in memchr::memchr_iter(b'\n', self.text.as_bytes()) {
                v.push(i + 1);
            }
            v
        });
        let line = starts.partition_point(|&s| s <= offset) - 1;
        (line as u32, (offset - starts[line]) as u32)
    }
}

/// Whether `name` (without `#`) is a tag: letters, digits, `_`, `-` and `/`,
/// and not only digits (`#2024` is not a tag in Obsidian).
pub fn is_tag_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().all(inline::is_tag_char)
        && !name.chars().all(|c| c.is_ascii_digit())
}

/// 0-based line of byte offset `at` in `text`.
pub fn line_at(text: &str, at: usize) -> u32 {
    memchr::memchr_iter(b'\n', &text.as_bytes()[..at]).count() as u32
}

/// Whether `body` may have code, maths or Markdown links, whose bounds only
/// the full parser knows.
fn needs_cmark(body: &str) -> bool {
    body.as_bytes()
        .iter()
        .any(|&b| matches!(b, b'`' | b'~' | b'$' | b'\t'))
        || body.contains("    ")
        || body.contains("](")
}

#[cfg(test)]
pub fn parse(text: &str) -> ParsedNote {
    parse_inner(text, true)
}

/// Same as [`parse`], but notes without code, math or Markdown link markers
/// skip `pulldown-cmark`: their headings are read by `fast_atx_headings`.
pub(crate) fn parse_for_index(text: &str) -> ParsedNote {
    parse_inner(text, false)
}

fn parse_inner(text: &str, always_cmark: bool) -> ParsedNote {
    let mut note = ParsedNote::default();
    if let Some(fm) = frontmatter::split(text) {
        note.body_start = fm.body_start;
        let (aliases, tags) = properties::extract(fm.yaml);
        note.aliases = aliases;
        note.tags = tags.into_iter().map(|tag| Tag { tag }).collect();
    }
    let lines = LineIndex::new(text);
    if let Some(fm) = frontmatter::split(text) {
        note.links = frontmatter_links(text, fm.yaml, &lines);
    }
    let base = note.body_start;
    let body = &text[base..];

    let mut excluded: Vec<Range<usize>> = Vec::new();
    if always_cmark || needs_cmark(body) {
        let mut headings = headings::HeadingReader::default();
        for (event, range) in Parser::new_ext(body, headings::options()).into_offset_iter() {
            if let Some((level, start, text)) = headings.read(body, &event, &range) {
                let (line, _) = lines.locate(base + start);
                note.headings.push(Heading { level, text, line });
            }
            match event {
                Event::Start(MdTag::CodeBlock(_))
                | Event::Code(_)
                | Event::InlineMath(_)
                | Event::DisplayMath(_) => excluded.push(range),
                Event::Start(MdTag::Link { dest_url, .. }) => {
                    if let Some(link) = markdown_link(body, range, &dest_url, false, base, &lines) {
                        note.links.push(link);
                    }
                }
                Event::Start(MdTag::Image { dest_url, .. }) => {
                    if let Some(link) = markdown_link(body, range, &dest_url, true, base, &lines) {
                        note.links.push(link);
                    }
                }
                _ => {}
            }
        }
        if excluded.len() > 1 {
            excluded.sort_by_key(|r| r.start);
        }
    } else if body.contains('#') {
        fast_atx_headings(body, base, &lines, &mut note.headings);
    }
    let comments = inline::comment_ranges(body, &excluded);
    if !comments.is_empty() {
        excluded.extend(comments);
        if excluded.len() > 1 {
            excluded.sort_by_key(|r| r.start);
        }
    }

    callout_titles(body, base, &excluded, &lines, &mut note.callouts);
    note.open_tasks = open_tasks(body);
    inline::scan(body, base, &excluded, &lines, &mut note);
    if note.links.len() > 1 {
        note.links.sort_by_key(|l| l.target_span.start);
    }
    note
}

/// The links written in a note's `yaml`, in `text`.
fn frontmatter_links(text: &str, yaml: &str, lines: &LineIndex<'_>) -> Vec<Link> {
    let mut found = ParsedNote::default();
    let base = yaml.as_ptr() as usize - text.as_ptr() as usize;
    if yaml.contains("](") {
        for (event, range) in Parser::new_ext(yaml, headings::options()).into_offset_iter() {
            if let Event::Start(MdTag::Link { dest_url, .. }) = event {
                found
                    .links
                    .extend(markdown_link(yaml, range, &dest_url, false, base, lines));
            }
        }
    }
    if yaml.contains("[[") {
        inline::scan(yaml, base, &[], lines, &mut found);
    }
    found.links
}

/// The titles of the `> [!kind] Title` callouts outside `excluded`.
fn callout_titles(
    body: &str,
    base: usize,
    excluded: &[Range<usize>],
    lines: &LineIndex<'_>,
    out: &mut Vec<Callout>,
) {
    for at in memchr::memmem::find_iter(body.as_bytes(), "[!") {
        let start = body[..at].rfind('\n').map_or(0, |i| i + 1);
        let lead = &body[start..at];
        if !lead.contains('>') || !lead.bytes().all(|b| matches!(b, b'>' | b' ' | b'\t')) {
            continue;
        }
        let end = memchr::memchr(b'\n', &body.as_bytes()[at..]).map_or(body.len(), |i| at + i);
        let Some((_, title)) = body[at..end].split_once(']') else {
            continue;
        };
        let title = headings::strip_block_id(title.trim_start_matches(['+', '-']).trim());
        let next = excluded.partition_point(|r| r.end <= at);
        if title.is_empty() || excluded.get(next).is_some_and(|r| r.start <= at) {
            continue;
        }
        out.push(Callout {
            title: title.to_string(),
            line: lines.locate(base + at).0,
        });
    }
}

/// How many lines of `body` are a task still to do. The app lists them with
/// the same rule as a regex (`OPEN_TASK` in `openTasks.ts`), so the
/// count and the list agree.
fn open_tasks(body: &str) -> u32 {
    let is_space = |c: char| c == ' ' || c == '\t';
    memchr::memmem::find_iter(body.as_bytes(), "[ ]")
        .filter(|&at| {
            let start = body[..at].rfind('\n').map_or(0, |i| i + 1);
            let lead = &body[start..at];
            let marker = lead.trim_end_matches(is_space);
            let item = marker.trim_start_matches(|c| is_space(c) || c == '>');
            let digits = item.trim_end_matches(['.', ')']);
            let bullet = matches!(item, "-" | "*" | "+")
                || (item.len() == digits.len() + 1
                    && (1..=9).contains(&digits.len())
                    && digits.bytes().all(|b| b.is_ascii_digit()));
            let rest = body[at + 3..].lines().next().unwrap_or("");
            bullet
                && marker.len() < lead.len()
                && rest.starts_with(is_space)
                && !rest.trim().is_empty()
        })
        .count() as u32
}

/// The `# H1`..`###### H6` headings of a note `needs_cmark` is false for.
fn fast_atx_headings(body: &str, base: usize, lines: &LineIndex<'_>, out: &mut Vec<Heading>) {
    let mut offset = 0usize;
    for raw in body.split_inclusive('\n') {
        let trimmed = raw.trim_start_matches(' ');
        if raw.len() - trimmed.len() <= 3 && trimmed.starts_with('#') {
            let level = trimmed.bytes().take_while(|&b| b == b'#').count();
            if (1..=6).contains(&level) {
                let after = &trimmed[level..];
                if after.starts_with(' ') || after.starts_with('\t') {
                    let text =
                        headings::strip_block_id(after.trim().trim_end_matches('#').trim_end());
                    if !text.is_empty() {
                        let (line, _) = lines.locate(base + offset);
                        out.push(Heading {
                            level: level as u8,
                            text: text.to_string(),
                            line,
                        });
                    }
                }
            }
        }
        offset += raw.len();
    }
}

/// Build a Link for `[text](dest)` / `![alt](dest)` if `dest` is a local path.
fn markdown_link(
    body: &str,
    range: Range<usize>,
    dest_url: &str,
    embed: bool,
    base: usize,
    lines: &LineIndex<'_>,
) -> Option<Link> {
    if dest_url.is_empty()
        || dest_url.starts_with('#')
        || dest_url.contains("://")
        || dest_url.starts_with("mailto:")
    {
        return None;
    }
    // Locate the raw destination inside `](...)` to get its exact source span.
    let src = &body[range.clone()];
    let open = src.rfind("](")? + 2;
    let raw = src[open..].trim_end_matches(')').trim_start();
    // `<a b.md>` is taken whole (spaces allowed); otherwise the destination
    // ends at the first space (a title may follow).
    let raw = match raw.strip_prefix('<') {
        Some(rest) => rest.split('>').next().unwrap_or(""),
        None => raw.split_whitespace().next().unwrap_or(""),
    };
    let raw_start = range.start + src[open..].find(raw)? + open;
    // A literal `#` starts the subpath; `%23` is part of the name. The span
    // covers the path only, so a rename keeps `#Heading` / `#^block`.
    let (target, _) = split_target(raw, true);
    let path_len = raw.find('#').unwrap_or(raw.len());
    let (line, col) = lines.locate(base + range.start);
    Some(Link {
        kind: if embed {
            LinkKind::Embed
        } else {
            LinkKind::Markdown
        },
        target,
        line,
        col,
        target_span: base + raw_start..base + raw_start + path_len,
        is_wiki_syntax: false,
    })
}

#[cfg(test)]
mod tests;
