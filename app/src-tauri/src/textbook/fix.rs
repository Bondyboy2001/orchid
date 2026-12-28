//! Deterministic mechanical auto-fixer for converted textbook Markdown notes.
//! Never modifies anything inside fenced code blocks (` ``` ` / `~~~`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::{Value, json};

use super::markdown::*;
use super::printed::PdfText;
use super::{
    EQUATION_PREFIXES, FIGURE_F, extract_unconverted_tag_number, find_latex_command_args,
    has_dotted_figure_f, is_icon_image_size, is_running_header_candidate,
    is_suspended_hyphen_follower, local_image_png_dims, normalize_heading_key, stray_character,
    undotted_figures_f,
};

/// The audit already lists a header from 3 on; one that comes less often than this may be real text.
const AUTO_STRIP_HEADER_MIN_COUNT: usize = 5;

macro_rules! fix_options {
    ($($name:ident = $default:literal,)*) => {
        /// What `fix_note` does: the switches of the `fix_textbook_note` tool, by the same names.
        #[derive(Debug, Clone)]
        pub struct FixOptions {
            $(pub $name: bool,)*
            pub strip_headers: Vec<String>,
        }

        impl Default for FixOptions {
            fn default() -> Self {
                Self { $($name: $default,)* strip_headers: Vec::new() }
            }
        }

        impl FixOptions {
            #[cfg(test)]
            pub(crate) const SWITCHES: &[(&str, bool)] = &[$((stringify!($name), $default)),*];

            /// The options a tool call gives. A value of the wrong type counts as left out.
            pub(crate) fn from_args(args: &Value) -> Self {
                Self {
                    $($name: args[stringify!($name)].as_bool().unwrap_or($default),)*
                    strip_headers: args["strip_headers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                }
            }
        }
    };
}

fix_options! {
    dry_run = false,
    hyphen_splits = true,
    equation_tags = true,
    figure_spacing = true,
    wrap_callouts = true,
    remove_contents = true,
    normalize_headings = true,
    align_headings_to_pdf = true,
    lint_spacing = true,
    unwrap_lines = true,
    remove_rules = true,
    group_footnotes = true,
    group_figures = true,
    link_eq_refs = true,
    remove_outputs = true,
    tag_code_blocks = true,
    fix_bold_math = true,
    bullet_paragraphs = false,
}

pub(super) struct FixSummary {
    pub quality: Value,
    pub unmatched_callouts: Vec<String>,
    pub counts: Value,
    pub bold_evidence: Vec<Value>,
    /// The formulas corrected from the PDF's glyphs, before and after.
    pub corrected: Vec<(String, String)>,
    pub stripped_headers: Vec<String>,
    /// How many `---` lines went.
    pub removed_rules: usize,
}

/// The text after a bullet character starting `s`. Only `•` counts without a space, and a
/// row of them (`● ● ○`) is text.
fn typed_bullet(s: &str) -> Option<&str> {
    const BULLETS: [char; 10] = ['•', '●', '◦', '▪', '‣', '⁃', '∙', '·', '○', '■'];
    let after = s.strip_prefix(BULLETS)?;
    let body = after.trim_start();
    ((s.starts_with('•') || body.len() < after.len())
        && !body.is_empty()
        && !body.starts_with(BULLETS))
    .then_some(body)
}

/// Brings lists indented as far as code back to the margin, where every Markdown reader
/// takes them as lists, with the lines nested in them. Returns how many lists.
fn unindent_far_lists(text: &str) -> (String, usize) {
    let mut lines: Vec<&str> = text.lines().collect();
    let mut lists = 0;
    let (mut in_list, mut in_display, mut after_blank) = (false, false, true);
    let mut next = front_matter_end(&lines);
    for (number, raw) in iter_unfenced_lines(text) {
        let row = number - 1;
        let trimmed = raw.trim();
        if row < next {
            continue;
        }
        if trimmed.is_empty() {
            after_blank = true;
            continue;
        }
        let blank_above = std::mem::replace(&mut after_blank, false);
        if trimmed.matches("$$").count() % 2 == 1 {
            in_display = !in_display;
            continue;
        }
        if in_display {
            continue;
        }
        let item = list_item(trimmed) || typed_bullet(trimmed).is_some();
        let indent = &raw[..raw.len() - raw.trim_start().len()];
        if !indent.starts_with("    ") && !indent.contains('\t') {
            if item || trimmed.starts_with("[^") {
                in_list = true;
            } else if indent.is_empty() && (blank_above || parse_atx_heading(raw).is_some()) {
                in_list = false;
            }
            continue;
        }
        if in_list || !item {
            continue;
        }
        next = (row..lines.len())
            .find(|&i| !lines[i].trim().is_empty() && !lines[i].starts_with(indent))
            .unwrap_or(lines.len());
        in_list = true;
        // Fenced code is kept as it is, to the letter.
        if lines[row..next]
            .iter()
            .any(|l| l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~"))
        {
            continue;
        }
        for line in &mut lines[row..next] {
            *line = line.strip_prefix(indent).unwrap_or(line);
        }
        lists += 1;
    }
    let mut out = lines.join("\n");
    if text.ends_with('\n') {
        out.push('\n');
    }
    (out, lists)
}

fn dedup_list_marker(raw: &str) -> Option<String> {
    let prefix_len = raw
        .bytes()
        .take_while(|&b| matches!(b, b' ' | b'\t' | b'>'))
        .count();
    let prefix = &raw[..prefix_len];
    let rest = &raw[prefix_len..];
    // `* * *` is a horizontal rule.
    if is_horizontal_rule(rest.trim_end()) {
        return None;
    }

    // A bullet character for a marker: `• text`
    if let Some(body) = typed_bullet(rest) {
        return Some(format!("{prefix}- {body}"));
    }

    // Duplicate unordered bullet: `- - text`, `* * text`, `- • text`
    for bullet in ["- ", "* ", "+ "] {
        if let Some(after) = rest.strip_prefix(bullet) {
            let trimmed = after.trim_start();
            let body = typed_bullet(trimmed).or_else(|| {
                ["- ", "* ", "+ "]
                    .iter()
                    .find_map(|dup| trimmed.strip_prefix(dup))
            });
            if let Some(body) = body {
                return Some(format!("{prefix}{bullet}{body}"));
            }
        }
    }

    // Duplicate ordered marker with same number: `1. 1. text`, `2. 2) text`, `3) 3. text`
    let d1 = rest.bytes().take_while(u8::is_ascii_digit).count();
    if d1 > 0
        && let Some(after1) = rest[d1..]
            .strip_prefix(". ")
            .or_else(|| rest[d1..].strip_prefix(") "))
    {
        let num1 = &rest[..d1];
        let sep1 = if rest[d1..].starts_with('.') {
            "."
        } else {
            ")"
        };
        let after1_trimmed = after1.trim_start();
        let d2 = after1_trimmed
            .bytes()
            .take_while(u8::is_ascii_digit)
            .count();
        if d2 > 0
            && let Some(body) = after1_trimmed[d2..]
                .strip_prefix(". ")
                .or_else(|| after1_trimmed[d2..].strip_prefix(") "))
        {
            let num2 = &after1_trimmed[..d2];
            if num2 == num1 {
                return Some(format!("{prefix}{num1}{sep1} {body}"));
            }
            // Sequential or slightly jumped OCR-doubled marker (e.g. `1. 2. Item` -> `2. Item`, `1. 4. Item` -> `4. Item`)
            if let (Ok(n1), Ok(n2)) = (num1.parse::<usize>(), num2.parse::<usize>())
                && n2 > n1
                && n2 <= n1 + 5
            {
                let sep2 = if after1_trimmed[d2..].starts_with('.') {
                    "."
                } else {
                    ")"
                };
                return Some(format!("{prefix}{num2}{sep2} {body}"));
            }
        }
    }
    None
}

fn normalize_numbered_heading(raw: &str) -> Option<String> {
    let (level, title) = parse_atx_heading(raw)?;
    let num_end = title
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'.')
        .count();
    if num_end == 0 {
        return None;
    }
    let num = title[..num_end].trim_end_matches('.');
    if num.is_empty() {
        return None;
    }
    let after = title[num_end..].trim_start();
    let rest = after
        .strip_prefix('|')
        .or_else(|| after.strip_prefix('—'))
        .or_else(|| after.strip_prefix('–'))
        .or_else(|| after.strip_prefix(':'))?;
    let clean_title = rest.trim();
    if clean_title.is_empty() {
        return None;
    }
    Some(format!("{} {num}. {clean_title}", "#".repeat(level)))
}

fn normalize_ocr_unicode_line(line: &str) -> (String, usize) {
    let mut out = String::with_capacity(line.len());
    let mut fixes = 0usize;
    let mut in_code = false;
    for ch in line.chars() {
        if ch == '`' {
            in_code = !in_code;
            out.push('`');
            continue;
        }
        if in_code {
            out.push(ch);
            continue;
        }
        if let Some((_, plain)) = stray_character(ch) {
            out.push_str(plain);
            fixes += 1;
        } else {
            out.push(ch);
        }
    }
    (out, fixes)
}

fn normalize_fig_abbrev_line(line: &str) -> (String, usize) {
    let mut out = String::with_capacity(line.len() + 8);
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut fixes = 0usize;
    let mut in_code = false;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            out.push('`');
            i += 1;
            continue;
        }
        if !in_code
            && i + 4 <= bytes.len()
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            && bytes[i..i + 3].eq_ignore_ascii_case(b"fig")
        {
            let after = &line[i + 3..];
            let sep_len = if after.starts_with(". ") {
                2
            } else if after.starts_with(' ') {
                1
            } else {
                0
            };
            if sep_len > 0 && read_fig_number(&after[sep_len..]).is_some() {
                let replacement = if bytes[i].is_ascii_uppercase() {
                    "Figure "
                } else {
                    "figure "
                };
                out.push_str(replacement);
                i += 3 + sep_len;
                fixes += 1;
                continue;
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, fixes)
}

fn split_separator(
    left: &str,
    right: &str,
    source: Option<&super::notation::Source>,
) -> Option<&'static str> {
    if is_suspended_hyphen_follower(right) {
        return None;
    }
    match source {
        Some(pdf) => pdf.split_separator(left, right),
        None => Some(""),
    }
}

fn join_hyphen_splits_in_line(
    line: &mut String,
    visible: &str,
    source: Option<&super::notation::Source>,
) -> usize {
    let mut count = 0;
    for (at, _) in visible.rmatch_indices("- ") {
        if !visible[..at].ends_with(|c: char| c.is_ascii_lowercase())
            || !visible[at + 2..].starts_with(|c: char| c.is_ascii_lowercase())
        {
            continue;
        }
        let left = visible[..at]
            .rsplit(|c: char| !c.is_ascii_alphabetic())
            .next()
            .unwrap();
        let right = visible[at + 2..]
            .split(|c: char| !c.is_ascii_alphabetic())
            .next()
            .unwrap();
        if let Some(replacement) = split_separator(left, right, source) {
            line.replace_range(at..at + 2, replacement);
            count += 1;
        }
    }
    count
}

fn apply_inline_equation_tag(
    body: &str,
    chapter: usize,
    used: &mut BTreeSet<String>,
) -> Option<String> {
    let (start, end, num) = extract_unconverted_tag_number(body)?;
    // Lines numbered one by one have no single number for the whole display.
    if body[end..].contains("\\\\")
        && extract_unconverted_tag_number(&format!("{}{}", &body[..start], &body[end..])).is_some()
    {
        return None;
    }
    let trimmed_start = body[..start].trim_end_matches([' ', '\t']).len();
    let mut tag = format!(" \\tag{{{num}}}");
    if !body.contains("\\label{") {
        let label = make_unique_label(chapter, &num, used);
        tag.push_str(&format!("\\label{{{label}}}"));
    }
    let prefix = &body[..trimmed_start];
    let suffix = body[end..].trim_start_matches([' ', '\t']);
    let joined = if suffix.trim().is_empty() {
        format!("{prefix}{tag}{suffix}")
    } else if let Some(env_end) = ["\\end{aligned}", "\\end{gathered}", "\\end{split}"]
        .iter()
        .filter_map(|marker| suffix.rfind(marker).map(|p| p + marker.len()))
        .max()
    {
        let sep = if prefix.ends_with('\n') || suffix.starts_with('\n') || prefix.is_empty() {
            ""
        } else {
            " "
        };
        format!(
            "{prefix}{sep}{}{tag}{}",
            &suffix[..env_end],
            &suffix[env_end..]
        )
    } else {
        format!("{prefix}{tag}{suffix}")
    };
    Some(joined)
}

fn convert_multiline_equation_tag(
    slice: &mut [String],
    chapter: usize,
    used: &mut BTreeSet<String>,
) -> bool {
    let block = slice.join("\n");
    if !block.contains("quad") && !block.contains("&&") {
        return false;
    }
    let Some(body) = block.trim_end().strip_suffix("$$") else {
        return false;
    };
    let Some(updated) = apply_inline_equation_tag(body, chapter, used) else {
        return false;
    };
    let rebuilt = format!("{updated}$$");
    let parts: Vec<&str> = rebuilt.split('\n').collect();
    if parts.len() != slice.len() {
        return false;
    }
    for (slot, part) in slice.iter_mut().zip(parts) {
        *slot = part.to_owned();
    }
    true
}

fn record_equation_labels(
    line: &str,
    scope: usize,
    labels: &mut BTreeMap<(usize, String), Option<String>>,
) {
    let tags = find_latex_command_args(line, "\\tag");
    let names = find_latex_command_args(line, "\\label");
    if let ([tag], [name]) = (tags.as_slice(), names.as_slice()) {
        labels
            .entry((scope, tag.clone()))
            .and_modify(|v| *v = None)
            .or_insert_with(|| Some(name.clone()));
    }
}

fn finalize_equations(
    lines: &mut [String],
    opts: &FixOptions,
    used: &mut BTreeSet<String>,
) -> (usize, usize) {
    if !opts.equation_tags && !opts.link_eq_refs {
        return (0, 0);
    }
    let mut labels = BTreeMap::new();
    let mut prose = Vec::new();
    let mut chapter = 0;
    let mut owner = None;
    let mut scope = 0;
    let mut chapters = super::footnotes::ChapterScope::default();
    let mut display_start: Option<usize> = None;
    let mut in_align_env = false;
    let mut converted = 0;
    let visible = unfenced(lines);
    for idx in 0..lines.len() {
        if !visible[idx] {
            continue;
        }
        if display_start.is_none()
            && let Some((level, title)) = parse_atx_heading(&lines[idx])
        {
            super::guard::update_chapter(&mut owner, &lines[idx]);
            let number = super::footnotes::chapter(title);
            if chapters.starts(level, title) {
                scope += 1;
                chapter = owner.or(number).map_or(chapter + 1, |n| n as usize);
            }
            continue;
        }

        let text = lines[idx].trim();
        if display_start.is_none() && text.starts_with('>') && text.contains("$$") {
            continue;
        }
        let in_display = display_start.is_some();
        let math = in_display || text.starts_with("$$");
        let toggles = math && text.matches("$$").count() % 2 == 1;
        let single_line_display = !in_display && text.starts_with("$$") && !toggles;

        if single_line_display
            && opts.equation_tags
            && (lines[idx].contains("quad") || lines[idx].contains("&&"))
        {
            if let Some(body) = lines[idx].trim_end().strip_suffix("$$")
                && let Some(updated) = apply_inline_equation_tag(body, chapter, used)
            {
                lines[idx] = format!("{updated}$$");
                converted += 1;
            }
        } else if in_display && !toggles {
            if lines[idx].contains(r"\begin{align}") || lines[idx].contains(r"\begin{align*}") {
                in_align_env = true;
            }
            if opts.equation_tags
                && in_align_env
                && lines[idx].contains("quad")
                && let Some(updated) = apply_inline_equation_tag(&lines[idx], chapter, used)
            {
                lines[idx] = updated;
                converted += 1;
            }
        } else if toggles {
            if let Some(start_idx) = display_start.take() {
                in_align_env = false;
                if opts.equation_tags
                    && convert_multiline_equation_tag(&mut lines[start_idx..=idx], chapter, used)
                {
                    converted += 1;
                }
                if opts.link_eq_refs {
                    for line in &lines[start_idx..=idx] {
                        record_equation_labels(line, scope, &mut labels);
                    }
                }
                continue;
            } else {
                display_start = Some(idx);
                in_align_env =
                    lines[idx].contains(r"\begin{align}") || lines[idx].contains(r"\begin{align*}");
            }
        }

        if opts.link_eq_refs {
            if !math {
                prose.push((idx, scope));
            } else if display_start.is_none() {
                record_equation_labels(&lines[idx], scope, &mut labels);
            }
        }
    }
    let mut linked = 0;
    for (idx, scope) in prose {
        let (updated, count) = link_eq_refs_in_line(&lines[idx], scope, &labels);
        if count > 0 {
            lines[idx] = updated;
            linked += count;
        }
    }
    (converted, linked)
}

fn make_unique_label(chapter_idx: usize, num: &str, used: &mut BTreeSet<String>) -> String {
    let base = if chapter_idx > 0 {
        format!("eq:ch{chapter_idx}-{num}")
    } else {
        format!("eq:{num}")
    };
    if used.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

/// Convert explicit `Eq. (N)` / `Equation (N)` in prose to `Eq. $\eqref{label}$` when
/// `(chapter_idx, N)` maps unambiguously to a single `\label{...}`.
fn link_eq_refs_in_line(
    line: &str,
    chapter_idx: usize,
    chapter_labels: &BTreeMap<(usize, String), Option<String>>,
) -> (String, usize) {
    let mut out = String::with_capacity(line.len() + 16);
    let mut i = 0;
    let mut linked = 0usize;
    let mut in_code = false;
    let mut in_math = false;
    let bytes = line.as_bytes();

    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            out.push('`');
            i += 1;
            continue;
        }
        if !in_code && bytes[i] == b'$' {
            in_math = !in_math;
            out.push('$');
            i += 1;
            continue;
        }
        if !in_code
            && !in_math
            && matches!(bytes[i], b'E' | b'e')
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let rest = &line[i..];
            let lower = rest.to_ascii_lowercase();
            let matched = EQUATION_PREFIXES.into_iter().find(|p| lower.starts_with(p));
            if let Some(prefix) = matched
                && let Some(close) = rest[prefix.len()..].find(')')
            {
                let num = rest[prefix.len()..prefix.len() + close].trim();
                if let Some(Some(label)) = chapter_labels.get(&(chapter_idx, num.to_owned())) {
                    let word_len = prefix.find('(').unwrap();
                    let orig_word = rest[..word_len].trim_end();
                    out.push_str(orig_word);
                    out.push_str(" $\\eqref{");
                    out.push_str(label);
                    out.push_str("}$");
                    i += prefix.len() + close + 1;
                    linked += 1;
                    continue;
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, linked)
}

/// Apply 100%-safe mechanical textbook cleanups without modifying fenced code blocks.
#[cfg(test)]
pub(super) fn fix_markdown(text: &str, opts: &FixOptions) -> (String, FixSummary) {
    fix_markdown_with_outline(text, opts, None)
}

/// Apply 100%-safe mechanical textbook cleanups, optionally aligning heading `#` levels
/// against the companion PDF's outline bookmarks.
#[cfg(test)]
pub(super) fn fix_markdown_with_outline(
    text: &str,
    opts: &FixOptions,
    pdf_outline: Option<&[crate::pdf_kit::PdfOutlineEntry]>,
) -> (String, FixSummary) {
    fix_markdown_with_context(text, opts, pdf_outline, None, None)
}

pub(super) fn html_images() -> &'static regex::Regex {
    static TAG: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?is)<img\b(?:[^'">]|"[^"]*"|'[^']*')*>"#).unwrap()
    });
    &TAG
}

/// Stands for an image's markup while the Markdown passes run.
const IMAGE_MASK: &str = "\u{e000}orchidimg";

fn protect_images(original: &str) -> (std::borrow::Cow<'_, str>, Vec<&str>) {
    let mut images = Vec::new();
    let mut masked = String::new();
    let mut start = 0;
    for tag in html_images().find_iter(original) {
        masked.push_str(&original[start..tag.start()]);
        masked.push_str(&format!("{IMAGE_MASK}{}\u{e001}", images.len()));
        images.push(tag.as_str());
        start = tag.end();
    }
    if images.is_empty() {
        return (original.into(), images);
    }
    masked.push_str(&original[start..]);
    (masked.into(), images)
}

fn restore_images(text: String, images: &[&str]) -> Result<String, String> {
    if images.is_empty() {
        return Ok(text);
    }
    static PATTERN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(&format!("{IMAGE_MASK}([0-9]+)\u{e001}")).unwrap()
    });
    let restored = PATTERN
        .replace_all(&text, |cap: &regex::Captures| {
            cap[1]
                .parse::<usize>()
                .ok()
                .and_then(|i| images.get(i))
                .copied()
                .unwrap_or("")
        })
        .into_owned();
    if !html_images()
        .find_iter(&restored)
        .map(|m| m.as_str())
        .eq(images.iter().copied())
    {
        return Err("HTML image markup or order changed. No changes saved.".into());
    }
    Ok(restored)
}

pub(super) fn checked_pass(
    original: &str,
    opts: &FixOptions,
    outline: Option<&[crate::pdf_kit::PdfOutlineEntry]>,
    dir: Option<&Path>,
    source: Option<&super::notation::Source>,
) -> Result<(String, FixSummary), String> {
    let code = source
        .and_then(super::notation::Source::own_code)
        .filter(|_| opts.tag_code_blocks);
    let repair = |text: &str| {
        code.map_or_else(
            || (text.to_owned(), super::listing::Repairs::default()),
            |code| super::listing::repair(text, code),
        )
    };
    let (listed, mut listings) = repair(original);
    let (masked, images) = protect_images(&listed);
    if !images.is_empty() && original.contains(IMAGE_MASK) {
        return Err("Cannot safely protect image markup.".into());
    }
    let (fixed, mut summary) = fix_markdown_with_context(&masked, opts, outline, dir, source);
    if !super::preserves_blocks(&masked, &fixed, opts.tag_code_blocks) {
        return Err("Image markup or fenced bodies changed before notebook validation.".into());
    }
    let blank = PdfText::default();
    let pdf = source.map_or(&blank, super::notation::Source::printed);
    let (fixed, joins) = if opts.tag_code_blocks && !pdf.is_empty() {
        super::review::listing_continuations(&fixed, pdf.text())
    } else {
        (fixed, Vec::new())
    };
    let (candidate, mut report) = super::quality::inspect(&fixed, pdf, opts);
    // The other repairs may have made more of the book's code readable.
    let (candidate, more) = repair(&candidate);
    listings.file_names += more.file_names;
    listings.indented += more.indented;
    listings.inline += more.inline;
    listings.spaced += more.spaced;
    // Last: the repairs above find algorithms, footnotes and split sentences by their rules.
    let (candidate, rules) = if opts.remove_rules {
        remove_rules(&candidate)
    } else {
        (candidate, 0)
    };
    summary.removed_rules = rules;
    summary.counts["removedRules"] = json!(rules);
    summary.counts["listingContinuations"] = json!(joins.len());
    summary.counts["codeFileNames"] = json!(listings.file_names);
    summary.counts["codeIndentation"] = json!(listings.indented);
    summary.counts["inlineCode"] = json!(listings.inline);
    summary.counts["codeGaps"] = json!(listings.spaced);
    report["listingContinuations"] = json!(joins);
    let candidate = restore_images(candidate, &images)?;
    let pairs = report["stats"]["printedContinuationPairs"]
        .as_u64()
        .unwrap_or(0) as usize;
    if candidate == original {
        report["preservation"] = json!({
            "bodyRetention": 100.0,
            "rawRetention": 100.0,
            "minimum": super::guard::MINIMUM,
            "lostWords": {"total": 0, "sample": []},
            "captionChecks": 0,
            "imageMarkupPreserved": true,
            "labelsPreserved": true,
            "printedContinuationPairs": pairs,
        });
    } else {
        if super::protected_blocks(original).0 != super::protected_blocks(&candidate).0 {
            return Err("Image markup changed during validation. No changes saved.".into());
        }
        let notices = super::continuations::page_break_notices();
        let baseline = if pairs > 0 {
            std::borrow::Cow::Owned(original.replacen(&notices, "", pairs))
        } else {
            std::borrow::Cow::Borrowed(original)
        };
        report["preservation"] =
            super::guard::preserve_with_raw(&baseline, original, &candidate, &summary.corrected)?;
        report["preservation"]["printedContinuationPairs"] = json!(pairs);
    }
    for name in super::continuations::REPAIR_KINDS {
        summary.counts[name] = json!(report["stats"][name].as_u64().unwrap_or(0));
    }
    let candidate = if opts.remove_outputs {
        super::outputs::remove(candidate, &mut report)
    } else {
        candidate
    };
    let removed = report["removedOutputs"].as_array().map_or(0, Vec::len);
    summary.counts["removedOutputs"] = json!(removed);
    report["preservation"]["removedOutputs"] = json!(removed);
    if removed > 0 {
        if super::protected_blocks(original).0 != super::protected_blocks(&candidate).0 {
            return Err("Output removal changed image markup. No changes saved.".into());
        }
        report["preservation"]["finalRawRetention"] =
            json!(super::guard::retention(original, &candidate));
    }
    report["fontEvidence"] = json!(summary.bold_evidence);
    summary.quality = report;
    Ok((candidate, summary))
}

/// Apply 100%-safe mechanical textbook cleanups with optional PDF outline alignment
/// and note directory (used to avoid wrapping tiny margin icons into `[!figure]` callouts).
pub(super) fn fix_markdown_with_context(
    text: &str,
    opts: &FixOptions,
    pdf_outline: Option<&[crate::pdf_kit::PdfOutlineEntry]>,
    note_dir: Option<&Path>,
    source: Option<&super::notation::Source>,
) -> (String, FixSummary) {
    let unwrapped;
    let (text, url_count) = if opts.tag_code_blocks {
        let (source, links) = unwrap_url_fences(text);
        unwrapped = source;
        (unwrapped.as_str(), links.len())
    } else {
        (text, 0)
    };
    let unindented;
    let (text, far_lists) = if opts.lint_spacing {
        let (source, lists) = unindent_far_lists(text);
        unindented = source;
        (unindented.as_str(), lists)
    } else {
        (text, 0)
    };
    let preserve_figure_links = text.to_ascii_lowercase().contains("<figcaption");
    let normalize_fig_abbrev_line = |line: &str| {
        if preserve_figure_links {
            (line.to_owned(), 0)
        } else {
            self::normalize_fig_abbrev_line(line)
        }
    };
    let trailing_newline = text.ends_with('\n');

    // Build unambiguous normalized-title -> PDF level map for heading alignment.
    let mut pdf_levels: BTreeMap<String, Option<usize>> = BTreeMap::new();
    if opts.align_headings_to_pdf
        && let Some(entries) = pdf_outline
    {
        for entry in entries {
            let key = normalize_heading_key(&entry.text);
            if key.is_empty() {
                continue;
            }
            let lvl = entry.level.clamp(1, 6);
            pdf_levels
                .entry(key)
                .and_modify(|v| {
                    if *v != Some(lvl) {
                        *v = None;
                    }
                })
                .or_insert(Some(lvl));
        }
    }

    let mut used_labels: BTreeSet<String> = BTreeSet::new();
    let protected_headers = super::hard_break_labels(text);
    let mut header_counts: BTreeMap<String, usize> = BTreeMap::new();
    for (_, raw) in iter_unfenced_lines(text) {
        for lbl in find_latex_command_args(raw, "\\label") {
            used_labels.insert(lbl);
        }
        let trimmed = raw.trim();
        if parse_atx_heading(raw).is_none()
            && !is_table_row(trimmed)
            && (6..=70).contains(&trimmed.chars().count())
            && is_running_header_candidate(trimmed)
            && !protected_headers.contains(trimmed)
        {
            *header_counts.entry(trimmed.to_owned()).or_insert(0) += 1;
        }
    }
    let mut strip_headers: BTreeSet<String> = header_counts
        .into_iter()
        .filter(|(_, count)| *count >= AUTO_STRIP_HEADER_MIN_COUNT)
        .map(|(h, _)| h)
        .collect();
    for explicit in &opts.strip_headers {
        let t = explicit.trim();
        if !t.is_empty() {
            strip_headers.insert(t.to_owned());
        }
    }

    let mut fig_normalized = 0usize;
    let mut display_math_lines = 0usize;
    let mut stripped_headers_count = 0usize;
    let mut hyphen_fixes = 0usize;
    let mut removed_contents_sections = 0usize;
    let mut normalized_headings = 0usize;
    let mut pdf_aligned_headings = 0usize;
    let mut lint_fixes = 0usize;
    let mut unicode_fixes = 0usize;
    let mut duplicate_list_markers = 0usize;

    let mut out_lines: Vec<String> = Vec::new();
    let mut fence = FenceState::default();
    let mut in_display = false;
    let mut skip_contents_level: Option<usize> = None;

    for (row, raw) in text.lines().enumerate() {
        let trimmed = raw.trim();
        if fence.step(raw).is_fenced() {
            if skip_contents_level.is_none() {
                out_lines.push(raw.to_owned());
            }
            continue;
        }

        // Fix missing space after `##..######` (e.g. `##Introduction` -> `## Introduction`)
        let raw_owned;
        let raw = if opts.lint_spacing && !in_display {
            let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
            if (2..=6).contains(&hashes)
                && trimmed
                    .as_bytes()
                    .get(hashes)
                    .is_some_and(|b| !b.is_ascii_whitespace() && *b != b'#')
            {
                lint_fixes += 1;
                raw_owned = format!("{} {}", &trimmed[..hashes], &trimmed[hashes..]);
                raw_owned.as_str()
            } else {
                raw
            }
        } else {
            raw
        };

        if let Some((level, title)) = parse_atx_heading(raw) {
            if let Some(skip_lvl) = skip_contents_level {
                if level <= skip_lvl || opens_prose(text.lines().skip(row + 1)) {
                    skip_contents_level = None;
                } else {
                    continue;
                }
            }
            if opts.remove_contents && is_contents_heading(title) {
                skip_contents_level = Some(level);
                removed_contents_sections += 1;
                continue;
            }
            let mut line = if opts.normalize_headings
                && let Some(norm_h) = normalize_numbered_heading(raw)
            {
                normalized_headings += 1;
                norm_h
            } else {
                raw.to_owned()
            };
            if opts.align_headings_to_pdf
                && let Some((cur_lvl, cur_title)) = parse_atx_heading(&line)
                && let Some(Some(expected)) = pdf_levels.get(&normalize_heading_key(cur_title))
                && *expected != cur_lvl
                && !(*expected == 1
                    && cur_lvl > 1
                    && super::layout::numbered_key(cur_title).is_none()
                    && (out_lines.iter().rev().any(|s| {
                        parse_atx_heading(s).is_some_and(|(lvl, t)| {
                            lvl == 1 && normalize_heading_key(t) == normalize_heading_key(cur_title)
                        })
                    }) || pdf_outline.is_some_and(|entries| {
                        entries.iter().any(|e| {
                            e.level == 1
                                && super::layout::numbered_key(&e.text).is_some()
                                && normalize_heading_key(&e.text)
                                    == normalize_heading_key(cur_title)
                        })
                    })))
            {
                line = format!("{} {cur_title}", "#".repeat(*expected));
                pdf_aligned_headings += 1;
            }
            let (norm, n) = normalize_fig_abbrev_line(&line);
            fig_normalized += n;
            out_lines.push(norm);
            continue;
        }

        if skip_contents_level.is_some() {
            continue;
        }

        if !in_display && strip_headers.contains(trimmed) {
            stripped_headers_count += 1;
            continue;
        }

        // A display in a quote or in a table's row has to stay on its line.
        if !in_display && trimmed.starts_with(['>', '|']) && trimmed.contains("$$") {
            out_lines.push(raw.to_owned());
            continue;
        }
        if !in_display && trimmed.contains("$$") {
            let parts: Vec<&str> = raw.split("$$").collect();
            if parts.len() == 3 {
                let before = parts[0].trim_end();
                let body = parts[1].trim().to_owned();
                let after = parts[2].trim_start();
                let glued = !before.trim().is_empty() || !after.trim().is_empty();
                if glued {
                    display_math_lines += 1;
                    if !before.trim().is_empty() {
                        let (norm, n) = normalize_fig_abbrev_line(before);
                        fig_normalized += n;
                        out_lines.push(norm);
                        out_lines.push(String::new());
                    }
                    out_lines.push("$$".to_owned());
                    out_lines.push(body);
                    out_lines.push("$$".to_owned());
                    if !after.trim().is_empty() {
                        out_lines.push(String::new());
                        let (norm, n) = normalize_fig_abbrev_line(after);
                        fig_normalized += n;
                        out_lines.push(norm);
                    }
                    continue;
                } else {
                    out_lines.push(format!("{}$${body}$$", parts[0]));
                    continue;
                }
            } else if parts.len() == 2 {
                let before = parts[0].trim_end();
                let after = parts[1].trim();
                in_display = true;
                if !before.trim().is_empty() {
                    display_math_lines += 1;
                    let (norm, n) = normalize_fig_abbrev_line(before);
                    fig_normalized += n;
                    out_lines.push(norm);
                    out_lines.push(String::new());
                    out_lines.push("$$".to_owned());
                    if !after.is_empty() {
                        out_lines.push(after.to_owned());
                    }
                    continue;
                }
                out_lines.push(raw.to_owned());
                continue;
            }
        } else if in_display {
            if let Some(pos) = raw.find("$$") {
                let before = raw[..pos].trim_end();
                let after = raw[pos + 2..].trim_start();
                in_display = false;
                if !after.is_empty() {
                    display_math_lines += 1;
                    if !before.trim().is_empty() {
                        out_lines.push(before.to_owned());
                    }
                    out_lines.push("$$".to_owned());
                    out_lines.push(String::new());
                    let (norm, n) = normalize_fig_abbrev_line(after);
                    fig_normalized += n;
                    out_lines.push(norm);
                } else {
                    out_lines.push(raw.to_owned());
                }
                continue;
            }
            out_lines.push(raw.to_owned());
            continue;
        }

        if raw.contains("![") {
            out_lines.push(raw.to_owned());
            continue;
        }
        let (unicode_clean, n_uni) = normalize_ocr_unicode_line(raw);
        unicode_fixes += n_uni;
        let (mut line, n_fig) = normalize_fig_abbrev_line(&unicode_clean);
        fig_normalized += n_fig;
        if let Some(deduped) = dedup_list_marker(&line) {
            duplicate_list_markers += 1;
            line = deduped;
        }
        out_lines.push(line);
    }

    // Join safe newline-wrapped hyphen splits (`differen-\ntiable`) outside code fences/math/headings.
    if opts.hyphen_splits {
        let mut merged: Vec<String> = Vec::with_capacity(out_lines.len());
        let mut fence = FenceState::default();
        let mut math_open = false;
        let mut i = 0;
        while i < out_lines.len() {
            let line = &out_lines[i];
            let trimmed = line.trim();
            if fence.step(line).is_fenced() {
                merged.push(line.clone());
                i += 1;
                continue;
            }
            if trimmed.contains("$$") && trimmed.matches("$$").count() % 2 == 1 {
                math_open = !math_open;
            }
            if !math_open
                && !trimmed.starts_with("$$")
                && parse_atx_heading(line).is_none()
                && !is_table_row(trimmed)
                && trimmed.ends_with('-')
                && trimmed
                    .chars()
                    .rev()
                    .nth(1)
                    .is_some_and(|c| c.is_ascii_lowercase())
                && let Some(next_line) = out_lines.get(i + 1)
            {
                let next_trimmed = next_line.trim_start();
                if next_trimmed
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_lowercase())
                {
                    let right_word = next_trimmed
                        .split(|c: char| !c.is_ascii_alphabetic())
                        .next()
                        .unwrap_or("");
                    let base = line.trim_end().strip_suffix('-').unwrap();
                    let left_word = base
                        .rsplit(|c: char| !c.is_ascii_alphabetic())
                        .next()
                        .unwrap();
                    if let Some(separator) = split_separator(left_word, right_word, source) {
                        let joined = format!("{base}{separator}{next_trimmed}");
                        merged.push(joined);
                        hyphen_fixes += 1;
                        i += 2;
                        continue;
                    }
                }
            }
            merged.push(line.clone());
            i += 1;
        }
        out_lines = merged;
    }

    if opts.align_headings_to_pdf
        && let Some(entries) = pdf_outline
    {
        pdf_aligned_headings += super::layout::chapter_openers(&mut out_lines, entries);
    }
    let joined_chapters = if opts.align_headings_to_pdf {
        super::layout::join_chapters(&mut out_lines, pdf_outline.unwrap_or_default())
    } else {
        0
    };
    if opts.group_figures || opts.wrap_callouts {
        super::layout::attach_pictures(&mut out_lines);
    }
    if opts.wrap_callouts {
        super::layout::prepare(&mut out_lines);
    }
    let hierarchy = if opts.normalize_headings
        && opts.align_headings_to_pdf
        && let Some(entries) = pdf_outline
    {
        super::layout::repair_hierarchy(&mut out_lines, entries)
    } else {
        0
    };
    let (equation_tags, linked_eq_refs) =
        finalize_equations(&mut out_lines, opts, &mut used_labels);
    let mut truncated = Vec::new();
    let (mut html_fixed, converted_html_tables, incomplete_tables) =
        super::tables::convert(&out_lines, &mut truncated);
    let recovered_pages = source
        .map(|s| super::recovery::recover(&mut html_fixed, &truncated, s))
        .unwrap_or_default();
    let (cite_fixed, repaired_citations) = fix_broken_citations(&html_fixed);
    let (mut final_lines, blocks) = format_book_blocks(&cite_fixed, opts, note_dir);

    let (promoted_lines, promoted_callouts) = promote_untitled_callouts(&final_lines);
    final_lines = promoted_lines;

    if final_lines.iter().any(|l| has_dotted_figure_f(l)) {
        let (fixed, n) = normalize_missing_dot_fig_f_lines(&final_lines);
        final_lines = fixed;
        fig_normalized += n;
    }

    let transcribed = if opts.wrap_callouts {
        super::layout::transcribed_figures(&mut final_lines)
    } else {
        0
    };
    let (converted_footnotes, recovered_tails) = if opts.group_footnotes {
        convert_superscripts(&mut final_lines, source.map_or("", |s| s.layout()))
    } else {
        (0, 0)
    };

    let figs_already_grouped = opts.group_figures && figures_already_grouped(&final_lines);
    let mut grouped_footnotes = 0usize;
    if opts.group_footnotes {
        let (grouped, n_fn) = group_footnote_definitions(&final_lines);
        final_lines = grouped;
        grouped_footnotes = n_fn;
    }

    // A page-bottom definition can separate a table from its fenced output.
    let mut tagged_code_blocks = 0usize;
    if opts.tag_code_blocks {
        let (tagged, n) = tag_untagged_code_fences(&final_lines);
        final_lines = tagged;
        tagged_code_blocks = n;
    }

    let across_figures = if opts.unwrap_lines
        && opts.hyphen_splits
        && let Some(pdf) = source
    {
        super::layout::split_across_figure(&mut final_lines, pdf.layout())
    } else {
        0
    };
    let mut rejoined = if opts.unwrap_lines {
        super::layout::reconnect(&mut final_lines)
    } else {
        0
    };
    // Optional pass: unwrap hard-wrapped prose lines and mid-sentence blank-line splits.
    let mut unwrapped_lines = 0usize;
    if opts.unwrap_lines {
        let (unwrapped, n_unwrap) = unwrap_prose_lines(&final_lines);
        final_lines = unwrapped;
        unwrapped_lines = n_unwrap;
    }

    let margin_words = if opts.hyphen_splits
        && opts.unwrap_lines
        && let Some(pdf) = source
    {
        super::recovery::margin_words(&mut final_lines, pdf.layout())
    } else {
        0
    };
    let expanded = if opts.wrap_callouts {
        super::layout::expand_groups(&mut final_lines, preserve_figure_links)
    } else {
        0
    };
    let table_refs = if opts.wrap_callouts {
        super::layout::table_references(&mut final_lines)
    } else {
        Vec::new()
    };
    let (mut boxed, mut placement) = if opts.wrap_callouts {
        let boxed = super::layout::boxes(&mut final_lines);
        let placement = super::layout::place(&mut final_lines, figs_already_grouped);
        (boxed, placement)
    } else {
        (0, super::layout::Placement::default())
    };

    if opts.unwrap_lines && opts.wrap_callouts {
        rejoined += super::layout::reconnect(&mut final_lines);
    }
    if opts.hyphen_splits {
        let mask = super::footnotes::prose(&final_lines.join("\n"));
        for (line, visible) in final_lines.iter_mut().zip(mask.lines()) {
            if visible.contains("- ") {
                hyphen_fixes += join_hyphen_splits_in_line(line, visible, source);
            }
        }
    }
    if opts.unwrap_lines
        && opts.wrap_callouts
        && let Some(pdf) = source
    {
        rejoined += super::source_review::bridge_floats(&mut final_lines, pdf.layout());
    }
    // Near the rules of `editor/format.ts`, which also spaces numbered lists:
    // - exactly one blank line around top-level ATX headings, `$$` display math blocks,
    //   fenced code blocks, and standalone local images
    // - collapse multiple consecutive blank lines to one
    // - strip leading/trailing blank lines and non-code trailing whitespace
    if opts.lint_spacing {
        let (tidied, n_lint) = apply_md_lint_spacing(&final_lines);
        final_lines = tidied;
        lint_fixes += n_lint;
    }

    if opts.wrap_callouts {
        boxed += wrap_brace_pseudocode_callouts(&mut final_lines);
    }

    let bulleted_paragraphs = if opts.bullet_paragraphs {
        bullet_prose_paragraphs(&mut final_lines)
    } else {
        0
    };

    if opts.wrap_callouts && (rejoined > 0 || bulleted_paragraphs > 0) {
        // Reconnected introductions and list boundaries can extend the block a caption follows.
        let settled = super::layout::place(&mut final_lines, figs_already_grouped);
        placement.moved += settled.moved;
        placement.unmatched = settled.unmatched;
        placement.matched = settled.matched;
    }
    let grouped_figures = if opts.group_figures {
        let (grouped, n_fig) = group_figure_callouts(&final_lines, figs_already_grouped);
        final_lines = grouped;
        n_fig
    } else {
        0
    };
    if opts.lint_spacing
        && ((opts.wrap_callouts && (rejoined > 0 || boxed > 0))
            || bulleted_paragraphs > 0
            || grouped_figures > 0
            || figs_already_grouped)
    {
        let (tidied, n) = apply_md_lint_spacing(&final_lines);
        final_lines = tidied;
        lint_fixes += n;
    }
    let mut result = final_lines.join("\n");
    if trailing_newline || (opts.lint_spacing && !result.is_empty()) {
        result.push('\n');
    }

    let mut corrected = Vec::new();
    let (result, closed, evidence) = if opts.fix_bold_math {
        let (result, closed, mut evidence) = super::notation::repair(&result, source);
        match source.and_then(super::notation::Source::own_glyphs) {
            Some(glyphs) => {
                let (result, weights) = super::symbols::repair_weight(&result, glyphs);
                evidence.extend(weights);
                let (result, symbols, formulas) = super::symbols::repair(&result, glyphs);
                evidence.extend(symbols);
                corrected = formulas;
                (result, closed, evidence)
            }
            None => (result, closed, evidence),
        }
    } else {
        (result, 0, Vec::new())
    };
    let (result, consistent) = if opts.fix_bold_math {
        super::symbols::consistent(&result)
    } else {
        (result, 0)
    };
    let mut counts = json!({
        "figNormalized": fig_normalized,
        "captionSpacing": blocks.spacing,
        "boxedStatements": boxed,
        "rejoinedAcrossBlocks": rejoined,
        "matchedCallouts": placement.matched,
        "movedCallouts": placement.moved,
        "unmatchedCallouts": placement.unmatched.len(),
        "figureCallouts": blocks.figures + transcribed,
        "transcribedFigures": transcribed,
        "tableCallouts": blocks.tables,
        "displayMathLines": display_math_lines,
        "equationTags": equation_tags,
        "linkedEqRefs": linked_eq_refs,
        "rejoinedMarginWords":margin_words+across_figures,
        "expandedReferenceGroups":expanded,
        "joinedChapterHeadings":joined_chapters,
        "hyphenSplits": hyphen_fixes,
        "duplicateListMarkers": duplicate_list_markers,
        "strippedPageNumbers": blocks.pages,
        "unwrappedLines": unwrapped_lines,
        "removedContentsSections": removed_contents_sections,
        "normalizedHeadings": normalized_headings,
        "pdfAlignedHeadings": pdf_aligned_headings,
        "lintFixes": lint_fixes,
        "unicodeFixes": unicode_fixes,
        "reconstructedFootnotes": recovered_tails,
        "convertedSupFootnotes": converted_footnotes,
        "groupedFootnotes": grouped_footnotes,
        "strippedHeaders": stripped_headers_count,
        "taggedCodeBlocks": tagged_code_blocks,
        "unwrappedUrlFences": url_count,
        "notationFixes": evidence.len(),
        "pdfFontDataAvailable": source.is_some_and(|s| s.has_fonts()),
        "repairedBoldBraces": closed,
        "boldMathFixes": evidence.len() + closed,
        "promotedCallouts": promoted_callouts,
        "convertedHtmlTables": converted_html_tables,
        "incompleteHtmlTables": incomplete_tables-recovered_pages.len(),
        "recoveredTablePages":recovered_pages,
        "repairedCitations": repaired_citations,
        "bulletedParagraphs": bulleted_paragraphs,
    });
    counts["farLists"] = json!(far_lists);
    counts["consistentMathCommands"] = json!(consistent);
    counts["groupedFigures"] = json!(grouped_figures);
    let mut summary = FixSummary {
        quality: Value::Null,
        counts,
        unmatched_callouts: placement.unmatched,
        bold_evidence: evidence,
        corrected,
        stripped_headers: strip_headers.into_iter().collect(),
        removed_rules: 0,
    };
    summary.counts["hierarchyFixes"] = json!(hierarchy);
    summary.counts["tableReferenceRepairs"] = json!(table_refs);
    (result, summary)
}

fn is_standalone_page_number(trimmed: &str) -> bool {
    if (1..=4).contains(&trimmed.len())
        && trimmed.bytes().all(|b| b.is_ascii_digit())
        && !trimmed.starts_with('0')
    {
        return true;
    }
    matches!(
        trimmed,
        "i" | "ii"
            | "iii"
            | "iv"
            | "v"
            | "vi"
            | "vii"
            | "viii"
            | "ix"
            | "x"
            | "xi"
            | "xii"
            | "xiii"
            | "xiv"
            | "xv"
            | "xvi"
            | "xvii"
            | "xviii"
            | "xix"
            | "xx"
    )
}

#[derive(Default)]
struct BlockCounts {
    pages: usize,
    spacing: usize,
    figures: usize,
    tables: usize,
}

fn multiline_caption(
    lines: &[String],
    idx: usize,
    kind: &str,
) -> Option<((String, String), usize)> {
    let raw = lines.get(idx)?.trim();
    let stripped = raw.strip_prefix("**")?.strip_suffix("**")?;
    let stripped = stripped
        .strip_suffix(':')
        .or_else(|| stripped.strip_suffix('.'))?;
    let (label, rest) = stripped.split_once(char::is_whitespace)?;
    if !label.eq_ignore_ascii_case(kind) {
        return None;
    }
    let number = read_fig_number(rest.trim_start())?;
    if rest.trim() != number {
        return None;
    }
    let body_idx = next_content(lines, idx + 1);
    let body = lines.get(body_idx)?.trim();
    if body.is_empty()
        || body.starts_with("![")
        || body.starts_with('#')
        || body.starts_with('>')
        || is_table_row(body)
    {
        return None;
    }
    Some(((format!("{kind} {number}"), body.to_owned()), body_idx + 1))
}

fn panel(line: &str) -> bool {
    is_standalone_local_image(line.trim_end()) && !line.contains(") ![")
}

fn table_start(lines: &[String], i: usize) -> bool {
    lines.get(i).is_some_and(|s| is_table_row(s.trim_end()))
        && lines.get(i + 1).is_some_and(|s| {
            let row = s.trim_end();
            is_table_row(row)
                && row[1..row.len() - 1].split('|').all(|cell| {
                    let rule = cell.trim().trim_matches(':');
                    !rule.is_empty() && rule.bytes().all(|c| c == b'-')
                })
        })
}

fn blank_after(out: &mut Vec<String>) {
    if out.last().is_some_and(|s| !s.trim().is_empty()) {
        out.push(String::new());
    }
}

fn promote_untitled_callouts(lines: &[String]) -> (Vec<String>, usize) {
    let mut out = Vec::with_capacity(lines.len());
    let mut promoted = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        let kind = if trimmed == "> [!figure]" {
            Some(("figure", "Figure"))
        } else if trimmed == "> [!table]" {
            Some(("table", "Table"))
        } else {
            None
        };
        let Some((tag, keyword)) = kind else {
            out.push(lines[i].clone());
            i += 1;
            continue;
        };
        let mut j = i + 1;
        while j < lines.len() && lines[j].starts_with('>') {
            j += 1;
        }
        let block = &lines[i + 1..j];
        let mut found: Option<(usize, String, String)> = None;
        for (bi, bl) in block.iter().enumerate() {
            let inner = bl
                .strip_prefix("> ")
                .unwrap_or(bl.trim_start_matches('>'))
                .trim();
            if let Some((title, body)) = caption(inner, keyword) {
                found = Some((bi, title, body));
                break;
            }
        }
        if let Some((bi, title, body)) = found {
            out.push(format!("> [!{tag}] {title}"));
            for (k, bl) in block.iter().enumerate() {
                if k == bi {
                    out.push(format!("> {body}"));
                } else {
                    out.push(bl.clone());
                }
            }
            promoted += 1;
        } else {
            out.push(lines[i].clone());
            out.extend(block.iter().cloned());
        }
        i = j;
    }
    (out, promoted)
}

fn fix_broken_citations(lines: &[String]) -> (Vec<String>, usize) {
    let mut out = Vec::with_capacity(lines.len());
    let mut repaired = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        // Pattern: `... [` / blank / `$$` / KEY / `$$` / blank / `](#)...`
        if lines[i].trim_end().ends_with('[') && !lines[i].trim_start().starts_with('>') {
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim().is_empty() {
                j += 1;
            }
            if j + 2 < lines.len() && lines[j].trim() == "$$" && lines[j + 2].trim() == "$$" {
                let key = lines[j + 1].trim();
                let mut k = j + 3;
                while k < lines.len() && lines[k].trim().is_empty() {
                    k += 1;
                }
                if !key.is_empty()
                    && key.len() <= 32
                    && k < lines.len()
                    && lines[k].trim_start().starts_with("](#)")
                {
                    let tail = lines[k].trim_start();
                    out.push(format!("{}{key}{tail}", lines[i].trim_end()));
                    repaired += 1;
                    i = k + 1;
                    continue;
                }
            }
        }
        out.push(lines[i].clone());
        i += 1;
    }
    (out, repaired)
}

fn panel_for_callout(line: &str, note_dir: Option<&Path>) -> bool {
    if !panel(line) {
        return false;
    }
    !local_image_png_dims(line, note_dir).is_some_and(|(w, h)| is_icon_image_size(w, h))
}

pub(super) fn tag_untagged_code_fences(lines: &[String]) -> (Vec<String>, usize) {
    let mut out = lines.to_vec();
    let session = super::notebook::is_python_session(lines);
    let count = |tag: &str| lines.iter().filter(|l| l.trim() == tag).count();
    let rust = count("```rust");
    let rust_book = rust >= 20 && rust > 4 * (count("```python") + count("```java"));
    let mut tagged = 0usize;
    for block in fenced_blocks(lines) {
        let Some(close) = block.close.filter(|_| block.info.is_empty()) else {
            continue;
        };
        let body = lines[block.open + 1..close].join("\n");
        let detected = super::notebook::language(&body, session, lines, block.open, close)
            .or_else(|| super::review::tool_output(&body).then_some("text"))
            .or_else(|| (rust_book && super::review::rust_fragment(&body)).then_some("rust"));
        if let Some(detected) = detected {
            out[block.open] = format!("{}{detected}", lines[block.open].trim_end());
            tagged += 1;
        }
    }
    (out, tagged)
}

fn normalize_missing_dot_fig_f_lines(lines: &[String]) -> (Vec<String>, usize) {
    let mut out = Vec::with_capacity(lines.len());
    let mut fixes = 0usize;
    let mut fence = FenceState::default();
    for raw in lines {
        if fence.step(raw).is_fenced() {
            out.push(raw.clone());
            continue;
        }
        let mut rebuilt = String::with_capacity(raw.len() + 4);
        let mut pos = 0usize;
        for figure in undotted_figures_f(raw) {
            let dot = figure.start + FIGURE_F.len();
            rebuilt.push_str(&raw[pos..dot]);
            rebuilt.push('.');
            pos = dot;
            fixes += 1;
        }
        rebuilt.push_str(&raw[pos..]);
        out.push(rebuilt);
    }
    (out, fixes)
}

fn panels_with_captions(
    lines: &[String],
    start: usize,
    dir: Option<&Path>,
) -> Option<(usize, String, String)> {
    let page = super::parse_aster_image_page(&lines[start])?;
    if !panel_for_callout(&lines[start], dir) {
        return None;
    }
    let mut j = next_content(lines, start + 1);
    let mut labels = 0;
    while j < lines.len() && j - start < 100 {
        let t = lines[j].trim();
        if panel_for_callout(t, dir) && super::parse_aster_image_page(t) == Some(page) {
            j = next_content(lines, j + 1);
            continue;
        }
        if t.starts_with('*') && !t.starts_with("**") && !t.contains("![") && t.len() <= 72 {
            if !t.ends_with('*') {
                let end = lines.get(j + 1)?;
                if !end.starts_with(char::is_lowercase)
                    || !end.ends_with('*')
                    || end.len() + t.len() > 72
                {
                    return None;
                }
                j += 1;
            }
        } else if !(matches!(t, "..." | "…")
            || t.len() <= 72
                && t.starts_with('$')
                && t.ends_with('$')
                && t.matches('$').count() == 2
                && t.contains('='))
        {
            break;
        }
        labels += 1;
        j = next_content(lines, j + 1);
    }
    if labels == 0 {
        return None;
    }
    let (title, body) = caption(lines.get(j)?, "Figure")?;
    Some((j, title, body))
}

fn labelled_panels(
    lines: &[String],
    start: usize,
    dir: Option<&Path>,
) -> Option<(usize, String, String)> {
    let mut j = start;
    let mut count = 0;
    let mut page = None;
    let mut headings = None;
    while j < lines.len() && j - start < 100 {
        let label = lines[j].trim();
        if let Some((title, body)) = caption(label, "Figure") {
            return (count >= 2).then_some((j, title, body));
        }
        let heading = parse_atx_heading(label).map(|(n, _)| n);
        let panel_letter = parse_atx_heading(label).is_some_and(|(_, title)| {
            let mut chars = title.chars();
            chars.next().is_some_and(|c| c.is_ascii_lowercase()) && chars.as_str().starts_with(") ")
        });
        if !panel_letter && !matches!(heading, Some(3..=6)) && !label.starts_with(['$', '*', '(']) {
            return None;
        }
        if count > 0 && heading != headings {
            return None;
        }
        headings = heading;
        if label.len() > 100 || label.ends_with('.') {
            return None;
        }
        j = next_content(lines, j + 1);
        for _ in 0..3 {
            let text = lines.get(j)?;
            if !text.contains(':')
                || text.len() > 130
                || text.starts_with(['#', '>', '|', '!', '`', '~'])
                || text.ends_with('.')
                || is_box_caption(text)
            {
                break;
            }
            j = next_content(lines, j + 1);
        }
        let mut n = 0;
        while let Some(image) = lines.get(j).filter(|l| panel_for_callout(l, dir)) {
            let current = super::parse_aster_image_page(image)?;
            if page.is_some_and(|p| p != current) {
                return None;
            }
            page = Some(current);
            j = next_content(lines, j + 1);
            n += 1;
        }
        if n == 0 {
            return None;
        }
        count += 1;
    }
    None
}

fn format_book_blocks(
    lines: &[String],
    opts: &FixOptions,
    note_dir: Option<&Path>,
) -> (Vec<String>, BlockCounts) {
    let mut out = Vec::with_capacity(lines.len());
    let mut counts = BlockCounts::default();
    let mut consumed = 0;
    let mut panel_end = 0;
    let mut fence = FenceState::default();
    let mut in_display = false;

    let start_idx = front_matter_end(lines);
    out.extend_from_slice(&lines[..start_idx]);

    for (idx, raw) in lines.iter().enumerate().skip(start_idx) {
        if idx < consumed {
            continue;
        }
        let trimmed = raw.trim();
        if fence.step(raw).is_fenced() {
            out.push(raw.clone());
            continue;
        }
        if trimmed == "$$" {
            in_display = !in_display;
            out.push(raw.clone());
            continue;
        }
        if in_display {
            out.push(raw.clone());
            continue;
        }

        let prev_blank = idx == start_idx || lines[idx - 1].trim().is_empty();
        let next_blank = lines.get(idx + 1).is_none_or(|n| n.trim().is_empty());
        if prev_blank && next_blank && is_standalone_page_number(trimmed) {
            counts.pages += 1;
            continue;
        }

        if opts.wrap_callouts && idx >= panel_end {
            if let Some((stop, title, body)) = panels_with_captions(lines, idx, note_dir)
                .or_else(|| labelled_panels(lines, idx, note_dir))
            {
                blank_after(&mut out);
                out.push(format!("> [!figure] {title}"));
                for line in &lines[idx..stop] {
                    let label = parse_atx_heading(line).map_or(line.as_str(), |(_, s)| s);
                    out.push(format!("> {label}").trim_end().to_owned());
                }
                out.push(format!("> {body}"));
                consumed = stop + 1;
                counts.figures += 1;
                continue;
            }
            // Support single-line `**Figure 2.1:** text` OR two-line `**Figure 2.1:**\ntext` above images.
            let (above, above_after_idx) = match caption(raw, "Figure") {
                Some(c) => (Some(c), idx + 1),
                None => multiline_caption(lines, idx, "Figure")
                    .map_or((None, idx + 1), |(c, next_i)| (Some(c), next_i)),
            };
            let first = if above.is_some() {
                next_content(lines, above_after_idx)
            } else {
                idx
            };
            if lines
                .get(first)
                .is_some_and(|line| panel_for_callout(line, note_dir))
            {
                let mut end = first + 1;
                while let Some(next) = lines.get(next_content(lines, end))
                    && panel_for_callout(next, note_dir)
                {
                    end = next_content(lines, end) + 1;
                }
                let below = next_content(lines, end);
                let mut after = lines.get(below).and_then(|s| {
                    caption(s, "Figure").or_else(|| {
                        let rest = s.strip_prefix("Figure ")?;
                        let num = read_fig_number(rest)?;
                        let body = rest[num.len()..].strip_prefix(' ')?;
                        body.starts_with(char::is_uppercase)
                            .then(|| (format!("Figure {num}"), body.to_owned()))
                    })
                });
                // Distinct captions can bracket two images or each precede its own image.
                let second = next_content(lines, first + 1);
                if let (Some((a, _)), Some((b, _))) = (&above, &after)
                    && a != b
                    && super::parse_aster_image_page(&lines[first]).is_some()
                    && (second + 1 == end
                        || end == first + 1
                            && lines
                                .get(next_content(lines, below + 1))
                                .is_some_and(|image| panel_for_callout(image, note_dir)))
                {
                    end = first + 1;
                    after = None;
                }
                // Prefer the conventional caption below the panels when both sides match.
                if above.is_none() || after.is_none() {
                    panel_end = end;
                    let stop = if after.is_some() { below + 1 } else { end };
                    if above.is_none()
                        && after.is_none()
                        && end == first + 1
                        && prev_blank
                        && next_blank
                        && raw.starts_with("![")
                        && super::parse_aster_image_page(raw).is_some()
                        && local_image_png_dims(raw, note_dir)
                            .is_some_and(|(w, h)| w >= 240 && h >= 100)
                    {
                        blank_after(&mut out);
                        out.push("> [!figure]".to_owned());
                        out.push(format!("> {raw}"));
                        counts.figures += 1;
                        continue;
                    }
                    if let Some((title, body)) = after.or(above) {
                        blank_after(&mut out);
                        out.push(format!("> [!figure] {title}"));
                        for (offset, line) in lines[first..end].iter().enumerate() {
                            if line.trim().is_empty() {
                                continue;
                            }
                            out.push(format!("> {line}"));
                            out.push(">".into());
                            if opts.figure_spacing
                                && lines
                                    .get(first + offset + 1)
                                    .is_some_and(|s| !s.trim().is_empty())
                            {
                                counts.spacing += 1;
                            }
                        }
                        out.extend(body.lines().map(|s| format!("> {s}").trim_end().to_owned()));
                        consumed = stop;
                        if lines.get(stop).is_some_and(|s| !s.trim().is_empty()) {
                            blank_after(&mut out);
                        }
                        counts.figures += 1;
                        continue;
                    }
                }
            }

            let above = caption(raw, "Table");
            let first = if above.is_some() {
                next_content(lines, idx + 1)
            } else {
                idx
            };
            if table_start(lines, first) {
                let mut end = first + 2;
                while lines.get(end).is_some_and(|s| is_table_row(s.trim_end())) {
                    end += 1;
                }
                let mut below = next_content(lines, end);
                if above.is_none() && table_start(lines, below) {
                    let header = |i: usize| {
                        lines[i]
                            .split('|')
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                    };
                    let a = header(first);
                    let b = header(below);
                    if a.len() >= 2
                        && a.len() == b.len()
                        && a[0] == b[0]
                        && a.iter().zip(&b).filter(|(x, y)| x == y).count() >= 2
                    {
                        let mut second_end = below + 2;
                        while lines
                            .get(second_end)
                            .is_some_and(|s| is_table_row(s.trim_end()))
                        {
                            second_end += 1;
                        }
                        let stop = next_content(lines, second_end);
                        if lines.get(stop).and_then(|s| caption(s, "Table")).is_some() {
                            end = second_end;
                            below = stop;
                        }
                    }
                }
                if above.is_none()
                    && let Some((title, body)) = lines.get(below).and_then(|l| caption(l, "Figure"))
                    && {
                        let start = next_content(lines, below + 1);
                        let mut end = start;
                        while lines
                            .get(end)
                            .is_some_and(|l| panel_for_callout(l, note_dir))
                        {
                            end = next_content(lines, end + 1);
                        }
                        start == end || lines.get(end).and_then(|l| caption(l, "Figure")).is_some()
                    }
                {
                    blank_after(&mut out);
                    out.push(format!("> [!figure] {title}"));
                    out.push(format!("> [Paste {title} here]"));
                    out.push(">".into());
                    out.extend(lines[first..end].iter().map(|l| format!("> {l}")));
                    out.push(">".into());
                    out.push(format!("> {body}"));
                    consumed = below + 1;
                    counts.figures += 1;
                    continue;
                }
                let label = if above.is_some() {
                    above
                } else {
                    let next_table = next_content(lines, below + 1);
                    let mut after = next_table;
                    while lines.get(after).is_some_and(|s| is_table_row(s.trim_end())) {
                        after += 1;
                    }
                    // Adjacent tables with trailing captions each own the label below.
                    let following_has_caption = lines
                        .get(next_content(lines, after))
                        .and_then(|s| caption(s, "Table"))
                        .is_some();
                    if table_start(lines, next_table) && !following_has_caption {
                        None
                    } else {
                        lines.get(below).and_then(|s| caption(s, "Table"))
                    }
                };
                if let Some((title, body)) = label {
                    blank_after(&mut out);
                    out.push(format!("> [!table] {title}"));
                    out.push(format!("> {body}"));
                    out.push(">".into());
                    out.extend(
                        lines[first..end]
                            .iter()
                            .map(|line| format!("> {line}").trim_end().to_owned()),
                    );
                    consumed = if first == idx { below + 1 } else { end };
                    if lines.get(consumed).is_some_and(|s| !s.trim().is_empty()) {
                        blank_after(&mut out);
                    }
                    counts.tables += 1;
                    continue;
                }
            }
        }

        if opts.figure_spacing && panel(raw) {
            let before = out.len();
            blank_after(&mut out);
            counts.spacing += out.len() - before;
            out.push(raw.clone());
            if lines.get(idx + 1).is_some_and(|s| !s.trim().is_empty()) {
                blank_after(&mut out);
                counts.spacing += 1;
            }
        } else {
            out.push(raw.clone());
        }
    }

    (out, counts)
}

fn ends_with_sentence_punct(s: &str) -> bool {
    matches!(
        s.trim_end().chars().last(),
        Some('.' | '!' | '?' | ':' | ';' | '…' | '”' | '’' | '"' | '\'')
    )
}

/// Drops the horizontal rules (`---`, `***`, `___`) a conversion leaves at page ends and
/// around algorithms, in quotes and callouts too. Front matter, code, displays and a
/// heading's underline (`---` right under its text) stay.
fn remove_rules(text: &str) -> (String, usize) {
    let content = |line: &str| line.trim_start_matches([' ', '\t', '>']).trim().to_owned();
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let mut fence = FenceState::default();
    let mut in_display = false;
    let mut removed = 0usize;
    let mut skip_blank = false;
    let body = front_matter_end(&lines);
    for (row, &raw) in lines.iter().enumerate() {
        if row < body {
            out.push(raw);
            continue;
        }
        // A fence in a quote opens after its `>`s.
        let inner = content(raw);
        let quoted = raw.trim_start().starts_with('>');
        if fence.step(if quoted { &inner } else { raw }).is_fenced() {
            out.push(raw);
            skip_blank = false;
            continue;
        }
        if inner.matches("$$").count() % 2 == 1 {
            in_display = !in_display;
        }
        if std::mem::take(&mut skip_blank) && inner.is_empty() {
            continue;
        }
        let above = out.last().map(|line| content(line)).unwrap_or_default();
        let indented = raw.starts_with('\t') || raw.starts_with("    ");
        let underline = inner.starts_with('-') && is_plain_prose_line(&above);
        if !in_display && !indented && !underline && is_horizontal_rule(&inner) {
            removed += 1;
            skip_blank = out.len() == body || above.is_empty();
            continue;
        }
        out.push(raw);
    }
    if removed == 0 {
        return (text.to_owned(), 0);
    }
    let mut result = out.join("\n");
    if text.ends_with('\n') {
        result.push('\n');
    }
    (result, removed)
}

fn unwrap_prose_lines(lines: &[String]) -> (Vec<String>, usize) {
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut unwrapped = 0usize;
    let mut fence = FenceState::default();
    let mut in_display = false;

    // Preserve leading YAML frontmatter verbatim.
    let start_idx = front_matter_end(lines);
    out.extend_from_slice(&lines[..start_idx]);

    let mut i = start_idx;
    while i < lines.len() {
        let raw = &lines[i];
        let trimmed = raw.trim();

        if fence.step(raw).is_fenced() {
            out.push(raw.clone());
            i += 1;
            continue;
        }
        if trimmed.matches("$$").count() % 2 == 1 {
            in_display = !in_display;
            out.push(raw.clone());
            i += 1;
            continue;
        }
        if in_display {
            out.push(raw.clone());
            i += 1;
            continue;
        }

        // Mid-sentence blank-line split between two plain prose paragraphs.
        if trimmed.is_empty() {
            let mut blanks = 1usize;
            while i + blanks < lines.len() && lines[i + blanks].trim().is_empty() {
                blanks += 1;
            }
            if let Some(prev) = out.last_mut()
                && let Some(next_raw) = lines.get(i + blanks)
                && is_plain_prose_line(prev)
                && is_plain_prose_line(next_raw)
                && !super::is_margin_reference_line(prev)
                && !super::is_margin_reference_line(next_raw)
                && !super::layout::short_label(prev, next_raw)
                && !ends_with_sentence_punct(prev)
                && (next_raw.starts_with(char::is_lowercase)
                    || prev.ends_with(" its") && next_raw.starts_with(char::is_uppercase)
                    || next_raw.starts_with("(E.") && next_raw.contains(") into "))
            {
                let base = prev.trim_end().to_owned();
                *prev = format!("{base} {}", next_raw.trim_start());
                unwrapped += 1;
                i += blanks + 1;
                continue;
            }
            for _ in 0..blanks {
                out.push(String::new());
            }
            i += blanks;
            continue;
        }

        // Consecutive hard-wrapped plain prose lines within the same paragraph.
        if is_plain_prose_line(raw)
            && !super::is_margin_reference_line(raw)
            && let Some(prev) = out.last_mut()
            && is_plain_prose_line(prev)
        {
            let prev_is_margin = super::is_margin_reference_line(prev);
            let short_margin_subtitle = prev_is_margin
                && raw.trim().len() <= 40
                && raw.split_whitespace().count() <= 4
                && !ends_with_sentence_punct(raw)
                && !raw.trim_start().ends_with(':')
                && prev.len() + raw.len() <= 75;
            if !prev_is_margin || short_margin_subtitle {
                let base = prev.trim_end().to_owned();
                *prev = format!("{base} {}", raw.trim_start());
                unwrapped += 1;
                i += 1;
                continue;
            }
        }

        out.push(raw.clone());
        i += 1;
    }

    (out, unwrapped)
}

fn starts_with_ci(s: &str, prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn contains_ci(haystack: &str, needle: &str) -> bool {
    let n = needle.len();
    haystack.len() >= n
        && haystack
            .as_bytes()
            .windows(n)
            .any(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

fn html_block_closing(trimmed: &str) -> Option<&'static str> {
    if !trimmed.starts_with('<') {
        return None;
    }
    for &(open, close) in &[
        ("<table", "</table>"),
        ("<figure", "</figure>"),
        ("<div", "</div>"),
        ("<!--", "-->"),
    ] {
        if starts_with_ci(trimmed, open) {
            return Some(close);
        }
    }
    None
}

fn brace_delta_outside_math(line: &str) -> i32 {
    let mut delta = 0i32;
    let mut in_code = false;
    let mut in_math = false;
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if b == b'`' && !in_math {
            in_code = !in_code;
        } else if b == b'$' && !in_code {
            in_math = !in_math;
        } else if !in_code && !in_math {
            if b == b'{' {
                delta += 1;
            } else if b == b'}' {
                delta -= 1;
            }
        }
        i += 1;
    }
    delta
}

fn is_pseudocode_open_line(trimmed: &str) -> bool {
    let stripped = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .unwrap_or(trimmed);
    let after_num = stripped
        .find(". ")
        .filter(|&dot| dot > 0 && stripped[..dot].bytes().all(|b| b.is_ascii_digit()))
        .map_or(stripped, |dot| &stripped[dot + 2..]);
    let head = after_num.split_whitespace().next().unwrap_or("");
    matches!(head, "Repeat" | "Loop" | "While" | "For") && after_num.ends_with('{')
}

/// Wrap unfenced top-level brace-delimited pseudocode blocks (`Repeat ... { ... }`)
/// in `> [!algorithm]` callouts so `bullet_paragraphs` never bullets them.
fn wrap_brace_pseudocode_callouts(lines: &mut Vec<String>) -> usize {
    let mut wrapped = 0usize;
    let mut out = Vec::with_capacity(lines.len());
    let mut fence = FenceState::default();
    let mut in_display = false;
    let mut i = 0usize;
    while i < lines.len() {
        let raw = &lines[i];
        let trimmed = raw.trim();
        if fence.step(raw).is_fenced() {
            out.push(raw.clone());
            i += 1;
            continue;
        }
        if !in_display
            && (trimmed == "$$" || (trimmed.starts_with("$$") && !trimmed[2..].contains("$$")))
        {
            in_display = true;
            out.push(raw.clone());
            i += 1;
            continue;
        }
        if in_display && trimmed.ends_with("$$") {
            in_display = false;
            out.push(raw.clone());
            i += 1;
            continue;
        }
        if in_display || trimmed.starts_with('>') || !is_pseudocode_open_line(trimmed) {
            out.push(raw.clone());
            i += 1;
            continue;
        }
        // Scan forward for the matching standalone closing `}` (outside fences & math).
        let mut depth = brace_delta_outside_math(raw);
        let mut scan_fence = FenceState::default();
        let mut scan_display = false;
        let mut end = None;
        let mut j = i + 1;
        while j < lines.len() && j <= i + 60 {
            let t = lines[j].trim();
            if scan_fence.step(t).is_fenced() {
                j += 1;
                continue;
            }
            if !scan_display && (t == "$$" || (t.starts_with("$$") && !t[2..].contains("$$"))) {
                scan_display = true;
                j += 1;
                continue;
            }
            if scan_display && t.ends_with("$$") {
                scan_display = false;
                j += 1;
                continue;
            }
            if t.starts_with("$$") && t.ends_with("$$") && t.len() >= 4 {
                j += 1;
                continue;
            }
            if scan_display {
                j += 1;
                continue;
            }
            depth += brace_delta_outside_math(&lines[j]);
            if depth <= 0 && matches!(t, "}" | "- }" | "* }") {
                end = Some(j);
                break;
            }
            if depth <= 0 {
                break;
            }
            j += 1;
        }
        let Some(end_idx) = end else {
            out.push(raw.clone());
            i += 1;
            continue;
        };
        if out.last().is_some_and(|l| !l.trim().is_empty()) {
            out.push(String::new());
        }
        out.push("> [!algorithm]".to_owned());
        for (offset, line) in lines[i..=end_idx].iter().enumerate() {
            let cleaned = if offset == 0 || i + offset == end_idx {
                line.strip_prefix("- ")
                    .or_else(|| line.strip_prefix("* "))
                    .unwrap_or(line)
            } else {
                line.as_str()
            };
            if cleaned.trim().is_empty() {
                out.push(">".to_owned());
            } else {
                out.push(format!("> {cleaned}"));
            }
        }
        if lines.get(end_idx + 1).is_some_and(|l| !l.trim().is_empty()) {
            out.push(String::new());
        }
        wrapped += 1;
        i = end_idx + 1;
    }
    if wrapped > 0 {
        *lines = out;
    }
    wrapped
}

fn bullet_prose_paragraphs(lines: &mut [String]) -> usize {
    let mut bulleted = 0usize;
    let mut fence = FenceState::default();
    let mut in_display = false;
    let mut after_display = false;
    let mut in_html_block: Option<&'static str> = None;

    let start_idx = front_matter_end(lines);
    for raw in &mut lines[start_idx..] {
        let trimmed = raw.trim();
        if fence.step(trimmed).is_fenced() {
            after_display = false;
            continue;
        }
        if trimmed == "$$" {
            in_display = !in_display;
            after_display = !in_display;
            continue;
        }
        if in_display {
            if trimmed.ends_with("$$") {
                in_display = false;
                after_display = true;
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("$$") {
            if rest.contains("$$") {
                after_display = true;
            } else {
                in_display = true;
                after_display = false;
            }
            continue;
        }
        if let Some(closing) = in_html_block {
            if contains_ci(trimmed, closing) {
                in_html_block = None;
            }
            continue;
        }
        if let Some(closing) = html_block_closing(trimmed) {
            if !contains_ci(trimmed, closing) {
                in_html_block = Some(closing);
            }
            after_display = false;
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        let after_display_cont =
            after_display && (trimmed.starts_with(char::is_lowercase) || trimmed.starts_with('('));
        after_display = false;

        let is_html_tag = trimmed.starts_with('<')
            && (starts_with_ci(trimmed, "<img")
                || starts_with_ci(trimmed, "<p")
                || trimmed.starts_with("</")
                || starts_with_ci(trimmed, "<hr")
                || starts_with_ci(trimmed, "<br"));
        let skip_line = after_display_cont
            || !is_plain_prose_line(raw)
            || is_html_tag
            || trimmed.starts_with("![")
            || trimmed.contains(IMAGE_MASK)
            || is_standalone_pdf_link(trimmed)
            || matches!(trimmed, "-" | "*" | "+")
            || trimmed.starts_with("**Algorithm ");
        if !skip_line {
            raw.insert_str(0, "- ");
            bulleted += 1;
        }
    }

    bulleted
}

fn is_standalone_pdf_link(trimmed: &str) -> bool {
    if let Some(inner) = trimmed
        .strip_prefix("[[")
        .and_then(|s| s.strip_suffix("]]"))
    {
        let target = inner
            .split('|')
            .next()
            .unwrap_or("")
            .split('#')
            .next()
            .unwrap_or("")
            .trim();
        return !inner.contains("[[") && target.to_ascii_lowercase().ends_with(".pdf");
    }
    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some((label, href_part)) = rest.split_once("](")
        && let Some(href) = href_part.strip_suffix(')')
        && !label.contains('[')
        && !href.contains(')')
    {
        let file = href
            .trim()
            .trim_start_matches('<')
            .trim_end_matches('>')
            .split('#')
            .next()
            .unwrap_or("")
            .trim();
        return file.to_ascii_lowercase().ends_with(".pdf");
    }
    false
}

fn convert_superscripts(lines: &mut [String], pdf: &str) -> (usize, usize) {
    if !lines.iter().any(|s| s.contains("<sup>")) {
        return (0, 0);
    }
    let pages: Vec<_> = pdf.split('\x0c').collect();
    let index = super::footnotes::separate_pairs(lines);
    let mut edits = Vec::new();
    let mut converted = 0;
    let mut continuations = Vec::new();
    let mut display_notes = Vec::new();
    let mut separators = BTreeSet::new();
    for (key, markers) in index.superscripts {
        if key.starts_with("unscoped-")
            || index.markdown.contains_key(&key)
            || markers.iter().filter(|m| m.definition).count() != 1
            || markers.len() < 2
        {
            continue;
        }
        let def = markers.iter().find(|m| m.definition).unwrap();
        let body = lines[def.line - 1][def.span.len()..].trim();
        if body.is_empty()
            || markers.iter().any(|m| !m.definition && m.line >= def.line)
            || lines.get(def.line).is_some_and(|s| {
                !s.is_empty() && !s.starts_with([' ', '\t']) && !s.starts_with("<sup>")
            })
        {
            continue;
        }
        let at = def.line - 1;
        let number = key.rsplit_once('-').unwrap().1;
        let page = if !super::footnotes::complete_body(body) || body.ends_with('$') {
            super::source_review::footer_page(&pages, number, body)
        } else {
            None
        };
        let display_note =
            page.and_then(|p| super::source_review::display_note(lines, at, pages[p]));
        let math_end = body.ends_with('$')
            && page.is_some_and(|p| {
                let last = pages[p]
                    .lines()
                    .rev()
                    .find(|s| s.chars().any(char::is_alphanumeric))
                    .unwrap_or("");
                last.contains('=')
                    && last
                        .split_whitespace()
                        .next()
                        .is_some_and(|s| body.starts_with(s))
            });
        if let Some((eq, tail)) = display_note {
            display_notes.push((at, eq, tail));
        } else if !super::footnotes::complete_body(body)
            || body.ends_with("$") && body.split_whitespace().count() > 8 && !math_end
        {
            let Some(tail) = page
                .and_then(|p| super::source_review::continuation(lines, at, body, &pages, p))
                .or_else(|| super::footnotes::continuation(lines, at, body))
            else {
                continue;
            };
            continuations.push((at, tail));
        }
        if let Some(prev) = (0..at).rev().find(|&i| !lines[i].is_empty())
            && lines[prev] == "---"
        {
            separators.insert(prev);
        }
        for marker in markers {
            let replacement = if marker.definition {
                let gap = if lines[marker.line - 1][marker.span.len()..]
                    .starts_with(char::is_whitespace)
                {
                    ""
                } else {
                    " "
                };
                format!("[^{key}]:{gap}")
            } else {
                format!("[^{key}]")
            };
            edits.push((marker.line, marker.span, replacement));
        }
        converted += 1;
    }
    edits.sort_by_key(|(line, span, _)| (*line, span.start));
    for (line, span, replacement) in edits.into_iter().rev() {
        lines[line - 1].replace_range(span, &replacement);
    }
    for &(at, eq, tail) in &display_notes {
        let display = std::mem::take(&mut lines[eq]);
        let text = std::mem::take(&mut lines[tail]);
        lines[at + 1] = format!("    {display}");
        lines[at + 2] = format!("    {text}");
    }
    for &(at, tail) in &continuations {
        let text = std::mem::take(&mut lines[tail]);
        lines[at].push(' ');
        lines[at].push_str(&text);
        if let Some(prev) = (at + 1..tail).rev().find(|&i| !lines[i].is_empty())
            && lines[prev] == "---"
        {
            separators.insert(prev);
        }
    }
    for i in separators {
        lines[i].clear();
    }
    (converted, continuations.len() + display_notes.len())
}

fn is_section_heading(line: &str, name: &str) -> bool {
    parse_atx_heading(line)
        .is_some_and(|(level, title)| level <= 2 && title.eq_ignore_ascii_case(name))
}

fn is_figure_callout_start(line: &str) -> bool {
    let lower = line.trim_start().to_ascii_lowercase();
    lower.starts_with("> [!figure]") || lower.starts_with(">[!figure]")
}

fn trim_trailing_blanks(lines: &mut Vec<String>) {
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
}

/// Return `true` when every `> [!figure]` callout already lives under a
/// `# Figures` / `## Figures` heading placed before `# Footnotes` (or EOF).
fn figures_already_grouped(lines: &[String]) -> bool {
    let mut fence = FenceState::default();
    let mut saw_figures = false;
    let mut saw_footnotes = false;
    let mut in_figures = false;
    for line in lines {
        if fence.step(line.trim()).is_fenced() {
            continue;
        }
        if is_section_heading(line, "figures") {
            if saw_footnotes {
                return false;
            }
            saw_figures = true;
            in_figures = true;
            continue;
        }
        if is_section_heading(line, "footnotes") {
            saw_footnotes = true;
            in_figures = false;
            continue;
        }
        if let Some((level, _)) = parse_atx_heading(line)
            && level <= 2
        {
            in_figures = false;
            continue;
        }
        if is_figure_callout_start(line) && !in_figures {
            return false;
        }
    }
    saw_figures
}

/// Move all `> [!figure]` callout blocks to a single `# Figures` section at
/// the bottom of the file, placed immediately before `# Footnotes` when present.
/// Skips fenced code blocks and removes any existing `# Figures` / `## Figures`
/// heading so the pass is idempotent.
fn group_figure_callouts(lines: &[String], already_grouped: bool) -> (Vec<String>, usize) {
    let mut body: Vec<String> = Vec::with_capacity(lines.len());
    let mut figures: Vec<Vec<String>> = Vec::new();
    let mut fence = FenceState::default();
    let mut i = 0;

    while i < lines.len() {
        let line = &lines[i];
        let trimmed = line.trim();
        if fence.step(trimmed).is_fenced() {
            body.push(line.clone());
            i += 1;
            continue;
        }
        if is_section_heading(line, "figures") {
            i += 1;
            continue;
        }
        if is_figure_callout_start(line) {
            let mut block = vec![line.clone()];
            i += 1;
            while i < lines.len() && lines[i].trim_start().starts_with('>') {
                block.push(lines[i].clone());
                i += 1;
            }
            if body.last().is_some_and(|l| l.trim().is_empty()) {
                while i < lines.len() && lines[i].trim().is_empty() {
                    i += 1;
                }
            }
            figures.push(block);
            continue;
        }
        body.push(line.clone());
        i += 1;
    }

    if figures.is_empty() {
        return (lines.to_vec(), 0);
    }

    let mut section: Vec<String> = vec!["# Figures".to_owned(), String::new()];
    let count = figures.len();
    for (idx, fig) in figures.into_iter().enumerate() {
        if idx > 0 {
            section.push(String::new());
        }
        section.extend(fig);
    }

    let mut insert_fence = FenceState::default();
    let footnotes_at = body.iter().position(|line| {
        !insert_fence.step(line.trim()).is_fenced() && is_section_heading(line, "footnotes")
    });

    let out = if let Some(pos) = footnotes_at {
        let mut head = body[..pos].to_vec();
        trim_trailing_blanks(&mut head);
        if !head.is_empty() {
            head.push(String::new());
        }
        head.extend(section);
        head.push(String::new());
        head.extend_from_slice(&body[pos..]);
        head
    } else {
        trim_trailing_blanks(&mut body);
        if !body.is_empty() {
            body.push(String::new());
        }
        body.extend(section);
        body
    };

    if already_grouped {
        return (out, 0);
    }
    (out, count)
}

/// Move all top-level `[^label]: ...` footnote definitions (with any indented continuations)
/// to the bottom of the file under a single `# Footnotes` heading. Skips code fences.
fn group_footnote_definitions(lines: &[String]) -> (Vec<String>, usize) {
    let mut body: Vec<String> = Vec::with_capacity(lines.len());
    let mut defs: Vec<Vec<String>> = Vec::new();
    let mut fence = FenceState::default();
    let index = super::footnotes::index(&lines.join("\n"));
    let definitions: BTreeSet<_> = index
        .markdown
        .values()
        .flat_map(|n| n.definitions.iter().copied())
        .collect();
    let mut has_footnotes_heading = false;
    let mut i = 0;

    while i < lines.len() {
        let line = &lines[i];
        let trimmed = line.trim();
        if fence.step(trimmed).is_fenced() {
            body.push(line.clone());
            i += 1;
            continue;
        }
        if is_section_heading(line, "footnotes") {
            has_footnotes_heading = true;
            i += 1;
            continue;
        }
        if definitions.contains(&(i + 1)) {
            let mut def = vec![line.clone()];
            i += 1;
            while i < lines.len() && (lines[i].starts_with("  ") || lines[i].starts_with('\t')) {
                def.push(lines[i].clone());
                i += 1;
            }
            if def
                .iter()
                .skip(1)
                .any(|l| l.trim_start().starts_with("$$") && l.contains(r"\tag{"))
            {
                body.extend(def);
            } else {
                defs.push(def);
            }
            continue;
        }
        body.push(line.clone());
        i += 1;
    }

    if defs.is_empty() {
        return (lines.to_vec(), 0);
    }

    let mut out = body;
    trim_trailing_blanks(&mut out);
    if !out.is_empty() {
        out.push(String::new());
    }
    out.push("# Footnotes".to_owned());
    out.push(String::new());
    let count = defs.len();
    for (idx, def) in defs.into_iter().enumerate() {
        if idx > 0 {
            out.push(String::new());
        }
        out.extend(def);
    }
    let moved = if has_footnotes_heading && out == lines {
        0
    } else {
        count
    };
    (out, moved)
}

fn apply_md_lint_spacing(lines: &[String]) -> (Vec<String>, usize) {
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 16);
    let mut fixes = 0usize;
    let mut fence = FenceState::default();
    let mut top_level_fence = false;
    let mut in_display = false;
    let mut in_callout = false;

    // Preserve leading YAML frontmatter verbatim; body starts right after it with no blank line.
    let start_idx = front_matter_end(lines);
    out.extend_from_slice(&lines[..start_idx]);
    let body_start = out.len();

    for (idx, raw) in lines.iter().enumerate().skip(start_idx) {
        let trimmed = raw.trim();

        let fence_line = fence.step(raw);
        if let FenceLine::Inside | FenceLine::Close = fence_line {
            out.push(raw.clone());
            if matches!(fence_line, FenceLine::Close)
                && top_level_fence
                && lines.get(idx + 1).is_some_and(|n| !n.trim().is_empty())
            {
                out.push(String::new());
                fixes += 1;
            }
            continue;
        }

        if trimmed.is_empty() {
            in_callout = false;
            if out.len() == body_start {
                fixes += 1;
                continue;
            }
            if out.last().is_some_and(|l| l.is_empty()) {
                fixes += 1;
                continue;
            }
            out.push(String::new());
            continue;
        }

        let clean_line = raw.trim_end();
        if clean_line.len() != raw.len() {
            fixes += 1;
        }
        let top_level = !raw.starts_with([' ', '\t', '>']);
        let need_blank_before = |out: &mut Vec<String>, fixes: &mut usize| {
            if out.len() > body_start && out.last().is_some_and(|l| !l.is_empty()) {
                out.push(String::new());
                *fixes += 1;
            }
        };

        if fence_line.is_fenced() {
            if top_level {
                need_blank_before(&mut out, &mut fixes);
            }
            top_level_fence = top_level;
            out.push(clean_line.to_owned());
            continue;
        }

        if trimmed == "$$"
            || (trimmed.starts_with("$$") && trimmed.ends_with("$$") && trimmed.len() >= 4)
        {
            if trimmed.len() >= 4 {
                if top_level {
                    need_blank_before(&mut out, &mut fixes);
                }
                out.push(clean_line.to_owned());
                if top_level && lines.get(idx + 1).is_some_and(|n| !n.trim().is_empty()) {
                    out.push(String::new());
                    fixes += 1;
                }
            } else if !in_display {
                in_display = true;
                if top_level {
                    need_blank_before(&mut out, &mut fixes);
                }
                out.push(clean_line.to_owned());
            } else {
                in_display = false;
                out.push(clean_line.to_owned());
                if top_level && lines.get(idx + 1).is_some_and(|n| !n.trim().is_empty()) {
                    out.push(String::new());
                    fixes += 1;
                }
            }
            continue;
        }
        if in_display {
            out.push(raw.clone());
            continue;
        }

        if !raw.starts_with([' ', '\t'])
            && !list_item(raw)
            && out.last().is_some_and(|l| list_item(l))
        {
            need_blank_before(&mut out, &mut fixes);
        }
        if top_level
            && list_item(raw)
            && out.last().is_some_and(|l| {
                is_plain_prose_line(l)
                    && l.trim_start().starts_with(char::is_lowercase)
                    && !l.trim_end().ends_with(':')
            })
        {
            need_blank_before(&mut out, &mut fixes);
        }

        // Top-level callout (`> [!type] ...`): ensure one blank line before and after.
        let starts_callout =
            !raw.starts_with([' ', '\t']) && trimmed.starts_with("> [!") && trimmed.contains(']');
        if starts_callout {
            need_blank_before(&mut out, &mut fixes);
            in_callout = true;
            out.push(clean_line.to_owned());
            if lines
                .get(idx + 1)
                .is_some_and(|n| !n.trim().is_empty() && !n.trim_start().starts_with('>'))
            {
                out.push(String::new());
                fixes += 1;
                in_callout = false;
            }
            continue;
        }
        if in_callout {
            if trimmed.starts_with('>') {
                out.push(clean_line.to_owned());
                if lines
                    .get(idx + 1)
                    .is_some_and(|n| !n.trim().is_empty() && !n.trim_start().starts_with('>'))
                {
                    out.push(String::new());
                    fixes += 1;
                    in_callout = false;
                }
                continue;
            }
            in_callout = false;
        }

        // Top-level ATX heading or standalone local image
        let is_spaced_block = top_level
            && (parse_atx_heading(clean_line).is_some() || is_standalone_local_image(trimmed));
        if is_spaced_block {
            need_blank_before(&mut out, &mut fixes);
            out.push(clean_line.to_owned());
            if lines.get(idx + 1).is_some_and(|n| !n.trim().is_empty()) {
                out.push(String::new());
                fixes += 1;
            }
            continue;
        }

        out.push(clean_line.to_owned());
    }

    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
        fixes += 1;
    }

    (out, fixes)
}

pub(super) fn unwrap_url_fences(text: &str) -> (String, Vec<String>) {
    use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag};
    let mut output = String::new();
    let mut links = Vec::new();
    let mut cursor = 0;
    for (event, span) in Parser::new(text).into_offset_iter() {
        let Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(lang))) = event else {
            continue;
        };
        if !lang.is_empty() || (span.start > 0 && !text[..span.start].ends_with('\n')) {
            continue;
        }
        let block = &text[span.clone()];
        let Some((open, rest)) = block.split_once('\n') else {
            continue;
        };
        let Some((body, close)) = rest.rsplit_once('\n') else {
            continue;
        };
        if close.trim() != open.trim() {
            continue;
        }
        let raw = body.trim();
        if !raw.starts_with("https://") && !raw.starts_with("http://")
            || raw.contains(char::is_whitespace)
            || raw.contains(['<', '>', '\\', '"', '`'])
        {
            continue;
        }
        let (target, suffix) = if raw.ends_with("/.") {
            (&raw[..raw.len() - 1], ".")
        } else {
            (raw, "")
        };
        let Ok(url) = url::Url::parse(target) else {
            continue;
        };
        if url.host().is_none() || !url.username().is_empty() || url.password().is_some() {
            continue;
        }
        let link = format!("<{target}>{suffix}");
        output.push_str(&text[cursor..span.start]);
        output.push_str(&link);
        cursor = span.end;
        links.push(link);
    }
    output.push_str(&text[cursor..]);
    (output, links)
}

#[cfg(test)]
mod bullet_tests {
    use super::*;

    #[test]
    fn a_detailed_contents_section_goes_and_the_preface_stays() {
        let preface = "This edition of the text assumes you are using a recent release of the compiler, and that you have written code in at least one other programming language before now.";
        let note = format!(
            "# Book\n\nIntroductory words.\n\n# CONTENTS IN DETAIL\n\n## 1 Getting Started 1\n\nInstallation . . . . 1\n\n## FOREWORD\n\n{preface}\n\n# Chapter 1\n\nText.\n"
        );
        let (fixed, summary) = fix_markdown(&note, &FixOptions::default());
        assert_eq!(summary.counts["removedContentsSections"], 1);
        assert!(!fixed.contains("Installation"), "{fixed}");
        assert!(
            fixed.contains("## FOREWORD") && fixed.contains(preface),
            "{fixed}"
        );
    }

    #[test]
    fn repeated_file_names_above_listings_are_not_running_headers() {
        let listing =
            "**src/main.rs**\n\n@@@rust\nfn main() {}\n@@@\n\nSome words between the listings.\n\n"
                .replace('@', "\u{60}");
        let note = format!("# Chapter 1\n\n{}", listing.repeat(12));
        let (fixed, _) = fix_markdown(&note, &FixOptions::default());
        assert_eq!(fixed.matches("**src/main.rs**").count(), 12);
    }

    #[test]
    fn bullet_paragraphs_bullets_only_prose_and_is_idempotent() {
        let input = "\
---
source: \"Book.pdf\"
---
# Chapter 1

First prose paragraph with inline $x^2$ math.

$$y = mx + b$$

$$\\begin{aligned}
a &= b \\\\
c &= d
\\end{aligned}$$

```python
x = 1
```

> [!figure] Figure 1.1
> ![](a.png)

| A | B |
| --- | --- |
| 1 | 2 |

- Existing bullet item

1. Numbered item

Second prose paragraph.[^ch1-1]

# Footnotes

[^ch1-1]: Footnote body.
";
        let opts = FixOptions {
            bullet_paragraphs: true,
            ..FixOptions::default()
        };
        let (fixed, summary) = fix_markdown(input, &opts);
        assert_eq!(summary.counts["bulletedParagraphs"], 2);
        assert!(fixed.contains("- First prose paragraph with inline $x^2$ math."));
        assert!(fixed.contains("- Second prose paragraph.[^ch1-1]"));
        assert!(fixed.contains("\n$$y = mx + b$$\n"));
        assert!(fixed.contains("\n$$\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}$$\n"));
        assert!(fixed.contains("\n```python\nx = 1\n```\n"));
        assert!(fixed.contains("\n> [!figure] Figure 1.1\n"));
        assert!(fixed.contains("\n| A | B |\n"));
        assert!(fixed.contains("\n- Existing bullet item\n"));
        assert!(fixed.contains("\n1. Numbered item\n"));
        assert!(fixed.contains("\n[^ch1-1]: Footnote body.\n"));
        assert_eq!(fix_markdown(&fixed, &opts).0, fixed);
    }

    #[test]
    fn bullet_paragraphs_leaves_standalone_pdf_link_unbulleted() {
        let input = "\
---
source: \"CS229 Lecture Notes.pdf\"
---

[CS229 Lecture Notes.pdf](.pdf/CS229%20Lecture%20Notes.pdf)

# CS229 Lecture Notes

First prose paragraph.
";
        let opts = FixOptions {
            bullet_paragraphs: true,
            ..FixOptions::default()
        };
        let (fixed, summary) = fix_markdown(input, &opts);
        assert_eq!(summary.counts["bulletedParagraphs"], 1);
        assert!(fixed.contains("\n[CS229 Lecture Notes.pdf](.pdf/CS229%20Lecture%20Notes.pdf)\n"));
        assert!(fixed.contains("\n- First prose paragraph.\n"));
        assert_eq!(fix_markdown(&fixed, &opts).0, fixed);
    }

    #[test]
    fn bullet_paragraphs_skips_lowercase_continuation_after_display_math() {
        let input = "\
$$
h_\\theta(x) = \\sum_{i=0}^{d} \\theta_i x_i = \\theta^T x,
$$

where on the right-hand side above we are viewing $\\theta$ and $x$ both as vectors.

Now, given a training set, how do we pick $\\theta$?

$$y = mx + b$$

and here $m$ is the slope.

- Next item
";
        let opts = FixOptions {
            bullet_paragraphs: true,
            ..FixOptions::default()
        };
        let (fixed, summary) = fix_markdown(input, &opts);
        assert_eq!(summary.counts["bulletedParagraphs"], 1);
        assert!(fixed.contains("$$\n\nwhere on the right-hand side above we are viewing $\\theta$ and $x$ both as vectors.\n\n- Now, given a training set, how do we pick $\\theta$?"));
        assert!(fixed.contains("$$y = mx + b$$\n\nand here $m$ is the slope.\n\n- Next item"));
        assert_eq!(fix_markdown(&fixed, &opts).0, fixed);

        // Even with wrap_callouts off and no blank line before the next paragraph,
        // the lowercase continuation stays unbulleted and separated from the bullet.
        let tight = "$$y = mx + b$$\n\nwhere $m$ is the slope.\nNow, next sentence.\n";
        let no_wrap = FixOptions {
            bullet_paragraphs: true,
            wrap_callouts: false,
            unwrap_lines: false,
            ..FixOptions::default()
        };
        let (fixed_tight, _) = fix_markdown(tight, &no_wrap);
        assert_eq!(
            fixed_tight,
            "$$y = mx + b$$\n\nwhere $m$ is the slope.\n\n- Now, next sentence.\n"
        );

        let paren = "$$y = mx + b$$\n\n(Here, $m$ is the slope.) Next sentence.\n";
        let (fixed_paren, paren_summary) = fix_markdown(paren, &no_wrap);
        assert_eq!(paren_summary.counts["bulletedParagraphs"], 0);
        assert_eq!(fixed_paren, paren);
    }

    #[test]
    fn wrap_brace_pseudocode_wraps_repeat_block_in_algorithm_callout() {
        let input = "\
- Repeat until convergence {

$$\\theta_j := \\theta_j + \\alpha \\sum_{i=1}^n (y^{(i)} - h_\\theta(x^{(i)})) x_j^{(i)} \\tag{1.1}$$

- }

Next paragraph.
";
        let opts = FixOptions {
            bullet_paragraphs: true,
            ..FixOptions::default()
        };
        let (fixed, summary) = fix_markdown(input, &opts);
        assert!(fixed.contains("> [!algorithm]\n> Repeat until convergence {\n>\n> $$\\theta_j"));
        assert!(fixed.contains("> }"));
        assert!(fixed.contains("- Next paragraph."));
        assert_eq!(summary.counts["bulletedParagraphs"], 1);
        assert_eq!(fix_markdown(&fixed, &opts).0, fixed);
    }

    #[test]
    fn grouped_figures_keep_their_order_on_a_second_pass() {
        // 1.5 is cited only inside a range and one figure has no number, so neither is matched.
        let note = "# Book\n\n- An inequality holds for every concave function.\n\n> [!figure] Figure 1.5\n> ![](b.png)\n>\n> Continuous case.\n\n- A drawing follows here.\n\n> [!figure]\n> ![](c.png)\n>\n> No number.\n\n- This is explored in figures 1.4–1.5.\n\n> [!figure] Figure 1.4\n> ![](a.png)\n>\n> Discrete case.\n\n- The chapter ends here.\n";
        let opts = FixOptions::default();
        let (once, _) = checked_pass(note, &opts, None, None, None).unwrap();
        let (twice, _) = checked_pass(&once, &opts, None, None, None).unwrap();
        assert!(once.contains("# Figures"), "{once}");
        assert_eq!(once, twice);
    }

    #[test]
    fn grouping_keeps_a_picture_with_its_callout() {
        for picture in ["![[Plot.png]]", "![](plot.png)"] {
            let note = format!(
                "# Book\n\n- We plot this data:\n\n> [!figure]\n{picture}\n\n- Given data like this, we learn.\n"
            );
            let (fixed, _) = fix_markdown(&note, &FixOptions::default());
            assert!(
                fixed.contains(&format!("# Figures\n\n> [!figure]\n> {picture}")),
                "{fixed}"
            );
            assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
        }
    }

    #[test]
    fn group_figures_moves_all_callouts_before_footnotes_idempotently() {
        let input = "\
# Chapter 1

See Figure 1.1.

> [!figure] Figure 1.1
> ![Figure 1.1](.attachments/Book/p1-fig1.1.png)
>
> Caption one.

More prose.

```markdown
> [!figure] Fake
> Keep code untouched.
```

> [!figure] Figure 1.2
> ![Figure 1.2](.attachments/Book/p2-fig1.2.png)

# Footnotes

[^ch1-1]: A note.
";
        let (fixed, summary) = fix_markdown(input, &FixOptions::default());
        assert_eq!(summary.counts["groupedFigures"], 2);
        let fig_pos = fixed.find("# Figures").unwrap();
        let fn_pos = fixed.find("# Footnotes").unwrap();
        assert!(fig_pos < fn_pos);
        assert!(fixed.find("Caption one.").unwrap() > fig_pos);
        assert!(fixed.find("p2-fig1.2.png").unwrap() > fig_pos);
        assert!(fixed.find("Fake").unwrap() < fig_pos);
        let (second, second_summary) = fix_markdown(&fixed, &FixOptions::default());
        assert_eq!(second, fixed);
        assert_eq!(second_summary.counts["groupedFigures"], 0);

        let reversed = "# Chapter 1\n\nText.\n\n# Footnotes\n\n[^ch1-1]: Note.\n\n# Figures\n\n> [!figure] Figure 1.1\n> ![Figure 1.1](.attachments/Book/p1.png)\n";
        let (reordered, rev_summary) = fix_markdown(reversed, &FixOptions::default());
        assert!(reordered.find("# Figures").unwrap() < reordered.find("# Footnotes").unwrap());
        assert_eq!(rev_summary.counts["groupedFigures"], 1);
    }

    #[test]
    fn lint_spacing_keeps_single_blank_line_around_callouts() {
        let input =
            "Before.\n> [!algorithm]\n> Step 1\nAfter.\n\n\n> [!note] Title\n> Body\n\n\nEnd.\n";
        let expected =
            "Before.\n\n> [!algorithm]\n> Step 1\n\nAfter.\n\n> [!note] Title\n> Body\n\nEnd.\n";
        let (fixed, _) = fix_markdown(input, &FixOptions::default());
        assert_eq!(fixed, expected);
        assert_eq!(fix_markdown(&fixed, &FixOptions::default()).0, fixed);
    }

    #[test]
    fn typed_bullets_become_list_items() {
        let fix = |s: &str| {
            checked_pass(s, &FixOptions::default(), None, None, None)
                .unwrap()
                .0
        };
        assert_eq!(
            fix("• First point.\n• Second point.\n"),
            "- First point.\n- Second point.\n"
        );
        assert_eq!(fix("- ● One.\n- ▪ Two.\n"), "- One.\n- Two.\n");
        assert_eq!(fix("> ◦ Quoted.\n"), "> - Quoted.\n");
        for kept in [
            "```text\n• code\n```\n",
            "| • | 2 |\n| --- | --- |\n| 1 | • |\n",
            "● ● ○\n",
            "·x is a dot.\n",
        ] {
            assert_eq!(fix(kept), kept);
        }
    }

    #[test]
    fn lists_indented_as_far_as_code_go_back_to_the_margin() {
        let fix = |s: &str| {
            checked_pass(s, &FixOptions::default(), None, None, None)
                .unwrap()
                .0
        };
        let out = fix(
            "Read these first:\n\n    - Chapter 7\n      - Its notes\n    - Chapter 13\n\nThen go on.\n",
        );
        assert_eq!(
            out,
            "Read these first:\n\n- Chapter 7\n  - Its notes\n- Chapter 13\n\nThen go on.\n"
        );
        assert_eq!(fix(&out), out);
        assert_eq!(
            fix("Under it:\n    - One\n    - Two\n"),
            "Under it:\n- One\n- Two\n"
        );
        for kept in [
            "1. One\n\n    - Nested in it\n",
            "- One\n    - Nested in it\n",
            "$$\na\n    - b\n$$\n",
            "```yaml\nkey:\n    - item\n```\n",
        ] {
            assert_eq!(fix(kept), kept);
        }
    }

    #[test]
    fn spacing_adds_blank_line_after_lowercase_prose_before_list() {
        let input = "\
$$y = mx + b$$

where $m$ is the slope.
- Next paragraph.
";
        let (fixed, _) = fix_markdown(input, &FixOptions::default());
        assert_eq!(
            fixed,
            "$$y = mx + b$$\n\nwhere $m$ is the slope.\n\n- Next paragraph.\n"
        );

        // Tight list intro ending in `:` stays tight.
        let intro = "for example:\n- a\n- b\n";
        assert_eq!(fix_markdown(intro, &FixOptions::default()).0, intro);
    }
}
