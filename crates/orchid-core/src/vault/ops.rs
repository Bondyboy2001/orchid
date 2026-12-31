//! Mutating vault operations. Each holds `Inner::mutate` while it changes
//! the vault (and so may run between two chunks of the first index).

use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use rayon::prelude::*;
use serde::Serialize;

use super::{DirCache, Inner, Vault, hex};
use crate::error::{io_err, missing_or_io};
use crate::events::{Origin, VaultEvent};
use crate::index::LinkScope;
use crate::links;
use crate::parse;
use crate::paths::{self, FileKind};
use crate::rewrite;
use crate::sync::{self, Scope};
use crate::vault::DeleteMode;
use crate::{Error, Result};

pub(super) fn metadata_dir(folder: &Path) -> Result<PathBuf> {
    checked_dir(folder.join(".orchid"))
}

pub(super) fn checked_dir(dir: PathBuf) -> Result<PathBuf> {
    match fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() => Ok(dir),
        Ok(_) => Err(Error::InvalidPath(dir.display().to_string())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(dir),
        Err(e) => Err(io_err(dir)(e)),
    }
}

fn lock_marker(folder: &Path) -> Result<PathBuf> {
    Ok(metadata_dir(folder)?.join("locked"))
}

fn folder_locked(folder: &Path) -> Result<bool> {
    let marker = lock_marker(folder)?;
    match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(Error::InvalidPath(marker.display().to_string())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io_err(marker)(e)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum WriteOutcome {
    Written {
        hash: String,
    },
    /// The file changed on disk since `base_hash`; nothing was written.
    Conflict {
        disk_hash: String,
    },
}

/// Outcome of `Vault::write_or_merge`: either written directly, auto-merged
/// via 3-way line merge against `base_text`, or conflicted on overlapping lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum MergeWriteOutcome {
    Written { hash: String },
    Merged { hash: String, text: String },
    Conflict { disk_hash: String },
}

/// What `import_file` added.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Imported {
    /// The new file's or folder's path in the vault.
    pub path: String,
    /// A folder (with its contents) rather than a file.
    pub folder: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct RenameReport {
    /// Notes whose links were rewritten (their paths after the rename).
    pub rewritten: Vec<String>,
    /// Notes whose links were left as they were: edited during the rename,
    /// or they couldn't be written.
    pub skipped: Vec<String>,
}

/// A fresh temp file name in `dir`; `prefix` is `paths::TMP` or `NEW`.
fn temp_path(dir: &Path, prefix: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    dir.join(format!(
        "{prefix}{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ))
}

fn parent_dir(abs: &Path) -> Result<&Path> {
    abs.parent()
        .ok_or_else(|| Error::InvalidPath(abs.display().to_string()))
}

/// What `replace_file_from` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileReplaced {
    /// Nothing: the file no longer starts as it did. Send it whole.
    No,
    Written,
    /// Written, with what something else had added to the PDF meanwhile.
    Merged,
}

/// A PDF as it is on disk now, wherever it's moved.
fn pdf_id(entry: &sync::DiskEntry) -> (u64, u64, u64, i64) {
    (entry.dev, entry.ino, entry.size, entry.mtime_ns)
}

/// Write via a temp file in the same folder + rename, so readers never see a
/// half-written note.
fn atomic_write_with(
    abs: &Path,
    write_body: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> Result<()> {
    let tmp = temp_path(parent_dir(abs)?, paths::TMP);
    let result = (|| {
        let original = fs::metadata(abs).ok();
        let mut f = fs::File::create(&tmp)?;
        write_body(&mut f)?;
        if let Some(original) = &original {
            keep_metadata(abs, &tmp, &f, original);
        }
        sync_before_rename(&f)?;
        fs::rename(&tmp, abs)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(io_err(abs))
}

pub(super) fn atomic_write(abs: &Path, bytes: &[u8]) -> Result<()> {
    atomic_write_with(abs, |f| f.write_all(bytes))
}

/// Copy up to `limit` bytes from `r` to `w` using a bounded buffer so large
/// prefixes don't allocate `O(limit)` memory or stall on tiny syscall chunks,
/// feeding each chunk into `hasher` (across all cores for large chunks) so
/// callers need not re-read the file.
fn copy_prefix_hashing(
    mut r: impl Read,
    mut w: impl Write,
    limit: u64,
    hasher: &mut blake3::Hasher,
) -> io::Result<()> {
    let mut left = limit;
    if left == 0 {
        return Ok(());
    }
    let mut buf = vec![0u8; left.min(4 * 1024 * 1024) as usize];
    while left > 0 {
        let max = left.min(buf.len() as u64) as usize;
        let mut filled = 0;
        while filled < max {
            match r.read(&mut buf[filled..max]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        if filled == 0 {
            break;
        }
        if filled >= 256 * 1024 {
            hasher.update_rayon(&buf[..filled]);
        } else {
            hasher.update(&buf[..filled]);
        }
        w.write_all(&buf[..filled])?;
        left -= filled as u64;
    }
    Ok(())
}

/// Make sure `f`'s contents reach the disk before a later rename does, so a
/// power cut leaves the old note or the new one, never a torn one. On macOS a
/// write barrier gives that ordering without `sync_all`'s full flush of the
/// drive cache (`F_FULLFSYNC`), which took ~8 ms per save. Volumes without
/// barrier support fall back to `sync_all`.
fn sync_before_rename(f: &fs::File) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: `f` is an open file descriptor for the duration of the call.
        if unsafe { libc::fcntl(f.as_raw_fd(), libc::F_BARRIERFSYNC) } == 0 {
            return Ok(());
        }
    }
    f.sync_all()
}

fn write_synced(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut f = fs::File::create(file)?;
    f.write_all(bytes)?;
    sync_before_rename(&f)
}

/// Like `atomic_write`, but fails with `AlreadyExists` rather than replace a
/// file that appeared after the caller checked.
fn atomic_create(abs: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = temp_path(parent_dir(abs)?, paths::NEW);
    let result = (|| {
        write_synced(&tmp, bytes)?;
        rename_noclobber(&tmp, abs)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(io_err(abs))
}

/// Carry the replaced file's permissions, extended attributes (Finder tags,
/// ACLs) and creation time over to the temp file, so a save looks like an
/// in-place edit. Best effort: volumes without xattr support must still save.
fn keep_metadata(src: &Path, dst: &Path, dst_file: &fs::File, original: &fs::Metadata) {
    let _ = fs::set_permissions(dst, original.permissions());
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::macos::fs::FileTimesExt;
        use std::os::unix::ffi::OsStrExt;
        if let (Ok(s), Ok(d)) = (
            CString::new(src.as_os_str().as_bytes()),
            CString::new(dst.as_os_str().as_bytes()),
        ) {
            // SAFETY: both are valid NUL-terminated paths; copyfile(3) accepts a null state.
            unsafe {
                libc::copyfile(
                    s.as_ptr(),
                    d.as_ptr(),
                    std::ptr::null_mut(),
                    libc::COPYFILE_XATTR | libc::COPYFILE_ACL,
                );
            }
        }
        if let Ok(created) = original.created() {
            let _ = dst_file.set_times(fs::FileTimes::new().set_created(created));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (src, dst_file);
}

fn existing_file(path: &str, abs: &Path) -> Result<()> {
    if !fs::metadata(abs)
        .map_err(missing_or_io(path, abs))?
        .is_file()
    {
        return Err(Error::InvalidPath(path.to_string()));
    }
    Ok(())
}

pub(super) fn exists(abs: &Path) -> bool {
    fs::symlink_metadata(abs).is_ok()
}

/// Topmost ancestor of `path` (or `path` itself) that does not exist yet.
pub(super) fn first_missing(root: &Path, path: &str) -> String {
    let mut acc = String::new();
    for part in path.split('/') {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(part);
        if !exists(&root.join(&acc)) {
            return acc;
        }
    }
    path.to_string()
}

/// Move `from` (a file or folder) to `path` under `root` or, if that is taken,
/// to `name 1.ext`, `name 2.ext`, …, never replacing anything (not even a file
/// that appears meanwhile). Returns the path used.
fn place_free(root: &Path, from: &Path, path: &str) -> Result<String> {
    for n in 0..10_000 {
        let candidate = paths::numbered(path, n);
        let to = root.join(&candidate);
        if exists(&to) {
            continue;
        }
        match rename_noclobber(from, &to) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(io_err(&to)(e)),
        }
    }
    Err(Error::AlreadyExists(path.to_string()))
}

fn require_root(root: &Path) -> Result<()> {
    if root.is_dir() {
        Ok(())
    } else {
        Err(Error::NotFound(format!("vault folder {}", root.display())))
    }
}

/// How `write_under_root` treats a note that is already there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IfExists {
    /// Leave it, and write `name 1.md`, `name 2.md`, … instead.
    Number,
    Append,
    Prepend,
    Replace,
}

/// Write `text` as the note `rel` of the vault at `root`, which need not be
/// open (one that is hears of it from its watcher). Returns the path used.
/// A note that can't be read as text is an error, not an empty note.
pub fn write_under_root(root: &Path, rel: &str, text: &str, if_exists: IfExists) -> Result<String> {
    let rel = paths::validate(rel)?;
    require_root(root)?;
    let abs = root.join(&rel);
    let dir = parent_dir(&abs)?;
    fs::create_dir_all(dir).map_err(io_err(dir))?;
    if if_exists == IfExists::Number || !exists(&abs) {
        let mut staged = Staged {
            tmp: temp_path(dir, paths::NEW),
            top: String::new(),
            placed: false,
        };
        write_synced(&staged.tmp, text.as_bytes()).map_err(io_err(&abs))?;
        let placed = place_free(root, &staged.tmp, &rel)?;
        staged.placed = true;
        return Ok(placed);
    }
    let old = || {
        fs::read_to_string(&abs).map_err(|e| match e.kind() {
            io::ErrorKind::InvalidData => Error::NotText(rel.clone()),
            _ => io_err(&abs)(e),
        })
    };
    let text = match if_exists {
        IfExists::Append => join_notes(&old()?, text),
        IfExists::Prepend => join_notes(text, &old()?),
        IfExists::Number | IfExists::Replace => text.to_string(),
    };
    atomic_write(&abs, text.as_bytes())?;
    Ok(rel)
}

/// Two texts as one note, a blank line between them.
fn join_notes(first: &str, second: &str) -> String {
    if first.is_empty() || second.is_empty() {
        return format!("{first}{second}");
    }
    format!("{}\n\n{second}", first.trim_end())
}

/// A new file's content in a temp file in its target folder, written before
/// taking `mutate` so that copying a big file does not hold up saves. The
/// temp file is removed unless `place_new` moves it into place.
pub(crate) struct Staged {
    tmp: PathBuf,
    /// Topmost folder that did not exist before staging (or the path itself).
    top: String,
    placed: bool,
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.placed {
            // A staged file, or a staged folder (an imported one).
            let _ = fs::remove_file(&self.tmp).or_else(|_| fs::remove_dir_all(&self.tmp));
        }
    }
}

impl Inner {
    /// Create missing parent folders of `path` and let `fill` write the new
    /// file's content to a temp file among them. Call without `mutate`.
    fn stage_new(
        &self,
        path: &str,
        fill: impl FnOnce(&Path) -> std::io::Result<()>,
    ) -> Result<Staged> {
        self.require_root()?;
        let abs = self.root.join(path);
        let dir = abs
            .parent()
            .ok_or_else(|| Error::InvalidPath(path.to_string()))?;
        let top = first_missing(&self.root, path);
        fs::create_dir_all(dir).map_err(io_err(dir))?;
        let staged = Staged {
            tmp: temp_path(dir, paths::NEW),
            top,
            placed: false,
        };
        fill(&staged.tmp).map_err(io_err(&abs))?;
        Ok(staged)
    }

    fn finish_search_commit(&self, allow_defer: bool) -> Result<()> {
        if self.index.search_dirty_pinned() {
            return Ok(());
        }
        if allow_defer && self.search.commit_soon() {
            return Ok(());
        }
        self.search.commit()?;
        self.index.set_search_dirty(false)
    }

    fn commit_written(
        &self,
        path: &str,
        abs: &Path,
        current: &[u8],
        text: &str,
        disk_hash: String,
    ) -> Result<String> {
        if current == text.as_bytes() {
            return Ok(disk_hash);
        }
        atomic_write(abs, text.as_bytes())?;
        self.note_before(path, current);
        let new_hash = *blake3::hash(text.as_bytes()).as_bytes();
        self.sync_written_note(path, text, new_hash)?;
        Ok(blake3::Hash::from(new_hash).to_hex().to_string())
    }

    /// Sync a note that was just written without re-reading it from disk.
    /// Falls back to `sync` for non-notes or non-trivial state transitions.
    /// Caller holds `mutate`.
    fn sync_written_note(&self, path: &str, text: &str, hash: crate::index::Hash) -> Result<()> {
        if paths::kind_of_file(path) == FileKind::Note
            && let Some(entry) = sync::stat(&self.root, path)
            && entry.kind == FileKind::Note
            && let Some(old) = self.index.stamp(path)?
            && old.kind == FileKind::Note
            && old.mtime_ns != sync::PLACEHOLDER
        {
            self.note_touched([path]);
            let parsed = crate::parse::parse_for_index(text);
            let search_doc = self
                .search
                .build_parsed_note_doc(&entry.path, text, &parsed);
            let resolved: Vec<Option<String>> = {
                let r = self.resolver.read();
                parsed
                    .links
                    .iter()
                    .map(|l| r.resolve(&entry.path, &l.target, !l.is_wiki_syntax))
                    .collect()
            };
            let mut removed = self.index.embedded_images_under(path).unwrap_or_default();
            if !removed.is_empty() {
                let kept: std::collections::HashSet<_> = resolved.iter().flatten().collect();
                removed.retain(|p| !kept.contains(p));
            }
            let _dirty_guard = self.index.dirty_guard();
            self.index.write(|tx| {
                tx.set_meta(crate::index::SEARCH_DIRTY, "1")?;
                let id = tx.upsert_file_inode(
                    &entry.path,
                    entry.kind,
                    entry.size,
                    entry.mtime_ns,
                    Some(&hash),
                    entry.dev,
                    entry.ino,
                )?;
                let mut targets = Vec::with_capacity(resolved.len());
                for t in &resolved {
                    targets.push(match t {
                        Some(p) => tx.file_id(p)?,
                        None => None,
                    });
                }
                tx.set_note(id, &entry.path, &parsed, &targets, false)?;
                Ok(())
            })?;
            if !removed.is_empty() {
                let mut pending = self.removed_images.lock();
                for path in removed {
                    if let Some(entry) = sync::stat(&self.root, &path) {
                        pending.insert(path, entry);
                    }
                }
            }
            let indexed = self.search.add_note_doc(&entry.path, search_doc, true);
            drop(_dirty_guard);
            if let Err(e) = indexed.and_then(|()| self.finish_search_commit(true)) {
                // The note and SQLite update are durable. A missing search directory
                // forces a rebuild on open, so finish notifying listeners now.
                if !matches!(e, Error::Search(_))
                    || !matches!(self.search_dir.try_exists(), Ok(false))
                {
                    return Err(e);
                }
            }
            if !self.fuzzy.read().aliases_match(path, &parsed.aliases) {
                self.fuzzy.write().sync_file(path, &parsed.aliases);
            }
            if let Some(o) = self.observer()
                && o.keeps(path)
            {
                o.changed(path, text, Origin::Local);
            }
            self.bus.emit(VaultEvent::Modified {
                path: path.to_string(),
                hash: blake3::Hash::from(hash).to_hex().to_string(),
                origin: Origin::Local,
            });
            return Ok(());
        }
        self.sync(Scope::Paths(&[path.to_string()]), Origin::Local)?;
        Ok(())
    }

    /// Write `bytes` over the PDF at `path`, with what was added to it on disk
    /// (it is `now` as something other than `writer` wrote it); false, and
    /// nothing is written, if there is nothing of the kind.
    fn merge_added(
        &self,
        path: &str,
        abs: &Path,
        now: &sync::DiskEntry,
        bytes: &[u8],
        writer: &str,
    ) -> Result<bool> {
        if !crate::is_pdf(path) || self.wrote_pdf(now, writer) {
            return Ok(false);
        }
        let there = fs::read(abs).map_err(io_err(abs))?;
        let key = (writer.to_owned(), path.to_owned());
        let last = self.last_writes.lock().get(&key).cloned();
        let Some(merged) =
            crate::pdf_merge::merge_since(bytes, &there, last.as_ref()).filter(|m| m != bytes)
        else {
            return Ok(false);
        };
        atomic_write(abs, &merged)?;
        self.sync_replaced_attachment(path, sync::hash_of(&merged))?;
        Ok(true)
    }

    /// Whether the PDF is as `writer` itself last wrote it.
    fn wrote_pdf(&self, now: &sync::DiskEntry, writer: &str) -> bool {
        let written = self.written_pdfs.lock();
        written.get(&pdf_id(now)).is_some_and(|w| w == writer)
    }

    /// The PDF at `path` is now as `writer` wrote it.
    fn note_pdf_written(&self, path: &str, writer: &str) {
        if crate::is_pdf(path)
            && let Some(entry) = sync::stat(&self.root, path)
        {
            self.written_pdfs
                .lock()
                .insert(pdf_id(&entry), writer.to_owned());
        }
    }

    /// Update the index for an already-indexed attachment we just wrote,
    /// using the `hash` computed while writing so large PDFs aren't read back
    /// from disk and hashed a second time. Falls back to `sync` for notes or
    /// any non-trivial state transition. Caller holds `mutate`.
    fn sync_replaced_attachment(&self, path: &str, hash: crate::index::Hash) -> Result<()> {
        if paths::kind_of_file(path) == FileKind::Attachment
            && let Some(entry) = sync::stat(&self.root, path)
            && entry.kind == FileKind::Attachment
            && let Some(old) = self.index.stamp(path)?
            && old.kind == FileKind::Attachment
            && old.mtime_ns != sync::PLACEHOLDER
        {
            self.note_touched([path]);
            self.index.write(|tx| {
                tx.upsert_file_inode(
                    &entry.path,
                    entry.kind,
                    entry.size,
                    entry.mtime_ns,
                    Some(&hash),
                    entry.dev,
                    entry.ino,
                )?;
                Ok(())
            })?;
            if old.hash != Some(hash) {
                let mut changes = sync::Changes::default();
                changes.modified.push((path.to_string(), hash));
                self.apply(&changes, Origin::Local)?;
            }
            return Ok(());
        }
        self.sync(Scope::Paths(&[path.to_string()]), Origin::Local)?;
        Ok(())
    }

    /// Put a staged file at `path` or, if that is taken, at `name 1.ext`,
    /// `name 2.ext`, …, never replacing anything (not even a file that
    /// appears meanwhile). Caller holds `mutate`. Returns the path used.
    fn place_new(&self, path: &str, mut staged: Staged) -> Result<String> {
        let placed = self.place_free(&staged.tmp, path)?;
        staged.placed = true;
        self.sync_placed(path, std::mem::take(&mut staged.top), &placed)?;
        Ok(placed)
    }

    /// `place_free` in this vault. Caller holds `mutate`.
    pub(super) fn place_free(&self, from: &Path, path: &str) -> Result<String> {
        place_free(&self.root, from, path)
    }

    /// Reconcile what `place_free` put at `placed` for `path`: the topmost
    /// folder that didn't exist (`top`, from `first_missing`) and so all in
    /// it, or just `placed` when its folder already existed.
    pub(super) fn sync_placed(&self, path: &str, top: String, placed: &str) -> Result<()> {
        let scope = if top == path { placed.to_string() } else { top };
        self.sync(Scope::Paths(&[scope]), Origin::Local)?;
        Ok(())
    }

    /// Refuse to create anything when the vault folder itself is gone
    /// (renamed, unplugged, evicted): `create_dir_all` would otherwise
    /// recreate it as an almost empty folder, and the next rescan would then
    /// drop every other note from the index.
    pub(super) fn require_root(&self) -> Result<()> {
        require_root(&self.root)
    }

    /// After `from` (file or folder) was moved to `to` on disk and in the
    /// index: update in-memory lookups and emit `Renamed`. Returns the moved
    /// file paths and the link keys whose resolution may have changed.
    pub(crate) fn remap_moved(&self, from: &str, to: &str) -> Result<(Vec<String>, Vec<String>)> {
        let moved: Vec<String> = self
            .index
            .stamps_under(to)?
            .into_iter()
            .filter(|(_, s)| s.kind != FileKind::Folder)
            .map(|(p, _)| p)
            .collect();
        self.note_touched([from, to]);
        let olds: Vec<String> = moved
            .iter()
            .map(|new| format!("{from}{}", &new[to.len()..]))
            .collect();
        let pairs: Vec<(String, String)> = olds.into_iter().zip(moved).collect();
        let (moved, keys) = self.remap_moved_files(&pairs)?;
        self.note_moved(from, to);
        self.bus.emit(VaultEvent::Renamed {
            from: from.to_string(),
            to: to.to_string(),
        });
        Ok((moved, keys))
    }

    /// Update in-memory lookups and the search index for a batch of moved files
    /// `(old, new)` that have already been renamed in SQLite. Does one resolver
    /// lock, one fuzzy pass, parallel note parsing, and one Tantivy commit.
    pub(crate) fn remap_moved_files(
        &self,
        pairs: &[(String, String)],
    ) -> Result<(Vec<String>, Vec<String>)> {
        let mut keys = Vec::with_capacity(pairs.len() * 2);
        {
            let mut r = self.resolver.write();
            for (old, new) in pairs {
                r.remove(old);
                r.insert(new);
                keys.push(paths::link_key(old));
                keys.push(paths::link_key(new));
            }
        }
        let moved: Vec<String> = pairs.iter().map(|(_, new)| new.clone()).collect();
        // One pass over the fuzzy index, not one per moved file.
        let mut stale: Vec<&str> = Vec::with_capacity(pairs.len() * 2);
        for (old, new) in pairs {
            stale.push(old.as_str());
            stale.push(new.as_str());
        }
        let aliases = self.index.aliases_of_many(&moved)?;
        {
            let mut fuzzy = self.fuzzy.write();
            fuzzy.remove_many(&stale);
            for (new, aliases) in moved.iter().zip(&aliases) {
                fuzzy.insert(new, aliases);
            }
        }
        let old_refs: Vec<&str> = pairs.iter().map(|(old, _)| old.as_str()).collect();
        self.search.remove_many(&old_refs)?;
        enum MoveWork {
            Doc(String, tantivy::TantivyDocument),
            Cloud(sync::DiskEntry),
        }
        let work: Vec<MoveWork> = moved
            .par_iter()
            .filter(|new| paths::kind_of_file(new) == FileKind::Note)
            .filter_map(|new| match sync::stat(&self.root, new) {
                Some(e) if e.mtime_ns == sync::DATALESS => Some(MoveWork::Cloud(e)),
                _ => fs::read_to_string(self.root.join(new)).ok().map(|text| {
                    let parsed = parse::parse_for_index(&text);
                    MoveWork::Doc(
                        new.clone(),
                        self.search.build_parsed_note_doc(new, &text, &parsed),
                    )
                }),
            })
            .collect();
        let mut docs = Vec::new();
        let mut in_cloud = Vec::new();
        for item in work {
            match item {
                MoveWork::Doc(p, d) => docs.push((p, d, true)),
                MoveWork::Cloud(e) => in_cloud.push(e),
            }
        }
        self.search.add_note_docs(docs)?;
        if !in_cloud.is_empty() {
            self.index.write(|tx| {
                for e in &in_cloud {
                    tx.upsert_file_inode(&e.path, e.kind, e.size, e.mtime_ns, None, e.dev, e.ino)?;
                }
                Ok(())
            })?;
        }
        if !self.index.search_dirty_pinned() {
            self.search.commit()?;
        }
        Ok((moved, keys))
    }
}

impl Vault {
    /// Save `text` to an existing file, unless it changed on disk since the
    /// caller read it (`base_hash` from `read` or a previous `write`).
    pub fn write(&self, path: &str, text: &str, base_hash: &str) -> Result<WriteOutcome> {
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        let current = fs::read(&abs).map_err(missing_or_io(&path, &abs))?;
        let disk_hash = hex(&current);
        if disk_hash != base_hash {
            return Ok(WriteOutcome::Conflict { disk_hash });
        }
        Ok(WriteOutcome::Written {
            hash: self
                .inner
                .commit_written(&path, &abs, &current, text, disk_hash)?,
        })
    }

    /// Save `text` to an existing hidden (unindexed) file inside the vault.
    pub fn write_hidden(&self, path: &str, text: &str, base_hash: &str) -> Result<WriteOutcome> {
        let path = self.inner.disk_path_any(path)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        let current = fs::read(&abs).map_err(missing_or_io(&path, &abs))?;
        let disk_hash = hex(&current);
        if disk_hash != base_hash {
            return Ok(WriteOutcome::Conflict { disk_hash });
        }
        let new_hash = hex(text.as_bytes());
        if new_hash == disk_hash {
            return Ok(WriteOutcome::Written { hash: disk_hash });
        }
        atomic_write(&abs, text.as_bytes())?;
        Ok(WriteOutcome::Written { hash: new_hash })
    }

    /// Like `write`, except when the file changed on disk since `base_hash`
    /// and `base_text` is provided, attempts a clean 3-way merge before
    /// reporting a conflict.
    pub fn write_or_merge(
        &self,
        path: &str,
        text: &str,
        base_hash: &str,
        base_text: Option<&str>,
    ) -> Result<MergeWriteOutcome> {
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        let current = fs::read(&abs).map_err(missing_or_io(&path, &abs))?;
        let disk_hash = hex(&current);
        if disk_hash == base_hash {
            return Ok(MergeWriteOutcome::Written {
                hash: self
                    .inner
                    .commit_written(&path, &abs, &current, text, disk_hash)?,
            });
        }
        let Some(base) = base_text else {
            return Ok(MergeWriteOutcome::Conflict { disk_hash });
        };
        let Ok(disk_text) = std::str::from_utf8(&current) else {
            return Ok(MergeWriteOutcome::Conflict { disk_hash });
        };
        match crate::merge::merge_three_way(base, text, disk_text) {
            crate::merge::MergeResult::Clean(merged) => {
                let hash = self
                    .inner
                    .commit_written(&path, &abs, &current, &merged, disk_hash)?;
                Ok(MergeWriteOutcome::Merged { hash, text: merged })
            }
            crate::merge::MergeResult::Conflict => Ok(MergeWriteOutcome::Conflict { disk_hash }),
        }
    }

    /// Create a new file (and any missing parent folders). Returns its hash.
    pub fn create(&self, path: &str, text: &str) -> Result<String> {
        let path = self.inner.disk_path(path, true)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        self.inner.require_root()?;
        if exists(&abs) {
            return Err(Error::AlreadyExists(path));
        }
        let scope = first_missing(&self.inner.root, &path);
        if let Some(dir) = abs.parent() {
            fs::create_dir_all(dir).map_err(io_err(dir))?;
        }
        atomic_create(&abs, text.as_bytes()).map_err(|e| match e {
            Error::Io { source, .. } if source.kind() == std::io::ErrorKind::AlreadyExists => {
                Error::AlreadyExists(path.clone())
            }
            other => other,
        })?;
        self.inner.sync(Scope::Paths(&[scope]), Origin::Local)?;
        Ok(hex(text.as_bytes()))
    }

    /// Save `bytes` as a new file (a pasted image, a new note) at `path`,
    /// creating missing folders. If `path` is taken the file goes to
    /// `name 1.ext`, `name 2.ext`, … like Obsidian; nothing is overwritten.
    /// Returns the path used.
    pub fn create_numbered(&self, path: &str, bytes: &[u8]) -> Result<String> {
        let path = self.inner.disk_path(path, true)?;
        let staged = self
            .inner
            .stage_new(&path, |tmp| write_synced(tmp, bytes))?;
        let _g = self.inner.lock_mutate();
        self.inner.place_new(&path, staged)
    }

    /// Replace the bytes of the existing file at `path` (a PDF saved with new
    /// highlights, say). Unlike `write` there is no conflict check: it's for
    /// files Orchid edits whole, not notes. With `keep_added`, a PDF something
    /// else has written since `writer` (a window) did keeps what that added.
    pub fn replace_file(
        &self,
        path: &str,
        bytes: &[u8],
        keep_added: bool,
        writer: &str,
    ) -> Result<FileReplaced> {
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        existing_file(&path, &abs)?;
        if keep_added
            && let Some(now) = sync::stat(&self.inner.root, &path)
            && self.inner.merge_added(&path, &abs, &now, bytes, writer)?
        {
            return Ok(FileReplaced::Merged);
        }
        atomic_write(&abs, bytes)?;
        self.inner.note_pdf_written(&path, writer);
        let hash = sync::hash_of(bytes);
        self.inner.sync_replaced_attachment(&path, hash)?;
        Ok(FileReplaced::Written)
    }

    /// `replace_file` for new bytes that keep the file's start (a PDF saved
    /// incrementally): only what follows byte `from` is sent, as `rest`. Its
    /// first `check` bytes must be what the file has there, or nothing is
    /// written (`FileReplaced::No`). A PDF another machine, app or window added
    /// to since `writer` (this window) read or wrote it keeps what they added
    /// (`FileReplaced::Merged`).
    pub fn replace_file_from(
        &self,
        path: &str,
        from: u64,
        check: usize,
        rest: &[u8],
        writer: &str,
    ) -> Result<FileReplaced> {
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        existing_file(&path, &abs)?;
        let Some(expected) = rest.get(..check) else {
            return Ok(FileReplaced::No);
        };
        let mut src = fs::File::open(&abs).map_err(io_err(&abs))?;
        if check > 0 {
            let mut there = vec![0u8; check];
            src.seek(SeekFrom::Start(from)).map_err(io_err(&abs))?;
            match src.read_exact(&mut there) {
                Ok(()) if there.as_slice() == expected => {}
                Ok(()) => return Ok(FileReplaced::No),
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(FileReplaced::No),
                Err(e) => return Err(io_err(&abs)(e)),
            }
            src.seek(SeekFrom::Start(0)).map_err(io_err(&abs))?;
        }
        let before = crate::is_pdf(&path)
            .then(|| sync::stat(&self.inner.root, &path))
            .flatten();
        let note_last = || {
            if crate::is_pdf(&path) {
                self.inner.last_writes.lock().insert(
                    (writer.to_owned(), path.clone()),
                    crate::pdf_merge::LastWrite {
                        kept: from as usize + check,
                        added: rest[check..].to_vec(),
                    },
                );
            }
        };
        // What follows the bytes the window opened, unless it wrote it itself,
        // came from elsewhere while the PDF was open.
        if let Some(now) = &before
            && now.size > from + check as u64
            && !self.inner.wrote_pdf(now, writer)
        {
            let mut bytes = Vec::with_capacity(from as usize + rest.len());
            (&src)
                .take(from)
                .read_to_end(&mut bytes)
                .map_err(io_err(&abs))?;
            bytes.extend_from_slice(rest);
            let merged = self.inner.merge_added(&path, &abs, now, &bytes, writer)?;
            if merged {
                note_last();
                return Ok(FileReplaced::Merged);
            }
            src.seek(SeekFrom::Start(0)).map_err(io_err(&abs))?;
        }
        let mut hasher = blake3::Hasher::new();
        atomic_write_with(&abs, |dst| {
            copy_prefix_hashing(&src, &mut *dst, from, &mut hasher)?;
            hasher.update(rest);
            dst.write_all(rest)
        })?;
        let hash: crate::index::Hash = hasher.finalize().into();
        self.inner.note_pdf_written(&path, writer);
        note_last();
        self.inner.sync_replaced_attachment(&path, hash)?;
        let after = before
            .as_ref()
            .and_then(|_| sync::stat(&self.inner.root, &path));
        drop(_g);
        // A PDF's pages keep their text (only its highlights were written):
        // its search text moves to the new copy rather than being read again.
        // Run after releasing `mutate` so concurrent note saves don't wait on
        // Tantivy commit + re-tokenization.
        if let (Some(old), Some(new)) = (before, after) {
            let stamp = |e: &sync::DiskEntry| crate::search::PdfStamp {
                size: e.size,
                mtime_ns: e.mtime_ns,
            };
            let _ = self
                .inner
                .search
                .restamp_pdf(&path, stamp(&old), stamp(&new));
        }
        Ok(FileReplaced::Written)
    }

    /// Copy the file or folder at `src` (outside the vault, e.g. dropped
    /// from Finder) into folder `dest_dir` (`""` = the vault root), keeping
    /// its name, or `name 1.ext`, … if that is taken. A folder comes with its
    /// files and subfolders, less hidden ones (`.DS_Store`, `.git`) and
    /// symlinks, and appears all at once. Other kinds of file are refused.
    pub fn import_file(&self, src: &Path, dest_dir: &str) -> Result<Imported> {
        let shown = src.display().to_string();
        let folder = fs::symlink_metadata(src)
            .map_err(missing_or_io(&shown, src))?
            .is_dir();
        let name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| Error::InvalidPath(shown.clone()))?;
        let dest_dir = dest_dir.trim_end_matches('/');
        let rel = if dest_dir.is_empty() {
            name.to_string()
        } else {
            format!("{dest_dir}/{name}")
        };
        let path = self.inner.disk_path(&rel, true)?;
        let staged = if folder {
            // A folder holding the vault would copy the vault into itself.
            let holds_vault = fs::canonicalize(src)
                .is_ok_and(|s| fs::canonicalize(&self.inner.root).is_ok_and(|r| r.starts_with(s)));
            if holds_vault {
                return Err(Error::InvalidPath(shown));
            }
            self.inner.stage_new(&path, |tmp| copy_tree(src, tmp))?
        } else {
            let source = open_regular(src).map_err(|e| match e.kind() {
                std::io::ErrorKind::InvalidInput => Error::InvalidPath(shown.clone()),
                _ => missing_or_io(&shown, src)(e),
            })?;
            self.inner
                .stage_new(&path, |tmp| copy_to_new(&source, tmp))?
        };
        let _g = self.inner.lock_mutate();
        let path = self.inner.place_new(&path, staged)?;
        Ok(Imported { path, folder })
    }

    pub fn create_folder(&self, path: &str) -> Result<()> {
        let path = self.inner.disk_path(path, true)?;
        let abs = self.inner.root.join(&path);
        let _g = self.inner.lock_mutate();
        self.inner.require_root()?;
        if exists(&abs) {
            return Err(Error::AlreadyExists(path));
        }
        let scope = first_missing(&self.inner.root, &path);
        fs::create_dir_all(&abs).map_err(io_err(&abs))?;
        self.inner.sync(Scope::Paths(&[scope]), Origin::Local)?;
        Ok(())
    }

    /// Read or update a folder's deletion lock. The marker moves with it.
    pub fn folder_lock(&self, path: &str, locked: Option<bool>) -> Result<bool> {
        let _g = self.inner.lock_mutate();
        let path = self.inner.disk_path(path, false)?;
        let abs = self.inner.root.join(&path);
        if !abs.is_dir() {
            return Err(Error::InvalidPath(path));
        }
        let current = folder_locked(&abs)?;
        if let Some(locked) = locked.filter(|locked| *locked != current) {
            let dir = metadata_dir(&abs)?;
            if locked {
                fs::create_dir_all(&dir).map_err(io_err(&dir))?;
                let marker = dir.join("locked");
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&marker)
                    .map_err(io_err(&marker))?;
            } else {
                let marker = lock_marker(&abs)?;
                if let Err(e) = fs::remove_file(&marker)
                    && e.kind() != io::ErrorKind::NotFound
                {
                    return Err(io_err(marker)(e));
                }
                let _ = fs::remove_dir(dir);
            }
            return Ok(locked);
        }
        Ok(current)
    }

    fn check_delete_target(&self, path: &str, abs: &Path) -> Result<()> {
        if !exists(abs) {
            return Err(Error::NotFound(path.into()));
        }
        if abs.is_dir() {
            let folders = walkdir::WalkDir::new(abs)
                .into_iter()
                .filter_entry(|entry| {
                    entry.file_type().is_dir()
                        && (entry.depth() == 0
                            || !entry.file_name().to_string_lossy().starts_with('.'))
                });
            for folder in folders {
                let folder = folder.map_err(|e| io_err(abs)(e.into()))?;
                if folder_locked(folder.path())? {
                    let rel = folder
                        .path()
                        .strip_prefix(self.root())
                        .unwrap_or(folder.path());
                    return Err(Error::LockedFolder(rel.to_string_lossy().into()));
                }
            }
        }
        Ok(())
    }

    /// Check a selection before asking to delete it.
    pub fn check_delete(&self, paths: &[String]) -> Result<()> {
        let _g = self.inner.lock_mutate();
        for path in paths {
            let path = self.inner.trash_path(path, false)?;
            self.check_delete_target(&path, &self.inner.root.join(&path))?;
        }
        Ok(())
    }

    fn ancestor_folder_locked(
        &self,
        rel: &str,
        cache: &mut std::collections::HashMap<String, bool>,
    ) -> Result<bool> {
        let mut cur = paths::parent(rel);
        while !cur.is_empty() {
            if let Some(&locked) = cache.get(cur) {
                if locked {
                    return Ok(true);
                }
            } else {
                let locked = folder_locked(&self.inner.root.join(cur))?;
                cache.insert(cur.to_string(), locked);
                if locked {
                    return Ok(true);
                }
            }
            cur = paths::parent(cur);
        }
        Ok(false)
    }

    /// Remove `abs` if it is empty or holds only macOS `.DS_Store`.
    fn remove_empty_attachment_dir(abs: &Path) -> bool {
        if fs::remove_dir(abs).is_ok() {
            return true;
        }
        let Ok(entries) = fs::read_dir(abs) else {
            return false;
        };
        let mut ds_store = None;
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            if entry.file_name() == ".DS_Store" && entry.file_type().is_ok_and(|t| t.is_file()) {
                ds_store = Some(entry.path());
            } else {
                return false;
            }
        }
        if let Some(file) = ds_store {
            let _ = fs::remove_file(file);
            return fs::remove_dir(abs).is_ok();
        }
        false
    }

    /// Return the highest removed path so the index drops its whole subtree.
    fn prune_attachment_parents(&self, mut path: String) -> String {
        while let Some((parent, _)) = path.rsplit_once('/') {
            if !paths::is_prunable_companion_dir(parent)
                || !Self::remove_empty_attachment_dir(&self.root().join(parent))
            {
                break;
            }
            path.truncate(parent.len());
        }
        path
    }

    fn record_candidate_attachment(
        &self,
        deleting: &str,
        candidate: String,
        lock_cache: &mut std::collections::HashMap<String, bool>,
        dir_cache: &mut DirCache,
        out: &mut std::collections::HashMap<String, sync::DiskEntry>,
    ) {
        if out.contains_key(&candidate)
            || paths::is_within(&candidate, deleting)
            || paths::kind_of_file(&candidate) != FileKind::Attachment
        {
            return;
        }
        let Ok(canonical) = self.inner.trash_path_cached(&candidate, dir_cache) else {
            return;
        };
        if out.contains_key(&canonical)
            || paths::is_within(&canonical, deleting)
            || paths::kind_of_file(&canonical) != FileKind::Attachment
            || self
                .ancestor_folder_locked(&canonical, lock_cache)
                .unwrap_or(true)
        {
            return;
        }
        if let Some(entry) = sync::stat(&self.inner.root, &canonical) {
            out.insert(canonical, entry);
        }
    }

    /// Resolve a hidden companion PDF in `<note_dir>/.pdf/` (from frontmatter
    /// `link:` or `source:`, or exact `<note_stem>.pdf`).
    fn resolve_companion_pdf(
        &self,
        note_path: &str,
        target: &str,
        dir_cache: &mut DirCache,
    ) -> Option<String> {
        let dir = paths::parent(note_path);
        let candidates: [Option<String>; 2] = [
            links::join(dir, &format!("{}/{target}", paths::HIDDEN_PDF)),
            links::join(dir, target),
        ];
        for joined in candidates.into_iter().flatten() {
            if let Ok(disk) = self.inner.trash_path_cached(&joined, dir_cache)
                && paths::is_in_hidden_pdf_dir(&disk)
            {
                return Some(disk);
            }
        }
        None
    }

    /// Collect all attachments owned by a note (or every note under a folder)
    /// being deleted: every embedded attachment anywhere in the vault (Markdown,
    /// wikilink, reference-style image, or HTML embed), any linked file inside
    /// `.attachments` (including subfolder-local `<dir>/.attachments`), and any
    /// hidden companion `.pdf/` source PDF.
    fn collect_delete_attachments(
        &self,
        path: &str,
        abs: &Path,
    ) -> Result<std::collections::HashMap<String, sync::DiskEntry>> {
        let mut out = std::collections::HashMap::new();
        if !abs.is_dir() && paths::kind_of_file(path) != FileKind::Note {
            return Ok(out);
        }
        let mut lock_cache = std::collections::HashMap::new();
        let mut dir_cache = DirCache::new();
        for target in self.inner.index.referenced_attachments_under(path)? {
            self.record_candidate_attachment(
                path,
                target,
                &mut lock_cache,
                &mut dir_cache,
                &mut out,
            );
        }
        let mut notes = Vec::new();
        if abs.is_dir() {
            for entry in sync::scan(&self.inner.root, path)? {
                if entry.kind == FileKind::Note {
                    notes.push(entry.path);
                }
            }
        } else {
            notes.push(path.to_string());
        }
        const MAX_DELETE_PARSE_BYTES: u64 = 16 * 1024 * 1024;
        let parse_one = |note: &String| -> (String, Vec<parse::assets::AssetRef>, Option<String>) {
            let note_abs = self.inner.root.join(note);
            let Ok(meta) = fs::symlink_metadata(&note_abs) else {
                return (note.clone(), Vec::new(), None);
            };
            if paths::is_dataless(&meta) || meta.len() > MAX_DELETE_PARSE_BYTES {
                return (note.clone(), Vec::new(), None);
            }
            let Ok(text) = fs::read_to_string(&note_abs) else {
                return (note.clone(), Vec::new(), None);
            };
            let (assets, source) = parse::assets::extract_note_assets(&text);
            (note.clone(), assets, source)
        };
        let parsed: Vec<_> = if notes.len() > 1 {
            notes.par_iter().map(parse_one).collect()
        } else {
            notes.iter().map(parse_one).collect()
        };
        for (note, assets, source) in parsed {
            for asset in assets {
                if let Some(target) =
                    self.resolve_asset_target(&note, &asset.target, asset.relative, &mut dir_cache)
                    && (asset.embed || paths::is_in_attachments_dir(&target))
                {
                    self.record_candidate_attachment(
                        path,
                        target,
                        &mut lock_cache,
                        &mut dir_cache,
                        &mut out,
                    );
                }
            }
            if let Some(src) = source
                && let Some(pdf) = self.resolve_companion_pdf(&note, &src, &mut dir_cache)
            {
                self.record_candidate_attachment(
                    path,
                    pdf,
                    &mut lock_cache,
                    &mut dir_cache,
                    &mut out,
                );
            }
            let stem_pdf = format!("{}.pdf", paths::note_name(&note));
            if let Some(pdf) = self.resolve_companion_pdf(&note, &stem_pdf, &mut dir_cache) {
                self.record_candidate_attachment(
                    path,
                    pdf,
                    &mut lock_cache,
                    &mut dir_cache,
                    &mut out,
                );
            }
        }
        Ok(out)
    }

    /// After editor saves settle, recheck only images whose embeds disappeared.
    pub fn trash_removed_images(&self) -> Result<()> {
        let inner = &self.inner;
        let candidates = std::mem::take(&mut *inner.removed_images.lock());
        self.remove_unused_attachments(candidates, None, false)
    }

    fn remove_unused_attachments(
        &self,
        candidates: std::collections::HashMap<String, sync::DiskEntry>,
        trash_dir: Option<&Path>,
        permanent: bool,
    ) -> Result<()> {
        let inner = &self.inner;
        if candidates.is_empty() {
            return Ok(());
        }
        inner.wait_for_first_index();
        let unused = self.unused_attachments(Some(&candidates))?;
        if unused.is_empty() {
            return Ok(());
        }
        let _guard = inner.lock_mutate();
        if trash_dir.is_some_and(|dir| !dir.is_dir()) {
            return Ok(());
        }
        let trash_root = if permanent {
            None
        } else {
            Some(inner.prepare_trash_dir()?)
        };
        let indexed_unused: Vec<String> = unused
            .iter()
            .filter(|p| !paths::is_ignored(p))
            .cloned()
            .collect();
        let linked = inner.index.linked_paths(&indexed_unused)?;
        let mut lock_cache = std::collections::HashMap::new();
        let mut moved = Vec::new();
        let mut prunable_parents = std::collections::BTreeSet::new();
        let mut ids = Vec::new();
        let now = std::time::SystemTime::now();
        for path in unused {
            if !inner.no_symlink_prefixes(&path)
                || sync::stat(&inner.root, &path).as_ref() != candidates.get(&path)
                || (!paths::is_ignored(&path) && linked.contains(&path))
                || self
                    .ancestor_folder_locked(&path, &mut lock_cache)
                    .unwrap_or(true)
            {
                continue;
            }
            let abs = inner.root.join(&path);
            if !abs.is_file() {
                continue;
            }
            let removed = if let Some(ref trash) = trash_root {
                if let Ok(dir) = inner.move_to_trash_in(trash, &path, &abs, now) {
                    ids.push(dir);
                    true
                } else {
                    false
                }
            } else {
                fs::remove_file(&abs).is_ok()
            };
            if removed {
                let parent = paths::parent(&path);
                if paths::is_prunable_companion_dir(parent) {
                    prunable_parents.insert(parent.to_string());
                }
                if !paths::is_ignored(&path) {
                    moved.push(path);
                }
            }
        }
        // Prune each affected companion directory once (deepest-first),
        // avoiding N-1 failed rmdir + read_dir calls during the loop.
        let mut dirs_to_prune: Vec<String> = prunable_parents.into_iter().collect();
        dirs_to_prune.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| b.cmp(a)));
        for dir in dirs_to_prune {
            if Self::remove_empty_attachment_dir(&self.root().join(&dir)) {
                let top = self.prune_attachment_parents(dir);
                if !paths::is_ignored(&top) {
                    moved.push(top);
                }
            }
        }
        if !ids.is_empty()
            && let Some(dir) = trash_dir
        {
            super::trash::record_images(dir, &ids);
        }
        if !moved.is_empty() {
            // Collapse children covered by a pruned ancestor folder so `sync`
            // drops the whole removed subtree in one pass instead of N paths.
            moved.sort();
            let mut collapsed: Vec<String> = Vec::with_capacity(moved.len());
            for p in moved {
                if collapsed
                    .last()
                    .is_none_or(|prev| !paths::is_within(&p, prev))
                {
                    collapsed.push(p);
                }
            }
            inner.sync(Scope::Paths(&collapsed), Origin::Local)?;
        }
        Ok(())
    }

    /// Delete a file or folder (to the vault's trash by default, see `trash`).
    pub fn delete(&self, path: &str) -> Result<()> {
        self.inner.wait_for_first_index();
        let guard = self.inner.lock_mutate();
        let path = self.inner.trash_path(path, false)?;
        let abs = self.inner.root.join(&path);
        self.check_delete_target(&path, &abs)?;
        if paths::is_ignored(&path) {
            match self.inner.delete_mode {
                DeleteMode::Trash => {
                    self.inner
                        .move_to_trash(&path, &abs, std::time::SystemTime::now())?;
                }
                DeleteMode::Permanent if abs.is_dir() => {
                    fs::remove_dir_all(&abs).map_err(io_err(&abs))?
                }
                DeleteMode::Permanent => fs::remove_file(&abs).map_err(io_err(&abs))?,
            }
            if paths::is_in_attachments_dir(&path) || paths::is_in_hidden_pdf_dir(&path) {
                let _ = self.prune_attachment_parents(path);
            }
            return Ok(());
        }
        let attachments = self.collect_delete_attachments(&path, &abs)?;
        let in_attachments = paths::is_in_attachments_dir(&path) && abs.is_file();
        let mut trash_dir = None;
        let permanent = matches!(self.inner.delete_mode, DeleteMode::Permanent);
        match self.inner.delete_mode {
            DeleteMode::Trash => {
                trash_dir = Some(self.inner.move_to_trash(
                    &path,
                    &abs,
                    std::time::SystemTime::now(),
                )?);
            }
            DeleteMode::Permanent if abs.is_dir() => {
                fs::remove_dir_all(&abs).map_err(io_err(&abs))?
            }
            DeleteMode::Permanent => fs::remove_file(&abs).map_err(io_err(&abs))?,
        }
        let removed = if in_attachments {
            self.prune_attachment_parents(path)
        } else {
            path
        };
        self.inner.sync(Scope::Paths(&[removed]), Origin::Local)?;
        drop(guard);
        // Deletion already succeeded. If reference checks fail, keep the attachments.
        let _ = self.remove_unused_attachments(attachments, trash_dir.as_deref(), permanent);
        Ok(())
    }

    /// Rename or move a file or folder. With `update_links`, links that
    /// resolved to a moved file are rewritten to keep resolving to it, and
    /// moved notes' own relative Markdown links are rewritten to keep working.
    pub fn rename(&self, from: &str, to: &str, update_links: bool) -> Result<RenameReport> {
        let from = self.inner.disk_path(from, false)?;
        let to = self.inner.disk_path(to, true)?;
        let inner = &self.inner;
        let (from_abs, to_abs) = (inner.root.join(&from), inner.root.join(&to));
        if update_links {
            // Linking notes are found through the index: wait for the first
            // index to list them, not for it to read them all.
            inner.wait_for_listing();
        }
        let _g = inner.lock_mutate();
        inner.require_root()?;
        if !exists(&from_abs) {
            return Err(Error::NotFound(from));
        }
        // A case- or Unicode-form-only rename names the same file, so the
        // target "exists". On a case-sensitive volume it may be another file.
        let case_only = from != to && paths::fold(&from) == paths::fold(&to);
        if case_only && exists(&to_abs) && !same_file(&from_abs, &to_abs) {
            return Err(Error::AlreadyExists(to));
        }
        if paths::is_within(&to, &from) || (exists(&to_abs) && !case_only) {
            return Err(Error::AlreadyExists(to));
        }

        // 1. Plan edits against the pre-rename state.
        let plans = if update_links {
            inner.plan_rewrites(&from, &to)?
        } else {
            Vec::new()
        };

        // 2. Move on disk without clobbering anything that appeared meanwhile.
        let new_folders = first_missing(&inner.root, &to);
        if let Some(dir) = to_abs.parent() {
            fs::create_dir_all(dir).map_err(io_err(dir))?;
        }
        let moved = if case_only {
            fs::rename(&from_abs, &to_abs)
        } else {
            rename_noclobber(&from_abs, &to_abs)
        };
        moved.map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => Error::AlreadyExists(to.clone()),
            _ => Error::Io {
                path: from_abs.clone(),
                source: e,
            },
        })?;

        // 3. Update the stores. A file whose kind changes (`.txt` -> `.md`) is
        // re-read as a new file; otherwise rows move and keep their ids.
        let kind_changes =
            to_abs.is_file() && paths::kind_of_file(&from) != paths::kind_of_file(&to);
        let (mut srcs, keys) = if kind_changes {
            // The index sees a removal and an addition; the observer, a move.
            inner.note_moved(&from, &to);
            inner.sync(Scope::Paths(&[from.clone(), to.clone()]), Origin::Local)?;
            (
                Vec::new(),
                vec![paths::link_key(&from), paths::link_key(&to)],
            )
        } else {
            inner.with_search_dirty(|| {
                inner.index.write(|tx| tx.rename(&from, &to))?;
                inner.remap_moved(&from, &to)
            })?
        };
        if new_folders != to {
            inner.sync(Scope::Paths(&[new_folders]), Origin::Local)?;
        }

        // 4. Rewrite link text (short names chosen against the post-rename
        // state), reindex those notes, and re-resolve what the move touched.
        let (rewritten, skipped) = inner.rewrite_planned(plans);
        if !rewritten.is_empty() {
            inner.sync(Scope::Paths(&rewritten), Origin::Local)?;
        }
        srcs.extend(rewritten.iter().cloned());
        inner
            .index
            .resolve_links(&inner.resolver.read(), &LinkScope::Targeted { srcs, keys })?;
        Ok(RenameReport { rewritten, skipped })
    }
}

/// Link edits for one note, planned before a rename and applied after it.
pub(crate) struct Plan {
    /// The note's path after the rename.
    pub src: String,
    /// The note's text when the plan was made.
    pub text: String,
    pub edits: Vec<Edit>,
}

/// One planned link edit.
pub(crate) struct Edit {
    /// Byte range of the link's target text.
    pub span: Range<usize>,
    /// Target path after the rename.
    pub target: String,
    /// `[[wiki]]` syntax, as opposed to a Markdown link.
    pub wiki: bool,
    /// Leave the text alone if it still resolves to `target` after the
    /// rename (a moved note's bare wikilinks to notes that stay put).
    pub only_if_retargeted: bool,
}

impl Inner {
    /// Plan the link edits a move of `from` to `to` needs: links into the
    /// moved files, and moved notes' own relative Markdown links. Linking
    /// notes are found through the index; while the first index runs, the
    /// notes it has not reached yet (and those others saved before it knew
    /// every file) are read as well. Caller holds `mutate`.
    fn plan_rewrites(&self, from: &str, to: &str) -> Result<Vec<Plan>> {
        let map = |p: &str| {
            if paths::is_within(p, from) {
                format!("{to}{}", &p[from.len()..])
            } else {
                p.to_string()
            }
        };
        let mut sources: std::collections::BTreeSet<String> =
            self.index.linking_sources(from)?.into_iter().collect();
        sources.extend(self.index.notes_under(from)?);
        // A bare name elsewhere may switch to (or away from) a moved file
        // that shares it: notes with links by the moved files' names.
        let keys: std::collections::BTreeSet<String> = self
            .index
            .stamps_under(from)?
            .into_iter()
            .filter(|(_, s)| s.kind != FileKind::Folder)
            .flat_map(|(p, _)| [paths::link_key(&p), paths::link_key(&map(&p))])
            .collect();
        let keys: Vec<String> = keys.into_iter().collect();
        sources.extend(self.index.sources_linking_keys(&keys)?);
        sources.extend(self.index.unindexed_notes()?);
        let touched: Vec<String> = match self.touched.lock().as_ref() {
            Some(t) => t.paths().map(String::from).collect(),
            None => Vec::new(),
        };
        for t in &touched {
            sources.extend(self.index.notes_under(t)?);
        }
        let sources: Vec<String> = sources.into_iter().collect();
        let r = self.resolver.read();
        // Reading and parsing may cover thousands of notes the first index
        // has not reached: in parallel.
        let plans = sources.par_iter().filter_map(|src| {
            let text = fs::read_to_string(self.root.join(src)).ok()?;
            let edits: Vec<_> = parse::parse_for_index(&text)
                .links
                .into_iter()
                .filter(|l| !l.target.is_empty())
                .filter_map(|l| {
                    let target = r.resolve(src, &l.target, !l.is_wiki_syntax)?;
                    // Wikilinks are by name or vault path: links into the move
                    // change. Relative paths (Markdown, `./` wikilinks) also
                    // change when the source itself moves. A name may come to
                    // mean another file when its note moves (a match beside
                    // its note wins) or when a file of that name moves (a
                    // nearer or shorter one wins): rewritten only if so.
                    let src_moves = paths::is_within(src, from);
                    let relative = links::is_relative(!l.is_wiki_syntax, &l.target);
                    let into_move = paths::is_within(&target, from);
                    let name_moves = l.is_wiki_syntax
                        && !relative
                        && keys.binary_search(&paths::link_key(&l.target)).is_ok();
                    (into_move || src_moves || name_moves).then(|| Edit {
                        span: l.target_span,
                        target: map(&target),
                        wiki: l.is_wiki_syntax,
                        only_if_retargeted: !into_move && !relative,
                    })
                })
                .collect();
            (!edits.is_empty()).then(|| Plan {
                src: map(src),
                text,
                edits,
            })
        });
        Ok(plans.collect())
    }

    /// Apply planned edits. A note whose text changed since planning (another
    /// app saved it), or that can't be written, is left alone and reported as
    /// skipped; the others are still rewritten.
    pub(crate) fn rewrite_planned(&self, plans: Vec<Plan>) -> (Vec<String>, Vec<String>) {
        // Each write waits on its own barrier: in parallel, as planning is.
        let outcomes: Vec<_> = plans
            .into_par_iter()
            .map(|plan| {
                let abs = self.root.join(&plan.src);
                if fs::read_to_string(&abs).ok().as_deref() != Some(plan.text.as_str()) {
                    return Err(plan.src);
                }
                let edits: Vec<(Range<usize>, String)> = {
                    let r = self.resolver.read();
                    plan.edits
                        .into_iter()
                        .filter(|e| {
                            let written = &plan.text[e.span.clone()];
                            !e.only_if_retargeted
                                || r.resolve(&plan.src, written, !e.wiki).as_deref()
                                    != Some(e.target.as_str())
                        })
                        .map(|e| {
                            let new = if e.wiki {
                                rewrite::wiki_target(&e.target, &plan.src, &r)
                            } else {
                                rewrite::markdown_target(&e.target, &plan.src)
                            };
                            (e.span, new)
                        })
                        .collect()
                };
                let new_text = rewrite::apply(&plan.text, edits);
                if new_text == plan.text {
                    return Ok(None);
                }
                // Told only once written: a skipped note keeps no version.
                match atomic_write(&abs, new_text.as_bytes()) {
                    Ok(()) => {
                        self.note_before(&plan.src, plan.text.as_bytes());
                        Ok(Some(plan.src))
                    }
                    Err(_) => Err(plan.src),
                }
            })
            .collect();
        let (mut rewritten, mut skipped) = (Vec::new(), Vec::new());
        for outcome in outcomes {
            match outcome {
                Ok(Some(src)) => rewritten.push(src),
                Ok(None) => {}
                Err(src) => skipped.push(src),
            }
        }
        (rewritten, skipped)
    }

    /// Run a change to the SQLite index and the search index with the
    /// `search_dirty` flag set, so a crash in between makes the next open
    /// rebuild both. On error the flag stays set.
    pub(crate) fn with_search_dirty<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let _dirty_guard = self.index.dirty_guard();
        self.index.set_search_dirty(true)?;
        let out = f()?;
        drop(_dirty_guard);
        self.index.set_search_dirty(false)?;
        Ok(out)
    }
}

/// Open `path` for reading if it is a regular file, checked on the opened
/// handle (a FIFO swapped in after a check could block a copy forever).
/// Anything else fails with `InvalidInput`.
fn open_regular(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Non-blocking, so opening a FIFO doesn't wait for a writer.
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let f = opts.open(path)?;
    if !f.metadata()?.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    Ok(f)
}

/// Copy `src` to the new file `dst`, made durable before a later rename.
/// On APFS the copy is a clone (instant, and shares blocks).
fn copy_to_new(src: &fs::File, dst: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::fd::AsRawFd;
        use std::os::unix::ffi::OsStrExt;
        if let Ok(d) = CString::new(dst.as_os_str().as_bytes()) {
            // SAFETY: `src` is an open file and `d` a valid NUL-terminated path.
            if unsafe { libc::fclonefileat(src.as_raw_fd(), libc::AT_FDCWD, d.as_ptr(), 0) } == 0 {
                return sync_before_rename(&fs::File::open(dst)?);
            }
        }
    }
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dst)?;
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        // A copy-on-write clone where the filesystem shares blocks (btrfs,
        // xfs, bcachefs): instant whatever the size. Where it doesn't
        // (ext4), the copy below still stays in the kernel
        // (copy_file_range).
        const FICLONE: libc::c_ulong = 0x40049409;
        // SAFETY: both are open files, `out` writable and `src` readable.
        if unsafe { libc::ioctl(out.as_raw_fd(), FICLONE, src.as_raw_fd()) } == 0 {
            return sync_before_rename(&out);
        }
    }
    std::io::copy(&mut &*src, &mut out)?;
    sync_before_rename(&out)
}

/// Copy folder `src` to the new folder `dst`: its files and subfolders, but
/// not hidden ones (the vault ignores those), symlinks or other special files.
fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_str().is_none_or(|n| n.starts_with('.')) {
            continue;
        }
        let kind = entry.file_type()?; // the entry itself, not a link's target
        if kind.is_dir() {
            copy_tree(&entry.path(), &dst.join(&name))?;
        } else if kind.is_file() {
            match open_regular(&entry.path()) {
                Ok(file) => copy_to_new(&file, &dst.join(&name))?,
                // Swapped for something else since it was listed.
                Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {}
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::metadata(a), fs::metadata(b)) {
            (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(a), fs::canonicalize(b)) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        }
    }
}

/// `rename` that fails with `AlreadyExists` instead of replacing `to`.
pub(crate) fn rename_noclobber(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let invalid = |e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e);
        let f = CString::new(from.as_os_str().as_bytes()).map_err(invalid)?;
        let t = CString::new(to.as_os_str().as_bytes()).map_err(invalid)?;
        // SAFETY: both are valid NUL-terminated paths.
        if unsafe { libc::renamex_np(f.as_ptr(), t.as_ptr(), libc::RENAME_EXCL) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let invalid = |e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e);
        let f = CString::new(from.as_os_str().as_bytes()).map_err(invalid)?;
        let t = CString::new(to.as_os_str().as_bytes()).map_err(invalid)?;
        // SAFETY: both are valid NUL-terminated paths; AT_FDCWD resolves
        // them against the current directory, as fs::rename does.
        let r = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                f.as_ptr(),
                libc::AT_FDCWD,
                t.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if r == 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error();
        // A kernel or filesystem without it (ENOSYS, EINVAL): the check-then-
        // rename below then, race and all. Anything else is a real failure
        // (EEXIST being the point of it).
        if !matches!(e.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EINVAL)) {
            return Err(e);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if exists(to) {
            return Err(std::io::ErrorKind::AlreadyExists.into());
        }
        fs::rename(from, to)
    }
}
