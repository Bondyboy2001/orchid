//! Read-only textbook Markdown auditor: figures/captions + inline PDF ground-truth
//! excerpts, orphaned attachments, equations/math balance, Orchid cross-references,
//! structural checks, and per-chapter issue summaries.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::markdown::*;
use super::{
    EQUATION_PREFIXES, extract_unconverted_tag_number, find_latex_command_args,
    has_dotted_figure_f, image_path, is_icon_image_size, is_running_header_candidate,
    is_suspended_hyphen_follower, normalize_heading_key, parse_aster_image_page, png_dimensions,
    stray_character, truncate_snippet, undotted_figures_f,
};

const MAX_HEADER_LINES: usize = 10;
const MAX_PDF_EXCERPTS: usize = 40;

/// The lists of findings in a report: group, key, priority in the review queue if they go
/// there, and whether the summary counts them.
pub(super) const FINDINGS: &[(&str, &str, Option<u8>, bool)] = &[
    ("figures", "outsideFigureCalloutLines", Some(1), true),
    ("figures", "iconLines", None, true),
    ("figures", "tinyImagesInCallout", Some(1), true),
    ("figures", "brokenImages", Some(1), true),
    ("figures", "unreferencedAttachments", None, true),
    ("figures", "review", Some(1), true),
    ("equations", "unmatchedInlineMath", Some(0), true),
    ("equations", "brokenLatex", Some(0), true),
    ("equations", "unconvertedTags", Some(2), true),
    ("equations", "duplicateLabels", Some(2), true),
    ("equations", "brokenEqrefs", Some(2), true),
    ("equations", "boldMathReview", Some(3), true),
    ("equations", "boldMathIssues", Some(0), true),
    ("crossRefs", "brokenFigureRefs", Some(2), true),
    ("crossRefs", "brokenTableRefs", Some(2), true),
    ("crossRefs", "brokenBoxRefs", Some(2), true),
    ("structure", "hyphenSplits", Some(3), true),
    ("structure", "unicodeArtifacts", Some(0), true),
    ("structure", "detachedFootnotes", Some(2), true),
    ("structure", "repeatedHeaders", Some(3), true),
    ("structure", "skippedHeadings", Some(2), true),
    ("structure", "outsideTableCalloutLines", Some(1), true),
    ("structure", "malformedTables", Some(0), true),
    ("structure", "untaggedCodeBlocks", Some(2), true),
    ("structure", "htmlTables", Some(0), true),
    ("structure", "brokenCitations", Some(2), true),
    ("structure", "headingStyleBoxes", Some(3), true),
    ("structure", "missingDotFigRefs", Some(3), true),
    ("structure", "gluedSupFootnoteProse", Some(1), true),
    ("structure", "midSentencePageBreaks", Some(1), true),
    ("structure", "inlineSupFootnotes", None, true),
    ("equations", "fidelityReview", Some(0), true),
    ("structure", "captionIssues", Some(1), true),
    ("structure", "readingOrder", Some(1), true),
    ("structure", "footnoteIssues", Some(2), true),
    ("structure", "lintIssues", Some(3), true),
    ("structure", "splitCodeTables", Some(0), true),
    ("crossRefs", "brokenEqMentions", Some(2), false),
    ("crossRefs", "abbreviatedFigRefs", None, false),
    ("figures", "withoutNumberedCaptionLines", None, false),
];

#[derive(Default)]
struct ChapterBucket {
    line: usize,
    end_line: usize,
    level: usize,
    title: String,
    figure_issues: usize,
    eq_issues: usize,
    cross_ref_issues: usize,
    structure_issues: usize,
}

/// Audit a textbook Markdown string, optionally filtering reported findings to
/// `from_line..=to_line` while still indexing global targets across the whole file.
pub(super) fn audit_markdown_range(
    text: &str,
    note_dir: Option<&Path>,
    note_stem: Option<&str>,
    pdf_file: Option<&Path>,
    from_line: Option<usize>,
    to_line: Option<usize>,
) -> Value {
    let source = pdf_file.map(|path| {
        if text.contains(r"\begin{bmatrix}") {
            super::quality::warm_workers();
        }
        super::notation::Source::for_audit(path, text)
    });
    with_source(
        text,
        note_dir,
        note_stem,
        source.as_deref(),
        from_line,
        to_line,
    )
}

pub(super) fn with_source(
    text: &str,
    note_dir: Option<&Path>,
    note_stem: Option<&str>,
    source: Option<&super::notation::Source>,
    from_line: Option<usize>,
    to_line: Option<usize>,
) -> Value {
    let pdf_file = source.map(super::notation::Source::path);
    let total_lines = text.lines().count();
    let in_range = |line: usize| -> bool {
        from_line.is_none_or(|f| line >= f) && to_line.is_none_or(|t| line <= t)
    };
    let mut chapters = build_chapters(text, total_lines);

    let run_outline = || {
        let outline_entries = pdf_file.and_then(super::recovery::pdf_outline_cached);
        match outline_entries.as_deref() {
            Some(entries) if !entries.is_empty() => audit_pdf_outline(text, entries, &in_range),
            _ => (Value::Null, Vec::new()),
        }
    };
    let (
        (figures, fig_lines),
        (equations, eq_lines),
        (cross_refs, xref_lines),
        (structure, struct_lines),
        (pdf_outline, outline_lines),
    ) = if total_lines >= 200 {
        std::thread::scope(|s| {
            let h_fig = s.spawn(|| audit_figures(text, note_dir, note_stem, source, &in_range));
            let h_eq = s.spawn(|| audit_equations(text, &in_range, source));
            let h_xref = s.spawn(|| audit_cross_refs(text, &in_range));
            let h_out = s.spawn(run_outline);
            let structure = audit_structure(text, &in_range, source);
            (
                h_fig.join().unwrap(),
                h_eq.join().unwrap(),
                h_xref.join().unwrap(),
                structure,
                h_out.join().unwrap(),
            )
        })
    } else {
        (
            audit_figures(text, note_dir, note_stem, source, &in_range),
            audit_equations(text, &in_range, source),
            audit_cross_refs(text, &in_range),
            audit_structure(text, &in_range, source),
            run_outline(),
        )
    };

    for line in fig_lines {
        if let Some(ch) = find_chapter_mut(&mut chapters, line) {
            ch.figure_issues += 1;
        }
    }
    for line in eq_lines {
        if let Some(ch) = find_chapter_mut(&mut chapters, line) {
            ch.eq_issues += 1;
        }
    }
    for line in xref_lines {
        if let Some(ch) = find_chapter_mut(&mut chapters, line) {
            ch.cross_ref_issues += 1;
        }
    }
    for line in struct_lines.into_iter().chain(outline_lines) {
        if let Some(ch) = find_chapter_mut(&mut chapters, line) {
            ch.structure_issues += 1;
        }
    }

    let chapter_json: Vec<Value> = chapters
        .into_iter()
        .map(|c| {
            let total = c.figure_issues + c.eq_issues + c.cross_ref_issues + c.structure_issues;
            json!({
                "line": c.line,
                "endLine": c.end_line,
                "level": c.level,
                "title": c.title,
                "figureIssues": c.figure_issues,
                "eqIssues": c.eq_issues,
                "crossRefIssues": c.cross_ref_issues,
                "structureIssues": c.structure_issues,
                "totalIssues": total,
            })
        })
        .collect();

    json!({
        "totalLines": total_lines,
        "range": { "from": from_line, "to": to_line },
        "chapters": chapter_json,
        "pdfOutline": pdf_outline,
        "placeholderLinks": placeholder_links(text, &in_range),
        "figures": figures,
        "equations": equations,
        "crossRefs": cross_refs,
        "structure": structure,
    })
}

fn build_chapters(text: &str, total_lines: usize) -> Vec<ChapterBucket> {
    let mut raw: Vec<(usize, usize, String)> = Vec::new();
    for (line_no, raw_line) in iter_unfenced_lines(text) {
        if let Some((level, title)) = parse_atx_heading(raw_line)
            && level <= 2
            && !title.is_empty()
        {
            raw.push((line_no, level, truncate_snippet(title, 80)));
        }
    }
    let mut out = Vec::with_capacity(raw.len());
    for i in 0..raw.len() {
        let (line, level, ref title) = raw[i];
        let end_line = raw
            .get(i + 1)
            .map_or(total_lines, |(next, _, _)| next.saturating_sub(1));
        out.push(ChapterBucket {
            line,
            end_line,
            level,
            title: title.clone(),
            ..Default::default()
        });
    }
    out
}

fn find_chapter_mut(chapters: &mut [ChapterBucket], line: usize) -> Option<&mut ChapterBucket> {
    chapters
        .iter_mut()
        .find(|c| line >= c.line && line <= c.end_line)
}

fn placeholder_links(text: &str, in_range: &impl Fn(usize) -> bool) -> Value {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let mut count = 0;
    let mut sample = Vec::new();
    let mut line = 1;
    let mut offset = 0;
    let options = Options::ENABLE_MATH | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    for (event, span) in Parser::new_ext(text, options).into_offset_iter() {
        if let Event::Start(Tag::Link { dest_url, .. }) = event
            && matches!(dest_url.as_ref(), "" | "#")
        {
            line += text[offset..span.start]
                .bytes()
                .filter(|&b| b == b'\n')
                .count();
            offset = span.start;
            if in_range(line) {
                count += 1;
                if sample.len() < 8 {
                    sample.push(json!({"line":line, "text":truncate_snippet(&text[span], 90)}));
                }
            }
        }
    }
    json!({"total":count, "sample":sample})
}

fn has_open_ending(text: &str) -> bool {
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.ends_with([',', '–', '—', '-']) {
        return true;
    }
    let word_start = trimmed
        .rfind(|c: char| !c.is_alphanumeric() && c != '_')
        .map_or(0, |idx| {
            let ch_len = trimmed[idx..].chars().next().map_or(1, char::len_utf8);
            idx + ch_len
        });
    let last_word = trimmed[word_start..].to_ascii_lowercase();
    matches!(
        last_word.as_str(),
        "a" | "an"
            | "the"
            | "and"
            | "or"
            | "of"
            | "to"
            | "in"
            | "by"
            | "with"
            | "is"
            | "are"
            | "that"
            | "which"
            | "as"
            | "for"
    )
}

pub(super) fn extract_markdown_images(line: &str) -> Vec<String> {
    let mut targets = Vec::new();
    let mut rest = line;
    while let Some(pos) = rest.find("![") {
        rest = &rest[pos + 2..];
        let Some(alt_end) = rest.find(']') else {
            break;
        };
        let after_alt = &rest[alt_end + 1..];
        let Some(in_paren) = after_alt.strip_prefix('(') else {
            rest = after_alt;
            continue;
        };
        let Some(end_paren) = in_paren.find(')') else {
            break;
        };
        let inner = in_paren[..end_paren].trim();
        let target = inner
            .strip_prefix('<')
            .and_then(|s| s.strip_suffix('>'))
            .unwrap_or_else(|| inner.split_whitespace().next().unwrap_or(""));
        if !target.is_empty() {
            targets.push(target.to_owned());
        }
        rest = &in_paren[end_paren + 1..];
    }
    targets
}

fn tail_snippet(s: &str, max_chars: usize) -> String {
    let compact = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = compact.chars().count();
    if len <= max_chars {
        compact
    } else {
        let mut out = String::from("…");
        out.extend(compact.chars().skip(len - (max_chars - 1)));
        out
    }
}

/// Extract a compact ground-truth excerpt from the companion PDF around a flagged figure page.
fn pdf_excerpt_for_split(
    source: &super::notation::Source,
    page: usize,
    before: &str,
    after: &str,
) -> Option<String> {
    if page == 0 {
        return None;
    }
    let layout = source.layout();
    let joined: String = if !layout.is_empty() {
        let mut pages = layout.split('\x0c');
        let p1 = pages.nth(page - 1).unwrap_or("");
        let p2 = pages.next().unwrap_or("");
        format!("{p1} {p2}")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        let (_, pages) = crate::pdf_search::read_pdf_pages(source.path(), page, page + 1)?;
        pages
            .into_iter()
            .map(|(_, t)| t)
            .collect::<Vec<_>>()
            .join(" ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    if joined.is_empty() {
        return None;
    }
    let lower_pdf = joined.to_ascii_lowercase();
    let anchor = before
        .split_whitespace()
        .rev()
        .take(5)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let fallback = after
        .split_whitespace()
        .take(5)
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();

    let hit = (!anchor.is_empty())
        .then(|| lower_pdf.find(&anchor))
        .flatten()
        .or_else(|| {
            (!fallback.is_empty())
                .then(|| lower_pdf.find(&fallback))
                .flatten()
        });

    let Some(byte_pos) = hit else {
        return Some(truncate_snippet(&joined, 260));
    };
    let start = joined.floor_char_boundary(byte_pos.saturating_sub(60));
    let end = joined.ceil_char_boundary((byte_pos + 220).min(joined.len()));
    Some(joined[start..end].trim().to_owned())
}

fn find_unreferenced_attachments(
    note_dir: &Path,
    note_stem: Option<&str>,
    referenced_rel: &BTreeSet<String>,
) -> Vec<String> {
    let mut dirs_to_scan: BTreeSet<std::path::PathBuf> = BTreeSet::new();
    if let Some(stem) = note_stem {
        let default_dir = note_dir.join(orchid_core::ATTACHMENTS).join(stem);
        if default_dir.is_dir() {
            dirs_to_scan.insert(default_dir);
        }
    }
    for rel in referenced_rel {
        if rel.starts_with(".attachments/")
            && let Some(parent) = Path::new(rel).parent()
        {
            let full = note_dir.join(parent);
            if full.is_dir() {
                dirs_to_scan.insert(full);
            }
        }
    }

    let mut unused = Vec::new();
    for dir in dirs_to_scan {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(note_dir) {
                let norm = rel.to_string_lossy().replace('\\', "/");
                if !referenced_rel.contains(&norm) {
                    unused.push(norm);
                }
            }
        }
    }
    unused.sort();
    unused
}

fn starts_callout(body: &str, marker: &str) -> bool {
    body.split_whitespace().next().is_some_and(|word| {
        word.trim_end_matches(['+', '-'])
            .eq_ignore_ascii_case(marker)
    })
}

fn audit_figures(
    text: &str,
    note_dir: Option<&Path>,
    note_stem: Option<&str>,
    source: Option<&super::notation::Source>,
    in_range: &impl Fn(usize) -> bool,
) -> (Value, Vec<usize>) {
    let mut blocks: Vec<(usize, String)> = Vec::new();
    let mut fence = FenceState::default();
    let mut current: Vec<&str> = Vec::new();
    let mut start_line = 1;
    let mut in_figure = false;
    let mut figure_titled = false;
    let mut titled_panels: BTreeSet<usize> = BTreeSet::new();
    // The first picture of each figure callout.
    let mut callout_panels: BTreeSet<usize> = BTreeSet::new();
    let mut has_panel = false;
    let mut outside_callout = Vec::new();
    let mut icon_lines = Vec::new();
    let mut tiny_in_callout: Vec<Value> = Vec::new();
    let mut broken_images: Vec<Value> = Vec::new();
    let mut referenced_rel: BTreeSet<String> = BTreeSet::new();
    let mut issue_lines: Vec<usize> = Vec::new();
    let mut png_cache: HashMap<PathBuf, Option<(u32, u32)>> = HashMap::new();
    let mut cached_dims = |p: &Path| -> Option<(u32, u32)> {
        if let Some(&dims) = png_cache.get(p) {
            return dims;
        }
        let dims = png_dimensions(p);
        png_cache.insert(p.to_path_buf(), dims);
        dims
    };

    for (idx, raw) in text.lines().chain(std::iter::once("")).enumerate() {
        let line_no = idx + 1;
        let value = raw.trim();
        match fence.step(value) {
            FenceLine::Outside => {}
            FenceLine::Inside | FenceLine::Close => continue,
            FenceLine::Open { .. } => {
                if !current.is_empty() {
                    blocks.push((start_line, current.join(" ")));
                    current.clear();
                }
                blocks.push((line_no, String::new()));
                continue;
            }
        }

        for target in extract_markdown_images(value) {
            if is_external_target(&target) {
                continue;
            }
            let path = image_path(&target);
            let resolved = note_dir.map(|dir| dir.join(&path));
            referenced_rel.insert(path);
            if let Some(resolved) = resolved
                && in_range(line_no)
            {
                if !resolved.exists() {
                    broken_images.push(json!({ "line": line_no, "target": target }));
                    issue_lines.push(line_no);
                } else if in_figure
                    && let Some((w, h)) = cached_dims(&resolved)
                    && is_icon_image_size(w, h)
                {
                    tiny_in_callout.push(json!({
                        "line": line_no,
                        "target": target,
                        "width": w,
                        "height": h,
                    }));
                    issue_lines.push(line_no);
                }
            }
        }

        let quoted = value.strip_prefix('>').map(str::trim_start);
        let body = quoted.unwrap_or(value);
        let value = if quoted.is_some() && starts_callout(body, "[!figure]") {
            in_figure = true;
            figure_titled =
                is_numbered_caption(body.split_once(']').map_or("", |(_, rest)| rest.trim()));
            has_panel = false;
            ""
        } else if in_figure && quoted.is_some() {
            // A titled figure has one caption, even when its panels have separate labels.
            if figure_titled && body.is_empty() {
                continue;
            }
            // The first panel anchors the shared caption. Check every attachment above.
            if is_standalone_local_image(body) {
                if !has_panel {
                    if figure_titled {
                        titled_panels.insert(line_no);
                    }
                    callout_panels.insert(line_no);
                    blocks.push((line_no, body.to_owned()));
                    has_panel = true;
                }
                continue;
            }
            body
        } else {
            if in_figure && figure_titled && !current.is_empty() {
                blocks.push((start_line, current.join(" ")));
                current.clear();
            }
            in_figure = false;
            if in_range(line_no) && is_standalone_local_image(body) {
                let is_icon = note_dir.is_some_and(|dir| {
                    extract_markdown_images(body).into_iter().any(|target| {
                        if is_external_target(&target) {
                            return false;
                        }
                        cached_dims(&dir.join(image_path(&target)))
                            .is_some_and(|(w, h)| is_icon_image_size(w, h))
                    })
                });
                if is_icon {
                    icon_lines.push(line_no);
                } else {
                    outside_callout.push(line_no);
                }
            }
            value
        };

        if !value.is_empty() {
            if current.is_empty() {
                start_line = line_no;
            }
            current.push(value);
        } else if !current.is_empty() {
            blocks.push((start_line, current.join(" ")));
            current.clear();
        }
    }

    let unreferenced_attachments = note_dir
        .map(|dir| find_unreferenced_attachments(dir, note_stem, &referenced_rel))
        .unwrap_or_default();

    let mut review: Vec<Value> = Vec::new();
    let mut image_blocks = 0usize;
    let mut uncaptioned: Vec<usize> = Vec::new();
    let mut pdf_excerpts_added = 0usize;

    for i in 0..blocks.len() {
        let (line, ref block) = blocks[i];
        let Some(page) = parse_aster_image_page(block) else {
            continue;
        };
        if !in_range(line) {
            continue;
        }
        image_blocks += 1;
        let before = if i > 0 { blocks[i - 1].1.as_str() } else { "" };
        let caption = blocks.get(i + 1).map_or("", |b| b.1.as_str());
        let following = blocks.get(i + 2).map_or("", |b| b.1.as_str());
        let has_label = titled_panels.contains(&line) || is_numbered_caption(caption);
        if !has_label {
            uncaptioned.push(line);
        }
        if icon_lines.binary_search(&line).is_ok() {
            continue;
        }
        let continuation = if has_label || super::layout::MARGIN_LABELS.contains(&caption) {
            following
        } else {
            caption
        };
        let lower_cont = continuation
            .chars()
            .next()
            .is_some_and(|c| c.is_lowercase());
        let before_not_ended = !before.is_empty() && !before.ends_with(['.', '!', '?']);
        let issue = if has_open_ending(before) || (lower_cont && before_not_ended) {
            "check paragraph across figure"
        } else if !has_label
            // The next callout's picture is another figure, not a panel of this one.
            && !blocks.get(i + 1).is_some_and(|b| callout_panels.contains(&b.0))
            && (caption.is_empty()
                || parse_aster_image_page(caption).is_some()
                || is_numbered_caption(following))
        {
            "check caption or panel grouping"
        } else {
            continue;
        };
        issue_lines.push(line);
        let pdf_excerpt = if issue == "check paragraph across figure"
            && pdf_excerpts_added < MAX_PDF_EXCERPTS
            && let Some(src) = source
        {
            pdf_excerpts_added += 1;
            pdf_excerpt_for_split(src, page, before, continuation)
        } else {
            None
        };
        let mut item = json!({
            "line": line,
            "page": page,
            "issue": issue,
            "before": tail_snippet(before, 120),
            "caption": truncate_snippet(caption, 120),
            "after": truncate_snippet(continuation, 120),
        });
        if let Some(excerpt) = pdf_excerpt {
            item["pdfExcerpt"] = json!(excerpt);
        }
        review.push(item);
    }

    (
        json!({
            "imageBlocks": image_blocks,
            "outsideFigureCalloutLines": outside_callout,
            "iconLines": icon_lines,
            "tinyImagesInCallout": tiny_in_callout,
            "withoutNumberedCaptionLines": uncaptioned,
            "brokenImages": broken_images,
            "unreferencedAttachments": unreferenced_attachments,
            "review": review,
        }),
        issue_lines,
    )
}

fn looks_like_currency_dollar(bytes: &[u8], dollar_idx: usize, in_math: bool) -> bool {
    if !in_math && dollar_idx > 0 && bytes[dollar_idx - 1].is_ascii_digit() {
        let suffix = &bytes[dollar_idx + 1..];
        let tail = suffix.strip_prefix(b"s").unwrap_or(suffix);
        let start = bytes[..dollar_idx]
            .iter()
            .rposition(|b| !b.is_ascii_digit())
            .map_or(0, |i| i + 1);
        if (start == 0 || matches!(bytes[start - 1], b'(' | b' ' | b'|'))
            && tail.first().is_none_or(|b| b" )],.;|".contains(b))
        {
            return true;
        }
    }
    let prev_space = dollar_idx == 0
        || bytes[dollar_idx - 1].is_ascii_whitespace()
        || bytes[dollar_idx - 1] == b'(';
    let next_digit = bytes.get(dollar_idx + 1).is_some_and(u8::is_ascii_digit);
    if !prev_space || !next_digit {
        return false;
    }
    let mut j = dollar_idx + 1;
    while j < bytes.len() && (bytes[j].is_ascii_digit() || matches!(bytes[j], b'.' | b',')) {
        j += 1;
    }
    let Some(&after) = bytes.get(j) else {
        return true;
    };
    if after == b'$' || matches!(after, b'!' | b'(') && bytes[j..].contains(&b'$') {
        return false;
    }
    // Immediate math continuation: `$10^4$`, `$2c$`, `$1/b$`, `$2\times 3$`, `$1-p$`.
    if after.is_ascii_alphabetic()
        || matches!(
            after,
            b'^' | b'_' | b'\\' | b'/' | b'*' | b'+' | b'-' | b'='
        )
    {
        return false;
    }
    // Space followed by a math operator (`$2 \times 2$`, `$1 - p$`) or digit list (`$1, 2, \dots$`).
    if after == b' '
        && bytes.get(j + 1).is_some_and(|&c| {
            matches!(c, b'\\' | b'+' | b'-' | b'=' | b'<' | b'>' | b'*' | b'/')
                || (bytes.get(j.saturating_sub(1)) == Some(&b',') && c.is_ascii_digit())
        })
    {
        return false;
    }
    true
}

/// Validate `{`/`}`, `\begin{env}`/`\end{env}`, `\left`/`\right`, and `()`/`[]` balance in a LaTeX snippet.
fn check_latex_balance(math: &str) -> Option<String> {
    let bytes = math.as_bytes();
    let mut brace_depth = 0isize;
    let mut left_depth = 0isize;
    let mut paren_diff = 0isize;
    let mut bracket_diff = 0isize;
    let mut skip_delim_depth: Option<isize> = None;
    let mut envs: Vec<String> = Vec::new();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if i + 1 >= bytes.len() {
                break;
            }
            let rest = &math[i + 1..];
            if matches!(
                bytes[i + 1],
                b'{' | b'}' | b'\\' | b'(' | b')' | b'[' | b']'
            ) {
                i += 2;
                continue;
            }
            if let Some(after_begin) = rest.strip_prefix("begin{")
                && let Some(close) = after_begin.find('}')
            {
                envs.push(after_begin[..close].trim().to_owned());
                i += 1 + "begin{".len() + close + 1;
                continue;
            }
            if let Some(after_end) = rest.strip_prefix("end{")
                && let Some(close) = after_end.find('}')
            {
                let env = after_end[..close].trim();
                match envs.pop() {
                    Some(open) if open == env => {}
                    Some(open) => {
                        return Some(format!("mismatched \\begin{{{open}}} and \\end{{{env}}}"));
                    }
                    None => return Some(format!("unexpected \\end{{{env}}}")),
                }
                i += 1 + "end{".len() + close + 1;
                continue;
            }
            if rest.starts_with("left")
                && !rest.as_bytes().get(4).is_some_and(u8::is_ascii_alphabetic)
            {
                left_depth += 1;
                i += 5;
                if bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                    while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                        i += 1;
                    }
                }
                if bytes.get(i) == Some(&b'.') {
                    i += 1;
                }
                continue;
            }
            if rest.starts_with("right")
                && !rest.as_bytes().get(5).is_some_and(u8::is_ascii_alphabetic)
            {
                left_depth -= 1;
                if left_depth < 0 {
                    return Some("unmatched \\right".into());
                }
                i += 6;
                while bytes.get(i).is_some_and(|b| b.is_ascii_whitespace()) {
                    i += 1;
                }
                if bytes.get(i) == Some(&b'.') {
                    i += 1;
                }
                continue;
            }
            if skip_delim_depth.is_none() {
                for cmd in ["text{", "mathrm{", "operatorname{", "tag{", "label{"] {
                    if rest.starts_with(cmd) {
                        brace_depth += 1;
                        skip_delim_depth = Some(brace_depth);
                        i += 1 + cmd.len();
                        break;
                    }
                }
                if skip_delim_depth.is_some() {
                    continue;
                }
            }
            i += 2;
            continue;
        }
        match bytes[i] {
            b'{' => brace_depth += 1,
            b'}' => {
                if skip_delim_depth == Some(brace_depth) {
                    skip_delim_depth = None;
                }
                brace_depth -= 1;
                if brace_depth < 0 {
                    return Some("extra closing `}`".into());
                }
            }
            b'(' if skip_delim_depth.is_none() => paren_diff += 1,
            b')' if skip_delim_depth.is_none() => paren_diff -= 1,
            b'[' if skip_delim_depth.is_none() => bracket_diff += 1,
            b']' if skip_delim_depth.is_none() => bracket_diff -= 1,
            _ => {}
        }
        i += 1;
    }

    if let Some(open) = envs.pop() {
        return Some(format!("unclosed \\begin{{{open}}}"));
    }
    if brace_depth != 0 {
        return Some(format!("unclosed `{{` ({brace_depth} unclosed)"));
    }
    if left_depth != 0 {
        return Some("unclosed \\left without \\right".into());
    }
    let half_open_interval =
        (paren_diff == 1 && bracket_diff == -1) || (paren_diff == -1 && bracket_diff == 1);
    if (paren_diff != 0 || bracket_diff != 0) && !half_open_interval && math.trim().len() > 2 {
        // Cross-boundary `\text{(... } x)` pairs split a delimiter across text mode;
        // accept them when raw unescaped delimiters across the whole expression balance.
        let (raw_paren, raw_bracket) = raw_delim_balance(math);
        if raw_paren != 0 || raw_bracket != 0 {
            return Some(format!(
                "unbalanced parentheses/brackets (paren={paren_diff:+}, bracket={bracket_diff:+})"
            ));
        }
    }
    None
}

fn raw_delim_balance(math: &str) -> (i32, i32) {
    let bytes = math.as_bytes();
    let (mut p, mut b, mut i) = (0i32, 0i32, 0usize);
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        match bytes[i] {
            b'(' => p += 1,
            b')' => p -= 1,
            b'[' => b += 1,
            b']' => b -= 1,
            _ => {}
        }
        i += 1;
    }
    (p, b)
}

/// The inline formulas of a line, and whether one is left open.
fn extract_inline_math_spans(line: &str) -> (Vec<&str>, bool) {
    let bytes = line.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0;
    let mut in_code = false;
    let mut open: Option<usize> = None;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if in_code {
            i += 1;
            continue;
        }
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'$' {
            if bytes.get(i + 1) == Some(&b'$') {
                i += 2;
                continue;
            }
            if looks_like_currency_dollar(bytes, i, open.is_some()) {
                i += 1;
                continue;
            }
            if let Some(start) = open {
                spans.push(&line[start..i]);
                open = None;
            } else {
                open = Some(i + 1);
            }
        }
        i += 1;
    }
    (spans, open.is_some())
}

fn audit_equations(
    text: &str,
    in_range: &impl Fn(usize) -> bool,
    source: Option<&super::notation::Source>,
) -> (Value, Vec<usize>) {
    let lines = iter_unfenced_lines(text);
    let mut in_display = false;
    let mut display_start = 0usize;
    let mut display_buf = String::new();
    let mut unmatched_display_math: Option<usize> = None;
    let mut unconverted_tags: Vec<Value> = Vec::new();
    let mut unmatched_inline_math: Vec<Value> = Vec::new();
    let mut broken_latex: Vec<Value> = Vec::new();
    let mut labels: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut refs: Vec<(usize, String)> = Vec::new();
    let mut issue_lines: Vec<usize> = Vec::new();

    for (line_no, raw) in lines {
        for lbl in find_latex_command_args(raw, "\\label") {
            labels.entry(lbl).or_default().push(line_no);
        }
        for r in find_latex_command_args(raw, "\\eqref") {
            refs.push((line_no, r));
        }

        let was_display = in_display;
        let mut rest = raw;
        while let Some(pos) = rest.find("$$") {
            if !in_display {
                in_display = true;
                display_start = line_no;
                display_buf.clear();
                rest = &rest[pos + 2..];
            } else {
                display_buf.push_str(&rest[..pos]);
                if extract_unconverted_tag_number(&display_buf).is_some() && in_range(display_start)
                {
                    unconverted_tags.push(json!({
                        "line": display_start,
                        "snippet": truncate_snippet(&display_buf, 80),
                    }));
                    issue_lines.push(display_start);
                }
                if in_range(display_start)
                    && let Some(kind) = check_latex_balance(&display_buf)
                {
                    broken_latex.push(json!({
                        "line": display_start,
                        "kind": kind,
                        "snippet": truncate_snippet(&display_buf, 80),
                    }));
                    issue_lines.push(display_start);
                }
                in_display = false;
                display_buf.clear();
                rest = &rest[pos + 2..];
            }
        }
        if in_display {
            if !display_buf.is_empty() {
                display_buf.push(' ');
            }
            display_buf.push_str(rest);
        } else if !was_display && !raw.contains("$$") && in_range(line_no) {
            let (spans, open) = extract_inline_math_spans(raw);
            if open {
                unmatched_inline_math.push(json!({
                    "line": line_no,
                    "snippet": truncate_snippet(raw, 80),
                }));
                issue_lines.push(line_no);
            } else {
                for span in spans {
                    if let Some(kind) = check_latex_balance(span) {
                        broken_latex.push(json!({
                            "line": line_no,
                            "kind": kind,
                            "snippet": truncate_snippet(span, 80),
                        }));
                        issue_lines.push(line_no);
                        break;
                    }
                }
            }
        }
    }

    if in_display && in_range(display_start) {
        unmatched_display_math = Some(display_start);
        issue_lines.push(display_start);
    }

    let duplicate_labels: Vec<Value> = labels
        .iter()
        .filter(|(_, lines)| lines.len() > 1 && lines.iter().any(|&l| in_range(l)))
        .map(|(label, lines)| {
            issue_lines.push(lines[0]);
            json!({ "label": label, "lines": lines })
        })
        .collect();

    let broken_eqrefs: Vec<Value> = refs
        .into_iter()
        .filter(|(line, label)| in_range(*line) && !labels.contains_key(label))
        .map(|(line, label)| {
            issue_lines.push(line);
            json!({ "line": line, "label": label })
        })
        .collect();

    let (bold_math_issues, bold_review) = audit_bold_math(text, in_range, source);
    issue_lines.extend(
        bold_math_issues
            .iter()
            .filter_map(|v| v["line"].as_u64().map(|n| n as usize)),
    );

    (
        json!({
            "unmatchedDisplayMath": unmatched_display_math,
            "unmatchedInlineMath": unmatched_inline_math,
            "brokenLatex": broken_latex,
            "unconvertedTags": unconverted_tags,
            "duplicateLabels": duplicate_labels,
            "brokenEqrefs": broken_eqrefs,
            "boldMathIssues": bold_math_issues,
            "boldMathReview": bold_review,
            "fidelityReview": super::fidelity::math(text, in_range, source),
        }),
        issue_lines,
    )
}

fn find_unbolded_2d_shape(math: &str) -> Option<String> {
    let sim = "\\sim";
    let mut pos = 0;
    while let Some(rel) = math[pos..].find(sim) {
        let s_idx = pos + rel;
        let before = math[..s_idx].trim_end();
        let after = math[s_idx + sim.len()..].trim_start();
        if let Some(last) = before.chars().last()
            && last.is_ascii_uppercase()
        {
            let prev_char = before[..before.len() - last.len_utf8()].chars().last();
            let standalone =
                prev_char.is_none_or(|c| !c.is_ascii_alphabetic() && c != '{' && c != '\\');
            if standalone
                && let Some(inner) = after.strip_prefix('(')
                && let Some(close) = inner.find(')')
            {
                let args = &inner[..close];
                if !args.contains('(') && args.split(',').count() == 2 {
                    return Some(format!("{last} \\sim ({args})"));
                }
            }
        }
        pos = s_idx + sim.len();
    }
    None
}

fn audit_bold_math(
    text: &str,
    in_range: &impl Fn(usize) -> bool,
    source: Option<&super::notation::Source>,
) -> (Vec<Value>, Vec<Value>) {
    let spans: Vec<_> = super::notation::spans(text).collect();
    let lambda = spans
        .iter()
        .any(|r| text[r.clone()].contains(r"\mathbf{\Lambda}"));
    let mut issues = Vec::new();
    let mut review = Vec::new();
    let (mut line, mut pos) = (1, 0);
    for span in spans {
        line += text[pos..span.start]
            .bytes()
            .filter(|&b| b == b'\n')
            .count();
        pos = span.start;
        if !in_range(line) {
            continue;
        }
        let math = &text[span];
        if super::notation::missing_brace(math) {
            issues.push(json!({"line":line,"kind":"unclosed bold command","snippet":truncate_snippet(math,80)}));
            continue;
        }
        if math.contains(r"\begin{bmatrix}") && source.is_some_and(|s| s.regular_matrices(math)) {
            continue;
        }
        let kind = if find_unbolded_2d_shape(math).is_some()
            || find_unbolded_bmatrix_def(math).is_some()
        {
            "check matrix typography"
        } else if lambda
            && math.match_indices(r"\Lambda").any(|(i, _)| {
                let before = &math[..i];
                ![r"\mathbf{", r"\boldsymbol{", r"\bm{"]
                    .iter()
                    .any(|s| before.ends_with(s))
                    && !math[i + 7..].starts_with(|c: char| c.is_ascii_alphabetic())
            })
        {
            "check Lambda typography"
        } else if math.contains("MHA(") {
            "check operator typography"
        } else {
            continue;
        };
        review.push(
            json!({"line":line,"priority":"low","kind":kind,"snippet":truncate_snippet(math,100)}),
        );
    }
    (issues, review)
}

fn find_unbolded_bmatrix_def(raw: &str) -> Option<String> {
    let idx = raw.find("= \\begin{bmatrix}")?;
    let before = raw[..idx].trim_end();
    let ch = before.chars().last()?;
    if !ch.is_ascii_uppercase() {
        return None;
    }
    let prev = before[..before.len() - ch.len_utf8()].chars().last();
    let standalone = prev.is_none_or(|c| !c.is_ascii_alphabetic() && c != '{' && c != '\\');
    standalone.then(|| format!("{ch} = \\begin{{bmatrix}}"))
}

/// Produce a compact token-saving summary of an audit report (counts + worst chapters).
pub fn summarize_audit_report(report: &Value) -> Value {
    let arr_len = |v: &Value| v.as_array().map_or(0, Vec::len);
    let sample = |value: &Value| {
        value
            .as_array()
            .map(|items| &items[..items.len().min(8)])
            .map_or(Value::Null, |items| json!(items))
    };
    let mut worst: Vec<&Value> = report["chapters"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|c| c["totalIssues"].as_u64().unwrap_or(0) > 0)
                .collect()
        })
        .unwrap_or_default();
    worst.sort_by(|a, b| {
        b["totalIssues"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["totalIssues"].as_u64().unwrap_or(0))
    });
    worst.truncate(8);
    let mut native = report["quality"]["native"].clone();
    if native.is_object() {
        native["review"] = sample(&native["review"]);
    }
    let mut counts = serde_json::Map::new();
    for &(group, key, _, counted) in FINDINGS {
        if !counted {
            continue;
        }
        let found = &report[group][key];
        let count = match key {
            // These lists hold samples, with the full count beside them.
            "untaggedCodeBlocks" => match report[group]["untaggedCodeBlockCount"].as_u64() {
                Some(count) => json!(count),
                None => json!(arr_len(found)),
            },
            "inlineSupFootnotes" => found["count"].clone(),
            _ => json!(arr_len(found)),
        };
        let name = key.replace("CalloutLines", "Callout");
        counts.insert(format!("{group}.{name}"), count);
    }
    let mut summary = json!({
        "totalLines": report["totalLines"],
        "pdf": report["pdf"],
        "quality": {
            "stats": report["quality"]["stats"],
            "native": native,
            "issues": sample(&report["quality"]["issues"]),
            "confidence": {"review": sample(&report["quality"]["confidence"]["review"])},
            "unavailable":report["quality"]["unavailable"],
            "math":report["quality"]["math"],
            "pdfAvailable":report["quality"]["pdfAvailable"],
        },
        "pdfOutline": {
            "totalBookmarks": report["pdfOutline"]["totalBookmarks"],
            "missingInNote": arr_len(&report["pdfOutline"]["missingInNote"]),
            "levelMismatches": arr_len(&report["pdfOutline"]["levelMismatches"]),
        },
        "counts": counts,
        "worstChapters": worst,
    });
    for (key, value) in [
        ("quality.issues", &report["quality"]["issues"]),
        ("words.differences", &report["words"]["differences"]),
        ("maths.differences", &report["maths"]["differences"]),
        ("code.differences", &report["code"]["differences"]),
        ("tables.differences", &report["tables"]["differences"]),
        (
            "quality.confidence.review",
            &report["quality"]["confidence"]["review"],
        ),
    ] {
        summary["counts"][key] = json!(arr_len(value));
    }
    summary["wordsCompared"] = report["words"]["compared"].clone();
    summary["maths"] = report["maths"].clone();
    summary["code"] = report["code"].clone();
    summary["tables"] = report["tables"].clone();
    const UNREAD_CAP: usize = 24;
    for kind in ["maths", "code", "tables"] {
        if let Some(part) = summary[kind].as_object_mut() {
            part.remove("differences");
            part.remove("verified");
            for (field, total_key) in [
                ("unread", "unreadTotal"),
                ("inlineUnread", "inlineUnreadTotal"),
            ] {
                if let Some(arr) = part.get_mut(field).and_then(Value::as_array_mut)
                    && arr.len() > UNREAD_CAP
                {
                    let total = arr.len();
                    arr.truncate(UNREAD_CAP);
                    part.insert(total_key.into(), json!(total));
                }
            }
        }
    }
    summary["placeholderLinks"] = report["placeholderLinks"].clone();
    if let Some(candidates) = report.get("pdfCandidates") {
        summary["pdfCandidates"] = candidates.clone();
    }
    summary["chapterReview"] = report["chapterReview"].clone();
    if let Some(chapters) = summary["chapterReview"].as_array_mut() {
        for chapter in chapters {
            chapter.as_object_mut().unwrap().remove("findings");
        }
    }
    if let Some(items) = report["reviewQueue"].as_array() {
        summary["reviewQueue"] = super::queue::page(items, 0);
        let mut priorities = [0usize; 4];
        for item in items {
            if let Some(idx) = ["P0", "P1", "P2", "P3"]
                .iter()
                .position(|p| item["priority"] == *p)
            {
                priorities[idx] += 1;
            }
        }
        summary["locationsByPriority"] =
            json!({"P0":priorities[0],"P1":priorities[1],"P2":priorities[2],"P3":priorities[3]});
    }
    summary
}

fn normalize_ref_key(kind: char, raw: &str) -> String {
    let upper = raw.to_ascii_uppercase();
    let stripped = upper
        .strip_prefix("F.")
        .or_else(|| upper.strip_prefix("T."))
        .or_else(|| upper.strip_prefix("E."))
        .or_else(|| upper.strip_prefix('F'))
        .or_else(|| upper.strip_prefix('T'))
        .or_else(|| upper.strip_prefix('E'))
        .unwrap_or(&upper);
    format!("{kind}{stripped}")
}

fn parse_caption_target_key(raw: &str, keyword: &str, kind: char) -> Option<String> {
    let mut trimmed = raw.trim_start_matches([' ', '\t', '>', '#']);
    let mut in_callout_title = false;
    if let Some(after_callout) = trimmed.strip_prefix("[!")
        && let Some(close) = after_callout.find(']')
    {
        trimmed = after_callout[close + 1..].trim_start();
        in_callout_title = true;
    }
    let s = trimmed.strip_prefix("**").unwrap_or(trimmed);
    let lower = s.to_ascii_lowercase();
    let after = lower.strip_prefix(keyword)?;
    let ws = after
        .bytes()
        .take_while(|b| matches!(b, b' ' | b'\t'))
        .count();
    if ws == 0 {
        return None;
    }
    let orig_rest = &s[keyword.len() + ws..];
    let num = read_fig_number(orig_rest)?;
    let tail = &orig_rest[num.len()..];
    if tail.starts_with("**")
        || tail.starts_with(':')
        || tail.starts_with(". ")
        || (in_callout_title && (tail.is_empty() || tail.starts_with([' ', '\t'])))
    {
        Some(normalize_ref_key(kind, num))
    } else {
        None
    }
}

const BOX_KINDS: [&str; 14] = [
    "theorem",
    "definition",
    "lemma",
    "proposition",
    "corollary",
    "example",
    "remark",
    "claim",
    "axiom",
    "conjecture",
    "assumption",
    "algorithm",
    "exercise",
    "problem",
];

fn parse_box_target_key(raw: &str) -> Option<String> {
    let mut s = raw.trim_start_matches([' ', '\t', '>']);
    if let Some((_, title)) = parse_atx_heading(s) {
        s = title;
        if super::layout::numbered_key(title).is_some() {
            s = title.split_once(char::is_whitespace)?.1.trim_start();
        }
    }
    if let Some(after_callout) = s.strip_prefix("[!")
        && let Some(close) = after_callout.find(']')
    {
        s = after_callout[close + 1..].trim_start();
    }
    s = s.strip_prefix("**").unwrap_or(s);
    let lower = s.to_ascii_lowercase();
    for kind in BOX_KINDS {
        if let Some(after) = lower.strip_prefix(kind) {
            let ws = after
                .bytes()
                .take_while(|b| matches!(b, b' ' | b'\t'))
                .count();
            if ws == 0 {
                continue;
            }
            let rest = &s[kind.len() + ws..];
            if let Some(num) = read_fig_number(rest) {
                return Some(format!(
                    "B:{}:{}",
                    kind.to_ascii_uppercase(),
                    num.to_ascii_uppercase()
                ));
            }
        }
    }
    None
}

fn scan_keyword_mentions(raw: &str, keyword: &str) -> Vec<String> {
    let lower = raw.to_ascii_lowercase();
    let mut found = Vec::new();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find(keyword) {
        let idx = pos + rel;
        let prev_ok = idx == 0 || !raw.as_bytes()[idx - 1].is_ascii_alphanumeric();
        let after = &raw[idx + keyword.len()..];
        let ws = after
            .bytes()
            .take_while(|b| matches!(b, b' ' | b'\t'))
            .count();
        if prev_ok
            && ws > 0
            && let Some(num) = read_fig_number(&after[ws..])
            && (keyword != "figure" || !super::external_figure_reference(&after[ws + num.len()..]))
        {
            found.push(num.to_owned());
        }
        pos = idx + keyword.len();
    }
    found
}

fn strip_inline_code(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_code = false;
    for ch in line.chars() {
        if ch == '`' {
            in_code = !in_code;
            out.push(' ');
        } else if in_code {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn audit_cross_refs(text: &str, in_range: &impl Fn(usize) -> bool) -> (Value, Vec<usize>) {
    let lines = iter_unfenced_lines(text);
    let mut fig_targets: BTreeSet<String> = BTreeSet::new();
    let mut table_targets: BTreeSet<String> = BTreeSet::new();
    let mut box_targets: BTreeSet<String> = BTreeSet::new();
    let mut eq_targets: BTreeSet<String> = BTreeSet::new();

    let mut fig_mentions: Vec<(usize, String, String)> = Vec::new();
    let mut table_mentions: Vec<(usize, String, String)> = Vec::new();
    let mut box_mentions: Vec<(usize, String, String)> = Vec::new();
    let mut eq_mentions: Vec<(usize, String, String)> = Vec::new();
    let mut abbrev_figs: Vec<Value> = Vec::new();
    let mut issue_lines: Vec<usize> = Vec::new();

    let mut in_display = false;
    let mut previous_image = None;
    for (line_no, raw) in &lines {
        if !raw.trim().is_empty() {
            if previous_image.is_some_and(|n| *line_no <= n + 2)
                && let Some(rest) = raw.trim().strip_prefix("Figure ")
                && let Some(num) = read_fig_number(rest)
                && rest[num.len()..].starts_with(' ')
                && rest[num.len()..]
                    .trim_start()
                    .starts_with(char::is_uppercase)
            {
                fig_targets.insert(normalize_ref_key('F', num));
            }
            previous_image = is_standalone_local_image(raw).then_some(*line_no);
        }
        if raw.contains("$$") && raw.matches("$$").count() % 2 == 1 {
            in_display = !in_display;
        }
        for tag in find_latex_command_args(raw, "\\tag")
            .into_iter()
            .chain(find_latex_command_args(raw, "\\tag*"))
        {
            eq_targets.insert(normalize_ref_key('E', &tag));
        }
        if in_display {
            continue;
        }
        if let Some(key) = parse_caption_target_key(raw, "figure", 'F') {
            fig_targets.insert(key);
            continue;
        }
        if let Some(key) = parse_caption_target_key(raw, "fig.", 'F') {
            fig_targets.insert(key);
        }
        if let Some(key) = parse_caption_target_key(raw, "table", 'T') {
            table_targets.insert(key);
            continue;
        }
        if let Some(key) = parse_box_target_key(raw) {
            box_targets.insert(key);
            continue;
        }

        let stripped_code = strip_inline_code(raw);
        let scan = stripped_code.as_str();
        // Skip figure labels quoted from an external paper inside a figure callout caption.
        let is_reproduced_caption = raw.trim_start().starts_with('>')
            && raw.contains("Reproduced from [")
            && raw.contains("**Figure ");
        if is_reproduced_caption || raw.starts_with("> **Reproduced caption**") {
            continue;
        }

        if in_range(*line_no) {
            let lower = scan.to_ascii_lowercase();
            let mut pos = 0;
            while let Some(rel) = lower[pos..].find("fig") {
                let idx = pos + rel;
                let prev_ok = idx == 0 || !scan.as_bytes()[idx - 1].is_ascii_alphanumeric();
                let after = &scan[idx + 3..];
                if prev_ok
                    && let Some(rest) = after.strip_prefix(". ").or_else(|| after.strip_prefix(' '))
                    && let Some(num) = read_fig_number(rest)
                {
                    let end = idx + 3 + (after.len() - rest.len()) + num.len();
                    if super::external_figure_reference(&scan[end..]) {
                        pos = end;
                        continue;
                    }
                    fig_mentions.push((
                        *line_no,
                        normalize_ref_key('F', num),
                        format!("Figure {num}"),
                    ));
                    abbrev_figs.push(json!({ "line": line_no, "text": &scan[idx..end] }));
                    issue_lines.push(*line_no);
                    pos = end;
                    continue;
                }
                pos = idx + 3;
            }
        }

        for num in scan_keyword_mentions(scan, "figure") {
            fig_mentions.push((
                *line_no,
                normalize_ref_key('F', &num),
                format!("Figure {num}"),
            ));
        }
        for num in scan_keyword_mentions(raw, "table") {
            table_mentions.push((
                *line_no,
                normalize_ref_key('T', &num),
                format!("Table {num}"),
            ));
        }
        for kind in BOX_KINDS {
            for num in scan_keyword_mentions(raw, kind) {
                let mut label_kind = kind.to_owned();
                if let Some(first) = label_kind.get_mut(0..1) {
                    first.make_ascii_uppercase();
                }
                box_mentions.push((
                    *line_no,
                    format!(
                        "B:{}:{}",
                        kind.to_ascii_uppercase(),
                        num.to_ascii_uppercase()
                    ),
                    format!("{label_kind} {num}"),
                ));
            }
        }

        let lower = raw.to_ascii_lowercase();
        for prefix in EQUATION_PREFIXES {
            let mut p = 0;
            while let Some(rel) = lower[p..].find(prefix) {
                let idx = p + rel;
                let prev_ok = idx == 0 || !raw.as_bytes()[idx - 1].is_ascii_alphanumeric();
                let start_num = idx + prefix.len();
                if prev_ok && let Some(close) = raw[start_num..].find(')') {
                    let num = raw[start_num..start_num + close].trim();
                    let is_eq_num = |s: &str| {
                        let s = s
                            .strip_suffix(|c: char| c.is_ascii_lowercase())
                            .unwrap_or(s);
                        let s = if s.len() >= 3
                            && s.as_bytes()[0].is_ascii_uppercase()
                            && s.as_bytes()[1] == b'.'
                        {
                            &s[2..]
                        } else {
                            s
                        };
                        !s.is_empty()
                            && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                            && s.bytes().any(|b| b.is_ascii_digit())
                    };
                    if is_eq_num(num) {
                        eq_mentions.push((
                            *line_no,
                            normalize_ref_key('E', num),
                            format!("Eq. ({num})"),
                        ));
                    }
                }
                p = start_num;
            }
        }
    }

    let broken_fig_refs: Vec<Value> = fig_mentions
        .into_iter()
        .filter(|(line, key, _)| {
            if !in_range(*line) || fig_targets.contains(key) {
                return false;
            }
            let stripped = key.trim_end_matches(|c: char| c.is_ascii_uppercase());
            stripped == key || !fig_targets.contains(stripped)
        })
        .map(|(line, _, figure)| {
            issue_lines.push(line);
            json!({ "line": line, "figure": figure })
        })
        .collect();

    let broken_table_refs: Vec<Value> = table_mentions
        .into_iter()
        .filter(|(line, key, _)| in_range(*line) && !table_targets.contains(key))
        .map(|(line, _, table)| {
            issue_lines.push(line);
            json!({ "line": line, "table": table })
        })
        .collect();

    let broken_box_refs: Vec<Value> = box_mentions
        .into_iter()
        .filter(|(line, key, _)| in_range(*line) && !box_targets.contains(key))
        .map(|(line, _, reference)| {
            issue_lines.push(line);
            json!({ "line": line, "reference": reference })
        })
        .collect();

    let broken_eq_mentions: Vec<Value> = eq_mentions
        .into_iter()
        .filter(|(line, key, _)| in_range(*line) && !eq_targets.contains(key))
        .map(|(line, _, mention)| {
            issue_lines.push(line);
            json!({ "line": line, "mention": mention })
        })
        .collect();

    (
        json!({
            "abbreviatedFigRefs": abbrev_figs,
            "brokenFigureRefs": broken_fig_refs,
            "brokenTableRefs": broken_table_refs,
            "brokenBoxRefs": broken_box_refs,
            "brokenEqMentions": broken_eq_mentions,
        }),
        issue_lines,
    )
}

fn count_table_columns(trimmed: &str) -> usize {
    let inner = trimmed
        .strip_prefix('|')
        .and_then(|s| s.strip_suffix('|'))
        .unwrap_or(trimmed);
    let mut cols = 1usize;
    let mut escaped = false;
    for ch in inner.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
        } else if ch == '|' {
            cols += 1;
        }
    }
    cols
}

fn find_hyphen_split(line: &str) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    for i in 1..chars.len().saturating_sub(2) {
        if chars[i] == '-'
            && chars[i - 1].is_ascii_lowercase()
            && chars[i + 1] == ' '
            && chars[i + 2].is_ascii_lowercase()
        {
            let mut start = i - 1;
            while start > 0 && chars[start - 1].is_ascii_alphabetic() {
                start -= 1;
            }
            let mut end = i + 2;
            while end + 1 < chars.len() && chars[end + 1].is_ascii_alphabetic() {
                end += 1;
            }
            let right: String = chars[i + 2..=end].iter().collect();
            if is_suspended_hyphen_follower(&right) {
                continue;
            }
            return Some(chars[start..=end].iter().collect());
        }
    }
    None
}

fn find_newline_hyphen_split(trimmed: &str, next_raw: &str) -> Option<String> {
    if !trimmed.ends_with('-') {
        return None;
    }
    if !trimmed
        .chars()
        .rev()
        .nth(1)
        .is_some_and(|c| c.is_ascii_lowercase())
    {
        return None;
    }
    let next_trimmed = next_raw.trim_start();
    if !next_trimmed
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase())
    {
        return None;
    }
    let left = trimmed
        .rsplit(|c: char| !c.is_ascii_alphabetic() && c != '-')
        .next()
        .unwrap_or(trimmed);
    let right = next_trimmed
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("");
    if right.is_empty() || is_suspended_hyphen_follower(right) {
        return None;
    }
    Some(format!("{left}\\n{right}"))
}

fn has_ocr_unicode_artifact(line: &str) -> Option<&'static str> {
    let mut in_code = false;
    for ch in line.chars() {
        if ch == '`' {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        if let Some((kind, _)) = stray_character(ch) {
            return Some(kind);
        }
    }
    None
}

// Paragraphs and nested subparts can separate top-level exercise numbers.
fn ordered_sibling(lines: &[(usize, &str)], idx: usize) -> bool {
    fn marker(line: &str) -> Option<usize> {
        let (num, _) = line.split_once(". ")?;
        num.parse().ok()
    }
    let Some(n) = marker(lines[idx].1) else {
        return false;
    };
    let sibling = |(_, line): &(usize, &str)| {
        let (_, body) = line.split_once(". ")?;
        // OCR can turn nested roman enumerations into "1. i. ...".
        let first = body.split_whitespace().next()?;
        if first.strip_suffix('.').is_some_and(|roman| {
            !roman.is_empty() && roman.chars().all(|c| matches!(c, 'i' | 'v' | 'x'))
        }) {
            return None;
        }
        marker(line)
    };
    let nearby = |row: &&(usize, &str)| parse_atx_heading(row.1).is_none();
    let left = lines[..idx]
        .iter()
        .rev()
        .take(60)
        .take_while(nearby)
        .find_map(sibling);
    let right = lines[idx + 1..]
        .iter()
        .take(60)
        .take_while(nearby)
        .find_map(sibling);
    left == n.checked_sub(1) || right == n.checked_add(1)
}

fn is_detached_footnote_line(trimmed: &str, prev: Option<&str>, next: Option<&str>) -> bool {
    // Superscript footnote prefix (`¹ `, `² `, `^1 `) or single isolated numbered note (`1. See ...` / `1 Note ...`)
    if trimmed.starts_with(['¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹']) {
        return true;
    }
    let digits = trimmed.bytes().take_while(u8::is_ascii_digit).count();
    if !(1..=2).contains(&digits) || trimmed.starts_with('0') {
        return false;
    }
    let after = &trimmed[digits..];
    let rest = if let Some(r) = after.strip_prefix(". ") {
        r
    } else if let Some(r) = after.strip_prefix(' ') {
        r
    } else {
        return false;
    };
    let lower = rest.to_ascii_lowercase();
    let footnote_lead = [
        "see ",
        "note ",
        "note that ",
        "here ",
        "for ",
        "in ",
        "we ",
        "http://",
        "https://",
        "recall ",
        "compare ",
        "cf.",
        "e.g.",
        "i.e.",
        "available at",
    ]
    .iter()
    .any(|p| lower.starts_with(p));
    if !footnote_lead {
        return false;
    }
    // Never flag normal ordered lists (`1. ...` followed by `2. ...` or preceded by a list item / colon).
    let prev_is_list_or_intro = prev.is_some_and(|p| {
        let pt = p.trim();
        pt.ends_with(':')
            || pt.starts_with("- ")
            || pt.starts_with("* ")
            || pt.chars().next().is_some_and(|c| c.is_ascii_digit())
    });
    let next_is_numbered = next.is_some_and(|n| {
        let nt = n.trim();
        let nd = nt.bytes().take_while(u8::is_ascii_digit).count();
        (1..=2).contains(&nd) && nt[nd..].starts_with(". ")
    });
    !prev_is_list_or_intro && !next_is_numbered
}

fn footnote_issues(text: &str, in_range: &impl Fn(usize) -> bool) -> Vec<Value> {
    let index = super::footnotes::index(text);
    let lines: Vec<_> = text.lines().collect();
    let mut issues = Vec::new();
    let mut report = |line: usize, key: &str, problem: &str| {
        if in_range(line) {
            issues.push(json!({"line":line,"label":key,"issue":problem}));
        }
    };
    for (key, note) in index.markdown {
        if note.definitions.is_empty() {
            for line in note.references {
                report(line, &key, "missing definition");
            }
            continue;
        }
        for (idx, line) in note.definitions.into_iter().enumerate() {
            if idx > 0 {
                report(line, &key, "duplicate definition");
            }
            if note.references.is_empty() {
                report(line, &key, "unused definition");
            }
            let body = lines[line - 1].split_once("]:").unwrap().1.trim();
            let end = lines[line..]
                .iter()
                .take_while(|l| l.starts_with("  ") || l.starts_with('\t'))
                .last()
                .map_or(body, |l| l.trim());
            if end.is_empty()
                || (body.split_whitespace().count() >= 6 && !super::footnotes::complete_body(end))
            {
                report(
                    line,
                    &key,
                    "check truncated definition or absorbed body text",
                );
            }
            if glued_link_tail(body).is_some() {
                report(line, &key, "check prose after footnote link");
            }
        }
    }
    for (key, markers) in index.superscripts {
        for m in markers {
            report(m.line, &key, "unconverted superscript note candidate");
        }
    }
    issues.sort_by_key(|v| v["line"].as_u64());
    issues
}

fn reading_order_issues(lines: &[(usize, &str)], in_range: &impl Fn(usize) -> bool) -> Vec<Value> {
    let content: Vec<_> = lines
        .iter()
        .copied()
        .filter(|(_, l)| !l.trim().is_empty())
        .collect();
    let mut issues = Vec::new();
    for (i, &(line, raw)) in content.iter().enumerate() {
        if !in_range(line) {
            continue;
        }
        let caption = is_box_caption(raw);
        let image = is_standalone_local_image(raw);
        let callout = raw.starts_with("> [!");
        if !caption && !image && !callout {
            continue;
        }
        let Some(&(prev, before)) = i.checked_sub(1).map(|j| &content[j]) else {
            continue;
        };
        let mut next = i + 1;
        if callout {
            while content.get(next).is_some_and(|(_, l)| l.starts_with('>')) {
                next += 1;
            }
        }
        if image
            && content
                .get(next)
                .is_some_and(|(_, l)| super::layout::margin_label(l))
        {
            next += 1;
        }
        let tail = if caption {
            raw.rsplit_once(".* ").map(|(_, tail)| tail)
        } else {
            None
        };
        let after = tail
            .or_else(|| content.get(next).map(|(_, l)| *l))
            .unwrap_or("");
        let before_body = before.strip_prefix("- ").unwrap_or(before);
        let after_body = after.strip_prefix("- ").unwrap_or(after);
        if callout
            && before.trim_end_matches('*').ends_with(':')
            && (raw.starts_with("> [!figure]") || raw.starts_with("> [!table]"))
            && (after.starts_with("$$")
                || is_table_row(after)
                || (list_item(after) && !(before.starts_with("- ") && after.starts_with("- ")))
                || is_box_caption(after))
        {
            issues.push(json!({"line":line,"prevLine":prev,"issue":"callout separates introduction from following block"}));
            continue;
        }
        if image && before.starts_with("> ") && before.ends_with(" and") && after.starts_with('$') {
            issues.push(json!({"line":line,"prevLine":prev,"issue":"possible callout continuation outside box"}));
            continue;
        }
        let continuation = after_body.starts_with(char::is_lowercase)
            || after_body.starts_with('(')
            || after_body.starts_with("Figure ") && before_body.ends_with(" See");
        if continuation
            && (tail.is_some()
                || is_mid_sentence_page_break(before_body)
                || image && next > i + 1 && !before_body.ends_with(['.', '!', '?', ':'])
                || before_body.ends_with("$$") && after_body.starts_with("where "))
        {
            issues.push(json!({"line":line,"prevLine":prev,"continuation":truncate_snippet(after,90),
                "issue":if tail.is_some() {"prose attached to box caption"} else {"possible sentence interrupted by block"}}));
        }
    }
    issues
}

// Flag only for source review. A table can contain intentional side-by-side examples.
fn split_code_table(rows: &[(usize, &str)]) -> bool {
    let mut hits = 0;
    for (offset, &(line, raw)) in rows.iter().enumerate() {
        let row = raw.trim().trim_start_matches('>').trim_start();
        if line != rows[0].0 + offset || !is_table_row(row) {
            break;
        }
        let mut cells = row.trim_matches('|').split('|').map(str::trim);
        let Some(first) = cells.next().filter(|s| s.starts_with('`')) else {
            continue;
        };
        let left = first.trim_end_matches("<br>").trim_matches('`').trim_end();
        if !left.is_empty()
            && cells.any(|cell| {
                cell.starts_with('`')
                    && if left.ends_with(';') {
                        cell.starts_with("`//") && row.matches('|').count() >= 4
                    } else {
                        !left.ends_with(['{', '}']) && (cell.contains(";`") || cell.contains("{`"))
                    }
            })
        {
            hits += 1;
            if hits == 2 {
                return true;
            }
        }
    }
    false
}

fn audit_structure(
    text: &str,
    in_range: &impl Fn(usize) -> bool,
    source: Option<&super::notation::Source>,
) -> (Value, Vec<usize>) {
    let lines = iter_unfenced_lines(text);
    let mut skipped_headings: Vec<Value> = Vec::new();
    let mut outside_tables = Vec::new();
    let mut split_listings = Vec::new();
    let mut in_table_callout = false;
    let mut malformed_tables: Vec<Value> = Vec::new();
    let mut hyphen_splits: Vec<Value> = Vec::new();
    let mut unicode_artifacts: Vec<Value> = Vec::new();
    let mut detached_footnotes: Vec<Value> = Vec::new();
    let protected_headers = super::hard_break_labels(text);
    let mut header_counts: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut issue_lines: Vec<usize> = Vec::new();

    let mut last_heading_level: Option<usize> = None;
    let mut table_cols: Option<usize> = None;
    let mut in_display_math = false;

    for idx in 0..lines.len() {
        let (line_no, raw) = lines[idx];
        let trimmed = raw.trim();

        let quoted = trimmed.strip_prefix('>').map(str::trim_start);
        let body = quoted.unwrap_or(trimmed);
        if quoted.is_none() || body.starts_with("[!") {
            in_table_callout = quoted.is_some()
                && (starts_callout(body, "[!table]") || starts_callout(body, "[!figure]"));
        }

        if trimmed.contains("$$") {
            if trimmed.matches("$$").count() % 2 == 1 {
                in_display_math = !in_display_math;
            }
            table_cols = None;
            continue;
        }
        if in_display_math {
            continue;
        }

        if let Some((level, heading_text)) = parse_atx_heading(raw) {
            if let Some(prev) = last_heading_level
                && level > prev + 1
                && in_range(line_no)
            {
                skipped_headings.push(json!({
                    "line": line_no,
                    "from": prev,
                    "to": level,
                    "text": truncate_snippet(heading_text, 80),
                }));
                issue_lines.push(line_no);
            }
            last_heading_level = Some(level);
            table_cols = None;
            continue;
        }

        if is_table_row(body) {
            let cols = count_table_columns(body);
            if let Some(expected) = table_cols {
                if cols != expected && in_range(line_no) {
                    malformed_tables.push(json!({
                        "line": line_no,
                        "expected": expected,
                        "actual": cols,
                    }));
                    issue_lines.push(line_no);
                }
            } else {
                if in_range(line_no) && split_code_table(&lines[idx..]) {
                    split_listings.push(json!({"line": line_no, "message": "Possible listing split across table cells. Verify row order and tokens against the source."}));
                    issue_lines.push(line_no);
                } else if !in_table_callout
                    && in_range(line_no)
                    && !source
                        .is_some_and(|s| s.printed().tables().is_unnumbered_table(&lines, idx))
                {
                    outside_tables.push(line_no);
                }
                table_cols = Some(cols);
            }
            continue;
        } else {
            table_cols = None;
        }

        if in_range(line_no) && !trimmed.starts_with("$$") {
            if let Some(snippet) = find_hyphen_split(trimmed) {
                hyphen_splits.push(json!({ "line": line_no, "snippet": snippet }));
                issue_lines.push(line_no);
            } else if let Some((next_line, next_raw)) = lines.get(idx + 1)
                && *next_line == line_no + 1
                && let Some(snippet) = find_newline_hyphen_split(trimmed, next_raw)
            {
                hyphen_splits.push(json!({ "line": line_no, "snippet": snippet }));
                issue_lines.push(line_no);
            }
        }

        if in_range(line_no)
            && let Some(kind) = has_ocr_unicode_artifact(raw)
        {
            unicode_artifacts.push(json!({ "line": line_no, "kind": kind }));
            issue_lines.push(line_no);
        }

        if in_range(line_no) {
            let prev = idx
                .checked_sub(1)
                .and_then(|j| lines[..=j].iter().rev().find(|(_, l)| !l.trim().is_empty()))
                .map(|(_, l)| *l);
            let next = lines
                .get(idx + 1..)
                .and_then(|s| s.iter().find(|(_, l)| !l.trim().is_empty()))
                .map(|(_, l)| *l);
            if is_detached_footnote_line(trimmed, prev, next) && !ordered_sibling(&lines, idx) {
                detached_footnotes.push(json!({
                    "line": line_no,
                    "snippet": truncate_snippet(trimmed, 80),
                }));
                issue_lines.push(line_no);
            }
        }

        if is_running_header_candidate(trimmed) && !protected_headers.contains(trimmed) {
            header_counts
                .entry(trimmed.to_owned())
                .or_default()
                .push(line_no);
        }
    }

    let repeated_headers: Vec<Value> = header_counts
        .into_iter()
        .filter(|(_, lines)| lines.len() >= 3 && lines.iter().any(|&l| in_range(l)))
        .map(|(text, lines)| {
            let count = lines.len();
            if let Some(&first) = lines.first() {
                issue_lines.push(first);
            }
            let sample: Vec<usize> = lines.into_iter().take(MAX_HEADER_LINES).collect();
            json!({ "text": text, "count": count, "lines": sample })
        })
        .collect();

    let (lint_issues, lint_lines) = audit_md_lint(text, in_range);
    issue_lines.extend(lint_lines);

    let footnotes = footnote_issues(text, in_range);
    let caption_issues = super::fidelity::captions(&lines, in_range);
    issue_lines.extend(
        caption_issues
            .iter()
            .filter_map(|v| v["line"].as_u64().map(|n| n as usize)),
    );
    let reading_order = reading_order_issues(&lines, in_range);
    issue_lines.extend(
        footnotes
            .iter()
            .chain(&reading_order)
            .filter_map(|v| v["line"].as_u64().map(|n| n as usize)),
    );
    let (extra, extra_lines) = audit_extra_structure(text, in_range);
    issue_lines.extend(extra_lines);

    (
        json!({
            "skippedHeadings": skipped_headings,
            "splitCodeTables": split_listings,
            "outsideTableCalloutLines": outside_tables,
            "malformedTables": malformed_tables,
            "hyphenSplits": hyphen_splits,
            "unicodeArtifacts": unicode_artifacts,
            "footnoteIssues": footnotes,
            "readingOrder": reading_order,
            "captionIssues": caption_issues,
            "detachedFootnotes": detached_footnotes,
            "repeatedHeaders": repeated_headers,
            "lintIssues": lint_issues,
            "untaggedCodeBlocks": extra.untagged_code_blocks,
            "untaggedCodeBlockCount": extra.untagged_count,
            "htmlTables": extra.html_tables,
            "brokenCitations": extra.broken_citations,
            "headingStyleBoxes": extra.heading_style_boxes,
            "missingDotFigRefs": extra.missing_dot_fig_refs,
            "inlineSupFootnotes": extra.inline_sup_footnotes,
            "gluedSupFootnoteProse": extra.glued_sup_footnote_prose,
            "midSentencePageBreaks": extra.mid_sentence_page_breaks,
        }),
        issue_lines,
    )
}

struct ExtraStructure {
    untagged_code_blocks: Vec<Value>,
    untagged_count: usize,
    html_tables: Vec<Value>,
    broken_citations: Vec<Value>,
    heading_style_boxes: Vec<Value>,
    missing_dot_fig_refs: Vec<Value>,
    inline_sup_footnotes: Value,
    glued_sup_footnote_prose: Vec<Value>,
    mid_sentence_page_breaks: Vec<Value>,
}

fn find_glued_sup_footnote_prose(trimmed: &str) -> Option<String> {
    let after_open = trimmed.strip_prefix("<sup>")?;
    let (_, body) = after_open.split_once("</sup>")?;
    let body = body.trim_start();
    glued_link_tail(body)
}

fn glued_link_tail(body: &str) -> Option<String> {
    // Pattern 1: `<https://...> lowercase continuation`
    if let Some(after_http) = body
        .strip_prefix("<http://")
        .or_else(|| body.strip_prefix("<https://"))
        && let Some((_, tail)) = after_http.split_once('>')
        && let Some(rest) = tail.strip_prefix(' ')
        && rest
            .trim_start()
            .chars()
            .next()
            .is_some_and(char::is_lowercase)
    {
        return Some(truncate_snippet(rest.trim_start(), 80));
    }
    // Pattern 2: `[label](https://...) lowercase continuation` (skip normal short footnotes like `for a guide`)
    if let Some(idx) = body.find("](http")
        && let Some((_, tail)) = body[idx + 2..].split_once(')')
        && let Some(rest) = tail.strip_prefix(' ')
    {
        let clean = rest.trim_start();
        let word_count = clean.split_whitespace().count();
        if word_count >= 6 && clean.chars().next().is_some_and(char::is_lowercase) {
            return Some(truncate_snippet(clean, 80));
        }
    }
    None
}

fn is_mid_sentence_page_break(prev: &str) -> bool {
    let mut pt = prev.trim();
    while pt.ends_with(']')
        && let Some((left, id)) = pt[..pt.len() - 1].rsplit_once("[^")
    {
        if id.contains(char::is_whitespace) || id.contains(']') {
            break;
        }
        pt = left.trim_end();
    }
    if super::source_review::algorithm_title(pt).is_some() {
        return false;
    }
    if pt.is_empty()
        || pt.starts_with('#')
        || pt.starts_with('>')
        || pt.starts_with("$$")
        || pt.starts_with("![")
        || pt.starts_with("```")
        || pt.starts_with("<sup>")
        || pt.starts_with("---")
        || pt.contains(": ") && pt.split(':').next().is_some_and(|k| !k.contains(' '))
    {
        return false;
    }
    !pt.ends_with(['.', '!', '?', ':', '"', '”', '*', ')', '>'])
        && !pt.ends_with("$$")
        && !pt.ends_with("</sup>")
}

fn is_heading_style_box(heading_text: &str) -> bool {
    let clean = heading_text
        .trim()
        .trim_start_matches('*')
        .to_ascii_lowercase();
    for prefix in [
        "box ",
        "figure ",
        "table ",
        "definition ",
        "theorem ",
        "lemma ",
    ] {
        if clean.starts_with(prefix) && clean.chars().any(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
}

fn scan_untagged_code_blocks(
    text: &str,
    in_range: &impl Fn(usize) -> bool,
) -> (Vec<Value>, Vec<usize>) {
    let mut out = Vec::new();
    let mut lines_hit = Vec::new();
    let raw_lines: Vec<&str> = text.lines().collect();
    let session = super::notebook::is_python_session(&raw_lines);
    for block in fenced_blocks(&raw_lines) {
        let open_line = block.open + 1;
        let end = block.close.unwrap_or(raw_lines.len());
        let body = &raw_lines[open_line..end];
        if !block.info.is_empty()
            || !in_range(open_line)
            || block.close.is_some() && super::source_review::pseudocode(body)
        {
            continue;
        }
        lines_hit.push(open_line);
        let first_line = body
            .iter()
            .map(|s| s.trim())
            .find(|s| !s.is_empty())
            .unwrap_or("");
        let suggested =
            super::notebook::language(&body.join("\n"), session, &raw_lines, block.open, end)
                .or_else(|| {
                    (first_line.starts_with("http://") || first_line.starts_with("https://"))
                        .then_some("url")
                });
        out.push(json!({
            "line": open_line,
            "suggestedLanguage": suggested,
            "snippet": truncate_snippet(first_line, 80),
        }));
    }
    (out, lines_hit)
}

fn audit_extra_structure(
    text: &str,
    in_range: &impl Fn(usize) -> bool,
) -> (ExtraStructure, Vec<usize>) {
    let lines = iter_unfenced_lines(text);
    let check_fig_dots = lines.iter().any(|(_, raw)| has_dotted_figure_f(raw));
    let (untagged_code_blocks, mut issue_lines) = scan_untagged_code_blocks(text, in_range);
    let untagged_count = issue_lines.len();
    let mut html_tables = Vec::new();
    let mut broken_citations = Vec::new();
    let mut heading_style_boxes = Vec::new();
    let mut missing_dot_fig_refs = Vec::new();
    let mut sup_fn_count = 0usize;
    let mut sup_fn_samples = Vec::new();
    let mut glued_sup_footnote_prose = Vec::new();
    let mut mid_sentence_page_breaks = Vec::new();

    for idx in 0..lines.len() {
        let (line_no, raw) = lines[idx];
        let trimmed = raw.trim();
        if !in_range(line_no) {
            continue;
        }
        if trimmed
            .match_indices('<')
            .any(|(i, _)| super::tables::opening(&trimmed[i..]))
        {
            let trailing = raw
                .rsplit("</table>")
                .next()
                .filter(|s| raw.contains("</table>") && !s.trim().is_empty())
                .map(|s| truncate_snippet(s, 60));
            html_tables.push(json!({ "line": line_no, "trailingText": trailing }));
            issue_lines.push(line_no);
        }
        if trimmed.starts_with("](#)") {
            let prev = idx
                .checked_sub(1)
                .and_then(|j| lines[..=j].iter().rev().find(|(_, l)| !l.trim().is_empty()))
                .map(|(_, l)| l.trim());
            if prev == Some("$$") {
                broken_citations.push(json!({
                    "line": line_no,
                    "snippet": truncate_snippet(trimmed, 80),
                }));
                issue_lines.push(line_no);
            }
        }
        if let Some((_, heading_text)) = parse_atx_heading(raw)
            && is_heading_style_box(heading_text)
        {
            heading_style_boxes.push(json!({
                "line": line_no,
                "text": truncate_snippet(heading_text, 80),
            }));
            issue_lines.push(line_no);
        }
        if check_fig_dots && let Some(found) = undotted_figures_f(raw).next() {
            missing_dot_fig_refs.push(json!({ "line": line_no, "text": &raw[found] }));
            issue_lines.push(line_no);
        }
        if trimmed == "---"
            && let Some((next_line, next_raw)) = lines
                .get(idx + 1..)
                .and_then(|s| s.iter().find(|(_, l)| !l.trim().is_empty()))
            && *next_line <= line_no + 3
            && next_raw.trim().starts_with("<sup>")
        {
            sup_fn_count += 1;
            if sup_fn_samples.len() < 10 {
                sup_fn_samples.push(*next_line);
            }
        }
        if let Some(snippet) = find_glued_sup_footnote_prose(trimmed) {
            glued_sup_footnote_prose.push(json!({ "line": line_no, "snippet": snippet }));
            issue_lines.push(line_no);
        }
        if trimmed == "---"
            && line_no > 5
            && let Some((prev_line, prev_raw)) = idx
                .checked_sub(1)
                .and_then(|j| lines[..=j].iter().rev().find(|(_, l)| !l.trim().is_empty()))
            && is_mid_sentence_page_break(prev_raw)
            && !lines[idx + 1..]
                .iter()
                .find(|(_, s)| !s.trim().is_empty())
                .is_some_and(|(_, s)| {
                    parse_atx_heading(s).is_some()
                        && (prev_raw.contains("//") || prev_raw.contains("**until**"))
                })
        {
            mid_sentence_page_breaks.push(json!({
                "line": line_no,
                "prevLine": prev_line,
                "prevTail": truncate_snippet(prev_raw, 80),
            }));
            issue_lines.push(line_no);
        }
    }

    (
        ExtraStructure {
            untagged_code_blocks,
            untagged_count,
            html_tables,
            broken_citations,
            heading_style_boxes,
            missing_dot_fig_refs,
            inline_sup_footnotes: json!({
                "count": sup_fn_count,
                "sampleLines": sup_fn_samples,
            }),
            glued_sup_footnote_prose,
            mid_sentence_page_breaks,
        },
        issue_lines,
    )
}

/// Compare the PDF outline's heading hierarchy (`#`, `##`, `###`) against the note's headings.
pub(super) fn audit_pdf_outline(
    text: &str,
    entries: &[crate::pdf_kit::PdfOutlineEntry],
    in_range: &impl Fn(usize) -> bool,
) -> (Value, Vec<usize>) {
    let mut numbered = BTreeMap::new();
    let mut md_headings: BTreeMap<String, Vec<(usize, usize)>> = BTreeMap::new();
    for (line_no, raw) in iter_unfenced_lines(text) {
        if let Some((level, title)) = parse_atx_heading(raw) {
            if let Some(id) = super::layout::numbered_key(title) {
                numbered.entry(id).or_insert((line_no, level));
            }
            for key in super::layout::outline_keys(title) {
                if !key.is_empty() {
                    md_headings.entry(key).or_default().push((line_no, level));
                }
            }
        }
    }

    let mut missing: Vec<Value> = Vec::new();
    let mut mismatches: Vec<Value> = Vec::new();
    let mut issue_lines: Vec<usize> = Vec::new();

    let mut last_anchor = 0;
    for entry in entries {
        let key = normalize_heading_key(&entry.text);
        if key.is_empty() {
            continue;
        }
        let expected_level = entry.level.clamp(1, 6);
        match md_headings.get(&key) {
            None => {
                missing.push(json!({
                    "expectedLevel": expected_level,
                    "text": truncate_snippet(&entry.text, 80),
                    "page": entry.page,
                }));
            }
            Some(found) => {
                let exact = super::layout::numbered_key(&entry.text).and_then(|k| numbered.get(&k));
                // Prefer occurrences after the preceding bookmark when titles repeat.
                let start = found.partition_point(|&(line, _)| line <= last_anchor);
                let candidates = if start < found.len() {
                    &found[start..]
                } else {
                    found
                };
                let &(line, md_level) = exact
                    .or_else(|| {
                        candidates
                            .iter()
                            .find(|(_, level)| *level == expected_level)
                    })
                    .unwrap_or(&candidates[0]);
                last_anchor = line;
                if md_level != expected_level && in_range(line) {
                    mismatches.push(json!({
                        "line": line,
                        "mdLevel": md_level,
                        "expectedLevel": expected_level,
                        "text": truncate_snippet(&entry.text, 80),
                        "page": entry.page,
                    }));
                    issue_lines.push(line);
                }
            }
        }
    }

    (
        json!({
            "totalBookmarks": entries.len(),
            "missingInNote": missing,
            "levelMismatches": mismatches,
        }),
        issue_lines,
    )
}

/// Check Orchid's Markdown lint rules, near those of `editor/format.ts` (which also spaces
/// numbered lists):
/// blank lines around top-level ATX headings, `$$` math blocks, fenced code blocks,
/// standalone local images; no multiple consecutive blank lines; space after `#`; no leading blanks.
fn audit_md_lint(text: &str, in_range: &impl Fn(usize) -> bool) -> (Vec<Value>, Vec<usize>) {
    let raw_lines: Vec<&str> = text.lines().collect();
    let mut issues: Vec<Value> = Vec::new();
    let mut issue_lines: Vec<usize> = Vec::new();
    let mut push = |line: usize, rule: &str| {
        if in_range(line) {
            issues.push(json!({ "line": line, "rule": rule }));
            issue_lines.push(line);
        }
    };

    let mut fence = FenceState::default();
    let mut top_level_fence = false;
    let mut in_display = false;
    let mut blank_run = 0usize;
    let start_idx = front_matter_end(&raw_lines);

    if let Some(&first_body) = raw_lines.get(start_idx)
        && first_body.trim().is_empty()
    {
        push(start_idx + 1, "leading blank line at start of note");
    }

    for (idx, &raw) in raw_lines.iter().enumerate().skip(start_idx) {
        let line_no = idx + 1;
        let trimmed = raw.trim();

        let fence_line = fence.step(raw);
        if let FenceLine::Inside | FenceLine::Close = fence_line {
            if matches!(fence_line, FenceLine::Close)
                && top_level_fence
                && raw_lines.get(idx + 1).is_some_and(|l| !l.trim().is_empty())
            {
                push(line_no, "missing blank line after fenced code block");
            }
            continue;
        }

        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run == 2 {
                push(line_no, "multiple consecutive blank lines");
            }
            continue;
        }
        let prev_nonblank = idx > start_idx && !raw_lines[idx - 1].trim().is_empty();
        let next_nonblank = raw_lines.get(idx + 1).is_some_and(|l| !l.trim().is_empty());
        let top_level = !raw.starts_with([' ', '\t', '>']);
        blank_run = 0;

        if fence_line.is_fenced() {
            if prev_nonblank && top_level {
                push(line_no, "missing blank line before fenced code block");
            }
            top_level_fence = top_level;
            continue;
        }

        if trimmed == "$$"
            || (trimmed.starts_with("$$") && trimmed.ends_with("$$") && trimmed.len() >= 4)
        {
            if trimmed.len() >= 4 {
                if top_level && prev_nonblank {
                    push(line_no, "missing blank line before display math block");
                }
                if top_level && next_nonblank {
                    push(line_no, "missing blank line after display math block");
                }
            } else if !in_display {
                in_display = true;
                if prev_nonblank && top_level {
                    push(line_no, "missing blank line before display math block");
                }
            } else {
                in_display = false;
                if next_nonblank && top_level {
                    push(line_no, "missing blank line after display math block");
                }
            }
            continue;
        }
        if in_display {
            continue;
        }

        // Missing space after `#` in heading (e.g. `##Introduction`), ignoring tags like `#tag`
        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if (2..=6).contains(&hashes)
            && trimmed
                .as_bytes()
                .get(hashes)
                .is_some_and(|b| !b.is_ascii_whitespace() && *b != b'#')
        {
            push(line_no, "missing space after heading `#`");
            continue;
        }

        if parse_atx_heading(raw).is_some() && !raw.starts_with([' ', '\t', '>']) {
            if prev_nonblank {
                push(line_no, "missing blank line before heading");
            }
            if next_nonblank {
                push(line_no, "missing blank line after heading");
            }
            continue;
        }

        if is_standalone_local_image(trimmed) && !raw.starts_with([' ', '\t', '>']) {
            if prev_nonblank {
                push(line_no, "missing blank line before image");
            }
            if next_nonblank {
                push(line_no, "missing blank line after image");
            }
        }
    }

    (issues, issue_lines)
}

pub(super) fn chapter_review(audit: &Value, quality: &Value) -> Vec<Value> {
    let mut chapters =
        vec![json!({"title":"Front matter","line":1,"structural":0,"quality":0,"findings":[]})];
    let mut scope = super::footnotes::ChapterScope::default();
    for section in audit["chapters"].as_array().into_iter().flatten() {
        let title = section["title"].as_str().unwrap_or_default();
        if scope.starts(
            section["level"].as_u64().unwrap_or_default() as usize,
            title,
        ) {
            chapters.push(json!({"title":section["title"],"line":section["line"],"structural":0,"quality":0,"findings":[]}));
        }
        let ch = chapters.last_mut().unwrap();
        ch["structural"] = json!(
            ch["structural"].as_u64().unwrap()
                + section["totalIssues"].as_u64().unwrap_or_default()
        );
    }
    for list in [
        &quality["native"]["review"],
        &quality["issues"],
        &quality["math"]["errors"],
        &audit["words"]["differences"],
        &audit["maths"]["differences"],
        &audit["code"]["differences"],
        &audit["tables"]["differences"],
    ] {
        for finding in list.as_array().into_iter().flatten() {
            let (line, message) = if finding.is_array() {
                (&finding[0], &finding[1])
            } else {
                (&finding["line"], &finding["message"])
            };
            let Some(n) = line.as_u64() else { continue };
            let idx = chapters
                .partition_point(|c| c["line"].as_u64().unwrap() <= n)
                .saturating_sub(1);
            let ch = &mut chapters[idx];
            ch["quality"] = json!(ch["quality"].as_u64().unwrap() + 1);
            ch["findings"]
                .as_array_mut()
                .unwrap()
                .push(json!([n, message]));
        }
    }
    if chapters.len() > 1 && chapters[1]["line"] == 1 {
        chapters.remove(0);
    }
    for i in 0..chapters.len() {
        let end = chapters.get(i + 1).map_or_else(
            || audit["totalLines"].clone(),
            |next| json!(next["line"].as_u64().unwrap() - 1),
        );
        chapters[i]["endLine"] = end;
    }
    chapters
}
