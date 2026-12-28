//! Full-text search with tantivy. Like the SQLite index it is a disposable
//! cache, stored next to it. Notes are keyed by vault path.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::TryLockError;
use std::io::{self, Write};
use std::ops::{Bound, ControlFlow, Range};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;
use tantivy::collector::TopDocs;
use tantivy::directory::error::{DeleteError, LockError, OpenReadError, OpenWriteError};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, Lock, MmapDirectory, TerminatingWrite,
    WatchCallback, WatchHandle, WritePtr,
};
use tantivy::query::{BooleanQuery, BoostQuery, Occur, Query, RangeQuery, TermQuery};
use tantivy::schema::{
    FAST, Field, IndexRecordOption, NumericOptions, STORED, STRING, Schema, TextFieldIndexing,
    TextOptions, Value,
};
#[cfg(test)]
use tantivy::snippet::SnippetGenerator;
use tantivy::tokenizer::{
    AsciiFoldingFilter, LowerCaser, RemoveLongFilter, TextAnalyzer, Token, TokenStream, Tokenizer,
};
use tantivy::{
    DocId, DocSet, Index, IndexReader, IndexSettings, IndexWriter, ReloadPolicy, Score, Searcher,
    TERMINATED, TantivyDocument, Term,
};

use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

use crate::excerpt::readable;
use crate::parse::{ParsedNote, is_tag_name, line_at};
use crate::paths;
use crate::{Error, Result};

/// Snippet highlight markers (STX / ETX). The UI turns the text between them
/// into highlighted spans.
pub const HIT_START: char = '\u{2}';
pub const HIT_END: char = '\u{3}';

/// Bump when fields or tokenization change; the index is then rebuilt.
/// (11: index frontmatter tokens for exact-search pre-filtering.)
const VERSION: &str = "11";
const TOKENIZER: &str = "orchid";
const TITLE_BOOST: f32 = 10.0;
/// The most a snippet shows, in bytes.
const SNIPPET_CHARS: usize = 160;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct SearchHit {
    pub path: String,
    /// Body excerpt with matches wrapped in `HIT_START` / `HIT_END`.
    pub snippet: String,
    /// 0-based line of the excerpt in the note (best effort); in a PDF,
    /// the 0-based page.
    pub line: u32,
    /// The heading it is under, in a note.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub section: Option<String>,
    /// The other lines (in a PDF, pages) it matches, in order.
    pub more: Vec<HitLine>,
}

/// Another match in a file already found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct HitLine {
    /// As `SearchHit`'s.
    pub snippet: String,
    pub line: u32,
    /// The heading it is under, in a note.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub section: Option<String>,
}

/// The most other matches a hit lists.
pub(crate) const MORE_HITS: usize = 100;

/// A tag and how many notes use it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TagCount {
    /// Without the leading `#`.
    pub tag: String,
    pub count: u32,
}

#[derive(Clone, Copy)]
struct Fields {
    path: Field,
    title: Field,
    body: Field,
    body_line: Field,
    /// The frontmatter block of a note that has one (stored, not indexed), so
    /// `fm` + `body` is the file's whole text for `search_exact`.
    fm: Field,
    /// Each tag and its parents (`a/b/c` -> `a`, `a/b`, `a/b/c`), folded.
    tags: Field,
    /// Each tag as written (NFC), for listing them.
    tag_names: Field,
    /// `pdf` for a PDF's text (absent for notes).
    kind: Field,
    /// The size and modified time of the PDF the text was read from.
    pdf_size: Field,
    pdf_mtime: Field,
}

/// Between a PDF's pages in its indexed text.
const PAGE_BREAK: char = '\u{c}';
const PDF: &str = "pdf";

/// The PDF a search document was read from, as it was then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PdfStamp {
    pub size: u64,
    pub mtime_ns: i64,
}

struct PendingNote {
    path: String,
    body: String,
    body_line: u32,
}

pub struct SearchIndex {
    // Only valid when all pending changes replace this one note.
    pending_note: Mutex<Option<Arc<PendingNote>>>,
    index: Index,
    writer: Mutex<Option<IndexWriter>>,
    /// Adds or deletes since the last commit (set under the writer lock).
    pending: AtomicBool,
    /// True between `start_bulk` and `finish_bulk`, so idle retirement never
    /// tears down the multi-threaded bulk writer mid-reindex.
    bulk: AtomicBool,
    reader: IndexReader,
    f: Fields,
    /// `tags()` as of a searcher generation.
    tags: Mutex<Option<(u64, Vec<TagCount>)>>,
    /// Wakes whoever commits a moment later (see `commit_soon`).
    soon: Mutex<Option<crossbeam_channel::Sender<()>>>,
    /// Snippet tokens, most recently used first (see `SnippetWords`).
    snippet_words: Mutex<Vec<Arc<SnippetWords>>>,
}

/// How many words the snippet cache holds at most (about 12 MB; a book
/// is ~170k). Also bound the number of very short documents.
const KEPT_WORDS: usize = 1_000_000;

/// A document's words as the snippet tokenizer reads them (each one's byte
/// span and an id for it lower-cased), read once. A search's snippet then
/// walks these instead of reading the whole text again: a book's text is a
/// million characters, and reading it took nearly all of a search's time.
#[derive(Default)]
struct FnvHasher(u64);

impl std::hash::Hasher for FnvHasher {
    fn write(&mut self, bytes: &[u8]) {
        let mut h = if self.0 == 0 {
            0xcbf2_9ce4_8422_2325
        } else {
            self.0
        };
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        self.0 = h;
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

type FastMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<FnvHasher>>;
type Posting = (u32, u32, u32);

#[derive(Clone, PartialEq)]
enum SnippetKey {
    Extracted(String, u64, i64),
    // Addresses are only stable within a searcher generation.
    Note(u64, tantivy::DocAddress),
}

struct SnippetWords {
    key: SnippetKey,
    /// Byte span `(start, stop)` of each `SNIPPET_CHARS`-bounded fragment.
    fragments: Vec<(u32, u32)>,
    /// Occurrences `(frag_idx, from, to)` grouped by word id, in token order.
    postings: Vec<Posting>,
    /// `(start, len)` in `postings` for each lower-cased word.
    ids: FastMap<String, (u32, u32)>,
    /// Byte offsets of `PAGE_BREAK` characters in `body`, sorted.
    page_breaks: Vec<u32>,
}

impl SnippetWords {
    fn read(key: SnippetKey, body: &str) -> SnippetWords {
        let mut analyzer = analyzer();
        let mut stream = analyzer.token_stream(body);
        let cap = (body.len() / 64).min(65_536);
        let mut id_map: FastMap<String, u32> =
            FastMap::with_capacity_and_hasher(cap, Default::default());
        let mut counts: Vec<u32> = Vec::with_capacity(cap);
        let mut raw: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(body.len() / 6);
        let mut fragments: Vec<(u32, u32)> = Vec::with_capacity(body.len() / SNIPPET_CHARS + 1);
        let (mut start, mut stop) = (0usize, 0usize);
        while let Some(t) = stream.next() {
            let (from, to) = (t.offset_from, t.offset_to);
            if to - start > SNIPPET_CHARS {
                fragments.push((start as u32, stop as u32));
                start = from;
            }
            stop = to;
            let frag_idx = fragments.len() as u32;
            // `analyzer()` already runs `LowerCaser`, so `t.text` is lowercased.
            let id = match id_map.get(t.text.as_str()) {
                Some(&id) => {
                    counts[id as usize] += 1;
                    id
                }
                None => {
                    let next = counts.len() as u32;
                    id_map.insert(t.text.clone(), next);
                    counts.push(1);
                    next
                }
            };
            raw.push((frag_idx, from as u32, to as u32, id));
        }
        fragments.push((start as u32, stop as u32));

        let mut offsets = Vec::with_capacity(counts.len());
        let mut total = 0u32;
        for &c in &counts {
            offsets.push(total);
            total += c;
        }
        let mut ids: FastMap<String, (u32, u32)> =
            FastMap::with_capacity_and_hasher(id_map.len(), Default::default());
        for (word, id) in id_map {
            let idx = id as usize;
            ids.insert(word, (offsets[idx], counts[idx]));
        }
        let mut postings = vec![(0u32, 0u32, 0u32); raw.len()];
        for (frag_idx, from, to, id) in raw {
            let slot = &mut offsets[id as usize];
            postings[*slot as usize] = (frag_idx, from, to);
            *slot += 1;
        }
        let page_breaks = memchr::memchr_iter(PAGE_BREAK as u8, body.as_bytes())
            .map(|i| i as u32)
            .collect();
        SnippetWords {
            key,
            fragments,
            postings,
            ids,
            page_breaks,
        }
    }

    fn page_at(&self, byte_offset: usize) -> u32 {
        self.page_breaks
            .partition_point(|&p| (p as usize) < byte_offset) as u32
    }

    /// Everywhere the `terms` are, in order, each with which term it is.
    fn marks(&self, terms: &BTreeMap<String, Score>) -> Vec<Mark> {
        let mut out: Vec<Mark> = terms
            .keys()
            .enumerate()
            .filter_map(|(i, t)| self.ids.get(t).map(|&at| (i, at)))
            .flat_map(|(i, (start, len))| {
                self.postings[start as usize..(start + len) as usize]
                    .iter()
                    .map(move |&(_, from, to)| (from as usize..to as usize, i))
            })
            .collect();
        out.sort_unstable_by_key(|(r, _)| r.start);
        out
    }

    /// The fragment of at most `max` bytes tantivy's `SnippetGenerator`
    /// would pick, and the spans of the `terms` in it (both in the text):
    /// fragments are cut where a word would take one past `max`, scored by
    /// the terms in them, and the best wins (the first of equals). None if
    /// no term is there.
    fn snippet(&self, terms: &BTreeMap<String, Score>, max: usize) -> Option<Excerpt> {
        debug_assert_eq!(max, SNIPPET_CHARS);
        let mut lists: Vec<(&[Posting], Score)> = Vec::with_capacity(terms.len());
        for (t, &score) in terms {
            if let Some(&(start, len)) = self.ids.get(t) {
                let start = start as usize;
                lists.push((&self.postings[start..start + len as usize], score));
            }
        }
        if lists.is_empty() {
            return None;
        }
        if lists.len() == 1 {
            let (list, term_score) = lists[0];
            let mut best: Option<(Score, u32, usize, usize)> = None;
            let mut i = 0;
            while i < list.len() {
                let frag = list[i].0;
                let run_start = i;
                let mut score = 0.0 as Score;
                while i < list.len() && list[i].0 == frag {
                    score += term_score;
                    i += 1;
                }
                if score > 0.0 && best.is_none_or(|b| score > b.0) {
                    best = Some((score, frag, run_start, i));
                }
            }
            return best.map(|(_, frag, run_start, run_end)| {
                let (s, e) = self.fragments[frag as usize];
                let marks = list[run_start..run_end]
                    .iter()
                    .map(|&(_, f, t)| f as usize..t as usize)
                    .collect();
                (s as usize..e as usize, marks)
            });
        }

        // k-way merge across the matching terms' posting lists (each sorted by
        // `(frag_idx, from, to)`), visiting only fragments with a hit.
        let mut cursors = vec![0usize; lists.len()];
        let mut best: Option<(Score, u32, Vec<Range<usize>>)> = None;
        let mut cur_frag: Option<u32> = None;
        let mut cur_score = 0.0 as Score;
        let mut cur_marks = Vec::new();
        loop {
            let mut pick: Option<(usize, (u32, u32, u32))> = None;
            for (li, (list, _)) in lists.iter().enumerate() {
                let idx = cursors[li];
                if idx < list.len() {
                    let entry = list[idx];
                    if pick.is_none_or(|(_, best_entry)| entry < best_entry) {
                        pick = Some((li, entry));
                    }
                }
            }
            let Some((li, (frag, from, to))) = pick else {
                break;
            };
            cursors[li] += 1;
            if cur_frag != Some(frag) {
                if let Some(prev_frag) = cur_frag {
                    if cur_score > 0.0 && best.as_ref().is_none_or(|b| cur_score > b.0) {
                        best = Some((cur_score, prev_frag, std::mem::take(&mut cur_marks)));
                    }
                    cur_marks.clear();
                }
                cur_frag = Some(frag);
                cur_score = 0.0;
            }
            cur_score += lists[li].1;
            cur_marks.push(from as usize..to as usize);
        }
        if let Some(prev_frag) = cur_frag
            && cur_score > 0.0
            && best.as_ref().is_none_or(|b| cur_score > b.0)
        {
            best = Some((cur_score, prev_frag, cur_marks));
        }
        best.map(|(_, frag, marks)| {
            let (s, e) = self.fragments[frag as usize];
            (s as usize..e as usize, marks)
        })
    }
}

fn err(e: impl std::fmt::Display) -> Error {
    Error::Search(e.to_string())
}

fn schema() -> (Schema, Fields) {
    let mut b = Schema::builder();
    let text = TextOptions::default().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer(TOKENIZER)
            .set_index_option(IndexRecordOption::WithFreqs),
    );
    let fm_text = TextOptions::default()
        .set_indexing_options(
            TextFieldIndexing::default()
                .set_tokenizer(TOKENIZER)
                .set_index_option(IndexRecordOption::Basic),
        )
        .set_stored();
    let f = Fields {
        path: b.add_text_field("path", STRING | STORED | FAST),
        title: b.add_text_field("title", text.clone()),
        body: b.add_text_field("body", text | STORED),
        body_line: b.add_u64_field("body_line", NumericOptions::default().set_stored()),
        fm: b.add_text_field("fm", fm_text),
        tags: b.add_text_field("tags", STRING),
        tag_names: b.add_text_field("tag_names", STRING),
        kind: b.add_text_field("kind", STRING | STORED),
        pdf_size: b.add_u64_field(
            "pdf_size",
            NumericOptions::default().set_stored().set_fast(),
        ),
        pdf_mtime: b.add_i64_field(
            "pdf_mtime",
            NumericOptions::default().set_stored().set_fast(),
        ),
    };
    (b.build(), f)
}

/// Splits text into words (runs of letters and digits), except that runs of
/// Chinese, Japanese or Korean characters, which have no spaces between
/// words, become overlapping character pairs: 東京タワー -> 東京 京タ タワ ワー.
/// A query is cut the same way, so any word of two or more characters inside
/// a sentence is found. A lone CJK character stays one token. Words keep
/// their combining marks and are NFC-normalised, so a decomposed `é` (as
/// Finder writes names) is one letter, folded to `e` like a composed one.
#[derive(Clone, Default)]
struct WordsAndBigrams {
    /// Reused for every token, as tantivy's own tokenizers do.
    token: Token,
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x3040..=0x30FF       // Hiragana, Katakana
        | 0x31F0..=0x31FF     // Katakana extensions
        | 0x3400..=0x4DBF     // CJK extension A
        | 0x4E00..=0x9FFF     // CJK unified ideographs
        | 0xAC00..=0xD7AF     // Hangul syllables
        | 0xF900..=0xFAFF     // CJK compatibility ideographs
        | 0xFF66..=0xFF9F     // half-width Katakana
        | 0x20000..=0x2FA1F) // CJK extensions B-F
}

/// [`WordsAndBigrams`] over one text, one token at a time.
struct WordsStream<'a> {
    text: &'a str,
    /// Where scanning resumes.
    at: usize,
    /// Inside a CJK run: where the first character of the next pair starts.
    pair_from: Option<usize>,
    token: &'a mut Token,
}

impl WordsStream<'_> {
    fn next_char(&self) -> Option<char> {
        self.text[self.at..].chars().next()
    }

    fn emit(&mut self, from: usize, to: usize) -> bool {
        let word = &self.text[from..to];
        let t = &mut *self.token;
        t.offset_from = from;
        t.offset_to = to;
        t.position = t.position.wrapping_add(1);
        t.text.clear();
        if word.is_ascii() {
            t.text.push_str(word);
        } else {
            t.text.extend(word.nfc());
        }
        true
    }
}

impl TokenStream for WordsStream<'_> {
    fn advance(&mut self) -> bool {
        let bytes = self.text.as_bytes();
        loop {
            if let Some(from) = self.pair_from {
                match self.next_char() {
                    Some(c) if is_cjk(c) => {
                        let to = self.at + c.len_utf8();
                        self.pair_from = Some(self.at);
                        self.at = to;
                        return self.emit(from, to);
                    }
                    _ => self.pair_from = None,
                }
            }
            while self.at < bytes.len() {
                let b = bytes[self.at];
                if b >= 0x80 || b.is_ascii_alphanumeric() {
                    break;
                }
                self.at += 1;
            }
            if self.at >= bytes.len() {
                return false;
            }
            if bytes[self.at] < 0x80 {
                let from = self.at;
                self.at += 1;
                while self.at < bytes.len() && bytes[self.at].is_ascii_alphanumeric() {
                    self.at += 1;
                }
                if self.at >= bytes.len() || bytes[self.at] < 0x80 {
                    let t = &mut *self.token;
                    t.offset_from = from;
                    t.offset_to = self.at;
                    t.position = t.position.wrapping_add(1);
                    t.text.clear();
                    t.text.push_str(&self.text[from..self.at]);
                    return true;
                }
                let rest = &self.text[self.at..];
                self.at += rest
                    .find(|c: char| !((c.is_alphanumeric() && !is_cjk(c)) || is_combining_mark(c)))
                    .unwrap_or(rest.len());
                return self.emit(from, self.at);
            }
            let Some(c) = self.next_char() else {
                return false;
            };
            let from = self.at;
            self.at += c.len_utf8();
            if is_cjk(c) {
                match self.next_char() {
                    Some(d) if is_cjk(d) => self.pair_from = Some(from),
                    _ => return self.emit(from, self.at),
                }
            } else if c.is_alphanumeric() {
                let rest = &self.text[self.at..];
                self.at += rest
                    .find(|c: char| !((c.is_alphanumeric() && !is_cjk(c)) || is_combining_mark(c)))
                    .unwrap_or(rest.len());
                return self.emit(from, self.at);
            }
        }
    }
    fn token(&self) -> &Token {
        self.token
    }
    fn token_mut(&mut self) -> &mut Token {
        self.token
    }
}

impl Tokenizer for WordsAndBigrams {
    type TokenStream<'a> = WordsStream<'a>;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> WordsStream<'a> {
        self.token.reset();
        WordsStream {
            text,
            at: 0,
            pair_from: None,
            token: &mut self.token,
        }
    }
}

/// `text` split into index terms, as the body field's analyzer does.
fn tokens(text: &str) -> Vec<String> {
    let mut a = analyzer();
    let mut stream = a.token_stream(text);
    let mut out = Vec::new();
    while stream.advance() {
        out.push(stream.token().text.clone());
    }
    out
}

fn analyzer() -> TextAnalyzer {
    TextAnalyzer::builder(WordsAndBigrams::default())
        .filter(RemoveLongFilter::limit(40))
        .filter(LowerCaser)
        .filter(AsciiFoldingFilter)
        .build()
}

/// Drop `w` once its background merges have ended. Dropped as it is, a merge
/// it had under way still saves its view of the index after the next writer
/// commits, bringing back documents that writer replaced or removed. A
/// failed merge leaves the index as it was, so its error is ignored.
fn retire(w: IndexWriter) {
    let _ = w.wait_merging_threads();
}

/// A text's excerpt: its span, and the marks in it.
type Excerpt = (Range<usize>, Vec<Range<usize>>);

/// Single-pass streaming snippet scorer for ordinary notes (`< 64 KiB`):
/// avoids allocating `FastMap<String, _>`, cloning every unique word, scanning
/// for `PAGE_BREAK`, or locking the `snippet_words` LRU cache on every hit.
/// Returns the best excerpt with its marks, and everywhere the terms are.
fn snippet_streaming(body: &str, terms: &BTreeMap<String, Score>) -> (Option<Excerpt>, Vec<Mark>) {
    thread_local! {
        static ANALYZER: std::cell::RefCell<TextAnalyzer> = std::cell::RefCell::new(analyzer());
    }
    let which: HashMap<&str, (usize, Score)> = terms
        .iter()
        .enumerate()
        .map(|(i, (term, &score))| (term.as_str(), (i, score)))
        .collect();
    ANALYZER.with(|cell| {
        let mut analyzer = cell.borrow_mut();
        let mut stream = analyzer.token_stream(body);
        let mut all: Vec<Mark> = Vec::new();
        let mut start = 0usize;
        let mut stop = 0usize;
        let mut cur_score = 0.0 as Score;
        let mut cur_marks: Vec<Range<usize>> = Vec::new();
        let mut best: Option<(Score, Range<usize>, Vec<Range<usize>>)> = None;
        while let Some(t) = stream.next() {
            let (from, to) = (t.offset_from, t.offset_to);
            if to - start > SNIPPET_CHARS {
                if cur_score > 0.0 && best.as_ref().is_none_or(|b| cur_score > b.0) {
                    best = Some((cur_score, start..stop, std::mem::take(&mut cur_marks)));
                } else {
                    cur_marks.clear();
                }
                cur_score = 0.0;
                start = from;
            }
            stop = to;
            if let Some(&(i, score)) = which.get(t.text.as_str()) {
                cur_score += score;
                cur_marks.push(from..to);
                all.push((from..to, i));
            }
        }
        if cur_score > 0.0 && best.as_ref().is_none_or(|b| cur_score > b.0) {
            best = Some((cur_score, start..stop, cur_marks));
        }
        (best.map(|(_, span, marks)| (span, marks)), all)
    })
}

/// A term's span in a text, and which term it is.
type Mark = (Range<usize>, usize);

/// The lines of `body` (pages, split at `separator`) that have every term
/// found anywhere in it, less those the hit's own excerpt (`shown`) is on.
fn more_hits(body: &str, marks: &[Mark], shown: &Range<usize>, separator: char) -> Vec<HitLine> {
    /// Bytes kept before and after an excerpt's first match.
    const BEFORE: usize = 40;
    const AFTER: usize = 120;
    let max_term = marks.iter().map(|m| m.1).max().unwrap_or(0);
    let use_mask = max_term < 64;
    let wanted = if use_mask {
        let mut mask = 0u64;
        for m in marks {
            mask |= 1u64 << m.1;
        }
        mask.count_ones() as usize
    } else {
        marks.iter().map(|m| m.1).collect::<HashSet<_>>().len()
    };
    let sep_byte = separator.is_ascii().then_some(separator as u8);
    let bytes = body.as_bytes();
    let mut out = Vec::new();
    let (mut start, mut line) = (0, 0u32);
    let mut i = 0;
    while i < marks.len() && out.len() < MORE_HITS {
        // The line the next match is on.
        let at = marks[i].0.start;
        if let Some(b) = sep_byte {
            line += memchr::memchr_iter(b, &bytes[start..at]).count() as u32;
            start = memchr::memrchr(b, &bytes[start..at]).map_or(start, |n| start + n + 1);
        } else {
            line += body[start..at].matches(separator).count() as u32;
            start = body[start..at]
                .rfind(separator)
                .map_or(start, |n| start + n + separator.len_utf8());
        }
        let end = match sep_byte {
            Some(b) => memchr::memchr(b, &bytes[at..]).map_or(body.len(), |n| at + n),
            None => body[at..].find(separator).map_or(body.len(), |n| at + n),
        };
        let on = i;
        i += marks[on..].partition_point(|(r, _)| r.start < end);
        let line_marks = &marks[on..i];
        let has_count = if use_mask {
            let mut mask = 0u64;
            for m in line_marks {
                mask |= 1u64 << m.1;
            }
            mask.count_ones() as usize
        } else {
            line_marks.iter().map(|m| m.1).collect::<HashSet<_>>().len()
        };
        let is_shown = line_marks
            .iter()
            .any(|(r, _)| shown.start <= r.start && r.end <= shown.end);
        if has_count < wanted || is_shown {
            continue;
        }
        let from = body.ceil_char_boundary(at.saturating_sub(BEFORE).max(start));
        let to = body.floor_char_boundary((at + AFTER).min(end));
        let to = to.max(line_marks[0].0.end);
        let ranges: Vec<_> = line_marks
            .iter()
            .map(|(r, _)| r.clone())
            .take_while(|r| r.end <= to)
            .collect();
        // A PDF's words come from its pages: they have no formulas to keep.
        let (shown, cut) = if separator == '\n' {
            readable(body, from..to, ranges.last().map_or(to, |r| r.end))
        } else {
            (from..to, false)
        };
        let mut snippet = mark_flat(&body[shown.clone()], shown.start, &ranges)
            .trim()
            .to_string();
        if cut {
            snippet.push('…');
        }
        out.push(HitLine {
            snippet,
            line,
            section: None,
        });
    }
    out
}

/// Only cache inverted `SnippetWords` for PDFs and very large notes
/// where re-tokenizing on repeated keystrokes outweighs building the index.
const SNIPPET_CACHE_MIN_BYTES: usize = 65_536;

impl SearchIndex {
    /// Open or create the index in `dir`. Returns true if it was (re)created
    /// empty, meaning notes must be reindexed. An index that fails to open,
    /// or whose fields differ from ours, is rebuilt.
    pub fn open(dir: &Path) -> Result<(SearchIndex, bool)> {
        let version_file = dir.join("VERSION");
        if std::fs::read_to_string(&version_file).ok().as_deref() == Some(VERSION)
            && let Ok(opened) = NoSyncDirectory::open(dir)
                .and_then(|d| Index::open(d).map_err(err))
                .and_then(|index| match index.schema() == schema().0 {
                    true => Ok(index),
                    false => Err(err("schema changed")),
                })
                .and_then(SearchIndex::from_index)
        {
            return Ok((opened, false));
        }
        let _ = std::fs::remove_dir_all(dir);
        std::fs::create_dir_all(dir).map_err(crate::error::io_err(dir))?;
        let index = Index::create(
            NoSyncDirectory::open(dir)?,
            schema().0,
            IndexSettings::default(),
        )
        .map_err(err)?;
        std::fs::write(&version_file, VERSION).map_err(crate::error::io_err(&version_file))?;
        Ok((SearchIndex::from_index(index)?, true))
    }

    fn from_index(index: Index) -> Result<SearchIndex> {
        index.tokenizers().register(TOKENIZER, analyzer());
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()
            .map_err(err)?;
        Ok(SearchIndex {
            index,
            pending_note: Mutex::new(None),
            writer: Mutex::new(None),
            pending: AtomicBool::new(false),
            bulk: AtomicBool::new(false),
            reader,
            f: schema().1,
            tags: Mutex::new(None),
            snippet_words: Mutex::new(Vec::new()),
            soon: Mutex::new(None),
        })
    }

    fn ensure_writer<'a>(&'a self, w: &'a mut Option<IndexWriter>) -> Result<&'a mut IndexWriter> {
        if w.is_none() {
            *w = Some(
                self.index
                    .writer_with_num_threads(1, 16_000_000)
                    .map_err(err)?,
            );
        }
        Ok(w.as_mut().unwrap())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.reader.searcher().num_docs() == 0
    }

    /// Replace the writer with a multi-threaded, larger-heap bulk writer for
    /// initial/bulk indexing. Pair with [`finish_bulk`].
    pub(crate) fn start_bulk(&self) -> Result<()> {
        let mut w = self.writer.lock();
        *self.pending_note.lock() = None;
        if let Some(mut prev) = w.take() {
            if self.pending.swap(false, Ordering::SeqCst)
                && let Err(e) = prev.commit()
            {
                self.pending.store(true, Ordering::SeqCst);
                *w = Some(prev);
                return Err(err(e));
            }
            retire(prev);
        }
        let threads = std::thread::available_parallelism()
            .map_or(2, |n| n.get())
            .clamp(1, 4);
        *w = Some(
            self.index
                .writer_with_num_threads(threads, threads * 32_000_000)
                .map_err(err)?,
        );
        self.bulk.store(true, Ordering::Release);
        Ok(())
    }

    /// Commit any pending bulk writes and release the bulk writer so
    /// steady-state RAM and thread counts stay low.
    pub(crate) fn finish_bulk(&self, commit: bool) -> Result<()> {
        let mut w = self.writer.lock();
        self.bulk.store(false, Ordering::Release);
        let mut res = Ok(());
        if commit
            && self.pending.swap(false, Ordering::SeqCst)
            && let Some(writer) = w.as_mut()
            && let Err(e) = writer.commit()
        {
            self.pending.store(true, Ordering::SeqCst);
            res = Err(err(e));
        }
        if let Some(old) = w.take() {
            retire(old);
        }
        drop(w);
        res?;
        if commit {
            self.reader.reload().map_err(err)?;
        }
        Ok(())
    }

    /// Release the steady-state writer once edits have paused and everything
    /// is committed, returning its 16 MB heap and merge thread until the next
    /// write. Keeps the writer lock across `retire` so no new writer can open
    /// while merges finish.
    pub(crate) fn retire_idle_writer(&self) -> bool {
        if self.pending.load(Ordering::Acquire) || self.bulk.load(Ordering::Acquire) {
            return false;
        }
        let mut w = self.writer.lock();
        if self.pending.load(Ordering::Acquire) || self.bulk.load(Ordering::Acquire) {
            return false;
        }
        let Some(old) = w.take() else {
            return false;
        };
        retire(old);
        true
    }

    /// Build a note's Tantivy document (pure, lock-free).
    pub(crate) fn build_note_doc<'t>(
        &self,
        path: &str,
        body: &str,
        body_line: u32,
        tags: impl IntoIterator<Item = &'t str>,
    ) -> TantivyDocument {
        let mut doc = TantivyDocument::default();
        doc.add_text(self.f.path, path);
        doc.add_text(self.f.title, paths::note_name(path));
        doc.add_text(self.f.body, body);
        doc.add_u64(self.f.body_line, body_line as u64);
        let tags: Vec<&str> = tags.into_iter().filter(|t| is_tag_name(t)).collect();
        let mut terms: Vec<String> = tags.iter().flat_map(|t| tag_terms(t)).collect();
        terms.sort();
        terms.dedup();
        for t in &terms {
            doc.add_text(self.f.tags, t);
        }
        let mut names: Vec<String> = tags
            .iter()
            .map(|t| t.trim_matches('/').nfc().collect())
            .collect();
        names.sort();
        names.dedup();
        for t in &names {
            doc.add_text(self.f.tag_names, t);
        }
        doc
    }

    pub(crate) fn build_parsed_note_doc(
        &self,
        path: &str,
        text: &str,
        parsed: &ParsedNote,
    ) -> TantivyDocument {
        let mut doc = self.build_note_doc(
            path,
            &text[parsed.body_start..],
            line_at(text, parsed.body_start),
            parsed.tags.iter().map(|t| t.tag.as_str()),
        );
        if parsed.body_start > 0 {
            doc.add_text(self.f.fm, &text[..parsed.body_start]);
        }
        doc
    }

    pub(crate) fn add_note_doc(
        &self,
        path: &str,
        doc: TantivyDocument,
        replace: bool,
    ) -> Result<()> {
        let mut guard = self.writer.lock();
        let w = self.ensure_writer(&mut guard)?;
        let mut single = self.pending_note.lock();
        let eligible = replace
            && !self.bulk.load(Ordering::Acquire)
            && (!self.has_pending() || single.as_ref().is_some_and(|n| n.path == path));
        *single = None;
        let note = if eligible
            && let Some(body) = doc.get_first(self.f.body).and_then(|v| v.as_str())
            && body.len() < SNIPPET_CACHE_MIN_BYTES
        {
            Some(Arc::new(PendingNote {
                path: path.into(),
                body: body.into(),
                body_line: doc
                    .get_first(self.f.body_line)
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
            }))
        } else {
            None
        };
        self.pending.store(true, Ordering::SeqCst);
        if replace {
            w.delete_term(Term::from_field_text(self.f.path, path));
        }
        w.add_document(doc).map_err(err)?;
        *single = note;
        Ok(())
    }

    pub(crate) fn add_note_docs(&self, docs: Vec<(String, TantivyDocument, bool)>) -> Result<()> {
        if docs.is_empty() {
            return Ok(());
        }
        let mut guard = self.writer.lock();
        let w = self.ensure_writer(&mut guard)?;
        self.pending.store(true, Ordering::SeqCst);
        *self.pending_note.lock() = None;
        for (path, doc, replace) in docs {
            if replace {
                w.delete_term(Term::from_field_text(self.f.path, &path));
            }
            w.add_document(doc).map_err(err)?;
        }
        Ok(())
    }

    /// Add or replace a note. Visible to searches after `commit`.
    #[cfg(test)]
    pub fn upsert<'t>(
        &self,
        path: &str,
        body: &str,
        body_line: u32,
        tags: impl IntoIterator<Item = &'t str>,
    ) -> Result<()> {
        let doc = self.build_note_doc(path, body, body_line, tags);
        self.add_note_doc(path, doc, true)
    }

    /// Add or replace a PDF's text, a page each (`stamp` is the file it was
    /// read from), found by its name and words like a note. Visible after
    /// `commit`.
    pub fn upsert_pdf(&self, path: &str, stamp: PdfStamp, pages: &[String]) -> Result<()> {
        let mut body = String::with_capacity(pages.iter().map(|p| p.len() + 1).sum());
        for (i, page) in pages.iter().enumerate() {
            if i > 0 {
                body.push(PAGE_BREAK);
            }
            if page.as_bytes().contains(&(PAGE_BREAK as u8)) {
                body.extend(page.chars().map(|c| if c == PAGE_BREAK { ' ' } else { c }));
            } else {
                body.push_str(page);
            }
        }
        self.upsert_pdf_body(path, stamp, &body)
    }

    fn upsert_pdf_body(&self, path: &str, stamp: PdfStamp, body: &str) -> Result<()> {
        let mut doc = TantivyDocument::default();
        doc.add_text(self.f.path, path);
        let name = paths::file_name(path);
        doc.add_text(
            self.f.title,
            name.rsplit_once('.').map_or(name, |(stem, _)| stem),
        );
        doc.add_text(self.f.body, body);
        doc.add_u64(self.f.body_line, 0);
        doc.add_text(self.f.kind, PDF);
        doc.add_u64(self.f.pdf_size, stamp.size);
        doc.add_i64(self.f.pdf_mtime, stamp.mtime_ns);
        let mut guard = self.writer.lock();
        let w = self.ensure_writer(&mut guard)?;
        self.pending.store(true, Ordering::SeqCst);
        *self.pending_note.lock() = None;
        w.delete_term(Term::from_field_text(self.f.path, path));
        w.add_document(doc).map_err(err)?;
        Ok(())
    }

    /// Carry a PDF's indexed text over to a new copy of the file (`to`) when
    /// it was read from `from`: a highlight saved into the PDF leaves its
    /// pages' text as it was. Whether it was.
    pub fn restamp_pdf(&self, path: &str, from: PdfStamp, to: PdfStamp) -> Result<bool> {
        self.commit()?;
        let searcher = self.reader.searcher();
        let query = TermQuery::new(
            Term::from_field_text(self.f.path, path),
            IndexRecordOption::Basic,
        );
        let top = searcher
            .search(
                &query,
                &tantivy::collector::TopDocs::with_limit(1).order_by_score(),
            )
            .map_err(err)?;
        let Some((_, addr)) = top.first() else {
            return Ok(false);
        };
        let d: TantivyDocument = searcher.doc(*addr).map_err(err)?;
        let stamp = PdfStamp {
            size: d
                .get_first(self.f.pdf_size)
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            mtime_ns: d
                .get_first(self.f.pdf_mtime)
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
        };
        if d.get_first(self.f.kind).and_then(|v| v.as_str()) != Some(PDF) || stamp != from {
            return Ok(false);
        }
        let body = d
            .get_first(self.f.body)
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        self.upsert_pdf_body(path, to, body)?;
        Ok(true)
    }

    /// Every PDF whose text is indexed, and the file it was read from.
    pub fn pdf_stamps(&self) -> Result<HashMap<String, PdfStamp>> {
        self.commit()?;
        let searcher = self.reader.searcher();
        let query = TermQuery::new(
            Term::from_field_text(self.f.kind, PDF),
            IndexRecordOption::Basic,
        );
        let docs = searcher
            .search(&query, &tantivy::collector::DocSetCollector)
            .map_err(err)?;
        let segs = searcher.segment_readers();
        let mut cols = Vec::with_capacity(segs.len());
        for seg in segs {
            let ff = seg.fast_fields();
            cols.push((
                ff.str("path").map_err(err)?,
                ff.u64("pdf_size").map_err(err)?,
                ff.i64("pdf_mtime").map_err(err)?,
            ));
        }
        let mut out = HashMap::with_capacity(docs.len());
        let mut path_buf = String::new();
        for addr in docs {
            let (Some(path_col), size_col, mtime_col) = &cols[addr.segment_ord as usize] else {
                continue;
            };
            let Some(ord) = path_col.term_ords(addr.doc_id).next() else {
                continue;
            };
            path_buf.clear();
            let found = path_col.ord_to_str(ord, &mut path_buf).map_err(err)?;
            let size = size_col.first(addr.doc_id);
            let mtime_ns = mtime_col.first(addr.doc_id);
            if found && let (Some(size), Some(mtime_ns)) = (size, mtime_ns) {
                out.insert(path_buf.clone(), PdfStamp { size, mtime_ns });
            }
        }
        Ok(out)
    }

    pub fn remove_many(&self, paths: &[&str]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut guard = self.writer.lock();
        let w = self.ensure_writer(&mut guard)?;
        self.pending.store(true, Ordering::SeqCst);
        *self.pending_note.lock() = None;
        for path in paths {
            w.delete_term(Term::from_field_text(self.f.path, path));
        }
        Ok(())
    }

    pub fn has_pending(&self) -> bool {
        self.pending.load(Ordering::Acquire)
    }

    pub fn clear(&self) -> Result<()> {
        let mut guard = self.writer.lock();
        let w = self.ensure_writer(&mut guard)?;
        self.pending.store(true, Ordering::SeqCst);
        *self.pending_note.lock() = None;
        w.delete_all_documents().map_err(err)?;
        drop(guard);
        self.commit()
    }

    /// Make adds and deletes visible to searches. With none since the last
    /// commit (a saved PDF or image, say) there is nothing to write.
    pub fn commit(&self) -> Result<()> {
        if !self.pending.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut guard = self.writer.lock();
        if !self.has_pending() {
            return Ok(());
        }
        if let Some(w) = guard.as_mut() {
            w.commit().map_err(err)?;
        }
        self.reader.reload().map_err(err)?;
        *self.pending_note.lock() = None;
        self.pending.store(false, Ordering::Release);
        Ok(())
    }

    /// From now on `commit_soon` leaves the commit to whoever `wake` wakes;
    /// `None` goes back to committing at once.
    pub fn defer_commits(&self, wake: Option<crossbeam_channel::Sender<()>>) {
        *self.soon.lock() = wake;
    }

    /// Commit a moment later, once changes pause, if commits are deferred
    /// and there is anything to commit: a commit writes several files, and
    /// most of a save's time went on it. True if the commit was left for
    /// later. Searches either include the pending edit or commit it first.
    pub fn commit_soon(&self) -> bool {
        if !self.pending.load(Ordering::SeqCst) {
            return false;
        }
        self.soon
            .lock()
            .as_ref()
            .is_some_and(|wake| wake.send(()).is_ok())
    }

    /// Every tag the notes use, with how many use it: most used first, then
    /// by name. Spellings that differ only in case are one tag, shown as most
    /// notes write it. Cached until the next commit.
    pub fn tags(&self) -> Result<Vec<TagCount>> {
        self.commit()?;
        let searcher = self.reader.searcher();
        let generation = searcher.generation().generation_id();
        if let Some((g, tags)) = self.tags.lock().as_ref()
            && *g == generation
        {
            return Ok(tags.clone());
        }
        let tags = self.list_tags(&searcher)?;
        *self.tags.lock() = Some((generation, tags.clone()));
        Ok(tags)
    }

    fn list_tags(&self, searcher: &Searcher) -> Result<Vec<TagCount>> {
        // Group terms by folded tag first. In the common case (no deleted docs
        // in a segment and only one raw spelling of a tag in that segment),
        // `TermInfo::doc_freq` gives the exact count in O(1) without decoding
        // posting lists or allocating a HashSet.
        let readers = searcher.segment_readers();
        let mut by_key: HashMap<String, Vec<(usize, String, tantivy::postings::TermInfo)>> =
            HashMap::new();
        for (seg, reader) in readers.iter().enumerate() {
            let inverted = reader.inverted_index(self.f.tag_names).map_err(err)?;
            let mut terms = inverted.terms().stream().map_err(err)?;
            while terms.advance() {
                let Ok(name) = std::str::from_utf8(terms.key()) else {
                    continue;
                };
                by_key.entry(paths::fold(name)).or_default().push((
                    seg,
                    name.to_string(),
                    terms.value().clone(),
                ));
            }
        }
        let mut out: Vec<(String, TagCount)> = Vec::with_capacity(by_key.len());
        for (key, entries) in by_key {
            let mut spellings: HashMap<String, u32> = HashMap::new();
            let mut total_count = 0u32;
            // Fast check: can any segment have multiple spellings for this folded key?
            let mut prev_seg: Option<usize> = None;
            let mut multi_in_seg = false;
            for (seg, _, _) in &entries {
                if prev_seg == Some(*seg) {
                    multi_in_seg = true;
                    break;
                }
                prev_seg = Some(*seg);
            }
            if !multi_in_seg {
                for (seg, name, info) in entries {
                    let reader = &readers[seg];
                    let n = if reader.num_deleted_docs() == 0 {
                        info.doc_freq
                    } else {
                        let inverted = reader.inverted_index(self.f.tag_names).map_err(err)?;
                        let mut postings = inverted
                            .read_postings_from_terminfo(&info, IndexRecordOption::Basic)
                            .map_err(err)?;
                        let mut live = 0u32;
                        let mut doc = postings.doc();
                        while doc != TERMINATED {
                            if !reader.is_deleted(doc) {
                                live += 1;
                            }
                            doc = postings.advance();
                        }
                        live
                    };
                    if n > 0 {
                        total_count += n;
                        *spellings.entry(name).or_default() += n;
                    }
                }
            } else {
                let mut docs: HashSet<(usize, DocId)> = HashSet::new();
                for (seg, name, info) in entries {
                    let reader = &readers[seg];
                    let inverted = reader.inverted_index(self.f.tag_names).map_err(err)?;
                    let mut postings = inverted
                        .read_postings_from_terminfo(&info, IndexRecordOption::Basic)
                        .map_err(err)?;
                    let mut n = 0u32;
                    let mut doc = postings.doc();
                    while doc != TERMINATED {
                        if !reader.is_deleted(doc) {
                            docs.insert((seg, doc));
                            n += 1;
                        }
                        doc = postings.advance();
                    }
                    if n > 0 {
                        *spellings.entry(name).or_default() += n;
                    }
                }
                total_count = docs.len() as u32;
            }
            if let Some((tag, _)) = spellings
                .into_iter()
                .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
            {
                out.push((
                    key,
                    TagCount {
                        tag,
                        count: total_count,
                    },
                ));
            }
        }
        out.sort_by(|(ka, a), (kb, b)| b.count.cmp(&a.count).then(ka.cmp(kb)));
        Ok(out.into_iter().map(|(_, t)| t).collect())
    }

    /// Search notes, best first (title matches weigh 10x). Every word must
    /// match; the last also matches as a prefix (search-as-you-type).
    /// `#tag`, `tag:tag` or `tag:#tag` keeps only notes with that tag or a
    /// tag nested under it (`#a` finds `#a/b`), ignoring case; a search can
    /// be tags alone. Calls `on_hit` until it returns `Break` or `limit` hits
    /// were delivered.
    #[cfg(test)]
    pub fn search(
        &self,
        input: &str,
        limit: usize,
        on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        self.search_cancellable(input, limit, || false, on_hit)
    }

    pub(crate) fn search_cancellable(
        &self,
        input: &str,
        limit: usize,
        cancelled: impl Fn() -> bool,
        mut on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        if cancelled() {
            return Err(Error::Cancelled);
        }
        if limit == 0 {
            return Ok(());
        }
        let (tags, words) = split_query(input);
        let tokens = tokens(&words);
        if tags.is_empty() && tokens.iter().map(|t| t.chars().count()).sum::<usize>() < 2 {
            return Ok(());
        }
        let last = tokens.len().saturating_sub(1);
        let mut clauses: Vec<(Occur, Box<dyn Query>)> = tokens
            .iter()
            .enumerate()
            .map(|(i, tok)| {
                let mut fields: Vec<(Occur, Box<dyn Query>)> = Vec::new();
                for (field, boost) in [(self.f.title, TITLE_BOOST), (self.f.body, 1.0)] {
                    let exact = term_query(field, tok, IndexRecordOption::WithFreqs);
                    fields.push((Occur::Should, Box::new(BoostQuery::new(exact, boost))));
                    if i == last {
                        fields.push((
                            Occur::Should,
                            Box::new(BoostQuery::new(prefix_query(field, tok), boost)),
                        ));
                    }
                }
                (
                    Occur::Must,
                    Box::new(BooleanQuery::new(fields)) as Box<dyn Query>,
                )
            })
            .collect();
        if tags.is_empty() {
            let query = BooleanQuery::new(clauses);
            let pending = self
                .pending_note
                .lock()
                .as_ref()
                .map(|n| (n.clone(), self.reader.searcher()));
            if let Some((note, searcher)) = pending {
                // Without competing hits there is no BM25 ordering to recompute.
                let others = BooleanQuery::new(vec![
                    (Occur::Must, Box::new(query.clone()) as Box<dyn Query>),
                    (
                        Occur::MustNot,
                        term_query(self.f.path, &note.path, IndexRecordOption::Basic),
                    ),
                ]);
                if searcher
                    .search(&others, &tantivy::collector::Count)
                    .map_err(err)?
                    == 0
                {
                    if cancelled() {
                        return Err(Error::Cancelled);
                    }
                    if let Some(hit) = note.hit(&tokens) {
                        let _ = on_hit(hit);
                    }
                    return Ok(());
                }
            }
            return self.each_hit(&query, &query, limit, cancelled, on_hit);
        }
        // Snippets mark the words and the tag's own words (`#a/b` -> a, b).
        let mut highlight: Vec<(Occur, Box<dyn Query>)> = clauses
            .iter()
            .map(|(_, q)| (Occur::Should, q.box_clone()))
            .collect();
        for t in &tags {
            clauses.push((
                Occur::Must,
                term_query(self.f.tags, t, IndexRecordOption::Basic),
            ));
            for tok in self::tokens(t) {
                highlight.push((
                    Occur::Should,
                    term_query(self.f.body, &tok, IndexRecordOption::Basic),
                ));
            }
        }
        self.each_hit(
            &BooleanQuery::new(clauses),
            &BooleanQuery::new(highlight),
            limit,
            cancelled,
            on_hit,
        )
    }

    /// Run `query` and pass its best `limit` hits to `on_hit`, best first.
    /// Ranking only needs scores; each hit's stored text and snippet (marking
    /// the terms of `highlight`) are built just before it is passed on, so
    /// the first hit goes out at once and `Break` skips the rest.
    fn each_hit(
        &self,
        query: &dyn Query,
        highlight: &dyn Query,
        limit: usize,
        cancelled: impl Fn() -> bool,
        mut on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        if cancelled() {
            return Err(Error::Cancelled);
        }
        self.commit()?;
        if cancelled() {
            return Err(Error::Cancelled);
        }
        let searcher = self.reader.searcher();
        let top = searcher
            .search(query, &TopDocs::with_limit(limit).order_by_score())
            .map_err(err)?;
        if cancelled() {
            return Err(Error::Cancelled);
        }
        if top.is_empty() {
            return Ok(());
        }
        let terms = self.snippet_terms(&searcher, highlight)?;
        for (_, addr) in top {
            if cancelled() {
                return Err(Error::Cancelled);
            }
            let hit = self.hit(&searcher, &terms, addr)?;
            if on_hit(hit).is_break() {
                break;
            }
        }
        Ok(())
    }

    fn note_text_into<'a>(
        &self,
        d: &'a TantivyDocument,
        scratch: &'a mut String,
    ) -> Option<&'a str> {
        let body = d.get_first(self.f.body)?.as_str()?;
        Some(match d.get_first(self.f.fm).and_then(|v| v.as_str()) {
            Some(fm) => {
                scratch.clear();
                scratch.reserve(fm.len() + body.len());
                scratch.push_str(fm);
                scratch.push_str(body);
                scratch.as_str()
            }
            None => body,
        })
    }

    pub(crate) fn search_exact(
        &self,
        prefilter: Option<&[Vec<String>]>,
        opts: crate::exact::ExactSearch,
        re: &regex::Regex,
        limit: usize,
        cancelled: impl Fn() -> bool + Sync,
        mut on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        if cancelled() {
            return Err(Error::Cancelled);
        }
        self.commit()?;
        let searcher = self.reader.searcher();
        let docs = self.exact_docs(&searcher, prefilter, opts, &cancelled)?;
        enum Preview {
            Ready(SearchHit),
            Deferred(tantivy::DocAddress, Range<usize>),
        }
        struct Candidate {
            count: usize,
            path: String,
            preview: Preview,
        }
        let all_fit = docs.len() <= limit;
        let mut hits: Vec<_> = docs
            .par_iter()
            .with_min_len(64)
            .map_init(
                || (re.clone(), String::new()),
                |(matcher, scratch), &addr| {
                    if cancelled() {
                        return None;
                    }
                    let d: TantivyDocument = searcher.doc(addr).ok()?;
                    let body = self.note_text_into(&d, scratch)?;
                    let (count, first) = crate::exact::rank(matcher, body, opts.regex)?;
                    let path = d.get_first(self.f.path)?.as_str()?.to_owned();
                    let preview = if all_fit {
                        Preview::Ready(crate::exact::preview(matcher, path.clone(), body, first))
                    } else {
                        Preview::Deferred(addr, first)
                    };
                    Some(Candidate {
                        count,
                        path,
                        preview,
                    })
                },
            )
            .flatten()
            .collect();
        if cancelled() {
            return Err(Error::Cancelled);
        }
        let cmp =
            |a: &Candidate, b: &Candidate| b.count.cmp(&a.count).then_with(|| a.path.cmp(&b.path));
        if hits.len() > limit {
            hits.select_nth_unstable_by(limit, cmp);
            hits.truncate(limit);
        }
        hits.sort_unstable_by(cmp);
        let mut scratch = String::new();
        for candidate in hits {
            if cancelled() {
                return Err(Error::Cancelled);
            }
            let hit = match candidate.preview {
                Preview::Ready(hit) => hit,
                Preview::Deferred(addr, first) => {
                    let d: TantivyDocument = searcher.doc(addr).map_err(err)?;
                    let body = self
                        .note_text_into(&d, &mut scratch)
                        .ok_or_else(|| err("missing note body"))?;
                    crate::exact::preview(re, candidate.path, body, first)
                }
            };
            if on_hit(hit).is_break() {
                break;
            }
        }
        Ok(())
    }

    /// The notes an exact search has to read: those that can match.
    fn exact_docs(
        &self,
        searcher: &Searcher,
        prefilter: Option<&[Vec<String>]>,
        opts: crate::exact::ExactSearch,
        cancelled: &impl Fn() -> bool,
    ) -> Result<Vec<tantivy::DocAddress>> {
        // PDFs carry their extracted text in the same doc store, some of it
        // book-length. Keep them out of the scan itself rather than loading
        // each one and only then discarding it by its `kind` field.
        let positive: Box<dyn Query> = prefilter
            .and_then(|groups| self.prefilter_groups_query(searcher, groups, opts.whole_word))
            .unwrap_or_else(|| Box::new(tantivy::query::AllQuery));
        let query = BooleanQuery::new(vec![
            (Occur::Must, positive),
            (
                Occur::MustNot,
                term_query(self.f.kind, PDF, IndexRecordOption::Basic),
            ),
        ]);
        // Walk each segment in document order to keep decompression local.
        let weight = query
            .weight(tantivy::query::EnableScoring::disabled_from_searcher(
                searcher,
            ))
            .map_err(err)?;
        let mut docs = Vec::new();
        for (i, reader) in searcher.segment_readers().iter().enumerate() {
            if cancelled() {
                return Err(Error::Cancelled);
            }
            weight
                .for_each_no_score(reader, &mut |ids| {
                    docs.extend(
                        ids.iter()
                            .copied()
                            .filter(|&id| !reader.is_deleted(id))
                            .map(|id| tantivy::DocAddress::new(i as u32, id)),
                    );
                })
                .map_err(err)?;
        }
        Ok(docs)
    }

    /// Every note `re` matches in, in path order, and how many times.
    pub(crate) fn count_exact(
        &self,
        prefilter: Option<&[Vec<String>]>,
        opts: crate::exact::ExactSearch,
        re: &regex::Regex,
    ) -> Result<Vec<(String, usize)>> {
        self.commit()?;
        let searcher = self.reader.searcher();
        let docs = self.exact_docs(&searcher, prefilter, opts, &|| false)?;
        let mut found: Vec<_> = docs
            .par_iter()
            .with_min_len(64)
            .map_init(
                || (re.clone(), String::new()),
                |(matcher, scratch), &addr| {
                    let d: TantivyDocument = searcher.doc(addr).ok()?;
                    let body = self.note_text_into(&d, scratch)?;
                    let (count, _) = crate::exact::rank(matcher, body, opts.regex)?;
                    Some((d.get_first(self.f.path)?.as_str()?.to_owned(), count))
                },
            )
            .flatten()
            .collect();
        found.sort_unstable();
        Ok(found)
    }

    /// The indexed text of each note in `paths`, passed to `each` with its
    /// place among them. Nothing is read from disk.
    pub(crate) fn note_texts(
        &self,
        paths: &[&str],
        mut each: impl FnMut(usize, &str),
    ) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        self.commit()?;
        let searcher = self.reader.searcher();
        let mut hits: Vec<(u32, DocId, usize)> = Vec::with_capacity(paths.len());
        let mut found = vec![false; paths.len()];
        let mut remaining = paths.len();
        for (seg_ord, reader) in searcher.segment_readers().iter().enumerate() {
            if remaining == 0 {
                break;
            }
            let inverted = reader.inverted_index(self.f.path).map_err(err)?;
            for (i, &path) in paths.iter().enumerate() {
                if found[i] {
                    continue;
                }
                let term = Term::from_field_text(self.f.path, path);
                let Some(info) = inverted.get_term_info(&term).map_err(err)? else {
                    continue;
                };
                let mut postings = inverted
                    .read_postings_from_terminfo(&info, IndexRecordOption::Basic)
                    .map_err(err)?;
                let mut doc = postings.doc();
                while doc != TERMINATED {
                    if !reader.is_deleted(doc) {
                        hits.push((seg_ord as u32, doc, i));
                        found[i] = true;
                        remaining -= 1;
                        break;
                    }
                    doc = postings.advance();
                }
            }
        }
        // Read stored docs in (segment, doc_id) order so doc-store blocks decompress sequentially.
        hits.sort_unstable_by_key(|&(seg, doc, _)| (seg, doc));
        let mut scratch = String::new();
        for (seg_ord, doc_id, i) in hits {
            let addr = tantivy::DocAddress::new(seg_ord, doc_id);
            let d: TantivyDocument = searcher.doc(addr).map_err(err)?;
            if let Some(text) = self.note_text_into(&d, &mut scratch) {
                each(i, text);
            }
        }
        Ok(())
    }

    /// Paths of indexed notes (excluding PDFs) whose body or
    /// frontmatter contains a token that could match at least one filename in
    /// `file_names`. Returns `Ok(None)` when any filename lacks a safe ASCII
    /// anchor or its suffix expansion exceeds the FST term limit, signalling
    /// callers to fall back to scanning all notes from disk.
    pub(crate) fn note_paths_for_names(
        &self,
        file_names: &[&str],
    ) -> Result<Option<HashSet<String>>> {
        if file_names.is_empty() {
            return Ok(Some(HashSet::new()));
        }
        let mut needles: Vec<(String, bool)> = Vec::with_capacity(file_names.len());
        let mut seen: HashSet<String> = HashSet::with_capacity(file_names.len());
        for &name in file_names {
            // Find the longest ASCII alphanumeric run (length 2..=39) that ends
            // before an ASCII non-alphanumeric separator inside `name` (such as
            // `.`, `-`, `_`, or space). Because `WordsAndBigrams` splits on any
            // ASCII non-alnum byte (and `%` in `%20`/`%2F` escapes), every text
            // match of `name` produces a token ending with this run.
            let bytes = name.as_bytes();
            let mut best: Option<&str> = None;
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i].is_ascii_alphanumeric() {
                    let start = i;
                    while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
                        i += 1;
                    }
                    let len = i - start;
                    let right_sep = i < bytes.len() && bytes[i] < 0x80;
                    if right_sep
                        && (2..=39).contains(&len)
                        && best.is_none_or(|prev| len > prev.len())
                    {
                        best = Some(&name[start..i]);
                    }
                } else {
                    i += 1;
                }
            }
            let Some(word) = best else {
                return Ok(None);
            };
            let lower = word.to_ascii_lowercase();
            if seen.insert(lower.clone()) {
                needles.push((lower, true));
            }
        }

        self.commit()?;
        let searcher = self.reader.searcher();
        let body_scanned = Self::matching_terms_batch(&searcher, self.f.body, &needles);
        if body_scanned.iter().any(Option::is_none) {
            return Ok(None);
        }
        let fm_scanned = Self::matching_terms_batch(&searcher, self.f.fm, &needles);
        if fm_scanned.iter().any(Option::is_none) {
            return Ok(None);
        }

        let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        for terms in body_scanned.into_iter().chain(fm_scanned).flatten() {
            for term in terms {
                clauses.push((
                    Occur::Should,
                    Box::new(TermQuery::new(term, IndexRecordOption::Basic)),
                ));
            }
        }
        if clauses.is_empty() {
            return Ok(Some(HashSet::new()));
        }

        let query = BooleanQuery::new(vec![
            (Occur::Must, Box::new(BooleanQuery::new(clauses))),
            (
                Occur::MustNot,
                term_query(self.f.kind, PDF, IndexRecordOption::Basic),
            ),
        ]);
        let weight = query
            .weight(tantivy::query::EnableScoring::disabled_from_searcher(
                &searcher,
            ))
            .map_err(err)?;
        let mut paths = HashSet::new();
        for (seg_idx, reader) in searcher.segment_readers().iter().enumerate() {
            let mut doc_ids = Vec::new();
            weight
                .for_each_no_score(reader, &mut |ids| {
                    doc_ids.extend(ids.iter().copied().filter(|&id| !reader.is_deleted(id)));
                })
                .map_err(err)?;
            for id in doc_ids {
                let d: TantivyDocument = searcher
                    .doc(tantivy::DocAddress::new(seg_idx as u32, id))
                    .map_err(err)?;
                if let Some(p) = d.get_first(self.f.path).and_then(|v| v.as_str()) {
                    paths.insert(p.to_owned());
                }
            }
        }
        Ok(Some(paths))
    }

    /// Build a conjunctive Tantivy query over literal groups (e.g. prefix AND
    /// suffix extracted from a regex). Returns `None` if no group yields a safe
    /// anchor.
    fn prefilter_groups_query(
        &self,
        searcher: &Searcher,
        groups: &[Vec<String>],
        whole_word: bool,
    ) -> Option<Box<dyn Query>> {
        // Parse all groups first so we can batch every full-FST substring/suffix
        // scan into a single pass over each (segment, field) dictionary.
        let mut parsed_groups: Vec<Vec<Vec<(String, bool, bool)>>> = Vec::new();
        let mut scan_needles: Vec<(String, bool)> = Vec::new();
        let mut scan_index: HashMap<(String, bool), usize> = HashMap::new();

        for group in groups {
            if group.is_empty() {
                continue;
            }
            let mut alts: Vec<Vec<(String, bool, bool)>> = Vec::with_capacity(group.len());
            let mut valid = true;
            for lit in group {
                let mut runs: Vec<(String, bool, bool)> = Vec::new();
                if lit.is_ascii() {
                    let bytes = lit.as_bytes();
                    let mut i = 0;
                    while i < bytes.len() {
                        if bytes[i].is_ascii_alphanumeric() {
                            let start = i;
                            while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
                                i += 1;
                            }
                            if (2..=39).contains(&(i - start)) {
                                let word = lit[start..i].to_ascii_lowercase();
                                let left_bounded = start > 0 || whole_word;
                                let right_bounded = i < bytes.len() || whole_word;
                                runs.push((word, left_bounded, right_bounded));
                            }
                        } else {
                            i += 1;
                        }
                    }
                } else if lit
                    .chars()
                    .all(|c| !matches!(c, 'ß' | 'ẞ' | 'İ' | 'ı' | '\u{FB00}'..='\u{FB06}'))
                {
                    // Analyze non-ASCII literals with the exact indexing analyzer
                    // (`WordsAndBigrams` + `LowerCaser` + `AsciiFoldingFilter`) so
                    // accented / Greek / Cyrillic / CJK titles use Tantivy's inverted
                    // index instead of falling back to a full-vault `AllQuery` scan.
                    let mut a = analyzer();
                    let mut stream = a.token_stream(lit);
                    while stream.advance() {
                        let t = stream.token();
                        let is_cjk_bigram =
                            t.text.chars().count() == 2 && t.text.chars().all(is_cjk);
                        let left_bounded = is_cjk_bigram || t.offset_from > 0 || whole_word;
                        let right_bounded = is_cjk_bigram || t.offset_to < lit.len() || whole_word;
                        if left_bounded && right_bounded && (2..=39).contains(&t.text.len()) {
                            runs.push((t.text.clone(), true, true));
                        }
                    }
                }
                if runs.is_empty() {
                    valid = false;
                    break;
                }
                alts.push(runs);
            }
            if !valid {
                continue;
            }
            for runs in &alts {
                for (word, left_bounded, right_bounded) in runs {
                    if !*left_bounded {
                        let key = (word.clone(), *right_bounded);
                        scan_index.entry(key.clone()).or_insert_with(|| {
                            let idx = scan_needles.len();
                            scan_needles.push(key);
                            idx
                        });
                    }
                }
            }
            parsed_groups.push(alts);
        }

        if parsed_groups.is_empty() {
            return None;
        }

        let (body_scanned, fm_scanned) = if scan_needles.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            let body_scanned = Self::matching_terms_batch(searcher, self.f.body, &scan_needles);
            let mut fm_needles = Vec::new();
            let mut fm_slots = Vec::new();
            for (idx, hit) in body_scanned.iter().enumerate() {
                if hit.is_some() {
                    fm_needles.push(scan_needles[idx].clone());
                    fm_slots.push(idx);
                }
            }
            let mut fm_scanned: Vec<Option<Vec<Term>>> = vec![None; scan_needles.len()];
            if !fm_needles.is_empty() {
                let scanned = Self::matching_terms_batch(searcher, self.f.fm, &fm_needles);
                for (slot, val) in fm_slots.into_iter().zip(scanned) {
                    fm_scanned[slot] = val;
                }
            }
            (body_scanned, fm_scanned)
        };

        let mut musts: Vec<(Occur, Box<dyn Query>)> = Vec::with_capacity(parsed_groups.len());
        'groups: for alts in parsed_groups {
            let mut alt_queries: Vec<(Occur, Box<dyn Query>)> = Vec::with_capacity(alts.len());
            for runs in alts {
                let mut run_musts: Vec<(Occur, Box<dyn Query>)> = Vec::with_capacity(runs.len());
                for (word, left_bounded, right_bounded) in runs {
                    let field_q: Box<dyn Query> = if left_bounded && right_bounded {
                        Box::new(BooleanQuery::new(vec![
                            (
                                Occur::Should,
                                term_query(self.f.body, &word, IndexRecordOption::Basic),
                            ),
                            (
                                Occur::Should,
                                term_query(self.f.fm, &word, IndexRecordOption::Basic),
                            ),
                        ]))
                    } else {
                        let (body_terms, fm_terms) = if left_bounded {
                            let Some(bt) =
                                Self::matching_prefix_terms(searcher, self.f.body, &word)
                            else {
                                continue 'groups;
                            };
                            let Some(ft) = Self::matching_prefix_terms(searcher, self.f.fm, &word)
                            else {
                                continue 'groups;
                            };
                            (bt, ft)
                        } else {
                            let idx = scan_index[&(word, right_bounded)];
                            let Some(bt) = body_scanned[idx].as_ref() else {
                                continue 'groups;
                            };
                            let Some(ft) = fm_scanned[idx].as_ref() else {
                                continue 'groups;
                            };
                            (bt.clone(), ft.clone())
                        };
                        let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::with_capacity(2);
                        if !body_terms.is_empty() {
                            clauses.push((
                                Occur::Should,
                                Box::new(tantivy::query::TermSetQuery::new(body_terms)),
                            ));
                        }
                        if !fm_terms.is_empty() {
                            clauses.push((
                                Occur::Should,
                                Box::new(tantivy::query::TermSetQuery::new(fm_terms)),
                            ));
                        }
                        if clauses.is_empty() {
                            Box::new(tantivy::query::EmptyQuery)
                        } else if clauses.len() == 1 {
                            clauses.pop().unwrap().1
                        } else {
                            Box::new(BooleanQuery::new(clauses))
                        }
                    };
                    run_musts.push((Occur::Must, field_q));
                }
                let lit_q: Box<dyn Query> = if run_musts.len() == 1 {
                    run_musts.pop().unwrap().1
                } else {
                    Box::new(BooleanQuery::new(run_musts))
                };
                alt_queries.push((Occur::Should, lit_q));
            }
            let group_q: Box<dyn Query> = if alt_queries.len() == 1 {
                alt_queries.pop().unwrap().1
            } else {
                Box::new(BooleanQuery::new(alt_queries))
            };
            musts.push((Occur::Must, group_q));
        }

        match musts.len() {
            0 => None,
            1 => Some(musts.pop().unwrap().1),
            _ => Some(Box::new(BooleanQuery::new(musts))),
        }
    }

    /// Collect every indexed term in `field` starting with `needle`.
    /// Returns `None` if more than 512 unique terms match.
    fn matching_prefix_terms(searcher: &Searcher, field: Field, needle: &str) -> Option<Vec<Term>> {
        const MAX_TERMS: usize = 512;
        let needle_bytes = needle.as_bytes();
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        let mut out: Vec<Term> = Vec::new();

        for seg in searcher.segment_readers() {
            let Ok(inv) = seg.inverted_index(field) else {
                continue;
            };
            let dict = inv.terms();
            if dict.num_terms() == 0 {
                continue;
            }
            let mut stream = dict.range().ge(needle_bytes).into_stream().ok()?;
            while stream.advance() {
                let k = stream.key();
                if !k.starts_with(needle_bytes) {
                    break;
                }
                if seen.insert(k.to_vec()) {
                    if out.len() >= MAX_TERMS {
                        return None;
                    }
                    if let Ok(s) = std::str::from_utf8(k) {
                        out.push(Term::from_field_text(field, s));
                    }
                }
            }
        }
        Some(out)
    }

    /// Scan every segment's FST for `field` once (in parallel across segments)
    /// and collect matching terms for all `(needle, right_bounded)` specs.
    /// Any needle exceeding 512 unique terms yields `None`.
    fn matching_terms_batch(
        searcher: &Searcher,
        field: Field,
        needles: &[(String, bool)],
    ) -> Vec<Option<Vec<Term>>> {
        const MAX_TERMS: usize = 512;
        let n = needles.len();
        let segments = searcher.segment_readers();

        let per_seg: Vec<Vec<Option<Vec<Vec<u8>>>>> = if n == 1 {
            let (ref needle, right_bounded) = needles[0];
            let needle_bytes = needle.as_bytes();
            let finder = (!right_bounded).then(|| memchr::memmem::Finder::new(needle_bytes));
            segments
                .par_iter()
                .map(|seg| {
                    let Ok(inv) = seg.inverted_index(field) else {
                        return vec![Some(Vec::new())];
                    };
                    let dict = inv.terms();
                    if dict.num_terms() == 0 {
                        return vec![Some(Vec::new())];
                    }
                    let Ok(mut stream) = dict.stream() else {
                        return vec![None];
                    };
                    let mut hits = Vec::new();
                    while stream.advance() {
                        let k = stream.key();
                        let matched = match finder {
                            Some(ref f) => f.find(k).is_some(),
                            None => k.ends_with(needle_bytes),
                        };
                        if matched {
                            if hits.len() >= MAX_TERMS {
                                return vec![None];
                            }
                            hits.push(k.to_vec());
                        }
                    }
                    vec![Some(hits)]
                })
                .collect()
        } else {
            let patterns: Vec<&[u8]> = needles.iter().map(|(w, _)| w.as_bytes()).collect();
            let Ok(ac) = aho_corasick::AhoCorasick::new(&patterns) else {
                return vec![None; n];
            };
            segments
                .par_iter()
                .map(|seg| {
                    let Ok(inv) = seg.inverted_index(field) else {
                        return vec![Some(Vec::new()); n];
                    };
                    let dict = inv.terms();
                    if dict.num_terms() == 0 {
                        return vec![Some(Vec::new()); n];
                    }
                    let Ok(mut stream) = dict.stream() else {
                        return vec![None; n];
                    };
                    let mut seg_hits: Vec<Option<Vec<Vec<u8>>>> = vec![Some(Vec::new()); n];
                    let mut active = n;
                    let mut matched_in_term = vec![false; n];
                    while stream.advance() && active > 0 {
                        let k = stream.key();
                        let k_len = k.len();
                        matched_in_term.fill(false);
                        for m in ac.find_overlapping_iter(k) {
                            let idx = m.pattern().as_usize();
                            if matched_in_term[idx] {
                                continue;
                            }
                            if needles[idx].1 && m.end() != k_len {
                                continue;
                            }
                            matched_in_term[idx] = true;
                            if let Some(ref mut v) = seg_hits[idx] {
                                if v.len() >= MAX_TERMS {
                                    seg_hits[idx] = None;
                                    active -= 1;
                                } else {
                                    v.push(k.to_vec());
                                }
                            }
                        }
                    }
                    seg_hits
                })
                .collect()
        };

        let mut results: Vec<Option<Vec<Term>>> = Vec::with_capacity(n);
        for i in 0..n {
            let mut seen: HashSet<Vec<u8>> = HashSet::new();
            let mut out: Vec<Term> = Vec::new();
            let mut overflowed = false;
            for seg_res in &per_seg {
                let Some(ref keys) = seg_res[i] else {
                    overflowed = true;
                    break;
                };
                for k in keys {
                    if seen.insert(k.clone()) {
                        if out.len() >= MAX_TERMS {
                            overflowed = true;
                            break;
                        }
                        if let Ok(s) = std::str::from_utf8(k) {
                            out.push(Term::from_field_text(field, s));
                        }
                    }
                }
                if overflowed {
                    break;
                }
            }
            results.push(if overflowed { None } else { Some(out) });
        }
        results
    }

    /// The words a snippet marks and what each scores, as
    /// `SnippetGenerator::create` makes them: `highlight`'s terms in the
    /// body that some document has, rarer ones scoring higher.
    fn snippet_terms(
        &self,
        searcher: &tantivy::Searcher,
        highlight: &dyn Query,
    ) -> Result<BTreeMap<String, Score>> {
        let mut found: BTreeSet<&Term> = BTreeSet::new();
        highlight.query_terms(&mut |term, _| {
            if term.field() == self.f.body {
                found.insert(term);
            }
        });
        let mut terms = BTreeMap::new();
        for term in found {
            let value = term.value();
            let Some(text) = value.as_str() else {
                continue;
            };
            let docs = searcher.doc_freq(term).map_err(err)?;
            if docs > 0 {
                terms.insert(text.to_string(), 1.0 / (1.0 + docs as Score));
            }
        }
        Ok(terms)
    }

    /// `body`'s words, kept for the document `key` (read now if they aren't).
    fn snippet_words(&self, key: SnippetKey, body: &str) -> Arc<SnippetWords> {
        {
            let mut kept = self.snippet_words.lock();
            if let Some(i) = kept.iter().position(|w| w.key == key) {
                let words = kept.remove(i);
                kept.insert(0, words.clone());
                return words;
            }
        }
        // Tokenize without holding `snippet_words` so concurrent searches aren't serialized.
        let words = Arc::new(SnippetWords::read(key.clone(), body));
        let mut kept = self.snippet_words.lock();
        if let Some(i) = kept.iter().position(|w| w.key == key) {
            let existing = kept.remove(i);
            kept.insert(0, existing.clone());
            return existing;
        }
        kept.insert(0, words.clone());
        let mut total = 0;
        let keep = kept
            .iter()
            .take_while(|w| {
                total += w.postings.len();
                total <= KEPT_WORDS
            })
            .count();
        kept.truncate(keep.clamp(1, 256));
        words
    }

    fn hit(
        &self,
        searcher: &tantivy::Searcher,
        terms: &BTreeMap<String, Score>,
        addr: tantivy::DocAddress,
    ) -> Result<SearchHit> {
        #[cfg(test)]
        tests::HITS_BUILT.with(|n| n.set(n.get() + 1));
        let d: TantivyDocument = searcher.doc(addr).map_err(err)?;
        let path = d
            .get_first(self.f.path)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let body = d
            .get_first(self.f.body)
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let body_line = d
            .get_first(self.f.body_line)
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        let pdf = d.get_first(self.f.kind).and_then(|v| v.as_str()) == Some(PDF);
        if pdf {
            // A PDF's snippet from its kept words: searching as one types
            // shows the same PDFs again and again.
            let size = d.get_first(self.f.pdf_size).and_then(|v| v.as_u64());
            let mtime = d.get_first(self.f.pdf_mtime).and_then(|v| v.as_i64());
            let key = SnippetKey::Extracted(path.clone(), size.unwrap_or(0), mtime.unwrap_or(0));
            let words = self.snippet_words(key, body);
            // A PDF's page, and its words on one line.
            let (snippet, page, more) = match words.snippet(terms, SNIPPET_CHARS) {
                None => (String::new(), 0, Vec::new()),
                Some((span, marks)) => {
                    let at = marks.first().map_or(span.start, |r| r.start);
                    let page = words.page_at(at);
                    let more = more_hits(body, &words.marks(terms), &span, PAGE_BREAK);
                    (
                        mark_flat(&body[span.clone()], span.start, &marks),
                        page,
                        more,
                    )
                }
            };
            return Ok(SearchHit {
                path,
                snippet,
                line: page,
                section: None,
                more,
            });
        }
        // Prefix-only matches often have no exact word to highlight. Avoid
        // tokenizing every matching note just to return its first line.
        let (matched, marks) = if terms.is_empty() {
            (None, Vec::new())
        } else if body.len() < SNIPPET_CACHE_MIN_BYTES {
            snippet_streaming(body, terms)
        } else {
            let key = SnippetKey::Note(searcher.generation().generation_id(), addr);
            let words = self.snippet_words(key, body);
            (words.snippet(terms, SNIPPET_CHARS), words.marks(terms))
        };
        Ok(note_hit(path, body, body_line, matched, &marks))
    }
}

impl PendingNote {
    fn hit(&self, query: &[String]) -> Option<SearchHit> {
        let (last, rest) = query.split_last()?;
        let mut needed: HashSet<_> = rest.iter().map(String::as_str).collect();
        let mut prefix = false;
        let mut analyzer = analyzer();
        for text in [paths::note_name(&self.path), &self.body] {
            let mut stream = analyzer.token_stream(text);
            while let Some(token) = stream.next() {
                prefix |= token.text.starts_with(last);
                needed.remove(token.text.as_str());
                if prefix && needed.is_empty() {
                    break;
                }
            }
        }
        if !prefix || !needed.is_empty() {
            return None;
        }
        let terms = query.iter().map(|q| (q.clone(), 1.0)).collect();
        let (matched, marks) = snippet_streaming(&self.body, &terms);
        Some(note_hit(
            self.path.clone(),
            &self.body,
            self.body_line,
            matched,
            &marks,
        ))
    }
}

fn note_hit(
    path: String,
    body: &str,
    body_line: u32,
    matched: Option<Excerpt>,
    all: &[Mark],
) -> SearchHit {
    let mut more = Vec::new();
    let (snippet, line) = if let Some((span, marks)) = matched {
        let fragment = &body[span.clone()];
        let line = line_at(body, span.start)
            + marks
                .first()
                .map_or(0, |r| line_at(fragment, r.start - span.start));
        more = more_hits(body, all, &span, '\n');
        for m in &mut more {
            m.line += body_line;
        }
        let keep = marks.last().map_or(span.end, |r| r.end);
        let (shown, cut) = readable(body, span, keep);
        let mut snippet = mark(&body[shown.clone()], shown.start, &marks);
        if cut {
            snippet.push('…');
        }
        (snippet, line)
    } else {
        // Nothing to mark in the body (a title or frontmatter-tag match):
        // show the note's first line of text.
        let (i, first) = body
            .lines()
            .enumerate()
            .find(|(_, l)| !l.trim().is_empty())
            .unwrap_or((0, ""));
        (truncate_chars(first.trim(), 160), i as u32)
    };
    SearchHit {
        snippet,
        line: body_line + line,
        section: None,
        path,
        more,
    }
}

/// Split a search into tag filters (folded, without `#`) and the other words.
/// A `#name`, `tag:name` or `tag:#name` whose name is not a tag (`#2024`) is
/// left as words.
fn split_query(input: &str) -> (Vec<String>, String) {
    let mut tags = Vec::new();
    let mut words = Vec::new();
    for piece in input.split_whitespace() {
        let name = piece
            .get(..4)
            .filter(|p| p.eq_ignore_ascii_case("tag:"))
            .map(|_| &piece[4..])
            .or_else(|| piece.strip_prefix('#'))
            .map(|n| n.strip_prefix('#').unwrap_or(n).trim_matches('/'));
        match name {
            Some(n) if is_tag_name(n) => tags.push(paths::fold(n)),
            _ => words.push(piece),
        }
    }
    (tags, words.join(" "))
}

/// The terms a note's tags are indexed under: each tag and every parent,
/// folded, so `#a` finds notes tagged `#a/b`. Slashes at either end are
/// dropped, as in `split_query`.
fn tag_terms(tag: &str) -> Vec<String> {
    let tag = paths::fold(tag.trim_matches('/'));
    let mut out: Vec<String> = tag
        .match_indices('/')
        .map(|(i, _)| tag[..i].to_string())
        .collect();
    out.push(tag);
    out
}

fn term_query(field: Field, text: &str, record: IndexRecordOption) -> Box<dyn Query> {
    Box::new(TermQuery::new(Term::from_field_text(field, text), record))
}

/// Terms starting with `text`, as a range of the term dictionary (a prefix
/// regex would build an automaton per field on every keystroke).
fn prefix_query(field: Field, text: &str) -> Box<dyn Query> {
    let lower = Term::from_field_text(field, text);
    // 0xFF never occurs in UTF-8, so [text, text+0xFF) is exactly the prefix.
    let mut upper = lower.clone();
    upper.append_bytes(&[0xFF]);
    Box::new(RangeQuery::new(
        Bound::Included(lower),
        Bound::Excluded(upper),
    ))
}

fn truncate_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &s[..at]),
        None => s.to_string(),
    }
}

fn merge_ranges(ranges: &[Range<usize>], shift: usize) -> Vec<Range<usize>> {
    // CJK pairs overlap (東京 + 京タ), so merge overlapping ranges first.
    let mut merged: Vec<Range<usize>> = Vec::with_capacity(ranges.len());
    let mut sorted: Vec<Range<usize>> = ranges
        .iter()
        .map(|r| r.start - shift..r.end - shift)
        .collect();
    sorted.sort_by_key(|r| r.start);
    for r in sorted {
        match merged.last_mut() {
            Some(last) if r.start <= last.end => last.end = last.end.max(r.end),
            _ => merged.push(r),
        }
    }
    merged
}

fn mark(fragment: &str, base: usize, ranges: &[Range<usize>]) -> String {
    let merged = merge_ranges(ranges, base);
    let mut out = String::with_capacity(fragment.len() + merged.len() * 2);
    let mut at = 0;
    for r in &merged {
        out.push_str(&fragment[at..r.start]);
        out.push(HIT_START);
        out.push_str(&fragment[r.clone()]);
        out.push(HIT_END);
        at = r.end;
    }
    out.push_str(&fragment[at..]);
    out
}

/// Mark `ranges` (given as byte offsets shifted by `base`) inside `fragment`,
/// collapsing spaces, newlines and page breaks into single spaces in one pass.
fn mark_flat(fragment: &str, base: usize, ranges: &[Range<usize>]) -> String {
    let merged = merge_ranges(ranges, base);
    let mut out = String::with_capacity(fragment.len() + merged.len() * 2);
    let mut pending_space = false;
    let push_chunk = |out: &mut String, pending_space: &mut bool, chunk: &str| {
        for c in chunk.chars() {
            if c == ' ' || c == PAGE_BREAK || c == '\n' {
                *pending_space = !out.is_empty();
            } else {
                if *pending_space {
                    out.push(' ');
                    *pending_space = false;
                }
                out.push(c);
            }
        }
    };
    let mut at = 0;
    for r in &merged {
        push_chunk(&mut out, &mut pending_space, &fragment[at..r.start]);
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(HIT_START);
        push_chunk(&mut out, &mut pending_space, &fragment[r.clone()]);
        out.push(HIT_END);
        at = r.end;
    }
    push_chunk(&mut out, &mut pending_space, &fragment[at..]);
    out
}
/// tantivy's `MmapDirectory` without fsync. Each commit writes several new
/// segment files and syncs every one; on macOS a sync is a full flush of the
/// drive's cache (`F_FULLFSYNC`), which made each save take ~100 ms. The search
/// index is a disposable cache: an app crash loses nothing (the OS still has
/// the writes), and an index damaged by power loss fails to open and is
/// rebuilt (see `SearchIndex::open` and the `search_dirty` flag).
#[derive(Clone, Debug)]
struct NoSyncDirectory {
    inner: MmapDirectory,
    root: PathBuf,
}

impl NoSyncDirectory {
    fn open(dir: &Path) -> Result<NoSyncDirectory> {
        Ok(NoSyncDirectory {
            inner: MmapDirectory::open(dir).map_err(err)?,
            root: dir.to_path_buf(),
        })
    }
}

struct NoSyncWriter(std::fs::File);

impl Write for NoSyncWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl TerminatingWrite for NoSyncWriter {
    fn terminate_ref(&mut self, _: AntiCallToken) -> io::Result<()> {
        self.0.flush()
    }
}

/// A lock given back by unlocking, not only by closing the file as
/// `MmapDirectory`'s is: a process being started (a kernel, a language
/// server) has a copy of every open file until its `exec`, which keeps a
/// lock that was only closed, and the next writer then fails with `LockBusy`.
struct HeldLock(std::fs::File);

impl Drop for HeldLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

impl Directory for NoSyncDirectory {
    fn get_file_handle(
        &self,
        path: &Path,
    ) -> std::result::Result<Arc<dyn FileHandle>, OpenReadError> {
        self.inner.get_file_handle(path)
    }

    fn delete(&self, path: &Path) -> std::result::Result<(), DeleteError> {
        self.inner.delete(path)
    }

    fn exists(&self, path: &Path) -> std::result::Result<bool, OpenReadError> {
        self.inner.exists(path)
    }

    fn open_write(&self, path: &Path) -> std::result::Result<WritePtr, OpenWriteError> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.root.join(path))
            .map_err(|e| {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    OpenWriteError::FileAlreadyExists(path.to_path_buf())
                } else {
                    OpenWriteError::wrap_io_error(e, path.to_path_buf())
                }
            })?;
        Ok(io::BufWriter::new(Box::new(NoSyncWriter(file))))
    }

    fn atomic_read(&self, path: &Path) -> std::result::Result<Vec<u8>, OpenReadError> {
        self.inner.atomic_read(path)
    }

    fn atomic_write(&self, path: &Path, data: &[u8]) -> io::Result<()> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let target = self.root.join(path);
        let tmp = self.root.join(format!(
            ".tmp-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&tmp, data)?;
        std::fs::rename(&tmp, &target).inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })
    }

    fn sync_directory(&self) -> io::Result<()> {
        Ok(())
    }

    fn acquire_lock(&self, lock: &Lock) -> std::result::Result<DirectoryLock, LockError> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join(&lock.filepath))
            .map_err(LockError::wrap_io_error)?;
        if lock.is_blocking {
            file.lock().map_err(LockError::wrap_io_error)?;
        } else {
            file.try_lock().map_err(|e| match e {
                TryLockError::WouldBlock => LockError::LockBusy,
                TryLockError::Error(e) => LockError::wrap_io_error(e),
            })?;
        }
        Ok(DirectoryLock::from(Box::new(HeldLock(file))))
    }

    fn watch(&self, watch_callback: WatchCallback) -> tantivy::Result<WatchHandle> {
        self.inner.watch(watch_callback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        /// Hits (stored doc + snippet) built on this thread.
        pub(super) static HITS_BUILT: Cell<usize> = const { Cell::new(0) };
    }

    /// `WordsAndBigrams` as first written, collecting every token up front:
    /// the streaming one must cut text exactly the same way.
    fn reference_tokens(text: &str) -> Vec<(usize, usize, usize, String)> {
        let chars: Vec<(usize, char)> = text.char_indices().collect();
        let end = |k: usize| chars.get(k + 1).map_or(text.len(), |(b, _)| *b);
        let mut tokens = Vec::new();
        let mut push = |from: usize, to: usize| {
            let word = &text[from..to];
            tokens.push((tokens.len(), from, to, word.nfc().collect()));
        };
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i].1;
            let run = |pred: &dyn Fn(char) -> bool| {
                (i..chars.len()).take_while(|&k| pred(chars[k].1)).count()
            };
            if is_cjk(c) {
                let n = run(&|c| is_cjk(c));
                if n == 1 {
                    push(chars[i].0, end(i));
                }
                let pairs = chars.iter().enumerate().skip(i).take(n.saturating_sub(1));
                for (k, &(from, _)) in pairs {
                    push(from, end(k + 1));
                }
                i += n;
            } else if c.is_alphanumeric() {
                let n = run(&|c| (c.is_alphanumeric() && !is_cjk(c)) || is_combining_mark(c));
                push(chars[i].0, end(i + n - 1));
                i += n;
            } else {
                i += 1;
            }
        }
        tokens
    }

    proptest::proptest! {
        #[test]
        fn tokenizer_matches_reference(
            text in "([a-zA-Z0-9 .,#/_-]|é|e\u{301}|\u{301}|ß|東|京|タ|ワ|한|글|\u{20000}|\n){0,60}"
        ) {
            let mut t = WordsAndBigrams::default();
            let mut stream = t.token_stream(&text);
            let mut got = Vec::new();
            while stream.advance() {
                let tok = stream.token();
                got.push((tok.position, tok.offset_from, tok.offset_to, tok.text.clone()));
            }
            proptest::prop_assert_eq!(got, reference_tokens(&text));
        }
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(200))]
        /// A long PDF's snippet from its kept words is the one tantivy's
        /// generator picks from the text: the same fragment, the same marks.
        #[test]
        fn kept_words_pick_the_snippet_tantivy_would(
            text in "(Alpha|beta|gamma|dictionary|café|cafe\u{301}|東京タワー|pi|x1|[ .,\n\u{c}]){0,400}",
            words in proptest::collection::vec(
                proptest::sample::select(vec!["alpha", "beta", "gamma", "dictionary", "cafe", "東京", "x1", "pi"]), 1..3),
        ) {
            let (_d, s) = index(&[("book.pdf", text.as_str(), 0)]);
            let searcher = s.reader.searcher();
            let query = BooleanQuery::new(
                words.iter().flat_map(|w| tokens(w))
                    .map(|t| (Occur::Should, term_query(s.f.body, &t, IndexRecordOption::WithFreqs)))
                    .collect(),
            );
            let mut generator = SnippetGenerator::create(&searcher, &query, s.f.body).unwrap();
            generator.set_max_num_chars(SNIPPET_CHARS);
            let want = generator.snippet(&text);
            let want = (!want.fragment().is_empty())
                .then(|| (want.fragment().to_string(), want.highlighted().to_vec()));
            let terms = s.snippet_terms(&searcher, &query).unwrap();
            let got = SnippetWords::read(SnippetKey::Extracted(String::new(), 0, 0), &text)
                .snippet(&terms, SNIPPET_CHARS)
                .map(|(span, marks)| {
                    let relative = marks
                        .iter()
                        .map(|r| r.start - span.start..r.end - span.start)
                        .collect::<Vec<_>>();
                    (text[span.clone()].to_string(), relative)
                });
            proptest::prop_assert_eq!(got, want);
        }
    }

    #[test]
    fn pending_search_replaces_old_text_and_commits_for_competing_hits() {
        let (_d, s) = index(&[("study.md", "oldword", 0), ("other.md", "shared", 0)]);
        s.upsert("study.md", "café shared", 3, []).unwrap();
        assert!(paths_for(&s, "oldword").is_empty());
        assert_eq!(paths_for(&s, "study caf"), ["study.md"]);
        s.upsert("study.md", "東京 shared", 2, []).unwrap();
        assert!(paths_for(&s, "cafe").is_empty());
        assert_eq!(paths_for(&s, "東京"), ["study.md"]);
        assert!(s.has_pending());
        assert_eq!(sorted(&s, "shared"), ["other.md", "study.md"]);
        assert!(!s.has_pending());
        s.upsert("study.md", "first", 0, []).unwrap();
        s.upsert("other.md", "second", 0, []).unwrap();
        assert_eq!(paths_for(&s, "first"), ["study.md"]);
        assert!(!s.has_pending());
    }

    #[test]
    fn stale_word_search_skips_remaining_previews() {
        let (_d, s) = index(&[("a.md", "orchid", 0), ("b.md", "orchid", 0)]);
        let stale = Cell::new(false);
        HITS_BUILT.with(|n| n.set(0));
        let result = s.search_cancellable(
            "orchid",
            100,
            || stale.get(),
            |_| {
                stale.set(true);
                ControlFlow::Continue(())
            },
        );
        assert!(matches!(result, Err(Error::Cancelled)));
        assert_eq!(HITS_BUILT.with(Cell::get), 1);
    }

    #[test]
    fn hits_are_built_only_as_they_are_taken() {
        let docs: Vec<(String, u32)> = (0..50).map(|i| (format!("n{i}.md"), 0)).collect();
        let docs: Vec<(&str, &str, u32)> = docs
            .iter()
            .map(|(p, l)| (p.as_str(), "an orchid here", *l))
            .collect();
        let (_d, s) = index(&docs);
        HITS_BUILT.with(|n| n.set(0));
        let mut got = 0;
        s.search("orchid", 100, |_| {
            got += 1;
            ControlFlow::Break(())
        })
        .unwrap();
        assert_eq!(got, 1);
        assert_eq!(
            HITS_BUILT.with(Cell::get),
            1,
            "stopping early skips the rest"
        );
        let mut all = 0;
        s.search("orchid", 100, |_| {
            all += 1;
            ControlFlow::Continue(())
        })
        .unwrap();
        assert_eq!(all, 50);
    }

    fn index(docs: &[(&str, &str, u32)]) -> (tempfile::TempDir, SearchIndex) {
        let dir = tempfile::tempdir().unwrap();
        let (s, fresh) = SearchIndex::open(&dir.path().join("search")).unwrap();
        assert!(fresh);
        for (p, b, l) in docs {
            s.upsert(p, b, *l, []).unwrap();
        }
        s.commit().unwrap();
        (dir, s)
    }

    fn paths_for(s: &SearchIndex, q: &str) -> Vec<String> {
        let mut out = Vec::new();
        s.search(q, 10, |h| {
            out.push(h.path);
            ControlFlow::Continue(())
        })
        .unwrap();
        out
    }

    #[test]
    fn ranks_title_first_and_matches_prefix() {
        let (_d, s) = index(&[
            ("a/Orchids.md", "about flowers", 0),
            ("b/Garden.md", "orchids grow here\nsecond line", 0),
            ("c/Other.md", "nothing relevant", 0),
        ]);
        assert_eq!(
            paths_for(&s, "orchids"),
            vec!["a/Orchids.md", "b/Garden.md"]
        );
        assert_eq!(paths_for(&s, "orch").len(), 2, "last word is a prefix");
        assert_eq!(
            paths_for(&s, "orchids grow"),
            vec!["b/Garden.md"],
            "all words must match"
        );
        assert!(paths_for(&s, "o").is_empty(), "one letter is too short");
    }

    #[test]
    fn folds_case_and_accents() {
        let (_d, s) = index(&[("Café.md", "Crème BRÛLÉE recipe", 0)]);
        assert_eq!(paths_for(&s, "creme brulee"), vec!["Café.md"]);
        assert_eq!(paths_for(&s, "cafe"), vec!["Café.md"]);
    }

    #[test]
    fn decomposed_accents_are_one_word() {
        let (_d, s) = index(&[
            ("Re\u{301}sume\u{301}.md", "see my cv", 0),
            ("other.md", "a cre\u{300}me bru\u{302}le\u{301}e recipe", 0),
        ]);
        for q in ["résumé", "resume", "re\u{301}sume\u{301}", "résu"] {
            assert_eq!(paths_for(&s, q), vec!["Re\u{301}sume\u{301}.md"], "{q:?}");
        }
        assert!(paths_for(&s, "sume").is_empty(), "not split at the accent");
        assert_eq!(paths_for(&s, "crème brûlée"), vec!["other.md"]);
        let mut snippets = Vec::new();
        s.search("brulee", 10, |h| {
            snippets.push(h.snippet);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert_eq!(
            snippets,
            ["a cre\u{300}me \u{2}bru\u{302}le\u{301}e\u{3} recipe"]
        );
    }

    #[test]
    fn chinese_and_japanese_words_inside_sentences_are_found() {
        let (_d, s) = index(&[
            ("jp.md", "今日は東京タワーに行きました。", 0),
            ("cn.md", "我们明天去北京大学参观。", 0),
            ("en.md", "Tokyo trip", 0),
        ]);
        assert_eq!(paths_for(&s, "東京"), vec!["jp.md"]);
        assert_eq!(paths_for(&s, "タワー"), vec!["jp.md"]);
        assert_eq!(paths_for(&s, "北京"), vec!["cn.md"]);
        assert_eq!(paths_for(&s, "北京大学"), vec!["cn.md"]);
        assert!(paths_for(&s, "大阪").is_empty());
        let mut snippets = Vec::new();
        s.search("東京タワー", 10, |h| {
            snippets.push(h.snippet);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert!(snippets[0].contains('\u{2}'), "{snippets:?}");
    }

    #[test]
    fn snippet_marks_hits_and_reports_line() {
        let (_d, s) = index(&[("n.md", "first line\nsecond has the orchid word", 3)]);
        let mut hits = Vec::new();
        s.search("orchid", 10, |h| {
            hits.push(h);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert!(
            hits[0].snippet.contains("\u{2}orchid\u{3}"),
            "{:?}",
            hits[0].snippet
        );
        assert_eq!(hits[0].line, 4, "body_line 3 + 1 newline");
    }

    #[test]
    fn a_hit_lists_the_files_other_matching_lines() {
        let far = "padding words to fill the excerpt out ".repeat(6);
        let text = format!(
            "red orchid here\n{far}\nan orchid\n{far}\nred, red orchid again\n{far}\nOrchid red"
        );
        let (_d, s) = index(&[("n.md", &text, 3)]);
        let hit = |query| {
            let mut hits = Vec::new();
            s.search(query, 10, |h| {
                hits.push(h);
                ControlFlow::Continue(())
            })
            .unwrap();
            hits.pop().unwrap()
        };
        let lines = |h: &SearchHit| -> Vec<u32> {
            let mut all = vec![h.line];
            all.extend(h.more.iter().map(|m| m.line));
            all.sort_unstable();
            all
        };
        let one = hit("orchid");
        assert_eq!(lines(&one), [3, 5, 7, 9]);
        // Every word searched for has to be on the line.
        let both = hit("red orchid");
        assert_eq!(lines(&both), [3, 7, 9]);
        assert!(
            both.more
                .iter()
                .any(|m| m.snippet == "\u{2}Orchid\u{3} \u{2}red\u{3}")
        );
    }

    #[test]
    fn note_snippets_follow_index_updates() {
        let (_d, s) = index(&[("n.md", "orchid before", 0)]);
        let first = |query| {
            let mut hits = Vec::new();
            s.search(query, 10, |h| {
                hits.push(h);
                ControlFlow::Break(())
            })
            .unwrap();
            hits.pop().unwrap()
        };
        assert_eq!(first("orch").snippet, "orchid before");
        assert_eq!(first("orchid").snippet, "\u{2}orchid\u{3} before");
        s.upsert("n.md", "new line\nafter orchid", 2, []).unwrap();
        let hit = first("orchid");
        assert_eq!(hit.snippet, "new line\nafter \u{2}orchid\u{3}");
        assert_eq!(hit.line, 3);
    }

    #[test]
    fn upsert_replaces_and_remove_deletes() {
        let (_d, s) = index(&[("n.md", "alpha", 0)]);
        s.upsert("n.md", "beta", 0, []).unwrap();
        s.commit().unwrap();
        assert!(paths_for(&s, "alpha").is_empty());
        assert_eq!(paths_for(&s, "beta"), vec!["n.md"]);
        s.remove_many(&["n.md"]).unwrap();
        s.commit().unwrap();
        assert!(paths_for(&s, "beta").is_empty());
    }

    fn tagged() -> (tempfile::TempDir, SearchIndex) {
        let dir = tempfile::tempdir().unwrap();
        let (s, _) = SearchIndex::open(&dir.path().join("search")).unwrap();
        for (p, body, tags) in [
            (
                "a.md",
                "first line\nmeeting about #Project",
                &["Project"][..],
            ),
            (
                "b.md",
                "#project/alpha planning meeting",
                &["project/alpha"][..],
            ),
            ("c.md", "meeting without tags", &[][..]),
            ("d.md", "#projects are another tag", &["projects"][..]),
            ("e.md", "only frontmatter tags here", &["idea", "p"][..]),
        ] {
            s.upsert(p, body, 0, tags.iter().copied()).unwrap();
        }
        s.commit().unwrap();
        (dir, s)
    }

    fn sorted(s: &SearchIndex, q: &str) -> Vec<String> {
        let mut got = paths_for(s, q);
        got.sort();
        got
    }

    #[test]
    fn tag_filters_match_the_tag_and_nested_tags() {
        let (_d, s) = tagged();
        assert_eq!(sorted(&s, "#project"), vec!["a.md", "b.md"]);
        assert_eq!(sorted(&s, "tag:project"), vec!["a.md", "b.md"]);
        assert_eq!(sorted(&s, "TAG:#PROJECT/"), vec!["a.md", "b.md"]);
        assert_eq!(sorted(&s, "tag:project/alpha"), vec!["b.md"]);
        assert_eq!(sorted(&s, "#project meeting"), vec!["a.md", "b.md"]);
        assert_eq!(sorted(&s, "meeting #project"), vec!["a.md", "b.md"]);
        assert_eq!(
            sorted(&s, "#project plan"),
            vec!["b.md"],
            "last word is a prefix"
        );
        assert_eq!(sorted(&s, "#projects"), vec!["d.md"]);
        assert_eq!(sorted(&s, "#Idea"), vec!["e.md"]);
        assert_eq!(
            sorted(&s, "#p"),
            vec!["e.md"],
            "a one-letter tag is a filter"
        );
        assert_eq!(sorted(&s, "#idea #p"), vec!["e.md"]);
        assert!(
            sorted(&s, "#idea #project").is_empty(),
            "every tag must match"
        );
        assert!(sorted(&s, "#nothing").is_empty());
        assert_eq!(sorted(&s, "meeting").len(), 3, "no filter");
        assert!(
            sorted(&s, "#2024").is_empty(),
            "not a tag: searched as a word"
        );
    }

    #[test]
    fn tags_are_listed_with_counts_most_used_first() {
        let (_d, s) = tagged();
        let list = |s: &SearchIndex| -> Vec<(String, u32)> {
            s.tags()
                .unwrap()
                .into_iter()
                .map(|t| (t.tag, t.count))
                .collect()
        };
        let want = |v: &[(&str, u32)]| -> Vec<(String, u32)> {
            v.iter().map(|(t, n)| (t.to_string(), *n)).collect()
        };
        assert_eq!(
            list(&s),
            want(&[
                ("idea", 1),
                ("p", 1),
                ("Project", 1),
                ("project/alpha", 1),
                ("projects", 1)
            ])
        );
        // Case variants are one tag, spelled as most notes do; NFD is NFC.
        s.upsert("f.md", "", 0, ["project", "/projects/", "cafe\u{301}"])
            .unwrap();
        s.upsert("g.md", "", 0, ["project", "Café"]).unwrap();
        s.remove_many(&["e.md"]).unwrap();
        s.commit().unwrap();
        assert_eq!(
            list(&s),
            want(&[
                ("project", 3),
                ("Café", 2),
                ("projects", 2),
                ("project/alpha", 1),
            ])
        );
        // A note tagged two ways counts once.
        s.upsert("h.md", "", 0, ["idea", "IDEA"]).unwrap();
        s.commit().unwrap();
        assert!(
            list(&s).contains(&("IDEA".to_string(), 1)),
            "{:?}",
            list(&s)
        );
    }

    #[test]
    fn slashes_around_a_tag_filter_are_ignored_as_when_indexing() {
        let (_d, s) = tagged();
        assert_eq!(sorted(&s, "#/project"), vec!["a.md", "b.md"]);
        assert_eq!(sorted(&s, "tag:/project/alpha/"), vec!["b.md"]);
        assert_eq!(sorted(&s, "#/"), Vec::<String>::new(), "no tag at all");
    }

    #[test]
    fn tag_only_hits_show_the_tag_or_the_start_of_the_note() {
        let (_d, s) = tagged();
        let mut hits = Vec::new();
        s.search("#project/alpha", 10, |h| {
            hits.push(h);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert!(
            hits[0].snippet.contains("\u{2}project\u{3}"),
            "{:?}",
            hits[0]
        );
        hits.clear();
        s.search("tag:project", 10, |h| {
            hits.push(h);
            ControlFlow::Continue(())
        })
        .unwrap();
        let a = hits.iter().find(|h| h.path == "a.md").unwrap();
        assert_eq!(a.line, 1);
        hits.clear();
        s.search("#idea", 10, |h| {
            hits.push(h);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert_eq!(hits[0].snippet, "only frontmatter tags here");
    }

    #[test]
    fn hostile_input_is_safe() {
        let (_d, s) = index(&[("a.md", "x", 0)]);
        for q in [
            "\"",
            "AND",
            "a OR",
            "(x",
            "*",
            "body:",
            "NEAR(a b)",
            "-",
            "^",
            ".*",
            "[[",
            "a\\b",
        ] {
            s.search(q, 10, |_| ControlFlow::Continue(())).unwrap();
        }
    }

    #[test]
    fn reopen_keeps_docs_and_version_change_rebuilds() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("search");
        {
            let (s, _) = SearchIndex::open(&p).unwrap();
            s.upsert("a.md", "kept", 0, []).unwrap();
            s.commit().unwrap();
        }
        let (s, fresh) = SearchIndex::open(&p).unwrap();
        assert!(!fresh);
        assert_eq!(paths_for(&s, "kept"), vec!["a.md"]);
        drop(s);
        std::fs::write(p.join("VERSION"), "0").unwrap();
        let (s, fresh) = SearchIndex::open(&p).unwrap();
        assert!(fresh);
        assert!(paths_for(&s, "kept").is_empty());
    }

    #[test]
    fn a_damaged_index_is_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("search");
        {
            let (s, _) = SearchIndex::open(&p).unwrap();
            s.upsert("a.md", "kept", 0, []).unwrap();
            s.commit().unwrap();
        }
        std::fs::write(p.join("meta.json"), "not json").unwrap();
        let (s, fresh) = SearchIndex::open(&p).unwrap();
        assert!(fresh);
        assert!(paths_for(&s, "kept").is_empty());
        s.upsert("b.md", "again", 0, []).unwrap();
        s.commit().unwrap();
        assert_eq!(paths_for(&s, "again"), vec!["b.md"]);
    }

    #[test]
    fn an_index_with_another_schema_is_rebuilt() {
        // A build that changed the fields without bumping VERSION left an
        // index whose writer panics on the first add.
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("search");
        std::fs::create_dir_all(&p).unwrap();
        let mut b = Schema::builder();
        b.add_text_field("path", STRING | STORED);
        Index::create(
            NoSyncDirectory::open(&p).unwrap(),
            b.build(),
            IndexSettings::default(),
        )
        .unwrap();
        std::fs::write(p.join("VERSION"), VERSION).unwrap();
        let (s, fresh) = SearchIndex::open(&p).unwrap();
        assert!(fresh);
        s.upsert("a.md", "added", 0, ["tag"]).unwrap();
        s.commit().unwrap();
        assert_eq!(paths_for(&s, "added"), vec!["a.md"]);
    }

    #[test]
    fn idle_writer_retires_after_commit_and_reopens_on_next_write() {
        let dir = tempfile::tempdir().unwrap();
        let (s, _) = SearchIndex::open(&dir.path().join("search")).unwrap();
        assert!(!s.retire_idle_writer(), "no writer open yet");

        s.upsert("a.md", "hello world", 0, []).unwrap();
        assert!(
            !s.retire_idle_writer(),
            "must not retire while uncommitted writes are pending"
        );
        s.commit().unwrap();
        assert!(s.writer.lock().is_some());
        assert!(s.retire_idle_writer(), "idle committed writer retires");
        assert!(s.writer.lock().is_none());
        assert!(!s.retire_idle_writer(), "second retire is a no-op");

        // Must not retire during bulk indexing either.
        s.start_bulk().unwrap();
        assert!(!s.retire_idle_writer());
        s.finish_bulk(true).unwrap();

        // Subsequent writes seamlessly reopen the writer and remain searchable.
        s.upsert("b.md", "reopened writer", 0, []).unwrap();
        s.commit().unwrap();
        assert_eq!(paths_for(&s, "hello"), vec!["a.md"]);
        assert_eq!(paths_for(&s, "reopened"), vec!["b.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn the_writer_reopens_while_a_process_is_being_started() {
        use std::io::Read;
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let (s, _) = SearchIndex::open(&dir.path().join("search")).unwrap();
        s.upsert("a.md", "hello", 0, []).unwrap();
        s.commit().unwrap();
        // Between fork and exec a child has a copy of every open file, the
        // writer's lock file too. This one stays there until told to go on.
        let (mut forked, tell_forked) = io::pipe().unwrap();
        let (wait, go_on) = io::pipe().unwrap();
        let mut child = std::process::Command::new("true");
        // SAFETY: only reads and writes pipes, which is allowed after a fork.
        unsafe {
            child.pre_exec(move || {
                (&tell_forked).write_all(&[1])?;
                (&wait).read_exact(&mut [0])
            });
        }
        let starting = std::thread::spawn(move || child.status().unwrap());
        forked.read_exact(&mut [0]).unwrap();
        assert!(s.retire_idle_writer());
        let reopened = s.upsert("b.md", "hello", 0, []);
        (&go_on).write_all(&[1]).unwrap();
        starting.join().unwrap();
        reopened.unwrap();
    }
}
