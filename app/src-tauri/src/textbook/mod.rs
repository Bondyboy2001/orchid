//! Native Rust helper for the `/textbook` skill:
//! - `audit`: read-only structural, math, attachment, PDF-snippet & cross-ref auditor
//! - `fix`: deterministic mechanical auto-fixer

mod audit;
mod beside;
mod cell_quality;
mod cells;
mod continuations;
mod evidence;
mod fidelity;
pub(crate) mod figures;
mod fix;
mod footnotes;
mod guard;
mod layout;
mod listing;
pub(crate) mod manual;
mod markdown;
mod notation;
mod notebook;
mod outputs;
mod pdf_native;
mod printed;
mod quality;
mod queue;
mod recovery;
mod review;
pub(crate) mod snapshot;
mod source_review;
mod symbols;
mod tables;
mod words;

use std::path::{Path, PathBuf};

use orchid_core::HIDDEN_PDF;
use serde_json::{Value, json};

use audit::audit_markdown_range;
use audit::summarize_audit_report;
pub use fix::FixOptions;
#[cfg(test)]
use fix::fix_markdown_with_context;
#[cfg(test)]
use fix::{fix_markdown, fix_markdown_with_outline};
use markdown::*;
use printed::PdfText;

fn validate_rel_path(rel: &str) -> Option<&str> {
    let trimmed = rel.trim_end_matches('/');
    let bad = trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed
            .split('/')
            .any(|c| c.is_empty() || c == "." || c == "..");
    if bad { None } else { Some(trimmed) }
}

/// Whether `rel` is a PDF stored inside a hidden `.pdf` folder in the vault
/// (e.g. `Books/.pdf/Book.pdf`), with no other dot-prefixed segments.
fn is_hidden_pdf_path(rel: &str) -> bool {
    let Some(clean) = validate_rel_path(rel) else {
        return false;
    };
    if !orchid_core::is_pdf(clean) {
        return false;
    }
    let parts: Vec<&str> = clean.split('/').collect();
    let mut has_hidden_pdf_dir = false;
    for (i, part) in parts.iter().enumerate() {
        if part.starts_with('.') {
            if i + 1 < parts.len() && *part == HIDDEN_PDF {
                has_hidden_pdf_dir = true;
            } else {
                return false;
            }
        }
    }
    has_hidden_pdf_dir
}

/// Resolve a vault-relative PDF path on disk, allowing normal indexed vault PDFs
/// as well as PDFs stored in hidden `.pdf/` folders (e.g. `Books/.pdf/Book.pdf`)
/// while rejecting symlink escapes and any other dot-paths.
pub fn resolve_vault_pdf(vault: &orchid_core::Vault, rel: &str) -> Result<PathBuf, String> {
    if let Ok(file) = vault.disk_file(rel) {
        return Ok(file);
    }
    if !is_hidden_pdf_path(rel) {
        return Err(format!("“{rel}” couldn't be read"));
    }
    let clean = validate_rel_path(rel).ok_or_else(|| format!("“{rel}” couldn't be read"))?;
    let root = vault
        .root()
        .canonicalize()
        .map_err(|_| format!("“{rel}” couldn't be read"))?;
    let mut current = root.clone();
    for comp in clean.split('/') {
        let next = current.join(comp);
        let meta =
            std::fs::symlink_metadata(&next).map_err(|_| format!("“{rel}” couldn't be read"))?;
        if meta.file_type().is_symlink() {
            return Err(format!("“{rel}” couldn't be read"));
        }
        current = next;
    }
    let canon = current
        .canonicalize()
        .map_err(|_| format!("“{rel}” couldn't be read"))?;
    if !canon.starts_with(&root) || !canon.is_file() {
        return Err(format!("“{rel}” couldn't be read"));
    }
    Ok(canon)
}

/// Public entrypoint: run a read-only audit on a converted Markdown note inside the vault.
/// Auto-discovers a sibling `<stem>.pdf` (or uses `pdf_path`) for inline PDF ground-truth
/// verification snippets, and optionally filters reported issues to `from_line..=to_line`.
#[cfg(test)]
fn audit_note(
    vault_root: &Path,
    rel_path: &str,
    from_line: Option<usize>,
    to_line: Option<usize>,
    pdf_path: Option<&str>,
) -> Result<Value, String> {
    audit_note_with_text(vault_root, rel_path, None, from_line, to_line, pdf_path)
}

fn audit_note_with_text(
    vault_root: &Path,
    rel_path: &str,
    preloaded_text: Option<&str>,
    from_line: Option<usize>,
    to_line: Option<usize>,
    pdf_path: Option<&str>,
) -> Result<Value, String> {
    let (root, note) = resolve_vault_note(vault_root, rel_path)?;
    let owned;
    let text = match preloaded_text {
        Some(t) => t,
        None => {
            owned = std::fs::read_to_string(&note)
                .map_err(|e| format!("Could not read “{rel_path}”: {e}"))?;
            &owned
        }
    };
    guard::require_book(text)?;
    let (pdf_file, pdf_info) = discover_companion_pdf(&root, &note, pdf_path);
    let pdf_candidates = if pdf_info.is_null() {
        list_hidden_pdf_candidates(&root, &note)
    } else {
        Vec::new()
    };
    let full = from_line.is_none() && to_line.is_none();
    let words = pdf_file.clone().filter(|_| full).map(|pdf| {
        let text = text.to_owned();
        std::thread::spawn(move || {
            words::check_twice(&text, &words::WordIndex::cached(&pdf), || {
                words::WordIndex::cached_layout(&pdf)
            })
        })
    });
    let maths = pdf_file
        .clone()
        .filter(|_| full && text.contains('$'))
        .map(|pdf| {
            let text = text.to_owned();
            std::thread::spawn(move || {
                notation::Source::glyphs(&pdf).map(|g| symbols::check(&text, &g))
            })
        });
    let code = pdf_file
        .clone()
        .filter(|_| full && text.contains('`'))
        .map(|pdf| {
            let text = text.to_owned();
            std::thread::spawn(move || {
                notation::Source::code(&pdf).map(|c| listing::check(&text, &c))
            })
        });
    let scanned = pdf_file
        .as_deref()
        .filter(|_| full)
        .map_or_else(Vec::new, notation::Source::scanned);
    let source = pdf_file.as_deref().map(|path| {
        if full {
            quality::warm_workers();
        }
        let source = notation::Source::for_audit(path, text);
        if full {
            source.printed();
        }
        source
    });
    let mut report = audit::with_source(
        text,
        note.parent(),
        note.file_stem().and_then(|s| s.to_str()),
        source.as_deref(),
        from_line,
        to_line,
    );
    if full {
        let blank = PdfText::default();
        let pdf = source.as_deref().map_or(&blank, notation::Source::printed);
        report["quality"] = quality::inspect(text, pdf, &FixOptions::default()).1;
        report["words"] = words.and_then(|w| w.join().ok()).unwrap_or_default();
        report["maths"] = maths
            .and_then(|m| m.join().ok())
            .flatten()
            .unwrap_or_default();
        report["code"] = code
            .and_then(|c| c.join().ok())
            .flatten()
            .unwrap_or_default();
        report["tables"] = cells::check(text, pdf.text());
        disclose_scans(&mut report, &scanned);
        if report["code"].is_object() {
            // The comparison with the PDF's own glyphs covers every line this one guesses at.
            // Nor does code need to parse once every line of it is what the book prints.
            let verified: Vec<(u64, u64)> = report["code"]["verified"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|r| Some((r[0].as_u64()?, r[1].as_u64()?)))
                .collect();
            if let Some(rows) = report["quality"]["native"]["review"].as_array_mut() {
                rows.retain(|row| {
                    let message = row["message"].as_str().unwrap_or_default();
                    let line = row["line"].as_u64().unwrap_or(0);
                    !message.starts_with(continuations::LISTING_DIFFERS)
                        && !(message.ends_with(review::SYNTAX_DOUBT)
                            && verified.iter().any(|&(a, b)| (a..=b).contains(&line)))
                });
            }
            report["quality"]["confidence"]["review"] =
                report["quality"]["native"]["review"].clone();
        }
        let mut items = queue::build(text, &report, &report["quality"]);
        queue::locate(&mut items, text, pdf.text());
        report["reviewQueue"] = Value::Array(items);
        report["chapterReview"] = json!(audit::chapter_review(&report, &report["quality"]));
    }
    if let Some(obj) = report.as_object_mut() {
        let mut pdf_info = pdf_info;
        if !scanned.is_empty() {
            pdf_info["scannedPages"] = json!(ranges(&scanned));
        }
        obj.insert("pdf".into(), pdf_info);
        if !pdf_candidates.is_empty() {
            obj.insert("pdfCandidates".into(), json!(pdf_candidates));
        }
    }
    Ok(report)
}

/// Page numbers as [first, last] pairs.
fn ranges(pages: &[usize]) -> Vec<[usize; 2]> {
    let mut out: Vec<[usize; 2]> = Vec::new();
    for &page in pages {
        match out.last_mut() {
            Some(last) if last[1] + 1 == page => last[1] = page,
            _ => out.push([page, page]),
        }
    }
    out
}

/// Marks what rests on a scanned page's machine reading: a doubt to settle on the picture.
fn disclose_scans(report: &mut Value, scanned: &[usize]) {
    if scanned.is_empty() {
        return;
    }
    for kind in ["words", "tables"] {
        let Some(rows) = report
            .get_mut(kind)
            .and_then(|v| v.get_mut("differences"))
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for row in rows {
            let page = row["page"].as_u64().unwrap_or(0) as usize;
            if scanned.binary_search(&page).is_ok() {
                row["scanned"] = json!(true);
                row["message"] = json!(format!(
                    "{} (scanned page: its text is a machine reading, look at the page)",
                    row["message"].as_str().unwrap_or_default()
                ));
            }
        }
    }
}

type FixPdfData = (
    Option<std::sync::Arc<Vec<crate::pdf_kit::PdfOutlineEntry>>>,
    Option<std::sync::Arc<notation::Source>>,
);

fn load_pdf_for_fix(
    pdf_file: Option<&Path>,
    need_outline: bool,
    need_source: bool,
    need_fonts: bool,
) -> FixPdfData {
    let Some(pdf) = pdf_file else {
        return (None, None);
    };
    quality::warm_workers();
    std::thread::scope(|s| {
        let outline_h = need_outline.then(|| s.spawn(|| recovery::pdf_outline_cached(pdf)));
        let source = need_source
            .then(|| notation::Source::load_with_fonts(pdf, need_fonts))
            .flatten();
        let outline = outline_h.and_then(|h| h.join().ok().flatten());
        (outline, source)
    })
}

/// Public entrypoint: apply checked mechanical fixes to a converted textbook note.
/// Auto-discovers a companion PDF (or uses `pdf_path`) so heading levels (`#`, `##`, `###`)
/// can be aligned directly to the PDF's outline hierarchy.
pub fn fix_note(
    vault_root: &Path,
    rel_path: &str,
    opts: &FixOptions,
    pdf_path: Option<&str>,
) -> Result<Value, String> {
    let (root, note) = resolve_vault_note(vault_root, rel_path)?;
    let original =
        std::fs::read_to_string(&note).map_err(|e| format!("Could not read “{rel_path}”: {e}"))?;
    guard::require_book(&original)?;
    let pdf_file = discover_companion_pdf_path(&root, &note, pdf_path);
    let need_outline = opts.align_headings_to_pdf;
    let need_fonts = opts.fix_bold_math && original.contains('$')
        || opts.tag_code_blocks && original.contains("```");
    let need_source = need_fonts || opts.tag_code_blocks || opts.unwrap_lines || opts.hyphen_splits;
    let (outline, source) =
        load_pdf_for_fix(pdf_file.as_deref(), need_outline, need_source, need_fonts);
    let (mut fixed, mut summary) = fix::checked_pass(
        &original,
        opts,
        outline.as_deref().map(Vec::as_slice),
        note.parent(),
        source.as_deref(),
    )?;
    if let Some(line) = tables::remaining(&fixed) {
        return Err(format!(
            "Could not convert an HTML table near output line {line} without risking data loss. The original note is unchanged."
        ));
    }
    let changed = fixed != original;
    if changed && !opts.dry_run {
        let pass = |text: &str| {
            fix::checked_pass(
                text,
                opts,
                outline.as_deref().map(Vec::as_slice),
                note.parent(),
                source.as_deref(),
            )
        };
        let (mut again, more) = pass(&fixed)?;
        // A corrected formula can place its neighbours, which are then corrected as well,
        // and a rule that went can leave the two halves of a sentence to join.
        if again != fixed && (!more.corrected.is_empty() || summary.removed_rules > 0) {
            summary.bold_evidence.extend(more.bold_evidence);
            fixed = again;
            again = pass(&fixed)?.0;
        }
        if again != fixed {
            let line = fixed
                .lines()
                .zip(again.lines())
                .take_while(|(a, b)| a == b)
                .count()
                + 1;
            let a = fixed.lines().nth(line - 1).unwrap_or("<end>");
            let b = again.lines().nth(line - 1).unwrap_or("<end>");
            let start = a
                .chars()
                .zip(b.chars())
                .take_while(|(x, y)| x == y)
                .count()
                .saturating_sub(40);
            let excerpt = |text: &str| text.chars().skip(start).take(120).collect::<String>();
            return Err(format!(
                "A second pass would change this book near line {line}: {:?} → {:?}. No changes made.",
                excerpt(a),
                excerpt(b)
            ));
        }
        if resolve_vault_note(&root, rel_path)?.1 != note
            || std::fs::read(&note).map_err(|e| e.to_string())? != original.as_bytes()
        {
            return Err("The note changed during cleanup. No changes were saved.".into());
        }
        std::fs::write(&note, &fixed).map_err(|e| format!("Could not write “{rel_path}”: {e}"))?;
    }
    Ok(json!({
        "path": rel_path,
        "dryRun": opts.dry_run,
        "changed": changed,
        "counts": summary.counts,
        "quality": summary.quality,
        "boldEvidence": summary.bold_evidence,
        "strippedHeaderTexts": summary.stripped_headers,
        "unmatchedCallouts": summary.unmatched_callouts,
    }))
}

fn preserves_blocks(original: &str, fixed: &str, allow_urls: bool) -> bool {
    if !allow_urls {
        return protected_blocks(original) == protected_blocks(fixed);
    }
    let (expected, links) = fix::unwrap_url_fences(original);
    protected_blocks(&expected) == protected_blocks(fixed)
        && links
            .iter()
            .all(|link| expected.matches(link).count() == fixed.matches(link).count())
}

fn protected_blocks(text: &str) -> (Vec<&str>, Vec<&str>) {
    use pulldown_cmark::{Event, Parser, Tag};
    let mut images = Vec::new();
    let mut code = Vec::new();
    for (event, span) in Parser::new(text).into_offset_iter() {
        match event {
            Event::Start(Tag::Image { .. }) => images.push(&text[span]),
            Event::Start(Tag::CodeBlock(pulldown_cmark::CodeBlockKind::Fenced(_))) => {
                code.push(text[span].split_once('\n').map_or("", |(_, body)| body));
            }
            _ => {}
        }
    }
    images.sort_unstable();
    (images, code)
}

fn notebook_path(path: &Path) -> bool {
    let name = path.to_string_lossy().to_ascii_lowercase();
    name.contains(".notebook") || name.contains(".ipynb")
}

fn single_file(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
        return false;
    }
    meta.is_file()
}

pub(super) fn markdown_book_path(rel: &str) -> bool {
    let path = rel.to_ascii_lowercase();
    validate_rel_path(rel).is_some()
        && !notebook_path(Path::new(rel))
        && path.ends_with(".md")
        && !path.ends_with("/.md")
        && (path.ends_with(".book.md")
            || path.ends_with(".textbook.md")
            || path
                .split('/')
                .any(|part| matches!(part, "books" | "textbooks")))
}

fn resolve_vault_note(vault_root: &Path, rel_path: &str) -> Result<(PathBuf, PathBuf), String> {
    const ERROR: &str = "Select a Markdown book in Books/ or Textbooks/, or a .book.md or .textbook.md file. Notebooks are excluded.";
    if !markdown_book_path(rel_path) || notebook_path(vault_root) {
        return Err(ERROR.into());
    }
    let root = vault_root
        .canonicalize()
        .map_err(|e| format!("Could not resolve vault root: {e}"))?;
    let note = root.join(rel_path);
    if notebook_path(&root)
        || !single_file(&note)
        || note.canonicalize().as_ref().ok() != Some(&note)
    {
        return Err(ERROR.into());
    }
    Ok((root, note))
}

fn find_pdf_in_dir(dir: &Path, stem: &str) -> Option<PathBuf> {
    let exact = dir.join(format!("{stem}.pdf"));
    if exact.is_file() {
        return exact.canonicalize().ok();
    }
    let target = format!("{}.pdf", stem.to_ascii_lowercase());
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().to_ascii_lowercase() == target {
            let path = entry.path();
            if path.is_file() {
                return path.canonicalize().ok();
            }
        }
    }
    None
}

fn normalized_words(s: &str) -> Vec<String> {
    s.to_ascii_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty() && !w.chars().all(|c| c.is_ascii_digit()))
        .map(str::to_owned)
        .collect()
}

fn find_fuzzy_pdf_in_dir(dir: &Path, stem: &str) -> Option<PathBuf> {
    let want = normalized_words(stem);
    if want.len() < 3 {
        return None;
    }
    let mut best: Option<(usize, usize, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let is_pdf = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
        if !is_pdf || !path.is_file() {
            continue;
        }
        let Some(pstem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let have = normalized_words(pstem);
        let overlap = want.iter().filter(|w| have.contains(w)).count();
        if overlap >= 3 && overlap * 5 >= want.len() * 3 {
            let score = (overlap, usize::MAX - have.len());
            let better = best.as_ref().is_none_or(|(bo, bl, _)| score > (*bo, *bl));
            if better {
                best = Some((score.0, score.1, path));
            }
        }
    }
    best.and_then(|(_, _, p)| p.canonicalize().ok())
}

fn find_companion_in_hidden_pdf_dirs(root: &Path, note: &Path) -> Option<PathBuf> {
    let stem = note.file_stem()?.to_str()?;
    let mut dir = note.parent()?;
    let mut child_dir_name: Option<String> = None;
    loop {
        let hidden = dir.join(HIDDEN_PDF);
        if hidden.is_dir() {
            if let Some(found) = find_pdf_in_dir(&hidden, stem) {
                return Some(found);
            }
            if let Some(folder) = child_dir_name.as_deref()
                && let Some(found) = find_pdf_in_dir(&hidden, folder)
            {
                return Some(found);
            }
        }
        if dir == root {
            break;
        }
        child_dir_name = dir.file_name().and_then(|n| n.to_str()).map(str::to_owned);
        dir = dir.parent()?;
        if !dir.starts_with(root) {
            break;
        }
    }
    // Also check one-level child `<Folder>/.pdf/` (e.g. `Books/.pdf/`) via fuzzy word overlap.
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let sub_hidden = entry.path().join(HIDDEN_PDF);
            if sub_hidden.is_dir()
                && let Some(found) = find_fuzzy_pdf_in_dir(&sub_hidden, stem)
            {
                return Some(found);
            }
        }
    }
    None
}

fn list_hidden_pdf_candidates(root: &Path, note: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let Some(mut dir) = note.parent() else {
        return out;
    };
    loop {
        let hidden = dir.join(HIDDEN_PDF);
        if hidden.is_dir()
            && let Ok(entries) = std::fs::read_dir(&hidden)
        {
            for entry in entries.flatten() {
                let path = entry.path();
                let is_pdf = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
                if !is_pdf {
                    continue;
                }
                let Ok(canon) = path.canonicalize() else {
                    continue;
                };
                if !canon.starts_with(root) || !canon.is_file() {
                    continue;
                }
                if let Ok(rel) = canon.strip_prefix(root) {
                    let s = rel.to_string_lossy().replace('\\', "/");
                    if !s.is_empty() && !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        }
        if dir == root {
            break;
        }
        let Some(parent) = dir.parent() else {
            break;
        };
        if !parent.starts_with(root) {
            break;
        }
        dir = parent;
    }
    out.sort();
    out
}

pub(super) fn discover_companion_pdf_path(
    root: &Path,
    note: &Path,
    explicit: Option<&str>,
) -> Option<PathBuf> {
    let candidate = if let Some(raw) = explicit {
        let trimmed = raw.trim();
        if trimmed.is_empty() || notebook_path(Path::new(trimmed)) {
            None
        } else {
            root.join(trimmed).canonicalize().ok()
        }
    } else {
        let sibling = note.with_extension("pdf");
        if sibling.is_file() {
            sibling.canonicalize().ok()
        } else {
            find_companion_in_hidden_pdf_dirs(root, note)
        }
    }?;
    if !candidate.starts_with(root) || notebook_path(&candidate) || !single_file(&candidate) {
        return None;
    }
    let is_pdf = candidate
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    is_pdf.then_some(candidate)
}

fn discover_companion_pdf(
    root: &Path,
    note: &Path,
    explicit: Option<&str>,
) -> (Option<PathBuf>, Value) {
    let Some(pdf) = discover_companion_pdf_path(root, note, explicit) else {
        return (None, Value::Null);
    };
    let rel = pdf
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let pages = crate::pdf_search::read_pdf_pages(&pdf, 1, 1).map(|(total, _)| total);
    let info = json!({
        "path": rel,
        "pages": pages,
    });
    (Some(pdf), info)
}

pub(super) fn parse_aster_image_page(block: &str) -> Option<usize> {
    let rest = block.strip_prefix("![")?;
    let alt_end = rest.find(']')?;
    let target = rest[alt_end + 1..].strip_prefix('(')?.strip_suffix(')')?;
    if target.contains('\n') {
        return None;
    }
    let slash_pos = target.rfind('/')?;
    let filename = &target[slash_pos + 1..];
    let after_p = filename.strip_prefix('p')?;
    let fig_pos = after_p.find("-fig")?;
    let page_digits = &after_p[..fig_pos];
    if page_digits.is_empty() || !page_digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let after_fig = &after_p[fig_pos + 4..];
    let dot_pos = after_fig.find('.')?;
    let fig_digits = &after_fig[..dot_pos];
    let ext = &after_fig[dot_pos + 1..];
    if fig_digits.is_empty()
        || !fig_digits.bytes().all(|b| b.is_ascii_digit())
        || ext.is_empty()
        || !ext.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return None;
    }
    page_digits.parse::<usize>().ok()
}

pub(super) fn find_latex_command_args(line: &str, cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(rel) = line[pos..].find(cmd) {
        let start = pos + rel + cmd.len();
        if let Some(after_cmd) = line.get(start..)
            && let Some(brace_open) = after_cmd.strip_prefix('{')
            && let Some(close_rel) = brace_open.find('}')
        {
            let inner = brace_open[..close_rel].trim();
            if !inner.is_empty() {
                out.push(inner.to_owned());
            }
            pos = start + 1 + close_rel + 1;
            continue;
        }
        pos = start;
    }
    out
}

pub(super) fn external_figure_reference(tail: &str) -> bool {
    static CITATION: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^\s+(?:of|in|from)\s+(?:[\p{L}.'’\-]+ +){0,8}(?:\[(?:\d+|@[\w.-]+)\]|\((?:19|20)\d\d[a-z]?\))").unwrap()
    });
    CITATION.is_match(tail)
}

pub(super) fn extract_unconverted_tag_number(math: &str) -> Option<(usize, usize, String)> {
    if math.contains("\\tag{") || math.contains("\\tag*{") {
        return None;
    }
    let has_align_env = math.contains(r"\begin{aligned}")
        || math.contains(r"\begin{gathered}")
        || math.contains(r"\begin{split}");
    for marker in ["\\qquad", "\\quad", "&&"] {
        if marker == "&&" && !has_align_env {
            continue;
        }
        let mut pos = 0;
        while let Some(rel) = math[pos..].find(marker) {
            let mut m_start = pos + rel;
            let after = &math[m_start + marker.len()..];
            let ws = after.len() - after.trim_start().len();
            let trimmed = &after[ws..];
            if let Some(in_paren) = trimmed.strip_prefix('(')
                && let Some(close) = in_paren.find(')')
            {
                let raw = in_paren[..close].trim();
                let num = raw
                    .strip_prefix(r"\text{")
                    .and_then(|n| n.strip_suffix('}'))
                    .filter(|n| n.ends_with(|c: char| c.is_ascii_digit()))
                    .unwrap_or(raw);
                let rest = in_paren[close + 1..].trim();
                let dotted_eq_num = num.contains('.')
                    && num.ends_with(|c: char| c.is_ascii_digit())
                    && num.chars().all(|c| c.is_ascii_alphanumeric() || c == '.');
                let end_of_align_row = has_align_env
                    && dotted_eq_num
                    && (rest.starts_with(r"\\")
                        || rest.starts_with(r"\end{aligned}")
                        || rest.starts_with(r"\end{gathered}")
                        || rest.starts_with(r"\end{split}"));
                let trailing_end = marker != "&&"
                    && !num.is_empty()
                    && num.chars().all(|c| c.is_ascii_alphanumeric() || c == '.')
                    && (rest.is_empty()
                        || rest == "."
                        || rest == ","
                        || (matches!(rest, r"\end{aligned}" | r"\end{gathered}" | r"\end{split}")
                            && num.starts_with(|c: char| c.is_ascii_digit())
                            && math.contains(&rest.replace("end{", "begin{"))));
                if trailing_end || end_of_align_row {
                    let m_end = m_start + marker.len() + ws + 1 + close + 1;
                    // Consume any repeated \quad / \qquad immediately before the marker.
                    loop {
                        let before = math[..m_start].trim_end();
                        if let Some(b) = before.strip_suffix("\\qquad") {
                            m_start = b.len();
                        } else if let Some(b) = before.strip_suffix("\\quad") {
                            m_start = b.len();
                        } else {
                            break;
                        }
                    }
                    return Some((m_start, m_end, num.to_owned()));
                }
            }
            pos = m_start + marker.len();
        }
    }
    None
}

/// A character a scan leaves where the book has plain text: what it is, and the plain text.
pub(super) fn stray_character(ch: char) -> Option<(&'static str, &'static str)> {
    let plain = match ch {
        '\u{FB00}' => "ff",
        '\u{FB01}' => "fi",
        '\u{FB02}' => "fl",
        '\u{FB03}' => "ffi",
        '\u{FB04}' => "ffl",
        '\u{FB05}' | '\u{FB06}' => "st",
        '\u{00A0}' | '\u{2009}' | '\u{200A}' | '\u{202F}' => {
            return Some(("non-breaking space", " "));
        }
        '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' => return Some(("zero-width char", "")),
        '\u{00AD}' => return Some(("soft hyphen", "")),
        _ => return None,
    };
    Some(("ligature", plain))
}

/// What stands before an equation's number in prose, in lower case.
pub(super) const EQUATION_PREFIXES: [&str; 3] = ["eq. (", "eq.(", "equation ("];

const FIGURE_F: &str = "Figure F";

/// Whether a line writes a figure of appendix F with its dot, as in `Figure F.1`.
pub(super) fn has_dotted_figure_f(line: &str) -> bool {
    line.find("Figure F.").is_some_and(|i| {
        line.as_bytes()
            .get(i + "Figure F.".len())
            .is_some_and(u8::is_ascii_digit)
    })
}

/// Each `Figure F1.2`, which has lost the dot after its letter.
pub(super) fn undotted_figures_f(line: &str) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
    line.match_indices(FIGURE_F).filter_map(|(start, _)| {
        let digits = |from: usize| line[from..].bytes().take_while(u8::is_ascii_digit).count();
        let number = start + FIGURE_F.len();
        let dot = number + digits(number);
        if dot == number || line.as_bytes().get(dot) != Some(&b'.') {
            return None;
        }
        let end = dot + 1 + digits(dot + 1);
        (end > dot + 1).then_some(start..end)
    })
}

/// The path an image's address in a note names, from the note's folder.
pub(super) fn image_path(target: &str) -> String {
    percent_encoding::percent_decode_str(target)
        .decode_utf8_lossy()
        .replace('\\', "/")
}

pub(super) fn is_suspended_hyphen_follower(word: &str) -> bool {
    matches!(
        word,
        "and" | "or" | "to" | "of" | "in" | "by" | "for" | "with" | "from" | "as"
    )
}

// Short lines joined by Markdown hard breaks often form one margin reference.
pub(super) fn hard_break_labels(text: &str) -> std::collections::BTreeSet<&str> {
    let mut labels = std::collections::BTreeSet::new();
    let mut continued = false;
    for (_, line) in iter_unfenced_lines(text) {
        let follows = continued;
        continued = line.ends_with("  ");
        if follows || continued {
            labels.insert(line.trim());
        }
    }
    labels
}

pub(super) fn is_margin_reference_line(trimmed: &str) -> bool {
    let s = trimmed
        .strip_prefix("- ")
        .unwrap_or(trimmed)
        .trim()
        .trim_matches(['*', '_']);
    if s.is_empty() || s.chars().count() > 80 || s.ends_with(['.', '!', '?', ':']) {
        return false;
    }
    for prefix in [
        "Appendix ",
        "Notebook ",
        "Notebooks ",
        "Problem ",
        "Problems ",
        "Exercise ",
        "Exercises ",
        "Section ",
        "Sections ",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            let token = rest.split_whitespace().next().unwrap_or("");
            let valid_id = token.contains('.')
                && token
                    .trim_end_matches([',', ';', '*', '–', '-'])
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '–'));
            if valid_id {
                return true;
            }
        }
    }
    false
}

pub(super) fn is_running_header_candidate(trimmed: &str) -> bool {
    // The name of the file a listing belongs to, on its own line above the code.
    if listing::is_file_label(trimmed) {
        return false;
    }
    let char_len = trimmed.chars().count();
    let is_list = trimmed.starts_with("- ")
        || trimmed.starts_with("* ")
        || trimmed.starts_with("+ ")
        || trimmed.starts_with('>');
    let is_math_or_img = trimmed.starts_with("$$")
        || trimmed.starts_with("![")
        || trimmed.starts_with("**Figure")
        || trimmed.starts_with("**Table")
        || trimmed.contains('$');
    let starts_lower = trimmed.chars().next().is_some_and(char::is_lowercase);
    (4..=80).contains(&char_len)
        && !starts_lower
        && !trimmed.starts_with('<')
        && !is_list
        && !is_math_or_img
        && !is_common_textbook_label(trimmed)
        && !is_margin_reference_line(trimmed)
}

pub(super) fn normalize_heading_key(title: &str) -> String {
    let title = title.trim().trim_start_matches(['*', '_', '`']);
    let mut s = title.to_ascii_lowercase();
    if let Some((number, rest)) = s.split_once(char::is_whitespace) {
        let plain = number.trim_end_matches(['*', '_', '`']);
        if plain != number && plain.starts_with(|c: char| c.is_ascii_digit()) {
            s = format!("{plain} {rest}");
        }
    }
    for prefix in ["chapter ", "section ", "part ", "appendix "] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim_start().to_owned();
            break;
        }
    }
    if let Some((roman, rest)) = s.split_once(' ')
        && !roman.is_empty()
        && roman.chars().all(|c| matches!(c, 'i' | 'v' | 'x'))
        && title.to_ascii_lowercase().starts_with("part ")
    {
        s = format!("{roman} {}", rest.trim_start_matches([' ', '—', '–', '-']));
    }
    // Strip leading numbering like "1.", "2.3", "1 | ", "2.1 — ", "A | ", "A.1 ", "B. "
    let bytes = s.as_bytes();
    let num_end = bytes
        .iter()
        .take_while(|b| b.is_ascii_digit() || matches!(**b, b'.' | b'-'))
        .count();
    if num_end > 0
        && s[..num_end].bytes().any(|b| b.is_ascii_digit())
        && s[num_end..]
            .chars()
            .next()
            .is_some_and(|c| matches!(c, ' ' | '\t' | '.' | ':' | '|' | '—' | '–' | '-' | ')'))
    {
        let rest = s[num_end..].trim_start_matches([' ', '\t', '.', ':', '|', '—', '–', '-', ')']);
        if !rest.is_empty() {
            s = rest.to_owned();
        }
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() {
        let after_letter = &s[1..];
        let is_appendix_prefix = after_letter.starts_with(['.', '|', ')'])
            || after_letter.starts_with(" | ")
            || after_letter.starts_with(" - ")
            || after_letter.starts_with(" — ")
            || after_letter.starts_with(" – ");
        if is_appendix_prefix {
            let sub_end = after_letter
                .bytes()
                .take_while(|b| b.is_ascii_digit() || *b == b'.')
                .count();
            let rest = after_letter[sub_end..]
                .trim_start_matches([' ', '\t', '.', ':', '|', '—', '–', '-', ')']);
            if !rest.is_empty() {
                s = rest.to_owned();
            }
        }
    }
    if s == "acknowledgements" {
        return "acknowledgments".to_owned();
    }
    s.replace('λ', "lambda")
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Read width/height from a PNG file's 24-byte IHDR header without decoding pixels.
pub(super) fn png_dimensions(path: &Path) -> Option<(u32, u32)> {
    use std::io::Read;
    if notebook_path(path) || !single_file(path) || notebook_path(&path.canonicalize().ok()?) {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut header = [0u8; 24];
    file.read_exact(&mut header).ok()?;
    if &header[..8] != b"\x89PNG\r\n\x1a\n" || &header[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([header[16], header[17], header[18], header[19]]);
    let h = u32::from_be_bytes([header[20], header[21], header[22], header[23]]);
    (w > 0 && h > 0).then_some((w, h))
}

/// Whether image dimensions look like a small decorative margin icon (bottle/clock/teacup).
pub(super) fn is_icon_image_size(w: u32, h: u32) -> bool {
    w <= 130 && h <= 220
}

/// Resolve the first local Markdown image target in `line` relative to `note_dir` and return its PNG size.
pub(super) fn local_image_png_dims(line: &str, note_dir: Option<&Path>) -> Option<(u32, u32)> {
    let dir = note_dir?;
    let trimmed = line.trim();
    let img = trimmed.strip_prefix("> ").unwrap_or(trimmed);
    let after_bang = img.strip_prefix("![")?;
    let mid = after_bang.find("](")?;
    let rest = &after_bang[mid + 2..];
    let end = rest.find(')')?;
    let target = rest[..end].trim();
    if is_external_target(target) {
        return None;
    }
    png_dimensions(&dir.join(image_path(target)))
}

/// High-confidence language classifier for untagged fenced code blocks.
/// Avoid treating JavaScript module imports as Python.
pub(super) fn detect_code_language(body: &str) -> Option<&'static str> {
    let non_empty: Vec<&str> = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if non_empty.is_empty() || non_empty.iter().any(|line| review::module_import(line)) {
        return None;
    }
    if non_empty.len() == 1
        && (non_empty[0].starts_with("http://") || non_empty[0].starts_with("https://"))
    {
        return None;
    }
    const PYTHON_SUBSTRS: &[&str] = &[
        "torch.",
        "nn.Module",
        "nn.Sequential",
        "nn.LayerNorm",
        "nn.Linear",
        "nn.Conv",
        "jax.numpy",
        "einops",
        "Float[Tensor",
        "Float[Array",
        "sp.symbols",
        "sp.diff",
        "= dict()",
        ".stride()",
        ".sum(axis=",
        ".einsum(",
        ".backward()",
        ".randn(",
    ];
    const PYTHON_PREFIXES: &[&str] = &["import ", "def ", "class ", "# [Out]:", "super().__init__"];
    const NON_PYTHON_PREFIXES: &[&str] = &[
        "fn ",
        "let mut ",
        "func ",
        "const ",
        "SELECT ",
        "public class ",
    ];
    let mut score = 0usize;
    for l in &non_empty {
        if NON_PYTHON_PREFIXES.iter().any(|p| l.starts_with(p)) {
            return None;
        }
        let strong = PYTHON_PREFIXES.iter().any(|p| l.starts_with(p))
            || (l.starts_with("from ") && l.contains(" import "))
            || PYTHON_SUBSTRS.iter().any(|s| l.contains(s));
        if strong {
            score += 2;
        } else if (l.starts_with("# ") || l.starts_with("print(") || l.starts_with("return "))
            && !l.starts_with("#!")
        {
            score += 1;
        }
    }
    // Single-line list literal assignment like `A = [[0, 2], [2, 0]]`
    if score == 0
        && non_empty.len() == 1
        && non_empty[0].contains(" = [[")
        && non_empty[0].ends_with("]]")
    {
        score = 2;
    }
    if score >= 2
        && (body.contains(';') || body.contains('{'))
        && !review::valid_listing("python", body)
    {
        return None;
    }
    (score >= 2).then_some("python")
}

pub(super) fn truncate_snippet(s: &str, max_chars: usize) -> String {
    let compact = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= max_chars {
        compact
    } else {
        let mut out: String = compact.chars().take(max_chars - 1).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn book_paths_match_editor_and_benchmark() {
        let cases: std::collections::BTreeMap<String, bool> = serde_json::from_str(include_str!(
            "../../../src/lib/agent/skills/textbook/book-paths.json"
        ))
        .unwrap();
        for (path, expected) in cases {
            assert_eq!(markdown_book_path(&path), expected, "{path}");
        }
    }

    #[test]
    fn textbook_targets_exclude_notebooks_aliases_and_ordinary_notes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join("Books")).unwrap();
        let original = root.join("Books/study.notebook");
        std::fs::write(&original, "# Chapter 1").unwrap();
        std::fs::write(root.join("notes.md"), "# Chapter 1").unwrap();
        std::fs::write(root.join("Books/Intro.MD"), "# Chapter 1").unwrap();
        assert!(resolve_vault_note(root, "Books/Intro.MD").is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&original, root.join("Books/link.md")).unwrap();
            std::os::unix::fs::symlink(
                root.join("Books/Intro.MD"),
                root.join("Books/link.notebook"),
            )
            .unwrap();
            std::fs::hard_link(&original, root.join("Books/hard.md")).unwrap();
        }
        for path in [
            "notes.md",
            "Books/study.notebook",
            "Books/link.notebook",
            "Books/link.md",
            "Books/hard.md",
            "Books/../notes.md",
            "Books/Intro.qmd",
        ] {
            assert!(audit_note(root, path, None, None, None).is_err(), "{path}");
            assert!(
                fix_note(root, path, &FixOptions::default(), None).is_err(),
                "{path}"
            );
        }
        assert!(!markdown_book_path("Books/STUDY.Notebook.md"));
        assert!(!markdown_book_path("Books/study.notebook/page.md"));
        assert_eq!(std::fs::read_to_string(original).unwrap(), "# Chapter 1");
    }

    #[test]
    fn fixer_wraps_captioned_blocks_once_and_reports_dry_runs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Book.book.md");
        let input = r"# Chapter 2

See Figure 2.1 and Table 3.

![First](img/p2-fig1.png)

![Second](img/p2-fig2.png)
**Fig. 2.1:** Both *panels*.

Table 3: Speed ($v$).
| t | v |
| ---: | ---: |
| 1 | 2 |

End.
";
        std::fs::write(&path, input).unwrap();
        let mut opts = FixOptions {
            dry_run: true,
            group_figures: false,
            ..Default::default()
        };
        let preview = fix_note(dir.path(), "Book.book.md", &opts, None).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), input);
        assert_eq!(preview["counts"]["figureCallouts"], json!(1));
        assert_eq!(preview["counts"]["tableCallouts"], json!(1));
        opts.dry_run = false;
        let result = fix_note(dir.path(), "Book.book.md", &opts, None).unwrap();
        assert_eq!(preview["counts"], result["counts"]);
        let fixed = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            fixed,
            r"# Chapter 2

See Figure 2.1 and Table 3.

> [!figure] Figure 2.1
> ![First](img/p2-fig1.png)
>
> ![Second](img/p2-fig2.png)
>
> Both *panels*.

> [!table] Table 3
> Speed ($v$).
>
> | t | v |
> | ---: | ---: |
> | 1 | 2 |

End.
"
        );
        let audit = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(audit["figures"]["outsideFigureCalloutLines"], json!([]));
        assert_eq!(audit["structure"]["outsideTableCalloutLines"], json!([]));
        assert_eq!(audit["crossRefs"]["brokenFigureRefs"], json!([]));
        assert_eq!(audit["crossRefs"]["brokenTableRefs"], json!([]));
        let again = fix_note(dir.path(), "Book.book.md", &opts, None).unwrap();
        assert_eq!(again["changed"], json!(false));
        assert_eq!(again["counts"]["figureCallouts"], json!(0));
        assert_eq!(again["counts"]["tableCallouts"], json!(0));
    }

    #[test]
    fn fixer_leaves_examples_unmatched_media_and_prose_outside_callouts() {
        let input = r"```md
![](demo.png)
**Figure 1:** Example.
```

~~~
Table 1: Example.
| A |
| --- |
~~~

![](icon.png)

Figure 1 shows the process.

Table 2 lists the results.

| x |
| --- |
| 42 |

> [!note]
> ![](demo.png)
> **Figure 3:** Existing.
";
        let (fixed, _) = fix_markdown(input, &FixOptions::default());
        assert_eq!(fixed, input);
    }

    #[test]
    fn table_callout_preserves_references_and_column_checks() {
        let md = r"See Table 2.1.

> [!table]
> **Table 2.1:** Measurements.
>
> | A | B |
> | --- | --- |
> | x \| y | 2 |
> | 3 |

| C |
| --- |

```
| example |
```";
        let report = audit_markdown_range(md, None, None, None, None, None);
        assert_eq!(report["structure"]["outsideTableCalloutLines"], json!([11]));
        assert_eq!(
            report["structure"]["malformedTables"],
            json!([{ "line": 9, "expected": 2, "actual": 1 }])
        );
        assert_eq!(report["crossRefs"]["brokenTableRefs"], json!([]));
    }

    #[test]
    fn figure_callout_keeps_panels_caption_and_paragraph_context() {
        let md = "See Figure 2.1,\n\n> [!figure]\n> ![](img/p2-fig1.png)\n>\n> ![](img/p2-fig2.png)\n>\n> **Figure 2.1:** Panels.\n\nwhich show both cases.\n\n![](other.png)\n\n```\n![](code.png)\n```";
        let report = audit_markdown_range(md, None, None, None, None, None);
        let figures = &report["figures"];
        assert_eq!(figures["outsideFigureCalloutLines"], json!([12]));
        assert_eq!(figures["imageBlocks"], json!(1));
        assert_eq!(figures["withoutNumberedCaptionLines"], json!([]));
        assert_eq!(figures["review"][0]["line"], json!(4));
        assert_eq!(
            figures["review"][0]["caption"],
            json!("**Figure 2.1:** Panels.")
        );
        assert_eq!(report["crossRefs"]["brokenFigureRefs"], json!([]));
    }

    #[test]
    fn neighbouring_figure_callouts_are_not_panels() {
        let md = "# Figures\n\n> [!figure]\n> ![](img/p2-fig1.png)\n\n> [!figure]\n> ![](img/p3-fig1.png)\n>\n> A plot.\n";
        let report = audit_markdown_range(md, None, None, None, None, None);
        assert_eq!(report["figures"]["review"], json!([]));
        assert_eq!(
            report["figures"]["withoutNumberedCaptionLines"],
            json!([4, 7])
        );
    }

    #[test]
    fn split_prose_and_caption_review_includes_snippets_attachments_and_pdf() {
        let dir = tempfile::tempdir().unwrap();
        let attach_dir = dir.path().join(".attachments/Book");
        std::fs::create_dir_all(&attach_dir).unwrap();
        std::fs::write(attach_dir.join("p16-fig1.png"), b"png").unwrap();
        std::fs::write(attach_dir.join("p99-unused.png"), b"png").unwrap();

        let image = "![](.attachments/Book/p16-fig1.png)";
        let caption = "**Figure F.1.3:** A *primitive*.";
        let note = dir.path().join("Book.book.md");
        let pdf = dir.path().join("Book.book.pdf");
        std::fs::write(&pdf, b"%PDF-1.4").unwrap();
        let original = format!(
            "# Chapter 1\n\n- Such as images,\n\n{image}\n\n{caption}\n\nwhich can be manipulated."
        );
        std::fs::write(&note, &original).unwrap();

        let report = audit_note(dir.path(), "Book.book.md", None, None, None).unwrap();
        assert_eq!(report["pdf"]["path"], json!("Book.book.pdf"));
        assert_eq!(report["figures"]["brokenImages"], json!([]));
        assert_eq!(
            report["figures"]["unreferencedAttachments"],
            json!([".attachments/Book/p99-unused.png"])
        );
        assert_eq!(report["figures"]["review"][0]["line"], json!(5));
        assert_eq!(
            report["figures"]["review"][0]["before"],
            json!("- Such as images,")
        );
        assert_eq!(
            report["figures"]["review"][0]["after"],
            json!("which can be manipulated.")
        );
        assert_eq!(report["chapters"][0]["figureIssues"], json!(1));
        assert_eq!(report["chapters"][0]["totalIssues"], json!(1));
        assert_eq!(std::fs::read_to_string(&note).unwrap(), original);
    }

    #[test]
    fn audits_equations_cross_refs_chapters_and_structure() {
        let md = "\
# Chapter 1

Running Header

#### Skipped Heading

Running Header

We use differen- tiable layers (first- and second-order) by $\\eqref{eq:missing}$ and Fig. 1.2 and Figure 9.9 and Table 4.4 and Theorem 7.1 and Eq. (99).
Unbalanced $x + y math here, while price is $10.

Proof.

Proof.

Proof.

$$
a + b = c \\quad (8)
$$

$$
x = 1 \\tag{1}\\label{eq:dup}
$$

$$
y = 2 \\tag{2}\\label{eq:dup}
$$

| A | B |
| --- | --- |
| 1 | 2 | 3 |

Running Header

$$
unclosed = 1
";
        let report = audit_markdown_range(md, None, None, None, None, None);
        assert_eq!(report["equations"]["unmatchedDisplayMath"], json!(36));
        assert_eq!(
            report["equations"]["unmatchedInlineMath"][0]["line"],
            json!(10)
        );
        assert_eq!(report["equations"]["unconvertedTags"][0]["line"], json!(18));
        assert_eq!(
            report["equations"]["duplicateLabels"],
            json!([{ "label": "eq:dup", "lines": [23, 27] }])
        );
        assert_eq!(
            report["equations"]["brokenEqrefs"],
            json!([{ "line": 9, "label": "eq:missing" }])
        );
        assert_eq!(
            report["crossRefs"]["abbreviatedFigRefs"],
            json!([{ "line": 9, "text": "Fig. 1.2" }])
        );
        assert_eq!(
            report["crossRefs"]["brokenFigureRefs"],
            json!([{ "line": 9, "figure": "Figure 1.2" }, { "line": 9, "figure": "Figure 9.9" }])
        );
        assert_eq!(
            report["crossRefs"]["brokenTableRefs"],
            json!([{ "line": 9, "table": "Table 4.4" }])
        );
        assert_eq!(
            report["crossRefs"]["brokenBoxRefs"],
            json!([{ "line": 9, "reference": "Theorem 7.1" }])
        );
        assert_eq!(
            report["crossRefs"]["brokenEqMentions"],
            json!([{ "line": 9, "mention": "Eq. (99)" }])
        );
        assert_eq!(
            report["structure"]["skippedHeadings"],
            json!([{ "line": 5, "from": 1, "to": 4, "text": "Skipped Heading" }])
        );
        assert_eq!(
            report["structure"]["malformedTables"],
            json!([{ "line": 32, "expected": 2, "actual": 3 }])
        );
        assert_eq!(
            report["structure"]["hyphenSplits"],
            json!([{ "line": 9, "snippet": "differen- tiable" }])
        );
        assert_eq!(
            report["structure"]["repeatedHeaders"],
            json!([{ "text": "Running Header", "count": 3, "lines": [3, 7, 34] }])
        );
        assert!(report["chapters"][0]["totalIssues"].as_u64().unwrap() >= 10);
    }

    #[test]
    fn chapter_links_span_subsections_and_preserve_existing_labels() {
        let opts = FixOptions {
            link_eq_refs: true,
            ..FixOptions::default()
        };
        let input = r"# Preface
# 9
## Machines
## 9.1 First
See Eq. (9.2) and Equation (3).
## 9.2 Second
$$x = y \quad (9.2)$$
$$x = z \tag{3}\label{custom}$$
# 10. Other
See Eq. (9.2).";
        let (fixed, _) = fix_markdown(input, &opts);
        assert!(fixed.contains(r"\label{eq:ch9-9.2}"), "{fixed}");
        assert!(fixed.contains(r"\eqref{eq:ch9-9.2}"), "{fixed}");
        assert!(fixed.contains(r"\eqref{custom}"));
        assert!(fixed.contains("See Eq. (9.2)."));
        assert_eq!(fix_markdown(&fixed, &opts).0, fixed);
    }

    #[test]
    fn nested_exercises_keep_detached_notes_visible() {
        let input = "## Exercises\n8. We start here.\n(a) Try this.\n1. i. A\n2. ii. B\n(e) Finish.\n9. We continue here.\n\n## Notes\n3. See the additional material in the appendix for details.\n";
        let audit = audit_markdown_range(input, None, None, None, None, None);
        let notes = audit["structure"]["detachedFootnotes"].as_array().unwrap();
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert_eq!(notes[0]["line"], 10);
    }

    #[test]
    fn compact_quality_includes_bounded_examples_and_totals() {
        let issues = vec![json!([12, "PDF line unmatched"]); 12];
        let summary = summarize_audit_report(&json!({"quality":{
            "issues":issues, "confidence":{"review":[{"line":27}]}
        }}));
        assert_eq!(summary["quality"]["issues"].as_array().unwrap().len(), 8);
        assert_eq!(summary["counts"]["quality.issues"], 12);
        assert_eq!(summary["quality"]["confidence"]["review"][0]["line"], 27);
    }

    #[test]
    fn fix_markdown_improves_book_and_validates_zero_mechanical_issues() {
        let input = "\
# Contents

| Ch | Page |
| --- | --- |
| 1 | 5 |

# 1 | Introduction

Book Running Header

See Fig. 1.2 and `Fig. 9.9` and differen- tiable (first- and second-order) and Eq. (8).

![](.attachments/Book/p5-fig1.png)
**Fig. 1.2:** A caption.

Book Running Header

Prose before $$a + b = c \\quad (8)$$ prose after.

Book Running Header

Book Running Header

Book Running Header

```md
Fig. 1.2
Book Running Header
```
";
        let before = audit_markdown_range(input, None, None, None, None, None);
        assert_eq!(
            before["crossRefs"]["abbreviatedFigRefs"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            before["equations"]["unconvertedTags"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["hyphenSplits"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["repeatedHeaders"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let opts = FixOptions {
            link_eq_refs: true,
            ..FixOptions::default()
        };
        let (fixed, summary) = fix_markdown(input, &opts);
        assert_eq!(summary.counts["removedContentsSections"], json!(1));
        assert_eq!(summary.counts["normalizedHeadings"], json!(1));
        assert_eq!(summary.counts["figNormalized"], json!(2));
        assert_eq!(summary.counts["hyphenSplits"], json!(1));
        assert_eq!(summary.counts["captionSpacing"], json!(1));
        assert_eq!(summary.counts["displayMathLines"], json!(1));
        assert_eq!(summary.counts["equationTags"], json!(1));
        assert_eq!(summary.counts["linkedEqRefs"], json!(1));
        assert_eq!(summary.counts["strippedHeaders"], json!(5));
        assert!(fixed.contains("Eq. $\\eqref{eq:ch1-8}$"));
        assert!(fixed.contains("```md\nFig. 1.2\nBook Running Header\n```"));

        let after = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(after["crossRefs"]["abbreviatedFigRefs"], json!([]));
        assert_eq!(after["crossRefs"]["brokenFigureRefs"], json!([]));
        assert_eq!(after["equations"]["unconvertedTags"], json!([]));
        assert_eq!(after["equations"]["brokenEqrefs"], json!([]));
        assert_eq!(after["structure"]["hyphenSplits"], json!([]));
        assert_eq!(after["structure"]["repeatedHeaders"], json!([]));
        assert_eq!(after["chapters"][0]["totalIssues"], json!(0));
    }

    #[test]
    fn every_listed_finding_is_in_the_report() {
        let report = audit_markdown_range("# 1. Start\n", None, None, None, None, None);
        for (group, key, ..) in audit::FINDINGS {
            assert!(!report[*group][*key].is_null(), "{group}.{key}");
        }
    }

    #[test]
    fn fixes_every_finding_in_a_400_page_book() {
        let mut book = String::with_capacity(1_500_000);
        for ch in 1..=20 {
            book.push_str(&format!("# {ch} | Chapter {ch}\n\n"));
            for p in 1..=20 {
                let page = (ch - 1) * 20 + p;
                book.push_str("Neural Networks Running Header\n\n");
                book.push_str(&format!(
                    "In this section we study differen- tiable primitives in Fig. {ch}.{p} and Eq. ({p}).\n\n"
                ));
                book.push_str(&format!(
                    "![](.attachments/Book/p{page}-fig1.png)\n**Fig. {ch}.{p}:** Diagram for page {page}.\n\n"
                ));
                book.push_str(&format!("$$y_{p} = W_{p} x + b_{p} \\quad ({p})$$\n\n"));
            }
        }
        let lines = book.lines().count();
        assert!(lines > 3_500);

        let before = audit_markdown_range(&book, None, None, None, None, None);

        let (fixed, summary) = fix_markdown(
            &book,
            &FixOptions {
                link_eq_refs: true,
                ..FixOptions::default()
            },
        );

        let after = audit_markdown_range(&fixed, None, None, None, None, None);

        assert_eq!(summary.counts["equationTags"], json!(400));
        assert_eq!(summary.counts["linkedEqRefs"], json!(400));
        assert_eq!(summary.counts["strippedHeaders"], json!(400));
        assert_eq!(after["equations"]["unconvertedTags"], json!([]));
        assert_eq!(after["equations"]["brokenEqrefs"], json!([]));
        assert_eq!(after["crossRefs"]["abbreviatedFigRefs"], json!([]));
        assert_eq!(after["structure"]["repeatedHeaders"], json!([]));
        assert!(
            before["equations"]["unconvertedTags"]
                .as_array()
                .unwrap()
                .len()
                == 400
                && after["equations"]["unconvertedTags"]
                    .as_array()
                    .unwrap()
                    .is_empty()
        );
    }

    #[test]
    fn hidden_pdf_path_validation() {
        assert!(is_hidden_pdf_path("Books/.pdf/Alice.pdf"));
        assert!(is_hidden_pdf_path(".pdf/Book.PDF"));
        assert!(is_hidden_pdf_path("Books/.pdf/sub/Book.pdf"));
        assert!(!is_hidden_pdf_path("Books/Alice.pdf"));
        assert!(!is_hidden_pdf_path("Books/.pdf/notes.md"));
        assert!(!is_hidden_pdf_path("Books/.pdf/.hidden.pdf"));
        assert!(!is_hidden_pdf_path(".git/.pdf/Book.pdf"));
        assert!(!is_hidden_pdf_path("Books/.pdf/../Book.pdf"));
    }

    #[test]
    fn audit_note_discovers_hidden_pdf_and_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("Books/.pdf")).unwrap();
        std::fs::create_dir_all(root.join("Books/Guide to NumPy")).unwrap();

        std::fs::write(
            root.join("Books/Alice.md"),
            "# Chapter 1 — Alice\n\nThis is the opening chapter.\n",
        )
        .unwrap();
        std::fs::write(root.join("Books/.pdf/Alice.pdf"), b"%PDF-1.4\n").unwrap();
        let report = audit_note(root, "Books/Alice.md", None, None, None).unwrap();
        assert_eq!(report["pdf"]["path"], json!("Books/.pdf/Alice.pdf"));
        assert!(report.get("pdfCandidates").is_none());

        std::fs::write(
            root.join("Books/Guide to NumPy/Untitled.md"),
            "# Chapter 1 — NumPy\n\nThis is the opening chapter.\n",
        )
        .unwrap();
        std::fs::write(root.join("Books/.pdf/Guide to NumPy.pdf"), b"%PDF-1.4\n").unwrap();
        let report =
            audit_note(root, "Books/Guide to NumPy/Untitled.md", None, None, None).unwrap();
        assert_eq!(
            report["pdf"]["path"],
            json!("Books/.pdf/Guide to NumPy.pdf")
        );

        std::fs::write(
            root.join("Books/Other.md"),
            "# Chapter 1 — Other\n\nThis is the opening chapter.\n",
        )
        .unwrap();
        let report = audit_note(root, "Books/Other.md", None, None, None).unwrap();
        assert!(report["pdf"].is_null());
        assert!(report["words"].is_null());
        assert!(report["tables"].is_null());
        assert_eq!(
            report["pdfCandidates"],
            json!(["Books/.pdf/Alice.pdf", "Books/.pdf/Guide to NumPy.pdf"])
        );
        let summary = summarize_audit_report(&report);
        assert!(summary["tables"].is_null());
        assert_eq!(
            summary["pdfCandidates"],
            json!(["Books/.pdf/Alice.pdf", "Books/.pdf/Guide to NumPy.pdf"])
        );

        let cache = tempfile::tempdir().unwrap();
        let vault =
            orchid_core::Vault::open(root, cache.path(), orchid_core::VaultOptions::default())
                .unwrap();
        let resolved = resolve_vault_pdf(&vault, "Books/.pdf/Alice.pdf").unwrap();
        assert_eq!(
            resolved,
            root.join("Books/.pdf/Alice.pdf").canonicalize().unwrap()
        );
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/secret.pdf"), b"%PDF-1.4\n").unwrap();
        assert!(resolve_vault_pdf(&vault, ".git/secret.pdf").is_err());
    }

    #[test]
    fn audits_latex_balance_pdf_outline_and_md_lint_and_fixes_them() {
        let outline = vec![
            crate::pdf_kit::PdfOutlineEntry {
                level: 1,
                text: "1. Introduction".into(),
                page: Some(1),
            },
            crate::pdf_kit::PdfOutlineEntry {
                level: 2,
                text: "1.1 Tensors".into(),
                page: Some(3),
            },
            crate::pdf_kit::PdfOutlineEntry {
                level: 3,
                text: "1.1.1 Primitives".into(),
                page: Some(5),
            },
            crate::pdf_kit::PdfOutlineEntry {
                level: 2,
                text: "1.2 Missing Section".into(),
                page: Some(9),
            },
        ];

        let messy = "\n### 1 | Introduction\nIntro text with differen-\ntiable models.\n\n\n##1.1 Tensors\nText with $\\frac{a{b}$ and:\n$$\n\\begin{align}\nx = \\left( a + b\n\\end{aligned}\n$$\nNext paragraph.\n# 1.1.1 Primitives\nBody.\n";

        let before = audit_markdown_range(messy, None, None, None, None, None);
        assert!(before["equations"]["brokenLatex"].as_array().unwrap().len() >= 2);
        assert!(
            !before["structure"]["lintIssues"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            before["structure"]["hyphenSplits"],
            json!([{ "line": 3, "snippet": "differen-\\ntiable" }])
        );

        let (pdf_check, _) = audit::audit_pdf_outline(messy, &outline, &|_| true);
        assert_eq!(pdf_check["totalBookmarks"], json!(4));
        // Before fixing, `##1.1 Tensors` lacks a space so it's not a valid heading yet.
        assert_eq!(pdf_check["missingInNote"].as_array().unwrap().len(), 2);
        assert_eq!(pdf_check["levelMismatches"].as_array().unwrap().len(), 2);

        let (fixed, summary) =
            fix_markdown_with_outline(messy, &FixOptions::default(), Some(&outline));
        assert_eq!(summary.counts["pdfAlignedHeadings"], json!(2));
        assert_eq!(summary.counts["hyphenSplits"], json!(1));
        assert!(summary.counts["lintFixes"].as_u64().unwrap() >= 5);
        assert!(fixed.starts_with(
            "# 1. Introduction\n\nIntro text with differentiable models.\n\n## 1.1 Tensors\n\n"
        ));
        assert!(fixed.contains("\n\n### 1.1.1 Primitives\n\nBody.\n"));
        assert!(!fixed.contains("\n\n\n"));

        let after = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(after["structure"]["lintIssues"], json!([]));
        assert_eq!(after["structure"]["hyphenSplits"], json!([]));
        let (pdf_after, _) = audit::audit_pdf_outline(&fixed, &outline, &|_| true);
        assert_eq!(pdf_after["levelMismatches"], json!([]));
        assert_eq!(
            pdf_after["missingInNote"][0]["text"],
            json!("1.2 Missing Section")
        );
    }

    #[test]
    fn benchmark_code_heavy_book_preserves_all_code_blocks_with_zero_corruption() {
        let mut book = String::with_capacity(600_000);
        let mut expected_code_blocks = 0usize;
        for ch in 1..=10 {
            book.push_str(&format!("# {ch} | Systems Chapter {ch}\n"));
            for p in 1..=20 {
                let page = (ch - 1) * 20 + p;
                book.push_str("Systems Programming Running Header\n");
                book.push_str(&format!(
                    "See Fig. {ch}.{p} and `Fig. 99.9` for differen-\ntiable buffers ($x_{p} + y_{p}$).\n"
                ));
                book.push_str(&format!(
                    "```rust\n// # Not a heading, Fig. 1.1, Eq. (2), $PATH, a- b, | a | b |\nfn step_{page}(x: f64) -> f64 {{\n    let tag = \"$$ not math $$\";\n    x * 2.0\n}}\n```\n"
                ));
                expected_code_blocks += 1;
                book.push_str(&format!(
                    "![](.attachments/SysBook/p{page}-fig1.png)\n**Fig. {ch}.{p}:** Pipeline {page}.\n\n"
                ));
            }
        }
        let lines = book.lines().count();
        let t0 = Instant::now();
        let before = audit_markdown_range(&book, None, None, None, None, None);
        let audit_before_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let (fixed, summary) = fix_markdown(&book, &FixOptions::default());
        let fix_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        let after = audit_markdown_range(&fixed, None, None, None, None, None);
        let audit_after_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let before_issues: u64 = before["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["totalIssues"].as_u64())
            .sum();
        let after_issues: u64 = after["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["totalIssues"].as_u64())
            .sum();

        assert_eq!(
            fixed.matches("let tag = \"$$ not math $$\";").count(),
            expected_code_blocks
        );
        assert_eq!(
            fixed
                .matches("// # Not a heading, Fig. 1.1, Eq. (2), $PATH, a- b, | a | b |")
                .count(),
            expected_code_blocks
        );
        assert_eq!(fixed.matches("`Fig. 99.9`").count(), 200);
        assert_eq!(summary.counts["strippedHeaders"], json!(200));
        assert_eq!(summary.counts["hyphenSplits"], json!(200));
        assert_eq!(after["structure"]["lintIssues"], json!([]));
        assert_eq!(after["equations"]["brokenLatex"], json!([]));
        assert_eq!(after["crossRefs"]["abbreviatedFigRefs"], json!([]));
        assert_eq!(after_issues, 0);
        eprintln!(
            "[benchmark: code-heavy 200p] ({lines} lines, {} KB, {expected_code_blocks} code blocks): audit_before={audit_before_ms:.2}ms fix={fix_ms:.2}ms audit_after={audit_after_ms:.2}ms | issues: {before_issues} -> {after_issues} | code_corrupted: 0/{expected_code_blocks}",
            book.len() / 1024
        );
    }

    #[test]
    fn benchmark_math_heavy_paper_validates_complex_latex_and_theorem_refs() {
        let mut paper = String::with_capacity(500_000);
        for sec in 1..=10 {
            paper.push_str(&format!("# {sec} | Analysis Section {sec}\n"));
            for k in 1..=15 {
                paper.push_str("Journal of Mathematical Analysis\n");
                paper.push_str(&format!(
                    "> [!info] **Theorem {sec}.{k}**\n> For every $x \\in \\mathbb{{R}}^n$ with $\\|x\\|_2 \\le 1$, Eq. ({k}) holds.\n\n"
                ));
                paper.push_str(&format!(
                    "By Theorem {sec}.{k} and Eq. ({k}), we obtain:\n$$\n\\begin{{align}}\nf_{{{k}}}(x) &= \\left\\{{ \\frac{{\\partial L}}{{\\partial x}} \\right. \\\\\n&= \\sum_{{i=1}}^{{n}} \\alpha_i x_i \\quad ({k})\n\\end{{align}}\n$$\n"
                ));
            }
        }
        paper.push_str("$$\n\\begin{align}\ny = \\frac{1{2}\n\\end{aligned}\n$$\n");

        let lines = paper.lines().count();
        let t0 = Instant::now();
        let before = audit_markdown_range(&paper, None, None, None, None, None);
        let audit_before_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let (fixed, summary) = fix_markdown(
            &paper,
            &FixOptions {
                link_eq_refs: true,
                ..FixOptions::default()
            },
        );
        let fix_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        let after = audit_markdown_range(&fixed, None, None, None, None, None);
        let audit_after_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let before_issues: u64 = before["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["totalIssues"].as_u64())
            .sum();
        let after_issues: u64 = after["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["totalIssues"].as_u64())
            .sum();

        assert_eq!(summary.counts["equationTags"], json!(150));
        assert_eq!(summary.counts["linkedEqRefs"], json!(300));
        assert_eq!(summary.counts["strippedHeaders"], json!(150));
        assert_eq!(after["equations"]["unconvertedTags"], json!([]));
        assert_eq!(after["equations"]["brokenEqrefs"], json!([]));
        assert_eq!(after["crossRefs"]["brokenBoxRefs"], json!([]));
        assert_eq!(after["structure"]["lintIssues"], json!([]));
        assert_eq!(
            after["equations"]["brokenLatex"].as_array().unwrap().len(),
            1
        );
        assert_eq!(after_issues, 1);
        eprintln!(
            "[benchmark: math-heavy 150p] ({lines} lines, {} KB, 150 align/theorems): audit_before={audit_before_ms:.2}ms fix={fix_ms:.2}ms audit_after={audit_after_ms:.2}ms | issues: {before_issues} -> {after_issues} (1 intentional broken LaTeX caught, 0 false positives)",
            paper.len() / 1024
        );
    }

    #[test]
    fn fixes_ocr_unicode_ligatures_and_detects_detached_footnotes() {
        let input = "\
# Chapter 1

A di\u{FB00}erentiable\u{00A0}\u{FB01}lter with\u{200B} `keep_\u{FB01}_in_code`.

1. See Chapter 2 for the formal proof of convergence.

Normal ordered list:

1. See item one.
2. See item two.

```rust
let s = \"\u{FB01}lter\";
```
";
        let before = audit_markdown_range(input, None, None, None, None, None);
        assert_eq!(
            before["structure"]["unicodeArtifacts"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["detachedFootnotes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["detachedFootnotes"][0]["line"],
            json!(5)
        );

        let (fixed, summary) = fix_markdown(input, &FixOptions::default());
        assert_eq!(summary.counts["unicodeFixes"], json!(4));
        assert!(fixed.contains("A differentiable filter with `keep_\u{FB01}_in_code`."));
        assert!(fixed.contains("let s = \"\u{FB01}lter\";"));

        let after = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(after["structure"]["unicodeArtifacts"], json!([]));
    }

    #[test]
    fn groups_scattered_footnotes_under_bottom_heading_preserving_code_fences() {
        let input = "\
# Chapter 1

First claim[^1].

[^1]: First footnote
  continued on next line.

# Chapter 2

Second claim[^2].

[^2]: Second footnote.

```md
[^3]: Footnote inside code fence must stay put.
```

## References

- Author (2024). *Paper*.
";
        let (fixed, summary) = fix_markdown(input, &FixOptions::default());
        assert_eq!(summary.counts["groupedFootnotes"], json!(2));
        let refs_pos = fixed.find("## References").unwrap();
        let fn_pos = fixed.find("# Footnotes").unwrap();
        assert!(
            refs_pos < fn_pos,
            "Footnotes should be grouped at the bottom after References"
        );
        assert!(fixed[fn_pos..].contains("[^1]: First footnote\n  continued on next line."));
        assert!(fixed[fn_pos..].contains("[^2]: Second footnote."));
        assert!(fixed.contains("```md\n[^3]: Footnote inside code fence must stay put.\n```"));
    }

    #[test]
    fn fix_and_audit_handle_multibyte_utf8_without_panicking() {
        let input = "\
# 1 — Café & “Quotes”

See f“foo”, a—b, éé, α×β, and Fig. 1.2 (also fig 2.3 and Eq. (1)).

$$
\\alpha + \\beta = \\gamma \\quad (1)
$$
";
        let (fixed, summary) = fix_markdown(
            input,
            &FixOptions {
                link_eq_refs: true,
                ..FixOptions::default()
            },
        );
        assert_eq!(summary.counts["figNormalized"], json!(2));
        assert!(fixed.contains("Figure 1.2"));
        assert!(fixed.contains("figure 2.3"));
        assert!(fixed.contains("f“foo”, a—b, éé, α×β"));
        let report = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(report["crossRefs"]["abbreviatedFigRefs"], json!([]));
    }

    #[test]
    fn fix_unwraps_prose_dedups_lists_and_preserves_frontmatter_and_callouts() {
        let input = "\
---
title: Alice's Adventures
# yaml comment
---

Because the field is evolving quickly, I have tried to strike a good balance between

14

theory and code, historical considerations and recent trends.

Gather round, friends:
it's time for our beloved
Alice's Adventures in a
differentiable wonderland

1. 1. A single-item tensor ($n = 0$) is a scalar.
2. 2) Columns of values ($n = 1$) are vectors.
- - Bullet one.
- • Bullet two.

> [!info] **Example 1.1**
> $$x = 1$$
> ```python
> x = 1
> ```
> After code inside callout.
";
        let (fixed, summary) = fix_markdown(input, &FixOptions::default());
        assert_eq!(summary.counts["duplicateListMarkers"], json!(4));
        assert_eq!(summary.counts["strippedPageNumbers"], json!(1));
        assert!(summary.counts["unwrappedLines"].as_u64().unwrap() >= 4);
        assert!(fixed.starts_with("---\ntitle: Alice's Adventures\n# yaml comment\n---\n"));
        assert!(fixed.contains(
            "balance between theory and code, historical considerations and recent trends."
        ));
        assert!(fixed.contains("Gather round, friends: it's time for our beloved Alice's Adventures in a differentiable wonderland"));
        assert!(fixed.contains("1. A single-item tensor"));
        assert!(fixed.contains("2. Columns of values"));
        assert!(fixed.contains("- Bullet one."));
        assert!(fixed.contains("- Bullet two."));
        assert!(fixed.contains("> ```\n> After code inside callout."));

        let report = audit_markdown_range(&fixed, None, None, None, None, None);
        assert_eq!(report["structure"]["lintIssues"], json!([]));
    }

    fn write_fake_png(path: &Path, width: u32, height: u32) {
        let mut header = [0u8; 24];
        header[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        header[8..12].copy_from_slice(&13u32.to_be_bytes());
        header[12..16].copy_from_slice(b"IHDR");
        header[16..20].copy_from_slice(&width.to_be_bytes());
        header[20..24].copy_from_slice(&height.to_be_bytes());
        std::fs::write(path, header).unwrap();
    }

    #[test]
    fn digit_leading_inline_math_no_longer_false_positives() {
        let input = "Take $2 \\times 2$ windows with probability $1 - p$ and $10^4$ steps and $2c$ params.\n";
        let report = audit_markdown_range(input, None, None, None, None, None);
        assert_eq!(report["equations"]["unmatchedInlineMath"], json!([]));

        let broken = "Here is $x + 1 without closing.\n";
        let report_broken = audit_markdown_range(broken, None, None, None, None, None);
        assert_eq!(
            report_broken["equations"]["unmatchedInlineMath"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn icon_guard_and_tiny_image_callout_detection() {
        let dir = tempfile::tempdir().unwrap();
        let img_dir = dir.path().join("img");
        std::fs::create_dir_all(&img_dir).unwrap();
        write_fake_png(&img_dir.join("icon.png"), 105, 105);
        write_fake_png(&img_dir.join("plot.png"), 520, 380);

        let input = "![](img/icon.png)\n\n![](img/plot.png)\n\n**Figure 1.1:** Real plot.\n";
        let (fixed, summary) = fix_markdown_with_context(
            input,
            &FixOptions {
                group_figures: false,
                ..FixOptions::default()
            },
            None,
            Some(dir.path()),
            None,
        );
        assert_eq!(summary.counts["figureCallouts"], json!(1));
        assert!(fixed.contains("![](img/icon.png)\n\n> [!figure] Figure 1.1\n> ![](img/plot.png)"));

        let report = audit_markdown_range(&fixed, Some(dir.path()), None, None, None, None);
        assert_eq!(report["figures"]["iconLines"].as_array().unwrap().len(), 1);
        assert_eq!(report["figures"]["outsideFigureCalloutLines"], json!([]));
        assert_eq!(report["figures"]["tinyImagesInCallout"], json!([]));

        let bad_callout = "> [!figure]\n> ![](img/icon.png)\n>\n> **Figure 1.2:** Oops.\n";
        let bad_report =
            audit_markdown_range(bad_callout, Some(dir.path()), None, None, None, None);
        assert_eq!(
            bad_report["figures"]["tinyImagesInCallout"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn audits_and_fixes_code_tags_bold_math_fig_dots_and_extra_structure() {
        let input = r#"# A | Probability theory

See Figure F.1.1 and Figure F9.4.

$$H \sim (t, c')$$

$$\mathbf{A} = \mathbf{P}\mathbf{\Lambda}\mathbf{P}^{-1}$$

$$\bar{\mathbf{s}}_i = \Lambda \bar{\mathbf{s}}_{i-1} + \mathbf{XW}$$

```
import torch
X = torch.randn((2, 2))
```

```
https://example.com/demo
```

# **Box C.1.1:** *Sample box.*

<table border="1"><tr><td>a</td></tr></table> trailing text.

$$
KG21
$$

](#), more text.

1. 2. Second item.

---

<sup>1</sup>A page-bottom footnote.
"#;
        let before = audit_markdown_range(input, None, None, None, None, None);
        assert_eq!(
            before["structure"]["untaggedCodeBlocks"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            before["structure"]["untaggedCodeBlocks"][0]["suggestedLanguage"],
            json!("python")
        );
        assert_eq!(
            before["structure"]["untaggedCodeBlocks"][1]["suggestedLanguage"],
            json!("url")
        );
        assert_eq!(
            before["structure"]["htmlTables"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            before["structure"]["htmlTables"][0]["trailingText"],
            json!("trailing text.")
        );
        assert_eq!(
            before["structure"]["brokenCitations"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["headingStyleBoxes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            before["structure"]["missingDotFigRefs"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(before["structure"]["inlineSupFootnotes"]["count"], json!(1));
        assert!(
            before["equations"]["boldMathReview"]
                .as_array()
                .unwrap()
                .len()
                >= 2
        );

        let (fixed, summary) = fix_markdown(input, &FixOptions::default());
        assert_eq!(summary.counts["taggedCodeBlocks"], json!(1));
        assert_eq!(summary.counts["boldMathFixes"], json!(0));
        assert_eq!(summary.counts["duplicateListMarkers"], json!(1));
        assert!(fixed.contains("```python\nimport torch"));
        assert!(fixed.contains("<https://example.com/demo>"));
        assert!(fixed.contains("\\mathbf{XW}"));
        assert!(fixed.contains("Figure F.9.4"));
        assert!(fixed.contains("2. Second item."));

        // Appendix prefix normalization matches PDF bookmark text.
        assert_eq!(
            normalize_heading_key("A | Probability theory"),
            normalize_heading_key("Probability theory")
        );
        assert_eq!(
            normalize_heading_key("A.1 Basic laws of probability"),
            normalize_heading_key("Basic laws of probability")
        );
        assert_eq!(
            normalize_heading_key("B. 1D universal approximation"),
            normalize_heading_key("1D universal approximation")
        );
    }

    #[test]
    fn detects_glued_sup_footnote_prose_and_mid_sentence_page_breaks() {
        let md = r#"---
title: Sample
---

We show strong generalization capabilities and a

---

<sup>1</sup><https://example.com/a>.

<sup>2</sup><https://example.com/b> fascinating low dependency on pure memorization.
"#;
        let report = audit_markdown_range(md, None, None, None, None, None);
        let glued = report["structure"]["gluedSupFootnoteProse"]
            .as_array()
            .unwrap();
        let breaks = report["structure"]["midSentencePageBreaks"]
            .as_array()
            .unwrap();
        assert_eq!(glued.len(), 1);
        assert!(
            glued[0]["snippet"]
                .as_str()
                .unwrap()
                .starts_with("fascinating low dependency")
        );
        assert_eq!(breaks.len(), 1);
        assert!(
            breaks[0]["prevTail"]
                .as_str()
                .unwrap()
                .ends_with("capabilities and a")
        );
    }

    #[test]
    fn detects_comma_list_math_reproduced_caption_and_books_hidden_pdf() {
        let md = "Indexed along $1, 2, \\dots, 2k+1$ smoothly.\n\n> [!figure] Figure F.9.5\n> ![](img/p.png)\n>\n> *Reproduced from [HZRS16].* **Figure 1:** Error vs Figure 4 in [HZRS16].\n";
        let report = audit_markdown_range(md, None, None, None, None, None);
        assert_eq!(report["equations"]["unmatchedInlineMath"], json!([]));
        assert_eq!(report["crossRefs"]["brokenFigureRefs"], json!([]));

        let dir = tempfile::tempdir().unwrap();
        let books_pdf = dir.path().join("Books").join(".pdf");
        std::fs::create_dir_all(&books_pdf).unwrap();
        let pdf_file =
            books_pdf.join("Alice's Adventures in a Differentiable Wonderland A primer (353).pdf");
        std::fs::write(&pdf_file, b"%PDF-1.4").unwrap();
        let note_file = dir
            .path()
            .join("Alice's Adventures in a differentiable wonderland 3.md");
        std::fs::write(&note_file, "# Intro\n").unwrap();
        let canon_root = dir.path().canonicalize().unwrap();
        let (found, info) =
            discover_companion_pdf(&canon_root, &note_file.canonicalize().unwrap(), None);
        assert!(found.is_some());
        assert!(
            info["path"]
                .as_str()
                .unwrap()
                .starts_with("Books/.pdf/Alice's Adventures")
        );
    }

    #[test]
    fn auto_fixes_untitled_callouts_html_tables_citations_multiline_captions_and_summary() {
        let md = r#"See Figure F.1.1, Figure F.2.3, and Equinox [

$$
KG21
$$

](#).

> [!figure]
> ![560](img/p1.png)
>
> **Figure F.1.1:** Training cost.

**Figure F.2.3:**
Saddle point plot.

![](img/p2.png)

<table border="1"> <thead> <tr> <th>A</th> <th>B</th> </tr> </thead> <tbody> <tr> <th>Row</th> <td>1</td> </tr> </tbody> </table> trailing text.

1. 4. Fourth item.

$$W = \begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix}$$

$$MHA(X) = X$$
"#;
        let before = audit_markdown_range(md, None, None, None, None, None);
        let summary = summarize_audit_report(&before);
        assert_eq!(summary["counts"]["structure.htmlTables"], json!(1));
        assert_eq!(summary["counts"]["structure.brokenCitations"], json!(1));
        assert!(
            summary["counts"]["equations.boldMathReview"]
                .as_u64()
                .unwrap()
                >= 2
        );

        let (fixed, fix_sum) = fix_markdown(md, &FixOptions::default());
        assert_eq!(fix_sum.counts["promotedCallouts"], json!(1));
        assert_eq!(fix_sum.counts["convertedHtmlTables"], json!(1));
        assert_eq!(fix_sum.counts["repairedCitations"], json!(1));
        assert_eq!(fix_sum.counts["duplicateListMarkers"], json!(1));
        assert!(fixed.contains("> [!figure] Figure F.1.1"));
        assert!(
            fixed.contains("> [!figure] Figure F.2.3\n> ![](img/p2.png)\n>\n> Saddle point plot.")
        );
        assert!(fixed.contains("Equinox [KG21](#)."));
        assert!(fixed.contains("| A | B |\n| --- | --- |\n| **Row** | 1 |\n\ntrailing text."));
        assert!(fixed.contains("4. Fourth item."));
    }
}

#[tauri::command]
pub async fn textbook_preview<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    text: String,
    remove_outputs: Option<bool>,
) -> orchid_api::CmdResult<Value> {
    use orchid_api::CmdError;
    use tauri::Manager;
    crate::commands::blocking(move || {
        let vault = app.state::<crate::shell::Shell>().vault()?;
        let (root, note) = resolve_vault_note(vault.root(), &path).map_err(CmdError::Internal)?;
        guard::require_book(&text).map_err(CmdError::Internal)?;
        let (pdf, info) = discover_companion_pdf(&root, &note, None);
        let (outline, source) = load_pdf_for_fix(
            pdf.as_deref(),
            true,
            true,
            text.contains('$') || text.contains("```"),
        );
        let opts = FixOptions {
            remove_outputs: remove_outputs.unwrap_or(true),
            ..FixOptions::default()
        };
        let (mut candidate, mut summary) = fix::checked_pass(
            &text,
            &opts,
            outline.as_deref().map(Vec::as_slice),
            note.parent(),
            source.as_deref(),
        )
        .map_err(CmdError::Internal)?;
        if tables::remaining(&candidate).is_some() {
            return Err(CmdError::Internal(
                "An HTML table requires review before applying changes.".into(),
            ));
        }
        let (stable, report) = if candidate == text {
            (true, summary.quality.clone())
        } else {
            let (mut again, more) = fix::checked_pass(
                &candidate,
                &opts,
                outline.as_deref().map(Vec::as_slice),
                note.parent(),
                source.as_deref(),
            )
            .map_err(CmdError::Internal)?;
            let mut repeat_quality = more.quality;
            if again != candidate && !more.corrected.is_empty() {
                summary.bold_evidence.extend(more.bold_evidence);
                candidate = again;
                let (third, third_summary) = fix::checked_pass(
                    &candidate,
                    &opts,
                    outline.as_deref().map(Vec::as_slice),
                    note.parent(),
                    source.as_deref(),
                )
                .map_err(CmdError::Internal)?;
                again = third;
                repeat_quality = third_summary.quality;
            }
            (candidate == again, repeat_quality)
        };
        let audit = audit::with_source(
            &candidate,
            note.parent(),
            note.file_stem().and_then(|s| s.to_str()),
            source.as_deref(),
            None,
            None,
        );
        let mut chapters = audit::chapter_review(&audit, &report);
        let mut evidence = summary.quality["evidence"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for item in summary.quality["repairs"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(summary.bold_evidence.iter())
        {
            if item["confidence"] == "source-confirmed" {
                evidence.push(json!([item["before"], item["after"], item["page"]]));
            }
        }
        let changes = similar::TextDiff::configure()
            .algorithm(similar::Algorithm::Patience)
            .diff_lines(&text, &candidate);
        let mut hunks = Vec::new();
        let mut findings = queue::build(&candidate, &audit, &report);
        if let Some(source) = &source {
            queue::locate(&mut findings, &candidate, source.layout());
        }
        let mut anchors = vec![1; candidate.lines().count() + 2];
        for op in changes.ops() {
            let (tag, old, new) = op.as_tag_tuple();
            for idx in new.clone() {
                anchors[idx + 1] =
                    old.start + 1 + (idx - new.start).min(old.len().saturating_sub(1));
            }
            if tag != similar::DiffTag::Equal {
                let before: String = old.clone().filter_map(|i| changes.old_slice(i)).collect();
                let after: String = new.filter_map(|i| changes.new_slice(i)).collect();
                hunks.push(json!({"line": old.start + 1, "before": before, "after": after}));
            }
        }
        for chapter in &mut chapters {
            chapter["originalLine"] = json!(
                chapter["line"]
                    .as_u64()
                    .and_then(|n| anchors.get(n as usize))
            );
        }
        for finding in &mut findings {
            finding["line"] = json!(
                finding["line"]
                    .as_u64()
                    .and_then(|n| anchors.get(n as usize))
            );
        }
        Ok(json!({
            "pdf": info,
            "candidate": candidate,
            "changes": hunks,
            "findings": findings,
            "chapters": chapters,
            "stable": stable,
            "preservation": summary.quality["preservation"],
            "sections": report["native"]["sections"],
            "evidence": evidence,
            "math": report["math"],
            "unavailable": report["unavailable"],
        }))
    })
    .await
}

#[cfg(test)]
mod regression;

#[cfg(test)]
mod benchmark;
