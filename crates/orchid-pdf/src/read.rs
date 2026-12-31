//! A PDF's text, a page at a time: read by PDFKit on a Mac and by hayro
//! elsewhere.

use std::path::Path;

/// Read PDFs behind whatever else this Mac is doing.
#[cfg(target_os = "macos")]
pub fn background_priority() {
    // SAFETY: sets this thread's own QoS class; no pointers involved.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

#[cfg(target_os = "linux")]
pub fn background_priority() {
    // SAFETY: a plain niceness for this thread itself; no pointers involved.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
pub fn background_priority() {}

/// A PDF this long is read on several threads, a run of pages each.
const PAGES_PER_THREAD: usize = 32;
pub const MOST_THREADS: usize = 4;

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
pub fn pdf_pages_with(path: &Path, max_threads: usize) -> Option<Vec<String>> {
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
pub fn pdf_pages_with(path: &Path, max_threads: usize) -> Option<Vec<String>> {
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
mod tests {
    use super::*;
    use crate::testing::two_page_pdf;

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
}
