use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use orchid_api::{CmdError, CmdResult};
use orchid_run::run::Runs;
use orchid_typeset::latex::{Latex, is_latex};
use orchid_typeset::page_pdf::PagePrinter;
use orchid_typeset::{PagePlace, SourcePlace, Typesetter};
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::shell::Shell;
use orchid_pdf::{PdfPageSize, PdfTextRun, Previews};

use super::blocking;

/// How long after the last compile the TeXs started ahead are let go.
const REST_AFTER: Duration = Duration::from_secs(30);

/// Counts compiles starting and ending: a rest waiting since an earlier one
/// is off.
static COMPILES: AtomicU64 = AtomicU64::new(0);

/// A compile ended: unless another starts by then, rest in `REST_AFTER`.
fn rest_later<R: Runtime>(app: AppHandle<R>) {
    let compile = COMPILES.fetch_add(1, Ordering::Relaxed) + 1;
    orchid_api::rt::spawn(async move {
        tokio::time::sleep(REST_AFTER).await;
        if COMPILES.load(Ordering::Relaxed) == compile {
            let _ = tauri::async_runtime::spawn_blocking(move || app.state::<Latex>().rest()).await;
        }
    });
}

#[tauri::command]
pub async fn typeset<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    text: String,
    have: Vec<String>,
    need_pdf: Option<bool>,
) -> CmdResult<Response> {
    let need_pdf = need_pdf.unwrap_or(true);
    blocking(move || {
        let file = app.state::<Shell>().file_early(&path)?;
        if is_latex(&file) {
            let search = app.state::<Runs>().search_path().clone();
            COMPILES.fetch_add(1, Ordering::Relaxed);
            let out = app.state::<Latex>().typeset(&file, text, &have, &search);
            rest_later(app.clone());
            return out
                .map(|out| remembered(&app, &file, out, need_pdf))
                .map_err(CmdError::Internal);
        }
        if Previews::NATIVE && !need_pdf {
            let cached_have = app.state::<Previews>().cached_keys(&file, &have);
            return app
                .state::<Typesetter>()
                .typeset_native(&file, text, &cached_have)
                .map(|(mut out, delta)| {
                    if let (Some(keys), Some(pdf)) = (&out.pages, out.pdf.take()) {
                        match delta {
                            Some(delta_keys) => {
                                app.state::<Previews>().remember_delta(
                                    &file,
                                    keys,
                                    &delta_keys,
                                    pdf,
                                );
                            }
                            None => app.state::<Previews>().remember_owned(&file, keys, pdf),
                        }
                    }
                    Response::new(out.into_binary())
                })
                .map_err(CmdError::Internal);
        }
        app.state::<Typesetter>()
            .typeset(&file, text, &have)
            .map(|out| remembered(&app, &file, out, need_pdf))
            .map_err(CmdError::Internal)
    })
    .await
}

fn remembered<R: Runtime>(
    app: &AppHandle<R>,
    file: &Path,
    mut out: orchid_typeset::Typeset,
    need_pdf: bool,
) -> Response {
    if Previews::NATIVE {
        if !need_pdf && let (Some(keys), Some(pdf)) = (&out.pages, out.pdf.take()) {
            app.state::<Previews>().remember_owned(file, keys, pdf);
        } else if let (Some(keys), Some(pdf)) = (&out.pages, &out.pdf) {
            app.state::<Previews>().remember(file, keys, pdf);
        }
    }
    Response::new(out.into_binary())
}

#[tauri::command]
pub async fn typeset_page_sizes<R: Runtime>(
    app: AppHandle<R>,
    keys: Vec<String>,
) -> CmdResult<Option<Vec<Option<PdfPageSize>>>> {
    if !Previews::NATIVE {
        return Ok(None);
    }
    blocking(move || Ok(Some(app.state::<Previews>().page_sizes(&keys)))).await
}

#[tauri::command]
pub async fn typeset_page_image<R: Runtime>(
    app: AppHandle<R>,
    key: String,
    width: usize,
) -> CmdResult<Response> {
    blocking(move || {
        let png = app.state::<Previews>().page_png(&key, width);
        Ok(Response::new(png.unwrap_or_default()))
    })
    .await
}

#[tauri::command]
pub async fn typeset_page_text<R: Runtime>(
    app: AppHandle<R>,
    key: String,
) -> CmdResult<Option<Vec<PdfTextRun>>> {
    blocking(move || Ok(app.state::<Previews>().page_text(&key))).await
}

#[tauri::command]
pub async fn typeset_place<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    line: u32,
    offset: usize,
) -> CmdResult<Option<PagePlace>> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        Ok(if is_latex(&file) {
            let search = app.state::<Runs>().search_path().clone();
            app.state::<Latex>().place(&file, line, &search)
        } else {
            app.state::<Typesetter>().place(&file, offset)
        })
    })
    .await
}

#[tauri::command]
pub async fn typeset_spot<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    page: u32,
    x: f64,
    y: f64,
) -> CmdResult<Option<SourcePlace>> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        Ok(if is_latex(&file) {
            let search = app.state::<Runs>().search_path().clone();
            app.state::<Latex>().spot(&file, page, x, y, &search)
        } else {
            app.state::<Typesetter>().spot(&file, page as usize, x, y)
        })
    })
    .await
}

#[tauri::command]
pub async fn print_page<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<Response> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        let search_path = app.state::<Runs>().search_path().clone();
        let pdf = app
            .state::<PagePrinter>()
            .print(&file, &search_path)
            .map_err(CmdError::CantRun)?;
        Ok(Response::new(pdf))
    })
    .await
}

#[tauri::command]
pub async fn print_html<R: Runtime>(app: AppHandle<R>, html: String) -> CmdResult<Response> {
    blocking(move || {
        let search_path = app.state::<Runs>().search_path().clone();
        let pdf = app
            .state::<PagePrinter>()
            .print_html(&html, &search_path)
            .map_err(CmdError::CantRun)?;
        Ok(Response::new(pdf))
    })
    .await
}

#[tauri::command]
pub async fn prepare_typeset(typesetter: State<'_, Typesetter>) -> CmdResult<()> {
    let typesetter = typesetter.inner().clone();
    blocking(move || {
        typesetter.prepare();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn forget_typeset<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        if is_latex(&file) {
            app.state::<Latex>().forget(&file);
        } else {
            app.state::<Typesetter>().forget(&file);
        }
        app.state::<Previews>().forget(&file);
        Ok(())
    })
    .await
}
