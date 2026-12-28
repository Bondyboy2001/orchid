use orchid_api::CmdResult;
use orchid_tables::{CsvEdit, TableMeta, TableWindow, Tables};
use tauri::{AppHandle, Manager, Runtime};

use crate::shell::Shell;

use super::blocking;

#[tauri::command]
pub async fn table_open<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<TableMeta> {
    blocking(move || {
        let file = app.state::<Shell>().file_early(&path)?;
        app.state::<Tables>().open(&file)
    })
    .await
}

#[tauri::command]
pub async fn table_window<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    offset: usize,
    limit: usize,
    sort_col: Option<usize>,
    descending: bool,
) -> CmdResult<TableWindow> {
    blocking(move || {
        let file = app.state::<Shell>().file_early(&path)?;
        app.state::<Tables>()
            .window(&file, offset, limit, sort_col, descending)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn table_copy_range<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    row_start: i64,
    row_end: i64,
    col_start: usize,
    col_end: usize,
    sort_col: Option<usize>,
    descending: bool,
) -> CmdResult<String> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        app.state::<Tables>().copy_range(
            &file, row_start, row_end, col_start, col_end, sort_col, descending,
        )
    })
    .await
}

#[tauri::command]
pub async fn table_edit_csv<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    edit: CsvEdit,
) -> CmdResult<TableMeta> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        app.state::<Tables>().edit_csv(&file, edit)
    })
    .await
}
