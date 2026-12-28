//! Tauri commands grouped by domain.

pub mod agent;
pub mod format;
pub mod language;
pub mod lsp;
pub mod notebook;
pub mod notes;
pub mod pdf;
pub mod run;
pub mod search;
pub mod tables;
pub mod typeset;
pub mod vault;

pub use vault::{open_in_app, wire};

use orchid_api::{CmdError, CmdResult, guard};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, Runtime};

/// Run a blocking command body off the async executor workers shared with
/// notebook kernels and other commands.
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(move || guard(f))
        .await
        .map_err(|e| CmdError::Internal(e.to_string()))?
}

/// Drop per-vault caches/tabs whenever a vault opens, switches, or closes.
pub(crate) fn reset_transient_state<R: Runtime>(app: &AppHandle<R>) {
    if let Some(tables) = app.try_state::<orchid_tables::Tables>() {
        tables.clear();
    }
    if let Some(live) = app.try_state::<crate::live_webviews::LiveWebviews>() {
        live.close_all(app);
    }
    if let Some(shell) = app.try_state::<crate::shell::Shell>() {
        shell.chats.clear_search_cache();
        shell.pdf_ranges.clear();
    }
}

pub(crate) fn header<'a>(request: &'a Request<'_>, name: &str) -> Option<&'a str> {
    request.headers().get(name)?.to_str().ok()
}

/// The vault path (from the `path` header) and bytes (the raw body) of a file upload.
pub(crate) fn raw_file<'a>(
    request: &'a Request<'_>,
    command: &str,
) -> CmdResult<(String, &'a [u8])> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(CmdError::Internal(format!(
            "{command} takes the file's bytes as a raw body"
        )));
    };
    let raw = header(request, "path").unwrap_or_default();
    let path = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| CmdError::InvalidPath(raw.to_string()))?;
    Ok((path.into_owned(), bytes))
}

/// The raw UTF-8 body of a request, and the percent-encoded header `name` that
/// says what it is for.
pub(crate) fn raw_text(request: &Request<'_>, name: &str) -> CmdResult<(String, String)> {
    let raw = header(request, name)
        .ok_or_else(|| CmdError::InvalidPath(format!("missing {name} header")))?;
    let key = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|e| CmdError::InvalidPath(e.to_string()))?
        .into_owned();
    Ok((key, raw_text_body(request)?))
}

pub(crate) fn raw_text_body(request: &Request<'_>) -> CmdResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(CmdError::Internal("expected a raw text body".into()));
    };
    std::str::from_utf8(bytes)
        .map(str::to_owned)
        .map_err(|e| CmdError::InvalidPath(e.to_string()))
}
