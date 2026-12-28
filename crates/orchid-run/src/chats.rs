//! The copilot's saved chats, kept with the app (never in the vault): one
//! JSON file per chat in `<config>/chats/<vault key>/<id>.json`. The UI owns
//! the format; here chats are only stored, listed (each one's `meta`) and
//! deleted.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use orchid_api::error::{CmdError, CmdResult};
use orchid_api::fs::write_whole;
use orchid_api::hash::vault_key;

/// A chat file read for its `meta` alone: the messages are skipped, not built.
#[derive(serde::Deserialize)]
struct Head {
    meta: Option<serde_json::Value>,
}

/// Lean view of a chat file for full-text search: only `meta.id`, `meta.title`,
/// `meta.notes`, and `user`/`agent` item text are deserialized (tool payloads
/// and diffs are skipped without allocating).
#[derive(serde::Deserialize)]
struct SearchChat {
    meta: Option<SearchMeta>,
    #[serde(default)]
    items: Vec<SearchItem>,
}

#[derive(serde::Deserialize)]
struct SearchMeta {
    id: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    notes: Vec<String>,
}

#[derive(serde::Deserialize)]
struct SearchItem {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    text: String,
}

fn path_under(path: &str, prefix: &str) -> bool {
    path == prefix
        || (path.len() > prefix.len()
            && path.starts_with(prefix)
            && path.as_bytes()[prefix.len()] == b'/')
}

const INDEX_FILE: &str = "index.json";

#[derive(serde::Serialize, serde::Deserialize)]
struct IndexEntry {
    len: u64,
    mtime: u128,
    meta: serde_json::Value,
}

/// The saved index of a vault's chats; empty if it's missing or unreadable.
fn read_index(path: &Path) -> HashMap<String, IndexEntry> {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn stamp_of(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Some((meta.len(), mtime))
}

/// A saved chat's file, with the stamp that tells whether it has changed.
struct ChatFile {
    path: PathBuf,
    name: String,
    len: u64,
    mtime: u128,
}

/// The chats among a vault folder's `entries` (not its index).
fn chat_files(entries: std::fs::ReadDir) -> impl Iterator<Item = ChatFile> {
    entries.flatten().filter_map(|entry| {
        let path = entry.path();
        if path.extension().is_none_or(|x| x != "json") {
            return None;
        }
        let name = path.file_name()?.to_str()?.to_owned();
        if name == INDEX_FILE {
            return None;
        }
        let (len, mtime) = stamp_of(&path)?;
        Some(ChatFile {
            path,
            name,
            len,
            mtime,
        })
    })
}

struct CachedSearch {
    len: u64,
    mtime: u128,
    id: String,
    text: String,
}

fn load_search_entry(path: &Path, len: u64, mtime: u128) -> Option<CachedSearch> {
    let bytes = std::fs::read(path).ok()?;
    let chat = serde_json::from_slice::<SearchChat>(&bytes).ok()?;
    let meta = chat.meta?;
    let id = meta.id?;
    let mut text = meta.title.to_lowercase();
    for note in &meta.notes {
        text.push('\n');
        text.push_str(&note.to_lowercase());
    }
    for item in &chat.items {
        if (item.kind == "user" || item.kind == "agent") && !item.text.is_empty() {
            text.push('\n');
            text.push_str(&item.text.to_lowercase());
        }
    }
    Some(CachedSearch {
        len,
        mtime,
        id,
        text,
    })
}

pub struct Chats {
    dir: PathBuf,
    search_cache: Mutex<HashMap<PathBuf, HashMap<String, CachedSearch>>>,
}

impl Chats {
    /// Stored under `config_dir/chats`.
    pub fn new(config_dir: &Path) -> Chats {
        Chats {
            dir: config_dir.join("chats"),
            search_cache: Mutex::new(HashMap::new()),
        }
    }

    /// The `meta` of each chat saved for the vault at `root`, in no order.
    /// Unreadable files are skipped. Uses a per-vault `index.json` keyed by
    /// file size and mtime so unchanged chat files aren't re-read or parsed.
    pub fn list(&self, root: &Path) -> Vec<serde_json::Value> {
        let folder = self.folder(root);
        let Ok(entries) = std::fs::read_dir(&folder) else {
            return Vec::new();
        };
        let index_path = folder.join(INDEX_FILE);
        let mut cached = read_index(&index_path);
        let mut next: HashMap<String, IndexEntry> = HashMap::new();
        let mut dirty = false;
        for ChatFile {
            path,
            name,
            len,
            mtime,
        } in chat_files(entries)
        {
            if let Some(hit) = cached.remove(&name)
                && hit.len == len
                && hit.mtime == mtime
            {
                next.insert(name, hit);
                continue;
            }
            dirty = true;
            let Some(meta) = std::fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Head>(&bytes).ok()?.meta)
            else {
                continue;
            };
            next.insert(name, IndexEntry { len, mtime, meta });
        }
        if !cached.is_empty() {
            dirty = true;
        }
        if dirty && let Ok(text) = serde_json::to_string(&next) {
            let _ = write_whole(&index_path, &text);
        }
        next.into_values().map(|e| e.meta).collect()
    }

    pub fn load(&self, root: &Path, id: &str) -> CmdResult<String> {
        let file = self.file(root, id)?;
        std::fs::read_to_string(&file).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => CmdError::NotFound(id.into()),
            _ => CmdError::Io(e.to_string()),
        })
    }

    /// Write the chat whole: to a temporary file, then renamed over the old
    /// one, so a crash never leaves half a chat.
    pub fn save(&self, root: &Path, id: &str, chat: &str) -> CmdResult<()> {
        let file = self.file(root, id)?;
        let res = write_whole(&file, chat).map_err(|e| CmdError::Io(e.to_string()));
        if res.is_ok()
            && let Some(name) = file.file_name().and_then(|n| n.to_str())
            && let Ok(mut guard) = self.search_cache.lock()
            && let Some(vault_cache) = guard.get_mut(&self.folder(root))
        {
            vault_cache.remove(name);
        }
        res
    }

    /// Delete a chat (gone already is fine).
    pub fn delete(&self, root: &Path, id: &str) -> CmdResult<()> {
        let file = self.file(root, id)?;
        let res = match std::fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(CmdError::Io(e.to_string())),
            _ => Ok(()),
        };
        if res.is_ok()
            && let Some(name) = file.file_name().and_then(|n| n.to_str())
            && let Ok(mut guard) = self.search_cache.lock()
            && let Some(vault_cache) = guard.get_mut(&self.folder(root))
        {
            vault_cache.remove(name);
        }
        res
    }

    /// Drop all cached lowercased chat transcripts (called on vault switch/close).
    pub fn clear_search_cache(&self) {
        if let Ok(mut guard) = self.search_cache.lock() {
            guard.clear();
        }
    }

    /// Ids of chats in `root` whose title, notes, or `user`/`agent` message text
    /// contain every whitespace-separated word of `query` (case-insensitive).
    pub fn search(&self, root: &Path, query: &str) -> Vec<String> {
        let words: Vec<String> = query
            .to_lowercase()
            .split_whitespace()
            .map(str::to_owned)
            .collect();
        if words.is_empty() {
            return Vec::new();
        }
        let folder = self.folder(root);
        let Ok(entries) = std::fs::read_dir(&folder) else {
            return Vec::new();
        };
        let mut prev_stamps: HashMap<String, (u64, u128)> = self
            .search_cache
            .lock()
            .ok()
            .and_then(|g| {
                g.get(&folder).map(|m| {
                    m.iter()
                        .map(|(k, v)| (k.clone(), (v.len, v.mtime)))
                        .collect()
                })
            })
            .unwrap_or_default();
        let mut fresh: Vec<(String, CachedSearch)> = Vec::new();
        let mut live_names: Vec<String> = Vec::new();
        let mut hit_names: Vec<(String, u64, u128)> = Vec::new();
        for ChatFile {
            path,
            name,
            len,
            mtime,
        } in chat_files(entries)
        {
            live_names.push(name.clone());
            if prev_stamps
                .remove(&name)
                .is_some_and(|(l, m)| l == len && m == mtime)
            {
                hit_names.push((name, len, mtime));
            } else if let Some(c) = load_search_entry(&path, len, mtime) {
                fresh.push((name, c));
            }
        }
        let mut matched = Vec::new();
        if let Ok(mut guard) = self.search_cache.lock() {
            let vault_cache = guard.entry(folder.clone()).or_default();
            for (name, c) in fresh {
                vault_cache.insert(name, c);
            }
            // Reload any hit that a concurrent save/delete evicted while we read disk.
            for (name, len, mtime) in hit_names {
                let valid = vault_cache
                    .get(&name)
                    .is_some_and(|c| c.len == len && c.mtime == mtime);
                if !valid && let Some(c) = load_search_entry(&folder.join(&name), len, mtime) {
                    vault_cache.insert(name, c);
                }
            }
            for name in &live_names {
                if let Some(c) = vault_cache.get(name)
                    && words.iter().all(|w| c.text.contains(w.as_str()))
                {
                    matched.push(c.id.clone());
                }
            }
            let live: std::collections::HashSet<&str> =
                live_names.iter().map(String::as_str).collect();
            vault_cache.retain(|k, _| live.contains(k.as_str()));
            if guard.len() > 4 {
                guard.retain(|k, _| k == &folder);
            }
        }
        matched
    }

    /// Rewrite `meta.notes` in saved chats when `from` was renamed to `to`
    /// (including files under a renamed folder), skipping `skip_ids`.
    /// Returns the number of chat files updated.
    pub fn rename_notes(&self, root: &Path, from: &str, to: &str, skip_ids: &[String]) -> u32 {
        let folder = self.folder(root);
        let Ok(entries) = std::fs::read_dir(&folder) else {
            return 0;
        };
        let index_path = folder.join(INDEX_FILE);
        let mut cached = read_index(&index_path);
        let mut index_dirty = false;
        let mut evicted: Vec<String> = Vec::new();
        // If `from` contains no JSON-escaped characters, any chat referencing it
        // in `meta.notes` must contain `from` verbatim in its JSON bytes; skip
        // full DOM parsing for chats that don't mention it at all.
        let fast_needle = (!from.is_empty()
            && from.bytes().all(|b| b >= 0x20 && b != b'"' && b != b'\\'))
        .then_some(from.as_bytes());
        let mut updated = 0u32;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.extension().is_some_and(|x| x == "json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|n| n.to_str()) else {
                continue;
            };
            if stem == "index" || skip_ids.iter().any(|s| s == stem) {
                continue;
            }
            let name = path.file_name().and_then(|n| n.to_str());
            if let Some(name) = name
                && let Some(hit) = cached.get(name)
                && let Some((len, mtime)) = stamp_of(&path)
                && hit.len == len
                && hit.mtime == mtime
            {
                let mentions = hit
                    .meta
                    .get("notes")
                    .and_then(|n| n.as_array())
                    .is_some_and(|notes| {
                        notes
                            .iter()
                            .filter_map(|item| item.as_str())
                            .any(|s| path_under(s, from))
                    });
                if !mentions {
                    continue;
                }
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if let Some(needle) = fast_needle
                && !bytes.windows(needle.len()).any(|w| w == needle)
            {
                continue;
            }
            let Ok(mut doc) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                continue;
            };
            let Some(notes) = doc
                .get_mut("meta")
                .and_then(|m| m.get_mut("notes"))
                .and_then(|n| n.as_array_mut())
            else {
                continue;
            };
            let mut changed = false;
            for item in notes.iter_mut() {
                if let Some(s) = item.as_str()
                    && path_under(s, from)
                {
                    let next = format!("{to}{}", &s[from.len()..]);
                    *item = serde_json::Value::String(next);
                    changed = true;
                }
            }
            if changed
                && let Ok(text) = serde_json::to_string(&doc)
                && write_whole(&path, &text).is_ok()
            {
                updated += 1;
                if let Some(name) = name {
                    evicted.push(name.to_owned());
                    if let Some(meta) = doc.get("meta").cloned()
                        && let Some((len, mtime)) = stamp_of(&path)
                    {
                        cached.insert(name.to_owned(), IndexEntry { len, mtime, meta });
                        index_dirty = true;
                    }
                }
            }
        }
        if !evicted.is_empty()
            && let Ok(mut guard) = self.search_cache.lock()
            && let Some(vault_cache) = guard.get_mut(&folder)
        {
            for name in &evicted {
                vault_cache.remove(name);
            }
        }
        if index_dirty && let Ok(text) = serde_json::to_string(&cached) {
            let _ = write_whole(&index_path, &text);
        }
        updated
    }

    /// A vault's folder, named by its FNV-1a hash key.
    fn folder(&self, root: &Path) -> PathBuf {
        self.dir.join(vault_key(root))
    }

    /// Ids are the UI's own (letters, digits, `-`, `_`): never a path.
    fn file(&self, root: &Path, id: &str) -> CmdResult<PathBuf> {
        let ok = !id.is_empty()
            && id.len() <= 64
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if !ok {
            return Err(CmdError::InvalidPath(id.into()));
        }
        Ok(self.folder(root).join(format!("{id}.json")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chats_are_saved_listed_loaded_and_deleted_per_vault() {
        let dir = tempfile::tempdir().unwrap();
        let chats = Chats::new(dir.path());
        let (a, b) = (Path::new("/vaults/A"), Path::new("/vaults/B"));
        assert!(chats.list(a).is_empty(), "nothing saved yet");
        chats
            .save(a, "c1", r#"{"meta":{"id":"c1"},"items":[1]}"#)
            .unwrap();
        chats
            .save(a, "c2", r#"{"meta":{"id":"c2"},"items":[]}"#)
            .unwrap();
        chats
            .save(a, "c1", r#"{"meta":{"id":"c1","n":2},"items":[1,2]}"#)
            .unwrap();
        chats.save(b, "c3", r#"{"meta":{"id":"c3"}}"#).unwrap();
        let mut ids: Vec<String> = chats
            .list(a)
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        assert_eq!(ids, ["c1", "c2"]);
        assert_eq!(
            chats.load(a, "c1").unwrap(),
            r#"{"meta":{"id":"c1","n":2},"items":[1,2]}"#
        );
        assert_eq!(chats.load(b, "c1"), Err(CmdError::NotFound("c1".into())));
        chats.delete(a, "c1").unwrap();
        chats.delete(a, "c1").unwrap();
        assert_eq!(chats.list(a).len(), 1);
    }

    #[test]
    fn ids_cannot_reach_outside_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let chats = Chats::new(dir.path());
        for bad in ["", "../x", "a/b", "a.json", &"x".repeat(65)] {
            assert!(
                matches!(
                    chats.save(Path::new("/v"), bad, "{}"),
                    Err(CmdError::InvalidPath(_))
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn broken_files_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let chats = Chats::new(dir.path());
        let root = Path::new("/v");
        chats.save(root, "ok", r#"{"meta":{"id":"ok"}}"#).unwrap();
        chats.save(root, "bad", "not json").unwrap();
        chats.save(root, "nometa", "{}").unwrap();
        assert_eq!(chats.list(root).len(), 1);
    }

    #[test]
    fn search_and_rename_notes() {
        let dir = tempfile::tempdir().unwrap();
        let chats = Chats::new(dir.path());
        let root = Path::new("/v");
        chats
            .save(
                root,
                "c1",
                r#"{"meta":{"id":"c1","title":"Alpha","notes":["dir/a.md","other.md"]},"items":[{"kind":"user","text":"Explain Eigenvalues"},{"kind":"tool","text":"secret_tool_output"}]}"#,
            )
            .unwrap();
        chats
            .save(
                root,
                "c2",
                r#"{"meta":{"id":"c2","title":"Beta","notes":["dir/b.md"]},"items":[{"kind":"agent","text":"Quantum Mechanics"}]}"#,
            )
            .unwrap();
        assert_eq!(chats.search(root, "alpha eigen"), vec!["c1"]);
        assert_eq!(
            chats.search(root, "secret_tool_output"),
            Vec::<String>::new()
        );
        assert_eq!(chats.search(root, "quantum"), vec!["c2"]);

        let updated = chats.rename_notes(root, "dir", "renamed", &["c2".to_owned()]);
        assert_eq!(updated, 1);
        let c1: serde_json::Value = serde_json::from_str(&chats.load(root, "c1").unwrap()).unwrap();
        assert_eq!(
            c1["meta"]["notes"],
            serde_json::json!(["renamed/a.md", "other.md"])
        );
        let c2: serde_json::Value = serde_json::from_str(&chats.load(root, "c2").unwrap()).unwrap();
        assert_eq!(c2["meta"]["notes"], serde_json::json!(["dir/b.md"]));
    }
}
