use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

/// An audit as the tool asks for it. The queue's offset and lines page through the review
/// queue of a whole-book summary.
pub(crate) struct AuditRequest<'a> {
    pub path: &'a str,
    pub pdf_path: Option<&'a str>,
    pub from_line: Option<usize>,
    pub to_line: Option<usize>,
    pub summary_only: bool,
    pub queue_offset: usize,
    pub queue_from_line: Option<usize>,
    pub queue_to_line: Option<usize>,
}

/// Audits a note, paging from the last audit's queue while neither the book, its PDF nor its
/// pictures have changed.
pub(crate) fn audit(vault: &orchid_core::Vault, req: &AuditRequest) -> Result<Value, String> {
    let note = vault.read(req.path).map_err(|e| e.to_string())?;
    let mut report = if req.summary_only {
        summary(vault.root(), req, &note.hash, &note.text)?
    } else {
        report(vault.root(), req, &note.text)?
    };
    if !vault.read(req.path).is_ok_and(|now| now.hash == note.hash) {
        return Err("Book changed during audit. Re-audit before editing.".into());
    }
    report["revision"] = json!(note.hash);
    Ok(report)
}

fn report(root: &Path, req: &AuditRequest, text: &str) -> Result<Value, String> {
    audit_note_with_text(
        root,
        req.path,
        Some(text),
        req.from_line,
        req.to_line,
        req.pdf_path,
    )
}

fn summary(root: &Path, req: &AuditRequest, revision: &str, text: &str) -> Result<Value, String> {
    let whole = req.from_line.is_none() && req.to_line.is_none();
    let key = || {
        whole
            .then(|| fingerprint(root, req.path, req.pdf_path, revision, text))
            .flatten()
    };
    let paging =
        req.queue_offset > 0 || req.queue_from_line.is_some() || req.queue_to_line.is_some();
    let before = key();
    if paging && let Some(cached) = before.and_then(|k| get(k, req)) {
        return Ok(cached);
    }
    let report = report(root, req, text)?;
    let mut summary = summarize_audit_report(&report);
    if let Some(items) = report["reviewQueue"].as_array() {
        let grouped = queue::grouped(items);
        if req.queue_offset > 0 {
            summary = json!({"pdf": report["pdf"]});
        }
        let visible = queue::filter_range(&grouped, req.queue_from_line, req.queue_to_line);
        summary["reviewQueue"] = queue::page(&visible, req.queue_offset);
        summary["rawFindings"] = json!(items.len());
        summary["queueCached"] = json!(false);
        if let Some(k) = before
            && key() == before
        {
            remember(k, &report["pdf"], grouped, items.len());
        }
    }
    Ok(summary)
}

/// A hash of everything an audit reads. Unlike `image_path`, it takes backslashes as they are
/// and gives up on an address that isn't UTF-8.
fn fingerprint(
    root: &Path,
    path: &str,
    pdf: Option<&str>,
    revision: &str,
    text: &str,
) -> Option<u64> {
    let (root, note) = resolve_vault_note(root, path).ok()?;
    let dir = note.parent()?;
    let mut hash = DefaultHasher::new();
    (&root, &note, revision, pdf).hash(&mut hash);
    let source = discover_companion_pdf_path(&root, &note, pdf);
    let mut paths = std::collections::BTreeSet::new();
    if let Some(source) = source {
        paths.insert(source);
    }
    paths.insert(dir.join(orchid_core::ATTACHMENTS).join(note.file_stem()?));
    for image in text.lines().flat_map(audit::extract_markdown_images) {
        if is_external_target(&image) {
            continue;
        }
        let decoded = percent_encoding::percent_decode_str(&image)
            .decode_utf8()
            .ok()?;
        let p = dir.join(decoded.as_ref());
        if p.exists() && !p.canonicalize().ok()?.starts_with(&root) {
            return None;
        }
        paths.insert(p.parent()?.to_owned());
        paths.insert(p);
    }
    for p in paths {
        p.hash(&mut hash);
        let metadata = std::fs::metadata(&p).ok();
        metadata
            .as_ref()
            .map(|m| (m.len(), m.modified().ok()))
            .hash(&mut hash);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            metadata
                .map(|m| (m.ino(), m.ctime(), m.ctime_nsec()))
                .hash(&mut hash);
        }
    }
    Some(hash.finish())
}

struct Snapshot {
    key: u64,
    created: Instant,
    pdf: Value,
    rows: Vec<Value>,
    raw: usize,
}
static CACHE: parking_lot::Mutex<Option<Snapshot>> = parking_lot::Mutex::new(None);

fn remember(key: u64, pdf: &Value, rows: Vec<Value>, raw: usize) {
    *CACHE.lock() = Some(Snapshot {
        key,
        created: Instant::now(),
        pdf: pdf.clone(),
        rows,
        raw,
    });
}

fn get(key: u64, req: &AuditRequest) -> Option<Value> {
    let cache = CACHE.lock();
    let entry = cache.as_ref()?;
    if entry.key != key || entry.created.elapsed() > Duration::from_secs(600) {
        return None;
    }
    let filtered = queue::filter_range(&entry.rows, req.queue_from_line, req.queue_to_line);
    Some(json!({
        "pdf": entry.pdf,
        "queueCached": true,
        "rawFindings": entry.raw,
        "reviewQueue": queue::page(&filtered, req.queue_offset)
    }))
}

#[test]
fn change_to_any_input_invalidates_the_snapshot() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let note = "source.book.md";
    let text = "![test](image.png)";
    std::fs::write(root.join(note), text).unwrap();
    let pdf = root.join("source.book.pdf");
    std::fs::write(&pdf, crate::pdf_search::tests::two_page_pdf()).unwrap();
    let key = |rev| fingerprint(root, note, None, rev, text).unwrap();
    let first = key("a");
    assert_ne!(first, key("b"));
    std::fs::write(root.join("image.png"), "image").unwrap();
    let second = key("a");
    assert_ne!(first, second);
    std::fs::write(root.join("image.png"), "replacement").unwrap();
    let third = key("a");
    assert_ne!(third, second);
    std::fs::write(
        pdf,
        crate::pdf_search::tests::pdf_with(" /Lang (en)", "", &[]),
    )
    .unwrap();
    assert_ne!(third, key("a"));
}

#[test]
fn paging_reuses_the_last_audit_until_a_picture_changes() {
    let root = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();
    let path = "paged.book.md";
    std::fs::write(
        root.path().join(path),
        "# Chapter 1\n\n![a](a.png)\n\nThis is in Figure 9.9.\n",
    )
    .unwrap();
    std::fs::write(
        root.path().join("paged.book.pdf"),
        crate::pdf_search::tests::two_page_pdf(),
    )
    .unwrap();
    let vault = orchid_core::Vault::open(
        root.path(),
        cache.path(),
        orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        },
    )
    .unwrap();
    let page = |queue_to_line| {
        let request = AuditRequest {
            path,
            pdf_path: None,
            from_line: None,
            to_line: None,
            summary_only: true,
            queue_offset: 0,
            queue_from_line: None,
            queue_to_line,
        };
        audit(&vault, &request).unwrap()
    };
    let first = page(None);
    assert_eq!(first["queueCached"], false);
    let paged = page(Some(5));
    assert_eq!(paged["queueCached"], true);
    assert_eq!(paged["reviewQueue"], first["reviewQueue"]);
    assert_eq!(paged["revision"], first["revision"]);
    std::fs::write(root.path().join("a.png"), "image").unwrap();
    assert_eq!(page(Some(5))["queueCached"], false);
}

#[test]
fn paging_reuses_the_last_audit_without_a_companion_pdf() {
    let root = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();
    let path = "standalone.book.md";
    std::fs::write(
        root.path().join(path),
        "# Chapter 1\n\nThis is in Figure 9.9.\n",
    )
    .unwrap();
    let vault = orchid_core::Vault::open(
        root.path(),
        cache.path(),
        orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        },
    )
    .unwrap();
    let page = |queue_to_line| {
        let request = AuditRequest {
            path,
            pdf_path: None,
            from_line: None,
            to_line: None,
            summary_only: true,
            queue_offset: 0,
            queue_from_line: None,
            queue_to_line,
        };
        audit(&vault, &request).unwrap()
    };
    assert_eq!(page(None)["queueCached"], false);
    assert_eq!(page(Some(3))["queueCached"], true);
    std::fs::write(
        root.path().join("standalone.book.pdf"),
        crate::pdf_search::tests::two_page_pdf(),
    )
    .unwrap();
    assert_eq!(page(Some(3))["queueCached"], false);
}
