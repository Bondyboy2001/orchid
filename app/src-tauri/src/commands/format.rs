use orchid_api::{CmdError, CmdResult};
use orchid_run::format::Formatters;
use orchid_run::run::Runs;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::shell::Shell;

use super::blocking;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn format_code<R: Runtime>(
    app: AppHandle<R>,
    formatters: State<'_, Formatters>,
    path: String,
    language: String,
    code: String,
    cell: bool,
    wait: Option<bool>,
) -> CmdResult<Option<String>> {
    let (file, path_env) = blocking(move || {
        let file = app
            .state::<Shell>()
            .vault()
            .ok()
            .and_then(|v| v.disk_file(&path).ok());
        let path_env = app.state::<Runs>().search_path().clone();
        Ok((file, path_env))
    })
    .await?;
    formatters
        .format(
            &language,
            &code,
            file.as_deref(),
            cell,
            wait.unwrap_or(true),
            &path_env,
        )
        .await
        .map_err(CmdError::CantFormat)
}

type FormatCellsResult = Option<Vec<Result<Option<String>, String>>>;

#[tauri::command]
pub async fn format_cells<R: Runtime>(
    app: AppHandle<R>,
    formatters: State<'_, Formatters>,
    path: String,
    language: String,
    codes: Vec<String>,
    wait: Option<bool>,
    folder_batch: Option<bool>,
) -> CmdResult<FormatCellsResult> {
    let (file, path_env) = blocking(move || {
        let file = app
            .state::<Shell>()
            .vault()
            .ok()
            .and_then(|v| v.disk_file(&path).ok());
        let path_env = app.state::<Runs>().search_path().clone();
        Ok((file, path_env))
    })
    .await?;
    if folder_batch.unwrap_or(false) {
        let Some(file) = file else { return Ok(None) };
        return Ok(formatters
            .folder_batch(&language, &codes, &file, &path_env)
            .await);
    }
    Ok(Some(
        formatters
            .format_cells(&language, codes, file, wait.unwrap_or(true), path_env)
            .await,
    ))
}

#[tauri::command]
pub async fn format_config<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<String> {
    blocking(move || {
        let vault = app.state::<Shell>().vault().ok();
        let file = vault.as_ref().and_then(|v| v.disk_file(&path).ok());
        let root = vault.as_ref().map(|v| v.root().to_path_buf());
        Ok(app
            .state::<Formatters>()
            .config_in(file.as_deref(), root.as_deref()))
    })
    .await
}
