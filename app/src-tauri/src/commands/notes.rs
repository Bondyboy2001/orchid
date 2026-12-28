use std::path::Path;

use orchid_api::{CmdError, CmdResult};
use orchid_core::{
    Heading, Imported, MergeWriteOutcome, RenameReport, SearchHit, Trashed, TreeEntry, WriteOutcome,
};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, Runtime};

use crate::CoreResultExt as _;
use crate::prof_log;
use crate::shell::Shell;

use super::{blocking, header, raw_file, raw_text};

#[tauri::command]
pub async fn bibliography_keys<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Response> {
    blocking(move || {
        let note = app.state::<Shell>().vault()?.read(&path).into_cmd()?;
        Ok(Response::new(
            orchid_core::bibliography_keys(&note.text)
                .join("\n")
                .into_bytes(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn read_note<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Response> {
    prof_log(&app, "cmd:read_note:start");
    let handle = app.clone();
    let res = blocking(move || {
        let note = handle.state::<Shell>().read_note_early(&path)?;
        debug_assert_eq!(note.hash.len(), 64);
        let mut buf = Vec::with_capacity(note.hash.len() + note.text.len());
        buf.extend_from_slice(note.hash.as_bytes());
        buf.extend_from_slice(note.text.as_bytes());
        Ok(Response::new(buf))
    })
    .await;
    prof_log(&app, "cmd:read_note:end");
    res
}

#[tauri::command]
pub async fn read_note_lines<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    line: usize,
    limit: Option<usize>,
) -> CmdResult<Response> {
    blocking(move || {
        let text = app
            .state::<Shell>()
            .vault()?
            .read_lines(&path, line, limit)
            .into_cmd()?;
        Ok(Response::new(text.into_bytes()))
    })
    .await
}

/// Check repeat vault passes against disk without transferring entire notes to the editor.
#[tauri::command]
pub async fn note_hashes<R: Runtime>(
    app: AppHandle<R>,
    paths: Vec<String>,
) -> CmdResult<Vec<Option<String>>> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        if paths.len() < 4 {
            return Ok(paths.iter().map(|path| vault.hash(path).ok()).collect());
        }
        let workers = std::thread::available_parallelism()
            .map_or(4, usize::from)
            .min(8)
            .min(paths.len());
        let chunk_size = paths.len().div_ceil(workers);
        let results = std::thread::scope(|s| {
            let handles: Vec<_> = paths
                .chunks(chunk_size)
                .map(|chunk| {
                    let vault = &vault;
                    s.spawn(move || {
                        chunk
                            .iter()
                            .map(|path| vault.hash(path).ok())
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            let mut out = Vec::with_capacity(paths.len());
            for h in handles {
                out.extend(h.join().unwrap_or_default());
            }
            out
        });
        Ok(results)
    })
    .await
}

#[tauri::command]
pub async fn write_note<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> CmdResult<WriteOutcome> {
    // The UI sends short notes as JSON and long ones as a raw body.
    let (path, text, base_hash) = match request.body() {
        InvokeBody::Raw(_) => {
            let base_hash = header(&request, "base-hash")
                .ok_or_else(|| CmdError::InvalidPath("missing base-hash header".into()))?;
            let (path, text) = raw_text(&request, "path")?;
            (path, text, base_hash.to_owned())
        }
        InvokeBody::Json(v) => {
            let field = |name: &str| {
                v.get(name)
                    .and_then(|x| x.as_str())
                    .map(str::to_owned)
                    .ok_or_else(|| CmdError::InvalidPath(format!("missing {name}")))
            };
            (field("path")?, field("text")?, field("baseHash")?)
        }
    };
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        if orchid_core::is_ignored(&path) {
            vault.write_hidden(&path, &text, &base_hash)
        } else {
            vault.write(&path, &text, &base_hash)
        }
        .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn write_note_merged<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    text: String,
    base_hash: String,
    base_text: Option<String>,
) -> CmdResult<MergeWriteOutcome> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .write_or_merge(&path, &text, &base_hash, base_text.as_deref())
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn headings_of<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Vec<Heading>> {
    blocking(move || app.state::<Shell>().vault()?.headings_of(&path).into_cmd()).await
}

#[tauri::command]
pub async fn unlinked_mentions<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    limit: usize,
) -> CmdResult<Vec<SearchHit>> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .unlinked_mentions(&path, limit)
            .into_cmd()
    })
    .await
}

/// Paste plain text into the focused control using the platform's native command.
#[tauri::command]
pub fn paste_plain<R: Runtime>(webview: tauri::Webview<R>) {
    #[cfg(target_os = "macos")]
    crate::macos::paste_plain(&webview);
    #[cfg(target_os = "linux")]
    {
        let _ = webview.with_webview(|webview| {
            use webkit2gtk::WebViewExt;
            webview.inner().execute_editing_command("PasteAsPlainText");
        });
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = webview;
}

#[tauri::command]
pub async fn rich_paste(html: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || orchid_sites::paste::rich_paste(&html))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn create_note<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    text: String,
) -> CmdResult<String> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .create(&path, &text)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn create_folder<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .create_folder(&path)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn create_attachment<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> CmdResult<String> {
    let (path, bytes) = raw_file(&request, "create_attachment")?;
    let bytes = bytes.to_vec();
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .create_numbered(&path, &bytes)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn replace_file<R: Runtime>(app: AppHandle<R>, request: Request<'_>) -> CmdResult<bool> {
    let (path, bytes) = raw_file(&request, "replace_file")?;
    let number = |name| header(&request, name)?.parse::<u64>().ok();
    let range = number("from").zip(number("check"));
    let bytes = bytes.to_vec();
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        if let Some((from, check)) = range {
            return vault
                .replace_file_from(&path, from, check as usize, &bytes)
                .into_cmd();
        }
        vault.replace_file(&path, &bytes).into_cmd()?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn import_file<R: Runtime>(
    app: AppHandle<R>,
    src: String,
    dest_dir: String,
) -> CmdResult<Imported> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        vault.import_file(Path::new(&src), &dest_dir).into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn trash_removed_images<R: Runtime>(app: AppHandle<R>) -> CmdResult<()> {
    let vault = app.state::<Shell>().vault()?;
    blocking(move || vault.trash_removed_images().into_cmd()).await
}

#[tauri::command]
pub async fn delete_path<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || app.state::<Shell>().vault()?.delete(&path).into_cmd()).await
}

#[tauri::command]
pub async fn folder_lock<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    locked: Option<bool>,
) -> CmdResult<bool> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .folder_lock(&path, locked)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn check_delete_paths<R: Runtime>(
    app: AppHandle<R>,
    paths: Vec<String>,
) -> CmdResult<()> {
    blocking(move || {
        app.state::<Shell>()
            .vault()?
            .check_delete(&paths)
            .into_cmd()
    })
    .await
}

#[tauri::command]
pub async fn trash<R: Runtime>(app: AppHandle<R>) -> CmdResult<Vec<Trashed>> {
    blocking(move || Ok(app.state::<Shell>().vault()?.trash())).await
}

#[tauri::command]
pub async fn trashed_text<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<String> {
    blocking(move || app.state::<Shell>().vault()?.trashed_text(&id).into_cmd()).await
}

#[tauri::command]
pub async fn trashed_folder<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> CmdResult<Vec<TreeEntry>> {
    blocking(move || app.state::<Shell>().vault()?.trashed_folder(&id).into_cmd()).await
}

#[tauri::command]
pub async fn restore_trashed<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<String> {
    blocking(move || app.state::<Shell>().vault()?.restore(&id).into_cmd()).await
}

#[tauri::command]
pub async fn delete_trashed<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    blocking(move || app.state::<Shell>().vault()?.delete_trashed(&id).into_cmd()).await
}

#[tauri::command]
pub async fn empty_trash<R: Runtime>(app: AppHandle<R>) -> CmdResult<()> {
    blocking(move || app.state::<Shell>().vault()?.empty_trash().into_cmd()).await
}

#[tauri::command]
pub async fn rename_path<R: Runtime>(
    app: AppHandle<R>,
    from: String,
    to: String,
    update_links: bool,
) -> CmdResult<RenameReport> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        vault.rename(&from, &to, update_links).into_cmd()
    })
    .await
}

fn cached_figure(root: &Path, key: &str) -> Option<Vec<u8>> {
    let mut parts = key.split('/');
    let page = parts.next()?;
    let settings = parts.next()?;
    let number = parts.next()?.strip_prefix("fig")?.strip_suffix(".png")?;
    if parts.next().is_some()
        || page.len() != 32
        || settings.len() != 16
        || !page
            .bytes()
            .chain(settings.bytes())
            .all(|b| b.is_ascii_hexdigit())
        || number.is_empty()
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let file = root.join(key).canonicalize().ok()?;
    if !file.starts_with(root) || !file.is_file() {
        return None;
    }
    let bytes = std::fs::read(file).ok()?;
    bytes.starts_with(b"\x89PNG\r\n\x1a\n").then_some(bytes)
}

#[tauri::command]
pub async fn paste_aster_figures<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    keys: Vec<String>,
) -> CmdResult<std::collections::HashMap<String, String>> {
    let vault = app.state::<Shell>().vault()?;
    let cache = app
        .path()
        .cache_dir()
        .map_err(|e| CmdError::Io(e.to_string()))?;
    blocking(move || {
        let root = cache
            .join("aster/pages")
            .canonicalize()
            .map_err(|e| CmdError::Io(e.to_string()))?;
        Ok(import_figures(&vault, &root, &path, keys))
    })
    .await
}

fn import_figures(
    vault: &orchid_core::Vault,
    root: &Path,
    path: &str,
    keys: Vec<String>,
) -> std::collections::HashMap<String, String> {
    let mut saved = std::collections::HashMap::new();
    for key in keys {
        if let Some(bytes) = cached_figure(root, &key)
            && let Ok(local) = vault.create_numbered(path, &bytes)
        {
            saved.insert(key, local);
        }
    }
    saved
}

#[test]
fn aster_reads_only_cached_png_figures() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let key = "3a1128cc05e9179b4eef04f1947a05b6/9da05762f4cf9c4c/fig1.png";
    let file = root.join(key);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let png = b"\x89PNG\r\n\x1a\n";
    std::fs::write(&file, png).unwrap();
    assert_eq!(cached_figure(&root, key).unwrap(), png);
    assert!(cached_figure(&root, &format!("../{key}")).is_none());
    let folder = root.join("Vault");
    std::fs::create_dir(&folder).unwrap();
    let vault = orchid_core::Vault::open(
        &folder,
        &root.join("index"),
        orchid_core::VaultOptions {
            watch: false,
            background: false,
            ..Default::default()
        },
    )
    .unwrap();
    let saved = import_figures(&vault, &root, ".attachments/Book.png", vec![key.into()]);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(std::fs::read(folder.join(&saved[key])).unwrap(), png);
    std::fs::write(file, "not a png").unwrap();
    assert!(cached_figure(&root, key).is_none());
}
