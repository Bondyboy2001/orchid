//! Bring the index in line with the disk: full reconcile on open, scoped
//! reconcile for watcher events and Orchid's own writes.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::time::UNIX_EPOCH;

use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;

use crate::Result;
use crate::error::io_err;
use crate::index::{Hash, Index, LinkScope, Stamp};
use crate::links::LinkResolver;
use crate::parse::{self, ParsedNote};
use crate::paths::{self, FileKind};
use crate::search::SearchIndex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskEntry {
    pub path: String,
    pub kind: FileKind,
    pub size: u64,
    pub mtime_ns: i64,
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Default, Clone)]
pub struct Changes {
    pub added: Vec<(String, FileKind)>,
    /// Files whose content changed, with the new hash.
    pub modified: Vec<(String, Hash)>,
    pub removed: Vec<String>,
    /// Already-read UTF-8 text for notes whose content changed, so observers
    /// don't have to re-read them sequentially from disk.
    pub note_texts: HashMap<String, String>,
}

impl PartialEq for Changes {
    fn eq(&self, other: &Self) -> bool {
        self.added == other.added
            && self.modified == other.modified
            && self.removed == other.removed
    }
}

impl Eq for Changes {}

impl Changes {
    pub fn len(&self) -> usize {
        self.added.len() + self.modified.len() + self.removed.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub enum Scope<'a> {
    All,
    /// These paths, plus everything under any that are folders.
    Paths(&'a [String]),
}

/// Notes written per transaction in a full reconcile. Tests use smaller
/// chunks, so a vault of several chunks is a few hundred notes, not thousands.
const CHUNK: usize = if cfg!(test) { 128 } else { 1024 };

fn entry_from_meta(path: String, meta: &std::fs::Metadata) -> Option<DiskEntry> {
    let kind = if meta.is_dir() {
        FileKind::Folder
    } else if meta.is_file() {
        paths::kind_of_file(&path)
    } else {
        return None; // symlinks, sockets, ...
    };
    let mtime_ns = if kind != FileKind::Folder && paths::is_dataless(meta) {
        DATALESS
    } else {
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as i64)
    };
    let size = if kind == FileKind::Folder {
        0
    } else {
        meta.len()
    };
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0, 0);
    Some(DiskEntry {
        path,
        kind,
        size,
        mtime_ns,
        dev,
        ino,
    })
}

/// Walk `dir` (vault-relative, `""` = root). Unreadable entries are skipped.
pub fn scan(root: &Path, dir: &str) -> Result<Vec<DiskEntry>> {
    let start = if dir.is_empty() {
        root.to_path_buf()
    } else {
        root.join(dir)
    };
    std::fs::metadata(&start).map_err(io_err(&start))?;
    if !dir.is_empty() && paths::is_ignored(dir) {
        return Ok(Vec::new());
    }
    Ok(scan_dir(&start, dir))
}

#[cfg(not(target_os = "macos"))]
fn scan_entry(
    e: &std::fs::DirEntry,
    rel_dir: &str,
) -> Option<(DiskEntry, Option<std::path::PathBuf>)> {
    let file_name = e.file_name();
    let name = file_name.to_str()?;
    if paths::is_hidden_entry(rel_dir.is_empty(), name) {
        return None;
    }
    let ft = e.file_type().ok()?;
    if !ft.is_dir() && !ft.is_file() {
        return None;
    }
    let abs = e.path();
    let meta = std::fs::symlink_metadata(&abs).ok()?;
    let entry = entry_from_meta(paths::child(rel_dir, name), &meta)?;
    let subdir = (entry.kind == FileKind::Folder).then_some(abs);
    Some((entry, subdir))
}

#[cfg(target_os = "macos")]
fn scan_dir(abs_dir: &Path, rel_dir: &str) -> Vec<DiskEntry> {
    use crate::bulk::{BulkKind, read_dir_bulk};

    let mut entries: Vec<DiskEntry> = Vec::new();
    let mut subdirs: Vec<(std::path::PathBuf, String)> = Vec::new();
    read_dir_bulk(abs_dir, |e| {
        if paths::is_hidden_entry(rel_dir.is_empty(), e.name) {
            return;
        }
        let path = paths::child(rel_dir, e.name);
        let kind = match e.kind {
            BulkKind::Folder => FileKind::Folder,
            BulkKind::File => paths::kind_of_file(&path),
            BulkKind::Other => return,
        };
        let is_folder = kind == FileKind::Folder;
        if is_folder {
            subdirs.push((abs_dir.join(e.name), path.clone()));
        }
        entries.push(DiskEntry {
            path,
            kind,
            size: if is_folder { 0 } else { e.size },
            mtime_ns: if e.dataless && !is_folder {
                DATALESS
            } else {
                e.mtime_ns
            },
            dev: e.dev,
            ino: e.ino,
        });
    });

    let nested: Vec<Vec<DiskEntry>> = match subdirs.len() {
        0 => Vec::new(),
        1 => vec![scan_dir(&subdirs[0].0, &subdirs[0].1)],
        _ => subdirs
            .par_iter()
            .map(|(abs, rel)| scan_dir(abs, rel))
            .collect(),
    };
    if nested.is_empty() {
        return entries;
    }
    let extra: usize = nested.iter().map(Vec::len).sum();
    let mut sub_iter = nested.into_iter();
    let mut out = Vec::with_capacity(entries.len() + extra);
    for entry in entries {
        let is_dir = entry.kind == FileKind::Folder;
        out.push(entry);
        if is_dir && let Some(children) = sub_iter.next() {
            out.extend(children);
        }
    }
    out
}

#[cfg(not(target_os = "macos"))]
fn scan_dir(abs_dir: &Path, rel_dir: &str) -> Vec<DiskEntry> {
    let Ok(read) = std::fs::read_dir(abs_dir) else {
        return Vec::new();
    };
    let raw: Vec<std::fs::DirEntry> = read.filter_map(std::result::Result::ok).collect();
    let pairs: Vec<(DiskEntry, Option<std::path::PathBuf>)> = if raw.len() > 64 {
        raw.par_iter()
            .filter_map(|e| scan_entry(e, rel_dir))
            .collect()
    } else {
        raw.iter().filter_map(|e| scan_entry(e, rel_dir)).collect()
    };
    let subdirs: Vec<(&Path, &str)> = pairs
        .iter()
        .filter_map(|(entry, subdir)| Some((subdir.as_deref()?, entry.path.as_str())))
        .collect();
    let nested: Vec<Vec<DiskEntry>> = match subdirs.len() {
        0 => Vec::new(),
        1 => vec![scan_dir(subdirs[0].0, subdirs[0].1)],
        _ => subdirs
            .par_iter()
            .map(|(abs, rel)| scan_dir(abs, rel))
            .collect(),
    };
    let extra: usize = nested.iter().map(Vec::len).sum();
    let mut sub_iter = nested.into_iter();
    let mut out = Vec::with_capacity(pairs.len() + extra);
    for (entry, subdir) in pairs {
        let is_dir = subdir.is_some();
        out.push(entry);
        if is_dir && let Some(children) = sub_iter.next() {
            out.extend(children);
        }
    }
    out
}

pub fn stat(root: &Path, rel: &str) -> Option<DiskEntry> {
    let meta = std::fs::symlink_metadata(root.join(rel)).ok()?;
    entry_from_meta(rel.to_string(), &meta)
}

/// How the disk spells `rel`, where that differs from `rel` only in case or
/// Unicode form: Mac and Windows disks find a file under any such spelling,
/// one it had before a rename included.
pub(crate) fn respelled(root: &Path, rel: &str) -> Option<String> {
    if !cfg!(any(target_os = "macos", target_os = "windows")) {
        return None;
    }
    let real = std::fs::canonicalize(root.join(rel)).ok()?;
    let mut parts: Vec<&str> = real
        .components()
        .rev()
        .take(rel.split('/').count())
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<_>>()?;
    parts.reverse();
    let real = parts.join("/");
    (real != rel && paths::fold(&real) == paths::fold(rel)).then_some(real)
}

/// `stat`, but only under the spelling on disk (`respelled`).
pub(crate) fn stat_as_spelled(root: &Path, rel: &str) -> Option<DiskEntry> {
    stat(root, rel).filter(|_| respelled(root, rel).is_none())
}

enum PreparedTargets {
    /// Already mapped to `files.id` on the reader threads using the initial `ids` map.
    Ids(Vec<Option<i64>>),
    /// Resolved paths (used when `ids` was not preloaded).
    Paths(Vec<Option<String>>),
}

struct Prepared {
    entry: DiskEntry,
    hash: Option<Hash>,
    content_changed: bool,
    /// `(text, parsed, resolved link targets, resolver generation at
    /// resolve time)`. Targets are resolved here, off the writer thread;
    /// the writer redoes them only if the resolver or id map changed since.
    note: Option<(String, ParsedNote, PreparedTargets, usize)>,
    search_doc: Option<tantivy::TantivyDocument>,
}

/// blake3 of `bytes`, on every core for a large file (a PDF saved with new
/// highlights is hashed on save).
pub(crate) fn hash_of(bytes: &[u8]) -> Hash {
    if bytes.len() < 1 << 20 {
        return blake3::hash(bytes).into();
    }
    blake3::Hasher::new().update_rayon(bytes).finalize().into()
}

fn prepare(
    root: &Path,
    mut entry: DiskEntry,
    old: Option<&Stamp>,
    search: &SearchIndex,
    resolver: &RwLock<LinkResolver>,
    initial_ids: Option<&HashMap<String, i64>>,
) -> Option<Prepared> {
    if entry.kind == FileKind::Folder {
        return Some(Prepared {
            entry,
            hash: None,
            content_changed: old.is_none(),
            note: None,
            search_doc: None,
        });
    }
    if entry.mtime_ns == DATALESS {
        // Reading would download it. What was indexed of it stays; a new
        // one is listed with nothing.
        return Some(Prepared {
            hash: old.and_then(|s| s.hash),
            content_changed: old.is_none(),
            note: None,
            search_doc: None,
            entry,
        });
    }
    let path = root.join(&entry.path);
    if entry.kind != FileKind::Note {
        let hash: Hash = if (1 << 20..=64 << 20).contains(&entry.size) {
            let bytes = std::fs::read(&path).ok()?;
            hash_of(&bytes)
        } else {
            let mut file = std::fs::File::open(&path).ok()?;
            let mut hasher = blake3::Hasher::new();
            hasher.update_reader(&mut file).ok()?;
            hasher.finalize().into()
        };
        let content_changed = old.and_then(|s| s.hash) != Some(hash);
        return Some(Prepared {
            hash: Some(hash),
            content_changed,
            note: None,
            search_doc: None,
            entry,
        });
    }
    let bytes = std::fs::read(&path).ok()?;
    let hash: Hash = hash_of(&bytes);
    let content_changed = old.and_then(|s| s.hash) != Some(hash);
    let mut search_doc = None;
    let note = if content_changed {
        match String::from_utf8(bytes) {
            Ok(text) => {
                let parsed = parse::parse_for_index(&text);
                search_doc = Some(search.build_parsed_note_doc(&entry.path, &text, &parsed));
                // Resolving every link is most of a big reconcile's write
                // cost; done here it runs on every core instead of one.
                let r = resolver.read();
                let targets = match initial_ids {
                    Some(id_map) => PreparedTargets::Ids(
                        parsed
                            .links
                            .iter()
                            .map(|l| {
                                r.resolve_ref(&entry.path, &l.target, !l.is_wiki_syntax)
                                    .and_then(|p| id_map.get(p).copied())
                            })
                            .collect(),
                    ),
                    None => PreparedTargets::Paths(
                        parsed
                            .links
                            .iter()
                            .map(|l| r.resolve(&entry.path, &l.target, !l.is_wiki_syntax))
                            .collect(),
                    ),
                };
                Some((text, parsed, targets, r.gen_count()))
            }
            Err(_) => {
                entry.kind = FileKind::Attachment; // not text: index as an attachment
                None
            }
        }
    } else {
        None
    };
    Some(Prepared {
        entry,
        hash: Some(hash),
        content_changed,
        note,
        search_doc,
    })
}

/// Above this many files to (re)index, file ids are loaded into a map once
/// instead of being looked up per link. Scaled with `CHUNK` in tests.
const ID_MAP_ABOVE: usize = if cfg!(test) { 500 / 8 } else { 500 };

/// A yielding reconcile checks for a waiting operation every this many files.
const YIELD_CHECK: usize = 32;

/// While a yielding reconcile runs, others don't commit the search index
/// (that would commit its chunks too). After a chunk in which others made
/// changes it commits for them, at most this often.
const COMMIT_FOR_OTHERS_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// `mtime_ns` of a row inserted before its file is indexed. Such a row counts
/// as new until indexed, and is re-read on the next open if indexing fails.
pub(crate) const PLACEHOLDER: i64 = -1;

/// `mtime_ns` of a file whose contents are in the cloud (see
/// `paths::is_dataless`), on disk as in its row. Such a file is listed but
/// not read; as no real stamp equals this, it is read once it has
/// downloaded, by the next reconcile that covers it.
pub(crate) const DATALESS: i64 = -2;

/// Lets a full reconcile release the vault's mutation lock between chunks,
/// so a save (or any scoped change) need not wait for a whole first index.
pub struct Yield<'a> {
    /// The vault's mutation lock. Held while setting up, while writing each
    /// chunk and while finishing; released (fairly) between chunks.
    pub lock: &'a Mutex<()>,
    /// Whether an operation is waiting for `lock`: the chunk being written
    /// is then committed early and the lock handed over.
    pub contended: &'a dyn Fn() -> bool,
    /// Paths and folders (`""` = everything) other operations reconciled
    /// since the scan began. They saw the disk later than the scan did, so
    /// the reconcile leaves everything at or under them alone.
    pub touched: &'a Mutex<Option<Touched>>,
    /// Called under the lock with each step's changes, so their events go
    /// out in order with those of interleaved operations, and with how many
    /// changes the whole reconcile makes (to choose bulk updates).
    pub emit: &'a dyn Fn(&Changes, usize) -> Result<()>,
    /// Called under the lock once every file on disk has a row (new ones a
    /// placeholder), so others can find every note through the index, with
    /// how many changes the whole reconcile makes (as `emit`).
    pub listed: &'a dyn Fn(usize),
}

/// Paths (and folders) other operations reconciled while a yielding
/// reconcile runs; see `Yield::touched`.
#[derive(Debug, Default)]
pub struct Touched {
    /// As given, to reconcile once more at the end.
    paths: BTreeSet<String>,
    /// Folded, for `covers`. `""` = everything.
    folded: HashSet<String>,
    /// Bumped whenever a path not covered before is added.
    generation: usize,
}

impl Touched {
    pub fn insert(&mut self, path: &str) {
        if self.folded.insert(paths::fold(path)) {
            self.generation += 1;
        }
        self.paths.insert(path.to_string());
    }

    /// Whether `path` is a touched path or under one (ignoring case and
    /// Unicode form). Costs a lookup per folder level, however many were
    /// touched.
    pub fn covers(&self, path: &str) -> bool {
        if self.folded.is_empty() {
            return false;
        }
        if self.covers_all() {
            return true;
        }
        let path = paths::fold(path);
        let mut at = path.as_str();
        loop {
            if self.folded.contains(at) {
                return true;
            }
            match at.rfind('/') {
                Some(i) => at = &at[..i],
                None => return false,
            }
        }
    }

    /// Whether a full rescan (`""`) ran meanwhile.
    pub fn covers_all(&self) -> bool {
        self.folded.contains("")
    }

    /// The paths as given, sorted and without duplicates.
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.paths.iter().map(String::as_str)
    }

    /// The paths as given, sorted and without duplicates.
    pub fn into_paths(self) -> Vec<String> {
        self.paths.into_iter().collect()
    }
}

/// Reconcile `scope` with disk and return what changed. Keeps `resolver` and
/// the search index in step with the files on disk and resolves links as
/// notes are written. `progress(done, total)` is called after each chunk;
/// returning `Break` stops after that chunk with `Error::Cancelled` (the
/// `search_dirty` flag stays set, so the next open rebuilds).
///
/// Without `yielding` the caller holds the vault's mutation lock throughout.
/// With it, the reconcile takes and releases that lock itself (see `Yield`)
/// and emits changes as it goes; the returned changes are then only a tally.
pub fn reconcile(
    root: &Path,
    index: &Index,
    search: &SearchIndex,
    resolver: &RwLock<LinkResolver>,
    scope: Scope,
    progress: &dyn Fn(usize, usize) -> std::ops::ControlFlow<()>,
    yielding: Option<&Yield>,
) -> Result<Changes> {
    let disk = match &scope {
        Scope::All => scan(root, "")?,
        Scope::Paths(list) => {
            let mut disk = Vec::new();
            for p in list.iter() {
                if let Some(e) = stat_as_spelled(root, p) {
                    if e.kind == FileKind::Folder {
                        match scan(root, p) {
                            Ok(entries) => disk.extend(entries),
                            Err(err) if root.join(p).exists() => return Err(err),
                            Err(_) => {}
                        }
                    }
                    disk.push(e);
                }
            }
            disk.sort_by(|a, b| a.path.cmp(&b.path));
            disk.dedup_by(|a, b| a.path == b.path);
            disk
        }
    };
    reconcile_scanned(
        root, index, search, resolver, &scope, disk, None, progress, yielding,
    )
}

/// `reconcile` for `Scope::All` with the disk scan and stamps read already
/// done. The first index reads both while the resolver/fuzzy rebuild runs:
/// none of them reads what another writes, and they are the reconcile's
/// first waits. Reading stamps before the mutation lock is sound for the
/// same reason the scan is: any operation whose writes the read could miss
/// or half-see holds the mutation lock across them and records in `touched`
/// before releasing it, so its paths are dropped here and left to it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn reconcile_all_prescanned(
    root: &Path,
    index: &Index,
    search: &SearchIndex,
    resolver: &RwLock<LinkResolver>,
    disk: Vec<DiskEntry>,
    stamps: HashMap<String, Stamp>,
    progress: &dyn Fn(usize, usize) -> std::ops::ControlFlow<()>,
    yielding: Option<&Yield>,
) -> Result<Changes> {
    reconcile_scanned(
        root,
        index,
        search,
        resolver,
        &Scope::All,
        disk,
        Some(stamps),
        progress,
        yielding,
    )
}

#[allow(clippy::too_many_arguments)]
fn reconcile_scanned(
    root: &Path,
    index: &Index,
    search: &SearchIndex,
    resolver: &RwLock<LinkResolver>,
    scope: &Scope,
    mut disk: Vec<DiskEntry>,
    prestamps: Option<HashMap<String, Stamp>>,
    progress: &dyn Fn(usize, usize) -> std::ops::ControlFlow<()>,
    yielding: Option<&Yield>,
) -> Result<Changes> {
    let all = matches!(scope, Scope::All);
    // The scan (and a prescanned stamps read) ran without the lock;
    // everything from here on sees the index as of taking it.
    let mut guard = yielding.map(|y| y.lock.lock());
    let mut stamps = match scope {
        Scope::All => match prestamps {
            Some(stamps) => stamps,
            None => index.stamps()?,
        },
        Scope::Paths(list) => {
            let mut stamps = HashMap::new();
            for p in list.iter() {
                stamps.extend(index.stamps_under(p)?);
            }
            stamps
        }
    };
    let mut seen = 0;
    if let Some(y) = yielding
        && let Some(t) = y.touched.lock().as_ref()
    {
        seen = t.generation;
        disk.retain(|e| !t.covers(&e.path));
        stamps.retain(|p, _| !t.covers(p));
    }
    // An empty index being filled: skip per-row cleanup and build secondary
    // indexes once at the end.
    let fresh = all && stamps.is_empty();

    let mut changes = Changes::default();
    let on_disk: HashSet<&str> = disk.iter().map(|e| e.path.as_str()).collect();
    let mut gone: Vec<String> = stamps
        .keys()
        .filter(|p| !on_disk.contains(p.as_str()))
        .cloned()
        .collect();
    // A path that switched between file and folder is removed and re-added.
    for e in &disk {
        if let Some(old) = stamps.get(&e.path)
            && (old.kind == FileKind::Folder) != (e.kind == FileKind::Folder)
        {
            gone.push(e.path.clone());
        }
    }
    gone.sort();
    let gone_set: HashSet<&str> = gone.iter().map(String::as_str).collect();
    let todo: Vec<DiskEntry> = disk
        .into_iter()
        .filter(|e| match stamps.get(&e.path) {
            Some(s) if !gone_set.contains(e.path.as_str()) => {
                s.size != e.size || s.mtime_ns != e.mtime_ns
            }
            _ => true,
        })
        .collect();
    drop(gone_set);
    if todo.is_empty() && gone.is_empty() {
        return Ok(Changes::default());
    }
    // While a yielding reconcile runs, other operations must not clear the
    // flag: SQLite gets ahead of the search index again with every chunk.
    let dirty_guard = yielding.is_none().then(|| index.dirty_guard());
    let pin = match yielding {
        Some(_) => Some(index.pin_search_dirty()?),
        None => {
            index.set_search_dirty(true)?;
            None
        }
    };
    if !gone.is_empty() {
        index.write(|tx| {
            for p in &gone {
                // Removing a folder removes its children, which may also be in `gone`.
                changes.removed.extend(tx.remove(p)?);
            }
            Ok(())
        })?;
        changes.removed.sort();
        changes.removed.dedup();
        // Only notes and PDFs have search documents.
        let remove_refs: Vec<&str> = changes
            .removed
            .iter()
            .filter(|p| paths::kind_of_file(p) == FileKind::Note || paths::is_pdf(p))
            .map(String::as_str)
            .collect();
        search.remove_many(&remove_refs)?;
    }
    let gone: HashSet<&str> = gone.iter().map(String::as_str).collect();
    let is_new = |path: &str| {
        stamps.get(path).is_none_or(|s| s.mtime_ns == PLACEHOLDER) || gone.contains(path)
    };

    // Bring the resolver and file rows up to date before writing links, so
    // links between notes in this batch resolve on insert. New rows are
    // placeholders until their chunk is written.
    let has_new = todo.iter().any(|e| is_new(&e.path));
    if !changes.removed.is_empty() || has_new {
        let mut r = resolver.write();
        for p in &changes.removed {
            r.remove(p);
        }
        for e in todo
            .iter()
            .filter(|e| e.kind != FileKind::Folder && is_new(&e.path))
        {
            r.insert(&e.path);
        }
    }
    let collect_fresh_ids = fresh && todo.len() > ID_MAP_ABOVE;
    let mut fresh_ids = if collect_fresh_ids {
        HashMap::with_capacity(todo.len())
    } else {
        HashMap::new()
    };
    if fresh || has_new {
        index.write(|tx| {
            if fresh {
                tx.drop_secondary_indexes()?;
            }
            for e in todo.iter().filter(|e| is_new(&e.path)) {
                let id =
                    tx.upsert_file_inode(&e.path, e.kind, e.size, PLACEHOLDER, None, e.dev, e.ino)?;
                if collect_fresh_ids {
                    fresh_ids.insert(e.path.clone(), id);
                }
            }
            Ok(())
        })?;
    }
    let initial_ids = if collect_fresh_ids {
        Some(fresh_ids)
    } else if todo.len() > ID_MAP_ABOVE {
        Some(index.write(|tx| tx.file_ids())?)
    } else {
        None
    };
    let mut refreshed_ids: Option<HashMap<String, i64>> = None;
    if let Some(y) = yielding {
        let total = todo.len() + changes.removed.len();
        if !changes.removed.is_empty() {
            (y.emit)(&changes, total)?;
        }
        (y.listed)(total);
    }
    drop(guard.take());

    let bulk_search = fresh || todo.len() > CHUNK;
    let search_was_empty = fresh && search.is_empty();
    struct BulkGuard<'a> {
        search: &'a SearchIndex,
        active: bool,
    }
    impl Drop for BulkGuard<'_> {
        fn drop(&mut self) {
            if self.active {
                let _ = self.search.finish_bulk(false);
            }
        }
    }
    let mut bulk_guard = BulkGuard {
        search,
        active: false,
    };
    if bulk_search {
        search.start_bulk()?;
        bulk_guard.active = true;
    }

    enum SearchWork {
        Batch(Vec<(String, tantivy::TantivyDocument, bool)>, Vec<String>),
        Commit(crossbeam_channel::Sender<()>),
    }

    let total = todo.len();
    let (tx_chunks, rx_chunks) = crossbeam_channel::bounded::<Vec<Prepared>>(2);
    let (tx_search, rx_search) = crossbeam_channel::bounded::<SearchWork>(2);
    std::thread::scope(|s| -> Result<()> {
        // Own the receiver here so an early `?` return drops it, which unblocks
        // the producer's `send` and lets the scope join instead of hanging.
        let rx_chunks = rx_chunks;
        // Read + hash + parse the next chunk while the current one is written.
        let stamps = &stamps;
        let gone = &gone;
        let todo = &todo;
        let initial_ids_ref = initial_ids.as_ref();
        s.spawn(move || {
            for chunk in todo.chunks(CHUNK) {
                let prepared = chunk
                    .par_iter()
                    .filter_map(|e| {
                        // A placeholder row holds nothing to compare with.
                        let old = stamps.get(&e.path).filter(|s| {
                            s.mtime_ns != PLACEHOLDER && !gone.contains(e.path.as_str())
                        });
                        prepare(root, e.clone(), old, search, resolver, initial_ids_ref)
                    })
                    .collect();
                if tx_chunks.send(prepared).is_err() {
                    return; // writer failed and stopped listening
                }
            }
        });
        let search_worker = s.spawn(move || -> Result<()> {
            for work in rx_search.iter() {
                match work {
                    SearchWork::Batch(adds, removes) => {
                        if !adds.is_empty() {
                            search.add_note_docs(adds)?;
                        }
                        if !removes.is_empty() {
                            let remove_refs: Vec<&str> =
                                removes.iter().map(String::as_str).collect();
                            search.remove_many(&remove_refs)?;
                        }
                    }
                    SearchWork::Commit(ack) => {
                        search.commit()?;
                        let _ = ack.send(());
                    }
                }
            }
            Ok(())
        });
        let writer_res: Result<()> = (|| {
            let mut done = 0;
            // When the search index was last committed for others, and how much
            // they had touched by then.
            let mut committed: (Option<std::time::Instant>, usize) = (None, seen);
            for mut prepared in rx_chunks.iter() {
                // One transaction per chunk, unless an operation is waiting: then
                // the part written so far is committed and the lock handed over.
                let mut rest: &mut [Prepared] = &mut prepared;
                loop {
                    let held = yielding.map(|y| y.lock.lock());
                    // Only operations holding the lock add to it, so it stays
                    // as it is while this step is written.
                    let touched_guard = yielding.map(|y| y.touched.lock());
                    let touched = touched_guard.as_ref().and_then(|t| t.as_ref());
                    if let Some(t) = touched
                        && t.generation > seen
                    {
                        // Others changed the index meanwhile: their paths are
                        // theirs, and file ids may have moved.
                        seen = t.generation;
                        if initial_ids.is_some() {
                            refreshed_ids = Some(index.write(|tx| tx.file_ids())?);
                        }
                    }
                    let active_ids = refreshed_ids.as_ref().or(initial_ids.as_ref());
                    let ids_stale = refreshed_ids.is_some();
                    let mut step = Changes::default();
                    let mut search_adds: Vec<(String, tantivy::TantivyDocument, bool)> = Vec::new();
                    let mut search_removes: Vec<String> = Vec::new();
                    let r = resolver.read();
                    let written = index.write(|tx| {
                        let mut n = 0;
                        for p in rest.iter_mut() {
                            if n > 0
                                && n % YIELD_CHECK == 0
                                && yielding.is_some_and(|y| (y.contended)())
                            {
                                break;
                            }
                            n += 1;
                            let e = &p.entry;
                            if touched.is_some_and(|t| t.covers(&e.path)) {
                                continue;
                            }
                            let new = is_new(&e.path);
                            let id = if let Some(&existing_id) =
                                active_ids.and_then(|m| m.get(&e.path))
                            {
                                tx.update_file_inode_by_id(
                                    existing_id,
                                    e.kind,
                                    e.size,
                                    e.mtime_ns,
                                    p.hash.as_ref(),
                                    e.dev,
                                    e.ino,
                                )?;
                                existing_id
                            } else {
                                tx.upsert_file_inode(
                                    &e.path,
                                    e.kind,
                                    e.size,
                                    e.mtime_ns,
                                    p.hash.as_ref(),
                                    e.dev,
                                    e.ino,
                                )?
                            };
                            if !p.content_changed {
                                continue;
                            }
                            match &mut p.note {
                                Some((text, parsed, resolved, at_gen)) => {
                                    let mut fallback_targets;
                                    let targets: &[Option<i64>] = match resolved {
                                        PreparedTargets::Ids(pre)
                                            if !ids_stale && *at_gen == r.gen_count() =>
                                        {
                                            pre.as_slice()
                                        }
                                        PreparedTargets::Paths(paths)
                                            if *at_gen == r.gen_count() =>
                                        {
                                            fallback_targets = Vec::with_capacity(paths.len());
                                            for t in paths.iter() {
                                                fallback_targets.push(match t {
                                                    Some(t) => {
                                                        match active_ids.and_then(|m| m.get(t)) {
                                                            Some(id) => Some(*id),
                                                            None => tx.file_id(t)?,
                                                        }
                                                    }
                                                    None => None,
                                                });
                                            }
                                            &fallback_targets
                                        }
                                        _ => {
                                            // The resolver or id map changed since this
                                            // note's targets were resolved on a reader;
                                            // redo them on the writer.
                                            fallback_targets =
                                                Vec::with_capacity(parsed.links.len());
                                            for l in &parsed.links {
                                                let tid = match r.resolve_ref(
                                                    &e.path,
                                                    &l.target,
                                                    !l.is_wiki_syntax,
                                                ) {
                                                    Some(t) => {
                                                        match active_ids.and_then(|m| m.get(t)) {
                                                            Some(id) => Some(*id),
                                                            None => tx.file_id(t)?,
                                                        }
                                                    }
                                                    None => None,
                                                };
                                                fallback_targets.push(tid);
                                            }
                                            &fallback_targets
                                        }
                                    };
                                    tx.set_note(id, &e.path, parsed, targets, new)?;
                                    if let Some(doc) = p.search_doc.take() {
                                        search_adds.push((
                                            e.path.clone(),
                                            doc,
                                            !search_was_empty || !new,
                                        ));
                                    }
                                    step.note_texts.insert(e.path.clone(), std::mem::take(text));
                                }
                                None if e.kind != FileKind::Folder && !new => {
                                    tx.clear_note(id)?;
                                    if e.kind == FileKind::Note {
                                        search_removes.push(e.path.clone());
                                    }
                                }
                                None => {}
                            }
                            if new {
                                step.added.push((e.path.clone(), e.kind));
                            } else if let Some(h) = p.hash {
                                step.modified.push((e.path.clone(), h));
                            }
                        }
                        Ok(n)
                    })?;
                    rest = &mut rest[written..];
                    drop(r);
                    drop(touched_guard);
                    if (!search_adds.is_empty() || !search_removes.is_empty())
                        && tx_search
                            .send(SearchWork::Batch(search_adds, search_removes))
                            .is_err()
                    {
                        break;
                    }
                    if let Some(y) = yielding {
                        (y.emit)(&step, total + changes.removed.len())?;
                    } else if changes.note_texts.len() < 128 {
                        changes.note_texts.extend(step.note_texts);
                    }
                    changes.added.append(&mut step.added);
                    changes.modified.append(&mut step.modified);
                    let finished = rest.is_empty();
                    if finished {
                        done = (done + CHUNK).min(total);
                        // Stop early only if work remains: a cancel after the last
                        // chunk must not leave a finished index marked dirty
                        // (forcing a rebuild).
                        if progress(done, total).is_break() && done < total {
                            return Err(crate::Error::Cancelled);
                        }
                    }
                    // Hand the lock straight to a waiting operation, if any.
                    if let Some(g) = held {
                        parking_lot::MutexGuard::unlock_fair(g);
                    }
                    #[cfg(test)]
                    while finished
                        && done < total
                        && yielding.is_some()
                        && crate::vault::HOLD_FIRST_INDEX
                            .lock()
                            .unwrap()
                            .iter()
                            .any(|r| r == root)
                    {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                    }
                    if finished {
                        // Make what others saved meanwhile searchable now rather
                        // than at the end. (The search index has its own lock.)
                        if let Some(y) = yielding {
                            let now = y.touched.lock().as_ref().map_or(0, |t| t.generation);
                            let due = committed
                                .0
                                .is_none_or(|at| at.elapsed() >= COMMIT_FOR_OTHERS_EVERY);
                            if now > committed.1 && due {
                                let (ack_tx, ack_rx) = crossbeam_channel::bounded(1);
                                if tx_search.send(SearchWork::Commit(ack_tx)).is_ok() {
                                    let _ = ack_rx.recv();
                                }
                                committed = (Some(std::time::Instant::now()), now);
                            }
                        }
                        break;
                    }
                }
            }
            Ok(())
        })();
        drop(tx_search);
        let search_res = search_worker.join().expect("search worker panicked");
        writer_res?;
        search_res
    })?;
    let mut guard = yielding.map(|y| y.lock.lock());
    let touched_guard = yielding.map(|y| y.touched.lock());
    let touched = touched_guard.as_ref().and_then(|t| t.as_ref());
    // Files that vanished between scan and read keep their placeholder rows;
    // count them as removed now. (Touched ones are another operation's.)
    // Only each row itself: a vanished folder's children are listed too, and
    // anything else under it was indexed and is reconciled on its own.
    let added: HashSet<&str> = changes.added.iter().map(|(p, _)| p.as_str()).collect();
    let placeholders: Vec<String> = todo
        .iter()
        .filter(|e| is_new(&e.path) && !added.contains(e.path.as_str()))
        .filter(|e| !touched.is_some_and(|t| t.covers(&e.path)))
        .map(|e| e.path.clone())
        .collect();
    drop(added);
    // Others take it under the lock, which may be handed over below.
    drop(touched_guard);
    if !placeholders.is_empty() {
        index.write(|tx| {
            for p in &placeholders {
                tx.remove_one(p)?;
            }
            Ok(())
        })?;
        let placeholder_refs: Vec<&str> = placeholders.iter().map(String::as_str).collect();
        search.remove_many(&placeholder_refs)?;
        let mut r = resolver.write();
        for p in &placeholders {
            r.remove(p);
        }
    }
    drop(dirty_guard);
    // While a yielding reconcile runs (the flag is pinned), it commits for
    // everyone (between chunks and at its end): a save then doesn't pay to
    // commit its chunks.
    // A save or a change on disk is committed a moment later, once changes
    // pause; the flag stays set until it is (see `Inner::commit_deferred`).
    let deferred =
        yielding.is_none() && !fresh && !index.search_dirty_pinned() && search.commit_soon();
    let should_commit = !deferred && (yielding.is_some() || !index.search_dirty_pinned());
    if fresh {
        bulk_guard.active = false;
        // Tantivy's bulk commit/reload and SQLite's secondary index builds are
        // independent; run them concurrently.
        let (search_res, sql_res) = std::thread::scope(|s| {
            let search_handle = s.spawn(|| search.finish_bulk(should_commit));
            let sql_res: Result<()> = (|| {
                // One index at a time (each takes up to a second at 50k notes),
                // handing the lock to a waiting operation in between.
                let mut n = 0;
                loop {
                    if let Some(g) = guard.as_mut() {
                        parking_lot::MutexGuard::bump(g);
                    }
                    if !index.write(|tx| tx.create_secondary_index(n))? {
                        break;
                    }
                    n += 1;
                }
                Ok(())
            })();
            let search_res = search_handle.join().expect("finish_bulk panicked");
            (search_res, sql_res)
        });
        search_res?;
        sql_res?;
    } else if bulk_guard.active {
        bulk_guard.active = false;
        search.finish_bulk(should_commit)?;
    } else if should_commit {
        search.commit()?;
    }
    drop(pin);
    if !deferred {
        index.set_search_dirty(false)?;
    }
    if fresh {
        // Notes others saved before this reconcile filled the resolver may
        // link to files it has indexed since.
        let touched_guard = yielding.map(|y| y.touched.lock());
        if let Some(t) = touched_guard.as_ref().and_then(|t| t.as_ref()) {
            let mut srcs = Vec::new();
            for r in t.paths().filter(|r| !r.is_empty()) {
                srcs.extend(index.notes_under(r)?);
            }
            if !srcs.is_empty() {
                index.resolve_links(
                    &resolver.read(),
                    &LinkScope::Targeted {
                        srcs,
                        keys: Vec::new(),
                    },
                )?;
            }
        }
    } else if !changes.added.is_empty() || !changes.removed.is_empty() {
        // Links in unchanged notes may now resolve differently.
        let keys = changes
            .added
            .iter()
            .filter(|(_, k)| *k != FileKind::Folder)
            .map(|(p, _)| paths::link_key(p))
            .chain(changes.removed.iter().map(|p| paths::link_key(p)))
            .collect();
        index.resolve_links(
            &resolver.read(),
            &LinkScope::Targeted {
                srcs: Vec::new(),
                keys,
            },
        )?;
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::SEARCH_DIRTY;
    use std::fs;
    use std::ops::ControlFlow;

    fn setup() -> (tempfile::TempDir, tempfile::TempDir, Index, SearchIndex) {
        let vault = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let (idx, _) = Index::open(&cache.path().join("i.sqlite")).unwrap();
        let (srch, _) = SearchIndex::open(&cache.path().join("search")).unwrap();
        (vault, cache, idx, srch)
    }

    fn write(root: &Path, rel: &str, text: &[u8]) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    /// Reconcile everything with a fresh resolver, ignoring progress.
    fn full(root: &Path, idx: &Index, srch: &SearchIndex) -> Result<Changes> {
        let resolver = RwLock::new(LinkResolver::new());
        let none = |_, _| ControlFlow::Continue(());
        reconcile(root, idx, srch, &resolver, Scope::All, &none, None)
    }

    /// Reconcile `list` with a fresh resolver, ignoring progress.
    fn scoped(root: &Path, idx: &Index, srch: &SearchIndex, list: &[String]) -> Result<Changes> {
        let resolver = RwLock::new(LinkResolver::new());
        let none = |_, _| ControlFlow::Continue(());
        reconcile(root, idx, srch, &resolver, Scope::Paths(list), &none, None)
    }

    #[test]
    fn scan_skips_dot_entries() {
        let (v, _c, _i, _s) = setup();
        write(v.path(), "a/n.md", b"x");
        write(v.path(), ".obsidian/app.json", b"{}");
        write(v.path(), "a/.hidden.md", b"x");
        let mut got: Vec<_> = scan(v.path(), "")
            .unwrap()
            .into_iter()
            .map(|e| (e.path, e.kind))
            .collect();
        got.sort();
        assert_eq!(
            got,
            vec![
                ("a".into(), FileKind::Folder),
                ("a/n.md".into(), FileKind::Note)
            ]
        );
    }

    #[test]
    fn symlink_loops_are_not_followed() {
        let (v, _c, _i, _s) = setup();
        write(v.path(), "a/n.md", b"x");
        std::os::unix::fs::symlink(v.path(), v.path().join("a/loop")).unwrap();
        std::os::unix::fs::symlink(v.path().join("a/n.md"), v.path().join("link.md")).unwrap();
        let got: Vec<_> = scan(v.path(), "")
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(got.len(), 2, "symlinks skipped: {got:?}");
    }

    #[test]
    fn write_error_mid_batch_returns_instead_of_hanging() {
        let (v, c, idx, srch) = setup();
        for i in 0..500 {
            write(v.path(), &format!("n/{i}.md"), b"x");
        }
        // Make every note insert fail, so the first written chunk errors
        // while the producer still has chunks to send.
        rusqlite::Connection::open(c.path().join("i.sqlite"))
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER boom BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'boom'); END;",
            )
            .unwrap();
        // Detached thread: if reconcile hangs, the test fails instead of hanging.
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let r = full(v.path(), &idx, &srch);
            let _ = tx.send(r.is_err());
        });
        let errored = rx
            .recv_timeout(std::time::Duration::from_secs(120))
            .expect("reconcile hung after a write error");
        assert!(errored);
        drop(c);
    }

    #[test]
    fn progress_break_cancels_and_leaves_search_dirty() {
        let (v, _c, idx, srch) = setup();
        for i in 0..375 {
            write(v.path(), &format!("n/{i}.md"), b"x");
        }
        let r = reconcile(
            v.path(),
            &idx,
            &srch,
            &RwLock::new(LinkResolver::new()),
            Scope::All,
            &|_, _| ControlFlow::Break(()),
            None,
        );
        assert!(matches!(r, Err(crate::Error::Cancelled)));
        assert_eq!(idx.meta(SEARCH_DIRTY).unwrap().as_deref(), Some("1"));
    }

    #[test]
    fn a_yielding_reconcile_leaves_what_others_reconciled_alone() {
        let (v, _c, idx, srch) = setup();
        for i in 0..375 {
            write(
                v.path(),
                &format!("n/{i:04}.md"),
                format!("old {i}").as_bytes(),
            );
        }
        // The chunk a note lands in is its place in scan order, which is the
        // filesystem's readdir order: the saved note must be one the first
        // chunk can't hold, so take the last note in a scan of the vault.
        let victim = scan(v.path(), "")
            .unwrap()
            .into_iter()
            .enumerate()
            .filter(|(i, e)| *i >= CHUNK && e.kind == FileKind::Note)
            .map(|(_, e)| e.path)
            .next_back()
            .expect("a note beyond the first chunk");
        // Its old text is a word no other note or path has any of: the
        // search matches the last query word as a prefix, so a number in it
        // could be found in another note's text then.
        write(v.path(), &victim, b"old staleword");
        let resolver = RwLock::new(LinkResolver::new());
        let lock = Mutex::new(());
        let touched = Mutex::new(Some(Touched::default()));
        let emitted = Mutex::new(Vec::<String>::new());
        let emit = |c: &Changes, _| {
            let mut e = emitted.lock();
            e.extend(c.added.iter().map(|(p, _)| p.clone()));
            e.extend(c.modified.iter().map(|(p, _)| p.clone()));
            Ok(())
        };
        let first = std::sync::atomic::AtomicBool::new(true);
        let progress = |_, _| {
            if first.swap(false, std::sync::atomic::Ordering::SeqCst) {
                // Between chunks (the lock is ours): another operation saves a
                // note from the last chunk, which is likely read already.
                write(v.path(), &victim, b"brand new text");
                touched.lock().as_mut().unwrap().insert(&victim);
                let scoped = Scope::Paths(&[victim.clone()][..]);
                reconcile(
                    v.path(),
                    &idx,
                    &srch,
                    &resolver,
                    scoped,
                    &|_, _| ControlFlow::Continue(()),
                    None,
                )
                .unwrap();
                assert_eq!(
                    idx.meta(SEARCH_DIRTY).unwrap().as_deref(),
                    Some("1"),
                    "pinned"
                );
            }
            ControlFlow::Continue(())
        };
        let y = Yield {
            lock: &lock,
            // As if a save were always waiting: write in the smallest batches.
            contended: &|| true,
            touched: &touched,
            emit: &emit,
            listed: &|_| {},
        };
        reconcile(
            v.path(),
            &idx,
            &srch,
            &resolver,
            Scope::All,
            &progress,
            Some(&y),
        )
        .unwrap();
        assert!(!first.load(std::sync::atomic::Ordering::SeqCst));
        let emitted = emitted.into_inner();
        assert_eq!(emitted.len(), 376 - 1, "every path but the saved one");
        assert!(!emitted.contains(&victim));
        let disk = stat(v.path(), &victim).unwrap();
        let s = idx.stamp(&victim).unwrap().unwrap();
        assert_eq!((s.size, s.mtime_ns), (disk.size, disk.mtime_ns));
        let mut found = Vec::new();
        srch.search("brand", 10, |h| {
            found.push(h.path);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert_eq!(found, vec![victim.clone()]);
        let mut stale = Vec::new();
        srch.search("staleword", 10, |h| {
            stale.push(h.path);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert!(
            stale.is_empty(),
            "no stale text (victim {victim}, found {stale:?})"
        );
        assert_eq!(idx.meta(SEARCH_DIRTY).unwrap().as_deref(), Some("0"));
    }

    #[test]
    fn what_others_save_during_a_yielding_reconcile_is_searchable_after_the_next_chunk() {
        let (v, _c, idx, srch) = setup();
        for i in 0..375 {
            write(v.path(), &format!("n/{i:04}.md"), b"plain");
        }
        let resolver = RwLock::new(LinkResolver::new());
        let touched = Mutex::new(Some(Touched::default()));
        let chunks = std::sync::atomic::AtomicUsize::new(0);
        let found_early = std::sync::atomic::AtomicBool::new(false);
        let progress = |done, total| {
            match chunks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                0 => {
                    // Another operation saves a note (the lock is ours).
                    write(v.path(), "n/0000.md", b"saved meanwhile");
                    touched.lock().as_mut().unwrap().insert("n/0000.md");
                    let scoped = Scope::Paths(&["n/0000.md".to_string()][..]);
                    let none = |_, _| ControlFlow::Continue(());
                    reconcile(v.path(), &idx, &srch, &resolver, scoped, &none, None).unwrap();
                }
                1 if done < total => {
                    let mut hits = 0;
                    srch.search("saved meanwhile", 10, |_| {
                        hits += 1;
                        ControlFlow::Continue(())
                    })
                    .unwrap();
                    found_early.store(hits > 0, std::sync::atomic::Ordering::SeqCst);
                }
                _ => {}
            }
            ControlFlow::Continue(())
        };
        let y = Yield {
            lock: &Mutex::new(()),
            contended: &|| false,
            touched: &touched,
            emit: &|_, _| Ok(()),
            listed: &|_| {},
        };
        reconcile(
            v.path(),
            &idx,
            &srch,
            &resolver,
            Scope::All,
            &progress,
            Some(&y),
        )
        .unwrap();
        assert!(chunks.into_inner() >= 3);
        assert!(found_early.into_inner(), "not searchable until the end");
    }

    #[test]
    fn notes_saved_before_a_fresh_index_filled_the_resolver_get_their_links() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "Target.md", b"t");
        write(v.path(), "Early.md", b"see [[Target]]");
        let resolver = RwLock::new(LinkResolver::new());
        // Saved while the scan ran: the resolver didn't know Target yet.
        let early = ["Early.md".to_string()];
        let none = |_, _| ControlFlow::Continue(());
        reconcile(
            v.path(),
            &idx,
            &srch,
            &resolver,
            Scope::Paths(&early),
            &none,
            None,
        )
        .unwrap();
        assert_eq!(idx.outgoing("Early.md").unwrap()[0].target_path, None);
        let mut t = Touched::default();
        t.insert(&early[0]);
        let touched = Mutex::new(Some(t));
        let y = Yield {
            lock: &Mutex::new(()),
            contended: &|| false,
            touched: &touched,
            emit: &|_, _| Ok(()),
            listed: &|_| {},
        };
        reconcile(
            v.path(),
            &idx,
            &srch,
            &resolver,
            Scope::All,
            &none,
            Some(&y),
        )
        .unwrap();
        assert_eq!(
            idx.outgoing("Early.md").unwrap()[0].target_path.as_deref(),
            Some("Target.md")
        );
    }

    #[test]
    fn a_scoped_sync_of_a_moved_placeholder_folder_keeps_its_children() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "G/a.md", b"hello");
        // As a first index leaves a folder whose chunk is not written yet,
        // after `Vault::rename` moved its rows (F -> G).
        idx.write(|tx| {
            tx.upsert_file("G", FileKind::Folder, 0, PLACEHOLDER, None)?;
            tx.upsert_file("G/a.md", FileKind::Note, 5, PLACEHOLDER, None)?;
            Ok(())
        })
        .unwrap();
        let c = scoped(v.path(), &idx, &srch, &["G".to_string()]).unwrap();
        assert!(idx.stamp("G").unwrap().is_some(), "folder row kept");
        assert!(idx.stamp("G/a.md").unwrap().is_some(), "child row kept");
        assert_ne!(idx.stamp("G").unwrap().unwrap().mtime_ns, PLACEHOLDER);
        let mut added: Vec<_> = c.added.iter().map(|(p, _)| p.as_str()).collect();
        added.sort();
        assert_eq!(added, vec!["G", "G/a.md"]);
    }

    #[test]
    fn touched_covers_paths_under_it_ignoring_case() {
        let mut t = Touched::default();
        assert!(!t.covers("a.md"));
        t.insert("Notes/Sub");
        t.insert("notes/sub");
        t.insert("x.md");
        assert!(t.covers("notes/SUB") && t.covers("Notes/Sub/deep/n.md"));
        assert!(t.covers("X.md"));
        assert!(!t.covers("Notes") && !t.covers("Notes/Subway.md") && !t.covers("x.md.bak"));
        assert!(!t.covers_all());
        t.insert("");
        assert!(t.covers_all() && t.covers("anything/at/all.md"));
        assert_eq!(t.into_paths(), vec!["", "Notes/Sub", "notes/sub", "x.md"]);
    }

    #[test]
    fn touched_lookups_do_not_slow_with_how_much_was_touched() {
        let probes: Vec<String> = (0..20_000)
            .map(|i| format!("f{}/n{i}.md", i % 50))
            .collect();
        let time = |n: usize| {
            let mut t = Touched::default();
            for i in 0..n {
                t.insert(&format!("other{i}/note {i}.md"));
            }
            let start = std::time::Instant::now();
            let hits = probes.iter().filter(|p| t.covers(p)).count();
            assert_eq!(hits, 0);
            start.elapsed()
        };
        // Best of three of each, interleaved: the machine is often busy.
        let (mut few, mut many) = (std::time::Duration::MAX, std::time::Duration::MAX);
        for _ in 0..3 {
            few = few.min(time(10));
            many = many.min(time(5_000));
        }
        assert!(
            many < few * 20,
            "10 touched: {few:?}, 5000 touched: {many:?}"
        );
    }

    #[test]
    fn break_after_the_last_chunk_still_completes() {
        let (v, _c, idx, srch) = setup();
        for i in 0..10 {
            write(v.path(), &format!("n/{i}.md"), b"x");
        }
        let r = reconcile(
            v.path(),
            &idx,
            &srch,
            &RwLock::new(LinkResolver::new()),
            Scope::All,
            &|_, _| ControlFlow::Break(()),
            None,
        );
        assert_eq!(
            r.unwrap().added.len(),
            11,
            "all work was done; nothing to cancel"
        );
        assert_eq!(idx.meta(SEARCH_DIRTY).unwrap().as_deref(), Some("0"));
    }

    #[test]
    fn full_then_incremental() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "a/one.md", b"[[two]]");
        write(v.path(), "two.md", b"hi");
        write(v.path(), "img.png", b"\x89PNG");
        let c = full(v.path(), &idx, &srch).unwrap();
        assert_eq!(c.added.len(), 4);
        assert!(c.modified.is_empty() && c.removed.is_empty());

        let again = full(v.path(), &idx, &srch).unwrap();
        assert!(again.is_empty(), "nothing changed: {again:?}");

        write(v.path(), "two.md", b"changed");
        fs::remove_file(v.path().join("img.png")).unwrap();
        let c = full(v.path(), &idx, &srch).unwrap();
        assert_eq!(c.modified.len(), 1);
        assert_eq!(c.modified[0].0, "two.md");
        assert_eq!(c.removed, vec!["img.png".to_string()]);
    }

    #[test]
    fn touch_without_content_change_is_not_modified() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "n.md", b"same");
        full(v.path(), &idx, &srch).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        fs::File::options()
            .write(true)
            .open(v.path().join("n.md"))
            .and_then(|f| f.set_modified(later))
            .unwrap();
        let c = full(v.path(), &idx, &srch).unwrap();
        assert!(c.is_empty());
        let s = idx.stamp("n.md").unwrap().unwrap();
        assert_eq!(
            s.mtime_ns,
            stat(v.path(), "n.md").unwrap().mtime_ns,
            "stamp refreshed"
        );
    }

    #[cfg(target_os = "macos")]
    fn hits(srch: &SearchIndex, q: &str) -> Vec<String> {
        let mut found = Vec::new();
        srch.search(q, 10, |h| {
            found.push(h.path);
            ControlFlow::Continue(())
        })
        .unwrap();
        found
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn files_in_the_cloud_are_listed_unread_and_read_once_downloaded() {
        let (v, _c, idx, srch) = setup();
        // One resolver throughout, as a vault keeps, so links to notes
        // indexed before resolve.
        let resolver = RwLock::new(LinkResolver::new());
        let full = |root: &Path, idx: &Index, srch: &SearchIndex| {
            let none = |_, _| ControlFlow::Continue(());
            reconcile(root, idx, srch, &resolver, Scope::All, &none, None)
        };
        write(v.path(), "away.md", b"faraway [[here]]");
        write(v.path(), "here.md", b"nearby");
        write(v.path(), "pic.png", b"\x89PNG");
        paths::set_dataless(&v.path().join("away.md"), true);
        paths::set_dataless(&v.path().join("pic.png"), true);
        let c = full(v.path(), &idx, &srch).unwrap();
        assert_eq!(c.added.len(), 3);
        let s = idx.stamp("away.md").unwrap().unwrap();
        assert_eq!(
            (s.kind, s.mtime_ns, s.hash),
            (FileKind::Note, DATALESS, None)
        );
        assert!(hits(&srch, "faraway").is_empty());
        assert!(idx.outgoing("away.md").unwrap().is_empty());
        let again = full(v.path(), &idx, &srch).unwrap();
        assert!(again.is_empty(), "still in the cloud: {again:?}");

        // Downloading leaves the size and date as they were.
        paths::set_dataless(&v.path().join("away.md"), false);
        paths::set_dataless(&v.path().join("pic.png"), false);
        let c = full(v.path(), &idx, &srch).unwrap();
        let mut modified: Vec<_> = c.modified.iter().map(|(p, _)| p.as_str()).collect();
        modified.sort();
        assert_eq!(modified, vec!["away.md", "pic.png"]);
        assert_eq!(hits(&srch, "faraway"), vec!["away.md"]);
        assert_eq!(
            idx.outgoing("away.md").unwrap()[0].target_path.as_deref(),
            Some("here.md")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_note_evicted_to_the_cloud_keeps_what_was_indexed() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "n.md", b"kept words");
        full(v.path(), &idx, &srch).unwrap();
        let hash = idx.stamp("n.md").unwrap().unwrap().hash;
        let n = ["n.md".to_string()];
        paths::set_dataless(&v.path().join("n.md"), true);
        assert!(scoped(v.path(), &idx, &srch, &n).unwrap().is_empty());
        let s = idx.stamp("n.md").unwrap().unwrap();
        assert_eq!((s.mtime_ns, s.hash), (DATALESS, hash));
        assert_eq!(hits(&srch, "kept"), vec!["n.md"]);

        paths::set_dataless(&v.path().join("n.md"), false);
        assert!(scoped(v.path(), &idx, &srch, &n).unwrap().is_empty());
        let s = idx.stamp("n.md").unwrap().unwrap();
        assert_eq!(s.mtime_ns, stat(v.path(), "n.md").unwrap().mtime_ns);
        assert_eq!(hits(&srch, "kept"), vec!["n.md"]);
    }

    #[test]
    fn non_utf8_note_is_indexed_as_attachment() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "bad.md", &[0xff, 0xfe, 0x00]);
        full(v.path(), &idx, &srch).unwrap();
        assert_eq!(
            idx.stamp("bad.md").unwrap().unwrap().kind,
            FileKind::Attachment
        );
    }

    #[test]
    fn scoped_reconcile_handles_folder_delete_and_kind_switch() {
        let (v, _c, idx, srch) = setup();
        write(v.path(), "f/a.md", b"a");
        write(v.path(), "f/b.md", b"b");
        write(v.path(), "x", b"file");
        full(v.path(), &idx, &srch).unwrap();

        fs::remove_dir_all(v.path().join("f")).unwrap();
        let c = scoped(v.path(), &idx, &srch, &["f".into()]).unwrap();
        assert_eq!(c.removed, vec!["f", "f/a.md", "f/b.md"]);

        fs::remove_file(v.path().join("x")).unwrap();
        write(v.path(), "x/inner.md", b"i");
        let c = scoped(v.path(), &idx, &srch, &["x".into()]).unwrap();
        assert_eq!(c.removed, vec!["x"]);
        let mut added: Vec<_> = c.added.iter().map(|(p, _)| p.as_str()).collect();
        added.sort();
        assert_eq!(added, vec!["x", "x/inner.md"]);
    }

    #[test]
    fn progress_reports_total() {
        let (v, _c, idx, srch) = setup();
        for i in 0..138 {
            write(v.path(), &format!("n{i}.md"), b"x");
        }
        let calls = std::sync::Mutex::new(Vec::new());
        reconcile(
            v.path(),
            &idx,
            &srch,
            &RwLock::new(LinkResolver::new()),
            Scope::All,
            &|d, t| {
                calls.lock().unwrap().push((d, t));
                ControlFlow::Continue(())
            },
            None,
        )
        .unwrap();
        let calls = calls.into_inner().unwrap();
        assert!(calls.iter().all(|&(_, t)| t == 138), "{calls:?}");
        assert_eq!(*calls.last().unwrap(), (138, 138));
    }
}
