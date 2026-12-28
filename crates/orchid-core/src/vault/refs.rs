//! Which attachments nothing uses: those no note links to or embeds, less
//! any that a text file names (an `<img src>`, CSS, JSON, a script).

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use rayon::prelude::*;

use super::{DirCache, Vault};
use crate::parse;
use crate::paths::{self, FileKind};
use crate::sync::{self, DiskEntry};
use crate::{Error, Result};

/// Text files up to this size are read whole; past it a data dump could use
/// up the memory.
const MAX_WHOLE_READ: u64 = 4 * 1024 * 1024;

/// Files about to be deleted with the note that used them, by path.
type Candidates = HashMap<String, DiskEntry>;

/// Files looked for by name in the vault's text files, several at once.
struct RefScan<'a> {
    vault: &'a Vault,
    /// Set when notes are being deleted. A file read wrongly as unused would
    /// then be lost, so what can't be read counts as using everything.
    candidates: Option<&'a Candidates>,
    files: Vec<String>,
    used: Vec<AtomicBool>,
    /// How many of `files` aren't yet `used`.
    left: AtomicUsize,
    /// A file that might name some of them couldn't be read.
    unread: AtomicBool,
    /// Finds each spelling of each name (`a b.png`, `a%20b.png`) in one pass.
    finder: AhoCorasick,
    /// Pattern -> index into `files`.
    owner: Vec<usize>,
    all_ascii: bool,
    longest_name: usize,
}

impl<'a> RefScan<'a> {
    fn new(
        vault: &'a Vault,
        candidates: Option<&'a Candidates>,
        files: Vec<String>,
    ) -> Result<RefScan<'a>> {
        let (mut names, mut owner) = (Vec::new(), Vec::new());
        for (i, p) in files.iter().enumerate() {
            let name = paths::fold(paths::file_name(p));
            let encoded = name.replace(' ', "%20");
            if encoded != name {
                names.push(encoded);
                owner.push(i);
            }
            names.push(name);
            owner.push(i);
        }
        let all_ascii = names.iter().all(|n| n.is_ascii());
        let finder = AhoCorasickBuilder::new()
            .ascii_case_insensitive(all_ascii)
            .build(&names)
            .map_err(|e| Error::Search(e.to_string()))?;
        Ok(RefScan {
            vault,
            candidates,
            used: files.iter().map(|_| AtomicBool::new(false)).collect(),
            left: AtomicUsize::new(files.len()),
            unread: AtomicBool::new(false),
            finder,
            owner,
            all_ascii,
            longest_name: names.iter().map(String::len).max().unwrap_or(0),
            files,
        })
    }

    /// Nothing more to learn: every file is used, or none can be called unused.
    fn done(&self) -> bool {
        self.left.load(Ordering::Relaxed) == 0 || self.unread.load(Ordering::Relaxed)
    }

    fn into_unused(self) -> Vec<String> {
        if self.unread.into_inner() {
            return Vec::new();
        }
        let used = self.used.into_iter().map(AtomicBool::into_inner);
        let files = self.files.into_iter().zip(used);
        files.filter(|(_, used)| !used).map(|(p, _)| p).collect()
    }

    /// Mark what the text files `texts` (with their size, where known) name.
    fn scan_all(&self, texts: &[(String, Option<u64>)]) {
        texts.par_iter().for_each(|(path, size)| {
            if !self.done() {
                self.scan(path, *size);
            }
        });
    }

    fn scan(&self, path: &str, known_size: Option<u64>) {
        let abs = self.vault.inner.root.join(path);
        let size = match known_size {
            Some(size) => size,
            None => match std::fs::symlink_metadata(&abs) {
                Ok(meta) if paths::is_dataless(&meta) => {
                    self.unread.store(true, Ordering::Relaxed);
                    return;
                }
                Ok(meta) => meta.len(),
                Err(e) => return self.couldnt_read(&e),
            },
        };
        if size <= MAX_WHOLE_READ
            && let Ok(mut text) = std::fs::read_to_string(&abs)
        {
            let decode = self.candidates.is_some() && has_percent_escape(text.as_bytes());
            // Before any parsing: most files name none of them.
            if !self
                .finder
                .is_match(self.searchable(&text, decode).as_ref())
            {
                return;
            }
            if let Some(candidates) = self.candidates
                && paths::kind_of_file(path) == FileKind::Note
            {
                self.vault
                    .blank_other_note_refs(path, &mut text, candidates);
            }
            self.mark(self.searchable(&text, decode).as_bytes(), path);
        } else if self.candidates.is_some()
            && let Err(e) = self.scan_in_chunks(&abs, path)
        {
            self.couldnt_read(&e);
        }
    }

    fn couldnt_read(&self, e: &std::io::Error) {
        if self.candidates.is_some() && e.kind() != std::io::ErrorKind::NotFound {
            self.unread.store(true, Ordering::Relaxed);
        }
    }

    /// `text` as `finder`'s names are spelled.
    fn searchable<'t>(&self, text: &'t str, decode_percent: bool) -> Cow<'t, str> {
        let text = if decode_percent {
            percent_encoding::percent_decode_str(text).decode_utf8_lossy()
        } else {
            Cow::Borrowed(text)
        };
        if self.all_ascii {
            text
        } else {
            Cow::Owned(paths::fold(&text))
        }
    }

    /// Mark each file named in `text`, which is from the file `path`.
    fn mark(&self, text: &[u8], path: &str) {
        for m in self.finder.find_overlapping_iter(text) {
            let i = self.owner[m.pattern().as_usize()];
            if self.files[i] != path
                && starts_name(text, m.start())
                && !self.used[i].swap(true, Ordering::Relaxed)
            {
                self.left.fetch_sub(1, Ordering::Relaxed);
            }
        }
    }

    fn scan_in_chunks(&self, abs: &Path, path: &str) -> std::io::Result<()> {
        const CHUNK: usize = 256 * 1024;
        // A name may be cut by a chunk's end, each byte written as `%XX`.
        let overlap = (self.longest_name * 3 + 16).min(CHUNK / 2);
        let mut file = std::fs::File::open(abs)?;
        let mut buf = vec![0u8; CHUNK + overlap];
        let mut carry = 0usize;
        while self.left.load(Ordering::Relaxed) > 0 {
            let n = file.read(&mut buf[carry..carry + CHUNK])?;
            if n == 0 {
                break;
            }
            let total = carry + n;
            let chunk = &buf[..total];
            let decode = has_percent_escape(chunk);
            if self.all_ascii && !decode {
                self.mark(chunk, path);
            } else {
                let text = String::from_utf8_lossy(chunk);
                self.mark(self.searchable(&text, decode).as_bytes(), path);
            }
            let keep = total.min(overlap);
            buf.copy_within(total - keep..total, 0);
            carry = keep;
        }
        Ok(())
    }
}

impl Vault {
    /// The images nothing uses or, when notes are being deleted, those of
    /// their files (`candidates`) nothing else uses.
    pub(super) fn unused_attachments(
        &self,
        candidates: Option<&Candidates>,
    ) -> Result<Vec<String>> {
        let index = &self.inner.index;
        let unlinked: Vec<String> = match candidates {
            None => index
                .unlinked_attachments()?
                .into_iter()
                .filter(|p| paths::is_image(p))
                .collect(),
            Some(set) => {
                let mut list: Vec<String> = set.keys().cloned().collect();
                list.sort();
                let indexed: Vec<String> = list
                    .iter()
                    .filter(|p| !paths::is_ignored(p))
                    .cloned()
                    .collect();
                let linked = index.linked_paths(&indexed)?;
                list.retain(|p| paths::is_ignored(p) || !linked.contains(p));
                list
            }
        };
        if unlinked.is_empty() {
            return Ok(Vec::new());
        }
        let scan = RefScan::new(self, candidates, unlinked)?;

        let looked_for: HashSet<&str> = scan.files.iter().map(String::as_str).collect();
        let file_names: Vec<&str> = scan.files.iter().map(|p| paths::file_name(p)).collect();
        let indexed_files = index.files()?;
        let indexed_notes: HashMap<&str, (u64, i64)> = indexed_files
            .iter()
            .filter(|row| row.kind == FileKind::Note)
            .map(|row| (row.path.as_str(), (row.size, row.mtime_ns)))
            .collect();
        let prefiltered = self.inner.search.note_paths_for_names(&file_names)?;
        let indexed_paths: Option<HashSet<&str>> = candidates
            .is_none()
            .then(|| indexed_files.iter().map(|r| r.path.as_str()).collect());
        let mut texts: Vec<(String, Option<u64>)> = Vec::new();
        for row in sync::scan(&self.inner.root, "")? {
            if looked_for.contains(row.path.as_str()) {
                continue;
            }
            let relevant = match &indexed_paths {
                None => row.kind == FileKind::Note || paths::is_text_ref(&row.path),
                Some(indexed) => {
                    paths::is_text_ref(&row.path) && indexed.contains(row.path.as_str())
                }
            };
            if !relevant {
                continue;
            }
            if row.mtime_ns == sync::DATALESS {
                return Ok(Vec::new());
            }
            if row.kind == FileKind::Note
                && let Some(ref hits) = prefiltered
                && indexed_notes.get(row.path.as_str()) == Some(&(row.size, row.mtime_ns))
                && !hits.contains(&row.path)
            {
                continue;
            }
            texts.push((row.path, Some(row.size)));
        }
        scan.scan_all(&texts);

        // If any candidate is kept because another file uses it (e.g. an
        // SVG or HTML file), scan it too so anything IT references stays.
        if candidates.is_some() {
            let mut scanned = vec![false; scan.files.len()];
            while !scan.done() {
                texts.clear();
                for (i, path) in scan.files.iter().enumerate() {
                    if scan.used[i].load(Ordering::Relaxed)
                        && !scanned[i]
                        && paths::is_text_ref(path)
                    {
                        scanned[i] = true;
                        texts.push((path.clone(), None));
                    }
                }
                if texts.is_empty() {
                    break;
                }
                scan.scan_all(&texts);
            }
        }
        Ok(scan.into_unused())
    }

    /// Blank out spans in `raw_text` of links/HTML embeds that resolve to an
    /// existing attachment NOT in `candidates` (so another note's reference to
    /// its own same-named `p1.png` doesn't look like a reference to the deleted
    /// note's `p1.png`).
    fn blank_other_note_refs(
        &self,
        note_path: &str,
        raw_text: &mut String,
        candidates: &Candidates,
    ) {
        let mut dirs = DirCache::new();
        let mut spans: Vec<std::ops::Range<usize>> = Vec::new();
        for link in parse::parse_for_index(raw_text).links {
            if let Some(target) =
                self.resolve_asset_target(note_path, &link.target, !link.is_wiki_syntax, &mut dirs)
                && !candidates.contains_key(&target)
                && paths::kind_of_file(&target) == FileKind::Attachment
            {
                spans.push(link.target_span);
            }
        }
        for asset in parse::assets::extract_html_assets(raw_text) {
            if let Some(span) = asset.span
                && let Some(target) =
                    self.resolve_asset_target(note_path, &asset.target, asset.relative, &mut dirs)
                && !candidates.contains_key(&target)
                && paths::kind_of_file(&target) == FileKind::Attachment
            {
                spans.push(span);
            }
        }
        if spans.is_empty() {
            return;
        }
        spans.sort_by_key(|r| (r.start, r.end));
        let mut last_end = 0;
        let mut spaces = String::new();
        for span in spans {
            if span.start < last_end
                || span.end > raw_text.len()
                || !raw_text.is_char_boundary(span.start)
                || !raw_text.is_char_boundary(span.end)
            {
                continue;
            }
            let len = span.end - span.start;
            if spaces.len() < len {
                spaces.extend(std::iter::repeat_n(' ', len - spaces.len()));
            }
            raw_text.replace_range(span.clone(), &spaces[..len]);
            last_end = span.end;
        }
    }
}

/// Whether `bytes` contains a `%XX` percent-escape sequence.
fn has_percent_escape(bytes: &[u8]) -> bool {
    let mut i = 0;
    while let Some(rel) = memchr::memchr(b'%', &bytes[i..]) {
        let pos = i + rel;
        if pos + 2 < bytes.len()
            && bytes[pos + 1].is_ascii_hexdigit()
            && bytes[pos + 2].is_ascii_hexdigit()
        {
            return true;
        }
        i = pos + 1;
    }
    false
}

/// Whether a file name found at `at` in `text` is whole: not the end of a
/// longer name (`a.png` in `extra.png`, `my-a.png`, `b%20a.png`), so
/// preceded by the start of the text or by anything that can't continue a
/// name (`/`, a quote, `&quot;`, `]`, ...).
fn starts_name(text: &[u8], at: usize) -> bool {
    // The character before: at most four bytes, in what may not be all UTF-8.
    let before = String::from_utf8_lossy(&text[at.saturating_sub(4)..at]);
    before
        .chars()
        .next_back()
        .is_none_or(|c| !(c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | '%')))
}
