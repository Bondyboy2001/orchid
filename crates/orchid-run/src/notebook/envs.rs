//! Each note's own environments, so two notes' packages never clash. A note
//! gets a folder under `notes/` named by a random id, and `notes.json` says
//! which note (by its path on disk) owns which: a rename rewrites the index
//! and never moves a folder a running kernel uses. Beside them, `kernel/`
//! holds the Python kernel itself, shared by every note's environment.
//!
//! A note's environments are deleted with it (or its folder), in Orchid or
//! not: the vault's watcher reports the deletion, and a start prunes what
//! went while Orchid was closed.
//!
//! envs/
//!   kernel/            ipykernel, shared
//!   r-store/           R packages, cloned into notes' libraries
//!   notes.json         { "/vault/a.md": "3f9c…" }
//!   notes/3f9c…/       python/ (venv over kernel/), julia/ (project), r/ (library)

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use crate::run::find_program;

pub struct Envs {
    root: PathBuf,
    index: parking_lot::Mutex<HashMap<PathBuf, String>>,
    /// Environment ids whose folders have already been created on disk.
    created: parking_lot::Mutex<HashSet<String>>,
    /// The environments this Orchid deleted, so a save doesn't take them
    /// back from what another one (running at once) wrote.
    dropped: parking_lot::Mutex<HashSet<String>>,
}

impl Envs {
    pub fn new(root: PathBuf) -> Envs {
        let index = std::fs::read(root.join("notes.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Envs {
            root,
            index: parking_lot::Mutex::new(index),
            created: parking_lot::Mutex::new(HashSet::new()),
            dropped: parking_lot::Mutex::new(HashSet::new()),
        }
    }

    /// The folder of the shared Python kernel.
    pub fn kernel(&self) -> PathBuf {
        self.root.join("kernel")
    }

    /// R's shared package store, always inside Orchid's cache.
    pub fn r_store(&self) -> PathBuf {
        self.root.join("r-store")
    }

    /// `note`'s (on disk) folder of environments, made if need be, and marked used.
    pub fn for_note(&self, note: &Path) -> std::io::Result<PathBuf> {
        let mut index = self.index.lock();
        match index.get(note) {
            Some(id) => {
                let dir = self.root.join("notes").join(id);
                if !self.created.lock().contains(id) {
                    if !dir.is_dir() {
                        std::fs::create_dir_all(&dir)?;
                    }
                    self.created.lock().insert(id.clone());
                }
                Ok(dir)
            }
            None => {
                let id = super::random_hex::<8>();
                index.insert(note.to_path_buf(), id.clone());
                self.save(&mut index)?;
                let dir = self.root.join("notes").join(&id);
                std::fs::create_dir_all(&dir)?;
                self.created.lock().insert(id);
                Ok(dir)
            }
        }
    }

    /// A note or folder moved from `from` to `to` (on disk): its notes keep their environments.
    pub fn rename(&self, from: &Path, to: &Path) {
        let mut index = self.index.lock();
        let moved: Vec<PathBuf> = index
            .keys()
            .filter(|p| p.starts_with(from))
            .cloned()
            .collect();
        if moved.is_empty() {
            return;
        }
        for old in moved {
            let id = index.remove(&old).expect("listed");
            let rest = old.strip_prefix(from).expect("filtered");
            let new = if rest.as_os_str().is_empty() {
                to.to_path_buf()
            } else {
                to.join(rest)
            };
            index.insert(new, id);
        }
        let _ = self.save(&mut index);
    }

    /// Where folder `from` (on disk) went, if it vanished as one of `added`
    /// appeared holding every note of it that has environments, at the same
    /// place inside: a folder moved by another app, which the watcher sees as
    /// a deletion and an addition.
    pub fn moved_to(&self, from: &Path, added: &[PathBuf]) -> Option<PathBuf> {
        let index = self.index.lock();
        let inside: Vec<&Path> = index
            .keys()
            .filter_map(|note| note.strip_prefix(from).ok())
            .filter(|rest| !rest.as_os_str().is_empty())
            .collect();
        if inside.is_empty() || from.exists() {
            return None;
        }
        // Each added path is the folder itself, or a note somewhere in it.
        let bases = added.iter().flat_map(|a| {
            let note_in = inside.iter().filter_map(move |rest| {
                let mut base = a.to_str()?.strip_suffix(rest.to_str()?)?.to_string();
                base.pop().filter(|c| *c == '/')?;
                Some(PathBuf::from(base))
            });
            std::iter::once(a.clone()).chain(note_in)
        });
        bases
            .filter(|base| base != from && !base.starts_with(from))
            .find(|base| inside.iter().all(|rest| still_there(&base.join(rest))))
    }

    /// `path` (on disk) was deleted: the environments of the note, or of
    /// every note in the folder, go with it. Ones still on disk (saved by
    /// deleting and writing anew) stay. Returns the notes that lost theirs.
    /// `path_env` finds Julia, to collect packages no note uses now.
    pub fn remove(&self, path: &Path, path_env: Option<&OsStr>) -> Vec<PathBuf> {
        let mut index = self.index.lock();
        let gone: Vec<PathBuf> = index
            .keys()
            .filter(|note| note.starts_with(path) && !still_there(note))
            .cloned()
            .collect();
        self.drop_notes(&mut index, &gone, path_env);
        gone
    }

    /// Remove the environments of notes deleted while Orchid wasn't running,
    /// and folders nothing names. A note whose folder is gone too may be on
    /// a disk not mounted now, so it is kept.
    pub fn prune(&self) {
        let mut index = self.index.lock();
        self.adopt(&mut index);
        let gone: Vec<PathBuf> = index
            .keys()
            .filter(|note| !still_there(note) && note.parent().is_some_and(Path::exists))
            .cloned()
            .collect();
        self.drop_notes(&mut index, &gone, None);
        let known: Vec<&String> = index.values().collect();
        for entry in std::fs::read_dir(self.root.join("notes"))
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !known.iter().any(|id| **id == name) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    fn drop_notes(
        &self,
        index: &mut HashMap<PathBuf, String>,
        notes: &[PathBuf],
        path_env: Option<&OsStr>,
    ) {
        if notes.is_empty() {
            return;
        }
        let mut julia = false;
        for note in notes {
            let id = index.remove(note).expect("listed");
            self.created.lock().remove(&id);
            self.dropped.lock().insert(id.clone());
            let dir = self.root.join("notes").join(id);
            julia |= dir.join("julia/Manifest.toml").exists();
            let _ = std::fs::remove_dir_all(dir);
        }
        let _ = self.save(index);
        self.clear_r_store();
        if julia && let Some(julia) = path_env.and_then(|p| find_program("julia", p)) {
            // Julia's packages live in its shared depot; its own collector
            // drops the ones no project (manifest) uses any more.
            std::thread::spawn(move || {
                let _ = std::process::Command::new(julia)
                    .args(["--startup-file=no", "-e", "import Pkg; Pkg.gc()"])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
            });
        }
    }

    /// R's shared store keeps only packages some note's library has.
    fn clear_r_store(&self) {
        let used: std::collections::HashSet<std::ffi::OsString> =
            std::fs::read_dir(self.root.join("notes"))
                .into_iter()
                .flatten()
                .flatten()
                .flat_map(|note| {
                    std::fs::read_dir(note.path().join("r"))
                        .into_iter()
                        .flatten()
                        .flatten()
                })
                .map(|p| p.file_name())
                .collect();
        for pkg in std::fs::read_dir(self.root.join("r-store"))
            .into_iter()
            .flatten()
            .flatten()
        {
            if !used.contains(&pkg.file_name()) {
                let _ = std::fs::remove_dir_all(pkg.path());
            }
        }
    }

    /// Write the index, with what another Orchid running at once added.
    fn save(&self, index: &mut HashMap<PathBuf, String>) -> std::io::Result<()> {
        self.adopt(index);
        orchid_api::fs::write_whole(
            &self.root.join("notes.json"),
            serde_json::to_vec_pretty(index)?,
        )
    }

    /// Take in the notes another Orchid gave environments since this one
    /// read the index: in `notes.json` with folders of their own, and
    /// neither known nor deleted here.
    fn adopt(&self, index: &mut HashMap<PathBuf, String>) {
        let Some(disk) = std::fs::read(self.root.join("notes.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<HashMap<PathBuf, String>>(&b).ok())
        else {
            return;
        };
        let dropped = self.dropped.lock();
        let known: HashSet<String> = index.values().cloned().collect();
        for (note, id) in disk {
            if known.contains(&id) || dropped.contains(&id) || index.contains_key(&note) {
                continue;
            }
            if self.root.join("notes").join(&id).is_dir() {
                index.insert(note, id);
            }
        }
    }
}

/// Whether `note` is still on disk, or only evicted to iCloud (which
/// leaves `.name.icloud` in its place until it is opened again).
fn still_there(note: &Path) -> bool {
    if note.exists() {
        return true;
    }
    let (Some(dir), Some(name)) = (note.parent(), note.file_name()) else {
        return false;
    };
    dir.join(format!(".{}.icloud", name.to_string_lossy()))
        .exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_keeps_its_environment_through_renames_and_restarts() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let (a, b) = (tmp.path().join("v/a.md"), tmp.path().join("v/b.md"));
        let dir_a = envs.for_note(&a).unwrap();
        assert_ne!(dir_a, envs.for_note(&b).unwrap());
        assert_eq!(dir_a, envs.for_note(&a).unwrap());
        envs.rename(&tmp.path().join("v"), &tmp.path().join("w"));
        let again = Envs::new(tmp.path().join("envs"));
        assert_eq!(again.for_note(&tmp.path().join("w/a.md")).unwrap(), dir_a);
    }

    #[test]
    fn a_folder_moved_by_another_app_is_found_where_it_went() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let v = tmp.path().join("v");
        std::fs::create_dir_all(v.join("old/sub")).unwrap();
        let [a, b] = ["old/a.notebook", "old/sub/b.notebook"].map(|n| v.join(n));
        for n in [&a, &b] {
            std::fs::write(n, "").unwrap();
            envs.for_note(n).unwrap();
        }
        std::fs::rename(v.join("old"), v.join("new")).unwrap();
        let (old, new) = (v.join("old"), v.join("new"));
        // Told as the folder, or as the notes in it.
        assert_eq!(
            envs.moved_to(&old, std::slice::from_ref(&new)),
            Some(new.clone())
        );
        assert_eq!(
            envs.moved_to(&old, &[new.join("sub/b.notebook")]),
            Some(new.clone())
        );
        // Something else that appeared isn't where they went.
        std::fs::create_dir_all(v.join("other")).unwrap();
        assert_eq!(envs.moved_to(&old, &[v.join("other")]), None);
        // Deleted, not moved: nothing holds them.
        std::fs::remove_dir_all(&new).unwrap();
        assert_eq!(envs.moved_to(&old, std::slice::from_ref(&new)), None);
    }

    #[test]
    fn two_orchids_at_once_keep_each_others_environments() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("envs");
        let v = tmp.path().join("v");
        std::fs::create_dir_all(&v).unwrap();
        let [a, b, c] = ["a.md", "b.md", "c.md"].map(|n| v.join(n));
        for n in [&a, &b, &c] {
            std::fs::write(n, "").unwrap();
        }
        let first = Envs::new(root.clone());
        let doomed = first.for_note(&c).unwrap();
        let second = Envs::new(root.clone());
        let dir_a = first.for_note(&a).unwrap();
        // The second saves after the first added a: a stays.
        second.for_note(&b).unwrap();
        // And c, deleted by the first, doesn't come back from what the second has.
        std::fs::remove_file(&c).unwrap();
        first.remove(&c, None);
        first.for_note(&a).unwrap();
        assert!(!doomed.exists());
        let after = Envs::new(root.clone());
        after.prune();
        assert!(dir_a.exists());
        assert_eq!(after.for_note(&a).unwrap(), dir_a);
        let index = std::fs::read_to_string(root.join("notes.json")).unwrap();
        assert!(index.contains("b.md") && !index.contains("c.md"), "{index}");
    }

    #[test]
    fn deleting_a_note_or_its_folder_deletes_its_environments() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let v = tmp.path().join("v");
        std::fs::create_dir_all(v.join("sub")).unwrap();
        let [a, b, c] = ["a.md", "sub/b.md", "sub/c.md"].map(|n| v.join(n));
        for n in [&a, &b, &c] {
            std::fs::write(n, "").unwrap();
        }
        let dirs = [&a, &b, &c].map(|n| envs.for_note(n).unwrap());
        // Saved by deleting and writing anew: still there, so kept.
        assert!(envs.remove(&a, None).is_empty());
        std::fs::remove_file(&a).unwrap();
        assert_eq!(envs.remove(&a, None), std::slice::from_ref(&a));
        assert!(!dirs[0].exists());
        std::fs::remove_dir_all(v.join("sub")).unwrap();
        let mut gone = envs.remove(&v.join("sub"), None);
        gone.sort();
        assert_eq!(gone, [b, c]);
        assert!(!dirs[1].exists() && !dirs[2].exists());
        assert!(
            !std::fs::read_to_string(tmp.path().join("envs/notes.json"))
                .unwrap()
                .contains(".md")
        );
    }

    #[test]
    fn the_r_store_keeps_only_what_some_note_has() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let (a, b) = (tmp.path().join("a.md"), tmp.path().join("b.md"));
        let store = tmp.path().join("envs/r-store");
        for pkg in ["shared", "only_a"] {
            std::fs::create_dir_all(store.join(pkg)).unwrap();
            std::fs::create_dir_all(envs.for_note(&a).unwrap().join("r").join(pkg)).unwrap();
        }
        std::fs::create_dir_all(envs.for_note(&b).unwrap().join("r/shared")).unwrap();
        envs.remove(&a, None);
        assert!(store.join("shared").exists());
        assert!(!store.join("only_a").exists());
    }

    #[test]
    fn a_note_evicted_to_icloud_keeps_its_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let note = tmp.path().join("a.md");
        let dir = envs.for_note(&note).unwrap();
        std::fs::write(tmp.path().join(".a.md.icloud"), "").unwrap();
        assert!(envs.remove(&note, None).is_empty());
        envs.prune();
        assert!(dir.exists());
    }

    #[test]
    fn notes_deleted_while_orchid_was_closed_are_pruned() {
        let tmp = tempfile::tempdir().unwrap();
        let envs = Envs::new(tmp.path().join("envs"));
        let (here, unmounted) = (tmp.path().join("a.md"), tmp.path().join("gone/b.md"));
        let (dir, kept) = (
            envs.for_note(&here).unwrap(),
            envs.for_note(&unmounted).unwrap(),
        );
        let stray = tmp.path().join("envs/notes/feedface");
        std::fs::create_dir_all(&stray).unwrap();
        envs.prune();
        assert!(!dir.exists() && !stray.exists());
        assert!(kept.exists(), "its folder may be on a disk not mounted now");
    }
}
