use orchid_api::{CmdError, CmdResult};
use orchid_run::notebook::convert::{
    ExportedOutputs, JupyterNotebook, from_orchid_notebook, from_pluto, is_pluto, parse_jupyter,
    to_orchid_notebook, to_pluto,
};
use orchid_run::notebook::{BatchCellResult, CellExit, CellOutput, CellRun, Notebook};
use orchid_run::run::Runs;
use tauri::ipc::{Channel, Request, Response};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::CoreResultExt as _;
use crate::shell::Shell;

use super::{blocking, raw_text_body};

#[tauri::command]
pub async fn cell_languages<R: Runtime>(app: AppHandle<R>) -> Vec<String> {
    blocking(move || Ok(app.state::<Notebook>().cell_languages()))
        .await
        .unwrap_or_default()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_cell<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    language: String,
    code: String,
    cell_id: u32,
    ahead: Option<Vec<String>>,
    answers: Option<Vec<String>>,
    was: Option<String>,
    rust_warnings: Option<bool>,
    on_output: Channel<CellOutput>,
) -> CmdResult<CellExit> {
    let notebook = app.state::<Notebook>();
    let runs = app.state::<Runs>();
    let turn = notebook.order(&note, &language).await;
    let note = turn.note();
    let folder = blocking({
        let (app, note, language, code) =
            (app.clone(), note.clone(), language.clone(), code.clone());
        move || {
            let folder = app.state::<Shell>().note_folder(&note)?;
            let notebook = app.state::<Notebook>();
            if let Some(was) = was {
                let runs = app.state::<Runs>();
                notebook.drop_written_files(&runs, &note, &folder, &language, &was, &[code]);
            }
            if let Some(codes) = ahead.filter(|c| !c.is_empty()) {
                notebook.install_ahead(&note, &language, codes);
            }
            Ok(folder)
        }
    })
    .await?;
    let cell = CellRun {
        note: &note,
        folder: &folder,
        fence: &language,
        code: &code,
        cell_id,
        answers: answers.unwrap_or_default(),
        rust_warnings: rust_warnings.unwrap_or(true),
    };
    notebook
        .run(&runs, cell, &|o| on_output.send(o).is_ok())
        .await
}

#[tauri::command]
pub async fn run_rust_batch<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    codes: Vec<String>,
    cell_ids: Vec<u32>,
) -> CmdResult<Vec<Option<BatchCellResult>>> {
    let notebook = app.state::<Notebook>();
    let runs = app.state::<Runs>();
    let turn = notebook.order(&note, "rust").await;
    let note = turn.note();
    let folder = blocking({
        let (app, note) = (app.clone(), note.clone());
        move || app.state::<Shell>().note_folder(&note)
    })
    .await?;
    Ok(notebook
        .run_rust_batch(&runs, &note, &folder, &codes, &cell_ids)
        .await)
}

#[tauri::command]
pub async fn stop_cell(
    runs: State<'_, Runs>,
    notebook: State<'_, Notebook>,
    cell_id: u32,
) -> CmdResult<()> {
    notebook.stop_cell(&runs, cell_id).await;
    Ok(())
}

#[tauri::command]
pub async fn park_cell(notebook: State<'_, Notebook>, cell_id: u32) -> CmdResult<bool> {
    Ok(notebook.park_cell(cell_id).await)
}

#[tauri::command]
pub fn answer_input(notebook: State<'_, Notebook>, cell_id: u32, value: String) {
    notebook.answer_input(cell_id, value);
}

#[tauri::command]
pub async fn warm_session<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    language: String,
) -> CmdResult<Option<String>> {
    let folder = blocking({
        let (app, note) = (app.clone(), note.clone());
        move || app.state::<Shell>().note_folder(&note)
    })
    .await?;
    Ok(app
        .state::<Notebook>()
        .warm(&app.state::<Runs>(), &note, &folder, &language)
        .await)
}

#[tauri::command]
pub async fn build_ahead<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    language: String,
    code: String,
) -> CmdResult<()> {
    let folder = blocking({
        let (app, note) = (app.clone(), note.clone());
        move || app.state::<Shell>().note_folder(&note)
    })
    .await?;
    app.state::<Notebook>()
        .build_ahead(&app.state::<Runs>(), &note, &folder, &language, &code)
        .await;
    Ok(())
}

#[tauri::command]
pub async fn complete_code(
    notebook: State<'_, Notebook>,
    note: String,
    language: String,
    code: String,
    cursor: usize,
    variables: bool,
) -> CmdResult<Option<orchid_run::notebook::session::KernelCompletions>> {
    Ok(notebook
        .complete(&note, &language, &code, cursor, variables)
        .await)
}

#[tauri::command]
pub async fn code_arguments(
    notebook: State<'_, Notebook>,
    note: String,
    language: String,
    callee: String,
) -> CmdResult<Option<Vec<orchid_run::notebook::session::KernelArgument>>> {
    Ok(notebook
        .arguments(&note, &language, &callee)
        .await
        .map(|a| a.as_ref().clone()))
}

#[tauri::command]
pub async fn cool_sessions(notebook: State<'_, Notebook>, note: String) -> CmdResult<()> {
    notebook.cool(&note).await;
    Ok(())
}

#[tauri::command]
pub async fn forget_variables(
    notebook: State<'_, Notebook>,
    note: String,
    language: String,
    names: Vec<String>,
) -> CmdResult<()> {
    notebook.forget_variables(&note, &language, &names).await;
    Ok(())
}

#[tauri::command]
pub async fn close_sessions(notebook: State<'_, Notebook>, note: String) -> CmdResult<()> {
    notebook.close_sessions(&note).await;
    Ok(())
}

#[tauri::command]
pub async fn drop_written_files<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    language: String,
    code: String,
    kept: Option<Vec<String>>,
) -> CmdResult<()> {
    blocking(move || {
        let folder = app.state::<Shell>().note_folder(&note)?;
        let kept = kept.unwrap_or_default();
        app.state::<Notebook>().drop_written_files(
            &app.state::<Runs>(),
            &note,
            &folder,
            &language,
            &code,
            &kept,
        );
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn rename_sessions<R: Runtime>(
    app: AppHandle<R>,
    from: String,
    to: String,
) -> CmdResult<()> {
    blocking(move || {
        let notebook = app.state::<Notebook>();
        if let Ok(vault) = app.state::<Shell>().vault()
            && let (Ok(old), Ok(new)) = (vault.disk_file(&from), vault.disk_file(&to))
        {
            notebook.rename_envs(&old, &new);
        }
        notebook.rename_sessions(&from, &to);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn analyze_cells(
    language: String,
    codes: Vec<String>,
) -> CmdResult<Vec<Option<orchid_cells::Symbols>>> {
    blocking(move || {
        let language = orchid_run::languages::canonical(&language).unwrap_or(language);
        Ok(orchid_cells::analyze_all(&language, &codes))
    })
    .await
}

#[tauri::command]
pub async fn parse_jupyter_cmd(request: Request<'_>) -> CmdResult<JupyterNotebook> {
    let json = raw_text_body(&request)?;
    blocking(move || parse_jupyter(&json).map_err(CmdError::Io)).await
}

#[tauri::command]
pub async fn import_jupyter<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> CmdResult<Option<String>> {
    let (path, json) = super::raw_text(&request, "path")?;
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        import_into(
            &vault,
            &app.state::<crate::outputs::Outputs>(),
            &path,
            &json,
        )
    })
    .await
}

fn import_into(
    vault: &orchid_core::Vault,
    cache: &crate::outputs::Outputs,
    path: &str,
    json: &str,
) -> CmdResult<Option<String>> {
    let book = to_orchid_notebook(&parse_jupyter(json).map_err(CmdError::Io)?);
    let outputs = if book.outputs.is_empty() {
        String::new()
    } else {
        book.outputs_json()
            .map_err(|e| CmdError::Io(e.to_string()))?
    };
    vault.create(path, &book.text).into_cmd()?;
    // The note exists even if the output cache is full. Open it with a warning.
    match cache.save(&vault.disk_file(path).into_cmd()?, &outputs) {
        Ok(()) => Ok(None),
        Err(CmdError::Io(message)) => Ok(Some(message)),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn export_jupyter<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    text: String,
    language: String,
    outputs: Vec<ExportedOutputs>,
) -> CmdResult<()> {
    blocking(move || {
        let vault = app.state::<Shell>().vault()?;
        let out = from_orchid_notebook(&text, &language, &outputs);
        vault.create(&path, &out).into_cmd()?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn pluto_to_orchid(request: Request<'_>) -> CmdResult<Response> {
    let text = raw_text_body(&request)?;
    blocking(move || {
        if !is_pluto(&text) {
            return Err(CmdError::InvalidPath("Not a Pluto.jl notebook".to_string()));
        }
        Ok(Response::new(from_pluto(&text).into_bytes()))
    })
    .await
}

#[tauri::command]
pub async fn orchid_to_pluto(request: Request<'_>) -> CmdResult<Response> {
    let text = raw_text_body(&request)?;
    blocking(move || Ok(Response::new(to_pluto(&text).into_bytes()))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use orchid_core::{Vault, VaultOptions};

    #[test]
    fn jupyter_import_keeps_outputs_and_never_overwrites() {
        let root = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let vault = Vault::open(
            root.path(),
            cache.path(),
            VaultOptions {
                watch: false,
                background: false,
                ..Default::default()
            },
        )
        .unwrap();
        let outputs = crate::outputs::Outputs::new(cache.path());
        let path = "Plot β.notebook";
        assert!(import_into(&vault, &outputs, path, "{").is_err());
        assert!(!root.path().join(path).exists());
        let json = r#"{"cells":[{"cell_type":"code","source":"plot()","execution_count":2,"outputs":[{"output_type":"display_data","data":{"image/png":"YWJj"}}]}]}"#;
        assert_eq!(import_into(&vault, &outputs, path, json).unwrap(), None);
        let file = vault.disk_file(path).unwrap();
        assert!(vault.read(path).unwrap().text.contains("plot()"));
        let saved = outputs.load(&file).unwrap();
        let value: serde_json::Value = serde_json::from_str(&saved).unwrap();
        assert_eq!(value["version"], 1);
        assert_eq!(value["cells"][0]["count"], 2);
        assert_eq!(value["cells"][0]["outputs"][0]["data"], "YWJj");
        assert!(matches!(
            import_into(&vault, &outputs, path, r#"{"cells":[]}"#),
            Err(CmdError::AlreadyExists(_))
        ));
        assert_eq!(outputs.load(&file).unwrap(), saved);
    }
}
