//! What macOS's PDFKit reads and draws of a vault PDF, so the copilot's
//! tools, link previews and embeds needn't start pdf.js (1.6 MB of
//! JavaScript and its worker) for a PDF that isn't open. None where PDFKit
//! isn't: the frontend reads and draws with pdf.js there.

use std::path::Path;

/// One bookmark of a PDF's outline: how deep it sits (1 = top), its title,
/// and the 1-based page it goes to (None for a link or an empty bookmark).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PdfOutlineEntry {
    pub level: usize,
    pub text: String,
    pub page: Option<usize>,
}

/// One annotation listed by the copilot's `pdf_annotations`: its page
/// (0-based), kind as the PDF viewer names it (`ANNOTATION_KINDS`), colour
/// ("rgb(r, g, b)", or "" without one), text (its note, or the page text it
/// marks), and box in PDF units.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PdfAnnotationEntry {
    pub page: usize,
    pub kind: String,
    pub colour: String,
    pub text: String,
    pub rect: [f64; 4],
}

/// A page's size in PDF units as shown (its crop box, turned by its rotation).
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PdfPageSize {
    pub width: f64,
    pub height: f64,
}

/// A run of a page's text on one line, and its box in PDF units from the
/// page's top left: the Typst/LaTeX preview lays these over the page's image
/// (invisibly) so its text can be selected and copied.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PdfTextRun {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Where each word (between spaces) starts and ends, in turn; empty when
    /// that can't be told.
    pub words: Vec<f64>,
}

/// The kind the viewer lists an annotation of PDF subtype `subtype` as
/// (`model.ts`'s `ANNOTATION_KINDS` and `kindOf`); None for those it leaves
/// out (links, popups, form fields and the rest).
#[cfg(any(target_os = "macos", test))]
fn kind_of(subtype: &str, intent: &str) -> Option<&'static str> {
    Some(match subtype {
        "Text" | "Caret" => "Comment",
        "FreeText" => "Text box",
        "Line" | "Square" | "Circle" | "Polygon" | "PolyLine" => "Shape",
        "Highlight" => "Text",
        "Underline" | "Squiggly" => "Underline",
        "StrikeOut" => "Strikethrough",
        "Stamp" => "Image",
        "Ink" if intent == "InkHighlight" => "Freehand",
        "Ink" => "Drawing",
        _ => return None,
    })
}

/// Kinds whose entry shows the page text they mark (`TEXT_KINDS`); a text
/// highlight shows it only when the file holds none (other apps' highlights).
#[cfg(any(target_os = "macos", test))]
fn reads_page_text(kind: &str, contents: &str) -> bool {
    matches!(kind, "Underline" | "Strikethrough") || (kind == "Text" && contents.is_empty())
}

#[cfg(target_os = "macos")]
fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::*;
    pub(super) struct OwnedDoc;
    impl OwnedDoc {
        pub(super) fn open(_: std::sync::Arc<Vec<u8>>) -> Option<Self> {
            None
        }
        pub(super) fn page_sizes(&self) -> Option<Vec<PdfPageSize>> {
            None
        }
        pub(super) fn page_png(&self, _: usize, _: usize) -> Option<Vec<u8>> {
            None
        }
        pub(super) fn page_text(&self, _: usize) -> Option<Vec<PdfTextRun>> {
            None
        }
    }
    pub fn outline(_: &Path) -> Option<Vec<PdfOutlineEntry>> {
        None
    }
    pub fn annotations(_: &Path) -> Option<Vec<PdfAnnotationEntry>> {
        None
    }
    pub fn page_sizes(_: &Path) -> Option<Vec<PdfPageSize>> {
        None
    }
    pub fn page_png(_: &Path, _: usize, _: usize) -> Option<Vec<u8>> {
        None
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{CStr, CString, c_char, c_void};
    use std::os::unix::ffi::OsStrExt;

    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject, Bool};

    use super::*;
    use crate::geometry::{Point, Rect, Size};

    #[link(name = "PDFKit", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGContextSetRGBFillColor(c: *mut c_void, r: f64, g: f64, b: f64, a: f64);
        fn CGContextFillRect(c: *mut c_void, rect: Rect);
        fn CGContextScaleCTM(c: *mut c_void, sx: f64, sy: f64);
    }

    /// `kPDFDisplayBoxCropBox`: the page as viewers show it.
    const CROP_BOX: isize = 1;
    /// NSNotFound: `indexForPage:` of a page not in the document.
    const NOT_FOUND: usize = isize::MAX as usize;
    /// Larger pages are refused rather than drawn (a typo'd width).
    const MOST_PIXELS: usize = 40_000_000;

    /// An open `PDFDocument`, released when dropped.
    struct Doc(*mut AnyObject);

    // SAFETY: Each pooled `Doc` is checked out from a `Mutex` so only one
    // thread accesses the underlying `PDFDocument` at a time.
    unsafe impl Send for Doc {}

    impl Drop for Doc {
        fn drop(&mut self) {
            let _: () = unsafe { msg_send![self.0, release] };
        }
    }

    const MAX_CACHED_FILES: usize = 6;
    const MAX_POOLED_FILE_DOCS: usize = 3;

    type FileKey = (std::path::PathBuf, u64, u128);

    struct FileDocPool {
        key: FileKey,
        docs: Vec<Doc>,
    }

    static FILE_DOCS: std::sync::LazyLock<
        parking_lot::Mutex<std::collections::VecDeque<FileDocPool>>,
    > = std::sync::LazyLock::new(|| parking_lot::Mutex::new(std::collections::VecDeque::new()));

    fn file_key(path: &Path) -> Option<FileKey> {
        let meta = std::fs::metadata(path).ok()?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        Some((path.to_path_buf(), meta.len(), mtime))
    }

    fn with_file_doc<T>(path: &Path, f: impl FnOnce(&Doc) -> Option<T>) -> Option<T> {
        let key = file_key(path)?;
        let cached = {
            let mut cache = FILE_DOCS.lock();
            if let Some(pos) = cache.iter().position(|e| e.key == key) {
                let mut entry = cache.remove(pos).unwrap();
                let doc = entry.docs.pop();
                cache.push_front(entry);
                doc
            } else {
                // Drop stale versions of the same path immediately.
                cache.retain(|e| e.key.0 != key.0);
                None
            }
        };
        let doc = cached.or_else(|| autoreleasepool(|_| open(path)))?;
        let out = f(&doc);
        let mut cache = FILE_DOCS.lock();
        if let Some(entry) = cache.iter_mut().find(|e| e.key == key) {
            if entry.docs.len() < MAX_POOLED_FILE_DOCS {
                entry.docs.push(doc);
                return out;
            }
        } else {
            cache.push_front(FileDocPool {
                key,
                docs: vec![doc],
            });
            while cache.len() > MAX_CACHED_FILES {
                cache.pop_back();
            }
            return out;
        }
        drop(cache);
        autoreleasepool(|_| drop(doc));
        out
    }

    /// A parsed `PDFDocument` paired with its backing `Arc<Vec<u8>>` so the
    /// non-copying `NSData` buffer remains valid for `doc`'s entire lifetime.
    /// Field order matters: `doc` drops before `_backing`.
    pub(super) struct OwnedDoc {
        doc: Doc,
        _backing: std::sync::Arc<Vec<u8>>,
    }

    // SAFETY: Each `OwnedDoc` is checked out from a `Mutex` pool so only one
    // thread accesses the underlying `PDFDocument` at a time.
    unsafe impl Send for OwnedDoc {}

    impl OwnedDoc {
        pub(super) fn open(backing: std::sync::Arc<Vec<u8>>) -> Option<Self> {
            let doc = autoreleasepool(|_| open_data(&backing))?;
            Some(Self {
                doc,
                _backing: backing,
            })
        }

        pub(super) fn page_sizes(&self) -> Option<Vec<PdfPageSize>> {
            autoreleasepool(|_| sizes_in(&self.doc))
        }

        pub(super) fn page_png(&self, page_number: usize, width: usize) -> Option<Vec<u8>> {
            autoreleasepool(|_| unsafe { png_in(&self.doc, page_number, width) })
        }

        pub(super) fn page_text(&self, page_number: usize) -> Option<Vec<PdfTextRun>> {
            autoreleasepool(|_| unsafe { text_in(&self.doc, page_number) })
        }
    }

    fn open(path: &Path) -> Option<Doc> {
        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        unsafe { crate::read::open_document(&c_path) }.map(Doc)
    }

    /// A PDF held in memory (a compile's), opened without copying bytes.
    /// Caller must ensure `bytes` outlives the returned `Doc`.
    fn open_data(bytes: &[u8]) -> Option<Doc> {
        if bytes.is_empty() {
            return None;
        }
        unsafe {
            let data: *mut AnyObject = msg_send![
                AnyClass::get(c"NSData")?,
                dataWithBytesNoCopy: bytes.as_ptr().cast::<c_void>().cast_mut(),
                length: bytes.len(),
                freeWhenDone: Bool::NO
            ];
            if data.is_null() {
                return None;
            }
            let doc: *mut AnyObject = msg_send![AnyClass::get(c"PDFDocument")?, alloc];
            let doc: *mut AnyObject = msg_send![doc, initWithData: data];
            (!doc.is_null()).then_some(Doc(doc))
        }
    }

    unsafe fn text_of(string: *mut AnyObject) -> String {
        if string.is_null() {
            return String::new();
        }
        let utf8: *const c_char = unsafe { msg_send![string, UTF8String] };
        if utf8.is_null() {
            return String::new();
        }
        unsafe { CStr::from_ptr(utf8) }
            .to_string_lossy()
            .into_owned()
    }

    unsafe fn ns_string(text: &CStr) -> *mut AnyObject {
        let Some(class) = AnyClass::get(c"NSString") else {
            return std::ptr::null_mut();
        };
        unsafe { msg_send![class, stringWithUTF8String: text.as_ptr()] }
    }

    unsafe fn page_count(doc: &Doc) -> usize {
        unsafe { msg_send![doc.0, pageCount] }
    }

    /// The crop box's size, turned by the page's rotation.
    unsafe fn shown_size(page: *mut AnyObject) -> PdfPageSize {
        let bounds: Rect = unsafe { msg_send![page, boundsForBox: CROP_BOX] };
        let rotation: isize = unsafe { msg_send![page, rotation] };
        let (w, h) = (bounds.size.width, bounds.size.height);
        if rotation.rem_euclid(180) == 90 {
            PdfPageSize {
                width: h,
                height: w,
            }
        } else {
            PdfPageSize {
                width: w,
                height: h,
            }
        }
    }

    pub fn outline(path: &Path) -> Option<Vec<PdfOutlineEntry>> {
        unsafe fn walk(
            doc: *mut AnyObject,
            node: *mut AnyObject,
            level: usize,
            out: &mut Vec<PdfOutlineEntry>,
        ) {
            let count: usize = unsafe { msg_send![node, numberOfChildren] };
            for i in 0..count {
                let child: *mut AnyObject = unsafe { msg_send![node, childAtIndex: i] };
                if child.is_null() {
                    continue;
                }
                let text = collapse(&unsafe { text_of(msg_send![child, label]) });
                let dest: *mut AnyObject = unsafe { msg_send![child, destination] };
                let page = (!dest.is_null())
                    .then(|| unsafe { msg_send![dest, page] })
                    .filter(|page: &*mut AnyObject| !page.is_null())
                    .map(|page| unsafe { msg_send![doc, indexForPage: page] })
                    .filter(|&index: &usize| index != NOT_FOUND)
                    .map(|index| index + 1);
                out.push(PdfOutlineEntry { level, text, page });
                unsafe { walk(doc, child, level + 1, out) };
            }
        }

        with_file_doc(path, |doc| {
            autoreleasepool(|_| {
                let root: *mut AnyObject = unsafe { msg_send![doc.0, outlineRoot] };
                let mut out = Vec::new();
                if !root.is_null() {
                    unsafe { walk(doc.0, root, 1, &mut out) };
                }
                Some(out)
            })
        })
    }

    /// "rgb(r, g, b)" of the annotation's /C colour, or "" without one.
    unsafe fn colour_of(annotation: *mut AnyObject) -> String {
        unsafe {
            let given: *mut AnyObject =
                msg_send![annotation, valueForAnnotationKey: ns_string(c"/C")];
            if given.is_null() {
                return String::new();
            }
            let colour: *mut AnyObject = msg_send![annotation, color];
            let Some(spaces) = AnyClass::get(c"NSColorSpace") else {
                return String::new();
            };
            let rgb_space: *mut AnyObject = msg_send![spaces, deviceRGBColorSpace];
            let rgb: *mut AnyObject = if colour.is_null() {
                colour
            } else {
                msg_send![colour, colorUsingColorSpace: rgb_space]
            };
            if rgb.is_null() {
                return String::new();
            }
            let byte = |c: f64| (c.clamp(0.0, 1.0) * 255.0).round() as u8;
            let (r, g, b): (f64, f64, f64) = (
                msg_send![rgb, redComponent],
                msg_send![rgb, greenComponent],
                msg_send![rgb, blueComponent],
            );
            format!("rgb({}, {}, {})", byte(r), byte(g), byte(b))
        }
    }

    /// The page text under the annotation's quads (its box without them).
    unsafe fn text_under(page: *mut AnyObject, annotation: *mut AnyObject, bounds: Rect) -> String {
        let mut boxes = Vec::new();
        unsafe {
            let quads: *mut AnyObject = msg_send![annotation, quadrilateralPoints];
            let count: usize = if quads.is_null() {
                0
            } else {
                msg_send![quads, count]
            };
            let mut corners = Vec::with_capacity(count);
            for i in 0..count {
                let value: *mut AnyObject = msg_send![quads, objectAtIndex: i];
                let point: Point = msg_send![value, pointValue];
                // Relative to the annotation's box.
                corners.push((point.x + bounds.origin.x, point.y + bounds.origin.y));
            }
            for quad in corners.as_chunks::<4>().0 {
                let (x0, x1) = quad
                    .iter()
                    .fold((f64::MAX, f64::MIN), |(a, b), p| (a.min(p.0), b.max(p.0)));
                let (y0, y1) = quad
                    .iter()
                    .fold((f64::MAX, f64::MIN), |(a, b), p| (a.min(p.1), b.max(p.1)));
                boxes.push(Rect {
                    origin: Point { x: x0, y: y0 },
                    size: Size {
                        width: x1 - x0,
                        height: y1 - y0,
                    },
                });
            }
        }
        if boxes.is_empty() {
            boxes.push(bounds);
        }
        let parts: Vec<String> = boxes
            .into_iter()
            .filter_map(|rect| {
                let selection: *mut AnyObject = unsafe { msg_send![page, selectionForRect: rect] };
                (!selection.is_null())
                    .then(|| collapse(&unsafe { text_of(msg_send![selection, string]) }))
            })
            .filter(|t| !t.is_empty())
            .collect();
        parts.join(" ")
    }

    pub fn annotations(path: &Path) -> Option<Vec<PdfAnnotationEntry>> {
        with_file_doc(path, |doc| {
            let mut out = Vec::new();
            for index in 0..unsafe { page_count(doc) } {
                autoreleasepool(|_| unsafe {
                    let page: *mut AnyObject = msg_send![doc.0, pageAtIndex: index];
                    if page.is_null() {
                        return;
                    }
                    let list: *mut AnyObject = msg_send![page, annotations];
                    let count: usize = if list.is_null() {
                        0
                    } else {
                        msg_send![list, count]
                    };
                    for i in 0..count {
                        let a: *mut AnyObject = msg_send![list, objectAtIndex: i];
                        let subtype = text_of(msg_send![a, type]);
                        let intent =
                            text_of(msg_send![a, valueForAnnotationKey: ns_string(c"/IT")]);
                        let Some(kind) = kind_of(
                            subtype.trim_start_matches('/'),
                            intent.trim_start_matches('/'),
                        ) else {
                            continue;
                        };
                        let bounds: Rect = msg_send![a, bounds];
                        let contents = text_of(msg_send![a, contents]);
                        let text = if reads_page_text(kind, &contents) {
                            let under = text_under(page, a, bounds);
                            if under.is_empty() { contents } else { under }
                        } else {
                            contents
                        };
                        out.push(PdfAnnotationEntry {
                            page: index,
                            kind: kind.to_string(),
                            colour: colour_of(a),
                            text,
                            rect: [
                                bounds.origin.x,
                                bounds.origin.y,
                                bounds.origin.x + bounds.size.width,
                                bounds.origin.y + bounds.size.height,
                            ],
                        });
                    }
                });
            }
            Some(out)
        })
    }

    pub fn page_sizes(path: &Path) -> Option<Vec<PdfPageSize>> {
        with_file_doc(path, |doc| autoreleasepool(|_| sizes_in(doc)))
    }

    fn sizes_in(doc: &Doc) -> Option<Vec<PdfPageSize>> {
        {
            (0..unsafe { page_count(doc) })
                .map(|i| {
                    let page: *mut AnyObject = unsafe { msg_send![doc.0, pageAtIndex: i] };
                    (!page.is_null()).then(|| unsafe { shown_size(page) })
                })
                .collect()
        }
    }

    pub fn page_png(path: &Path, page_number: usize, width: usize) -> Option<Vec<u8>> {
        with_file_doc(path, |doc| {
            autoreleasepool(|_| unsafe { png_in(doc, page_number, width) })
        })
    }

    #[cfg(test)]
    pub fn data_page_png(bytes: &[u8], page_number: usize, width: usize) -> Option<Vec<u8>> {
        autoreleasepool(|_| unsafe { png_in(&open_data(bytes)?, page_number, width) })
    }

    unsafe fn text_in(doc: &Doc, page_number: usize) -> Option<Vec<PdfTextRun>> {
        unsafe {
            if page_number == 0 || page_number > page_count(doc) {
                return None;
            }
            let page: *mut AnyObject = msg_send![doc.0, pageAtIndex: page_number - 1];
            (!page.is_null()).then(|| text_runs(page))
        }
    }

    /// The page's text in line runs via PDFKit's `selectionsByLine`, avoiding
    /// thousands of per-character `characterBoundsAtIndex:` Obj-C calls.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSRange {
        location: usize,
        length: usize,
    }

    unsafe impl objc2::Encode for NSRange {
        const ENCODING: objc2::Encoding =
            objc2::Encoding::Struct("_NSRange", &[usize::ENCODING, usize::ENCODING]);
    }

    unsafe fn text_runs(page: *mut AnyObject) -> Vec<PdfTextRun> {
        let crop: Rect = unsafe { msg_send![page, boundsForBox: CROP_BOX] };
        let top = crop.origin.y + crop.size.height;
        let ns_text: *mut AnyObject = unsafe { msg_send![page, string] };
        if ns_text.is_null() {
            return Vec::new();
        }
        let len: usize = unsafe { msg_send![ns_text, length] };
        if len == 0 {
            return Vec::new();
        }
        let sel: *mut AnyObject =
            unsafe { msg_send![page, selectionForRange: NSRange { location: 0, length: len }] };
        if sel.is_null() {
            return Vec::new();
        }
        let lines: *mut AnyObject = unsafe { msg_send![sel, selectionsByLine] };
        if lines.is_null() {
            return Vec::new();
        }
        let count: usize = unsafe { msg_send![lines, count] };
        let mut runs = Vec::with_capacity(count);
        for i in 0..count {
            let line_sel: *mut AnyObject = unsafe { msg_send![lines, objectAtIndex: i] };
            if line_sel.is_null() {
                continue;
            }
            let r: Rect = unsafe { msg_send![line_sel, boundsForPage: page] };
            if r.size.width <= 0.0 || r.size.height <= 0.0 {
                continue;
            }
            let raw_text = unsafe { text_of(msg_send![line_sel, string]) };
            let text = raw_text.trim_matches(|c| c == '\n' || c == '\r');
            if text.trim().is_empty() {
                continue;
            }
            runs.push(PdfTextRun {
                text: text.to_string(),
                x: r.origin.x - crop.origin.x,
                y: top - (r.origin.y + r.size.height),
                width: r.size.width,
                height: r.size.height,
                words: unsafe { word_edges(page, line_sel, &raw_text) }
                    .map(|edges| edges.into_iter().map(|x| x - crop.origin.x).collect())
                    .unwrap_or_default(),
            });
        }
        runs
    }

    /// Where each word of `line` (its text) starts and ends on the page.
    /// By selecting it: `characterBoundsAtIndex:` counts letters another way
    /// than the page's text does.
    unsafe fn word_edges(
        page: *mut AnyObject,
        line_sel: *mut AnyObject,
        line: &str,
    ) -> Option<Vec<f64>> {
        let ranges: usize = unsafe { msg_send![line_sel, numberOfTextRangesOnPage: page] };
        if ranges != 1 {
            return None;
        }
        let whole: NSRange = unsafe { msg_send![line_sel, rangeAtIndex: 0usize, onPage: page] };
        if whole.length != line.encode_utf16().count() {
            return None;
        }
        let mut edges = Vec::new();
        let mut at = whole.location;
        for part in line.split_inclusive(char::is_whitespace) {
            let word = part.trim_end_matches(char::is_whitespace);
            if !word.is_empty() {
                let range = NSRange {
                    location: at,
                    length: word.encode_utf16().count(),
                };
                let sel: *mut AnyObject = unsafe { msg_send![page, selectionForRange: range] };
                if sel.is_null() {
                    return None;
                }
                let r: Rect = unsafe { msg_send![sel, boundsForPage: page] };
                edges.extend([r.origin.x, r.origin.x + r.size.width]);
            }
            at += part.encode_utf16().count();
        }
        Some(edges)
    }

    #[cfg(target_arch = "aarch64")]
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum PixelKind {
        Gray,
        Rgb,
        Rgba,
    }

    // Single NEON sweep classifies Gray vs Rgb vs Rgba before allocating a compressor,
    // so pages with an unsampled colored or translucent pixel are only compressed once.
    #[cfg(target_arch = "aarch64")]
    fn classify_rgba_rows<'a>(rows: impl Iterator<Item = &'a [u8]>) -> PixelKind {
        use std::arch::aarch64::*;
        let mut gray = true;
        let mut previous = None;
        for row in rows {
            if previous == Some(row) {
                continue;
            }
            previous = Some(row);
            let (src_blocks, src_rem) = row.as_chunks::<64>();
            let mut eq_acc = unsafe { vdupq_n_u8(255) };
            let mut a_acc = unsafe { vdupq_n_u8(255) };
            for block in src_blocks {
                unsafe {
                    let uint8x16x4_t(r, g, b, a) = vld4q_u8(block.as_ptr());
                    if gray {
                        eq_acc = vandq_u8(eq_acc, vandq_u8(vceqq_u8(r, g), vceqq_u8(r, b)));
                    }
                    a_acc = vandq_u8(a_acc, a);
                }
            }
            if unsafe { vminvq_u8(a_acc) } != 255 {
                return PixelKind::Rgba;
            }
            if gray && unsafe { vminvq_u8(eq_acc) } != 255 {
                gray = false;
            }
            for p in src_rem.as_chunks::<4>().0 {
                if p[3] != 255 {
                    return PixelKind::Rgba;
                }
                if gray && (p[0] != p[1] || p[0] != p[2]) {
                    gray = false;
                }
            }
        }
        if gray {
            PixelKind::Gray
        } else {
            PixelKind::Rgb
        }
    }

    // Filter directly into one grayscale scanline with identical-row Up skipping,
    // so grayscale pages need no full-page copy and skip identical white rows.
    #[cfg(target_arch = "aarch64")]
    fn gray_png_unchecked<'a>(
        rows: impl Iterator<Item = &'a [u8]>,
        width: usize,
        height: usize,
    ) -> Option<Vec<u8>> {
        use std::arch::aarch64::*;
        let mut compressor =
            fdeflate::Compressor::new(Vec::with_capacity(width * height / 8)).ok()?;
        let mut line = vec![0; 1 + width];
        line[0] = 1; // PNG Sub filter
        let mut previous = None;
        let mut repeat = vec![0; line.len()];
        repeat[0] = 2; // PNG Up filter for identical rows
        for row in rows {
            if previous == Some(row) {
                compressor.write_data(&repeat).ok()?;
                continue;
            }
            previous = Some(row);
            let (src_blocks, src_rem) = row.as_chunks::<64>();
            let (dst_blocks, dst_rem) = line[1..].as_chunks_mut::<16>();
            let mut prev = unsafe { vdupq_n_u8(0) };
            for (block, dst) in src_blocks.iter().zip(dst_blocks.iter_mut()) {
                // Apple Silicon has NEON. Load 16 RGBA pixels and store 16 Sub-filtered grays.
                unsafe {
                    let uint8x16x4_t(r, _, _, _) = vld4q_u8(block.as_ptr());
                    let dr = vsubq_u8(r, vextq_u8::<15>(prev, r));
                    vst1q_u8(dst.as_mut_ptr(), dr);
                    prev = r;
                }
            }
            let start = width - src_rem.len() / 4;
            for (at, (p, out)) in
                (start..).zip(src_rem.as_chunks::<4>().0.iter().zip(dst_rem.iter_mut()))
            {
                *out = if at == 0 {
                    p[0]
                } else {
                    p[0].wrapping_sub(row[(at - 1) * 4])
                };
            }
            compressor.write_data(&line).ok()?;
        }
        let data = compressor.finish().ok()?;
        let mut out = Vec::with_capacity(data.len() + 64);
        let mut enc = png::Encoder::new(&mut out, width as u32, height as u32);
        enc.set_color(png::ColorType::Grayscale);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().ok()?;
        writer.write_chunk(png::chunk::IDAT, &data).ok()?;
        writer.finish().ok()?;
        Some(out)
    }

    #[cfg(all(test, target_arch = "aarch64"))]
    fn gray_png<'a>(
        rows: impl Iterator<Item = &'a [u8]> + Clone,
        width: usize,
        height: usize,
    ) -> Option<Vec<u8>> {
        if classify_rgba_rows(rows.clone()) != PixelKind::Gray {
            return None;
        }
        gray_png_unchecked(rows.clone(), width, height)
    }

    #[test]
    #[cfg(target_arch = "aarch64")]
    fn gray_png_preserves_pixels_and_rejects_color_or_transparency() {
        for width in [1, 15, 16, 17, 31, 32, 33, 257] {
            let mut rgba: Vec<_> = (0..width * 3)
                .flat_map(|i| {
                    let v = i as u8;
                    [v, v, v, 255]
                })
                .collect();
            let encode = |p: &[u8]| gray_png(p.chunks_exact(width * 4), width, 3);
            let bytes = encode(&rgba).unwrap();
            let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
                .read_info()
                .unwrap();
            let mut actual = vec![0; width * 3];
            let frame = reader.next_frame(&mut actual).unwrap();
            assert_eq!(frame.color_type, png::ColorType::Grayscale);
            let expected: Vec<_> = rgba.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
            assert_eq!(actual, expected);
            for pixel in [0, width / 2, width * 3 - 1] {
                for ch in 0..4 {
                    rgba[pixel * 4 + ch] ^= 1;
                    assert!(encode(&rgba).is_none());
                    rgba[pixel * 4 + ch] ^= 1;
                }
            }
        }
        // Identical consecutive rows round-trip cleanly.
        let row: Vec<u8> = (0..64)
            .flat_map(|i| [i as u8, i as u8, i as u8, 255])
            .collect();
        let bytes = gray_png(std::iter::repeat_n(row.as_slice(), 5), 64, 5).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut actual = vec![0; 64 * 5];
        reader.next_frame(&mut actual).unwrap();
        let expected: Vec<u8> = (0..5).flat_map(|_| 0..64u8).collect();
        assert_eq!(actual, expected);
    }

    // Filter directly into one RGB scanline so removing opaque alpha needs no full-page copy.
    #[cfg(target_arch = "aarch64")]
    fn rgb_png_unchecked<'a>(
        rows: impl Iterator<Item = &'a [u8]>,
        width: usize,
        height: usize,
    ) -> Option<Vec<u8>> {
        use std::arch::aarch64::*;
        let mut compressor =
            fdeflate::Compressor::new(Vec::with_capacity(width * height / 4)).ok()?;
        let mut line = vec![0; 1 + width * 3];
        line[0] = 1; // PNG Sub filter
        let mut previous = None;
        let mut repeat = vec![0; line.len()];
        repeat[0] = 2; // PNG Up filter for identical rows
        for row in rows {
            if previous == Some(row) {
                compressor.write_data(&repeat).ok()?;
                continue;
            }
            previous = Some(row);
            let (src_blocks, src_rem) = row.as_chunks::<64>();
            let (dst_blocks, dst_rem) = line[1..].as_chunks_mut::<48>();
            let zero = unsafe { vdupq_n_u8(0) };
            let (mut pr, mut pg, mut pb) = (zero, zero, zero);
            for (block, triples) in src_blocks.iter().zip(dst_blocks.iter_mut()) {
                // Apple Silicon has NEON. Load 16 RGBA pixels and store 16 filtered RGB triples.
                unsafe {
                    let uint8x16x4_t(r, g, b, _) = vld4q_u8(block.as_ptr());
                    let dr = vsubq_u8(r, vextq_u8::<15>(pr, r));
                    let dg = vsubq_u8(g, vextq_u8::<15>(pg, g));
                    let db = vsubq_u8(b, vextq_u8::<15>(pb, b));
                    vst3q_u8(triples.as_mut_ptr(), uint8x16x3_t(dr, dg, db));
                    (pr, pg, pb) = (r, g, b);
                }
            }
            let start = width - src_rem.len() / 4;
            for (at, (p, triple)) in (start..).zip(
                src_rem
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .zip(dst_rem.as_chunks_mut::<3>().0.iter_mut()),
            ) {
                for i in 0..3 {
                    triple[i] = if at == 0 {
                        p[i]
                    } else {
                        p[i].wrapping_sub(row[(at - 1) * 4 + i])
                    };
                }
            }
            compressor.write_data(&line).ok()?;
        }
        let data = compressor.finish().ok()?;
        let mut out = Vec::with_capacity(data.len() + 64);
        let mut enc = png::Encoder::new(&mut out, width as u32, height as u32);
        enc.set_color(png::ColorType::Rgb);
        let mut writer = enc.write_header().ok()?;
        writer.write_chunk(png::chunk::IDAT, &data).ok()?;
        writer.finish().ok()?;
        Some(out)
    }

    #[cfg(all(test, target_arch = "aarch64"))]
    fn rgb_png<'a>(
        rows: impl Iterator<Item = &'a [u8]> + Clone,
        width: usize,
        height: usize,
    ) -> Option<Vec<u8>> {
        if classify_rgba_rows(rows.clone()) == PixelKind::Rgba {
            return None;
        }
        rgb_png_unchecked(rows.clone(), width, height)
    }

    #[cfg(target_arch = "aarch64")]
    #[test]
    fn rgb_png_preserves_pixels_and_rejects_transparency() {
        for width in [1, 15, 16, 17, 31, 32, 33, 257] {
            let mut rgba: Vec<_> = (0..width * 3)
                .flat_map(|i| {
                    let v = i as u8;
                    [v, v.wrapping_mul(79), 255 - v, 255]
                })
                .collect();
            let encode = |p: &[u8]| rgb_png(p.chunks_exact(width * 4), width, 3);
            let bytes = encode(&rgba).unwrap();
            let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
                .read_info()
                .unwrap();
            let mut actual = vec![0; width * 3 * 3];
            let frame = reader.next_frame(&mut actual).unwrap();
            assert_eq!(frame.color_type, png::ColorType::Rgb);
            let expected: Vec<_> = rgba
                .as_chunks::<4>()
                .0
                .iter()
                .flat_map(|p| p[..3].iter().copied())
                .collect();
            assert_eq!(actual, expected);
            for pixel in [0, width / 2, width * 3 - 1] {
                rgba[pixel * 4 + 3] = 254;
                assert!(encode(&rgba).is_none());
                rgba[pixel * 4 + 3] = 255;
            }
        }
    }

    unsafe fn png_in(doc: &Doc, page_number: usize, width: usize) -> Option<Vec<u8>> {
        unsafe {
            if page_number == 0 || page_number > page_count(doc) || width == 0 {
                return None;
            }
            let page: *mut AnyObject = msg_send![doc.0, pageAtIndex: page_number - 1];
            if page.is_null() {
                return None;
            }
            let size = shown_size(page);
            if size.width <= 0.0 || size.height <= 0.0 {
                return None;
            }
            let scale = width as f64 / size.width;
            let height = (size.height * scale).round().max(1.0) as usize;
            if width.saturating_mul(height) > MOST_PIXELS {
                return None;
            }
            // Reuse one large, aligned bitmap. A concurrent render can always let AppKit allocate.
            static PIXELS: parking_lot::Mutex<Vec<u8>> = parking_lot::Mutex::new(Vec::new());
            let bytes = width * height * 4;
            if width.is_multiple_of(8)
                && (3_000_000 * 4..=32 * 1024 * 1024).contains(&bytes)
                && let Some(mut pixels) = PIXELS.try_lock()
            {
                if pixels.len() < bytes {
                    *pixels = vec![0; bytes];
                }
                let mut planes = [std::ptr::null_mut(); 5];
                planes[0] = pixels.as_mut_ptr();
                // NSBitmapImageRep borrows the plane. Drain the graphics context before unlocking it.
                return autoreleasepool(|_| {
                    draw_png(page, width, height, scale, planes.as_mut_ptr())
                });
            }
            draw_png(page, width, height, scale, std::ptr::null_mut())
        }
    }

    unsafe fn draw_png(
        page: *mut AnyObject,
        width: usize,
        height: usize,
        scale: f64,
        planes: *mut *mut u8,
    ) -> Option<Vec<u8>> {
        unsafe {
            let stride = if planes.is_null() {
                0
            } else {
                (width * 4) as isize
            };
            let rep: *mut AnyObject = msg_send![AnyClass::get(c"NSBitmapImageRep")?, alloc];
            let rep: *mut AnyObject = msg_send![
                rep,
                initWithBitmapDataPlanes: planes,
                pixelsWide: width as isize,
                pixelsHigh: height as isize,
                bitsPerSample: 8isize,
                samplesPerPixel: 4isize,
                hasAlpha: Bool::YES,
                isPlanar: Bool::NO,
                colorSpaceName: ns_string(c"NSDeviceRGBColorSpace"),
                bytesPerRow: stride,
                bitsPerPixel: 0isize
            ];
            if rep.is_null() {
                return None;
            }
            let png = (|| {
                let context: *mut AnyObject = msg_send![
                    AnyClass::get(c"NSGraphicsContext")?,
                    graphicsContextWithBitmapImageRep: rep
                ];
                if context.is_null() {
                    return None;
                }
                let cg: *mut c_void = msg_send![context, CGContext];
                if cg.is_null() {
                    return None;
                }
                CGContextSetRGBFillColor(cg, 1.0, 1.0, 1.0, 1.0);
                CGContextFillRect(
                    cg,
                    Rect {
                        origin: Point { x: 0.0, y: 0.0 },
                        size: Size {
                            width: width as f64,
                            height: height as f64,
                        },
                    },
                );
                CGContextScaleCTM(cg, scale, scale);
                // Turns and moves the crop box to the context's origin itself.
                let _: () = msg_send![page, drawWithBox: CROP_BOX, toContext: cg];
                let _: () = msg_send![context, flushGraphics];
                let raw: *const u8 = msg_send![rep, bitmapData];
                let row_bytes: usize = msg_send![rep, bytesPerRow];
                if raw.is_null() || row_bytes < width * 4 {
                    return None;
                }
                let packed_row = width * 4;
                let rows = (0..height)
                    .map(|y| std::slice::from_raw_parts(raw.add(y * row_bytes), packed_row));
                #[cfg(target_arch = "aarch64")]
                match classify_rgba_rows(rows.clone()) {
                    PixelKind::Gray => {
                        if let Some(png) = gray_png_unchecked(rows.clone(), width, height) {
                            return Some(png);
                        }
                    }
                    PixelKind::Rgb => {
                        if let Some(png) = rgb_png_unchecked(rows.clone(), width, height) {
                            return Some(png);
                        }
                    }
                    PixelKind::Rgba => {}
                }
                let mut out = Vec::with_capacity((width * height) / 4);
                let mut enc = png::Encoder::new(&mut out, width as u32, height as u32);
                enc.set_color(png::ColorType::Rgba);
                enc.set_depth(png::BitDepth::Eight);
                enc.set_compression(png::Compression::Fast);
                enc.set_filter(png::Filter::Sub);
                let mut writer = enc.write_header().ok()?;
                if row_bytes == packed_row {
                    let pixels = std::slice::from_raw_parts(raw, packed_row * height);
                    writer.write_image_data(pixels).ok()?;
                } else {
                    use std::io::Write as _;
                    let mut stream = writer.stream_writer().ok()?;
                    for row in rows {
                        stream.write_all(row).ok()?;
                    }
                    stream.finish().ok()?;
                }
                drop(writer);
                Some(out)
            })();
            let _: () = msg_send![rep, release];
            png
        }
    }
}

pub use imp::{
    annotations as pdf_annotations, outline as pdf_outline, page_png as pdf_page_png,
    page_sizes as pdf_page_sizes,
};

/// A compiled PDF's pages, by their keys (`Typeset::pages`), for the
/// Typst/LaTeX preview to draw natively: it asks for a page by the key it
/// shows rather than sending the PDF back. The last few compiles of each
/// file are kept, so pages still being drawn from an older one are found.
#[derive(Default)]
pub struct Previews(
    parking_lot::Mutex<
        std::collections::HashMap<std::path::PathBuf, std::collections::VecDeque<Compiled>>,
    >,
);

type TextCache = std::sync::Arc<parking_lot::Mutex<Vec<Option<Vec<PdfTextRun>>>>>;

type SizeCache = std::sync::Arc<std::sync::OnceLock<Option<Vec<PdfPageSize>>>>;

struct Compiled {
    pdf: std::sync::Arc<Vec<u8>>,
    keys: Vec<String>,
    key_index: std::collections::HashMap<String, usize>,
    docs: DocPool,
    texts: TextCache,
    sizes: SizeCache,
    full: bool,
}

fn index_keys(keys: &[String]) -> std::collections::HashMap<String, usize> {
    let mut index = std::collections::HashMap::with_capacity(keys.len());
    for (i, k) in keys.iter().enumerate() {
        index.entry(k.clone()).or_insert(i);
    }
    index
}

struct PoolState {
    idle: Vec<imp::OwnedDoc>,
    opened: usize,
}

struct Pool {
    state: parking_lot::Mutex<PoolState>,
    ready: parking_lot::Condvar,
}

impl Pool {
    fn new() -> DocPool {
        std::sync::Arc::new(Self {
            state: parking_lot::Mutex::new(PoolState {
                idle: Vec::new(),
                opened: 0,
            }),
            ready: parking_lot::Condvar::new(),
        })
    }

    fn acquire(&self, pdf: std::sync::Arc<Vec<u8>>, prefer_reuse: bool) -> Option<imp::OwnedDoc> {
        let mut guard = self.state.lock();
        loop {
            if let Some(doc) = guard.idle.pop() {
                return Some(doc);
            }
            let wait = (prefer_reuse && pdf.len() >= REUSE_DOC_BYTES && guard.opened > 0)
                || guard.opened >= MAX_POOLED_DOCS;
            if wait {
                self.ready.wait(&mut guard);
                continue;
            }
            guard.opened += 1;
            drop(guard);
            if let Some(doc) = imp::OwnedDoc::open(pdf) {
                return Some(doc);
            }
            let mut guard = self.state.lock();
            guard.opened = guard.opened.saturating_sub(1);
            self.ready.notify_one();
            return None;
        }
    }
}

/// Compiles kept per file for full compiles.
const KEPT: usize = 3;
/// Maximum kept compiles per file when storing incremental delta PDFs.
const MAX_DELTA_KEPT: usize = 16;
/// Maximum pooled `PDFDocument` instances per kept compile (bounds worker memory).
const MAX_POOLED_DOCS: usize = 2;
/// Above this PDF size, reuse an already-open `PDFDocument` for text extraction
/// rather than parsing a second full copy in PDFKit concurrently.
const REUSE_DOC_BYTES: usize = 128 * 1024;

type DocPool = std::sync::Arc<Pool>;

impl Previews {
    /// Whether pages can be drawn natively here (else nothing is kept).
    pub const NATIVE: bool = cfg!(target_os = "macos");

    /// Keep `file`'s newest compile: its page `keys` and `pdf`.
    pub fn remember(&self, file: &Path, keys: &[String], pdf: &[u8]) {
        if !Self::NATIVE {
            return;
        }
        self.remember_owned(file, keys, pdf.to_vec());
    }

    /// Keep `file`'s newest compile, taking ownership of `pdf` with zero copy.
    pub fn remember_owned(&self, file: &Path, keys: &[String], pdf: Vec<u8>) {
        if !Self::NATIVE {
            return;
        }
        let mut files = self.0.lock();
        let kept = files.entry(file.to_path_buf()).or_default();
        kept.push_front(Compiled {
            pdf: std::sync::Arc::new(pdf),
            key_index: index_keys(keys),
            keys: keys.to_vec(),
            docs: Pool::new(),
            texts: std::sync::Arc::new(parking_lot::Mutex::new(vec![None; keys.len()])),
            sizes: std::sync::Arc::new(std::sync::OnceLock::new()),
            full: true,
        });
        kept.truncate(KEPT);
    }

    /// Keep a delta PDF containing only `delta_keys`, retaining older entries
    /// that still serve unchanged pages in `all_keys`.
    pub fn remember_delta(
        &self,
        file: &Path,
        all_keys: &[String],
        delta_keys: &[String],
        pdf: Vec<u8>,
    ) {
        if !Self::NATIVE {
            return;
        }
        let mut files = self.0.lock();
        let kept = files.entry(file.to_path_buf()).or_default();
        kept.push_front(Compiled {
            pdf: std::sync::Arc::new(pdf),
            key_index: index_keys(delta_keys),
            keys: delta_keys.to_vec(),
            docs: Pool::new(),
            texts: std::sync::Arc::new(parking_lot::Mutex::new(vec![None; delta_keys.len()])),
            sizes: std::sync::Arc::new(std::sync::OnceLock::new()),
            full: false,
        });
        let live: std::collections::HashSet<&str> = all_keys.iter().map(String::as_str).collect();
        let mut covered: std::collections::HashSet<String> = std::collections::HashSet::new();
        kept.retain(|c| {
            let mut contributes = false;
            for k in &c.keys {
                if live.contains(k.as_str()) && covered.insert(k.clone()) {
                    contributes = true;
                }
            }
            contributes
        });
        kept.truncate(MAX_DELTA_KEPT);
    }

    /// Subset of `have` that `Previews` currently holds for `file`.
    pub fn cached_keys(&self, file: &Path, have: &[String]) -> Vec<String> {
        if !Self::NATIVE || have.is_empty() {
            return Vec::new();
        }
        let files = self.0.lock();
        let Some(kept) = files.get(file) else {
            return Vec::new();
        };
        let available: std::collections::HashSet<&str> = kept
            .iter()
            .flat_map(|c| c.keys.iter().map(String::as_str))
            .collect();
        have.iter()
            .filter(|k| available.contains(k.as_str()))
            .cloned()
            .collect()
    }

    /// The newest full compiled PDF kept for `file`, if any.
    pub fn latest_pdf(&self, file: &Path) -> Option<std::sync::Arc<Vec<u8>>> {
        self.0
            .lock()
            .get(file)
            .and_then(|kept| kept.front())
            .filter(|c| c.full)
            .map(|c| c.pdf.clone())
    }

    fn find_pool(&self, key: &str) -> Option<(std::sync::Arc<Vec<u8>>, DocPool, usize)> {
        let files = self.0.lock();
        files.values().flatten().find_map(|c| {
            c.key_index
                .get(key)
                .map(|&i| (c.pdf.clone(), c.docs.clone(), i + 1))
        })
    }

    fn with_doc<T>(
        pdf: std::sync::Arc<Vec<u8>>,
        pool: DocPool,
        prefer_reuse: bool,
        f: impl FnOnce(&imp::OwnedDoc) -> Option<T>,
    ) -> Option<T> {
        let doc = pool.acquire(pdf, prefer_reuse)?;
        let out = f(&doc);
        let mut guard = pool.state.lock();
        guard.idle.push(doc);
        pool.ready.notify_one();
        out
    }

    /// Each page's size in `keys`, reusing cached `PDFDocument` instances and
    /// caching each compile's sizes across calls.
    pub fn page_sizes(&self, keys: &[String]) -> Vec<Option<PdfPageSize>> {
        type Entry = (std::sync::Arc<Vec<u8>>, DocPool, SizeCache, usize);
        let matches: Vec<Option<Entry>> = {
            let files = self.0.lock();
            keys.iter()
                .map(|key| {
                    files.values().flatten().find_map(|c| {
                        c.key_index
                            .get(key)
                            .map(|&i| (c.pdf.clone(), c.docs.clone(), c.sizes.clone(), i + 1))
                    })
                })
                .collect()
        };
        matches
            .into_iter()
            .map(|hit| {
                let (pdf, pool, sizes, page) = hit?;
                sizes
                    .get_or_init(|| Self::with_doc(pdf, pool, false, imp::OwnedDoc::page_sizes))
                    .as_ref()?
                    .get(page - 1)
                    .copied()
            })
            .collect()
    }

    /// Draw page `key` at `width` pixels wide as PNG, reusing a cached `PDFDocument`.
    pub fn page_png(&self, key: &str, width: usize) -> Option<Vec<u8>> {
        let (pdf, pool, page) = self.find_pool(key)?;
        Self::with_doc(pdf, pool, false, |doc| doc.page_png(page, width))
    }

    /// Extract text runs for page `key`, reusing cached text runs and a cached `PDFDocument`.
    pub fn page_text(&self, key: &str) -> Option<Vec<PdfTextRun>> {
        let (pdf, pool, texts, page) = {
            let files = self.0.lock();
            files.values().flatten().find_map(|c| {
                c.key_index
                    .get(key)
                    .map(|&i| (c.pdf.clone(), c.docs.clone(), c.texts.clone(), i + 1))
            })?
        };
        if let Some(cached) = texts.lock().get(page - 1).and_then(|t| t.as_ref()) {
            return Some(cached.clone());
        }
        let runs = Self::with_doc(pdf, pool, true, |doc| doc.page_text(page))?;
        if let Some(slot) = texts.lock().get_mut(page - 1) {
            *slot = Some(runs.clone());
        }
        Some(runs)
    }

    /// `file`'s preview closed: its compiles go.
    pub fn forget(&self, file: &Path) {
        self.0.lock().remove(file);
    }
}

#[cfg(all(test, target_os = "macos"))]
pub use imp::data_page_png as pdf_data_page_png;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annotation_kinds_follow_the_viewers_names() {
        assert_eq!(kind_of("Highlight", ""), Some("Text"));
        assert_eq!(kind_of("Ink", "InkHighlight"), Some("Freehand"));
        assert_eq!(kind_of("Ink", ""), Some("Drawing"));
        assert_eq!(kind_of("Squiggly", ""), Some("Underline"));
        assert_eq!(kind_of("Link", ""), None);
        assert_eq!(kind_of("Popup", ""), None);
        assert!(reads_page_text("Underline", "a note"));
        assert!(reads_page_text("Text", ""));
        assert!(!reads_page_text("Text", "kept in the file"));
        assert!(!reads_page_text("Comment", ""));
    }

    #[cfg(target_os = "macos")]
    mod pdfkit {
        use super::super::*;
        use crate::testing::{pdf_with, two_page_pdf};

        fn write(dir: &tempfile::TempDir, name: &str, bytes: Vec<u8>) -> std::path::PathBuf {
            let file = dir.path().join(name);
            std::fs::write(&file, bytes).unwrap();
            file
        }

        #[test]
        fn reads_a_pdfs_bookmarks_with_their_pages() {
            let dir = tempfile::tempdir().unwrap();
            let pdf = write(
                &dir,
                "outlined.pdf",
                pdf_with(
                    " /Outlines 8 0 R",
                    "",
                    &[
                        "<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 3 >>",
                        "<< /Title (Chapter\\n  one) /Parent 8 0 R /Next 10 0 R /First 11 0 R /Last 11 0 R /Count 1 /Dest [3 0 R /Fit] >>",
                        "<< /Title (Chapter two) /Parent 8 0 R /Prev 9 0 R /Dest [4 0 R /Fit] >>",
                        "<< /Title (Section 1.1) /Parent 9 0 R /Dest [4 0 R /XYZ 0 700 0] >>",
                    ],
                ),
            );
            let entry = |level, text: &str, page| PdfOutlineEntry {
                level,
                text: text.into(),
                page: Some(page),
            };
            assert_eq!(
                pdf_outline(&pdf).unwrap(),
                [
                    entry(1, "Chapter one", 1),
                    entry(2, "Section 1.1", 2),
                    entry(1, "Chapter two", 2)
                ]
            );
            let plain = write(&dir, "plain.pdf", two_page_pdf());
            assert_eq!(pdf_outline(&plain).unwrap(), []);
            let junk = write(&dir, "junk.pdf", b"not a pdf".to_vec());
            assert_eq!(pdf_outline(&junk), None);
        }

        #[test]
        fn lists_annotations_with_the_text_they_mark() {
            let dir = tempfile::tempdir().unwrap();
            // Page 1's line "Sigma algebras" sits at x 72, baseline 700, 24 pt.
            let pdf = write(
                &dir,
                "annotated.pdf",
                pdf_with(
                    "",
                    " /Annots [8 0 R 9 0 R 10 0 R 11 0 R]",
                    &[
                        "<< /Type /Annot /Subtype /Highlight /Rect [70 690 260 725] /QuadPoints [70 725 260 725 70 690 260 690] /C [1 0.8 0] >>",
                        "<< /Type /Annot /Subtype /Text /Rect [300 700 320 720] /Contents (Check this) /C [0 0 1] >>",
                        "<< /Type /Annot /Subtype /Ink /Rect [70 600 200 650] /InkList [[70 600 200 650]] /IT /InkHighlight >>",
                        "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] >>",
                    ],
                ),
            );
            let list = pdf_annotations(&pdf).unwrap();
            assert_eq!(list.len(), 3, "{list:?}");
            assert_eq!(list[0].kind, "Text");
            assert_eq!(list[0].page, 0);
            assert_eq!(list[0].colour, "rgb(255, 204, 0)");
            assert!(list[0].text.contains("Sigma"), "{list:?}");
            assert_eq!(list[1].kind, "Comment");
            assert_eq!(list[1].text, "Check this");
            assert_eq!(list[1].colour, "rgb(0, 0, 255)");
            assert_eq!(list[2].kind, "Freehand");
            assert_eq!(list[2].colour, "");
        }

        #[test]
        fn reusing_a_bitmap_clears_the_previous_page() {
            let pdf = two_page_pdf();
            let first = pdf_data_page_png(&pdf, 1, 1800).unwrap();
            let second = pdf_data_page_png(&pdf, 2, 1800).unwrap();
            assert!(first != second);
            let _ = pdf_data_page_png(&pdf, 2, 2400).unwrap();
            let again = pdf_data_page_png(&pdf, 1, 1800).unwrap();
            assert!(again == first);
        }

        #[test]
        fn draws_pages_at_the_width_asked_for() {
            let dir = tempfile::tempdir().unwrap();
            let pdf = write(&dir, "plain.pdf", two_page_pdf());
            assert_eq!(
                pdf_page_sizes(&pdf).unwrap(),
                [PdfPageSize {
                    width: 612.0,
                    height: 792.0
                }; 2]
            );
            let png = pdf_page_png(&pdf, 2, 306).unwrap();
            assert_eq!(&png[1..4], b"PNG");
            // IHDR: width and height, big-endian, at bytes 16..24.
            let dim = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
            assert_eq!((dim(16), dim(20)), (306, 396));
            assert_eq!(pdf_page_png(&pdf, 3, 306), None);
            assert_eq!(pdf_page_png(&pdf, 0, 306), None);
        }

        #[test]
        fn a_compiles_pages_are_found_by_key_and_read_from_memory() {
            let previews = Previews::default();
            let bytes = two_page_pdf();
            previews.remember(Path::new("/v/a.typ"), &["k1".into(), "k2".into()], &bytes);
            let size = PdfPageSize {
                width: 612.0,
                height: 792.0,
            };
            assert_eq!(
                previews.page_sizes(&["k1".into(), "k2".into()]),
                [Some(size); 2]
            );
            assert_eq!(&previews.page_png("k2", 100).unwrap()[1..4], b"PNG");
            let runs = previews.page_text("k2").unwrap();
            assert_eq!(runs.len(), 1, "{runs:?}");
            assert_eq!(runs[0].text, "Lebesgue integral");
            // 24 pt Helvetica on the baseline at y 700 of a 792 pt page.
            assert!((runs[0].x - 72.0).abs() < 2.0, "{runs:?}");
            assert!(runs[0].y > 60.0 && runs[0].y < 100.0, "{runs:?}");
            assert!(runs[0].height > 15.0 && runs[0].height < 35.0, "{runs:?}");
            // By Helvetica's widths: 4,392 for "Lebesgue", 278 for the space, 3,279.
            for (edge, at) in runs[0].words.iter().zip([72.0, 177.4, 184.1, 262.8]) {
                assert!((edge - at).abs() < 1.0, "{runs:?}");
            }
            assert_eq!(runs[0].words.len(), 4, "{runs:?}");

            // Concurrent pool checkout/return across threads on the same compile.
            std::thread::scope(|s| {
                for _ in 0..4 {
                    s.spawn(|| {
                        assert_eq!(&previews.page_png("k1", 100).unwrap()[1..4], b"PNG");
                        assert_eq!(
                            previews.page_text("k2").unwrap()[0].text,
                            "Lebesgue integral"
                        );
                    });
                }
            });

            for n in 0..KEPT {
                previews.remember(Path::new("/v/a.typ"), &[format!("n{n}")], &bytes);
            }
            assert!(previews.page_png("k2", 100).is_none());
            previews.forget(Path::new("/v/a.typ"));
            assert!(previews.page_png("n0", 100).is_none());
        }
    }
}
