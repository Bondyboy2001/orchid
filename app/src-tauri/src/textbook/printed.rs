use super::cell_quality::PdfSource;
use super::continuations::{EquationLabels, PrintedRows, printed_pages};
use super::evidence::IndexedSource;
use super::recovery::{FileStamp, StampCache, file_stamp, find_tool};
use super::source_review::TableIndex;
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, OnceLock},
};

/// A PDF's text as laid out, a form feed between pages, with what the checks look up in it.
#[derive(Default)]
pub(super) struct PdfText {
    text: String,
    tables: OnceLock<TableIndex>,
    words: OnceLock<HashMap<String, u8>>,
    cells: OnceLock<PdfSource>,
    passages: OnceLock<IndexedSource>,
    pages: OnceLock<Vec<Vec<String>>>,
    rows: OnceLock<PrintedRows>,
    equation_labels: OnceLock<EquationLabels>,
}

impl PdfText {
    pub(super) fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            ..Self::default()
        }
    }

    /// The text of the PDF at `path`, empty when it can't be read.
    pub(super) fn of(path: &Path) -> Arc<Self> {
        Self::cached(file_stamp(path), || {
            super::pdf_native::extract_layout(path).or_else(|| {
                find_tool("pdftotext", |tool| {
                    tool.arg("-layout")
                        .arg(path)
                        .arg("-")
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                })
            })
        })
    }

    /// The text of the file with this stamp, from `read` the first time.
    pub(super) fn cached(
        stamp: Option<FileStamp>,
        read: impl FnOnce() -> Option<String>,
    ) -> Arc<Self> {
        static CACHE: StampCache<Arc<PdfText>> = StampCache::new(4);
        if let Some(hit) = stamp.as_ref().and_then(|key| CACHE.get(key)) {
            return hit;
        }
        let Some(text) = read() else {
            return Arc::default();
        };
        let text = Arc::new(Self::new(text));
        match stamp {
            Some(key) => CACHE.insert(key, text),
            None => text,
        }
    }

    pub(super) fn text(&self) -> &str {
        &self.text
    }

    pub(super) fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    pub(super) fn tables(&self) -> &TableIndex {
        self.tables.get_or_init(|| TableIndex::build(&self.text))
    }

    /// How often each word appears, in lower case.
    pub(super) fn words(&self) -> &HashMap<String, u8> {
        self.words.get_or_init(|| {
            let mut counts = HashMap::new();
            for word in self.text.split(|c: char| !c.is_alphabetic() && c != '-') {
                let word = word.trim_matches('-');
                if word.is_empty() {
                    continue;
                }
                let count = counts.entry(word.to_ascii_lowercase()).or_insert(0u8);
                *count = count.saturating_add(1);
            }
            counts
        })
    }

    pub(super) fn cells(&self) -> &PdfSource {
        self.cells.get_or_init(|| PdfSource::build(&self.text))
    }

    pub(super) fn passages(&self) -> &IndexedSource {
        self.passages
            .get_or_init(|| IndexedSource::build(&self.text))
    }

    /// Each page's rows that aren't blank.
    pub(super) fn pages(&self) -> &[Vec<String>] {
        self.pages.get_or_init(|| printed_pages(&self.text))
    }

    pub(super) fn rows(&self) -> &PrintedRows {
        self.rows.get_or_init(|| PrintedRows::build(self.pages()))
    }

    pub(super) fn equation_labels(&self) -> &EquationLabels {
        self.equation_labels
            .get_or_init(|| EquationLabels::build(self.pages()))
    }
}
