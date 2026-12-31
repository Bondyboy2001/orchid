//! `Vault`: the public facade that shells (Tauri, CLI, Swift) talk to.

mod ops;
mod refs;
mod replace;
mod trash;
mod watch;

use std::collections::HashMap;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use crossbeam_channel::{Receiver, RecvTimeoutError};
use parking_lot::{Condvar, Mutex, RwLock};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

pub use ops::{
    FileReplaced, IfExists, Imported, MergeWriteOutcome, RenameReport, WriteOutcome,
    write_under_root,
};
pub use replace::{ReplaceReport, Replaced};
pub use trash::Trashed;

use crate::error::{io_err, missing_or_io};
use crate::events::{Bus, NoteObserver, Origin, VaultEvent};
use crate::fuzzy::{FuzzyIndex, SwitchMatch};
pub use crate::index::DeadLink;
use crate::index::{FileRow, HeadingMatch, Index, OutgoingLink, SEARCH_DIRTY};
use crate::links::{self, LinkResolver};
pub use crate::paths::TreeEntry;
use crate::paths::{self, FileKind};
use crate::search::{HitLine, PdfStamp, SearchHit, SearchIndex, TagCount};
use crate::sync::{self, Changes, Scope};
use crate::{Error, Result};

/// Folder -> its entries, folded name -> (name on disk, whether it's a link).
pub(crate) type DirCache = HashMap<String, HashMap<String, (String, bool)>>;

/// Whether a path in a hidden folder may be one of the user's files: not a
/// dot-file, nor in a folder Orchid or version control keeps.
fn is_hidden_user_file(rel: &str) -> bool {
    !paths::file_name(rel).starts_with('.') && !rel.split('/').any(paths::is_reserved)
}

/// Above this many changed files a change is bulk: the fuzzy index is rebuilt
/// rather than updated entry by entry, and after the first index SQLite's
/// caches are trimmed. Scaled with `sync::CHUNK` in tests, so their smaller
/// vaults take the bulk paths too.
const BULK_CHANGES: usize = if cfg!(test) { 500 / 8 } else { 500 };

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteMode {
    /// Move to the vault's trash, `.orchid/trash` (default).
    Trash,
    /// Remove permanently (tests, tools).
    Permanent,
}

/// See [`Vault::stale_pdfs`].
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StalePdfs {
    /// PDFs to read (again), and the file as it is now.
    pub read: Vec<(String, PdfStamp)>,
    /// PDFs whose text is to be forgotten.
    pub gone: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct VaultOptions {
    /// Watch the folder for external changes.
    pub watch: bool,
    /// Reconcile with disk on a background thread (`true`) or before `open` returns.
    pub background: bool,
    pub delete_mode: DeleteMode,
}

impl Default for VaultOptions {
    fn default() -> Self {
        VaultOptions {
            watch: true,
            background: true,
            delete_mode: DeleteMode::Trash,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct NoteContent {
    pub text: String,
    /// blake3 of the bytes on disk, hex. Pass back to `write` as `base_hash`.
    pub hash: String,
}

/// Where a link points: the file, and the subpath after its `#` (`heading`,
/// `^block`, `page=2`; empty if none).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct ResolvedLink {
    pub path: String,
    pub subpath: String,
}

/// Links that lead nowhere and images nothing uses (see `Vault::link_health`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LinkHealth {
    pub dead_links: Vec<DeadLink>,
    /// Images that no note links to or embeds and no file in the vault names.
    pub unused_images: Vec<String>,
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// Verify every prefix of `rel` exists under `root` and is not a symlink.
fn no_symlink_prefixes_under(root: &Path, rel: &str) -> bool {
    let mut end = 0;
    loop {
        let next = rel[end..].find('/').map(|i| end + i).unwrap_or(rel.len());
        match std::fs::symlink_metadata(root.join(&rel[..next])) {
            Ok(meta) if !meta.file_type().is_symlink() => {}
            _ => return false,
        }
        if next == rel.len() {
            return true;
        }
        end = next + 1;
    }
}

/// Resolve `rel` directly under `root` without opening the vault index.
/// Returns `None` if invalid, symlinked, missing, or not a regular file so callers
/// can fall back to `Vault::disk_file`.
pub fn disk_file_under_root(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = paths::validate(rel).ok()?;
    if !no_symlink_prefixes_under(root, &rel) {
        return None;
    }
    let abs = root.join(&rel);
    abs.is_file().then_some(abs)
}

/// Read a UTF-8 file directly under `root` with the same validation and hash
/// format as `Vault::read`, without waiting for vault launch to finish.
pub fn read_under_root(root: &Path, rel: &str) -> Option<NoteContent> {
    let abs = disk_file_under_root(root, rel)?;
    let bytes = std::fs::read(&abs).ok()?;
    let hash = hex(&bytes);
    let text = String::from_utf8(bytes).ok()?;
    Some(NoteContent { text, hash })
}

pub(crate) struct Inner {
    pub(crate) root: PathBuf,
    pub(crate) index: Index,
    pub(crate) search: SearchIndex,
    search_dir: PathBuf,
    pub(crate) resolver: RwLock<LinkResolver>,
    pub(crate) fuzzy: RwLock<FuzzyIndex>,
    pub(crate) bus: Bus,
    pub(crate) delete_mode: DeleteMode,
    /// Serializes every index mutation (reconcile, writes, renames). The
    /// first index releases it between chunks (see `sync::Yield`).
    pub(crate) mutate: Mutex<()>,
    /// Operations waiting for `mutate` (see `lock_mutate`).
    waiting: AtomicUsize,
    /// While the first index runs: paths that other operations reconciled
    /// meanwhile, which it then leaves to them.
    touched: Mutex<Option<sync::Touched>>,
    /// True until the first index ends (however it ends).
    first_index: Mutex<bool>,
    first_index_done: Condvar,
    /// True until the resolver and fuzzy index are rebuilt from the tables
    /// (the first thing the first index does; see `Vault::open`).
    memory_ready: Mutex<bool>,
    memory_done: Condvar,
    /// True until the first index has a row for every file (or has ended).
    listing: Mutex<bool>,
    listed: Condvar,
    ready: AtomicBool,
    /// Set when the `Vault` is dropped: a running reconcile stops at its next chunk.
    cancel: AtomicBool,
    /// Told of every note change (see `Vault::observe_notes`).
    observer: RwLock<Option<Arc<dyn NoteObserver>>>,
    removed_images: Mutex<HashMap<String, sync::DiskEntry>>,
    /// The PDFs as this app wrote them (device, inode, size, time), and which
    /// writer (window) did: one that isn't that window's was last written by
    /// something else (see `replace_file_from`).
    written_pdfs: Mutex<HashMap<(u64, u64, u64, i64), String>>,
    /// What each writer last added to each PDF, by its path: what it has
    /// erased since is told from what others added.
    last_writes: Mutex<HashMap<(String, String), crate::pdf_merge::LastWrite>>,
    /// Highest trash entry timestamp (ms) created so far, avoiding O(N²)
    /// same-millisecond `mkdir` collisions when trashing many attachments.
    last_trash_ms: AtomicU64,
}

/// Roots whose first index panics midway (tests of what happens then).
#[cfg(test)]
pub(crate) static PANIC_IN_FIRST_INDEX: std::sync::Mutex<Vec<PathBuf>> =
    std::sync::Mutex::new(Vec::new());

/// Roots whose first index waits between two chunks until taken out: tests
/// of what runs during it, however fast it goes.
#[cfg(test)]
pub(crate) static HOLD_FIRST_INDEX: std::sync::Mutex<Vec<PathBuf>> =
    std::sync::Mutex::new(Vec::new());

/// Ends the first index however `initial_reconcile` exits (done, failed,
/// cancelled or panicked): stops collecting touched paths and wakes those
/// waiting for it.
struct FirstIndexEnd<'a>(&'a Inner);

impl Drop for FirstIndexEnd<'_> {
    fn drop(&mut self) {
        *self.0.touched.lock() = None;
        self.0.end_listing();
        *self.0.first_index.lock() = false;
        self.0.first_index_done.notify_all();
    }
}

/// Ends the wait on the resolver/fuzzy rebuild however `initial_reconcile`
/// exits, so no operation waits on a vault whose open thread is gone.
struct MemoryBuilt<'a>(&'a Inner);

impl Drop for MemoryBuilt<'_> {
    fn drop(&mut self) {
        *self.0.memory_ready.lock() = true;
        self.0.memory_done.notify_all();
    }
}

impl Inner {
    /// Rebuild the resolver and fuzzy index from an already-loaded `stamps` map,
    /// avoiding a redundant full `files` table scan and sort during warm open.
    fn rebuild_memory_from_stamps(
        &self,
        stamps: &HashMap<String, crate::index::Stamp>,
    ) -> Result<()> {
        let paths: Vec<&str> = stamps
            .iter()
            .filter(|(_, s)| s.kind != FileKind::Folder)
            .map(|(p, _)| p.as_str())
            .collect();
        let ((), fuzzy_res) = rayon::join(
            || {
                let mut resolver = LinkResolver::with_capacity(paths.len());
                for p in &paths {
                    resolver.insert(p);
                }
                *self.resolver.write() = resolver;
            },
            || {
                let aliases: HashMap<String, Vec<String>> =
                    self.index.aliases()?.into_iter().collect();
                *self.fuzzy.write() = FuzzyIndex::from_paths(&paths, &aliases);
                Ok(())
            },
        );
        fuzzy_res
    }

    fn rebuild_fuzzy(&self) -> Result<()> {
        self.rebuild_fuzzy_from(&self.index.files()?)
    }

    fn rebuild_fuzzy_from(&self, files: &[FileRow]) -> Result<()> {
        let aliases: HashMap<String, Vec<String>> = self.index.aliases()?.into_iter().collect();
        *self.fuzzy.write() = FuzzyIndex::from_files(files, &aliases);
        Ok(())
    }

    fn refresh_fuzzy(&self, path: &str) -> Result<()> {
        let aliases = self.index.aliases_of(path)?;
        if !self.fuzzy.read().aliases_match(path, &aliases) {
            self.fuzzy.write().sync_file(path, &aliases);
        }
        Ok(())
    }

    /// Update the fuzzy index for `c` and emit events. (The resolver and
    /// link targets were already updated by `sync::reconcile`.)
    pub(crate) fn apply(&self, c: &Changes, origin: Origin) -> Result<()> {
        if c.len() > BULK_CHANGES {
            self.rebuild_fuzzy()?;
        } else {
            self.update_fuzzy(c)?;
        }
        self.emit_changes(c, origin);
        Ok(())
    }

    fn update_fuzzy(&self, c: &Changes) -> Result<()> {
        let changed: Vec<String> = c
            .added
            .iter()
            .filter(|(_, k)| *k != FileKind::Folder)
            .map(|(p, _)| p.clone())
            .chain(c.modified.iter().map(|(p, _)| p.clone()))
            .collect();
        if changed.is_empty() {
            if !c.removed.is_empty() {
                let removed: Vec<&str> = c.removed.iter().map(String::as_str).collect();
                self.fuzzy.write().remove_many(&removed);
            }
            return Ok(());
        }
        if changed.len() == 1 && c.removed.is_empty() {
            return self.refresh_fuzzy(&changed[0]);
        }
        let aliases = self.index.aliases_of_many(&changed)?;
        let stale: Vec<usize> = {
            let fuzzy = self.fuzzy.read();
            changed
                .iter()
                .zip(&aliases)
                .enumerate()
                .filter(|(_, (p, a))| !fuzzy.aliases_match(p, a))
                .map(|(i, _)| i)
                .collect()
        };
        if !c.removed.is_empty() || !stale.is_empty() {
            let mut to_remove: Vec<&str> = Vec::with_capacity(c.removed.len() + stale.len());
            to_remove.extend(c.removed.iter().map(String::as_str));
            to_remove.extend(stale.iter().map(|&i| changed[i].as_str()));
            let mut fuzzy = self.fuzzy.write();
            fuzzy.remove_many(&to_remove);
            for i in stale {
                fuzzy.insert(&changed[i], &aliases[i]);
            }
        }
        Ok(())
    }

    /// The files `o` keeps.
    fn kept_by(&self, o: &dyn NoteObserver) -> Result<Vec<String>> {
        Ok(self
            .index
            .files()?
            .into_iter()
            .filter(|f| f.kind != FileKind::Folder && o.keeps(&f.path))
            .map(|f| f.path)
            .collect())
    }

    fn observer(&self) -> Option<Arc<dyn NoteObserver>> {
        self.observer.read().clone()
    }

    /// Tell the observer what the note at `path` held before this vault
    /// changes it (`bytes`, as read from disk).
    pub(crate) fn note_before(&self, path: &str, bytes: &[u8]) {
        if let Some(o) = self.observer()
            && o.keeps(path)
            && let Ok(text) = std::str::from_utf8(bytes)
        {
            o.before(path, text);
        }
    }

    pub(crate) fn note_moved(&self, from: &str, to: &str) {
        if let Some(o) = self.observer() {
            o.moved(from, to);
        }
    }

    fn emit_changes(&self, c: &Changes, origin: Origin) {
        if let Some(o) = self.observer() {
            let notes = c
                .added
                .iter()
                .filter(|(_, k)| *k != FileKind::Folder)
                .map(|(p, _)| p)
                .chain(c.modified.iter().map(|(p, _)| p))
                .filter(|p| o.keeps(p));
            for p in &c.removed {
                o.removed(p);
            }
            for p in notes {
                if let Some(text) = c.note_texts.get(p) {
                    o.changed(p, text, origin);
                    continue;
                }
                let abs = self.root.join(p);
                // In the cloud: told once it has downloaded, as changed.
                if std::fs::symlink_metadata(&abs).is_ok_and(|m| paths::is_dataless(&m)) {
                    continue;
                }
                if let Ok(text) = std::fs::read_to_string(abs) {
                    o.changed(p, &text, origin);
                }
            }
        }
        for p in &c.removed {
            self.bus.emit(VaultEvent::Removed { path: p.clone() });
        }
        for (p, kind) in &c.added {
            self.bus.emit(VaultEvent::Added {
                path: p.clone(),
                kind: *kind,
            });
        }
        for (p, h) in &c.modified {
            self.bus.emit(VaultEvent::Modified {
                path: p.clone(),
                hash: blake3::Hash::from(*h).to_hex().to_string(),
                origin,
            });
        }
    }

    fn progress(&self, done: usize, total: usize) -> ControlFlow<()> {
        if total > BULK_CHANGES {
            self.bus.emit(VaultEvent::IndexProgress { done, total });
        }
        if self.cancel.load(Ordering::SeqCst) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }

    /// The search commit `SearchIndex::commit_soon` left for later; the
    /// store and the search index then agree again, so the flag is cleared
    /// without blocking `mutate`.
    fn commit_deferred(&self) {
        let Some(epoch) = self.index.dirty_generation() else {
            let _ = self.search.commit();
            return;
        };
        if self.search.commit().is_ok() {
            let _ = self
                .index
                .clear_search_dirty_if_gen(epoch, || self.search.has_pending());
        }
    }

    /// Take `mutate` for an operation. While it waits, a running first index
    /// cuts its current batch short and lets it in.
    pub(crate) fn lock_mutate(&self) -> parking_lot::MutexGuard<'_, ()> {
        self.wait_for_memory();
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let guard = self.mutate.lock();
        self.waiting.fetch_sub(1, Ordering::SeqCst);
        guard
    }

    /// Tell a running first index that `paths` (and anything under them;
    /// `""` = everything) are now reconciled by someone else.
    pub(crate) fn note_touched<'a>(&self, paths: impl IntoIterator<Item = &'a str>) {
        if let Some(t) = self.touched.lock().as_mut() {
            for p in paths {
                t.insert(p);
            }
        }
    }

    /// Block until the first index has ended. For operations that would
    /// redo it (a full rescan). Call without holding `mutate`.
    pub(crate) fn wait_for_first_index(&self) {
        let mut running = self.first_index.lock();
        while *running {
            self.first_index_done.wait(&mut running);
        }
    }

    /// Block until the resolver and fuzzy index are rebuilt: operations
    /// that resolve links or match names wait for the open thread's rebuild
    /// rather than use them empty. Cheap once set.
    pub(crate) fn wait_for_memory(&self) {
        let mut ready = self.memory_ready.lock();
        while !*ready {
            self.memory_done.wait(&mut ready);
        }
    }

    /// Block until the first index has a row for every file on disk, so
    /// every note can be found through the index (if not yet read). Call
    /// without holding `mutate`.
    pub(crate) fn wait_for_listing(&self) {
        let mut listing = self.listing.lock();
        while *listing {
            self.listed.wait(&mut listing);
        }
    }

    fn end_listing(&self) {
        *self.listing.lock() = false;
        self.listed.notify_all();
    }

    /// Reconcile `scope` with disk and apply the result. Caller holds `mutate`.
    pub(crate) fn sync(&self, scope: Scope, origin: Origin) -> Result<Changes> {
        match &scope {
            Scope::All => self.note_touched([""]),
            Scope::Paths(list) => self.note_touched(list.iter().map(String::as_str)),
        }
        let c = sync::reconcile(
            &self.root,
            &self.index,
            &self.search,
            &self.resolver,
            scope,
            &|done, total| self.progress(done, total),
            None,
        )?;
        self.apply(&c, origin)?;
        Ok(c)
    }

    /// Reconcile the whole vault with disk, once the first index has ended.
    /// Call without holding `mutate`.
    pub(crate) fn rescan(&self) -> Result<()> {
        self.wait_for_first_index();
        let _g = self.lock_mutate();
        self.sync(Scope::All, Origin::External)?;
        Ok(())
    }

    /// Index `path` if it was left unread for being in the cloud: reading it
    /// has just downloaded it, which FSEvents may not tell of. On a thread
    /// of its own, so the read doesn't wait for `mutate`.
    fn index_downloaded(self: &Arc<Self>, path: &str) {
        if !self
            .index
            .stamp(path)
            .is_ok_and(|s| s.is_some_and(|s| s.mtime_ns == sync::DATALESS))
        {
            return;
        }
        let (inner, path) = (Arc::downgrade(self), path.to_string());
        std::thread::spawn(move || {
            let Some(inner) = inner.upgrade() else { return };
            let _g = inner.lock_mutate();
            if let Err(e) = inner.sync(Scope::Paths(&[path]), Origin::External) {
                inner.bus.emit(VaultEvent::Error {
                    message: e.to_string(),
                });
            }
        });
    }

    /// Resolve a path to its indexed `file_id` for read-only index queries,
    /// avoiding disk `symlink_metadata` syscalls and a duplicate `has_file`
    /// SQLite lookup when the exact spelling is already indexed.
    pub(crate) fn indexed_file_id(&self, rel: &str) -> Result<Option<i64>> {
        let rel = paths::validate(rel)?;
        if paths::is_ignored(&rel) {
            return Err(Error::InvalidPath(rel));
        }
        if let Some(id) = self.index.file_id(&rel)? {
            return Ok(Some(id));
        }
        let disk = self.disk_path(&rel, false)?;
        self.index.file_id(&disk)
    }

    /// Map an API path to the spelling on disk, refusing dot-paths and paths
    /// that pass through a symlink (both could reach outside the visible
    /// vault). Existing components match case- and Unicode-form-insensitively,
    /// like APFS; with `keep_last`, the final component is kept as given
    /// (a create or rename target).
    pub(crate) fn disk_path(&self, rel: &str, keep_last: bool) -> Result<String> {
        self.disk_path_inner(rel, keep_last, false)
    }

    /// Like `disk_path`, allowing hidden (dot-prefixed) components while still
    /// rejecting symlinks and paths outside the vault.
    pub(crate) fn disk_path_any(&self, rel: &str) -> Result<String> {
        self.disk_path_inner(rel, false, true)
    }

    /// Verify every prefix of `rel` exists on disk and is not a symlink.
    pub(super) fn no_symlink_prefixes(&self, rel: &str) -> bool {
        no_symlink_prefixes_under(&self.root, rel)
    }

    /// Load `dir`'s entries (`folded_name -> (disk_name, is_symlink)`) once.
    fn read_dir_folded(&self, rel_dir: &str) -> HashMap<String, (String, bool)> {
        let mut map = HashMap::new();
        let Ok(rd) = std::fs::read_dir(self.root.join(rel_dir)) else {
            return map;
        };
        for entry in rd.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let is_symlink = entry.file_type().map(|t| t.is_symlink()).unwrap_or(true);
            map.insert(paths::fold(&name), (name, is_symlink));
        }
        map
    }

    /// Like `trash_path(rel, false)`, caching `read_dir` listings per folder so
    /// resolving hundreds of unindexed files in the same `.attachments/<book>/`
    /// directory scans the directory once instead of O(N²).
    pub(super) fn trash_path_cached(&self, rel: &str, dir_cache: &mut DirCache) -> Result<String> {
        let rel = paths::validate(rel)?;
        let ignored = paths::is_ignored(&rel);
        let path = if !ignored && self.index.has_file(&rel)? && self.no_symlink_prefixes(&rel) {
            rel
        } else {
            let mut acc = String::new();
            for comp in rel.split('/') {
                let entries = dir_cache
                    .entry(acc.clone())
                    .or_insert_with(|| self.read_dir_folded(&acc));
                let Some((name, is_symlink)) = entries.get(&paths::fold(comp)) else {
                    return Err(Error::NotFound(rel));
                };
                if *is_symlink {
                    return Err(Error::InvalidPath(rel));
                }
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(name);
            }
            acc
        };
        if ignored && (!is_hidden_user_file(&path) || !self.root.join(&path).is_file()) {
            return Err(Error::InvalidPath(path));
        }
        Ok(path)
    }

    /// The path on disk of what's to be deleted (or, `restoring`, put back):
    /// anything in the vault, hidden or not, but what Orchid or version
    /// control keeps.
    pub(super) fn trash_path(&self, rel: &str, restoring: bool) -> Result<String> {
        if !paths::is_ignored(rel) {
            return self.disk_path(rel, restoring);
        }
        let path = self.disk_path_inner(rel, restoring, true)?;
        if path.split('/').any(paths::is_reserved) {
            return Err(Error::InvalidPath(path));
        }
        Ok(path)
    }

    fn disk_path_inner(&self, rel: &str, keep_last: bool, allow_hidden: bool) -> Result<String> {
        let rel = paths::validate(rel)?;
        if !allow_hidden && paths::is_ignored(&rel) {
            return Err(Error::InvalidPath(rel));
        }
        // Fast path: when the exact path is already indexed, its components
        // already carry their on-disk casing. Only check each prefix once for
        // symlinks and existence (skipping per-component SQLite + read_dir).
        if !keep_last && self.index.has_file(&rel)? {
            let mut ok = true;
            let mut end = 0;
            loop {
                let next = rel[end..].find('/').map(|i| end + i).unwrap_or(rel.len());
                match std::fs::symlink_metadata(self.root.join(&rel[..next])) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        return Err(Error::InvalidPath(rel));
                    }
                    Ok(_) => {}
                    Err(_) => {
                        ok = false;
                        break;
                    }
                }
                if next == rel.len() {
                    break;
                }
                end = next + 1;
            }
            if ok {
                return Ok(rel);
            }
        }
        let parts: Vec<&str> = rel.split('/').collect();
        let mut acc = String::new();
        let mut exists = true;
        for (i, comp) in parts.iter().enumerate() {
            let last = i + 1 == parts.len();
            let found = if exists && !(last && keep_last) {
                self.disk_name(&acc, comp)?
            } else {
                None
            };
            if !acc.is_empty() {
                acc.push('/');
            }
            let checked_symlink = match found {
                Some((name, is_symlink)) => {
                    if is_symlink {
                        return Err(Error::InvalidPath(rel));
                    }
                    acc.push_str(&name);
                    true
                }
                None => {
                    exists = exists && last && keep_last;
                    acc.push_str(&comp.nfc().collect::<String>());
                    false
                }
            };
            if !checked_symlink
                && let Ok(meta) = std::fs::symlink_metadata(self.root.join(&acc))
                && meta.file_type().is_symlink()
            {
                return Err(Error::InvalidPath(rel));
            }
        }
        Ok(acc)
    }

    /// The on-disk name of `comp` inside folder `dir` (vault-relative), if it exists,
    /// along with whether it is a symlink.
    fn disk_name(&self, dir: &str, comp: &str) -> Result<Option<(String, bool)>> {
        let parent = self.root.join(dir);
        let Ok(meta) = std::fs::symlink_metadata(parent.join(comp)) else {
            return Ok(None);
        };
        let is_symlink = meta.file_type().is_symlink();
        let candidate = if dir.is_empty() {
            comp.to_string()
        } else {
            format!("{dir}/{comp}")
        };
        if self.index.has_file(&candidate)? {
            return Ok(Some((comp.to_string(), is_symlink)));
        }
        let want = paths::fold(comp);
        let entries = std::fs::read_dir(&parent).map_err(io_err(&parent))?;
        Ok(entries
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .find(|name| paths::fold(name) == want)
            .or_else(|| Some(comp.to_string()))
            .map(|name| (name, is_symlink)))
    }

    /// The first reconcile after open. It releases `mutate` between chunks,
    /// so saves, creates, deletes and renames go ahead while it runs;
    /// whatever they touch, it leaves to them.
    fn initial_reconcile(&self) -> Result<()> {
        // Operations that run during the first index are captured by the
        // scan itself if they finish before it starts, and otherwise record
        // in `touched` — so it must exist before the scan does.
        *self.touched.lock() = Some(sync::Touched::default());
        // The disk scan and the resolver/fuzzy rebuild are independent —
        // one walks the filesystem, the other reads only the index — and
        // each is the next step's first wait, so they run together.
        // Operations wait on the rebuild here, as `open` returns before it.
        let (disk, stamps, rebuilt) = std::thread::scope(|s| {
            let scan = s.spawn(|| sync::scan(&self.root, ""));
            let (stamps, rebuilt) = {
                // Scoped: the wait ends as the rebuild ends, not when the
                // whole first index does — saves and renames must not wait
                // for that.
                let _built = MemoryBuilt(self);
                match self.index.stamps() {
                    Ok(stamps) => {
                        let res = self.rebuild_memory_from_stamps(&stamps);
                        (Ok(stamps), res)
                    }
                    Err(e) => (Err(e), Ok(())),
                }
            };
            let disk = scan.join().expect("disk scan panicked");
            (disk, stamps, rebuilt)
        });
        rebuilt?;
        let disk = disk?;
        let stamps = stamps?;
        let _end = FirstIndexEnd(self);
        let bulk = AtomicBool::new(false);
        let emit = |c: &Changes, total: usize| {
            #[cfg(test)]
            if PANIC_IN_FIRST_INDEX.lock().unwrap().contains(&self.root) {
                panic!("first index panics (test)");
            }
            // A bulk change rebuilds the fuzzy index once at the end instead.
            if total > BULK_CHANGES {
                bulk.store(true, Ordering::SeqCst);
            } else {
                self.update_fuzzy(c)?;
            }
            self.emit_changes(c, Origin::External);
            Ok(())
        };
        let result = sync::reconcile_all_prescanned(
            &self.root,
            &self.index,
            &self.search,
            &self.resolver,
            disk,
            stamps,
            &|done, total| self.progress(done, total),
            Some(&sync::Yield {
                lock: &self.mutate,
                contended: &|| self.waiting.load(Ordering::SeqCst) > 0,
                touched: &self.touched,
                emit: &emit,
                listed: &|total| {
                    // A bulk change fills the fuzzy index at the end; until
                    // then, seed it with every listed file so the quick
                    // switcher and `[[` find names during a first index.
                    // Only a head start: failing it doesn't stop the index.
                    if total > BULK_CHANGES
                        && let Err(e) = self.rebuild_fuzzy()
                    {
                        self.bus.emit(VaultEvent::Error {
                            message: e.to_string(),
                        });
                    }
                    self.end_listing();
                },
            }),
        );
        (|| {
            let mut g = self.mutate.lock();
            let changes = result?;
            if bulk.load(Ordering::SeqCst) {
                self.rebuild_fuzzy()?;
                // Let a waiting operation in before the last step.
                parking_lot::MutexGuard::bump(&mut g);
            }
            let touched = self.touched.lock().take().unwrap_or_default();
            // Reconcile what others touched once more: a file moved before
            // its chunk was written still has a placeholder row, say. (After
            // a full rescan, `""`, there is nothing left to catch up.)
            if !touched.covers_all() {
                let list = touched.into_paths();
                if !list.is_empty() {
                    self.sync(Scope::Paths(&list), Origin::External)?;
                }
            }
            if changes.len() > BULK_CHANGES {
                self.index.shrink_memory()?;
            }
            let kept = {
                let observer = self.observer.read();
                match observer.as_ref() {
                    Some(o) => Some(self.kept_by(o.as_ref())?),
                    None => None,
                }
            };
            {
                // Under the observer's lock, as `observe_notes` checks
                // `ready`: told once, and before any change after it.
                let observer = self.observer.write();
                self.ready.store(true, Ordering::SeqCst);
                if let (Some(o), Some(kept)) = (observer.as_ref(), kept) {
                    o.ready(kept);
                }
            }
            self.bus.emit(VaultEvent::IndexReady);
            Ok(())
        })()
    }
}

/// An open vault. Dropping it stops any running first index (at its next
/// chunk) and waits for it, so the same vault can be reopened immediately.
pub struct Vault {
    inner: Arc<Inner>,
    background: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// Commits the search index once changes pause (see `commit_deferred`).
    committer: Option<std::thread::JoinHandle<()>>,
    _watcher: Option<watch::WatchHandle>,
}

impl Vault {
    /// Open the vault at `root`, keeping its index under `cache_dir`.
    pub fn open(root: &Path, cache_dir: &Path, opts: VaultOptions) -> Result<Vault> {
        let root = root.canonicalize().map_err(io_err(root))?;
        if !root.is_dir() {
            return Err(Error::NotFound(root.display().to_string()));
        }
        let key = blake3::hash(root.to_string_lossy().as_bytes()).to_hex();
        let dir = cache_dir.join("vaults").join(&key[..16]);
        let db = dir.join("index.sqlite");
        let search_dir = dir.join("search");
        let (index_res, search_res) = std::thread::scope(|s| {
            let search = s.spawn(|| SearchIndex::open(&search_dir));
            let index = match Index::open(&db) {
                Ok(opened) => Ok(opened),
                Err(_) => {
                    // The index is only a cache: if it cannot be opened, start over.
                    for suffix in ["", "-wal", "-shm"] {
                        let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
                    }
                    Index::open(&db)
                }
            };
            (index, search.join().expect("search index open panicked"))
        });
        let (index, index_fresh) = index_res?;
        let (search, search_fresh) = search_res?;
        // If either store is new or a crash left them out of step, rebuild both.
        let dirty = index.meta(SEARCH_DIRTY)?.as_deref() == Some("1");
        if index_fresh != search_fresh || dirty {
            index.reset()?;
            search.clear()?;
        }
        let inner = Arc::new(Inner {
            root,
            index,
            search,
            search_dir,
            resolver: RwLock::new(LinkResolver::new()),
            fuzzy: RwLock::new(FuzzyIndex::new()),
            bus: Bus::default(),
            delete_mode: opts.delete_mode,
            mutate: Mutex::new(()),
            waiting: AtomicUsize::new(0),
            touched: Mutex::new(None),
            first_index: Mutex::new(true),
            first_index_done: Condvar::new(),
            memory_ready: Mutex::new(false),
            memory_done: Condvar::new(),
            listing: Mutex::new(true),
            listed: Condvar::new(),
            ready: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            observer: RwLock::new(None),
            removed_images: Mutex::new(HashMap::new()),
            written_pdfs: Mutex::new(HashMap::new()),
            last_writes: Mutex::new(HashMap::new()),
            last_trash_ms: AtomicU64::new(0),
        });
        // The resolver/fuzzy rebuild is the first index's first step, off
        // `open`'s path: the tree and note reads don't need them, and link
        // resolution waits the few milliseconds it takes (see `wait_for_memory`).
        if opts.delete_mode == DeleteMode::Trash {
            let trash = inner.clone();
            std::thread::spawn(move || trash.purge_trash(std::time::SystemTime::now()));
        }
        let committer = start_committer(&inner);
        let watcher = if opts.watch {
            Some(watch::start(inner.clone())?)
        } else {
            None
        };
        let background = if opts.background {
            let bg = inner.clone();
            Some(std::thread::spawn(move || match bg.initial_reconcile() {
                Ok(()) | Err(Error::Cancelled) => {}
                Err(e) => bg.bus.emit(VaultEvent::Error {
                    message: e.to_string(),
                }),
            }))
        } else {
            inner.initial_reconcile()?;
            None
        };
        Ok(Vault {
            inner,
            background: Mutex::new(background),
            committer: Some(committer),
            _watcher: watcher,
        })
    }

    /// Reconcile the whole vault with disk now (e.g. after the shell sees a
    /// watcher `Error` event, or the vault folder comes back).
    pub fn rescan(&self) -> Result<()> {
        self.inner.rescan()
    }

    /// Tell `observer` of every note change from now on (one observer; a
    /// second replaces the first), and when the first index has ended:
    /// now, if it already has.
    pub fn observe_notes(&self, observer: Arc<dyn NoteObserver>) -> Result<()> {
        // Changes wait for the lock to tell it, so none comes before `ready`.
        let mut slot = self.inner.observer.write();
        if self.is_ready() {
            observer.ready(self.inner.kept_by(observer.as_ref())?);
        }
        *slot = Some(observer);
        Ok(())
    }

    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    /// True once the first reconcile with disk has finished.
    pub fn is_ready(&self) -> bool {
        self.inner.ready.load(Ordering::SeqCst)
    }

    pub fn subscribe(&self) -> Receiver<VaultEvent> {
        self.inner.bus.subscribe()
    }

    /// Every folder and file, sorted by path. Served from the index, so it is
    /// available immediately on open (before reconcile finishes).
    pub fn tree(&self) -> Result<Vec<TreeEntry>> {
        self.inner.index.tree()
    }

    /// Absolute path of the file at `path`, matched as `read` matches it,
    /// for the shell to hand to another program (Run file).
    pub fn disk_file(&self, path: &str) -> Result<PathBuf> {
        let path = self.inner.disk_path(path, false)?;
        Ok(self.inner.root.join(path))
    }

    /// Like `disk_file`, also allowing hidden (dot-prefixed) paths inside the
    /// vault while still refusing symlinks and escapes.
    pub fn disk_file_any(&self, path: &str) -> Result<PathBuf> {
        let path = self.inner.disk_path_any(path)?;
        Ok(self.inner.root.join(path))
    }

    /// `disk_file`, also allowing PDFs kept in a hidden `.pdf/` folder.
    pub fn pdf_file(&self, path: &str) -> Result<PathBuf> {
        if paths::is_in_hidden_pdf_dir(path) {
            self.disk_file_any(path)
        } else {
            self.disk_file(path)
        }
    }

    /// List hidden entries directly inside `dir` (`""` = vault root). When
    /// `dir` is itself a hidden folder (any component starting with `.`), all
    /// direct file and folder children are returned. Symlinks and Orchid's
    /// transient temp files are skipped.
    pub fn list_hidden(&self, dir: &str) -> Result<Vec<TreeEntry>> {
        let (rel_dir, abs) = if dir.is_empty() {
            (String::new(), self.inner.root.clone())
        } else {
            let rel = self.inner.disk_path_any(dir)?;
            let abs = self.inner.root.join(&rel);
            (rel, abs)
        };
        let meta = std::fs::symlink_metadata(&abs).map_err(missing_or_io(&rel_dir, &abs))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(Error::InvalidPath(dir.to_string()));
        }
        let dir_is_hidden = !rel_dir.is_empty() && rel_dir.split('/').any(|c| c.starts_with('.'));
        let mut entries = Vec::new();
        for item in std::fs::read_dir(&abs).map_err(io_err(&abs))? {
            let Ok(item) = item else { continue };
            let Ok(ft) = item.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            if paths::is_temp(&name) {
                continue;
            }
            if !dir_is_hidden && !name.starts_with('.') {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{rel_dir}/{name}")
            };
            let kind = if ft.is_dir() {
                FileKind::Folder
            } else if ft.is_file() {
                paths::kind_of_file(&rel)
            } else {
                continue;
            };
            entries.push(TreeEntry { path: rel, kind });
        }
        Ok(entries)
    }

    pub fn read(&self, path: &str) -> Result<NoteContent> {
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let bytes = std::fs::read(&abs).map_err(missing_or_io(&path, &abs))?;
        self.inner.index_downloaded(&path);
        let hash = hex(&bytes);
        let text = String::from_utf8(bytes).map_err(|_| Error::NotText(path))?;
        Ok(NoteContent { text, hash })
    }

    /// Read a hidden (unindexed) UTF-8 file inside the vault.
    pub fn read_hidden(&self, path: &str) -> Result<NoteContent> {
        let path = self.inner.disk_path_any(path)?;
        let abs = self.inner.root.join(&path);
        let bytes = std::fs::read(&abs).map_err(missing_or_io(&path, &abs))?;
        let hash = hex(&bytes);
        let text = String::from_utf8(bytes).map_err(|_| Error::NotText(path))?;
        Ok(NoteContent { text, hash })
    }

    /// One-based lines with the same delimiters as split('\n').slice(...).join('\n').
    pub fn read_lines(&self, path: &str, line: usize, limit: Option<usize>) -> Result<String> {
        use std::io::{BufRead, BufReader};
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let file = std::fs::File::open(&abs).map_err(missing_or_io(&path, &abs))?;
        self.inner.index_downloaded(&path);
        if limit == Some(0) {
            return Ok(String::new());
        }
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        for _ in 1..line {
            if reader.skip_until(b'\n').map_err(|e| io_err(&abs)(e))? == 0 {
                return Ok(String::new());
            }
        }
        let mut bytes = Vec::new();
        for i in 0..limit.unwrap_or(usize::MAX) {
            if reader
                .read_until(b'\n', &mut bytes)
                .map_err(|e| io_err(&abs)(e))?
                == 0
            {
                break;
            }
            if Some(i + 1) == limit && bytes.last() == Some(&b'\n') {
                bytes.pop();
            }
        }
        String::from_utf8(bytes).map_err(|_| Error::NotText(path))
    }

    pub fn quick_switch(&self, query: &str, limit: usize) -> Vec<SwitchMatch> {
        self.inner.wait_for_memory();
        self.inner.fuzzy.read().query(query, limit)
    }

    /// Full-text search, best first; see `SearchIndex::search` for the
    /// syntax (words, last word as a prefix, `#tag` / `tag:` filters).
    pub fn search(
        &self,
        query: &str,
        limit: usize,
        on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        self.search_cancellable(query, limit, || false, on_hit)
    }

    pub fn search_cancellable(
        &self,
        query: &str,
        limit: usize,
        cancelled: impl Fn() -> bool,
        on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        self.inner
            .search
            .search_cancellable(query, limit, cancelled, self.with_sections(on_hit))
    }

    /// Search the notes' text with match case / whole word / regex, the
    /// notes with most matches first (then by path). Notes still in the
    /// cloud are skipped: reading them would download them.
    pub fn search_exact(
        &self,
        query: &str,
        opts: crate::exact::ExactSearch,
        limit: usize,
        on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        self.search_exact_cancellable(query, opts, limit, || false, on_hit)
    }

    /// `search_exact`, stopping early with [`Error::Cancelled`] when
    /// `cancelled` becomes true (for a shell whose newer query supersedes it).
    pub fn search_exact_cancellable(
        &self,
        query: &str,
        opts: crate::exact::ExactSearch,
        limit: usize,
        cancelled: impl Fn() -> bool + Sync,
        on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> Result<()> {
        if query.is_empty() {
            return Ok(());
        }
        let re = crate::exact::matcher(query, opts)?;
        if limit == 0 {
            return Ok(());
        }
        // Whole texts come from the search index's doc store, not disk:
        // cloud notes aren't downloaded, and no file is opened at all.
        // Extract required literals so Tantivy's inverted index skips
        // non-matching notes before touching the compressed doc store.
        let prefilter = crate::exact::prefilter_literals(query, opts);
        self.inner.search.search_exact(
            prefilter.as_ref().map(|p| p.groups.as_slice()),
            opts,
            &re,
            limit,
            cancelled,
            self.with_sections(on_hit),
        )
    }

    /// `on_hit`, given each hit with the headings its lines are under. A
    /// line that is itself a heading has none.
    fn with_sections(
        &self,
        mut on_hit: impl FnMut(SearchHit) -> ControlFlow<()>,
    ) -> impl FnMut(SearchHit) -> ControlFlow<()> {
        move |mut hit| {
            if !paths::is_pdf(&hit.path)
                && let Ok(headings) = self.inner.index.headings_at(&hit.path)
                && !headings.is_empty()
            {
                let over = |line: u32| {
                    let (at, text) = headings
                        .partition_point(|h| h.0 <= line)
                        .checked_sub(1)
                        .map(|i| &headings[i])?;
                    (*at != line).then(|| text.clone())
                };
                hit.section = over(hit.line);
                for m in &mut hit.more {
                    m.section = over(m.line);
                }
            }
            on_hit(hit)
        }
    }

    fn stale_external(
        indexed: std::collections::HashMap<String, PdfStamp>,
        files: Vec<(String, u64, i64)>,
    ) -> StalePdfs {
        let mut stale = StalePdfs::default();
        let mut present = std::collections::HashSet::new();
        for (path, size, mtime_ns) in files {
            present.insert(path.clone());
            if mtime_ns < 0 {
                continue; // in the cloud, or not read yet
            }
            let stamp = PdfStamp { size, mtime_ns };
            if indexed.get(&path) != Some(&stamp) {
                stale.read.push((path, stamp));
            }
        }
        stale.read.sort_by(|a, b| a.0.cmp(&b.0));
        stale.gone = indexed
            .into_keys()
            .filter(|p| !present.contains(p))
            .collect();
        stale.gone.sort();
        stale
    }

    fn index_external(
        &self,
        path: &str,
        stamp: PdfStamp,
        upsert: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let now = sync::stat(&self.inner.root, path);
        if now.is_none_or(|e| e.size != stamp.size || e.mtime_ns != stamp.mtime_ns) {
            return Ok(());
        }
        upsert()?;
        // A sweep reads many: one commit once they pause (a search commits
        // what's pending first, so it never misses one).
        if !self.inner.search.commit_soon() {
            self.inner.search.commit()?;
        }
        Ok(())
    }

    /// PDFs whose text search lacks or has from an older copy (in the
    /// cloud ones aren't listed: reading them would download them), and
    /// PDFs whose text search still has but which are gone.
    pub fn stale_pdfs(&self) -> Result<StalePdfs> {
        Ok(Self::stale_external(
            self.inner.search.pdf_stamps()?,
            self.inner.index.pdf_files()?,
        ))
    }

    /// Make a PDF's text searchable, a page each, as read from the file
    /// `stamp` describes. Unless that is still the file there (it changed
    /// while being read), nothing is kept: the next `stale_pdfs` lists it.
    pub fn index_pdf(&self, path: &str, stamp: PdfStamp, pages: &[String]) -> Result<()> {
        self.index_external(path, stamp, || {
            self.inner.search.upsert_pdf(path, stamp, pages)
        })
    }

    /// Forget the text of PDFs that are gone.
    pub fn forget_pdfs(&self, paths: &[String]) -> Result<()> {
        let refs: Vec<&str> = paths.iter().map(String::as_str).collect();
        self.inner.search.remove_many(&refs)?;
        self.inner.search.commit()
    }

    /// Where a link written in `from` points; `markdown` for `[t](path)`
    /// links, as opposed to wikilinks (see [`crate::links::is_relative`]).
    /// Falls back to hidden companion PDFs under `<dir>/.pdf/` on disk.
    pub fn resolve(&self, from: &str, target: &str, markdown: bool) -> Option<String> {
        self.inner.wait_for_memory();
        if let Some(found) = self.inner.resolver.read().resolve(from, target, markdown) {
            return Some(found);
        }
        self.resolve_hidden_pdf(from, target, markdown)
    }

    fn resolve_hidden_pdf(&self, from: &str, target: &str, markdown: bool) -> Option<String> {
        let joined = if links::is_relative(markdown, target) && !target.starts_with('/') {
            links::join(paths::parent(from), target)?
        } else {
            target.trim_start_matches('/').to_string()
        };
        if !paths::is_in_hidden_pdf_dir(&joined) {
            return None;
        }
        let disk = self.inner.disk_path_any(&joined).ok()?;
        (paths::is_in_hidden_pdf_dir(&disk) && self.inner.root.join(&disk).is_file())
            .then_some(disk)
    }

    /// Where a link's target as written in `from` points (any `#subpath`
    /// included, a Markdown href still percent-encoded), split as the index
    /// splits it ([`crate::parse::split_target`]). With no file part
    /// (`[[#Heading]]`) it is `from` itself.
    pub fn resolve_link(&self, from: &str, raw: &str, markdown: bool) -> Option<ResolvedLink> {
        let (file, subpath) = crate::parse::split_target(raw, markdown);
        let path = if file.is_empty() {
            from.to_string()
        } else {
            self.resolve(from, &file, markdown)?
        };
        Some(ResolvedLink { path, subpath })
    }

    pub fn outgoing(&self, path: &str) -> Result<Vec<OutgoingLink>> {
        match self.inner.indexed_file_id(path)? {
            Some(id) => self.inner.index.outgoing_by_id(id),
            None => Ok(Vec::new()),
        }
    }

    /// The notes linking to `path`, once per link, in path then line order.
    pub fn backlinks(&self, path: &str) -> Result<Vec<String>> {
        match self.inner.indexed_file_id(path)? {
            Some(id) => self.inner.index.backlinks_by_id(id),
            None => Ok(Vec::new()),
        }
    }

    /// The notes linking to `path`, in path order, each as a search hit: the
    /// sentences its links are in, the links marked. Read from the search
    /// index, so notes in the cloud aren't downloaded; one it doesn't have
    /// (and any past the first `MOST_CONTEXTS`) comes with no snippet.
    pub fn link_contexts(&self, path: &str) -> Result<Vec<SearchHit>> {
        /// Notes shown with their sentences: a hub's list stays quick.
        const MOST_CONTEXTS: usize = 200;
        let Some(id) = self.inner.indexed_file_id(path)? else {
            return Ok(Vec::new());
        };
        let mut places: Vec<(String, Vec<(u32, u32)>)> = Vec::new();
        for (note, line, col) in self.inner.index.link_places(id)? {
            match places.last_mut() {
                Some((last, at)) if *last == note => at.push((line, col)),
                _ => places.push((note, vec![(line, col)])),
            }
        }
        let shown = places.len().min(MOST_CONTEXTS);
        let notes: Vec<&str> = places[..shown].iter().map(|p| p.0.as_str()).collect();
        let mut lines: Vec<Vec<HitLine>> = vec![Vec::new(); places.len()];
        self.inner.search.note_texts(&notes, |i, text| {
            for &(line, col) in &places[i].1 {
                if lines[i].last().is_none_or(|l| l.line != line)
                    && let Some(snippet) =
                        crate::excerpt::sentence(text, line as usize, col as usize)
                {
                    lines[i].push(HitLine {
                        snippet,
                        line,
                        section: None,
                    });
                }
            }
        })?;
        let all_paths: Vec<&str> = places
            .iter()
            .map(|p| p.0.as_str())
            .filter(|p| !paths::is_pdf(p))
            .collect();
        let headings_map = self
            .inner
            .index
            .headings_for_paths(&all_paths)
            .unwrap_or_default();
        let mut out = Vec::with_capacity(places.len());
        for ((path, at), lines) in places.into_iter().zip(lines) {
            let mut lines = lines.into_iter();
            let first = lines.next();
            let mut hit = SearchHit {
                path,
                line: first.as_ref().map_or(at[0].0, |l| l.line),
                snippet: first.map(|l| l.snippet).unwrap_or_default(),
                section: None,
                more: lines.collect(),
            };
            if let Some(headings) = headings_map.get(&hit.path)
                && !headings.is_empty()
            {
                let over = |line: u32| {
                    let (at, text) = headings
                        .partition_point(|h| h.0 <= line)
                        .checked_sub(1)
                        .map(|i| &headings[i])?;
                    (*at != line).then(|| text.clone())
                };
                hit.section = over(hit.line);
                for m in &mut hit.more {
                    m.section = over(m.line);
                }
            }
            out.push(hit);
        }
        Ok(out)
    }

    /// The headings and callout titles that have every word of `query`, the
    /// best first (see `Index::headings_matching`).
    pub fn headings_matching(&self, query: &str, limit: usize) -> Result<Vec<HeadingMatch>> {
        self.inner.index.headings_matching(query, limit)
    }

    /// How many tasks are still to do in all the notes.
    pub fn open_tasks(&self) -> Result<u32> {
        self.inner.index.open_tasks()
    }

    /// Indexed headings of `path`, in document order, without reading disk.
    pub fn headings_of(&self, path: &str) -> Result<Vec<crate::parse::Heading>> {
        match self.inner.indexed_file_id(path)? {
            Some(id) => self.inner.index.headings_of_by_id(id),
            None => Ok(Vec::new()),
        }
    }

    /// Notes that mention `path`'s title (or any of its aliases) in their text
    /// without already linking to `path`.
    pub fn unlinked_mentions(&self, path: &str, limit: usize) -> Result<Vec<SearchHit>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let disk = self.inner.disk_path(path, false)?;
        let stem = paths::note_name(&disk);
        let mut names: Vec<String> = Vec::new();
        if stem.len() >= 2 {
            names.push(stem.to_string());
        }
        for alias in self.inner.index.aliases_of(&disk)? {
            if alias.len() >= 2 && !names.iter().any(|n| n.eq_ignore_ascii_case(&alias)) {
                names.push(alias);
            }
        }
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let linked: std::collections::HashSet<String> =
            self.inner.index.backlinks(&disk)?.into_iter().collect();
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        // Combine multiple names/aliases into alternation regexes (batches of 8
        // to stay within Tantivy's `prefilter_literals` budget) so notes with
        // aliases run a single Tantivy pass instead of one per alias.
        for chunk in names.chunks(8) {
            if out.len() >= limit {
                break;
            }
            let remaining = limit - out.len();
            let (query, opts) = if chunk.len() == 1 {
                (
                    chunk[0].clone(),
                    crate::exact::ExactSearch {
                        match_case: false,
                        whole_word: true,
                        regex: false,
                    },
                )
            } else {
                let pat = chunk
                    .iter()
                    .map(|n| regex::escape(n))
                    .collect::<Vec<_>>()
                    .join("|");
                (
                    pat,
                    crate::exact::ExactSearch {
                        match_case: false,
                        whole_word: true,
                        regex: true,
                    },
                )
            };
            self.search_exact(&query, opts, remaining + linked.len() + 1, |hit| {
                if hit.path != disk && !linked.contains(&hit.path) && seen.insert(hit.path.clone())
                {
                    out.push(hit);
                    if out.len() >= limit {
                        return ControlFlow::Break(());
                    }
                }
                ControlFlow::Continue(())
            })?;
        }
        Ok(out)
    }

    /// Every tag the notes use, with how many use it, most used first
    /// (see [`SearchIndex::tags`]).
    pub fn tags(&self) -> Result<Vec<TagCount>> {
        self.inner.search.tags()
    }

    /// Every link and embed whose target doesn't exist, in path then line order.
    pub fn dead_links(&self) -> Result<Vec<DeadLink>> {
        self.inner.index.dead_links()
    }

    /// Resolve an attachment target referenced by `note_path`, including
    /// subfolder-local `<dir>/.attachments/...` files that `paths::is_ignored`
    /// keeps out of the SQLite index. Hundreds of images in one folder share
    /// `dirs`, so it is listed once.
    pub(crate) fn resolve_asset_target(
        &self,
        note_path: &str,
        target: &str,
        relative: bool,
        dirs: &mut DirCache,
    ) -> Option<String> {
        let relative_path = links::is_relative(relative, target);
        let mut in_attachments = |rel: &str| {
            let disk = self.inner.trash_path_cached(rel, dirs).ok()?;
            paths::is_in_attachments_dir(&disk).then_some(disk)
        };
        if relative_path
            && let Some(joined) = links::join(paths::parent(note_path), target)
            && paths::is_ignored(&joined)
            && let Some(disk) = in_attachments(&joined)
        {
            return Some(disk);
        }
        if let Some(resolved) = self.resolve(note_path, target, relative) {
            return Some(resolved);
        }
        if relative_path {
            return None;
        }
        in_attachments(target.trim_start_matches('/'))
    }

    /// Every link and embed whose target doesn't exist, and the images
    /// nothing in the vault uses. While a text file is in the cloud (not
    /// read: that would download it), no image is known to be unused.
    pub fn link_health(&self) -> Result<LinkHealth> {
        Ok(LinkHealth {
            dead_links: self.dead_links()?,
            unused_images: self.unused_attachments(None)?,
        })
    }
}

impl Drop for Vault {
    fn drop(&mut self) {
        self.inner.cancel.store(true, Ordering::SeqCst);
        if let Some(handle) = self.background.lock().take() {
            let _ = handle.join();
        }
        // Its last commit is made as it stops.
        self.inner.search.defer_commits(None);
        if let Some(handle) = self.committer.take() {
            let _ = handle.join();
        }
    }
}

/// How long changes pause before the search index commits them.
const COMMIT_AFTER: Duration = Duration::from_secs(1);
/// How long after a commit with no further writes before the steady-state
/// search writer (and its 16 MB heap) is retired until the next edit.
const RETIRE_WRITER_AFTER: Duration = Duration::from_secs(30);

fn start_committer(inner: &Arc<Inner>) -> std::thread::JoinHandle<()> {
    let (wake, woken) = crossbeam_channel::unbounded();
    inner.search.defer_commits(Some(wake));
    let inner = Arc::downgrade(inner);
    std::thread::spawn(move || {
        let mut open = true;
        let mut woke = woken.recv().is_ok();
        while open && woke {
            loop {
                match woken.recv_timeout(COMMIT_AFTER) {
                    Ok(()) => continue,
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => {
                        open = false;
                        break;
                    }
                }
            }
            let Some(strong) = inner.upgrade() else {
                return;
            };
            strong.commit_deferred();
            drop(strong);
            if !open {
                break;
            }
            match woken.recv_timeout(RETIRE_WRITER_AFTER) {
                Ok(()) => woke = true,
                Err(RecvTimeoutError::Timeout) => {
                    let Some(strong) = inner.upgrade() else {
                        return;
                    };
                    strong.search.retire_idle_writer();
                    drop(strong);
                    woke = woken.recv().is_ok();
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    })
}

#[cfg(test)]
mod tests;
