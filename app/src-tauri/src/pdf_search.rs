//! Make the vault's PDFs searchable: their text, a page at a time, read by
//! PDFKit on a low-priority thread and handed to the vault's search index.
//! Each PDF is read once; again only when it changes (the index keeps the
//! size and modified time it was read at). The first read waits until the
//! vault is indexed and a moment after, so opening the app never waits on
//! it. Scanned PDFs have no text to find; PDFs in the cloud are left until
//! they are downloaded (reading one would download it).

use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use orchid_core::{Vault, VaultEvent};

use crate::events::next_batch;

/// How long after the vault is ready the first read starts.
const SETTLE: Duration = Duration::from_secs(2);
/// Changes are gathered this long before PDFs are looked at again.
const BATCH: Duration = Duration::from_millis(500);

/// Keep `vault`'s PDFs searchable for as long as it is open.
pub fn start(vault: &Arc<Vault>) {
    let events = vault.subscribe();
    let vault = Arc::downgrade(vault);
    let _ = std::thread::Builder::new()
        .name("pdf-search".into())
        .spawn(move || {
            background_priority();
            let ready = |v: &Weak<Vault>| v.upgrade().is_some_and(|v| v.is_ready());
            let mut settled = false;
            let mut due = ready(&vault);
            loop {
                if due {
                    if !settled {
                        std::thread::sleep(SETTLE);
                        settled = true;
                    }
                    sweep(&vault);
                }
                // Ends when the vault is closed.
                let Some(batch) = next_batch(&events, BATCH, 10_000) else {
                    return;
                };
                due = batch.iter().any(touches_pdfs) && ready(&vault);
            }
        });
}

/// Whether `event` may change which PDFs need reading: one added, changed,
/// moved or deleted (a folder's move or deletion may carry PDFs with it).
fn touches_pdfs(event: &VaultEvent) -> bool {
    match event {
        VaultEvent::IndexReady | VaultEvent::Removed { .. } | VaultEvent::Renamed { .. } => true,
        VaultEvent::Added { path, kind } => {
            *kind == orchid_core::FileKind::Folder || orchid_core::is_pdf(path)
        }
        VaultEvent::Modified { path, .. } => orchid_core::is_pdf(path),
        VaultEvent::IndexProgress { .. } | VaultEvent::Error { .. } => false,
    }
}

/// Read every PDF the index lacks or has an old copy of.
/// The vault is held only between reads, so closing it never waits on one.
fn sweep(vault: &Weak<Vault>) {
    sweep_pdfs(vault);
}

fn sweep_pdfs(vault: &Weak<Vault>) {
    let Some((root, stale)) = vault
        .upgrade()
        .and_then(|v| Some((v.root().to_path_buf(), v.stale_pdfs().ok()?)))
    else {
        return;
    };
    if !stale.gone.is_empty()
        && let Some(v) = vault.upgrade()
    {
        let _ = v.forget_pdfs(&stale.gone);
    }
    let avail = std::thread::available_parallelism().map_or(1, |n| n.get());
    let workers = stale.read.len().min(MOST_THREADS).min(avail);
    if workers <= 1 {
        for (path, stamp) in stale.read {
            // Unreadable (damaged, locked): indexed with no text, so it's
            // found by name and not read again until it changes.
            let pages = pdf_pages(&root.join(&path)).unwrap_or_default();
            let Some(v) = vault.upgrade() else {
                return;
            };
            let _ = v.index_pdf(&path, stamp, &pages);
        }
        return;
    }
    let per_pdf = (MOST_THREADS / workers).max(1);
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let root = &root;
            let read = &stale.read;
            let next = &next;
            scope.spawn(move || {
                background_priority();
                loop {
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some((path, stamp)) = read.get(i) else {
                        return;
                    };
                    let pages = pdf_pages_with(&root.join(path), per_pdf).unwrap_or_default();
                    let Some(v) = vault.upgrade() else {
                        return;
                    };
                    let _ = v.index_pdf(path, *stamp, &pages);
                }
            });
        }
    });
}

#[cfg(target_os = "macos")]
fn background_priority() {
    // SAFETY: sets this thread's own QoS class; no pointers involved.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

#[cfg(target_os = "linux")]
fn background_priority() {
    // SAFETY: a plain niceness for this thread itself; no pointers involved.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
fn background_priority() {}

/// A PDF this long is read on several threads, a run of pages each.
const PAGES_PER_THREAD: usize = 32;
const MOST_THREADS: usize = 4;

/// Each page's text, read by hayro: where PDFKit isn't (Linux and the rest),
/// a run of the content stream that keeps only the glyphs. Long PDFs are
/// read as on a Mac: up to four threads, each with its own copy of the
/// document (its parsed objects aren't shared between threads).
#[cfg(not(target_os = "macos"))]
pub fn pdf_pages(path: &Path) -> Option<Vec<String>> {
    pdf_pages_with(path, MOST_THREADS)
}

/// Format `(1-based page number, text)` pairs into `[Page N]\n...` blocks.
pub fn format_pdf_pages<'a>(pages: impl IntoIterator<Item = (usize, &'a str)>) -> String {
    let mut out = String::new();
    for (page, raw) in pages {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&format!("[Page {page}]\n{trimmed}"));
    }
    out
}

/// Extract all non-empty pages of `path` as `[Page N]\n...` blocks.
pub fn extract_pdf_text(path: &Path) -> Option<String> {
    let pages = pdf_pages(path)?;
    Some(format_pdf_pages(
        pages.iter().enumerate().map(|(i, t)| (i + 1, t.as_str())),
    ))
}

/// Extract only the inclusive 1-based page range `from..=to` without parsing
/// or decoding the rest of the PDF.
#[cfg(not(target_os = "macos"))]
pub fn read_pdf_pages(
    path: &Path,
    from: usize,
    to: usize,
) -> Option<(usize, Vec<(usize, String)>)> {
    use hayro_interpret::hayro_syntax::Pdf;

    if from == 0 || to < from {
        return None;
    }
    let data = std::sync::Arc::new(std::fs::read(path).ok()?);
    let pdf = Pdf::new(data).ok()?;
    let total = pdf.pages().len();
    let start = (from - 1).min(total);
    let end = to.min(total);
    let cache = hayro_interpret::InterpreterCache::new();
    let mut pages = Vec::with_capacity(end.saturating_sub(start));
    for i in start..end {
        let page = pdf.pages().get(i)?;
        let text = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            hayro::extract_page(page, &cache)
        }))
        .unwrap_or_default();
        pages.push((i + 1, text));
    }
    Some((total, pages))
}

#[cfg(not(target_os = "macos"))]
fn pdf_pages_with(path: &Path, max_threads: usize) -> Option<Vec<String>> {
    use hayro_interpret::hayro_syntax::Pdf;

    let data = std::sync::Arc::new(std::fs::read(path).ok()?);
    let first = Pdf::new(data.clone()).ok()?;
    let count = first.pages().len();
    let avail = std::thread::available_parallelism().map_or(1, |n| n.get());
    let limit = max_threads.clamp(1, MOST_THREADS).min(avail);
    let threads = (count / PAGES_PER_THREAD).clamp(1, limit);
    let extract_range = |pdf: &Pdf, range: std::ops::Range<usize>| -> Option<Vec<String>> {
        let cache = hayro_interpret::InterpreterCache::new();
        let mut pages = Vec::with_capacity(range.len());
        for i in range {
            let page = pdf.pages().get(i)?;
            // One damaged page is no text, not the end of the sweep.
            let text = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                hayro::extract_page(page, &cache)
            }))
            .unwrap_or_default();
            pages.push(text);
        }
        Some(pages)
    };
    if threads <= 1 {
        return extract_range(&first, 0..count);
    }
    let per = count.div_ceil(threads);
    std::thread::scope(|scope| {
        let runs: Vec<_> = (1..threads)
            .map(|t| {
                let data = data.clone();
                scope.spawn(move || {
                    background_priority();
                    let pdf = Pdf::new(data).ok()?;
                    extract_range(&pdf, t * per..((t + 1) * per).min(count))
                })
            })
            .collect();
        let mut pages = extract_range(&first, 0..per.min(count))?;
        for run in runs {
            pages.extend(run.join().ok()??);
        }
        // Pages lost to a damaged document are no text, not no document.
        pages.resize(count, String::new());
        Some(pages)
    })
}

/// Text extraction with hayro, behind one small surface so the device and
/// its types stay out of the way of PDFKit's.
#[cfg(not(target_os = "macos"))]
mod hayro {
    use hayro_interpret::font::{Glyph, GlyphRun};
    use hayro_interpret::hayro_cmap::BfString;
    use hayro_interpret::hayro_syntax::page::Page;
    use hayro_interpret::kurbo::{Affine, BezPath, Rect};
    use hayro_interpret::{
        BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
        InterpreterCache, InterpreterSettings, RectExt, SoftMask, TransformExt, interpret_page,
    };

    /// One page's text, as the glyphs come: lines broken where the baseline
    /// moves, words spaced where the pen jumps. Pictures of text (scans)
    /// give nothing, as with PDFKit.
    pub fn extract_page<'a>(page: &Page<'a>, cache: &InterpreterCache<'a>) -> String {
        let mut context = Context::new(
            page.initial_transform(true).to_kurbo(),
            page.intersected_crop_box().to_kurbo(),
            cache,
            page.xref(),
            InterpreterSettings::default(),
        );
        let mut device = TextDevice::default();
        interpret_page(page, &mut context, &mut device);
        device.finish()
    }

    /// Where the last glyph ended: its x end, baseline y, and font size in
    /// device space.
    #[derive(Clone, Copy)]
    struct Pen {
        x_end: f64,
        y: f64,
        size: f64,
    }

    /// The device that keeps only text: every other drawing operation is
    /// for the bitmap renderers.
    #[derive(Default)]
    struct TextDevice {
        text: String,
        pen: Option<Pen>,
        /// The last glyph drawn and where: some PDFs draw text twice, once
        /// shifted a hair, for a bolder look.
        last_text: String,
        last_pos: Option<(f64, f64)>,
    }

    impl TextDevice {
        fn finish(mut self) -> String {
            self.trim_line();
            self.text
        }

        fn newline(&mut self) {
            self.trim_line();
            if !self.text.is_empty() && !self.text.ends_with('\n') {
                self.text.push('\n');
            }
        }

        fn space(&mut self) {
            if !self.text.is_empty() && !self.text.ends_with('\n') && !self.text.ends_with(' ') {
                self.text.push(' ');
            }
        }

        fn trim_line(&mut self) {
            while self.text.ends_with(' ') {
                self.text.pop();
            }
        }

        fn glyph(&mut self, piece: &str, x: f64, y: f64, size: f64, advance: f64) {
            if piece.is_empty() {
                return;
            }
            // The double-drawn copy: same text at nearly the same point.
            if let Some((lx, ly)) = self.last_pos
                && self.last_text == piece
                && (x - lx).abs() < size * 0.05
                && (y - ly).abs() < size * 0.05
            {
                return;
            }
            if piece.chars().all(|c| c.is_whitespace()) {
                self.space();
                self.last_pos = None;
                return;
            }
            if let Some(pen) = self.pen {
                if (y - pen.y).abs() > (pen.size * 0.3).max(1.0) {
                    self.newline();
                } else if x - pen.x_end > (pen.size * 0.15).max(0.3) {
                    self.space();
                }
            }
            for c in piece.chars() {
                if c == '\n' || c == '\r' {
                    self.newline();
                    continue;
                }
                // Ligatures as their letters, so a search for the word
                // spelled out finds them.
                match c {
                    '\u{fb00}' => self.text.push_str("ff"),
                    '\u{fb01}' => self.text.push_str("fi"),
                    '\u{fb02}' => self.text.push_str("fl"),
                    '\u{fb03}' => self.text.push_str("ffi"),
                    '\u{fb04}' => self.text.push_str("ffl"),
                    '\u{fb05}' | '\u{fb06}' => self.text.push_str("st"),
                    c => self.text.push(c),
                }
            }
            self.pen = Some(Pen {
                x_end: x + advance,
                y,
                size,
            });
            self.last_text.clear();
            self.last_text.push_str(piece);
            self.last_pos = Some((x, y));
        }
    }

    impl<'a> Device<'a> for TextDevice {
        fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}
        fn push_clip_path(&mut self, _: &ClipPath) {}
        fn push_clip_rect(&mut self, _: &Rect) {}
        fn push_transparency_group(&mut self, _: f32, _: Option<SoftMask<'a>>, _: BlendMode) {}
        fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}
        fn pop_clip(&mut self) {}
        fn pop_transparency_group(&mut self) {}

        fn draw_glyph_run(&mut self, run: &GlyphRun<'_, 'a>, props: DrawProps<'a>, _: &DrawMode) {
            let mut buf = [0u8; 4];
            for glyph in run.glyphs() {
                let Some(unicode) = glyph.as_unicode() else {
                    continue;
                };
                let piece: &str = match &unicode {
                    BfString::Char(c) => c.encode_utf8(&mut buf),
                    BfString::String(s) => s.as_str(),
                };
                let t: Affine = props.transform * glyph.transform();
                let [a, b, c, d, x, y] = t.as_coeffs();
                // Glyph space is a thousandth of the font size (hayro's
                // upem), so the matrix's scale is the size over 1000, and
                // an advance in font units scales with it directly.
                let scale = (a * a + b * b).sqrt().max((c * c + d * d).sqrt());
                let size = (scale * 1000.0).max(1.0);
                let width = match &**glyph {
                    Glyph::Outline(g) => g.advance_width(),
                    Glyph::Type3(g) => g.advance_width(),
                };
                let advance = width
                    .map_or(size * 0.5, |w| (w as f64) * scale)
                    .max(size * 0.1);
                self.glyph(piece, x, y, size, advance);
            }
        }
    }
}

/// Extract only the inclusive 1-based page range `from..=to` via PDFKit
/// without reading other pages of the document.
#[cfg(target_os = "macos")]
pub fn read_pdf_pages(
    path: &Path,
    from: usize,
    to: usize,
) -> Option<(usize, Vec<(usize, String)>)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    use objc2::msg_send;
    use objc2::rc::autoreleasepool;

    #[link(name = "PDFKit", kind = "framework")]
    unsafe extern "C" {}

    if from == 0 || to < from {
        return None;
    }
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    autoreleasepool(|_| unsafe {
        let doc = open_document(&c_path)?;
        let total: usize = msg_send![doc, pageCount];
        let start = (from - 1).min(total);
        let end = to.min(total);
        let texts = if start < end {
            read_range(doc, start..end)
        } else {
            Vec::new()
        };
        let _: () = msg_send![doc, release];
        let pages = (start + 1..=end).zip(texts).collect();
        Some((total, pages))
    })
}

/// Each page's text, as PDFKit reads it (empty for a page of pictures). A
/// long PDF is read by up to four threads, each with its own copy of the
/// document (PDFKit's objects aren't shared between threads).
#[cfg(target_os = "macos")]
pub fn pdf_pages(path: &Path) -> Option<Vec<String>> {
    pdf_pages_with(path, MOST_THREADS)
}

#[cfg(target_os = "macos")]
fn pdf_pages_with(path: &Path, max_threads: usize) -> Option<Vec<String>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    use objc2::msg_send;
    use objc2::rc::autoreleasepool;

    #[link(name = "PDFKit", kind = "framework")]
    unsafe extern "C" {}

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let avail = std::thread::available_parallelism().map_or(1, |n| n.get());
    let limit = max_threads.clamp(1, MOST_THREADS).min(avail);

    // Open once on this thread; if the PDF is long enough for multiple threads,
    // spawn helpers for chunks 1..threads while this thread reads chunk 0 from
    // the already-open document.
    autoreleasepool(|_| unsafe {
        let doc = open_document(&c_path)?;
        let count: usize = msg_send![doc, pageCount];
        let threads = (count / PAGES_PER_THREAD).clamp(1, limit);
        if threads <= 1 {
            let pages = read_range(doc, 0..count);
            let _: () = msg_send![doc, release];
            return Some(pages);
        }
        let per = count.div_ceil(threads);
        std::thread::scope(|scope| {
            let runs: Vec<_> = (1..threads)
                .map(|t| {
                    let c_path = &c_path;
                    scope.spawn(move || {
                        background_priority();
                        let run = t * per..((t + 1) * per).min(count);
                        pages_in_cstr(c_path, run)
                    })
                })
                .collect();
            let first = read_range(doc, 0..per.min(count));
            let _: () = msg_send![doc, release];
            let mut pages = Vec::with_capacity(count);
            pages.extend(first);
            for run in runs {
                pages.extend(run.join().ok()??);
            }
            Some(pages)
        })
    })
}

#[cfg(target_os = "macos")]
pub(crate) unsafe fn open_document(
    c_path: &std::ffi::CStr,
) -> Option<*mut objc2::runtime::AnyObject> {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};

    unsafe {
        let ns_string = AnyClass::get(c"NSString")?;
        let string: *mut AnyObject = msg_send![ns_string, stringWithUTF8String: c_path.as_ptr()];
        if string.is_null() {
            return None;
        }
        let url: *mut AnyObject = msg_send![AnyClass::get(c"NSURL")?, fileURLWithPath: string];
        if url.is_null() {
            return None;
        }
        let doc: *mut AnyObject = msg_send![AnyClass::get(c"PDFDocument")?, alloc];
        let doc: *mut AnyObject = msg_send![doc, initWithURL: url];
        if doc.is_null() {
            return None;
        }
        Some(doc)
    }
}

#[cfg(target_os = "macos")]
unsafe fn read_range(
    doc: *mut objc2::runtime::AnyObject,
    range: std::ops::Range<usize>,
) -> Vec<String> {
    use std::ffi::{CStr, c_char};

    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::AnyObject;

    let mut pages = Vec::with_capacity(range.len());
    for i in range {
        // Each page's text and drawing state go as soon as it's read.
        pages.push(autoreleasepool(|_| unsafe {
            let page: *mut AnyObject = msg_send![doc, pageAtIndex: i];
            if page.is_null() {
                return String::new();
            }
            let text: *mut AnyObject = msg_send![page, string];
            if text.is_null() {
                return String::new();
            }
            let utf8: *const c_char = msg_send![text, UTF8String];
            if utf8.is_null() {
                return String::new();
            }
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        }));
    }
    pages
}

#[cfg(target_os = "macos")]
fn pages_in_cstr(c_path: &std::ffi::CStr, range: std::ops::Range<usize>) -> Option<Vec<String>> {
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;

    autoreleasepool(|_| unsafe {
        let doc = open_document(c_path)?;
        let count: usize = msg_send![doc, pageCount];
        let pages = read_range(doc, range.start.min(count)..range.end.min(count));
        let _: () = msg_send![doc, release];
        Some(pages)
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn only_changes_that_can_move_pdfs_wake_it() {
        let modified = |path: &str| VaultEvent::Modified {
            path: path.into(),
            hash: String::new(),
            origin: orchid_core::Origin::External,
        };
        assert!(touches_pdfs(&modified("books/a.PDF")));
        assert!(!touches_pdfs(&modified("notes/a.md")));
        assert!(touches_pdfs(&VaultEvent::Renamed {
            from: "a".into(),
            to: "b".into()
        }));
        assert!(touches_pdfs(&VaultEvent::IndexReady));
        assert!(!touches_pdfs(&VaultEvent::IndexProgress {
            done: 1,
            total: 2
        }));
    }

    #[test]
    fn reads_a_pdfs_pages_and_nothing_from_what_isnt_one() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("two pages.pdf");
        std::fs::write(&pdf, two_page_pdf()).unwrap();
        let pages = pdf_pages(&pdf).unwrap();
        assert_eq!(pages.len(), 2);
        assert!(pages[0].contains("Sigma"), "{pages:?}");
        assert!(pages[1].contains("Lebesgue"), "{pages:?}");
        let junk = dir.path().join("junk.pdf");
        std::fs::write(&junk, "not a pdf").unwrap();
        assert_eq!(pdf_pages(&junk), None);

        let (total, slice) = read_pdf_pages(&pdf, 2, 2).unwrap();
        assert_eq!(total, 2);
        assert_eq!(slice.len(), 1);
        assert_eq!(slice[0].0, 2);
        assert!(slice[0].1.contains("Lebesgue"));
        let formatted = extract_pdf_text(&pdf).unwrap();
        assert!(formatted.contains("[Page 1]\n"));
        assert!(formatted.contains("[Page 2]\n"));
    }

    /// A minimal two-page PDF with one line of Helvetica text on each.
    pub(crate) fn two_page_pdf() -> Vec<u8> {
        pdf_with("", "", &[])
    }

    /// `two_page_pdf` with `catalog` added to its catalog, `page1` to its
    /// first page, and `extra` objects after its own seven (numbered from 8).
    pub(crate) fn pdf_with(catalog: &str, page1: &str, extra: &[&str]) -> Vec<u8> {
        let page = |text: &str| format!("BT /F1 24 Tf 72 700 Td ({text}) Tj ET");
        let streams = [page("Sigma algebras"), page("Lebesgue integral")];
        let mut objects = vec![
            format!("<< /Type /Catalog /Pages 2 0 R{catalog} >>"),
            "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_string(),
            format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >>{page1} >>"),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>".to_string(),
        ];
        for s in &streams {
            objects.push(format!("<< /Length {} >>\nstream\n{s}\nendstream", s.len()));
        }
        objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());
        objects.extend(extra.iter().map(|o| o.to_string()));
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, o) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
        for o in offsets {
            out.extend(format!("{o:010} 00000 n \n").bytes());
        }
        out.extend(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .bytes(),
        );
        out
    }
}
