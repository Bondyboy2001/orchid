//! The copilot reads its own skills, which live outside the vault: Devin's
//! (`~/.config/devin/skills`) and the shared `~/.agents/skills`. Nothing else
//! outside the vault is read for it.

use std::fs;
use std::io::{Error, ErrorKind, Result};
use std::path::{Component, Path};

const ROOTS: [&str; 2] = [".config/devin/skills", ".agents/skills"];
const MAX_LEN: u64 = 1 << 20;

/// The text of the skill file at `path` (absolute), under `home`'s skill folders.
pub fn read(home: &Path, path: &Path) -> Result<String> {
    let refused = || Error::new(ErrorKind::PermissionDenied, "not a skill's file");
    let (root, rest) = ROOTS
        .iter()
        .find_map(|root| {
            let root = home.join(root);
            let rest = path.strip_prefix(&root).ok()?.to_path_buf();
            Some((root, rest))
        })
        .ok_or_else(refused)?;
    if !rest.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(refused());
    }
    // A skill is a folder, often a link to one kept elsewhere; what it holds
    // mustn't lead out of it again.
    let skill = rest.components().next().ok_or_else(refused)?;
    let folder = fs::canonicalize(root.join(skill))?;
    let file = fs::canonicalize(path)?;
    if !file.starts_with(&folder) || fs::metadata(&file)?.len() > MAX_LEN {
        return Err(refused());
    }
    fs::read_to_string(file)
}

/// A file of one of the copilot's skills, which are outside the vault.
#[tauri::command]
pub async fn skill_read<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> orchid_api::CmdResult<String> {
    use tauri::Manager as _;
    let home = app
        .path()
        .home_dir()
        .map_err(|e| orchid_api::CmdError::Io(e.to_string()))?;
    crate::commands::blocking(move || {
        read(&home, Path::new(&path)).map_err(|e| orchid_api::CmdError::Io(e.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn skill_list<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> orchid_api::CmdResult<Vec<String>> {
    use tauri::Manager as _;
    let home = app
        .path()
        .home_dir()
        .map_err(|e| orchid_api::CmdError::Io(e.to_string()))?;
    crate::commands::blocking(move || {
        let mut skills = std::collections::BTreeMap::new();
        for root in ROOTS {
            let Ok(entries) = fs::read_dir(home.join(root)) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path().join("SKILL.md");
                if path.is_file() {
                    skills
                        .entry(entry.file_name())
                        .or_insert_with(|| path.to_string_lossy().into_owned());
                }
            }
        }
        Ok(skills.into_values().collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn only_files_of_a_skill_are_read() {
        let (home, shared) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (home, shared) = (home.path(), shared.path());
        let skills = home.join(".config/devin/skills");
        fs::create_dir_all(&skills).unwrap();
        fs::create_dir_all(shared.join("hallmark/scripts")).unwrap();
        fs::write(shared.join("hallmark/scripts/a.md"), "skill").unwrap();
        fs::write(shared.join("secret"), "secret").unwrap();
        fs::write(home.join("key"), "key").unwrap();
        // Skills are links to folders kept elsewhere.
        symlink(shared.join("hallmark"), skills.join("hallmark")).unwrap();
        symlink(home.join("key"), shared.join("hallmark/link-out")).unwrap();

        let file = skills.join("hallmark/scripts/a.md");
        assert_eq!(read(home, &file).unwrap(), "skill");
        for refused in [
            home.join("key"),
            skills.join("hallmark/../../../../key"),
            skills.join("hallmark/link-out"),
            shared.join("secret"),
        ] {
            assert!(read(home, &refused).is_err(), "{}", refused.display());
        }
    }
}
