//! Recently opened vaults, most recent first, stored as JSON in the app's
//! config folder.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX: usize = 10;

pub struct Recent {
    file: PathBuf,
}

impl Recent {
    /// Stored in `dir` (`recent-vaults.json`).
    pub fn new(dir: &Path) -> Recent {
        Recent {
            file: dir.join("recent-vaults.json"),
        }
    }

    /// Stored roots that still exist on disk.
    pub fn list(&self) -> Vec<PathBuf> {
        self.load().into_iter().filter(|p| p.is_dir()).collect()
    }

    /// Move `root` to the front (adding it if new), keeping at most 10. A
    /// scratch vault (under a temp folder) is never remembered: it would
    /// become the launch vault, push real ones out, and start their history
    /// prune.
    pub fn push(&self, root: &Path) {
        if is_scratch(root) {
            return;
        }
        let raw = self.load_raw();
        if raw.first().is_some_and(|first| first == root) {
            // Already at the front: avoid canonicalizing older entries (which
            // may live on slow/unmounted volumes) and rewriting the file.
            return;
        }
        let mut roots: Vec<PathBuf> = raw.into_iter().filter(|p| !is_scratch(p)).collect();
        roots.retain(|r| r != root);
        roots.insert(0, root.to_path_buf());
        roots.truncate(MAX);
        save(&self.file, &roots);
    }

    pub fn remove(&self, root: &Path) {
        let mut roots = self.load();
        roots.retain(|r| r != root);
        save(&self.file, &roots);
    }

    /// What to open on launch: the last vault opened that still exists.
    pub fn launch(&self) -> Option<PathBuf> {
        // Iterate lazily so launch doesn't canonicalize/stat older entries
        // (which may live on slow or unmounted network/iCloud volumes).
        self.load_raw()
            .into_iter()
            .find(|p| !is_scratch(p) && p.is_dir())
    }

    fn load_raw(&self) -> Vec<PathBuf> {
        std::fs::read_to_string(&self.file)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<PathBuf>>(&s).ok())
            .unwrap_or_default()
    }

    fn load(&self) -> Vec<PathBuf> {
        self.load_raw()
            .into_iter()
            .filter(|p| !is_scratch(p))
            .collect()
    }
}

/// Whether `path` is inside a temp folder: the system's, /tmp, or the
/// per-user /var/folders (each with its /private form on macOS).
fn is_scratch(path: &Path) -> bool {
    let raw_temp = std::env::temp_dir();
    if path.starts_with(&raw_temp)
        || path.starts_with("/tmp")
        || path.starts_with("/private/tmp")
        || path.starts_with("/var/folders")
        || path.starts_with("/private/var/folders")
    {
        return true;
    }
    // Fast path: non-symlink paths outside temp prefixes don't need 5+ `realpath`
    // syscalls on startup just to check `/tmp` / `/var/folders`.
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return false;
    }
    /// Each temp folder as written, and canonicalised (once).
    static TEMPS: OnceLock<Vec<(PathBuf, PathBuf)>> = OnceLock::new();
    let temps = TEMPS.get_or_init(|| {
        let mut roots = vec![std::env::temp_dir()];
        for t in [
            "/private/tmp",
            "/tmp",
            "/private/var/folders",
            "/var/folders",
        ] {
            roots.push(PathBuf::from(t));
        }
        roots
            .into_iter()
            .map(|t| {
                let canon = t.canonicalize().unwrap_or_else(|_| t.clone());
                (t, canon)
            })
            .collect()
    });
    let target = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    temps
        .iter()
        .any(|(t, canon)| target.starts_with(t) || target.starts_with(canon))
}

fn save(file: &Path, value: &impl serde::Serialize) {
    if let Ok(json) = serde_json::to_string_pretty(value) {
        let _ = orchid_api::fs::write_whole(file, json);
    }
}

/// A folder for tests that need their vaults remembered: the system temp
/// folder is scratch, so it lives in the workspace's target folder (never
/// synced, never in the home folder).
#[cfg(test)]
pub(crate) fn kept_dir() -> KeptDir {
    let root = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/test-vaults"
    ));
    std::fs::create_dir_all(&root).unwrap();
    let dir = tempfile::Builder::new()
        .prefix("orchid-test-")
        .tempdir_in(root)
        .unwrap();
    KeptDir(dir.keep())
}

/// Deleted when dropped, though the test's app may still be saving into it.
#[cfg(test)]
pub(crate) struct KeptDir(PathBuf);

#[cfg(test)]
impl KeptDir {
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

#[cfg(test)]
impl Drop for KeptDir {
    fn drop(&mut self) {
        for _ in 0..100 {
            let _ = std::fs::remove_dir_all(&self.0);
            std::thread::sleep(std::time::Duration::from_millis(10));
            if !self.0.exists() {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folders(dir: &Path, n: usize) -> Vec<PathBuf> {
        (0..n)
            .map(|i| {
                let p = dir.join(format!("v{i}"));
                std::fs::create_dir(&p).unwrap();
                p
            })
            .collect()
    }

    #[test]
    fn most_recent_first_deduped_capped_and_existing_only() {
        let dir = kept_dir();
        let r = Recent::new(&dir.path().join("cfg"));
        assert!(r.list().is_empty(), "missing file is an empty list");
        let roots = folders(dir.path(), 12);
        for p in &roots {
            r.push(p);
        }
        r.push(&roots[3]);
        let list = r.list();
        assert_eq!(list.len(), 10);
        assert_eq!(list[0], roots[3]);
        assert_eq!(list[1], roots[11]);
        std::fs::remove_dir(&roots[11]).unwrap();
        assert!(!r.list().contains(&roots[11]), "deleted vaults are hidden");
    }

    #[test]
    fn launch_opens_the_last_vault_opened() {
        let dir = kept_dir();
        let r = Recent::new(&dir.path().join("cfg"));
        assert_eq!(r.launch(), None);
        let roots = folders(dir.path(), 3);
        r.push(&roots[0]);
        r.push(&roots[1]);
        assert_eq!(r.launch(), Some(roots[1].clone()), "last opened");
        r.push(&roots[2]);
        assert_eq!(r.launch(), Some(roots[2].clone()), "newest wins");
        // If the last opened vault is gone (unplugged drive), fall back to the previous one.
        std::fs::remove_dir(&roots[2]).unwrap();
        assert_eq!(r.launch(), Some(roots[1].clone()));
    }

    #[test]
    fn removing_a_vault_forgets_it() {
        let dir = kept_dir();
        let r = Recent::new(&dir.path().join("cfg"));
        let roots = folders(dir.path(), 2);
        r.push(&roots[0]);
        r.push(&roots[1]);
        r.remove(&roots[1]);
        assert_eq!(r.list(), vec![roots[0].clone()]);
        assert_eq!(r.launch(), Some(roots[0].clone()));
        r.remove(&roots[0]);
        assert!(r.list().is_empty());
        assert_eq!(r.launch(), None);
    }

    #[test]
    fn scratch_vaults_are_never_remembered() {
        let cfg = kept_dir();
        let r = Recent::new(&cfg.path().join("cfg"));
        let real = folders(cfg.path(), 1);
        r.push(&real[0]);
        let scratch = tempfile::tempdir().unwrap();
        r.push(scratch.path());
        r.push(Path::new("/private/tmp/orchid-e2e-x"));
        r.push(Path::new("/var/folders/zz/abc/T/vault"));
        assert_eq!(r.list(), vec![real[0].clone()]);
        assert_eq!(
            r.launch(),
            Some(real[0].clone()),
            "a scratch vault never launches"
        );
    }

    #[test]
    fn scratch_entries_already_stored_are_dropped_on_load() {
        let cfg = kept_dir();
        let r = Recent::new(&cfg.path().join("cfg"));
        let real = folders(cfg.path(), 1);
        let scratch = tempfile::tempdir().unwrap();
        let stored = serde_json::json!([scratch.path(), real[0]]);
        std::fs::create_dir_all(cfg.path().join("cfg")).unwrap();
        std::fs::write(
            cfg.path().join("cfg/recent-vaults.json"),
            stored.to_string(),
        )
        .unwrap();
        assert_eq!(r.list(), vec![real[0].clone()]);
        r.push(&real[0]);
        assert_eq!(r.launch(), Some(real[0].clone()));
    }
}
