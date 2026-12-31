//! Orchid's own trash: what's deleted waits in the vault's hidden `.orchid/trash`
//! folder for `KEPT_FOR`, then goes for good. Each deleted file or folder
//! is in a folder of its own named for when it was deleted (ms since the
//! epoch), beside a `.from` file holding the vault path it had. Going there
//! is a rename within the vault, so an iCloud file not yet downloaded goes
//! as it is.

use std::cmp::Reverse;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use super::ops::{checked_dir, first_missing, metadata_dir};
use super::{Inner, TreeEntry, Vault};
use crate::error::io_err;
use crate::paths::{self, FileKind};
use crate::{Error, Result};

/// Trashed this long ago, it's deleted for good.
pub(super) const KEPT_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Beside each trashed item: the vault path it had.
const FROM: &str = ".from";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Trashed {
    /// Opaque; pass back to `restore`, `trashed_text` or `delete_trashed`.
    pub id: String,
    /// Where it was in the vault.
    pub path: String,
    pub kind: FileKind,
    /// When it was deleted, in ms since the epoch.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub at: u64,
}

fn ms(at: SystemTime) -> u64 {
    at.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// What `path`'s file or folder is called in its item's folder. Dot-names
/// there are Orchid's own notes (`.from`, `.images`) or Finder's.
fn stored_name(path: &str) -> String {
    let name = paths::file_name(path);
    if name.starts_with('.') {
        format!("_{name}")
    } else {
        name.to_string()
    }
}

/// The trashed file or folder in an item's folder.
fn item(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .find(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
}

/// The vault path `item` (in `dir`) had: as `.from` says, or its name at
/// the root.
fn origin(dir: &Path, item: &Path) -> Option<String> {
    fs::read_to_string(dir.join(FROM))
        .ok()
        .and_then(|p| paths::validate(&p).ok())
        .or_else(|| Some(item.file_name()?.to_str()?.to_owned()))
}

// Keep each image independently recoverable even if the note is purged.
pub(super) fn record_images(dir: &Path, images: &[PathBuf]) {
    let ids = images
        .iter()
        .filter_map(|p| p.file_name()?.to_str())
        .collect::<Vec<_>>();
    let _ = fs::write(dir.join(".images"), ids.join("\n"));
}

impl Inner {
    fn restore_images(&self, dir: &Path) {
        let Ok(ids) = fs::read_to_string(dir.join(".images")) else {
            return;
        };
        let mut restored = Vec::new();
        for id in ids.lines() {
            let Ok((folder, item)) = self.trash_item(id) else {
                continue;
            };
            let Some(path) = origin(&folder, &item) else {
                continue;
            };
            if paths::kind_of_file(&path) != FileKind::Attachment
                || !item.symlink_metadata().is_ok_and(|m| m.is_file())
                || self.trash_path(&path, true).is_err()
            {
                continue;
            }
            let dest = self.root.join(&path);
            let top = first_missing(&self.root, &path);
            if let Some(parent) = dest.parent()
                && fs::create_dir_all(parent).is_ok()
                && super::ops::rename_noclobber(&item, &dest).is_ok()
            {
                if !paths::is_ignored(&path) {
                    restored.push(top);
                }
                let _ = fs::remove_dir_all(folder);
            }
        }
        if !restored.is_empty() {
            let _ = self.sync(
                crate::sync::Scope::Paths(&restored),
                crate::events::Origin::Local,
            );
        }
    }

    fn trash_dir(&self) -> Result<PathBuf> {
        checked_dir(metadata_dir(&self.root)?.join("trash"))
    }

    fn trash_items(&self) -> Vec<(u64, PathBuf)> {
        let Ok(entries) = self
            .trash_dir()
            .and_then(|dir| fs::read_dir(&dir).map_err(io_err(dir)))
        else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| Some((e.file_name().to_str()?.parse::<u64>().ok()?, e.path())))
            .collect()
    }

    fn trash_item(&self, id: &str) -> Result<(PathBuf, PathBuf)> {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::NotFound(id.to_string()));
        }
        let dir = self.trash_dir()?.join(id);
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Err(Error::NotFound(id.to_string()));
        }
        item(&dir)
            .map(|item| (dir, item))
            .ok_or_else(|| Error::NotFound(id.to_string()))
    }

    pub(crate) fn prepare_trash_dir(&self) -> Result<PathBuf> {
        let trash = self.trash_dir()?;
        fs::create_dir_all(&trash).map_err(io_err(&trash))?;
        Ok(trash)
    }

    /// Move `abs` (the vault's `path`) into an already-prepared `trash` dir.
    /// Caller holds `mutate`.
    pub(crate) fn move_to_trash_in(
        &self,
        trash: &Path,
        path: &str,
        abs: &Path,
        now: SystemTime,
    ) -> Result<PathBuf> {
        use std::sync::atomic::Ordering;
        let prev = self.last_trash_ms.load(Ordering::Relaxed);
        let mut at = ms(now).max(prev.saturating_add(1));
        let dir = loop {
            let dir = trash.join(at.to_string());
            match fs::create_dir(&dir) {
                Ok(()) => {
                    self.last_trash_ms.store(at, Ordering::Relaxed);
                    break dir;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => at += 1,
                Err(e) => return Err(io_err(&dir)(e)),
            }
        };
        let from = dir.join(FROM);
        let moved = fs::write(&from, path)
            .map_err(io_err(&from))
            .and_then(|()| fs::rename(abs, dir.join(stored_name(path))).map_err(io_err(abs)));
        if moved.is_err() {
            let _ = fs::remove_dir_all(&dir);
        }
        moved.map(|()| dir)
    }

    /// Move `abs` (the vault's `path`) into the trash. Caller holds `mutate`.
    pub(crate) fn move_to_trash(&self, path: &str, abs: &Path, now: SystemTime) -> Result<PathBuf> {
        let trash = self.prepare_trash_dir()?;
        self.move_to_trash_in(&trash, path, abs, now)
    }

    /// Delete for good what was trashed `KEPT_FOR` or longer before `now`.
    pub(crate) fn purge_trash(&self, now: SystemTime) {
        let before = ms(now).saturating_sub(KEPT_FOR.as_millis() as u64);
        for (at, dir) in self.trash_items() {
            if at <= before {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }
}

/// Cap folder preview listings so a huge deleted directory (e.g. build output)
/// never freezes the UI or serializes thousands of DOM rows.
const MAX_TRASHED_FOLDER_ENTRIES: usize = 500;
/// Cap trashed text previews (256 KiB) so huge HTML/log files open instantly.
const MAX_TRASHED_TEXT_BYTES: usize = 256 * 1024;

impl Vault {
    /// What's in the trash, newest first (expired items are left out of the
    /// list and purged in the background so listing never blocks on huge dirs).
    pub fn trash(&self) -> Vec<Trashed> {
        let before = ms(SystemTime::now()).saturating_sub(KEPT_FOR.as_millis() as u64);
        let mut expired = Vec::new();
        let mut list: Vec<Trashed> = Vec::new();
        for (at, dir) in self.inner.trash_items() {
            if at <= before {
                expired.push(dir);
                continue;
            }
            let Some(item) = item(&dir) else {
                continue;
            };
            let Some(path) = origin(&dir, &item) else {
                continue;
            };
            let kind = if item.is_dir() {
                FileKind::Folder
            } else {
                paths::kind_of_file(&path)
            };
            list.push(Trashed {
                id: at.to_string(),
                path,
                kind,
                at,
            });
        }
        if !expired.is_empty() {
            let _ = std::thread::Builder::new()
                .name("trash-purge".into())
                .spawn(move || {
                    for dir in expired {
                        let _ = fs::remove_dir_all(dir);
                    }
                });
        }
        list.sort_by_key(|t| Reverse(t.at));
        list
    }

    /// A trashed file's text (capped at `MAX_TRASHED_TEXT_BYTES` for previews).
    pub fn trashed_text(&self, id: &str) -> Result<String> {
        use std::io::Read;
        let (_, item) = self.inner.trash_item(id)?;
        let file = fs::File::open(&item).map_err(io_err(&item))?;
        let mut bytes = Vec::new();
        file.take((MAX_TRASHED_TEXT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(io_err(&item))?;
        let truncated = bytes.len() > MAX_TRASHED_TEXT_BYTES;
        if truncated {
            bytes.truncate(MAX_TRASHED_TEXT_BYTES);
            // Trim any partial UTF-8 sequence at the cut boundary (at most 3 bytes).
            while !bytes.is_empty() && std::str::from_utf8(&bytes).is_err() {
                let Some(err) = std::str::from_utf8(&bytes).err() else {
                    break;
                };
                if err.error_len().is_some() {
                    return Err(Error::NotText(id.to_string()));
                }
                bytes.truncate(err.valid_up_to());
            }
        }
        let mut text = String::from_utf8(bytes).map_err(|_| Error::NotText(id.to_string()))?;
        if truncated {
            text.push_str("\n\n… (preview truncated at 256 KB)");
        }
        Ok(text)
    }

    /// What's in a trashed folder, at the vault paths it had: depth first,
    /// folders before files at each level, by name; dot-files left out.
    /// Capped at `MAX_TRASHED_FOLDER_ENTRIES` so large folders stay responsive.
    pub fn trashed_folder(&self, id: &str) -> Result<Vec<TreeEntry>> {
        let (dir, item) = self.inner.trash_item(id)?;
        if !item.is_dir() {
            return Err(Error::NotFound(id.to_string()));
        }
        let from = origin(&dir, &item).ok_or_else(|| Error::NotFound(id.to_string()))?;
        let entries = walkdir::WalkDir::new(&item)
            .min_depth(1)
            .sort_by(|a, b| {
                let file = |e: &walkdir::DirEntry| !e.file_type().is_dir();
                (file(a), a.file_name().to_ascii_lowercase())
                    .cmp(&(file(b), b.file_name().to_ascii_lowercase()))
            })
            .into_iter()
            .filter_entry(|e| !e.file_name().to_string_lossy().starts_with('.'))
            .flatten()
            .filter_map(|e| {
                let rel = e
                    .path()
                    .strip_prefix(&item)
                    .ok()?
                    .to_str()?
                    .replace('\\', "/");
                let path = format!("{from}/{rel}");
                let kind = if e.file_type().is_dir() {
                    FileKind::Folder
                } else {
                    paths::kind_of_file(&path)
                };
                Some(TreeEntry { path, kind })
            })
            .take(MAX_TRASHED_FOLDER_ENTRIES)
            .collect();
        Ok(entries)
    }

    /// Put a trashed file or folder back where it was (making its folder
    /// again if need be), or at `name 1.ext`, … if that's taken. Returns
    /// the path it's at.
    pub fn restore(&self, id: &str) -> Result<String> {
        let inner = &self.inner;
        let (dir, item) = inner.trash_item(id)?;
        let from = origin(&dir, &item).ok_or_else(|| Error::NotFound(id.to_string()))?;
        let path = inner.trash_path(&from, true)?;
        let _g = inner.lock_mutate();
        inner.require_root()?;
        let top = first_missing(&inner.root, &path);
        if let Some(parent) = inner.root.join(&path).parent() {
            fs::create_dir_all(parent).map_err(io_err(parent))?;
        }
        let placed = inner.place_free(&item, &path)?;
        inner.restore_images(&dir);
        let _ = fs::remove_dir_all(&dir);
        if let Some(o) = inner.observer() {
            o.restored(&path, &placed);
        }
        if !paths::is_ignored(&path) {
            inner.sync_placed(&path, top, &placed)?;
        }
        Ok(placed)
    }

    /// Delete a trashed file or folder for good.
    pub fn delete_trashed(&self, id: &str) -> Result<()> {
        let (dir, _) = self.inner.trash_item(id)?;
        fs::remove_dir_all(&dir).map_err(io_err(&dir))
    }

    /// Delete every item in the vault's trash for good.
    pub fn empty_trash(&self) -> Result<()> {
        for (_, dir) in self.inner.trash_items() {
            fs::remove_dir_all(&dir).map_err(io_err(&dir))?;
        }
        Ok(())
    }
}
