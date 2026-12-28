use std::path::Path;
use std::sync::Arc;

use orchid_api::{CmdError, CmdResult};
use orchid_core::{TreeEntry, Vault, VaultOptions};
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Manager, Runtime};

use crate::CoreResultExt as _;
use crate::history::History;
use crate::shell::{OpenRequest, Shell, VaultInfo};
use crate::{events, prof_log};

use super::{blocking, raw_file, reset_transient_state};

#[tauri::command]
pub async fn open_vault<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<VaultInfo> {
    blocking(move || {
        let shell = app.state::<Shell>();
        let vault = open_in_app(&app, &shell, Path::new(&path), true)?;
        reset_transient_state(&app);
        Ok(VaultInfo::of(vault.root()))
    })
    .await
}

/// Open `root` and `wire` it to the window; `remember` adds it to recent vaults.
pub fn open_in_app<R: Runtime>(
    app: &AppHandle<R>,
    shell: &Shell,
    root: &Path,
    remember: bool,
) -> CmdResult<Arc<Vault>> {
    crate::sample_vault::maybe_seed_sample_vault(app, root);
    let vault = shell.open(root, VaultOptions::default(), remember)?;
    wire(app, &vault);
    Ok(vault)
}

/// Allow `<img src=asset://…>` loads from `vault` and forward vault events.
pub fn wire<R: Runtime>(app: &AppHandle<R>, vault: &Arc<Vault>) {
    // Hidden files are skipped by asset `**` globs, so attachments must be allowed explicitly.
    let scope = app.asset_protocol_scope();
    let _ = scope.allow_directory(vault.root(), true);
    let _ = scope.allow_directory(vault.root().join(orchid_core::ATTACHMENTS), true);
    let keeper = app.state::<History>().keeper(vault.root());
    let _ = vault.observe_notes(Arc::new(keeper));
    events::forward(app.clone(), vault);
    crate::pdf_search::start(vault);
    crate::sync_conflicts::start(vault, app.state::<History>().inner().clone());
}

#[tauri::command]
pub async fn close_vault<R: Runtime>(app: AppHandle<R>) -> CmdResult<()> {
    blocking(move || {
        app.state::<Shell>().close();
        reset_transient_state(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn current_vault<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<VaultInfo>> {
    prof_log(&app, "cmd:current_vault:start");
    let handle = app.clone();
    let res = blocking(move || Ok(handle.state::<Shell>().info())).await;
    prof_log(&app, "cmd:current_vault:end");
    res
}

#[tauri::command]
pub async fn recent_vaults<R: Runtime>(app: AppHandle<R>) -> Vec<VaultInfo> {
    blocking(move || Ok(app.state::<Shell>().recent()))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn forget_vault<R: Runtime>(app: AppHandle<R>, path: String) {
    let _ = blocking(move || {
        app.state::<Shell>().forget(Path::new(&path));
        Ok(())
    })
    .await;
}

#[tauri::command]
pub async fn take_open_request<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<OpenRequest>> {
    blocking(move || app.state::<Shell>().take_open_request()).await
}

#[tauri::command]
pub async fn vault_available<R: Runtime>(app: AppHandle<R>) -> CmdResult<bool> {
    blocking(move || Ok(app.state::<Shell>().vault()?.root().is_dir())).await
}

#[tauri::command]
pub async fn rescan<R: Runtime>(app: AppHandle<R>) -> CmdResult<()> {
    blocking(move || app.state::<Shell>().vault()?.rescan().into_cmd()).await
}

#[tauri::command]
pub async fn is_ready<R: Runtime>(app: AppHandle<R>) -> CmdResult<bool> {
    blocking(move || Ok(app.state::<Shell>().vault()?.is_ready())).await
}

#[tauri::command]
pub async fn tree<R: Runtime>(app: AppHandle<R>) -> CmdResult<Response> {
    prof_log(&app, "cmd:tree:start");
    let handle = app.clone();
    let res = blocking(move || {
        let entries = handle.state::<Shell>().vault()?.tree().into_cmd()?;
        let size = entries.iter().map(|e| e.path.len() + 2).sum();
        let mut buf = Vec::with_capacity(size);
        for entry in entries {
            let tag = match entry.kind {
                orchid_core::FileKind::Note => b'n',
                orchid_core::FileKind::Folder => b'f',
                orchid_core::FileKind::Attachment => b'a',
            };
            buf.push(tag);
            buf.extend_from_slice(entry.path.as_bytes());
            buf.push(0);
        }
        Ok(Response::new(buf))
    })
    .await;
    prof_log(&app, "cmd:tree:end");
    res
}

#[tauri::command]
pub async fn list_hidden<R: Runtime>(app: AppHandle<R>, dir: String) -> CmdResult<Vec<TreeEntry>> {
    let handle = app.clone();
    blocking(move || {
        let vault = handle.state::<Shell>().vault()?;
        let entries = vault.list_hidden(&dir).into_cmd()?;
        let scope = handle.asset_protocol_scope();
        if !dir.is_empty()
            && let Ok(abs) = vault.disk_file_any(&dir)
        {
            let _ = scope.allow_directory(abs, true);
        }
        for entry in &entries {
            if entry.kind == orchid_core::FileKind::Folder
                && let Ok(abs) = vault.disk_file_any(&entry.path)
            {
                let _ = scope.allow_directory(abs, true);
            }
        }
        Ok(entries)
    })
    .await
}

#[tauri::command]
pub async fn reveal_path<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || {
        let file = app
            .state::<Shell>()
            .vault()?
            .disk_file_any(&path)
            .into_cmd()?;
        tauri_plugin_opener::reveal_item_in_dir(&file).map_err(|e| CmdError::Io(e.to_string()))
    })
    .await
}

fn open_in_browser(file: &Path) -> CmdResult<()> {
    #[cfg(target_os = "macos")]
    if let Some(browser) = crate::macos::default_browser() {
        return tauri_plugin_opener::open_path(file, Some(browser.to_string_lossy()))
            .map_err(|e| CmdError::Io(e.to_string()));
    }
    // Linux opens a file with its kind's default handler rather than a browser.
    #[cfg(target_os = "linux")]
    if let Some(id) = linux_browser_id() {
        use std::process::Stdio;
        let child = std::process::Command::new("gtk-launch")
            .arg(id)
            .arg(file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        if let Ok(mut child) = child {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(());
        }
    }
    tauri_plugin_opener::open_path(file, None::<&str>).map_err(|e| CmdError::Io(e.to_string()))
}

#[cfg(target_os = "linux")]
fn linux_browser_id() -> Option<String> {
    use std::process::Stdio;
    let out = std::process::Command::new("xdg-settings")
        .args(["get", "default-web-browser"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let id = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (id.len() < 256
        && id.ends_with(".desktop")
        && id[..id.len() - ".desktop".len()]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
    .then_some(id)
}

#[tauri::command]
pub async fn open_page_in_browser<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || open_in_browser(&app.state::<Shell>().file(&path)?)).await
}

#[tauri::command]
pub async fn open_pdf_in_browser<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> CmdResult<()> {
    let (path, bytes) = raw_file(&request, "open_pdf_in_browser")?;
    let bytes = bytes.to_vec();
    blocking(move || {
        let cached;
        let rendered;
        let pdf_bytes: &[u8] = if bytes.is_empty() {
            let disk_file = app.state::<Shell>().file(&path)?;
            if let Some(pdf) = app
                .state::<crate::pdf_kit::Previews>()
                .latest_pdf(&disk_file)
            {
                cached = pdf;
                cached.as_slice()
            } else if let Some(pdf) = app
                .state::<orchid_typeset::Typesetter>()
                .render_pdf(&disk_file)
            {
                rendered = pdf;
                rendered.as_slice()
            } else {
                return Err(CmdError::NotFound(path.clone()));
            }
        } else {
            &bytes
        };
        let stem = Path::new(&path)
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("preview");
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| CmdError::Io(e.to_string()))?
            .join(crate::CACHE_PREVIEWS);
        std::fs::create_dir_all(&dir).map_err(|e| CmdError::Io(e.to_string()))?;
        let file = dir.join(format!("{stem}.pdf"));
        std::fs::write(&file, pdf_bytes).map_err(|e| CmdError::Io(e.to_string()))?;
        open_in_browser(&file)
    })
    .await
}

#[tauri::command]
pub async fn open_media_in_browser<R: Runtime>(app: AppHandle<R>, file: String) -> CmdResult<()> {
    blocking(move || {
        let runs = app.state::<orchid_run::run::Runs>();
        let scenes = app.state::<orchid_run::scenes::Scenes>();
        let file = Path::new(&file)
            .canonicalize()
            .map_err(|_| CmdError::NotFound(file.clone()))?;
        let inside = |dir: &Path| dir.canonicalize().is_ok_and(|dir| file.starts_with(dir));
        if !inside(&runs.media_dir()) && !inside(scenes.dir()) {
            return Err(CmdError::InvalidPath(file.to_string_lossy().into_owned()));
        }
        open_in_browser(&file)
    })
    .await
}
