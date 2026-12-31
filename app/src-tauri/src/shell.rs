//! Which vault is open. Plain Rust so it can be tested without Tauri.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use orchid_core::{Vault, VaultOptions};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;

use crate::CoreResultExt as _;
use crate::deep_link;
use crate::pasted::Pasted;
use crate::pdf_text::PdfTexts;
use crate::recent::Recent;
use orchid_api::{CmdError, CmdResult};
use orchid_run::chats::Chats;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct VaultInfo {
    /// Absolute, canonical folder path.
    pub root: String,
    /// Folder name, shown in the UI.
    pub name: String,
}

impl VaultInfo {
    pub fn of(root: &Path) -> VaultInfo {
        VaultInfo {
            root: root.display().to_string(),
            name: root.file_name().map_or_else(
                || root.display().to_string(),
                |n| n.to_string_lossy().into_owned(),
            ),
        }
    }
}

pub struct Shell {
    current: Mutex<Option<Arc<Vault>>>,
    /// Holds the canonical launch vault root while it opens on another thread
    /// (`begin_launch`): commands needing the vault wait for it, while
    /// `known_root` can read state files immediately.
    launching: Mutex<Option<PathBuf>>,
    launched: Condvar,
    index_dir: PathBuf,
    recent: Recent,
    /// The copilot's saved chats, per vault.
    pub chats: Chats,
    /// Long PDFs' text for the copilot to read.
    pub pdf_texts: PdfTexts,
    /// Images pasted into the copilot's message box.
    pub pasted: Pasted,
    /// Open PDF handles reused across `pdf_read_range` chunks.
    pub(crate) pdf_ranges: crate::commands::pdf::PdfRangeCache,
    /// Bumped by every search command: only the newest one's hits are
    /// used, so older scans stop loading documents instead of competing with it.
    pub(crate) search_generation: AtomicUsize,
    /// The notes `orchid://` links asked for (or why one can't be opened),
    /// oldest first, until the UI takes them.
    links: Mutex<VecDeque<CmdResult<Linked>>>,
}

/// A note a link asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Linked {
    pub note: PathBuf,
    pub clip: Option<Clip>,
}

/// What an `orchid://new` link wrote of its note.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub enum Clip {
    Whole,
    /// Added to a note that may have been there before.
    Part,
}

/// A note a link asked for: the vault to show it in, and its path there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct OpenRequest {
    /// Absolute, canonical folder path, as `VaultInfo::root`.
    pub vault: String,
    /// Vault-relative.
    pub path: String,
    /// Set when the link wrote the note, which the UI then finishes.
    pub clip: Option<Clip>,
}

impl Shell {
    /// `config_dir` holds the recent vault list and chats.
    pub fn new(cache_dir: PathBuf, config_dir: &Path) -> Shell {
        Shell {
            current: Mutex::new(None),
            launching: Mutex::new(None),
            launched: Condvar::new(),
            pdf_texts: PdfTexts::new(&cache_dir),
            pasted: Pasted::new(&cache_dir),
            pdf_ranges: crate::commands::pdf::PdfRangeCache::default(),
            // Cache cleaners can unlink the live SQLite and Tantivy files.
            index_dir: config_dir.join("indexes"),
            recent: Recent::new(config_dir),
            chats: Chats::new(config_dir),
            search_generation: AtomicUsize::new(0),
            links: Mutex::new(VecDeque::new()),
        }
    }

    /// Close the current vault (if any) and open `root`, adding it to the
    /// recent list if `remember` (not for command-line opens, which are
    /// usually throwaway test vaults).
    pub fn open(&self, root: &Path, opts: VaultOptions, remember: bool) -> CmdResult<Arc<Vault>> {
        self.wait_for_launch();
        self.open_now(root, opts, remember)
    }

    fn open_now(&self, root: &Path, opts: VaultOptions, remember: bool) -> CmdResult<Arc<Vault>> {
        // Drop the old vault first so reopening the same folder can take its locks.
        self.close_now();
        let vault = Arc::new(Vault::open(root, &self.index_dir, opts).into_cmd()?);
        if remember {
            self.recent.push(vault.root());
        }
        *self.current.lock() = Some(vault.clone());
        Ok(vault)
    }

    /// The vault opened at launch opens off the main thread, so the window
    /// isn't held up: from here until `finish_launch` (on any thread) the
    /// commands that ask for the vault wait for it, while `known_root` returns
    /// the launch root immediately.
    pub fn begin_launch(&self, root: PathBuf) {
        let root = root.canonicalize().unwrap_or(root);
        *self.launching.lock() = Some(root);
    }

    /// Open the launch vault, then `wire` it to the app, before the waiting
    /// commands go on (even if opening fails).
    pub fn finish_launch(
        &self,
        root: &Path,
        opts: VaultOptions,
        remember: bool,
        wire: impl FnOnce(&Arc<Vault>),
    ) -> CmdResult<()> {
        struct Done<'a>(&'a Shell);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                *self.0.launching.lock() = None;
                self.0.launched.notify_all();
            }
        }
        let _done = Done(self);
        wire(&self.open_now(root, opts, remember)?);
        Ok(())
    }

    fn wait_for_launch(&self) {
        let mut launching = self.launching.lock();
        while launching.is_some() {
            self.launched.wait(&mut launching);
        }
    }

    pub fn close(&self) {
        self.wait_for_launch();
        self.close_now();
    }

    fn close_now(&self) {
        let old = self.current.lock().take();
        drop(old);
    }

    /// The open vault's root, or the launch vault's root while it is still
    /// opening in the background (without blocking on `finish_launch`).
    pub fn known_root(&self) -> Option<PathBuf> {
        if let Some(vault) = self.current.lock().as_ref() {
            return Some(vault.root().to_path_buf());
        }
        self.launching.lock().clone()
    }

    /// What `read` gets from the launch vault's folder while it is still opening
    /// in the background; None once it's open.
    fn while_launching<T>(&self, read: impl FnOnce(&Path) -> Option<T>) -> Option<T> {
        if self.current.lock().is_some() {
            return None;
        }
        let root = self.launching.lock().clone()?;
        read(&root)
    }

    /// Read a note from the launch vault's folder while launch is still in flight,
    /// falling back to `vault()` if already open or if the fast path misses.
    pub fn read_note_early(&self, path: &str) -> CmdResult<orchid_core::NoteContent> {
        if let Some(note) = self.while_launching(|root| orchid_core::read_under_root(root, path)) {
            return Ok(note);
        }
        let vault = self.vault()?;
        if orchid_core::is_ignored(path) {
            vault.read_hidden(path)
        } else {
            vault.read(path)
        }
        .into_cmd()
    }

    /// `file`, without waiting for the launch vault while it is still opening.
    pub fn file_early(&self, path: &str) -> CmdResult<PathBuf> {
        if let Some(file) =
            self.while_launching(|root| orchid_core::disk_file_under_root(root, path))
        {
            return Ok(file);
        }
        self.file(path)
    }

    /// `disk_file_any`, without waiting for the launch vault while it is still opening.
    pub fn file_any_early(&self, path: &str) -> CmdResult<PathBuf> {
        if let Some(file) =
            self.while_launching(|root| orchid_core::disk_file_under_root(root, path))
        {
            return Ok(file);
        }
        self.vault()?.disk_file_any(path).into_cmd()
    }

    /// Where the open vault's file `path` is on disk.
    pub fn file(&self, path: &str) -> CmdResult<PathBuf> {
        self.vault()?.disk_file(path).into_cmd()
    }

    /// The folder on disk `note` is in, where its code runs.
    pub fn note_folder(&self, note: &str) -> CmdResult<PathBuf> {
        let file = self.file(note)?;
        Ok(file.parent().unwrap_or(Path::new("/")).to_path_buf())
    }

    /// The open vault, for one command's duration.
    pub fn vault(&self) -> CmdResult<Arc<Vault>> {
        self.wait_for_launch();
        self.current.lock().clone().ok_or(CmdError::NoVault)
    }

    pub fn info(&self) -> Option<VaultInfo> {
        self.wait_for_launch();
        self.current
            .lock()
            .as_ref()
            .map(|v| VaultInfo::of(v.root()))
    }

    pub fn recent(&self) -> Vec<VaultInfo> {
        self.recent
            .list()
            .iter()
            .map(|p| VaultInfo::of(p))
            .collect()
    }

    pub fn forget(&self, root: &Path) {
        self.recent.remove(root);
    }

    /// The vault to open when Orchid starts without one on the command line.
    pub fn launch_vault(&self) -> Option<PathBuf> {
        self.recent.launch()
    }

    /// Keep the note a link asked for, for the UI.
    pub fn request_open(&self, linked: CmdResult<Linked>) {
        self.links.lock().push_back(linked);
    }

    /// The vault the first waiting link's note will be shown in if no vault is
    /// open, so a launch by a link opens that one rather than the last vault.
    pub fn link_vault(&self) -> Option<PathBuf> {
        let linked = self.links.lock().front()?.clone().ok()?;
        Some(deep_link::vault_for(
            &linked.note,
            None,
            &self.known_vaults(),
        ))
    }

    /// The first waiting link's note, once (see `deep_link::vault_for` for its
    /// vault), or why it can't be opened.
    pub fn take_open_request(&self) -> CmdResult<Option<OpenRequest>> {
        let Some(linked) = self.links.lock().pop_front() else {
            return Ok(None);
        };
        let Linked { note, clip } = linked?;
        let open = self.info().map(|v| PathBuf::from(v.root));
        let vault = deep_link::vault_for(&note, open.as_deref(), &self.known_vaults());
        let path = note
            .strip_prefix(&vault)
            .ok()
            .and_then(|rel| rel.to_str())
            .ok_or_else(|| CmdError::InvalidPath(note.display().to_string()))?
            .replace(std::path::MAIN_SEPARATOR, "/");
        Ok(Some(OpenRequest {
            vault: vault.display().to_string(),
            path,
            clip,
        }))
    }

    /// The recent vaults, canonical like a link's note.
    pub(crate) fn known_vaults(&self) -> Vec<PathBuf> {
        self.recent
            .list()
            .into_iter()
            .map(|r| r.canonicalize().unwrap_or(r))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use orchid_core::DeleteMode;

    fn opts() -> VaultOptions {
        VaultOptions {
            watch: false,
            background: false,
            delete_mode: DeleteMode::Permanent,
        }
    }

    fn shell(dir: &Path) -> Shell {
        Shell::new(dir.join("cache"), &dir.join("cfg"))
    }

    #[test]
    fn open_switch_and_reopen_the_same_vault() {
        let dir = crate::recent::kept_dir();
        let (a, b) = (dir.path().join("A"), dir.path().join("B"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("n.md"), "x").unwrap();
        let s = shell(dir.path());
        s.open(&a, opts(), true).unwrap();
        assert_eq!(s.info().unwrap().name, "A");
        s.open(&b, opts(), true).unwrap();
        s.open(&a, opts(), true).unwrap(); // the old handle released its locks
        assert_eq!(s.vault().unwrap().tree().unwrap().len(), 1);
        let recent: Vec<_> = s.recent().into_iter().map(|v| v.name).collect();
        assert_eq!(recent, vec!["A", "B"]);
        s.close();
        assert!(matches!(s.vault(), Err(CmdError::NoVault)));
    }

    #[test]
    fn asking_for_the_vault_waits_for_the_launch_open() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("A");
        std::fs::create_dir_all(&a).unwrap();
        let s = Arc::new(shell(dir.path()));
        s.begin_launch(a.clone());
        assert_eq!(s.known_root(), Some(a.canonicalize().unwrap()));
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel(1);
        let asker = {
            let s = s.clone();
            std::thread::spawn(move || {
                let _ = started_tx.send(());
                let res = s.info().map(|v| v.name);
                let _ = done_tx.send(res);
            })
        };
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        assert!(done_rx.try_recv().is_err());
        let mut wired = false;
        s.finish_launch(&a, opts(), false, |_| wired = true)
            .unwrap();
        assert!(wired);
        assert_eq!(
            done_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap()
                .as_deref(),
            Some("A")
        );
        asker.join().unwrap();
    }

    #[test]
    fn a_failed_launch_open_still_lets_commands_go_on() {
        let dir = tempfile::tempdir().unwrap();
        let s = shell(dir.path());
        let missing = dir.path().join("nope");
        s.begin_launch(missing.clone());
        assert!(s.finish_launch(&missing, opts(), false, |_| {}).is_err());
        assert_eq!(s.known_root(), None);
        assert!(matches!(s.vault(), Err(CmdError::NoVault)));
    }

    #[test]
    fn opening_a_missing_folder_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let s = shell(dir.path());
        assert!(s.open(&dir.path().join("nope"), opts(), true).is_err());
        assert!(s.recent().is_empty());
    }

    #[test]
    fn a_link_is_taken_once_with_the_vault_to_show_its_note_in() {
        let dir = crate::recent::kept_dir();
        let root = dir.path().canonicalize().unwrap();
        let (a, scans) = (root.join("A"), root.join("Scans"));
        std::fs::create_dir_all(a.join("OCR")).unwrap();
        std::fs::create_dir_all(&scans).unwrap();
        let (in_a, loose) = (a.join("OCR/page 1.md"), scans.join("page 2.md"));
        std::fs::write(&in_a, "x").unwrap();
        std::fs::write(&loose, "x").unwrap();
        let s = shell(dir.path());
        assert_eq!(s.take_open_request(), Ok(None));
        s.open(&a, opts(), true).unwrap();
        s.close();
        let linked = |note: &Path, clip| {
            Ok(Linked {
                note: note.to_path_buf(),
                clip,
            })
        };
        s.request_open(linked(&in_a, None));
        s.request_open(linked(&in_a, Some(Clip::Whole)));
        assert_eq!(
            s.link_vault(),
            Some(a.clone()),
            "a launch opens the recent vault"
        );
        let request = |vault: &Path, path: &str, clip| {
            Ok(Some(OpenRequest {
                vault: vault.display().to_string(),
                path: path.into(),
                clip,
            }))
        };
        assert_eq!(s.take_open_request(), request(&a, "OCR/page 1.md", None));
        assert_eq!(
            s.take_open_request(),
            request(&a, "OCR/page 1.md", Some(Clip::Whole)),
            "in the order they came"
        );
        assert_eq!(s.take_open_request(), Ok(None), "taken once");
        s.request_open(linked(&loose, None));
        assert_eq!(
            s.take_open_request(),
            request(&scans, "page 2.md", None),
            "its folder"
        );
        s.request_open(Err(CmdError::NotFound("/gone.md".into())));
        assert_eq!(s.link_vault(), None);
        assert_eq!(
            s.take_open_request(),
            Err(CmdError::NotFound("/gone.md".into()))
        );
    }

    #[test]
    fn command_line_opens_are_not_remembered() {
        let dir = crate::recent::kept_dir();
        let a = dir.path().join("A");
        std::fs::create_dir_all(&a).unwrap();
        let s = shell(dir.path());
        s.open(&a, opts(), false).unwrap();
        assert_eq!(s.info().unwrap().name, "A");
        assert!(s.recent().is_empty());
        assert_eq!(s.launch_vault(), None);
    }
}
