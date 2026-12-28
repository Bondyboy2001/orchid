use super::*;
use orchid_core::{Vault, WriteOutcome};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    line: usize,
    before: String,
    after: String,
    page: usize,
    reason: String,
}

fn apply(text: &str, edits: &[Edit], pages: usize) -> Result<String, String> {
    if !(1..=20).contains(&edits.len()) {
        return Err("Provide 1–20 source-confirmed repairs.".into());
    }
    let starts: Vec<_> = std::iter::once(0)
        .chain(text.match_indices('\n').map(|(n, _)| n + 1))
        .collect();
    let mut ranges = vec![];
    for edit in edits {
        if edit.line == 0
            || edit.line > starts.len()
            || !(1..=pages).contains(&edit.page)
            || edit.reason.trim().is_empty()
            || edit.before.trim().is_empty()
            || edit.after.trim().is_empty()
            || edit.after.contains('\0')
            || edit.before == edit.after
            || edit.before.len().max(edit.after.len()) > 4096
        {
            return Err(format!(
                "Invalid repair or source page at line {}.",
                edit.line
            ));
        }
        let start = starts[edit.line - 1];
        let end = starts.get(edit.line).copied().unwrap_or(text.len());
        let mut matches = text[start..]
            .match_indices(&edit.before)
            .take_while(|(n, _)| start + n < end);
        let Some((n, _)) = matches.next() else {
            return Err(format!("Text changed at line {}. Re-audit.", edit.line));
        };
        if matches.next().is_some() {
            return Err(format!(
                "Ambiguous match at line {}. Include more context.",
                edit.line
            ));
        }
        ranges.push((start + n, start + n + edit.before.len(), &edit.after));
    }
    ranges.sort_by_key(|r| r.0);
    let mut candidate = text.to_owned();
    let mut bound = text.len();
    for (start, end, after) in ranges.into_iter().rev() {
        if end > bound {
            return Err("Repairs overlap. Submit one replacement for that passage.".into());
        }
        candidate.replace_range(start..end, after);
        bound = start;
    }
    Ok(candidate)
}

fn is_continuation_notice(gap: &str) -> bool {
    let trimmed = gap.trim();
    if trimmed.is_empty() || trimmed == continuations::page_break_notices() {
        return true;
    }
    let lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() || lines.len() > 2 {
        return false;
    }
    lines.iter().all(|line| {
        if line.len() > 80 {
            return false;
        }
        let lower = line.to_ascii_lowercase();
        lower.contains("continues on next page")
            || lower.contains("continued from previous page")
            || lower.ends_with("(continued)")
            || lower.ends_with("(cont.)")
            || lower == "continued"
    })
}

fn listing_continuation_parts(edit: &Edit) -> Option<(String, String)> {
    let (open_line, rest_all) = edit.before.split_once('\n')?;
    let tag = open_line.strip_prefix("```")?;
    if tag.contains(char::is_whitespace) || tag.contains('`') {
        return None;
    }
    let opener = format!("```{tag}\n");
    fn body<'a>(opener: &str, s: &'a str) -> Option<&'a str> {
        let code = s.strip_prefix(opener)?.strip_suffix("\n```")?;
        (!code.trim().is_empty() && !code.contains("```") && !code.contains("~~~")).then_some(code)
    }
    let (first, rest) = rest_all.split_once("\n```\n")?;
    let (gap, last) = rest.split_once(&opener)?;
    if !is_continuation_notice(gap) {
        return None;
    }
    let a = format!("{opener}{first}\n```");
    let b = format!("{opener}{last}");
    let (left, right, joined) = (
        body(&opener, &a)?,
        body(&opener, &b)?,
        body(&opener, &edit.after)?,
    );
    left.lines()
        .chain(right.lines())
        .map(str::trim_start)
        .eq(joined.lines().map(str::trim_start))
        .then(|| (tag.to_owned(), gap.trim().to_owned()))
}

fn listing_continuation(edit: &Edit) -> Option<String> {
    listing_continuation_parts(edit).map(|(tag, _)| tag)
}

fn retag(text: &str, edit: &Edit) -> bool {
    let Some(tag) = edit.after.strip_prefix("```") else {
        return false;
    };
    if tag.is_empty()
        || !edit.before.starts_with("```")
        || !edit.before[3..]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '_'))
    {
        return false;
    }
    use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag};
    let Some(offset) = std::iter::once(0)
        .chain(text.match_indices('\n').map(|(i, _)| i + 1))
        .nth(edit.line - 1)
    else {
        return false;
    };
    Parser::new(text).into_offset_iter().any(|(event, span)| {
        if span.start != offset
            || !matches!(
                event,
                Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(_)))
            )
        {
            return false;
        }
        let Some((opening, rest)) = text[span].split_once('\n') else {
            return false;
        };
        opening == edit.before
            && rest
                .strip_suffix("\n```")
                .is_some_and(|body| !body.trim().is_empty() && review::valid_retag(tag, body))
    })
}

fn is_verified_new_attachment(markup: &str, vault_root: &Path, note_dir: &Path) -> bool {
    use percent_encoding::percent_decode_str;
    use pulldown_cmark::{Event, Parser, Tag};
    let mut dest = None;
    for event in Parser::new(markup) {
        if let Event::Start(Tag::Image { dest_url, .. }) = event {
            if dest.is_some() {
                return false;
            }
            dest = Some(dest_url.into_string());
        }
    }
    let Some(raw) = dest else {
        return false;
    };
    let raw = raw.as_str();
    if raw.is_empty()
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.contains("://")
        || raw.starts_with("data:")
    {
        return false;
    }
    let decoded = percent_decode_str(raw).decode_utf8_lossy().into_owned();
    let rel = Path::new(&decoded);
    if rel
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return false;
    }
    if !decoded.starts_with(".attachments/") {
        return false;
    }
    let ext_ok = rel.extension().and_then(|e| e.to_str()).is_some_and(|e| {
        matches!(
            e.to_ascii_lowercase().as_str(),
            "png" | "jpg" | "jpeg" | "webp"
        )
    });
    if !ext_ok {
        return false;
    }
    let Ok(canon_root) = vault_root.canonicalize() else {
        return false;
    };
    let candidate = note_dir.join(rel);
    candidate
        .canonicalize()
        .ok()
        .is_some_and(|p| p.starts_with(&canon_root) && p.is_file())
}

/// Ensure every existing image in `orig` is preserved verbatim in `cand`
/// (both slices are sorted by `protected_blocks`). When `attachment_dirs` is
/// provided, newly added local `.attachments/` image files inside the vault are
/// allowed so extracted figures can replace `[Paste Figure N here]` placeholders.
fn images_preserved(orig: &[&str], cand: &[&str], attachment_dirs: Option<(&Path, &Path)>) -> bool {
    if orig == cand {
        return true;
    }
    let Some((vault_root, note_dir)) = attachment_dirs else {
        return false;
    };
    let mut i = 0;
    let mut j = 0;
    while j < cand.len() {
        if i < orig.len() && orig[i] == cand[j] {
            i += 1;
            j += 1;
        } else if is_verified_new_attachment(cand[j], vault_root, note_dir) {
            j += 1;
        } else {
            return false;
        }
    }
    i == orig.len()
}

/// Whether the fences changed only by whole blocks added with a passage the note had lost.
fn restores_listings(text: &str, before: &[String], after: &[String], edits: &[Edit]) -> bool {
    let fence = |l: &&str| l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~");
    let mut rest = after.iter();
    before.iter().all(|f| rest.any(|a| a == f))
        && edits.iter().all(|e| {
            let count = |s: &str| s.lines().filter(fence).count();
            let (old, new) = (count(&e.before), count(&e.after));
            // Between blocks, with every added fence closed, and nothing taken away.
            old == new
                || new > old
                    && (new - old).is_multiple_of(2)
                    && text.lines().take(e.line - 1).filter(fence).count() % 2 == old % 2
                    && (e.after.starts_with(&e.before) || e.after.ends_with(&e.before))
        })
}

fn fence_rejection_hint(edits: &[Edit]) -> Option<String> {
    if edits.iter().any(|e| {
        e.before.starts_with("```") && e.after.starts_with("```") && !e.before.contains('\n')
    }) {
        return Some(format!(
            "Code retag rejected: send retags in a separate batch matching only the opening ``` line with valid syntax and a supported tag ({}). No changes saved.",
            review::accepted_retag_tags()
        ));
    }
    if edits
        .iter()
        .any(|e| e.before.starts_with("```") && e.before.contains("\n```\n"))
    {
        return Some(
            "Split code continuation rejected: send a single-edit batch (edits.len() == 1) replacing both complete adjacent fences of the same language across whitespace or a printed continuation notice, preserving lines in order (leading indentation only) without introducing syntax errors. No changes saved."
                .into(),
        );
    }
    None
}

fn verify_batch(
    text: &str,
    candidate: &str,
    pdf: &PdfText,
    join_lang: Option<&str>,
    tag_only: bool,
    attachment_dirs: Option<(&Path, &Path)>,
    edits: &[Edit],
) -> Result<Value, String> {
    let join = join_lang.is_some();
    guard::require_book(candidate)?;
    let fences = |s: &str| {
        s.lines()
            .filter(|l| l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~"))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let (orig_imgs, orig_code) = protected_blocks(text);
    let (cand_imgs, cand_code) = protected_blocks(candidate);
    let allowed_dirs = if join || tag_only {
        None
    } else {
        attachment_dirs
    };
    if (tag_only && orig_code != cand_code)
        || (!join
            && !tag_only
            && fences(text) != fences(candidate)
            && !restores_listings(text, &fences(text), &fences(candidate), edits))
        || fix::html_images()
            .find_iter(text)
            .map(|m| m.as_str())
            .ne(fix::html_images().find_iter(candidate).map(|m| m.as_str()))
        || !images_preserved(&orig_imgs, &cand_imgs, allowed_dirs)
    {
        if !join
            && !tag_only
            && fences(text) != fences(candidate)
            && let Some(hint) = fence_rejection_hint(edits)
        {
            return Err(hint);
        }
        return Err("Image markup or fence boundaries changed. No changes saved.".into());
    }
    let baseline = if join
        && let Some((_, notice)) = edits.first().and_then(listing_continuation_parts)
        && !notice.is_empty()
    {
        std::borrow::Cow::Owned(text.replacen(&notice, "", 1))
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    let preservation = guard::preserve_manual(&baseline, candidate)?;
    let check = |s: &str| -> Result<_, String> {
        let audit = audit_markdown_range(s, None, None, None, None, None);
        let quality = quality::inspect(s, pdf, &FixOptions::default()).1;
        if !quality["unavailable"].is_null() || !quality["math"]["unavailable"].is_null() {
            return Err("Validation unavailable. No changes saved.".into());
        }
        let mut issues = std::collections::BTreeMap::new();
        for row in queue::build(s, &audit, &quality) {
            if row["priority"] == "P0" || row["priority"] == "P1" || row["priority"] == "P2" {
                for message in row["message"].as_str().unwrap_or("").split(" · ") {
                    if message == queue::GREEK_HINT || message == cell_quality::LINE_UNMATCHED {
                        *issues
                            .entry("All PDF code differences".to_owned())
                            .or_insert(0usize) += 1;
                    }
                    if message != queue::GREEK_HINT {
                        *issues.entry(message.to_owned()).or_insert(0usize) += 1;
                    }
                }
            }
        }
        Ok((
            issues,
            quality["stats"]["syntaxErrors"].as_u64().unwrap_or(0),
        ))
    };
    let (before_res, after_res) = std::thread::scope(|s| {
        let left = s.spawn(|| check(text));
        let right = check(candidate);
        (left.join().unwrap(), right)
    });
    let (before, old_errors) = before_res?;
    let (after, new_errors) = after_res?;
    if let Some(lang) = join_lang {
        let is_python = matches!(lang, "python" | "py");
        if candidate == text
            || new_errors > old_errors
            || (is_python && old_errors > 0 && new_errors >= old_errors)
        {
            return Err("Joining split code fragments must not introduce syntax errors (and for Python must reduce existing ones).".into());
        }
    }
    for (message, count) in &after {
        if count > before.get(message).unwrap_or(&0) {
            return Err(format!(
                "New validation finding: {message}. No changes saved."
            ));
        }
    }
    Ok(preservation)
}

pub(crate) fn repair(vault: &Vault, path: &str, args: &Value) -> Result<Value, String> {
    let (root, note) = resolve_vault_note(vault.root(), path)?;
    let source = vault.read(path).map_err(|e| e.to_string())?;
    if args["revision"].as_str() != Some(&source.hash) {
        return Err("Stale audit revision. Re-audit before repairing.".into());
    }
    guard::require_book(&source.text)?;
    let (pdf, info) = discover_companion_pdf(&root, &note, args["pdf_path"].as_str());
    let file = pdf.ok_or("Manual repairs require a matching companion PDF.")?;
    let pages = info["pages"]
        .as_u64()
        .ok_or("Cannot verify PDF page numbers.")?;
    let edits: Vec<Edit> =
        serde_json::from_value(args["edits"].clone()).map_err(|e| e.to_string())?;
    for field in ["plan", "verification"] {
        if args[field].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(format!("Provide {field} before previewing manual changes."));
        }
    }
    let candidate = apply(&source.text, &edits, pages as usize)?;
    let layout = PdfText::of(&file);
    let join_lang = (edits.len() == 1)
        .then(|| listing_continuation(&edits[0]))
        .flatten()
        .filter(|lang| {
            source.text.lines().nth(edits[0].line - 1) == Some(format!("```{lang}").as_str())
        });
    let join = join_lang.is_some();
    let tag_only = edits.iter().all(|e| retag(&source.text, e));
    use std::hash::{Hash, Hasher};
    let stamp = recovery::file_stamp(&file);
    let mut digest = std::hash::DefaultHasher::new();
    (
        &source.hash,
        &file,
        stamp,
        &candidate,
        args["edits"].to_string(),
        args["plan"].to_string(),
        args["verification"].to_string(),
        join,
        tag_only,
    )
        .hash(&mut digest);
    let id = format!("{:016x}", digest.finish());
    let preview = args["dry_run"].as_bool().unwrap_or(true);
    if !preview && args["preview_id"].as_str() != Some(id.as_str()) {
        return Err("Preview the exact plan, revision, PDF and edits first.".into());
    }
    static VERIFIED: std::sync::LazyLock<std::sync::Mutex<Vec<(String, Value)>>> =
        std::sync::LazyLock::new(std::sync::Mutex::default);
    let cached = if !preview {
        VERIFIED
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k == &id)
            .map(|(_, v)| v.clone())
    } else {
        None
    };
    let preservation = match cached {
        Some(p) => p,
        None => {
            let note_dir = note.parent().unwrap_or(root.as_path());
            let p = verify_batch(
                &source.text,
                &candidate,
                &layout,
                join_lang.as_deref(),
                tag_only,
                Some((&root, note_dir)),
                &edits,
            )?;
            if preview {
                let mut cache = VERIFIED.lock().unwrap();
                cache.retain(|(k, _)| k != &id);
                if cache.len() >= 8 {
                    cache.remove(0);
                }
                cache.push((id.clone(), p.clone()));
            }
            p
        }
    };
    let line_delta = candidate.lines().count() as isize - source.text.lines().count() as isize;
    let mut new_revision = Value::Null;
    if !preview {
        resolve_vault_note(vault.root(), path)?;
        let WriteOutcome::Written { hash } = vault
            .write(path, &candidate, &source.hash)
            .map_err(|e| e.to_string())?
        else {
            return Err("The note changed during review. No changes saved.".into());
        };
        new_revision = json!(hash);
    }
    if !preview && vault.read(path).map_err(|e| e.to_string())?.text != candidate {
        return Err("Book changed after saving. Re-audit before continuing.".into());
    }
    Ok(json!({
        "dryRun": preview,
        "previewId": id,
        "readBack": !preview,
        "verified": edits.len(),
        "newRevision": new_revision,
        "lineDelta": line_delta,
        "preservation": preservation,
        "pdf": info,
        "repairs": edits.iter().map(|e| json!({"line": e.line, "page": e.page, "reason": e.reason})).collect::<Vec<_>>()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn edit(line: usize, before: &str, after: &str) -> Edit {
        Edit {
            line,
            before: before.into(),
            after: after.into(),
            page: 1,
            reason: "Source comparison".into(),
        }
    }
    #[test]
    fn tag_changes_require_the_whole_opening_and_valid_code() {
        let note = "```python\nimport { color } from 'palette';\n```";
        assert!(retag(note, &edit(1, "```python", "```javascript")));
        assert!(!retag(note, &edit(3, "```", "```javascript")));
        assert!(!retag(note, &edit(1, "```python", "```unknown")));
        assert!(!retag(
            note,
            &edit(1, "```python", "```javascript\nextra()")
        ));
        assert!(!retag("```\n\n```", &edit(1, "```", "```python")));
        assert!(!retag(
            "```\nlet = ;\n```",
            &edit(1, "```", "```javascript")
        ));
    }

    #[test]
    fn rejects_stale_ambiguous_overlapping_and_unlocated_changes() {
        let s = "word word\nfirst second";
        assert!(apply(s, &[edit(1, "word", "X")], 1).is_err());
        assert!(apply(s, &[edit(2, "word", "X")], 1).is_err());
        assert!(apply(s, &[edit(2, "first", "X"), edit(2, "first second", "Y")], 1).is_err());
        assert!(apply(s, &[edit(2, "first", "X")], 0).is_err());
        assert_eq!(
            apply(s, &[edit(2, "second", "2"), edit(2, "first", "1")], 1).unwrap(),
            "word word\n1 2"
        );
    }
    #[test]
    fn continuation_must_keep_both_bodies_and_improve_syntax() {
        let before = "```python\ndef f(x):\n    if x:\n```\n\n```python\n    return 1\n```";
        let after = "```python\ndef f(x):\n    if x:\n        return 1\n```";
        assert_eq!(
            listing_continuation(&edit(1, before, after)).as_deref(),
            Some("python")
        );
        assert!(listing_continuation(&edit(1, before, &after.replace("1", "2"))).is_none());
        assert!(
            listing_continuation(&edit(1, &before.replace("\n\n", "\nKeep this\n"), after))
                .is_none()
        );
        let rust_before = "```rust\nfn sum(xs: &[i32]) -> i32 {\n```\n\nListing 2.1 (continued)\n\n```rust\n    xs.iter().sum()\n}\n```";
        let rust_after = "```rust\nfn sum(xs: &[i32]) -> i32 {\n    xs.iter().sum()\n}\n```";
        assert_eq!(
            listing_continuation(&edit(1, rust_before, rust_after)).as_deref(),
            Some("rust")
        );
        let book = format!(
            "# Chapter 1\n\n{}\n\n{before}",
            "Here is a simple instructional passage about functions. ".repeat(100)
        );
        let fixed = book.replace(before, after);
        assert!(
            verify_batch(
                &book,
                &fixed,
                &PdfText::default(),
                Some("python"),
                false,
                None,
                &[]
            )
            .is_ok()
        );
        assert!(verify_batch(&book, &fixed, &PdfText::default(), None, false, None, &[]).is_err());
        assert!(
            verify_batch(
                &fixed,
                &fixed,
                &PdfText::default(),
                Some("python"),
                false,
                None,
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn retag_supports_config_output_and_deliberate_fragments() {
        assert!(retag(
            "```python\n[package]\nname = \"demo\"\n```",
            &edit(1, "```python", "```toml")
        ));
        assert!(retag(
            "```python\n$ cargo test\nrunning 1 test\n```",
            &edit(1, "```python", "```console")
        ));
        assert!(retag(
            "```\nlet mut v = Vec::new();\n// ...\nv.push(1);\n```",
            &edit(1, "```", "```rust")
        ));
        assert!(retag(
            "```\nint x = 1;\nreturn x;\n```",
            &edit(1, "```", "```cpp")
        ));
    }

    #[test]
    fn manual_verification_detects_data_loss_and_new_errors() {
        let s = "# Chapter 1\n\nThis is a long introductory passage about the methods.\n\n![a](a.png)\n\n~~~python\nexample(42)\n~~~\n\n$$x=1+2\\tag{1}$$";
        for bad in [
            s.replace("a.png", "b.png"),
            s.replace("example(42)", "example("),
            s.replace("long introductory passage", ""),
            s.replace("\\tag{1}", ""),
            s.replace("~~~python", "~~~text"),
        ] {
            assert!(
                verify_batch(s, &bad, &PdfText::default(), None, false, None, &[]).is_err(),
                "{bad}"
            );
        }
        assert!(
            verify_batch(
                s,
                &s.replace("1+2", "1-2"),
                &PdfText::default(),
                None,
                false,
                None,
                &[]
            )
            .is_ok()
        );
    }

    #[test]
    fn a_lost_passage_comes_back_with_its_listing() {
        let book = format!(
            "# Chapter 1\n\n{}\n\n~~~rust\nfn a() {{}}\n~~~\n\n## Macros",
            "This is a long introductory passage about the methods. ".repeat(100)
        )
        .replace("~~~", "```");
        let listing = "We can use a trait object:\n\n```rust\nfn b() {}\n```\n\n";
        let verify = |edit: Edit| {
            let fixed = apply(&book, std::slice::from_ref(&edit), 1).unwrap();
            verify_batch(
                &book,
                &fixed,
                &PdfText::default(),
                None,
                false,
                None,
                &[edit],
            )
        };
        let saved = verify(edit(9, "## Macros", &format!("{listing}## Macros")));
        assert!(saved.is_ok(), "{saved:?}");
        // Not inside another listing, not left open, and not in place of other text.
        assert!(verify(edit(6, "fn a() {}", &format!("{listing}fn a() {{}}"))).is_err());
        assert!(verify(edit(9, "## Macros", "```rust\nfn b() {}\n\n## Macros")).is_err());
        assert!(verify(edit(9, "## Macros", listing)).is_err());
    }

    #[test]
    fn manual_verification_allows_only_verified_new_attachment_images() {
        let dir = tempfile::tempdir().unwrap();
        let note_dir = dir.path().join("Books");
        let att_dir = note_dir.join(".attachments/My Book");
        std::fs::create_dir_all(&att_dir).unwrap();
        std::fs::write(att_dir.join("p1-fig1.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let orig = format!(
            "# Chapter 1\n\n{}\n\n![a](a.png)\n\n> [!figure] Figure 1\n> [Paste Figure 1 here]",
            "This is a long introductory passage about the methods. ".repeat(100)
        );
        let good = orig.replace(
            "> [Paste Figure 1 here]",
            "> ![Figure 1](.attachments/My%20Book/p1-fig1.png)",
        );
        let missing = orig.replace(
            "> [Paste Figure 1 here]",
            "> ![Figure 1](.attachments/My%20Book/missing.png)",
        );
        let external = orig.replace(
            "> [Paste Figure 1 here]",
            "> ![Figure 1](https://example.com/fig1.png)",
        );
        let dirs = Some((dir.path(), note_dir.as_path()));
        let res = verify_batch(&orig, &good, &PdfText::default(), None, false, dirs, &[]);
        assert!(res.is_ok(), "expected ok, got: {res:?}");
        assert!(
            verify_batch(&orig, &missing, &PdfText::default(), None, false, dirs, &[]).is_err()
        );
        assert!(
            verify_batch(
                &orig,
                &external,
                &PdfText::default(),
                None,
                false,
                dirs,
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn rejected_retag_includes_supported_tags_hint() {
        let book = format!(
            "# Chapter 1\n\n{}\n\n```python\nlet x = 1;\n```",
            "This is a long introductory passage about the methods. ".repeat(100)
        );
        let fixed = book.replace("```python", "```unknown");
        let err = verify_batch(
            &book,
            &fixed,
            &PdfText::default(),
            None,
            false,
            None,
            &[edit(5, "```python", "```unknown")],
        )
        .unwrap_err();
        assert!(err.contains("rs/rust"), "{err}");
        assert!(err.contains("js/javascript"), "{err}");
    }
}

#[test]
fn audited_batch_previews_then_writes_once_in_an_isolated_vault() {
    let root = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();
    let path = "sample.book.md";
    let text = format!(
        "# Chapter 1\n\nSigrna algebras\n\n{}",
        "A mathematical explanation of the construction. ".repeat(50)
    );
    std::fs::write(root.path().join(path), &text).unwrap();
    std::fs::write(
        root.path().join("sample.book.pdf"),
        crate::pdf_search::tests::two_page_pdf(),
    )
    .unwrap();
    let vault = Vault::open(
        root.path(),
        cache.path(),
        orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        },
    )
    .unwrap();
    let mut args = json!({"revision":vault.read(path).unwrap().hash,"pdf_path":"sample.book.pdf",
        "edits":[{"line":3,"before":"Sigrna algebras","after":"Sigma algebras","page":1,"reason":"Glyphs on page 1"}]});
    assert!(repair(&vault, path, &args).is_err());
    args["plan"] = json!("Restore the word from the PDF");
    args["verification"] = json!("Compare line 3 with page one");
    let preview = repair(&vault, path, &args).unwrap();
    assert_eq!(preview["dryRun"], true);
    assert_eq!(vault.read(path).unwrap().text, text);
    args["dry_run"] = json!(false);
    assert!(repair(&vault, path, &args).is_err());
    args["preview_id"] = preview["previewId"].clone();
    let mut changed = args.clone();
    changed["edits"][0]["after"] = json!("Beta algebras");
    assert!(repair(&vault, path, &changed).is_err());
    let saved = repair(&vault, path, &args).unwrap();
    assert_eq!(saved["lineDelta"], 0);
    assert_eq!(saved["newRevision"], vault.read(path).unwrap().hash);
    assert_eq!(
        vault.read(path).unwrap().text,
        text.replace("Sigrna", "Sigma")
    );
    assert!(repair(&vault, path, &args).unwrap_err().contains("Stale"));
}

#[test]
fn a_spelling_hint_can_replace_a_more_serious_difference_only() {
    let book = format!(
        "# Chapter 1\n\n{}\n\n~~~python\nprice = beta * n * payoff\n~~~",
        "This section covers prices over multiple time periods. ".repeat(80)
    )
    .replace("~~~", "```");
    let fixed = book.replace("beta * n", "beta**n");
    let pdf = &PdfText::new("price = β**n * payoff");
    assert!(verify_batch(&book, &fixed, pdf, None, false, None, &[]).is_ok());
    assert!(verify_batch(&fixed, &book, pdf, None, false, None, &[]).is_err());
}
