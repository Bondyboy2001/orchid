use std::path::Path;

use orchid_api::CmdResult;
use orchid_run::lsp::{LanguageServers, LspExit, LspServer};
use orchid_run::run::Runs;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::CoreResultExt as _;
use crate::shell::Shell;

use super::blocking;

#[tauri::command]
pub async fn lsp_server<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    cells: Option<String>,
) -> CmdResult<Option<LspServer>> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        let runs = app.state::<Runs>();
        let mut file = vault.disk_file(&path).into_cmd()?;
        if let Some(language) = cells {
            let Some(ext) = orchid_run::languages::canonical(&language)
                .filter(|l| orchid_run::lsp::CELL_LANGUAGES.contains(&l.as_str()))
                .and_then(|l| orchid_run::languages::by_id(&l))
                .map(|l| l.ext)
            else {
                return Ok(None);
            };
            let name = file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let hidden = format!(".{name}.{ext}");
            // Python needs the kernel work dir so `%%writefile` modules resolve.
            if ext == "py"
                && let Some(folder) = file.parent()
            {
                let work = runs.work_dir(folder);
                return Ok(orchid_run::lsp::python_cell_server(
                    &file,
                    vault.root(),
                    &work.join(hidden),
                    runs.search_path(),
                ));
            }
            file.set_file_name(hidden);
        }
        Ok(orchid_run::lsp::server_for(
            &file,
            vault.root(),
            runs.search_path(),
        ))
    })
    .await
}

/// The docs of `word`, a Rust built-in type or keyword (as Markdown).
#[tauri::command]
pub async fn rust_word_docs<R: Runtime>(
    app: AppHandle<R>,
    word: String,
) -> CmdResult<Option<String>> {
    blocking(move || {
        Ok(orchid_run::lsp::rust_word_docs(
            &word,
            app.state::<Runs>().search_path(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn lsp_start<R: Runtime>(
    app: AppHandle<R>,
    server_id: u32,
    server: String,
    root: String,
    on_message: Channel<String>,
) -> CmdResult<LspExit> {
    blocking(move || {
        let runs = app.state::<Runs>();
        app.state::<LanguageServers>().run(
            server_id,
            &server,
            Path::new(&root),
            &runs.tool_env(),
            runs.search_path(),
            &|message| on_message.send(message).is_ok(),
        )
    })
    .await
}

#[tauri::command]
pub async fn lsp_send<R: Runtime>(
    app: AppHandle<R>,
    server_id: u32,
    message: String,
) -> CmdResult<()> {
    blocking(move || app.state::<LanguageServers>().send(server_id, &message)).await
}

#[tauri::command]
pub async fn lsp_send_batch<R: Runtime>(
    app: AppHandle<R>,
    server_id: u32,
    messages: Vec<String>,
) -> CmdResult<()> {
    blocking(move || {
        app.state::<LanguageServers>()
            .send_batch(server_id, &messages)
    })
    .await
}

#[tauri::command(async)]
pub fn lsp_stop(servers: State<'_, LanguageServers>, server_id: u32) {
    servers.stop(server_id);
}
