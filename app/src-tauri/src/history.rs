//! Earlier versions of notes (and drawings), so an unwanted change (a lint, the copilot, a
//! sync clash, a slip) can be undone after the editor's undo is gone. Kept
//! under the app's data folder, never in the vault: one folder per note,
//! mirroring its vault path, holding one file per version.
//!
//! Every change is recorded. Orchid's own saves within `WINDOW` of a version
//! they started fold into it (typing doesn't make a version a second); a
//! change from outside (another app, the copilot's agent, iCloud) always
//! starts a new one, so the text just before it is kept, and so does a save
//! after `keep` (a restore or a lint). A deleted note's versions are set
//! aside, so a new note of the same name starts with none; they come back
//! if the note does from outside (the Trash, git, iCloud).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{RecvTimeoutError, Sender, unbounded};
use orchid_api::hash::vault_key;
use orchid_core::{FileKind, NoteObserver, Origin, is_source, kind_of_file, validate_path};
use serde::Serialize;
use walkdir::WalkDir;

/// Saves this soon after a version started go into it.
const WINDOW: Duration = Duration::from_secs(5 * 60);
/// Versions older than this are dropped (all but each note's latest).
const KEPT_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// At most this many versions per note: past it, the oldest go.
const MAX_VERSIONS: usize = 200;
/// A save replaced within `WINDOW` that had stood this long may be what
/// another machine was sent: kept beside the versions as `<ms>.base`, not
/// shown, for a sync's conflict copy to be merged by (`texts`).
const RESTED: Duration = Duration::from_secs(10);
/// At most this many of them per note.
const MAX_BASES: usize = 30;
/// Ends the name of a vault's folder of deleted notes' versions.
const REMOVED: &str = ".removed";

/// A version holds at most this much text: a bigger file (a data dump, a
/// log) keeps none.
const MAX_TEXT: usize = 1024 * 1024;

/// The files whose versions are kept: notes, source files and Excalidraw
/// drawings (JSON Orchid saves as they're drawn). The UI offers Note history
/// for the same ones (`isVersioned` in paths.ts). Not installed packages': a
/// code folder opened as a vault has thousands, none of them written here.
fn keeps(rel: &str) -> bool {
    !rel.split('/').any(|part| part == "node_modules")
        && (kind_of_file(rel) == FileKind::Note
            || is_source(rel)
            || Path::new(rel)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("excalidraw")))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct NoteVersion {
    /// Opaque; pass back to `note_version`.
    pub id: String,
    /// When the version last changed, in ms since the epoch.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub at: u64,
}

/// The versions on disk. Only `History`'s thread changes them, so one change
/// at a time and in the order the vaults told them.
#[derive(Clone)]
struct Store {
    dir: PathBuf,
}

/// A version file: named `<ms>-<l|s|e>-<raw_len>.md` (or legacy
/// `<ms>-<l|s|e>.md`), `l` for Orchid's own saves (which may fold into it),
/// `s` for one of those kept as it is (`keep`), `e` for the rest.
struct Version {
    started: u64,
    local: bool,
    /// Kept as it is (`s`).
    kept: bool,
    /// Uncompressed byte length encoded in the filename (None for legacy files).
    raw_len: Option<u64>,
    file: PathBuf,
}

/// Parse `<ms>-<l|s|e>.md` or `<ms>-<l|s|e>-<len>.md` into `(started_ms, kind, raw_len)`.
fn parse_version_name(name: &str) -> Option<(u64, char, Option<u64>)> {
    let stem = name.strip_suffix(".md")?;
    let (started, rest) = stem.split_once('-')?;
    let (kind, raw_len) = match rest.split_once('-') {
        Some((k, len)) => (k, Some(len.parse().ok()?)),
        None => (rest, None),
    };
    let mut chars = kind.chars();
    let k = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    Some((started.parse().ok()?, k, raw_len))
}

impl Store {
    fn new(data_dir: &Path) -> Store {
        Store {
            dir: data_dir.join("history"),
        }
    }

    fn vault_dir(&self, root: &Path) -> PathBuf {
        self.dir.join(vault_key(root))
    }

    fn removed_dir(&self, root: &Path) -> PathBuf {
        self.dir.join(vault_key(root) + REMOVED)
    }

    /// Where a vault path's versions go (a folder's: its notes'); `None` for
    /// a path that would leave the vault's folder.
    fn path_dir(&self, root: &Path, rel: &str) -> Option<PathBuf> {
        Some(self.vault_dir(root).join(validate_path(rel).ok()?))
    }

    fn note_dir(&self, root: &Path, rel: &str) -> Option<PathBuf> {
        keeps(rel).then(|| self.path_dir(root, rel))?
    }

    /// The note's versions, oldest first.
    fn versions(dir: &Path) -> Vec<Version> {
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut versions: Vec<Version> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let (started, kind, raw_len) = parse_version_name(&name)?;
                Some(Version {
                    started,
                    local: kind == 'l',
                    kept: kind == 's',
                    raw_len,
                    file: entry.path(),
                })
            })
            .collect();
        versions.sort_by_key(|v| v.started);
        versions
    }

    /// Keep `text` as the note's latest version, unless it already is. A
    /// change from outside to a note with no versions brings back those set
    /// aside when it was deleted.
    fn record(&self, root: &Path, rel: &str, text: &str, origin: Origin, now: SystemTime) {
        let Some(dir) = self.note_dir(root, rel) else {
            return;
        };
        let (versions, kind) = match origin {
            Origin::Local => (Self::versions(&dir), 'l'),
            Origin::External => (self.versions_or_revived(root, rel, &dir), 'e'),
        };
        Self::put(&dir, versions, text, kind, now);
    }

    /// `text` is what the note held before Orchid changed it.
    fn before(&self, root: &Path, rel: &str, text: &str, now: SystemTime) {
        if let Some(dir) = self.note_dir(root, rel) {
            Self::put(&dir, Self::versions(&dir), text, 'e', now);
        }
    }

    /// Any text file's: asked for by name, unlike the versions made as files
    /// change (text that couldn't be saved can be a source file's).
    fn keep(&self, root: &Path, rel: &str, text: &str, now: SystemTime) {
        let Some(dir) = self.path_dir(root, rel) else {
            return;
        };
        let versions = Self::versions(&dir);
        match versions.last() {
            Some(v) if v.local && same_text(v, text) => {
                let _ = fs::rename(
                    &v.file,
                    dir.join(format!("{}-s-{}.md", v.started, text.len())),
                );
            }
            _ => Self::put(&dir, versions, text, 's', now),
        }
    }

    /// `text` as the latest of `versions` (`dir`'s),
    /// folded into the latest if both are `l` and close together.
    fn put(dir: &Path, versions: Vec<Version>, text: &str, kind: char, now: SystemTime) {
        let latest = versions.last();
        if text.len() > MAX_TEXT || latest.is_some_and(|v| same_text(v, text)) {
            return;
        }
        let now_ms = ms(now);
        let fold = latest.filter(|v| {
            kind == 'l' && v.local && now_ms.saturating_sub(v.started) < WINDOW.as_millis() as u64
        });
        let (file, replace) = match fold {
            Some(v) => {
                let next = dir.join(format!("{}-{kind}-{}.md", v.started, text.len()));
                let old = (next != v.file).then(|| v.file.clone());
                (next, old)
            }
            None => {
                // Never before the latest (a clock set back would hide the new one).
                let started = latest.map_or(now_ms, |v| now_ms.max(v.started + 1));
                (
                    dir.join(format!("{started}-{kind}-{}.md", text.len())),
                    None,
                )
            }
        };
        if let Some(v) = fold {
            Self::keep_rested(dir, v, now);
        }
        if write_version_file(&file, text).is_err() {
            return;
        }
        // When it changed, not when this thread got to it.
        if let Ok(f) = fs::File::options().write(true).open(&file) {
            let _ = f.set_modified(now);
        }
        if let Some(old) = replace {
            let _ = fs::remove_file(old);
        }
        if fold.is_none() && versions.len() + 1 > MAX_VERSIONS {
            for v in &versions[..versions.len() + 1 - MAX_VERSIONS] {
                let _ = fs::remove_file(&v.file);
            }
        }
    }

    /// Before `version` is replaced: its text, if it stood for `RESTED`.
    fn keep_rested(dir: &Path, version: &Version, now: SystemTime) {
        let Ok(saved) = fs::metadata(&version.file).and_then(|m| m.modified()) else {
            return;
        };
        if now.duration_since(saved).unwrap_or_default() < RESTED {
            return;
        }
        let _ = fs::copy(&version.file, dir.join(format!("{}.base", ms(saved))));
        let bases = Self::bases(dir);
        for (_, old) in &bases[..bases.len().saturating_sub(MAX_BASES)] {
            let _ = fs::remove_file(old);
        }
    }

    /// The rested saves in `dir`, by when they were made.
    fn bases(dir: &Path) -> Vec<(u64, PathBuf)> {
        let mut bases: Vec<(u64, PathBuf)> = fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                Some((name.strip_suffix(".base")?.parse().ok()?, e.path()))
            })
            .collect();
        bases.sort();
        bases
    }

    /// Bring up to date with the vault at `root` as it was while Orchid
    /// wasn't watching: set aside the versions of notes no longer among
    /// `notes` (deleted, or renamed to another kind of file), and keep a
    /// version of each note whose text isn't its latest's (or with none yet).
    /// By text, not date: iCloud keeps the date an edit had on the device it
    /// was made on. Changes after `since` were told as they happened: they're
    /// left alone.
    fn catch_up(&self, root: &Path, notes: &[String], since: SystemTime) {
        // Walk the history directory once to both detect deleted notes and
        // index each note's newest version without per-note `read_dir` syscalls.
        let mut existing = Self::latest_versions_in(&self.vault_dir(root));
        // An unplugged drive's notes aren't gone.
        if root.is_dir() {
            let notes: HashSet<&str> = notes.iter().map(String::as_str).collect();
            let gone: Vec<String> = existing
                .keys()
                .filter(|rel| !notes.contains(rel.as_str()) && !self.kept_for_a_file(root, rel))
                .cloned()
                .collect();
            for rel in gone {
                existing.remove(&rel);
                self.removed(root, &rel);
            }
        }
        let has_removed = self.removed_dir(root).is_dir();
        let mut work: Vec<(&str, PathBuf, Option<Version>)> = Vec::with_capacity(notes.len());
        for rel in notes {
            let Some(dir) = self.note_dir(root, rel) else {
                continue;
            };
            let latest = existing.remove(rel.as_str());
            work.push((rel.as_str(), dir, latest));
        }

        let process = |(rel, dir, latest): (&str, PathBuf, Option<Version>)| {
            let file = root.join(rel);
            let Ok(meta) = fs::metadata(&file) else {
                return;
            };
            // In the cloud: reading would download it. The vault tells of
            // a change to it once it has downloaded.
            if orchid_core::is_dataless(&meta) || meta.len() > MAX_TEXT as u64 {
                return;
            }
            let file_mtime = meta.modified().ok();
            if file_mtime.is_some_and(|changed| changed > since) {
                return;
            }
            if let Some(ref v) = latest
                && Self::version_matches_file(v, &meta, file_mtime)
            {
                return;
            }
            let versions = match latest {
                Some(_) => Self::versions(&dir),
                None if has_removed => self.versions_or_revived(root, rel, &dir),
                None => Vec::new(),
            };
            if latest.is_none()
                && versions
                    .last()
                    .is_some_and(|v| Self::version_matches_file(v, &meta, file_mtime))
            {
                return;
            }
            if let Ok(text) = fs::read_to_string(&file) {
                // `put` leaves it be if it's the latest's text.
                Self::put(&dir, versions, &text, 'e', since);
            }
        };

        let threads = if work.len() >= 128 {
            std::thread::available_parallelism()
                .map(|n| n.get().clamp(1, 4))
                .unwrap_or(1)
        } else {
            1
        };
        if threads <= 1 {
            for item in work {
                process(item);
            }
        } else {
            let chunk_size = work.len().div_ceil(threads);
            std::thread::scope(|s| {
                let mut rest = work;
                while !rest.is_empty() {
                    let at = rest.len().saturating_sub(chunk_size);
                    let chunk = rest.split_off(at);
                    let p = &process;
                    s.spawn(move || {
                        for item in chunk {
                            p(item);
                        }
                    });
                }
            });
        }
    }

    /// Fast check whether the latest version already matches `meta` without
    /// reading the note, avoiding a `stat` on `v.file` when the filename's
    /// timestamp and length already prove it is up to date.
    fn version_matches_file(
        v: &Version,
        meta: &fs::Metadata,
        file_mtime: Option<SystemTime>,
    ) -> bool {
        let file_len = meta.len();
        if v.raw_len == Some(file_len)
            && file_mtime
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .is_some_and(|d| v.started >= d.as_millis() as u64)
        {
            return true;
        }
        fs::metadata(&v.file).is_ok_and(|vm| {
            vm.modified()
                .ok()
                .zip(file_mtime)
                .is_some_and(|(vt, ft)| vt >= ft)
                && match v.raw_len {
                    Some(len) => len == file_len,
                    None => {
                        (file_len < 256 && vm.len() == file_len)
                            || version_uncompressed_len(&v.file, vm.len()) == Some(file_len)
                    }
                }
        })
    }

    /// Whether `rel` isn't a note but is still there, with text `keep` was
    /// asked to hold on to.
    fn kept_for_a_file(&self, root: &Path, rel: &str) -> bool {
        !keeps(rel)
            && root.join(rel).exists()
            && self
                .path_dir(root, rel)
                .is_some_and(|dir| Self::versions(&dir).iter().any(|v| v.kept))
    }

    /// The newest version under `dir` for each vault path (max `started`).
    fn latest_versions_in(dir: &Path) -> HashMap<String, Version> {
        let mut by_note: HashMap<String, Version> = HashMap::new();
        for entry in WalkDir::new(dir).min_depth(2).into_iter().flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some((started, kind, raw_len)) = parse_version_name(name) else {
                continue;
            };
            let Some(rel) = entry
                .path()
                .parent()
                .and_then(|p| p.strip_prefix(dir).ok())
                .and_then(|p| p.to_str())
                .filter(|r| !r.is_empty())
            else {
                continue;
            };
            match by_note.get_mut(rel) {
                Some(cur) if cur.started >= started => {}
                Some(cur) => {
                    *cur = Version {
                        started,
                        local: kind == 'l',
                        kept: kind == 's',
                        raw_len,
                        file: entry.into_path(),
                    };
                }
                None => {
                    by_note.insert(
                        rel.to_owned(),
                        Version {
                            started,
                            local: kind == 'l',
                            kept: kind == 's',
                            raw_len,
                            file: entry.into_path(),
                        },
                    );
                }
            }
        }
        by_note
    }

    fn list(&self, root: &Path, rel: &str) -> Vec<NoteVersion> {
        let Some(dir) = self.path_dir(root, rel) else {
            return Vec::new();
        };
        let mut list: Vec<NoteVersion> = Self::versions(&dir)
            .into_iter()
            .filter_map(|v| {
                let at = fs::metadata(&v.file).and_then(|m| m.modified()).ok()?;
                let id = v.file.file_name()?.to_string_lossy().into_owned();
                Some(NoteVersion { id, at: ms(at) })
            })
            .collect();
        // By when each last changed (the order they're shown in, by day),
        // then the later started first.
        list.reverse();
        list.sort_by_key(|v| std::cmp::Reverse(v.at));
        list
    }

    fn read(&self, root: &Path, rel: &str, id: &str) -> Option<String> {
        if id.contains('/') || !id.ends_with(".md") {
            return None;
        }
        let bytes = read_version_bytes(&self.path_dir(root, rel)?.join(id))?;
        String::from_utf8(bytes).ok()
    }

    /// What the note held over time, oldest first: every version's text and
    /// every rested save's. None of a file whose versions aren't kept.
    fn texts(&self, root: &Path, rel: &str) -> Vec<String> {
        let Some(dir) = self.note_dir(root, rel) else {
            return Vec::new();
        };
        let saved = |v: &Version| {
            let at = fs::metadata(&v.file).and_then(|m| m.modified());
            at.map_or(v.started, ms)
        };
        let mut all: Vec<(u64, u64, PathBuf)> = Self::versions(&dir)
            .into_iter()
            .map(|v| (saved(&v), v.started, v.file))
            .collect();
        all.extend(Self::bases(&dir).into_iter().map(|(at, f)| (at, at, f)));
        all.sort();
        all.iter()
            .filter_map(|(.., file)| String::from_utf8(read_version_bytes(file)?).ok())
            .collect()
    }

    /// A note or folder was renamed: its versions go with it (joining any
    /// already kept under the new name).
    fn renamed(&self, root: &Path, from: &str, to: &str) {
        if let (Some(src), Some(dst)) = (self.path_dir(root, from), self.path_dir(root, to)) {
            move_dir(&src, &dst);
        }
    }

    /// A note or folder was deleted (or `catch_up` found it gone): its
    /// versions are set aside. A note's replace what an earlier note of the
    /// same name left (that one isn't coming back as this one would); a
    /// folder's join what's there.
    fn removed(&self, root: &Path, rel: &str) {
        let Some(src) = self.path_dir(root, rel) else {
            return;
        };
        let dst = self.removed_dir(root).join(rel);
        if !Self::versions(&src).is_empty() {
            let _ = fs::remove_dir_all(&dst);
        }
        move_dir(&src, &dst);
    }

    /// A note or folder deleted from `from` is back from the vault's trash
    /// at `to`: the versions set aside when it was deleted come with it.
    fn restored(&self, root: &Path, from: &str, to: &str) {
        if let Some(dst) = self.path_dir(root, to) {
            move_dir(&self.removed_dir(root).join(from), &dst);
        }
    }

    /// The note's versions; with none, those set aside when a note of its
    /// name was deleted come back first.
    fn versions_or_revived(&self, root: &Path, rel: &str, dir: &Path) -> Vec<Version> {
        let versions = Self::versions(dir);
        if !versions.is_empty() {
            return versions;
        }
        move_dir(&self.removed_dir(root).join(rel), dir);
        Self::versions(dir)
    }

    /// Drop versions kept past `KEPT_FOR` (but not a note's latest in one of
    /// `vaults`, the recent ones: the text before an outside change needs
    /// it), and folders left empty. A vault no longer recent (forgotten,
    /// gone, a folder opened once) loses its latest versions too.
    fn prune(&self, now: SystemTime, vaults: &[PathBuf]) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let recent: HashSet<String> = vaults.iter().map(|root| vault_key(root)).collect();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // Deleted notes' folders (`<key>.removed`) are never in `recent`.
            let keep_latest = recent.contains(&name);
            if prune_dir(&entry.path(), now, keep_latest) {
                let _ = fs::remove_dir(entry.path());
            }
        }
    }
}

/// A change for `History`'s thread to make.
type Job = Box<dyn FnOnce(&Store) + Send>;

/// Notes' earlier versions. Reads happen on the caller's thread; changes on
/// a thread of `History`'s own, one at a time in the order they're sent
/// (vaults tell of changes under their lock: recording there would hold up
/// their saves and renames).
#[derive(Clone)]
pub struct History {
    store: Store,
    jobs: Sender<Job>,
}

/// Delay before startup pruning runs, so it never competes with launch I/O
/// or delays recording early edits.
const PRUNE_DELAY: Duration = Duration::from_secs(5);

impl History {
    /// Prunes versions past `KEPT_FOR` once after `PRUNE_DELAY`, without
    /// blocking early edits on startup; `vaults` gives the recent vaults then.
    pub fn new(data_dir: &Path, vaults: impl FnOnce() -> Vec<PathBuf> + Send + 'static) -> History {
        let store = Store::new(data_dir);
        let (jobs, todo) = unbounded::<Job>();
        let worker = store.clone();
        std::thread::spawn(move || {
            // Taken once pruning has run.
            let mut vaults = Some(vaults);
            let prune_at = Instant::now() + PRUNE_DELAY;
            loop {
                if vaults.is_some() {
                    let wait = prune_at.saturating_duration_since(Instant::now());
                    match todo.recv_timeout(wait) {
                        Ok(job) => job(&worker),
                        Err(RecvTimeoutError::Timeout) => {
                            if let Some(vaults) = vaults.take() {
                                worker.prune(SystemTime::now(), &vaults());
                            }
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    let Ok(job) = todo.recv() else {
                        break;
                    };
                    job(&worker);
                }
            }
        });
        History { store, jobs }
    }

    /// The note's versions, newest first.
    pub fn list(&self, root: &Path, rel: &str) -> Vec<NoteVersion> {
        self.store.list(root, rel)
    }

    /// One version's text, by its `id` from `list`.
    pub fn read(&self, root: &Path, rel: &str, id: &str) -> Option<String> {
        self.store.read(root, rel, id)
    }

    /// What the note held over time, oldest first.
    pub fn texts(&self, root: &Path, rel: &str) -> Vec<String> {
        self.store.texts(root, rel)
    }

    /// The note becomes the last of `texts`, made of the others: a version
    /// of each.
    pub fn merged(&self, root: &Path, rel: &str, texts: [String; 3]) {
        let (rel, at) = (rel.to_owned(), SystemTime::now());
        self.keeper(root).send(move |s, root| {
            for text in &texts {
                s.before(root, &rel, text, at);
            }
        });
    }

    /// Keep `text` (what the note holds now) as a version that later saves
    /// don't fold into, so whatever replaces it next can be undone.
    pub fn keep(&self, root: &Path, rel: &str, text: String) {
        let (rel, at) = (rel.to_owned(), SystemTime::now());
        self.keeper(root)
            .send(move |s, root| s.keep(root, &rel, &text, at));
    }

    /// What keeps the versions of the vault at `root` as it changes.
    pub fn keeper(&self, root: &Path) -> Keeper {
        Keeper {
            root: root.into(),
            jobs: self.jobs.clone(),
        }
    }
}

/// Keeps one vault's notes' versions as the vault tells of their changes.
pub struct Keeper {
    root: Arc<Path>,
    jobs: Sender<Job>,
}

impl Keeper {
    /// Make `change` to this vault's versions on `History`'s thread.
    fn send(&self, change: impl FnOnce(&Store, &Path) + Send + 'static) {
        let root = self.root.clone();
        let _ = self.jobs.send(Box::new(move |store| change(store, &root)));
    }
}

impl NoteObserver for Keeper {
    fn keeps(&self, path: &str) -> bool {
        keeps(path)
    }

    /// The text a change replaces: a version of its own unless it's the latest.
    fn before(&self, path: &str, text: &str) {
        let (path, text, at) = (path.to_owned(), text.to_owned(), SystemTime::now());
        self.send(move |s, root| s.before(root, &path, &text, at));
    }

    fn changed(&self, path: &str, text: &str, origin: Origin) {
        let (path, text, at) = (path.to_owned(), text.to_owned(), SystemTime::now());
        self.send(move |s, root| s.record(root, &path, &text, origin, at));
    }

    fn moved(&self, from: &str, to: &str) {
        let (from, to) = (from.to_owned(), to.to_owned());
        self.send(move |s, root| s.renamed(root, &from, &to));
    }

    fn removed(&self, path: &str) {
        let path = path.to_owned();
        self.send(move |s, root| s.removed(root, &path));
    }

    fn restored(&self, from: &str, to: &str) {
        let (from, to) = (from.to_owned(), to.to_owned());
        self.send(move |s, root| s.restored(root, &from, &to));
    }

    /// Catch up with what changed while Orchid wasn't watching.
    fn ready(&self, notes: Vec<String>) {
        let at = SystemTime::now();
        self.send(move |s, root| s.catch_up(root, &notes, at));
    }
}

fn move_dir(src: &Path, dst: &Path) {
    if !src.exists() {
        return;
    }
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::rename(src, dst).is_err() {
        merge_into(src, dst);
    }
}

fn merge_into(src: &Path, dst: &Path) {
    let _ = fs::create_dir_all(dst);
    if let Ok(entries) = fs::read_dir(src) {
        for entry in entries.flatten() {
            let to = dst.join(entry.file_name());
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                merge_into(&entry.path(), &to);
            } else {
                let _ = fs::rename(entry.path(), to);
            }
        }
    }
    let _ = fs::remove_dir(src);
}

/// Returns whether `dir` is left empty. `keep_latest`: a note's latest
/// version stays however old.
fn prune_dir(dir: &Path, now: SystemTime, keep_latest: bool) -> bool {
    let Ok(read) = fs::read_dir(dir) else {
        return false;
    };
    let mut subdirs = Vec::new();
    let mut files = Vec::new();
    let mut latest: Option<(u64, PathBuf)> = None;
    for entry in read.flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            subdirs.push(path);
            continue;
        }
        if keep_latest
            && let Ok(name) = entry.file_name().into_string()
            && let Some((started, _, _)) = parse_version_name(&name)
            && latest.as_ref().is_none_or(|(best, _)| started >= *best)
        {
            latest = Some((started, path.clone()));
        }
        files.push((entry, path));
    }
    let latest_path = latest.map(|(_, p)| p);
    let mut empty = true;
    for path in subdirs {
        if prune_dir(&path, now, keep_latest) {
            let _ = fs::remove_dir(&path);
        } else {
            empty = false;
        }
    }
    for (entry, path) in files {
        let old = latest_path.as_ref() != Some(&path)
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|at| now.duration_since(at).unwrap_or_default() > KEPT_FOR);
        if !(old && fs::remove_file(&path).is_ok()) {
            empty = false;
        }
    }
    empty
}

/// Standard 4-byte zstd frame magic number.
pub(crate) const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// Uncompressed byte length from a zstd frame header (RFC 8878 §3.1.1.1),
/// or `None` if the frame omits `Frame_Content_Size` or is truncated.
fn zstd_content_size(buf: &[u8]) -> Option<u64> {
    if buf.len() < 5 || buf[..4] != ZSTD_MAGIC {
        return None;
    }
    let fhd = buf[4];
    let fcs_flag = fhd >> 6;
    let single_segment = (fhd & 0x20) != 0;
    let dict_id_len = match fhd & 0x03 {
        0 => 0,
        1 => 1,
        2 => 2,
        _ => 4,
    };
    let off = 5 + usize::from(!single_segment) + dict_id_len;
    match (fcs_flag, single_segment) {
        (0, false) => None,
        (0, true) => buf.get(off).map(|&b| u64::from(b)),
        (1, _) => {
            Some(u64::from(u16::from_le_bytes(buf.get(off..off + 2)?.try_into().ok()?)) + 256)
        }
        (2, _) => Some(u64::from(u32::from_le_bytes(
            buf.get(off..off + 4)?.try_into().ok()?,
        ))),
        (3, _) => Some(u64::from_le_bytes(buf.get(off..off + 8)?.try_into().ok()?)),
        _ => None,
    }
}

/// Uncompressed byte length of a stored version file without decompressing it.
fn version_uncompressed_len(path: &Path, disk_len: u64) -> Option<u64> {
    let mut file = fs::File::open(path).ok()?;
    let mut buf = [0u8; 18];
    let n = file.read(&mut buf).ok()?;
    if n >= 4 && buf[..4] == ZSTD_MAGIC {
        zstd_content_size(&buf[..n])
    } else {
        Some(disk_len)
    }
}

/// Write a version file, transparently zstd-compressing payloads >= 256 bytes
/// when compression shrinks them (typically 5–15× on notes and Excalidraw JSON).
fn write_version_file(path: &Path, text: &str) -> std::io::Result<()> {
    thread_local! {
        static COMPRESSOR: std::cell::RefCell<Option<zstd::bulk::Compressor<'static>>> =
            const { std::cell::RefCell::new(None) };
    }
    let raw = text.as_bytes();
    let payload: std::borrow::Cow<'_, [u8]> = if raw.len() >= 256 {
        let compressed = COMPRESSOR.with(|cell| {
            let mut slot = cell.borrow_mut();
            let comp = match slot.as_mut() {
                Some(c) => c,
                None => slot.insert(zstd::bulk::Compressor::new(3).ok()?),
            };
            comp.compress(raw).ok()
        });
        match compressed {
            Some(c) if c.len() < raw.len() => std::borrow::Cow::Owned(c),
            _ => std::borrow::Cow::Borrowed(raw),
        }
    } else {
        std::borrow::Cow::Borrowed(raw)
    };
    orchid_api::fs::write_whole(path, &payload)
}

/// Read a version file, transparently decompressing zstd frames while keeping
/// full backwards compatibility with uncompressed legacy version files.
fn read_version_bytes(path: &Path) -> Option<Vec<u8>> {
    const MAX_BULK_DECOMPRESS: usize = 64 * 1024 * 1024;
    thread_local! {
        static DECOMPRESSOR: std::cell::RefCell<Option<zstd::bulk::Decompressor<'static>>> =
            const { std::cell::RefCell::new(None) };
    }
    let bytes = fs::read(path).ok()?;
    if !bytes.starts_with(&ZSTD_MAGIC) {
        return Some(bytes);
    }
    if let Some(size) = zstd_content_size(&bytes)
        && size <= MAX_BULK_DECOMPRESS as u64
    {
        let out = DECOMPRESSOR.with(|cell| {
            let mut slot = cell.borrow_mut();
            let decomp = match slot.as_mut() {
                Some(d) => d,
                None => slot.insert(zstd::bulk::Decompressor::new().ok()?),
            };
            decomp.decompress(&bytes, size as usize).ok()
        });
        if out.is_some() {
            return out;
        }
    }
    zstd::stream::decode_all(bytes.as_slice()).ok()
}

fn same_text(v: &Version, text: &str) -> bool {
    if v.raw_len.is_some_and(|n| n != text.len() as u64) {
        return false;
    }
    read_version_bytes(&v.file).is_some_and(|old| old == text.as_bytes())
}

fn ms(at: SystemTime) -> u64 {
    at.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// One of `note_history`'s versions.
#[tauri::command]
pub async fn note_version<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    id: String,
) -> orchid_api::CmdResult<tauri::ipc::Response> {
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let vault = app.state::<crate::shell::Shell>().vault()?;
        let text = app
            .state::<History>()
            .read(vault.root(), &path, &id)
            .ok_or_else(|| orchid_api::CmdError::NotFound(path.clone()))?;
        Ok(tauri::ipc::Response::new(text.into_bytes()))
    })
    .await
}

/// The note's earlier versions, newest first; not one the same as the file now.
#[tauri::command]
pub async fn note_history<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> orchid_api::CmdResult<Vec<NoteVersion>> {
    use crate::CoreResultExt as _;
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let shell = app.state::<crate::shell::Shell>();
        let history = app.state::<History>();
        let vault = shell.vault()?;
        let root = vault.root();
        let mut versions = history.list(root, &path);
        let now = vault.read(&path).into_cmd()?.text;
        if versions
            .first()
            .is_some_and(|v| history.read(root, &path, &v.id).as_deref() == Some(now.as_str()))
        {
            versions.remove(0);
        }
        Ok(versions)
    })
    .await
}

/// Keep the note's text as a version of its own: the next save starts
/// another, so what replaces it (a restore, a lint) can be undone.
#[tauri::command]
pub async fn keep_note_version<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> orchid_api::CmdResult<()> {
    use crate::CoreResultExt as _;
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let vault = app.state::<crate::shell::Shell>().vault()?;
        app.state::<History>()
            .keep(vault.root(), &path, vault.read(&path).into_cmd()?.text);
        Ok(())
    })
    .await
}

/// Keep `text`, which couldn't be saved to the note, as one of its versions.
#[tauri::command]
pub async fn keep_note_text<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    text: String,
) -> orchid_api::CmdResult<()> {
    use tauri::Manager as _;
    crate::commands::blocking(move || {
        let shell = app.state::<crate::shell::Shell>();
        app.state::<History>()
            .keep(shell.vault()?.root(), &path, text);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "/v";
    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(1_800_000_000 + secs)
    }
    fn texts(h: &Store, rel: &str) -> Vec<String> {
        texts_in(h, Path::new(ROOT), rel)
    }
    fn texts_in(h: &Store, root: &Path, rel: &str) -> Vec<String> {
        h.list(root, rel)
            .iter()
            .map(|v| h.read(root, rel, &v.id).unwrap())
            .collect()
    }

    #[test]
    fn saves_close_together_fold_into_one_version_and_later_ones_start_another() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(root, "a.md", "one", Origin::Local, at(0));
        h.record(root, "a.md", "one two", Origin::Local, at(60));
        h.record(root, "a.md", "one two", Origin::Local, at(90)); // unchanged
        assert_eq!(texts(&h, "a.md"), ["one two"]);
        h.record(root, "a.md", "one two three", Origin::Local, at(6 * 60));
        assert_eq!(
            texts(&h, "a.md"),
            ["one two three", "one two"],
            "newest first"
        );
    }

    #[test]
    fn a_change_from_outside_keeps_the_text_before_it() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(root, "a.md", "mine", Origin::Local, at(0));
        h.record(root, "a.md", "the agent's", Origin::External, at(10));
        // Saves after it don't fold into the outside change either.
        h.record(root, "a.md", "the agent's, fixed", Origin::Local, at(20));
        assert_eq!(
            texts(&h, "a.md"),
            ["the agent's, fixed", "the agent's", "mine"]
        );
    }

    #[test]
    fn versions_follow_renames_of_notes_and_folders() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(root, "F/a.md", "a", Origin::Local, at(0));
        h.renamed(root, "F/a.md", "F/b.md");
        assert_eq!(texts(&h, "F/b.md"), ["a"]);
        h.renamed(root, "F", "G");
        assert_eq!(texts(&h, "G/b.md"), ["a"]);
        assert!(texts(&h, "F/b.md").is_empty());
        // Onto a name with versions of its own: both kept.
        h.record(root, "c.md", "c", Origin::External, at(10));
        h.renamed(root, "G/b.md", "c.md");
        assert_eq!(texts(&h, "c.md"), ["c", "a"]);
    }

    #[test]
    fn text_kept_for_another_file_stays_when_catching_up() {
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let now = SystemTime::now();
        fs::create_dir(vault.path().join("code")).unwrap();
        fs::write(vault.path().join("code/a.dat"), "on disk").unwrap();
        h.keep(vault.path(), "code/a.dat", "unsaved", now);
        h.catch_up(vault.path(), &[], now);
        let listed = h.list(vault.path(), "code/a.dat");
        assert_eq!(listed.len(), 1);
        assert_eq!(
            h.read(vault.path(), "code/a.dat", &listed[0].id).as_deref(),
            Some("unsaved")
        );
        // Deleted since: set aside, like a deleted note's.
        fs::remove_file(vault.path().join("code/a.dat")).unwrap();
        h.catch_up(vault.path(), &[], now);
        assert!(h.list(vault.path(), "code/a.dat").is_empty());
    }

    #[test]
    fn installed_packages_keep_no_versions_and_old_ones_are_set_aside() {
        assert!(!keeps("web/node_modules/pkg/README.md") && !keeps("node_modules/a.js"));
        assert!(keeps("node_modules.md") && keeps("my_node_modules/a.md"));
        let data = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let (h, root, now) = (Store::new(data.path()), vault.path(), SystemTime::now());
        let rel = "node_modules/pkg/README.md";
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join(rel), "docs").unwrap();
        h.record(root, rel, "docs", Origin::External, now);
        assert!(h.list(root, rel).is_empty());
        // Kept by an earlier Orchid: set aside, where pruning drops it.
        Store::put(
            &h.path_dir(root, rel).unwrap(),
            Vec::new(),
            "docs",
            'e',
            now,
        );
        h.catch_up(root, &[], now);
        assert!(h.list(root, rel).is_empty());
        assert!(h.removed_dir(root).join(rel).is_dir());
    }

    #[test]
    fn source_files_keep_versions_but_big_files_none() {
        assert!(
            keeps("Riemann.tex")
                && keeps("code/main.py")
                && keeps("a.excalidraw")
                && keeps("x/Makefile")
        );
        // Note history is offered for these, so their versions are kept.
        assert!(keeps("build.zon") && keeps("Parser.ml") && keeps("paper.ltx"));
        assert!(!keeps("a.pdf") && !keeps("a.dat") && !keeps("tex"));
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(
            root,
            "Riemann.tex",
            "\\documentclass{article}",
            Origin::Local,
            at(0),
        );
        // Emptied from outside (a sync): the text before it is still there.
        h.record(root, "Riemann.tex", "", Origin::External, at(10));
        assert_eq!(texts(&h, "Riemann.tex"), ["", "\\documentclass{article}"]);
        h.record(
            root,
            "big.csv",
            &"1,2\n".repeat(MAX_TEXT / 4 + 1),
            Origin::Local,
            at(0),
        );
        assert!(texts(&h, "big.csv").is_empty());
    }

    #[test]
    fn keeps_at_most_max_versions_and_refuses_paths_out_of_the_vault() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        for i in 0..MAX_VERSIONS as u64 + 3 {
            h.record(root, "a.md", &i.to_string(), Origin::External, at(i));
        }
        let kept = texts(&h, "a.md");
        assert_eq!(kept.len(), MAX_VERSIONS);
        assert_eq!(kept.last().unwrap(), "3");
        h.record(root, "../x.md", "x", Origin::Local, at(0));
        // Drawings' versions are kept; other files' aren't.
        h.record(root, "d.excalidraw", "{}", Origin::Local, at(0));
        assert_eq!(texts(&h, "d.excalidraw"), ["{}"]);
        h.record(root, "p.png", "png", Origin::Local, at(0));
        assert!(h.list(root, "p.png").is_empty());
        assert!(h.list(root, "../x.md").is_empty());
        assert_eq!(h.read(root, "a.md", "../../x.md"), None);
    }

    #[test]
    fn prunes_versions_older_than_a_month_but_each_notes_latest() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        let month = SystemTime::now() + KEPT_FOR + Duration::from_secs(60);
        h.record(root, "F/a.md", "a", Origin::External, SystemTime::now());
        h.record(root, "F/a.md", "a2", Origin::External, SystemTime::now());
        let recent = [root.to_path_buf()];
        h.prune(
            SystemTime::now() + Duration::from_secs(29 * 24 * 60 * 60),
            &recent,
        );
        assert_eq!(texts(&h, "F/a.md"), ["a2", "a"]);
        h.prune(month, &recent);
        assert_eq!(texts(&h, "F/a.md"), ["a2"], "the latest stays");
        // A deleted note's are all dropped in time.
        h.removed(root, "F/a.md");
        h.prune(month, &recent);
        assert!(!h.removed_dir(root).exists(), "empty folders go");
    }

    #[test]
    fn a_vault_no_longer_recent_loses_even_its_latest_versions() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let (kept, gone) = (Path::new(ROOT), Path::new("/elsewhere/once"));
        let month = SystemTime::now() + KEPT_FOR + Duration::from_secs(60);
        h.record(kept, "a.md", "a", Origin::External, SystemTime::now());
        h.record(gone, "b.md", "b", Origin::External, SystemTime::now());
        h.prune(month, &[kept.to_path_buf()]);
        assert_eq!(texts_in(&h, kept, "a.md"), ["a"]);
        assert!(!h.vault_dir(gone).exists());
    }

    #[test]
    fn a_save_after_keep_starts_a_new_version() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(root, "a.md", "typed", Origin::Local, at(0));
        // Restoring an old version two minutes on: the typing stays.
        h.keep(root, "a.md", "typed", at(120));
        h.before(root, "a.md", "typed", at(121));
        h.record(root, "a.md", "restored", Origin::Local, at(121));
        assert_eq!(texts(&h, "a.md"), ["restored", "typed"]);
        // Kept text not yet a version becomes one.
        h.keep(root, "a.md", "typed again", at(130));
        h.record(root, "a.md", "linted", Origin::Local, at(131));
        assert_eq!(
            texts(&h, "a.md"),
            ["linted", "typed again", "restored", "typed"]
        );
    }

    #[test]
    fn a_deleted_notes_versions_are_set_aside_until_it_comes_back_from_outside() {
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = Path::new(ROOT);
        h.record(root, "Untitled.md", "old", Origin::Local, at(0));
        h.removed(root, "Untitled.md");
        // A new note of that name starts afresh...
        h.record(root, "Untitled.md", "new", Origin::Local, at(10));
        assert_eq!(texts(&h, "Untitled.md"), ["new"]);
        h.removed(root, "Untitled.md");
        // ...but one put back from outside gets its versions back.
        h.record(root, "Untitled.md", "new", Origin::External, at(20));
        assert_eq!(texts(&h, "Untitled.md"), ["new"]);
        h.record(root, "Other.md", "x", Origin::Local, at(0));
        h.removed(root, "Other.md");
        h.record(root, "Other.md", "x, back", Origin::External, at(30));
        assert_eq!(texts(&h, "Other.md"), ["x, back", "x"]);
        // Restored from Orchid's trash beside a note that took its name.
        h.removed(root, "Other.md");
        h.record(root, "Other.md", "new", Origin::Local, at(40));
        h.restored(root, "Other.md", "Other 1.md");
        h.record(root, "Other 1.md", "x, back", Origin::Local, at(50));
        assert_eq!(texts(&h, "Other 1.md"), ["x, back", "x"]);
        assert_eq!(texts(&h, "Other.md"), ["new"]);
    }

    #[test]
    fn catch_up_keeps_changed_notes_and_sets_aside_deleted_ones() {
        let vault = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = vault.path();
        fs::write(root.join("a.md"), "a").unwrap();
        h.record(root, "gone.md", "gone", Origin::Local, at(0));
        let notes = ["a.md".to_string()];
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(texts_in(&h, root, "a.md"), ["a"]);
        assert!(texts_in(&h, root, "gone.md").is_empty());
        // Unchanged since: nothing new.
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(texts_in(&h, root, "a.md"), ["a"]);
        // Changed while closed, dated before its latest version (an edit
        // iCloud brought from another device): kept all the same.
        let hour_ago = SystemTime::now() - Duration::from_secs(3600);
        fs::write(root.join("a.md"), "a, from the phone").unwrap();
        (fs::File::options()
            .write(true)
            .open(root.join("a.md"))
            .unwrap())
        .set_modified(hour_ago)
        .unwrap();
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(texts_in(&h, root, "a.md"), ["a, from the phone", "a"]);
        // Changed after the index ended: told as it happened, so left alone.
        fs::write(root.join("a.md"), "a2").unwrap();
        h.catch_up(root, &notes, SystemTime::now() - Duration::from_secs(60));
        assert_eq!(texts_in(&h, root, "a.md"), ["a, from the phone", "a"]);
        // Renamed to a file that isn't a note: set aside too.
        fs::write(root.join("b.txt"), "b").unwrap();
        h.record(root, "b.md", "b", Origin::Local, at(0));
        h.renamed(root, "b.md", "b.txt");
        h.catch_up(root, &notes, SystemTime::now());
        assert!(!h.vault_dir(root).join("b.txt").exists());
    }

    #[test]
    fn zstd_content_size_matches_compressed_payloads() {
        for len in [256usize, 500, 4_096, 65_800, 100_000] {
            let text = "orchid note paragraph with repeated prose. ".repeat(len / 43 + 1);
            let raw = &text.as_bytes()[..len];
            let compressed = zstd::bulk::compress(raw, 3).unwrap();
            assert_eq!(zstd_content_size(&compressed), Some(len as u64));
        }
        // Compressed catch_up detects size change even when mtime is older.
        let vault = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let h = Store::new(data.path());
        let root = vault.path();
        let body = "Long enough note body to trigger zstd compression. ".repeat(20);
        fs::write(root.join("big.md"), &body).unwrap();
        let notes = ["big.md".to_string()];
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(texts_in(&h, root, "big.md"), [body.as_str()]);
        // Unchanged compressed note skips cleanly without duplicating versions.
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(texts_in(&h, root, "big.md"), [body.as_str()]);
        // Modified compressed note is still detected and recorded.
        let updated = format!("{body}\nAdded a line.");
        fs::write(root.join("big.md"), &updated).unwrap();
        h.catch_up(root, &notes, SystemTime::now());
        assert_eq!(
            texts_in(&h, root, "big.md"),
            [updated.as_str(), body.as_str()]
        );
    }

    /// A small generator, so that each seed is always the same story.
    struct Dice(u64);
    impl Dice {
        fn roll(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % n.max(1) as u64) as usize
        }
    }

    /// One edit of `text`: a line added, changed or taken out.
    fn edited(text: &str, who: &str, n: usize, dice: &mut Dice) -> String {
        let mut lines: Vec<String> = text.split('\n').map(String::from).collect();
        let at = dice.roll(lines.len());
        match dice.roll(5) {
            0 | 1 => lines.insert(at, format!("{who} wrote {n}")),
            2 | 3 => lines[at] = format!("{} {who}{n}", lines[at]),
            _ if lines.len() > 5 => drop(lines.remove(at)),
            _ => {}
        }
        lines.join("\n")
    }

    /// What a merge got wrong beside one that knows what both started from:
    /// lines lost, and lines taken out that are back.
    fn wrong(merged: &str, ideal: &str) -> (usize, usize) {
        let missing = |a: &str, b: &str| {
            let b: HashSet<&str> = b.split('\n').collect();
            a.split('\n').filter(|l| !b.contains(l)).count()
        };
        (missing(ideal, merged), missing(merged, ideal))
    }

    /// This machine edits a note, syncs, and both go on; then its history
    /// (saves close together folded) is all there is to merge by.
    /// `rested`: the text both had stood a while before this machine went on.
    fn story(
        seed: u64,
        start: &str,
        here_wins: bool,
        rested: bool,
    ) -> (String, String, Vec<String>, String) {
        let data = tempfile::tempdir().unwrap();
        let (h, root) = (Store::new(data.path()), Path::new(ROOT));
        let mut dice = Dice(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let mut now = 0;
        h.record(root, "a.md", start, Origin::External, at(now));
        let mut here = start.to_string();
        let mut save = |here: &mut String, who: &str, n: usize, dice: &mut Dice| {
            let first = rested && who == "here" && n == 0;
            now += [2, 20, 200, 2000][dice.roll(4)].max(if first { 20 } else { 0 });
            *here = edited(here, who, n, dice);
            h.record(root, "a.md", here, Origin::Local, at(now));
        };
        for n in 0..dice.roll(12) {
            save(&mut here, "before", n, &mut dice);
        }
        let shared = here.clone();
        for n in 0..1 + dice.roll(8) {
            save(&mut here, "here", n, &mut dice);
        }
        let mut there = shared.clone();
        for n in 0..1 + dice.roll(8) {
            there = edited(&there, "there", n, &mut dice);
        }
        let (current, copy) = if here_wins {
            (here, there)
        } else {
            h.record(root, "a.md", &there, Origin::External, at(1_000_000));
            (there, here)
        };
        (current, copy, h.texts(root, "a.md"), shared)
    }

    #[test]
    fn what_two_machines_wrote_survives_the_merge() {
        let numbered: String = (0..60).map(|i| format!("line {i}\n")).collect();
        let file = std::env::var("SYNC_BENCH_NOTE").ok();
        let start = file.map_or(numbered, |f| fs::read_to_string(f).unwrap());
        let env = |name: &str, or: u64| std::env::var(name).map_or(or, |v| v.parse().unwrap());
        let (from, runs) = (env("SYNC_BENCH_FROM", 1), env("SYNC_BENCH_RUNS", 150));
        let rested = std::env::var("SYNC_BENCH_HARD").is_err();
        let (mut exact, mut lost, mut back, mut left, mut changes) = (0, 0, 0, 0, 0);
        let (mut worst, mut copies) = (Duration::ZERO, 0);
        for seed in from..from + runs {
            for here_wins in [true, false] {
                let (current, copy, past, shared) = story(seed, &start, here_wins, rested);
                if current == copy || current == shared || copy == shared {
                    continue;
                }
                copies += 1;
                let ideal = orchid_core::merge_keeping_ours(&shared, &current, &copy);
                changes += wrong(&current, &shared).0 + wrong(&copy, &shared).0;
                let began = Instant::now();
                let Some(merged) = orchid_core::merge_sync_conflict(&past, &current, &copy) else {
                    left += 1;
                    continue;
                };
                worst = worst.max(began.elapsed());
                let (gone, again) = wrong(&merged, &ideal);
                exact += usize::from(merged == ideal);
                lost += gone;
                back += again;
            }
        }
        println!(
            "copies {copies}  as the ideal {exact}  left alone {left}  changed lines {changes}  lost {lost}  back {back}  slowest {worst:?}"
        );
        assert!(exact * 100 >= copies * 85, "{exact} of {copies}");
        assert!(lost * 100 <= changes, "{lost} of {changes} lines lost");
    }
}
