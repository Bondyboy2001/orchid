//! Typst files (`.typ`): compiled in Orchid as they're typed, to a PDF for
//! the preview beside the editor. The project root is the
//! file's folder, as `typst compile` has it. Fonts are Typst's own and the
//! system's, found once; packages (`@preview/…`) download into Orchid's
//! cache, and those installed for the typst CLI are used as they are.

use std::any::Any;
use std::collections::HashSet;
use std::io::{self, Cursor, Read};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::SystemTime;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use typst::diag::{FileResult, Severity, SourceDiagnostic, SourceResult};
use typst::foundations::{Bytes, Datetime, Duration};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook, FontInfo};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, WorldExt};
use typst_kit::datetime::Time;
use typst_kit::downloader::Downloader;
use typst_kit::files::{FileStore, FsRoot, SystemFiles};
use typst_kit::fonts::{self, FontStore};
use typst_kit::packages::{FsPackages, SystemPackages, UniversePackages};
use typst_layout::PagedDocument;

mod cache;
mod exec;
mod sync;

use cache::{Slot, SlotCache};

static LIBRARY: LazyLock<LazyHash<Library>> = LazyLock::new(|| LazyHash::new(Library::default()));
static PDF_OPTIONS: LazyLock<typst_pdf::PdfOptions> = LazyLock::new(|| typst_pdf::PdfOptions {
    tagged: false,
    ..Default::default()
});

/// A compile's result: a key per page naming what it shows, or none when
/// it failed (the preview keeps the last pages), and its errors. `pdf` is
/// the raw PDF bytes; left out when the pages are the caller's `have`.
#[derive(Debug, Clone)]
pub struct Typeset {
    pub pages: Option<Vec<String>>,
    pub pdf: Option<Vec<u8>>,
    pub errors: Vec<TypesetError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TypesetMeta<'a> {
    pages: &'a Option<Vec<String>>,
    has_pdf: bool,
    errors: &'a [TypesetError],
}

impl Typeset {
    /// No pages, for these reasons.
    pub(crate) fn failed(errors: Vec<TypesetError>) -> Typeset {
        Typeset {
            pages: None,
            pdf: None,
            errors,
        }
    }

    /// Nothing to show: a later compile of the same file took over.
    pub(crate) fn superseded() -> Typeset {
        Typeset::failed(Vec::new())
    }

    /// Pack into a binary frame: `[u32 LE meta_len][UTF-8 JSON meta][raw PDF bytes]`.
    pub fn into_binary(self) -> Vec<u8> {
        let meta = serde_json::to_vec(&TypesetMeta {
            pages: &self.pages,
            has_pdf: self.pdf.is_some(),
            errors: &self.errors,
        })
        .expect("TypesetMeta serializes");
        let pdf_len = self.pdf.as_ref().map_or(0, Vec::len);
        let mut buf = Vec::with_capacity(4 + meta.len() + pdf_len);
        buf.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        buf.extend_from_slice(&meta);
        if let Some(pdf) = self.pdf {
            buf.extend_from_slice(&pdf);
        }
        buf
    }
}

/// An error, and the line it's on (1-based) when that's in the file itself.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TypesetError {
    pub message: String,
    pub line: Option<u32>,
}

/// Where a spot in the file shows on its pages: the page (1-based) and the
/// boxes there, in points from the page's top-left corner.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PagePlace {
    pub page: u32,
    pub boxes: Vec<PageBox>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct PageBox {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A spot in the file a point on its pages shows: the line (1-based) and,
/// when known, how far into it (UTF-16 code units, as the editor counts).
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct SourcePlace {
    pub line: u32,
    pub column: Option<u32>,
}

/// Maximum compiled Typst documents kept in memory at once.
const MAX_CACHED_DOCS: usize = 12;

#[derive(Clone)]
pub struct Typesetter(Arc<Inner>);

struct Inner {
    /// `<app cache>/typst`: downloaded packages.
    packages: PathBuf,
    fonts: OnceLock<FontStore>,
    download: OnceLock<Arc<Download>>,
    /// Each file compiled, kept in an LRU cache so the next compile only
    /// redoes what changed; each locked on its own, so one compiling holds up
    /// no other.
    docs: Mutex<SlotCache<Doc>>,
}

struct Doc {
    main: FileId,
    /// The editor's text, which may not be saved yet.
    source: Source,
    /// Cached span ranges for `source`, invalidated whenever `source` changes.
    spans: Option<sync::SpanMap>,
    files: FileStore<SystemFiles>,
    /// The project's files the last compile read (imports, images), as they
    /// were on disk then.
    read: Vec<(PathBuf, Option<Stamp>)>,
    /// The pages last made: those the preview shows.
    pages: Option<PagedDocument>,
}

/// When a file was last changed, and its size.
type Stamp = (SystemTime, u64);

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

impl Typesetter {
    pub fn new(packages: PathBuf) -> Typesetter {
        Typesetter(Arc::new(Inner {
            packages,
            fonts: OnceLock::new(),
            download: OnceLock::new(),
            docs: Mutex::new(SlotCache::new(MAX_CACHED_DOCS)),
        }))
    }

    /// Find the fonts now (cached on disk after the first scan), so the first
    /// compile needn't re-scan every system font file on each launch.
    pub fn prepare(&self) {
        self.0.fonts.get_or_init(|| load_fonts(&self.0.packages));
    }

    /// Compile `text` as the Typst file at `file` (absolute). No PDF comes
    /// when its pages' keys are `have`, or when a newer compile for the same
    /// file superseded this one while waiting for the lock. Blocks: run it off
    /// the runtime.
    pub fn typeset(&self, file: &Path, text: String, have: &[String]) -> Result<Typeset, String> {
        self.typeset_inner(file, text, have, false)
            .map(|(out, _)| out)
    }

    /// Like `typeset`, but when only a subset of pages changed relative to
    /// `have`, exports only those changed pages into `Typeset::pdf` and returns
    /// their keys in the second tuple element (`None` when `pdf` is full or absent).
    pub fn typeset_native(
        &self,
        file: &Path,
        text: String,
        have: &[String],
    ) -> Result<(Typeset, Option<Vec<String>>), String> {
        self.typeset_inner(file, text, have, true)
    }

    /// Export a full PDF of the most recently compiled `file`, if still cached.
    pub fn render_pdf(&self, file: &Path) -> Option<Vec<u8>> {
        let slot = self.0.docs.lock().get(file)?;
        let doc = slot.value.lock();
        let pages = doc.pages.as_ref()?;
        typst_pdf::pdf(pages, &PDF_OPTIONS).ok()
    }

    fn typeset_inner(
        &self,
        file: &Path,
        text: String,
        have: &[String],
        delta_only: bool,
    ) -> Result<(Typeset, Option<Vec<String>>), String> {
        let fonts = self.0.fonts.get_or_init(|| load_fonts(&self.0.packages));
        let slot = {
            let mut cache = self.0.docs.lock();
            match cache.get(file) {
                Some(slot) => slot,
                None => {
                    let slot = Arc::new(Slot::new(self.open(file)?));
                    cache.insert(file.to_path_buf(), slot.clone());
                    slot
                }
            }
        };
        let ticket = slot.next_ticket();
        let mut doc = slot.value.lock();
        if !slot.is_current(ticket) {
            return Ok((Typeset::superseded(), None));
        }
        // Files read from disk (images, imports) are read again once one of
        // them changed; the text is edited in place, so parsing and layout
        // redo only what it touches.
        if doc.read.iter().any(|(path, was)| stamp(path) != *was) {
            doc.files.reset();
        }
        doc.source.replace(&text);
        doc.spans = None;
        let world = World {
            doc: &doc,
            fonts,
            time: Time::system(),
        };
        let failed = |errors: &[SourceDiagnostic]| {
            Typeset::failed(errors.iter().map(|e| world.error(e)).collect())
        };
        let warned = typst::compile::<PagedDocument>(&world);
        let (out, delta_keys, made) = match warned.output {
            Ok(document) => match pages_and_pdf(&document, have, delta_only) {
                Ok((out, delta)) => (out, delta, Some(document)),
                Err(errors) => (failed(&errors), None, None),
            },
            Err(errors) => (failed(&errors), None, None),
        };
        let laid_out = made.is_some();
        if laid_out {
            doc.pages = made;
        }
        // Packages don't change: only the project's files are watched.
        let main = doc.main;
        let (loader, ids) = doc.files.dependencies();
        let read = ids
            .filter(|&id| id != main && matches!(id.root(), VirtualRoot::Project))
            .filter_map(|id| loader.resolve(id).ok())
            .map(|path| {
                let was = stamp(&path);
                (path, was)
            })
            .collect();
        doc.read = read;
        // Keeps memory bounded across many compiles: what the last two didn't
        // use goes (2.1 GB kept for 155 pages with ten, 0.6 with two). While
        // a mistake is being typed no page is laid out, so the layouts wait
        // longer: the text that compiles again then finds them.
        typst::comemo::evict(if laid_out { 2 } else { 10 });
        Ok((out, delta_keys))
    }

    fn open(&self, file: &Path) -> Result<Doc, String> {
        let folder = file.parent().ok_or("A Typst file needs a folder")?;
        let vpath = VirtualPath::virtualize(folder, file).map_err(|e| format!("{e:?}"))?;
        let main = RootedPath::new(VirtualRoot::Project, vpath).intern();
        let packages = SystemPackages::from_parts(
            FsPackages::system_data(),
            Some(FsPackages::new(&self.0.packages)),
            UniversePackages::new(self.0.download.get_or_init(Default::default).clone()),
        );
        let files = FileStore::new(SystemFiles::new(
            FsRoot::new(folder.to_path_buf()),
            packages,
        ));
        Ok(Doc {
            main,
            source: Source::new(main, String::new()),
            spans: None,
            files,
            read: Vec::new(),
            pages: None,
        })
    }

    /// Where the text at `offset` (UTF-16 code units, as the editor counts)
    /// of `file` shows on the pages last made. None before any were, or
    /// when nothing there shows.
    pub fn place(&self, file: &Path, offset: usize) -> Option<PagePlace> {
        self.with_pages(file, |world, document, spans| {
            let source = &world.doc.source;
            let cursor = source.lines().utf16_to_byte(offset)?;
            sync::forward(world, document, source, spans, cursor)
        })
    }

    /// The spot in `file` that page `page` (1-based) of those last made
    /// shows at `(x, y)`, in points from its top-left corner.
    pub fn spot(&self, file: &Path, page: usize, x: f64, y: f64) -> Option<SourcePlace> {
        self.with_pages(file, |world, document, spans| {
            sync::backward(world, document, &world.doc.source, spans, page, x, y)
        })
    }

    fn with_pages<T>(
        &self,
        file: &Path,
        f: impl FnOnce(&World, &PagedDocument, &sync::SpanMap) -> Option<T>,
    ) -> Option<T> {
        let slot = self.0.docs.lock().get(file)?;
        let mut doc = slot.value.lock();
        doc.pages.as_ref()?;
        if doc.spans.is_none() {
            doc.spans = Some(sync::SpanMap::new(&doc.source));
        }
        let world = World {
            doc: &doc,
            fonts: self.0.fonts.get()?,
            time: Time::system(),
        };
        f(&world, doc.pages.as_ref()?, doc.spans.as_ref()?)
    }

    /// Drop the file kept for `file`, once no preview shows it.
    pub fn forget(&self, file: &Path) {
        let mut docs = self.0.docs.lock();
        docs.remove(file);
        if docs.is_empty() {
            // Release Typst's global memoization cache once no `.typ` preview is open.
            typst::comemo::evict(0);
        }
    }
}

/// `document`'s pages by their keys, and its PDF unless the keys are `have`.
/// When `delta_only` is set and some pages are already in `have`, only the
/// missing pages are exported via `page_ranges` (O(changed_pages) instead of
/// O(total_pages)).
fn pages_and_pdf(
    document: &PagedDocument,
    have: &[String],
    delta_only: bool,
) -> SourceResult<(Typeset, Option<Vec<String>>)> {
    let keys: Vec<String> = document
        .pages()
        .iter()
        .map(|page| format!("{:032x}", typst::utils::hash128(page)))
        .collect();
    if keys == have {
        return Ok((
            Typeset {
                pages: Some(keys),
                pdf: None,
                errors: Vec::new(),
            },
            None,
        ));
    }
    if delta_only && !have.is_empty() {
        let have_set: HashSet<&str> = have.iter().map(String::as_str).collect();
        let mut seen_new: HashSet<&str> = HashSet::new();
        let mut ranges = Vec::new();
        let mut delta_keys = Vec::new();
        for (idx, key) in keys.iter().enumerate() {
            if !have_set.contains(key.as_str()) && seen_new.insert(key.as_str()) {
                let p = NonZeroUsize::new(idx + 1).expect("1-based page");
                ranges.push(Some(p)..=Some(p));
                delta_keys.push(key.clone());
            }
        }
        if delta_keys.is_empty() {
            return Ok((
                Typeset {
                    pages: Some(keys),
                    pdf: None,
                    errors: Vec::new(),
                },
                None,
            ));
        }
        if delta_keys.len() < keys.len() {
            let opts = typst_pdf::PdfOptions {
                tagged: false,
                page_ranges: Some(typst::layout::PageRanges::new(ranges)),
                ..Default::default()
            };
            let pdf = typst_pdf::pdf(document, &opts)?;
            return Ok((
                Typeset {
                    pages: Some(keys),
                    pdf: Some(pdf),
                    errors: Vec::new(),
                },
                Some(delta_keys),
            ));
        }
    }
    let pdf = typst_pdf::pdf(document, &PDF_OPTIONS)?;
    Ok((
        Typeset {
            pages: Some(keys),
            pdf: Some(pdf),
            errors: Vec::new(),
        },
        None,
    ))
}

/// Typst's own fonts first (its defaults: Libertinus, New Computer Modern),
/// then the system's.
const FONT_CACHE_FILE: &str = "system-fonts-v1.json";

#[derive(Serialize, Deserialize)]
struct CachedSystemFonts {
    dirs: Vec<(PathBuf, u128)>,
    entries: Vec<(PathBuf, u32, FontInfo)>,
}

fn system_font_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    {
        roots.push(PathBuf::from("/System/Library/Fonts"));
        roots.push(PathBuf::from("/Library/Fonts"));
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            roots.push(home.join("Library/Fonts"));
            roots.push(home.join("Library/Application Support/Adobe/CoreSync/plugins/livetype/.r"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        roots.push(PathBuf::from("/usr/share/fonts"));
        roots.push(PathBuf::from("/usr/local/share/fonts"));
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            roots.push(home.join(".local/share/fonts"));
            roots.push(home.join(".fonts"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(win) = std::env::var_os("WINDIR") {
            roots.push(PathBuf::from(win).join("Fonts"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            roots.push(PathBuf::from(local).join("Microsoft\\Windows\\Fonts"));
        }
    }
    roots
}

fn collect_dir_stamps(dir: &Path, out: &mut Vec<(PathBuf, u128)>) {
    let Ok(meta) = std::fs::metadata(dir) else {
        return;
    };
    if !meta.is_dir() {
        return;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    out.push((dir.to_path_buf(), mtime));
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            collect_dir_stamps(&entry.path(), out);
        }
    }
}

fn system_font_dir_stamps() -> Vec<(PathBuf, u128)> {
    let mut out = Vec::new();
    for root in system_font_roots() {
        collect_dir_stamps(&root, &mut out);
    }
    out.sort();
    out
}

fn load_system_fonts(cache_dir: &Path) -> Vec<(fonts::FontPath, FontInfo)> {
    let dirs = system_font_dir_stamps();
    let cache_path = cache_dir.join(FONT_CACHE_FILE);
    if !dirs.is_empty()
        && let Ok(bytes) = std::fs::read(&cache_path)
        && let Ok(cached) = serde_json::from_slice::<CachedSystemFonts>(&bytes)
        && cached.dirs == dirs
    {
        return cached
            .entries
            .into_iter()
            .map(|(path, index, info)| (fonts::FontPath { path, index }, info))
            .collect();
    }
    let scanned: Vec<_> = fonts::system().collect();
    if !dirs.is_empty() {
        let to_save = CachedSystemFonts {
            dirs,
            entries: scanned
                .iter()
                .map(|(fp, info)| (fp.path.clone(), fp.index, info.clone()))
                .collect(),
        };
        if let Ok(json) = serde_json::to_string(&to_save) {
            let _ = orchid_api::fs::write_whole(&cache_path, &json);
        }
    }
    scanned
}

fn load_fonts(cache_dir: &Path) -> FontStore {
    // Unpacked while the system's are found (or loaded from disk cache).
    let bundled = std::thread::spawn(bundled_fonts);
    let system = load_system_fonts(cache_dir);
    let mut store = FontStore::new();
    store.extend(bundled.join().expect("unpacking Typst's fonts"));
    store.extend(system);
    store
}

/// Typst's own fonts, as build.rs packed them.
fn bundled_fonts() -> Vec<(Font, FontInfo)> {
    static PACKED: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/fonts.br"));
    let mut packed = brotli_decompressor::Decompressor::new(PACKED, 1 << 16);
    let mut fonts = Vec::new();
    let mut len = [0; 4];
    while packed.read_exact(&mut len).is_ok() {
        let mut data = vec![0; u32::from_le_bytes(len) as usize];
        packed.read_exact(&mut data).expect("a whole font");
        fonts.extend(Font::iter(Bytes::new(data)).map(|font| {
            let info = font.info().clone();
            (font, info)
        }));
    }
    fonts
}

struct World<'a> {
    doc: &'a Doc,
    fonts: &'a FontStore,
    time: Time,
}

impl World<'_> {
    fn error(&self, e: &SourceDiagnostic) -> TypesetError {
        debug_assert!(e.severity == Severity::Error);
        let mut message = e.message.to_string();
        let mut line = None;
        if let Some(id) = e.span.id()
            && let Some(range) = self.range(e.span)
            && let Ok(source) = typst::World::source(self, id)
            && let Some(at) = source.lines().byte_to_line(range.start)
        {
            let at = at as u32 + 1;
            if id == self.doc.main {
                line = Some(at);
            } else {
                let name = match id.root() {
                    VirtualRoot::Project => id.vpath().get_without_slash().to_string(),
                    VirtualRoot::Package(spec) => {
                        format!("{spec}/{}", id.vpath().get_without_slash())
                    }
                };
                message = format!("{name}:{at}: {message}");
            }
        }
        for hint in &e.hints {
            message.push_str(&format!("\nhint: {}", hint.v));
        }
        TypesetError { message, line }
    }
}

impl typst::World for World<'_> {
    fn library(&self) -> &LazyHash<Library> {
        &LIBRARY
    }

    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.book()
    }

    fn main(&self) -> FileId {
        self.doc.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        if id == self.doc.main {
            Ok(self.doc.source.clone())
        } else {
            self.doc.files.source(id)
        }
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if id == self.doc.main {
            return Ok(Bytes::from_string(self.doc.source.text().to_string()));
        }
        self.doc.files.file(id)
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.font(index)
    }

    fn today(&self, offset: Option<Duration>) -> Option<Datetime> {
        self.time.today(offset)
    }
}

/// Fetches packages from Typst Universe with Orchid's HTTP client. Called
/// on a blocking thread, so it can wait for the async client.
struct Download(reqwest::Client);

impl Default for Download {
    fn default() -> Download {
        Download(
            reqwest::Client::builder()
                .user_agent("Orchid")
                .build()
                .unwrap_or_default(),
        )
    }
}

impl Downloader for Download {
    fn stream(&self, _key: &dyn Any, url: &str) -> io::Result<(Option<usize>, Box<dyn Read>)> {
        let fetch = async {
            let response = self.0.get(url).send().await?.error_for_status()?;
            response.bytes().await
        };
        let bytes = orchid_api::rt::block_on(fetch).map_err(|e| {
            if e.status() == Some(reqwest::StatusCode::NOT_FOUND) {
                io::Error::new(io::ErrorKind::NotFound, e)
            } else {
                io::Error::other(e)
            }
        })?;
        Ok((Some(bytes.len()), Box::new(Cursor::new(bytes))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typesetter() -> (tempfile::TempDir, Typesetter, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("doc.typ");
        std::fs::write(&file, "").unwrap();
        let t = Typesetter::new(dir.path().join("cache"));
        (dir, t, file)
    }

    #[test]
    fn it_comes_as_a_pdf_and_not_again_when_no_page_changed() {
        let (_dir, t, file) = typesetter();
        let out = t
            .typeset(&file, "= Hello\n#pagebreak()\nWorld".into(), &[])
            .unwrap();
        let pages = out.pages.clone().unwrap();
        assert_eq!(pages.len(), 2);
        let pdf = out.pdf.clone().unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        let bin = out.into_binary();
        let meta_len = u32::from_le_bytes(bin[..4].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&bin[4..4 + meta_len]).unwrap();
        assert_eq!(meta["hasPdf"], true);
        assert_eq!(meta["pages"].as_array().unwrap().len(), 2);
        assert_eq!(&bin[4 + meta_len..], pdf.as_slice());

        // A comment changes no page; an edit to the second changes only it.
        let same = t
            .typeset(&file, "= Hello\n#pagebreak()\nWorld // x".into(), &pages)
            .unwrap();
        assert!(same.pdf.is_none());
        let again = t
            .typeset(&file, "= Hello\n#pagebreak()\nWorld!".into(), &pages)
            .unwrap();
        let keys = again.pages.unwrap();
        assert_eq!(keys[0], pages[0]);
        assert_ne!(keys[1], pages[1]);
        assert!(again.pdf.is_some());
    }

    #[test]
    fn an_error_has_its_line_and_no_pages() {
        let (_dir, t, file) = typesetter();
        let out = t.typeset(&file, "Hi\n\n#nope".into(), &[]).unwrap();
        assert!(out.pages.is_none());
        assert_eq!(out.errors.len(), 1);
        assert_eq!(out.errors[0].line, Some(3));
        assert!(
            out.errors[0].message.contains("nope"),
            "{}",
            out.errors[0].message
        );
    }

    #[test]
    fn files_beside_it_are_read_and_read_again() {
        let (dir, t, file) = typesetter();
        std::fs::write(dir.path().join("part.typ"), "#let word = \"one\"").unwrap();
        let text = "#import \"part.typ\": word\n#word";
        let first = t.typeset(&file, text.into(), &[]).unwrap().pages.unwrap();
        std::fs::write(dir.path().join("part.typ"), "#let word = \"two\"").unwrap();
        let second = t.typeset(&file, text.into(), &[]).unwrap().pages.unwrap();
        assert_ne!(first[0], second[0]);
    }

    #[test]
    fn an_import_made_after_it_was_missed_is_read() {
        let (dir, t, file) = typesetter();
        let text = "#import \"later.typ\": x\n#x";
        assert!(t.typeset(&file, text.into(), &[]).unwrap().pages.is_none());
        std::fs::write(dir.path().join("later.typ"), "#let x = 1").unwrap();
        assert!(t.typeset(&file, text.into(), &[]).unwrap().pages.is_some());
    }

    /// The UTF-16 offset of `word` in `text`.
    fn at(text: &str, word: &str) -> usize {
        text[..text.find(word).unwrap()].encode_utf16().count()
    }

    #[test]
    fn a_spot_in_the_text_shows_on_its_page() {
        let (_dir, t, file) = typesetter();
        let text = "= Title\n\nHello world\n#let x = 1\n#pagebreak()\nSecond page";
        assert!(t.place(&file, 0).is_none(), "nothing before a compile");
        t.typeset(&file, text.into(), &[]).unwrap();

        let hello = t.place(&file, at(text, "Hello") + 2).unwrap();
        let world = t.place(&file, at(text, "world")).unwrap();
        let title = t.place(&file, at(text, "Title")).unwrap();
        assert_eq!((hello.page, world.page, title.page), (1, 1, 1));
        let [h] = hello.boxes[..] else {
            panic!("{hello:?}")
        };
        let [w] = world.boxes[..] else {
            panic!("{world:?}")
        };
        // One word each, side by side on a line under the heading.
        assert!(w.x > h.x + h.width - 0.01, "{h:?} {w:?}");
        assert!((w.y - h.y).abs() < 0.5 && h.height > 5.0 && h.height < 20.0);
        assert!(title.boxes[0].y + title.boxes[0].height <= h.y + 0.5);

        let second = t.place(&file, at(text, "Second")).unwrap();
        assert_eq!(second.page, 2);
        // Code that shows nothing, or a blank line, has no place.
        assert!(t.place(&file, at(text, "let") + 1).is_none());
        assert!(t.place(&file, at(text, "\n\nHello") + 1).is_none());
    }

    #[test]
    fn a_click_on_a_page_finds_its_text_spot() {
        let (_dir, t, file) = typesetter();
        let text = "Intro\n\nHello world";
        t.typeset(&file, text.into(), &[]).unwrap();
        let world = t.place(&file, at(text, "world")).unwrap().boxes[0];
        let middle = |b: PageBox| (b.x + b.width * 0.3, b.y + b.height / 2.0);
        let (x, y) = middle(world);
        let spot = t.spot(&file, 1, x, y).unwrap();
        assert_eq!(spot.line, 3);
        let column = spot.column.unwrap();
        assert!((6..=11).contains(&column), "{spot:?}");
        // Just right of the line still finds it; far off finds nothing.
        let end = t.spot(&file, 1, world.x + world.width + 4.0, y).unwrap();
        assert_eq!(
            end,
            SourcePlace {
                line: 3,
                column: Some(11)
            }
        );
        assert!(t.spot(&file, 1, x, y + 400.0).is_none());
        assert!(t.spot(&file, 2, x, y).is_none());
    }

    #[test]
    fn places_hold_while_the_text_is_broken() {
        let (_dir, t, file) = typesetter();
        let text = "Hello world";
        t.typeset(&file, text.into(), &[]).unwrap();
        let broken = format!("{text}\n#nope");
        assert!(t.typeset(&file, broken, &[]).unwrap().pages.is_none());
        assert_eq!(t.place(&file, at(text, "world")).unwrap().page, 1);
    }

    #[test]
    fn a_missing_import_names_the_file() {
        let (_dir, t, file) = typesetter();
        let out = t
            .typeset(&file, "#import \"gone.typ\": x".into(), &[])
            .unwrap();
        assert_eq!(out.errors[0].line, Some(1));
        assert!(
            out.errors[0].message.contains("gone.typ"),
            "{}",
            out.errors[0].message
        );
    }
}

pub mod latex;
pub mod page_pdf;
