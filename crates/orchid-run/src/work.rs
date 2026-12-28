//! Where code run from a note runs: a hidden folder per note folder,
//! holding a link to each of that folder's files, so the code reads them as
//! if it ran beside them, while what it writes (a saved plot, an `a.out`)
//! lands here, not in the vault.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// At most this many of the files a run wrote are shown.
const SHOWN: usize = 20;
/// How deep in the working folder they are looked for...
const DEPTH: usize = 4;
/// ...skipping folders of these names (and hidden ones): a package install
/// or clone that code made there, walked after every run.
const SKIPPED: &[&str] = &[
    "node_modules",
    "venv",
    "env",
    "__pycache__",
    "target",
    "site-packages",
];

fn is_metadata(name: &std::ffi::OsStr) -> bool {
    matches!(name.to_str(), Some(".orchid" | ".orchid-env" | ".trash"))
}

/// `folder`'s working folder under `root`, its links brought up to date:
/// one for each of the folder's entries, none for those gone. What code
/// wrote there before stays, and wins over a vault file of the same name.
pub fn prepare(root: &Path, folder: &Path) -> std::io::Result<PathBuf> {
    let dir = root.join(orchid_api::hash::fnv1a_64_hex(
        folder.as_os_str().as_encoded_bytes(),
    ));
    std::fs::create_dir_all(&dir)?;
    let mut source: HashMap<OsString, (PathBuf, bool)> = HashMap::new();
    match std::fs::read_dir(folder) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if is_metadata(&entry.file_name()) {
                    continue;
                }
                let direct = entry.file_type().is_ok_and(|t| !t.is_symlink());
                source.insert(entry.file_name(), (entry.path(), direct));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    // A sibling `../resources` folder (e.g. a book's shared `resources/`
    // next to `study/` and `problems/`) is linked as `resources/` unless
    // `folder` already has its own `resources` entry.
    let res_name = OsString::from("resources");
    if !source.contains_key(&res_name)
        && let Some(shared) = folder.parent().map(|p| p.join("resources"))
        && shared.is_dir()
    {
        source.insert(res_name, (shared, true));
    }
    let mut have: HashSet<OsString> = HashSet::with_capacity(source.len());
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let name = entry.file_name();
        if entry.file_type().is_ok_and(|t| t.is_symlink())
            && !source.get(&name).is_some_and(|(_, direct)| *direct)
        {
            let path = entry.path();
            // `exists` follows the link: false once its file has gone.
            let old_link = is_metadata(&name)
                && std::fs::read_link(&path).is_ok_and(|target| target == folder.join(&name));
            if old_link || !path.exists() {
                let _ = std::fs::remove_file(&path);
                continue;
            }
        }
        have.insert(name);
    }
    for (name, (src, _)) in &source {
        if !have.contains(name) {
            let dst = dir.join(name);
            #[cfg(unix)]
            std::os::unix::fs::symlink(src, dst)?;
            #[cfg(windows)]
            {
                let res = if src.is_dir() {
                    std::os::windows::fs::symlink_dir(src, &dst)
                } else {
                    std::os::windows::fs::symlink_file(src, &dst)
                };
                // Windows without Developer Mode / symlink privilege returns
                // PermissionDenied; skip linking instead of failing the run.
                if let Err(e) = res
                    && e.kind() != std::io::ErrorKind::PermissionDenied
                {
                    return Err(e);
                }
            }
        }
    }
    Ok(dir)
}

/// The pictures and videos written in `dir` (not through its links) since
/// `since`, oldest first. Uses `read_dir` + `d_type` directly so vault
/// symlinks and non-media files incur zero `stat` syscalls after every cell.
pub fn made(dir: &Path, since: SystemTime) -> Vec<(PathBuf, &'static str)> {
    let mut found: Vec<(SystemTime, PathBuf, &'static str)> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(dir.to_path_buf(), 1)];
    while let Some((current, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            // Symlinks point to vault files: skipped immediately via d_type.
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if depth < DEPTH {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if !name.starts_with('.') && !SKIPPED.contains(&&*name) {
                        stack.push((entry.path(), depth + 1));
                    }
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let path = entry.path();
            let Some(mime) = media_mime(&path) else {
                continue;
            };
            if let Ok(modified) = entry.metadata().and_then(|m| m.modified())
                && modified >= since
            {
                found.push((modified, path, mime));
            }
        }
    }
    found.sort();
    found
        .into_iter()
        .take(SHOWN)
        .map(|(_, path, mime)| (path, mime))
        .collect()
}

/// The type of the picture or video `path` names, if it is one the UI shows.
pub fn media_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("png") {
        Some("image/png")
    } else if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        Some("image/jpeg")
    } else if ext.eq_ignore_ascii_case("svg") {
        Some("image/svg+xml")
    } else if ext.eq_ignore_ascii_case("gif") {
        Some("image/gif")
    } else if ext.eq_ignore_ascii_case("webp") {
        Some("image/webp")
    } else if ext.eq_ignore_ascii_case("mp4") {
        Some("video/mp4")
    } else if ext.eq_ignore_ascii_case("mov") {
        Some("video/quicktime")
    } else if ext.eq_ignore_ascii_case("webm") {
        Some("video/webm")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn links_the_folders_files_and_keeps_what_code_wrote() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, folder) = (tmp.path().join("work"), tmp.path().join("notes"));
        fs::create_dir_all(folder.join(".trash")).unwrap();
        fs::create_dir_all(folder.join(".orchid/envs")).unwrap();
        fs::write(folder.join("data.csv"), "1,2").unwrap();
        fs::write(folder.join("old.txt"), "").unwrap();
        let dir = prepare(&root, &folder).unwrap();
        assert_eq!(fs::read_to_string(dir.join("data.csv")).unwrap(), "1,2");
        assert!(dir.join("old.txt").is_symlink());
        assert!(!dir.join(".trash").exists());
        assert!(!dir.join(".orchid").exists());

        #[cfg(unix)]
        std::os::unix::fs::symlink(folder.join(".orchid"), dir.join(".orchid")).unwrap();
        fs::write(dir.join("plot.png"), "png").unwrap();
        fs::remove_file(folder.join("old.txt")).unwrap();
        fs::write(folder.join("new.txt"), "").unwrap();
        assert_eq!(prepare(&root, &folder).unwrap(), dir);
        assert!(dir.join("plot.png").is_file() && !dir.join("plot.png").is_symlink());
        assert!(dir.join("old.txt").symlink_metadata().is_err());
        assert!(dir.join("new.txt").is_symlink());
        assert!(!dir.join(".orchid").is_symlink());
        assert!(folder.join(".orchid/envs").is_dir());
        assert!(!folder.join("plot.png").exists());
    }

    #[test]
    fn made_finds_new_pictures_but_not_the_vaults() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, folder) = (tmp.path().join("work"), tmp.path().join("notes"));
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("photo.png"), "").unwrap();
        let dir = prepare(&root, &folder).unwrap();
        let since = SystemTime::now();
        let before = dir.join("before.png");
        fs::write(&before, "").unwrap();
        fs::File::options()
            .write(true)
            .open(&before)
            .and_then(|f| f.set_modified(since - std::time::Duration::from_secs(5)))
            .unwrap();
        fs::create_dir(dir.join("out")).unwrap();
        let plot = dir.join("out/plot.png");
        fs::write(&plot, "").unwrap();
        fs::File::options()
            .write(true)
            .open(&plot)
            .and_then(|f| f.set_modified(since + std::time::Duration::from_secs(5)))
            .unwrap();
        fs::write(dir.join("notes.txt"), "").unwrap();
        assert_eq!(
            made(&dir, since),
            vec![(dir.join("out/plot.png"), "image/png")]
        );
    }

    #[test]
    fn links_a_shared_parent_resources_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, study, shared) = (
            tmp.path().join("work"),
            tmp.path().join("book/study"),
            tmp.path().join("book/resources"),
        );
        for d in [&study, &shared] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(shared.join("pi_digits.txt"), "3.14").unwrap();

        let dir = prepare(&root, &study).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("resources/pi_digits.txt")).unwrap(),
            "3.14"
        );

        // Removing the shared folder clears the stale symlink on next prepare.
        fs::remove_dir_all(&shared).unwrap();
        prepare(&root, &study).unwrap();
        assert!(dir.join("resources").symlink_metadata().is_err());
    }

    #[test]
    fn missing_folder_still_gets_an_existing_work_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, missing) = (tmp.path().join("work"), tmp.path().join("book/problems"));
        let dir = prepare(&root, &missing).unwrap();
        assert!(dir.is_dir());
    }
}
