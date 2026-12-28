//! The vault as it was when each copilot turn began, so asking a message
//! again (Retry, an edit, /undo) puts back everything the agent changed:
//! its edit tools' changes and what its shell commands wrote alike.
//!
//! `take` clones every file (APFS clones: no bytes copied) under the cache,
//! with a list of each one's length and modification time. `close`, when the
//! turn ends, finds the files that differ, keeping a clone of each as the
//! turn left it. `revert` puts each back as it was before the turn, unless
//! it has changed since (then it's left as it is).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "macos"))]
use std::time::UNIX_EPOCH;
use std::time::{Duration, SystemTime};

#[cfg(not(target_os = "macos"))]
use orchid_core::is_dataless;
use orchid_core::is_ignored;
#[cfg(target_os = "macos")]
use orchid_core::{BulkKind, child_path, read_dir_bulk};
use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "macos"))]
use walkdir::WalkDir;

/// Checkpoints older than this go.
const KEPT_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const BEFORE: &str = "before";
const AFTER: &str = "after";
const MANIFEST: &str = "manifest.json";
const CHANGES: &str = "changes.json";
/// The biggest file whose change is shown line by line.
const SHOWN_MAX: u64 = 512 * 1024;

/// A file a copilot turn changed: its text before and after (`None`: it
/// wasn't there; both `None`: it isn't text, or is too big to show).
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TurnFile {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

pub struct Checkpoints {
    dir: PathBuf,
}

/// A file's length and modification time (ns), to spot changes cheaply.
type Stamp = (u64, u128);

#[derive(Serialize, Deserialize)]
struct Change {
    path: String,
    before: bool,
    after: bool,
}

/// What `revert` did: files put back, files left as they are (changed
/// since), and files the turn made (unchanged since) for the caller to
/// put in the Trash.
#[derive(Debug, Default, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Reverted {
    pub undone: Vec<String>,
    pub kept: Vec<String>,
    pub created: Vec<String>,
}

fn write_manifest(at: &Path, manifest: &HashMap<String, Stamp>) -> std::io::Result<()> {
    let json = serde_json::to_vec(manifest)?;
    let bytes = if json.len() >= 4096 {
        zstd::bulk::compress(&json, 1)?
    } else {
        json
    };
    fs::write(at.join(MANIFEST), bytes)
}

fn read_manifest(at: &Path) -> std::io::Result<HashMap<String, Stamp>> {
    let bytes = fs::read(at.join(MANIFEST))?;
    // Older checkpoints and small vaults store plain JSON.
    let json = if bytes.starts_with(&crate::history::ZSTD_MAGIC) {
        zstd::stream::decode_all(bytes.as_slice())?
    } else {
        bytes
    };
    Ok(serde_json::from_slice(&json)?)
}

impl Checkpoints {
    pub fn new(cache: &Path) -> Self {
        Self {
            dir: cache.join("turns"),
        }
    }

    pub fn prune(&self) {
        prune(&self.dir);
    }

    fn at(&self, key: &str) -> std::io::Result<PathBuf> {
        let ok = !key.is_empty()
            && key.len() <= 64
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !ok {
            return Err(std::io::Error::other(format!("bad checkpoint key {key:?}")));
        }
        Ok(self.dir.join(key))
    }

    /// Keep the vault at `root` as it is now, as checkpoint `key`.
    pub fn take(&self, root: &Path, key: &str) -> std::io::Result<()> {
        let at = self.at(key)?;
        let before = at.join(BEFORE);
        fs::create_dir_all(&before)?;
        let mut manifest = HashMap::new();
        let mut dirs = HashSet::new();
        dirs.insert(before.clone());
        let (listed, mixed) = walk(root);
        // Clone the shallowest clean folder (one free of hidden dirs, symlinks,
        // or iCloud placeholders): if `Projects/Repo/.git` disqualifies
        // `Projects` and `Projects/Repo`, sibling `Projects/Notes` still clones
        // whole instead of copying file-by-file.
        let mut whole = HashSet::new();
        let mut tried = HashSet::new();
        let mut clean_dirs: Vec<Option<String>> = Vec::with_capacity(listed.len());
        for (rel, _) in &listed {
            let clean = shallowest_clean_dir(rel, &mixed).map(str::to_owned);
            if let Some(ref clean_dir) = clean
                && tried.insert(clean_dir.clone())
            {
                let dst = before.join(clean_dir);
                if let Some(parent) = dst.parent()
                    && !dirs.contains(parent)
                    && fs::create_dir_all(parent).is_ok()
                {
                    dirs.insert(parent.to_path_buf());
                }
                if clone_folder(&root.join(clean_dir), &dst) {
                    whole.insert(clean_dir.clone());
                }
            }
            clean_dirs.push(clean);
        }
        for ((rel, stamp), clean) in listed.into_iter().zip(clean_dirs) {
            let cloned = clean.as_deref().is_some_and(|dir| whole.contains(dir));
            // Whole-folder APFS clones already copied every file inside `dir`
            // atomically; only files outside cloned folders need copying.
            let kept = cloned || copy_into(&root.join(&rel), &before.join(&rel), &mut dirs).is_ok();
            if kept {
                manifest.insert(rel, stamp);
            }
        }
        write_manifest(&at, &manifest)?;
        Ok(())
    }

    /// The turn ended: the files that differ from checkpoint `key` (vault
    /// paths), each kept as it is now.
    pub fn close(&self, root: &Path, key: &str) -> std::io::Result<Vec<String>> {
        let at = self.at(key)?;
        let manifest = read_manifest(&at)?;
        let before = at.join(BEFORE);
        let after = at.join(AFTER);
        let mut changes = Vec::new();
        let mut seen = HashSet::new();
        let mut dirs = HashSet::new();
        for (rel, stamp) in files(root) {
            seen.insert(rel.clone());
            let changed = match manifest.get(&rel) {
                None => true,
                Some(was) if *was == stamp => false,
                Some(was) if was.0 != stamp.0 => true,
                // Touched: changed only if the bytes differ.
                Some(_) => files_differ(&root.join(&rel), &before.join(&rel)),
            };
            if !changed {
                continue;
            }
            if copy_into(&root.join(&rel), &after.join(&rel), &mut dirs).is_ok() {
                changes.push(Change {
                    before: manifest.contains_key(&rel),
                    after: true,
                    path: rel,
                });
            }
        }
        for rel in manifest.keys().filter(|rel| !seen.contains(*rel)) {
            changes.push(Change {
                path: rel.clone(),
                before: true,
                after: false,
            });
        }
        if changes.is_empty() {
            // Nothing changed during the turn: rename and drop off-thread so
            // read-only turns don't block on O(N) unlinks in large vaults.
            let old = at.with_extension("old");
            if fs::rename(&at, &old).is_ok() {
                std::thread::spawn(move || {
                    let _ = fs::remove_dir_all(old);
                });
            } else {
                let _ = fs::remove_dir_all(&at);
            }
            return Ok(Vec::new());
        }
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        fs::write(at.join(CHANGES), serde_json::to_vec(&changes)?)?;
        // Only the changed files' clones are needed again.
        if changes.len() * 4 < manifest.len() {
            // Moving the few changed files into a fresh directory, swapping it
            // into `before`, and deleting the old tree off-thread avoids O(N)
            // sequential `remove_file` calls on large vaults.
            let kept = at.join("before.kept");
            let old = at.join("before.old");
            let mut kept_dirs = HashSet::new();
            let mut ok = fs::create_dir_all(&kept).is_ok();
            if ok {
                kept_dirs.insert(kept.clone());
                for c in changes.iter().filter(|c| c.before) {
                    let src = before.join(&c.path);
                    let dst = kept.join(&c.path);
                    if let Some(parent) = dst.parent()
                        && !kept_dirs.contains(parent)
                    {
                        if fs::create_dir_all(parent).is_err() {
                            ok = false;
                            break;
                        }
                        kept_dirs.insert(parent.to_path_buf());
                    }
                    if fs::rename(&src, &dst).is_err()
                        && copy_into(&src, &dst, &mut kept_dirs).is_err()
                    {
                        ok = false;
                        break;
                    }
                }
            }
            if ok && fs::rename(&before, &old).is_ok() {
                if fs::rename(&kept, &before).is_ok() {
                    std::thread::spawn(move || {
                        let _ = fs::remove_dir_all(old);
                    });
                } else {
                    let _ = fs::rename(&old, &before);
                    let _ = fs::remove_dir_all(&kept);
                }
            } else {
                let _ = fs::remove_dir_all(&kept);
                let changed: HashSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
                for rel in manifest
                    .keys()
                    .filter(|rel| !changed.contains(rel.as_str()))
                {
                    let _ = fs::remove_file(before.join(rel));
                }
            }
        } else {
            let changed: HashSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
            for rel in manifest
                .keys()
                .filter(|rel| !changed.contains(rel.as_str()))
            {
                let _ = fs::remove_file(before.join(rel));
            }
        }
        Ok(changes.into_iter().map(|c| c.path).collect())
    }

    /// Each file the turn of checkpoint `key` changed, as it was before and
    /// as the turn left it.
    pub fn diff(
        &self,
        key: &str,
        paths: Option<&HashSet<String>>,
    ) -> std::io::Result<Vec<TurnFile>> {
        let at = self.at(key)?;
        let changes: Vec<Change> = serde_json::from_slice(&fs::read(at.join(CHANGES))?)?;
        let side = |folder: &str, there: bool, path: &str| {
            if there {
                shown_text(&at.join(folder).join(path)).map(Some)
            } else {
                Some(None)
            }
        };
        Ok(changes
            .into_iter()
            .filter(|c| paths.is_none_or(|selected| selected.contains(&c.path)))
            .map(|c| {
                let (before, after) = side(BEFORE, c.before, &c.path)
                    .zip(side(AFTER, c.after, &c.path))
                    .unwrap_or_default();
                TurnFile {
                    path: c.path,
                    before,
                    after,
                }
            })
            .collect())
    }

    /// Put back what the turn of checkpoint `key` changed, but for files
    /// changed since it ended; only files in `paths` when given.
    pub fn revert(
        &self,
        root: &Path,
        key: &str,
        paths: Option<&HashSet<String>>,
    ) -> std::io::Result<Reverted> {
        let at = self.at(key)?;
        let changes: Vec<Change> = serde_json::from_slice(&fs::read(at.join(CHANGES))?)?;
        let mut out = Reverted::default();
        for change in changes
            .into_iter()
            .filter(|c| paths.is_none_or(|selected| selected.contains(&c.path)))
        {
            let file = root.join(&change.path);
            let unchanged = if change.after {
                !files_differ(&file, &at.join(AFTER).join(&change.path))
            } else {
                fs::symlink_metadata(&file).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            };
            if !unchanged {
                out.kept.push(change.path);
                continue;
            }
            if !change.before {
                out.created.push(change.path);
                continue;
            }
            // Written in place, not cloned: the file keeps its inode for watchers.
            let was = fs::read(at.join(BEFORE).join(&change.path))?;
            if let Some(parent) = file.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&file, was)?;
            out.undone.push(change.path);
        }
        Ok(out)
    }
}

/// The text of the file at `path`, if it is text and short enough to show.
fn shown_text(path: &Path) -> Option<String> {
    if fs::metadata(path).ok()?.len() > SHOWN_MAX {
        return None;
    }
    fs::read_to_string(path)
        .ok()
        .filter(|text| !text.contains('\0'))
}

/// Clone `from` to `to`, making `to`'s folder once per unique directory.
fn copy_into(from: &Path, to: &Path, dirs: &mut HashSet<PathBuf>) -> std::io::Result<()> {
    if let Some(parent) = to.parent()
        && !dirs.contains(parent)
    {
        fs::create_dir_all(parent)?;
        dirs.insert(parent.to_path_buf());
    }
    fs::copy(from, to).map(drop)
}

/// Clone folder `from` to `to` with all it holds, in one go (APFS); false
/// if it can't be (then nothing is left at `to`).
#[cfg(target_os = "macos")]
fn clone_folder(from: &Path, to: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let (Ok(src), Ok(dst)) = (
        CString::new(from.as_os_str().as_bytes()),
        CString::new(to.as_os_str().as_bytes()),
    ) else {
        return false;
    };
    /// clonefile(2)'s: don't follow a link at `from`.
    const CLONE_NOFOLLOW: u32 = 1;
    // SAFETY: both are valid NUL-terminated paths for the call's duration.
    let ok = unsafe { libc::clonefile(src.as_ptr(), dst.as_ptr(), CLONE_NOFOLLOW) } == 0;
    if !ok {
        let _ = fs::remove_dir_all(to);
    }
    ok
}

#[cfg(not(target_os = "macos"))]
fn clone_folder(_from: &Path, _to: &Path) -> bool {
    false
}

/// Every file in the vault, as the vault has them (no hidden ones but the
/// top-level attachments folder), by vault path, with its stamp. Files iCloud
/// holds only in the cloud are left out: reading them would download them.
fn files(root: &Path) -> Vec<(String, Stamp)> {
    walk(root).0
}

type WalkPart = (Vec<(String, Stamp)>, HashSet<String>);

/// Mark every ancestor folder of `rel` as un-clonable as a whole unit.
fn mark_mixed(mixed: &mut HashSet<String>, rel: &str) {
    let mut cur = rel;
    while let Some((parent, _)) = cur.rsplit_once('/') {
        if !mixed.insert(parent.to_owned()) {
            break;
        }
        cur = parent;
    }
}

fn shallowest_clean_dir<'a>(rel: &'a str, mixed: &HashSet<String>) -> Option<&'a str> {
    for (idx, b) in rel.bytes().enumerate() {
        if b == b'/' {
            let dir = &rel[..idx];
            if !mixed.contains(dir) {
                return Some(dir);
            }
        }
    }
    None
}

fn read_full(f: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    use std::io::Read;
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

/// Stream-compare two files in 256 KiB chunks so large touched files aren't
/// loaded completely into memory.
fn files_differ(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (fs::File::open(a), fs::File::open(b)) else {
        return true;
    };
    let (Ok(ma), Ok(mb)) = (fa.metadata(), fb.metadata()) else {
        return true;
    };
    if !ma.is_file() || !mb.is_file() || ma.len() != mb.len() {
        return true;
    }
    let size = ma.len().clamp(1, 256 * 1024) as usize;
    let mut ba = vec![0u8; size];
    let mut bb = vec![0u8; size];
    loop {
        let (Ok(na), Ok(nb)) = (read_full(&mut fa, &mut ba), read_full(&mut fb, &mut bb)) else {
            return true;
        };
        if na != nb || ba[..na] != bb[..nb] {
            return true;
        }
        if na == 0 {
            return false;
        }
    }
}

#[cfg(target_os = "macos")]
fn scan_dir_bulk(
    abs_dir: &Path,
    rel_dir: &str,
    out: &mut Vec<(String, Stamp)>,
    mixed: &mut HashSet<String>,
    subdirs: &mut Vec<(PathBuf, String)>,
) {
    read_dir_bulk(abs_dir, |e| {
        let rel = child_path(rel_dir, e.name);
        let mut unclonable = |rel: String| {
            if rel_dir.is_empty() {
                mixed.insert(rel);
            } else {
                mark_mixed(mixed, &rel);
            }
        };
        match (is_ignored(&rel), e.kind) {
            (true, BulkKind::Folder) => unclonable(rel),
            // (A hidden file, like Finder's .DS_Store, costs nothing to clone.)
            (true, _) => {}
            (false, BulkKind::Folder) => subdirs.push((abs_dir.join(e.name), rel)),
            (false, BulkKind::File) if !e.dataless => {
                out.push((rel, (e.size, e.mtime_ns as u128)));
            }
            (false, _) => unclonable(rel),
        }
    });
}

#[cfg(target_os = "macos")]
fn walk_subtree_bulk(start_abs: PathBuf, start_rel: String) -> WalkPart {
    let mut out = Vec::new();
    let mut mixed = HashSet::new();
    let mut stack = vec![(start_abs, start_rel)];
    while let Some((abs_dir, rel_dir)) = stack.pop() {
        scan_dir_bulk(&abs_dir, &rel_dir, &mut out, &mut mixed, &mut stack);
    }
    (out, mixed)
}

/// `files`, and the folders holding anything else (hidden folders, links, files
/// only in the cloud), which can't be cloned whole.
#[cfg(target_os = "macos")]
fn walk(root: &Path) -> WalkPart {
    let mut out = Vec::new();
    let mut mixed = HashSet::new();
    let mut subdirs = Vec::new();
    scan_dir_bulk(root, "", &mut out, &mut mixed, &mut subdirs);
    let max_workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);
    // Peel up to two shallow levels when most folders sit under 1-2 top-level
    // roots so parallel workers fan out across all subtrees.
    for _ in 0..2 {
        if subdirs.is_empty() || subdirs.len() >= max_workers {
            break;
        }
        let level = std::mem::take(&mut subdirs);
        for (abs_dir, rel_dir) in level {
            scan_dir_bulk(&abs_dir, &rel_dir, &mut out, &mut mixed, &mut subdirs);
        }
    }
    if subdirs.len() <= 1 {
        for (abs_dir, rel_dir) in subdirs {
            let (f, m) = walk_subtree_bulk(abs_dir, rel_dir);
            out.extend(f);
            mixed.extend(m);
        }
        return (out, mixed);
    }
    let workers = max_workers.min(subdirs.len());
    let next = std::sync::atomic::AtomicUsize::new(0);
    let parts: Vec<WalkPart> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                let subdirs = &subdirs;
                let next = &next;
                s.spawn(move || {
                    let mut local_files = Vec::new();
                    let mut local_mixed = HashSet::new();
                    let mut stack = Vec::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((abs_dir, rel_dir)) = subdirs.get(i) else {
                            break;
                        };
                        stack.push((abs_dir.clone(), rel_dir.clone()));
                        while let Some((d_abs, d_rel)) = stack.pop() {
                            scan_dir_bulk(
                                &d_abs,
                                &d_rel,
                                &mut local_files,
                                &mut local_mixed,
                                &mut stack,
                            );
                        }
                    }
                    (local_files, local_mixed)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });
    for (f, m) in parts {
        out.extend(f);
        mixed.extend(m);
    }
    (out, mixed)
}

#[cfg(not(target_os = "macos"))]
fn walk_subtree(root: &Path, start: &Path) -> WalkPart {
    let mut mixed = HashSet::new();
    let mut hidden = HashSet::new();
    let walk = WalkDir::new(start).into_iter().filter_entry(|e| {
        let rel = e.path().strip_prefix(root).ok().and_then(Path::to_str);
        let Some(rel) = rel.map(|r| r.replace('\\', "/")) else {
            return true;
        };
        let ignored = is_ignored(&rel);
        // (A hidden file, like Finder's .DS_Store, costs nothing to clone.)
        if ignored && e.file_type().is_dir() {
            mark_mixed(&mut hidden, &rel);
        }
        !ignored
    });
    let mut out = Vec::new();
    for entry in walk.flatten() {
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let Some(rel) = rel.to_str() else { continue };
        let rel_norm = rel.replace('\\', "/");
        if entry.file_type().is_dir() {
            continue;
        }
        if !entry.file_type().is_file() {
            mark_mixed(&mut mixed, &rel_norm);
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if is_dataless(&meta) {
            mark_mixed(&mut mixed, &rel_norm);
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        out.push((rel_norm, (meta.len(), mtime)));
    }
    mixed.extend(hidden);
    (out, mixed)
}

/// `files`, and the top-level folders holding anything else (hidden
/// folders, links, files only in the cloud), which can't be cloned whole.
#[cfg(not(target_os = "macos"))]
fn walk(root: &Path) -> (Vec<(String, Stamp)>, HashSet<String>) {
    let Ok(entries) = fs::read_dir(root) else {
        return (Vec::new(), HashSet::new());
    };
    let mut out = Vec::new();
    let mut mixed = HashSet::new();
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(rel_os) = path.strip_prefix(root) else {
            continue;
        };
        let Some(rel) = rel_os.to_str() else { continue };
        let rel_norm = rel.replace('\\', "/");
        if is_ignored(&rel_norm) {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                mixed.insert(rel_norm);
            }
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            subdirs.push(path);
        } else if ft.is_file() {
            let Ok(meta) = entry.metadata() else { continue };
            if is_dataless(&meta) {
                mixed.insert(rel_norm);
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos());
            out.push((rel_norm, (meta.len(), mtime)));
        } else {
            mixed.insert(rel_norm);
        }
    }
    if subdirs.len() <= 1 {
        for dir in subdirs {
            let (files, m) = walk_subtree(root, &dir);
            out.extend(files);
            mixed.extend(m);
        }
        return (out, mixed);
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8)
        .min(subdirs.len());
    let next = std::sync::atomic::AtomicUsize::new(0);
    let parts: Vec<WalkPart> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                let subdirs = &subdirs;
                let next = &next;
                s.spawn(move || {
                    let mut local_files = Vec::new();
                    let mut local_mixed = HashSet::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(dir) = subdirs.get(i) else { break };
                        let (f, m) = walk_subtree(root, dir);
                        local_files.extend(f);
                        local_mixed.extend(m);
                    }
                    (local_files, local_mixed)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });
    for (f, m) in parts {
        out.extend(f);
        mixed.extend(m);
    }
    (out, mixed)
}

fn prune(dir: &Path) {
    let now = SystemTime::now();
    orchid_api::fs::prune_where(dir, |entry| {
        let leftover = entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.ends_with(".old"));
        leftover
            || entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| now.duration_since(t).unwrap_or_default() > KEPT_FOR)
    });
}

async fn with_checkpoints<R: tauri::Runtime, T: Send + 'static>(
    app: tauri::AppHandle<R>,
    f: impl FnOnce(&Checkpoints, &Path) -> std::io::Result<T> + Send + 'static,
) -> orchid_api::CmdResult<T> {
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let root = app
            .state::<crate::shell::Shell>()
            .vault()?
            .root()
            .to_path_buf();
        f(&app.state::<Checkpoints>(), &root).map_err(|e| orchid_api::CmdError::Io(e.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_take<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: String,
) -> orchid_api::CmdResult<()> {
    with_checkpoints(app, move |points, root| points.take(root, &key)).await
}

#[tauri::command]
pub async fn checkpoint_close<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: String,
) -> orchid_api::CmdResult<Vec<String>> {
    with_checkpoints(app, move |points, root| points.close(root, &key)).await
}

#[tauri::command]
pub async fn checkpoint_revert<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: String,
    paths: Option<HashSet<String>>,
) -> orchid_api::CmdResult<Reverted> {
    with_checkpoints(app, move |points, root| {
        points.revert(root, &key, paths.as_ref())
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_diff<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: String,
    paths: Option<HashSet<String>>,
) -> orchid_api::CmdResult<Vec<TurnFile>> {
    with_checkpoints(app, move |points, _| points.diff(&key, paths.as_ref())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifests_round_trip_small_and_large_vaults() {
        let dir = tempfile::tempdir().unwrap();
        for count in [1, 1000] {
            let entries = (0..count)
                .map(|i| (format!("notes/file-{i}.md"), (i, 1234567890123456789)))
                .collect();
            write_manifest(dir.path(), &entries).unwrap();
            assert_eq!(read_manifest(dir.path()).unwrap(), entries);
            if count > 1 {
                assert!(fs::metadata(dir.path().join(MANIFEST)).unwrap().len() < 15000);
            }
        }
    }

    #[test]
    fn undo_checks_late_bytes_and_keeps_files_when_snapshot_is_missing() {
        let vault = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let points = Checkpoints::new(cache.path());
        let file = vault.path().join("large");
        fs::write(&file, "original").unwrap();
        points.take(vault.path(), "turn").unwrap();
        let mut data = vec![0; 600_000];
        fs::write(&file, &data).unwrap();
        points.close(vault.path(), "turn").unwrap();
        data[599_999] = 1;
        fs::write(&file, &data).unwrap();
        assert_eq!(
            points.revert(vault.path(), "turn", None).unwrap().kept,
            ["large"]
        );
        assert_eq!(fs::read(&file).unwrap(), data);
        fs::remove_file(&file).unwrap();
        fs::remove_file(points.at("turn").unwrap().join("after/large")).unwrap();
        assert_eq!(
            points.revert(vault.path(), "turn", None).unwrap().kept,
            ["large"]
        );
        assert!(!file.exists());
    }

    #[test]
    fn a_turns_changes_go_back_but_files_changed_since() {
        let (vault_dir, cache) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let vault = vault_dir.path();
        fs::create_dir_all(vault.join("notes")).unwrap();
        fs::write(vault.join("notes/a.md"), "a").unwrap();
        fs::write(vault.join("b.md"), "b").unwrap();
        fs::write(vault.join("gone.md"), "gone").unwrap();
        fs::write(vault.join("same.md"), "same").unwrap();
        let points = Checkpoints {
            dir: cache.path().join("turns"),
        };
        points.take(vault, "t1").unwrap();
        fs::write(vault.join("notes/a.md"), "a, by the agent").unwrap();
        fs::write(vault.join("b.md"), "b, by the agent").unwrap();
        fs::remove_file(vault.join("gone.md")).unwrap();
        fs::write(vault.join("new.md"), "new").unwrap();
        // Rewritten with the same bytes and a different mtime: no change.
        fs::write(vault.join("same.md"), "same").unwrap();
        fs::File::options()
            .write(true)
            .open(vault.join("same.md"))
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
        let changed = points.close(vault, "t1").unwrap();
        assert_eq!(changed, ["b.md", "gone.md", "new.md", "notes/a.md"]);
        // The user edits b.md afterwards: it stays.
        fs::write(vault.join("b.md"), "b, by the user").unwrap();
        let out = points.revert(vault, "t1", None).unwrap();
        assert_eq!(out.undone, ["gone.md", "notes/a.md"]);
        assert_eq!(out.kept, ["b.md"]);
        assert_eq!(out.created, ["new.md"]);
        assert_eq!(fs::read_to_string(vault.join("notes/a.md")).unwrap(), "a");
        assert_eq!(fs::read_to_string(vault.join("gone.md")).unwrap(), "gone");
        assert_eq!(
            fs::read_to_string(vault.join("b.md")).unwrap(),
            "b, by the user"
        );
        assert!(points.take(vault, "../x").is_err());
    }

    #[test]
    fn a_revert_can_be_limited_to_the_files_the_agent_changed() {
        let (vault_dir, cache) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let vault = vault_dir.path();
        fs::write(vault.join("a.md"), "a").unwrap();
        fs::write(vault.join("b.md"), "b").unwrap();
        let points = Checkpoints {
            dir: cache.path().join("turns"),
        };
        points.take(vault, "t1").unwrap();
        fs::write(vault.join("a.md"), "a, by the agent").unwrap();
        fs::write(vault.join("b.md"), "b, by the user").unwrap();
        assert_eq!(points.close(vault, "t1").unwrap(), ["a.md", "b.md"]);
        let selected: HashSet<String> = ["a.md".to_string()].into_iter().collect();
        let out = points.revert(vault, "t1", Some(&selected)).unwrap();
        assert_eq!(out.undone, ["a.md"]);
        assert!(out.kept.is_empty());
        assert_eq!(fs::read_to_string(vault.join("a.md")).unwrap(), "a");
        assert_eq!(
            fs::read_to_string(vault.join("b.md")).unwrap(),
            "b, by the user"
        );
    }

    #[test]
    fn a_checkpoint_keeps_vault_files_only() {
        let (vault_dir, cache) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let vault = vault_dir.path();
        for dir in ["plain/deep", "hidden/.cache"] {
            fs::create_dir_all(vault.join(dir)).unwrap();
        }
        for file in [
            "plain/deep/a.md",
            "hidden/b.md",
            "hidden/.cache/x",
            "top.md",
        ] {
            fs::write(vault.join(file), file).unwrap();
        }
        let points = Checkpoints {
            dir: cache.path().join("turns"),
        };
        points.take(vault, "t1").unwrap();
        let before = cache.path().join("turns/t1").join(BEFORE);
        for file in ["plain/deep/a.md", "hidden/b.md", "top.md"] {
            assert_eq!(fs::read_to_string(before.join(file)).unwrap(), file);
        }
        assert!(!before.join("hidden/.cache").exists());
        fs::write(vault.join("plain/deep/a.md"), "edited").unwrap();
        assert_eq!(points.close(vault, "t1").unwrap(), ["plain/deep/a.md"]);
        assert_eq!(
            points.revert(vault, "t1", None).unwrap().undone,
            ["plain/deep/a.md"]
        );
        assert_eq!(
            fs::read_to_string(vault.join("plain/deep/a.md")).unwrap(),
            "plain/deep/a.md"
        );
    }

    #[test]
    fn a_turns_changes_read_as_text_before_and_after() {
        let (vault_dir, cache) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let vault = vault_dir.path();
        fs::write(vault.join("a.md"), "a").unwrap();
        fs::write(vault.join("gone.md"), "gone").unwrap();
        fs::write(vault.join("photo.jpg"), [0xff, 0xd8, 0x00]).unwrap();
        let points = Checkpoints {
            dir: cache.path().join("turns"),
        };
        points.take(vault, "t1").unwrap();
        fs::write(vault.join("a.md"), "a, by a script").unwrap();
        fs::remove_file(vault.join("gone.md")).unwrap();
        fs::write(vault.join("new.md"), "new").unwrap();
        fs::write(vault.join("photo.jpg"), [0xff, 0xd8, 0x01, 0x02]).unwrap();
        points.close(vault, "t1").unwrap();
        let selected = HashSet::from(["new.md".to_owned(), "../outside".to_owned()]);
        let one = points.diff("t1", Some(&selected)).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].after.as_deref(), Some("new"));
        assert!(points.diff("t1", Some(&HashSet::new())).unwrap().is_empty());
        let files: Vec<_> = points
            .diff("t1", None)
            .unwrap()
            .into_iter()
            .map(|f| (f.path, f.before, f.after))
            .collect();
        let text = |t: &str| Some(t.to_owned());
        assert_eq!(
            files,
            [
                ("a.md".to_owned(), text("a"), text("a, by a script")),
                ("gone.md".to_owned(), text("gone"), None),
                ("new.md".to_owned(), None, text("new")),
                ("photo.jpg".to_owned(), None, None),
            ]
        );
    }
}
