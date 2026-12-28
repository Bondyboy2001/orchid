//! What Orchid remembers about a vault, as plain JSON files rather than in
//! the WebView's storage (which a cache cleaner can wipe and nothing syncs):
//! what belongs to the vault (settings, reading places, locked notes,
//! icons) in its hidden `.orchid/` folder, so it travels with the vault and
//! Syncthing keeps versions of it; what belongs to this machine (open tabs,
//! recent files, folders expanded) under the app's data folder. The UI's own
//! format, opaque here: one file per name.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use orchid_api::{CmdError, CmdResult};
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use tauri::{AppHandle, Manager, Runtime};

use crate::shell::Shell;

/// The vault's own folder of them.
const VAULT_DIR: &str = ".orchid";
/// Subfolder inside `.orchid/` for user CSS snippets (`*.css`).
const SNIPPETS_DIR: &str = "snippets";
/// Maximum bytes read per CSS snippet file.
const MAX_SNIPPET_BYTES: u64 = 512 * 1024;

/// Held while a file is compared and written, or its copies taken in.
static WRITING: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// A user CSS snippet from `<vault>/.orchid/snippets/<name>.css`.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct CssSnippet {
    pub name: String,
    pub css: String,
}

/// A vault's remembered state, by name (`settings` → `settings.json`).
#[derive(Serialize, Default)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct VaultStateFiles {
    /// The vault it's for.
    root: String,
    /// In the vault's `.orchid/`.
    vault: HashMap<String, String>,
    /// This machine's, under the app's data folder.
    machine: HashMap<String, String>,
}

/// Where `scope`'s files for the vault at `root` go.
fn dir<R: Runtime>(app: &AppHandle<R>, root: &Path, scope: &str) -> CmdResult<PathBuf> {
    match scope {
        "vault" => Ok(root.join(VAULT_DIR)),
        "machine" => {
            let data = app
                .path()
                .app_data_dir()
                .map_err(|e| CmdError::Io(e.to_string()))?;
            let key = orchid_api::hash::vault_key(root);
            Ok(data.join("vaults").join(key))
        }
        _ => Err(CmdError::Io(format!("no such scope: {scope}"))),
    }
}

/// A name the UI gives: lowercase letters and dashes only, so it can't
/// leave the folder.
fn valid(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

/// Every `<name>.json` in `dir`, by name.
fn read_all(dir: &Path) -> HashMap<String, String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return HashMap::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry
                .file_name()
                .to_str()?
                .strip_suffix(".json")?
                .to_owned();
            valid(&name).then_some(())?;
            Some((name, std::fs::read_to_string(entry.path()).ok()?))
        })
        .collect()
}

/// A JSON object's entries as they are, in their order.
struct Entries(Vec<(String, Box<RawValue>)>);

impl<'de> Deserialize<'de> for Entries {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Entries;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Entries, A::Error> {
                let mut all = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    all.push(entry);
                }
                Ok(Entries(all))
            }
        }
        d.deserialize_map(V)
    }
}

impl Serialize for Entries {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(self.0.iter().map(|(k, v)| (k, v)))
    }
}

/// `kept` with what only `other` has: an object's entries, before its own
/// (the last are the latest read), or a list's items. `None` if they aren't
/// both one or the other.
fn with_missing(kept: &str, other: &str) -> Option<String> {
    if let (Ok(kept), Ok(other)) = (
        serde_json::from_str::<Vec<String>>(kept),
        serde_json::from_str::<Vec<String>>(other),
    ) {
        let missing: Vec<_> = other.into_iter().filter(|p| !kept.contains(p)).collect();
        return serde_json::to_string(&[kept, missing].concat()).ok();
    }
    let kept: Entries = serde_json::from_str(kept).ok()?;
    let mut all: Entries = serde_json::from_str(other).ok()?;
    all.0
        .retain(|(k, _)| !kept.0.iter().any(|(own, _)| own == k));
    all.0.extend(kept.0);
    serde_json::to_string(&all).ok()
}

/// Written here and on another machine before they synced, a file has a copy
/// beside it (`settings.sync-conflict-….json`): what only the copy has goes
/// into the file, and the copy goes.
fn take_in_copies(dir: &Path) {
    let _one = WRITING.lock();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(file) = entry
            .file_name()
            .to_str()
            .and_then(crate::sync_conflicts::original)
        else {
            continue;
        };
        if !file.strip_suffix(".json").is_some_and(valid) {
            continue;
        }
        let file = dir.join(file);
        let (Ok(kept), Ok(other)) = (
            std::fs::read_to_string(&file),
            std::fs::read_to_string(entry.path()),
        ) else {
            continue;
        };
        if let Some(text) = with_missing(&kept, &other)
            && orchid_api::fs::write_whole(&file, text).is_ok()
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The open vault's remembered state; `None` with no vault open.
#[tauri::command]
pub async fn vault_state<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<VaultStateFiles>> {
    crate::prof_log(&app, "cmd:vault_state:start");
    let handle = app.clone();
    let res = crate::commands::blocking(move || {
        let Some(root) = handle.state::<Shell>().known_root() else {
            return Ok(None);
        };
        let shared = dir(&handle, &root, "vault")?;
        take_in_copies(&shared);
        Ok(Some(VaultStateFiles {
            root: root.to_string_lossy().into_owned(),
            vault: read_all(&shared),
            machine: read_all(&dir(&handle, &root, "machine")?),
        }))
    })
    .await;
    crate::prof_log(&app, "cmd:vault_state:end");
    res
}

/// Keep `text` as `scope`'s `name` for the vault at `root`, written whole.
/// Skipped if that vault is no longer the open one (a write that was
/// waiting when another vault opened). With `seen`, what the file held when
/// the UI last knew ("" for no file): if another machine has changed it
/// since, nothing is written and its text comes back, to be merged first.
#[tauri::command]
pub async fn write_vault_state<R: Runtime>(
    app: AppHandle<R>,
    root: String,
    scope: String,
    name: String,
    text: String,
    seen: Option<String>,
) -> CmdResult<Option<String>> {
    if !valid(&name) {
        return Err(CmdError::Io(format!("not a state name: {name}")));
    }
    crate::commands::blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        if vault.root() != Path::new(&root) {
            return Ok(None);
        }
        let file = dir(&app, vault.root(), &scope)?.join(format!("{name}.json"));
        write_unless_changed(&file, text, seen).map_err(|e| CmdError::Io(e.to_string()))
    })
    .await
}

fn write_unless_changed(
    file: &Path,
    text: String,
    seen: Option<String>,
) -> std::io::Result<Option<String>> {
    let _one = WRITING.lock();
    if let Some(seen) = seen
        && let Ok(now) = std::fs::read_to_string(file)
        && now != seen
        && now != text
    {
        return Ok(Some(now));
    }
    orchid_api::fs::write_whole(file, text)?;
    Ok(None)
}

fn read_snippets_in(dir: &Path) -> Vec<CssSnippet> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut snippets: Vec<CssSnippet> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let file_name = entry.file_name();
            let name = file_name.to_str()?.strip_suffix(".css")?.to_owned();
            if name.is_empty() || name.starts_with('.') {
                return None;
            }
            let meta = entry.metadata().ok()?;
            if meta.len() > MAX_SNIPPET_BYTES {
                return None;
            }
            let css = std::fs::read_to_string(&path).ok()?;
            Some(CssSnippet { name, css })
        })
        .collect();
    snippets.sort_by(|a, b| a.name.cmp(&b.name));
    snippets
}

fn save_snippet(root: &Path, name: &str, css: &str) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind, Write};
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\', ':'])
        || css.len() as u64 > MAX_SNIPPET_BYTES
    {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            "Invalid CSS snippet name or size",
        ));
    }
    let dir = root.join(VAULT_DIR).join(SNIPPETS_DIR);
    std::fs::create_dir_all(&dir)?;
    if !dir.canonicalize()?.starts_with(root.canonicalize()?) {
        return Err(Error::new(
            ErrorKind::PermissionDenied,
            "Snippets folder is outside the vault",
        ));
    }
    let path = dir.join(format!("{name}.css"));
    let mut file = std::fs::File::create_new(&path).map_err(|err| {
        if err.kind() == ErrorKind::AlreadyExists {
            Error::new(err.kind(), format!("{name}.css already exists"))
        } else {
            err
        }
    })?;
    file.write_all(css.as_bytes()).inspect_err(|_| {
        let _ = std::fs::remove_file(path);
    })
}

#[tauri::command]
pub async fn import_snippet<R: Runtime>(
    app: AppHandle<R>,
    root: String,
    name: String,
    css: String,
) -> CmdResult<()> {
    crate::commands::blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        if vault.root() != Path::new(&root) {
            return Err(CmdError::Io("Vault changed during import".into()));
        }
        save_snippet(vault.root(), &name, &css).map_err(|e| CmdError::Io(e.to_string()))
    })
    .await
}

/// Custom CSS snippets from the open vault's `.orchid/snippets/*.css`.
#[tauri::command]
pub async fn vault_snippets<R: Runtime>(app: AppHandle<R>) -> CmdResult<Vec<CssSnippet>> {
    crate::commands::blocking(move || {
        let Some(root) = app.state::<Shell>().known_root() else {
            return Ok(Vec::new());
        };
        Ok(read_snippets_in(&root.join(VAULT_DIR).join(SNIPPETS_DIR)))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_in_their_folder() {
        assert!(valid("pdf-places"));
        for bad in ["", "../x", "a/b", "Settings", "a.json", "a b"] {
            assert!(!valid(bad), "{bad}");
        }
    }

    #[test]
    fn reads_only_named_json_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("settings.json"), "{\"a\":1}").unwrap();
        std::fs::write(dir.path().join("settings.json.3.tmp"), "half").unwrap();
        std::fs::write(dir.path().join("Notes.json"), "{}").unwrap();
        let all = read_all(dir.path());
        assert_eq!(all.len(), 1);
        assert_eq!(all["settings"], "{\"a\":1}");
        assert!(read_all(&dir.path().join("missing")).is_empty());
    }

    #[test]
    fn a_file_changed_since_it_was_seen_is_not_written_over() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("settings.json");
        let write = |text: &str, seen: Option<&str>| {
            write_unless_changed(&file, text.into(), seen.map(String::from)).unwrap()
        };
        assert_eq!(write("1", Some("")), None);
        assert_eq!(write("2", Some("1")), None);
        std::fs::write(&file, "theirs").unwrap();
        assert_eq!(write("3", Some("2")).as_deref(), Some("theirs"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "theirs");
        assert_eq!(write("3", None), None);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "3");
    }

    #[test]
    fn a_syncs_copy_gives_what_only_it_has_and_goes() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        std::fs::write(at("text-places.json"), r#"{"b.md":{"line":2},"a.md":1}"#).unwrap();
        std::fs::write(
            at("text-places.sync-conflict-20261225-122426-4EJVGB4.json"),
            r#"{"z.md":9,"a.md":7}"#,
        )
        .unwrap();
        std::fs::write(at("locked.json"), r#"["a.md"]"#).unwrap();
        std::fs::write(
            at("locked.sync-conflict-20261225-122426-4EJVGB4.json"),
            r#"["b.md","a.md"]"#,
        )
        .unwrap();
        std::fs::write(at("icons.json"), "{}").unwrap();
        let broken = at("icons.sync-conflict-20261225-122426-4EJVGB4.json");
        std::fs::write(&broken, "{half").unwrap();
        take_in_copies(dir.path());
        let all = read_all(dir.path());
        assert_eq!(
            all["text-places"],
            r#"{"z.md":9,"b.md":{"line":2},"a.md":1}"#
        );
        assert_eq!(all["locked"], r#"["a.md","b.md"]"#);
        assert!(broken.exists(), "one that can't be read is left");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 4);
    }

    #[test]
    fn imports_snippets_without_overwriting_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        save_snippet(root, "theme", "body {}").unwrap();
        assert!(save_snippet(root, "theme", "changed").is_err());
        assert!(save_snippet(root, "../other", "").is_err());
        assert!(save_snippet(root, "big", &"x".repeat(MAX_SNIPPET_BYTES as usize + 1)).is_err());
        let snippets = read_snippets_in(&root.join(VAULT_DIR).join(SNIPPETS_DIR));
        assert_eq!(snippets.len(), 1);
        assert_eq!(snippets[0].css, "body {}");
    }

    #[test]
    fn reads_sorted_css_snippets() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b-theme.css"), "body { color: red; }").unwrap();
        std::fs::write(dir.path().join("a-font.css"), ":root { --a: 1; }").unwrap();
        std::fs::write(dir.path().join(".hidden.css"), "ignored").unwrap();
        std::fs::write(dir.path().join("notes.txt"), "ignored").unwrap();
        let snippets = read_snippets_in(dir.path());
        assert_eq!(
            snippets,
            vec![
                CssSnippet {
                    name: "a-font".into(),
                    css: ":root { --a: 1; }".into()
                },
                CssSnippet {
                    name: "b-theme".into(),
                    css: "body { color: red; }".into()
                },
            ]
        );
    }
}
