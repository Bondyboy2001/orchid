//! Updating Orchid in place: a release's signed builds and its
//! `latest.json` are served at `ORCHID_UPDATE_URL` (set when building a
//! release; `scripts/release.sh`). A build without one never checks.
//! Updates are signed with the key whose public half is in
//! `tauri.conf.json`; Orchid takes no other.

use orchid_api::{CmdError, CmdResult};
use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::UpdaterExt;

/// Where this build looks for updates, if anywhere.
const UPDATE_URL: Option<&str> = option_env!("ORCHID_UPDATE_URL");

fn io(e: impl std::fmt::Display) -> CmdError {
    CmdError::Io(e.to_string())
}

async fn newer<R: Runtime>(app: &AppHandle<R>) -> CmdResult<Option<tauri_plugin_updater::Update>> {
    let Some(base) = UPDATE_URL else {
        return Ok(None);
    };
    let url = format!("{}/latest.json", base.trim_end_matches('/'))
        .parse()
        .map_err(io)?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(io)?
        .build()
        .map_err(io)?;
    updater.check().await.map_err(io)
}

/// Download the newer release and put it in place of this one; it runs from
/// the next launch (`restart`). Returns its version, or none if there's no
/// newer one after all.
#[tauri::command]
pub async fn install_update<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<String>> {
    let Some(update) = newer(&app).await? else {
        return Ok(None);
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(io)?;
    Ok(Some(update.version))
}

/// Quit and open again (on an update just installed).
#[tauri::command]
pub fn restart<R: Runtime>(app: AppHandle<R>) {
    app.restart();
}
