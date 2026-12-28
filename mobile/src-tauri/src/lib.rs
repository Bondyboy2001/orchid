//! Orchid on iPhone and iPad. The vault is the desktop app's own
//! `orchid-core` (files on disk, SQLite index, tantivy search), so a vault
//! is plain files, as on the desktop.
//! What a phone can't run (TeX, Typst, Manim) goes to orchid-render.

mod markdown;
mod render;
mod root;

use std::ops::ControlFlow;
use std::path::PathBuf;
use std::sync::Arc;

use orchid_core::{
    NoteContent, SearchHit, SwitchMatch, TreeEntry, Vault, VaultOptions, WriteOutcome,
};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::Manager;

type Res<T> = Result<T, String>;
type Opened = Res<(Arc<Vault>, VaultInfo)>;

/// The vault opens on a thread of its own at launch (its first scan can
/// take a moment); commands wait for it.
#[derive(Default)]
struct Opening {
    vault: Mutex<Option<Opened>>,
    ready: Condvar,
}

impl Opening {
    fn set(&self, v: Opened) {
        *self.vault.lock() = Some(v);
        self.ready.notify_all();
    }

    fn wait(&self) -> Opened {
        let mut g = self.vault.lock();
        while g.is_none() {
            self.ready.wait(&mut g);
        }
        g.clone().unwrap()
    }
}

struct AppState {
    opening: Arc<Opening>,
    render: render::Client,
}

#[derive(Debug, Clone, Serialize)]
struct VaultInfo {
    root: String,
}

/// Run `f` on the vault off the main thread.
async fn with_vault<T: Send + 'static>(
    state: &tauri::State<'_, AppState>,
    f: impl FnOnce(&Vault) -> orchid_core::Result<T> + Send + 'static,
) -> Res<T> {
    let opening = state.opening.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (vault, _) = opening.wait()?;
        f(&vault).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn vault_info(state: tauri::State<'_, AppState>) -> Res<VaultInfo> {
    let opening = state.opening.clone();
    tauri::async_runtime::spawn_blocking(move || opening.wait().map(|(_, info)| info))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn tree(state: tauri::State<'_, AppState>) -> Res<Vec<TreeEntry>> {
    with_vault(&state, |v| v.tree()).await
}

#[tauri::command]
async fn read(state: tauri::State<'_, AppState>, path: String) -> Res<NoteContent> {
    with_vault(&state, move |v| v.read(&path)).await
}

/// A conflict: another device changed the note, through iCloud, since it
/// was read.
#[tauri::command]
async fn write(
    state: tauri::State<'_, AppState>,
    path: String,
    text: String,
    base_hash: String,
) -> Res<WriteOutcome> {
    with_vault(&state, move |v| v.write(&path, &text, &base_hash)).await
}

/// A new note; returns the path it got (numbered if taken).
#[tauri::command]
async fn create(state: tauri::State<'_, AppState>, path: String, text: String) -> Res<String> {
    with_vault(&state, move |v| v.create_numbered(&path, text.as_bytes())).await
}

#[tauri::command]
async fn create_folder(state: tauri::State<'_, AppState>, path: String) -> Res<()> {
    with_vault(&state, move |v| v.create_folder(&path)).await
}

/// To the vault’s `.orchid/trash`, as on the desktop.
#[tauri::command]
async fn delete(state: tauri::State<'_, AppState>, path: String) -> Res<()> {
    with_vault(&state, move |v| v.delete(&path)).await
}

#[tauri::command]
async fn rename(state: tauri::State<'_, AppState>, from: String, to: String) -> Res<()> {
    with_vault(&state, move |v| v.rename(&from, &to, true).map(|_| ())).await
}

/// The file on disk, for images and PDFs shown through the asset protocol.
#[tauri::command]
async fn disk_path(state: tauri::State<'_, AppState>, path: String) -> Res<String> {
    with_vault(&state, move |v| {
        v.disk_file(&path).map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
async fn quick_switch(state: tauri::State<'_, AppState>, query: String) -> Res<Vec<SwitchMatch>> {
    with_vault(&state, move |v| Ok(v.quick_switch(&query, 40))).await
}

#[tauri::command]
async fn search(state: tauri::State<'_, AppState>, query: String) -> Res<Vec<SearchHit>> {
    with_vault(&state, move |v| {
        let mut hits = Vec::new();
        v.search(&query, 50, |h| {
            hits.push(h);
            ControlFlow::Continue(())
        })?;
        Ok(hits)
    })
    .await
}

/// A wiki link's target from the note it's in, or None if it's dead.
#[tauri::command]
async fn resolve(
    state: tauri::State<'_, AppState>,
    from: String,
    target: String,
) -> Res<Option<String>> {
    with_vault(&state, move |v| Ok(v.resolve(&from, &target, false))).await
}

/// A note's Markdown as HTML for the reading view.
#[tauri::command]
async fn render_markdown(text: String) -> Res<String> {
    tauri::async_runtime::spawn_blocking(move || markdown::to_html(&text))
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let cache = app.path().app_cache_dir()?;
            let documents = app.path().document_dir()?;
            let config = app.path().app_config_dir()?;
            let opening = Arc::new(Opening::default());
            {
                let opening = opening.clone();
                std::thread::Builder::new()
                    .name("vault-open".into())
                    .spawn(move || opening.set(open_vault(documents, cache)))?;
            }
            app.manage(AppState {
                opening,
                render: render::Client::new(config.join("render.json")),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_info,
            tree,
            read,
            write,
            create,
            create_folder,
            delete,
            rename,
            disk_path,
            quick_switch,
            search,
            resolve,
            render_markdown,
            render::render_settings,
            render::set_render_settings,
            render::render_typeset,
            render::render_manim,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Orchid");
}

fn open_vault(documents: PathBuf, cache: PathBuf) -> Opened {
    let root = root::vault_root(&documents);
    std::fs::create_dir_all(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    let cache = cache.join("vault");
    let opts = VaultOptions::default();
    // Watching picks up files added through the Files app; if the platform
    // can't watch, the vault still opens, rescanned on resume.
    let vault = Vault::open(&root, &cache, opts).or_else(|_| {
        Vault::open(
            &root,
            &cache,
            VaultOptions {
                watch: false,
                ..VaultOptions::default()
            },
        )
    });
    let vault = vault.map_err(|e| e.to_string())?;
    Ok((
        Arc::new(vault),
        VaultInfo {
            root: root.to_string_lossy().into_owned(),
        },
    ))
}
