use orchid_api::{CmdError, CmdResult};
use orchid_run::FolderEnv;
use orchid_run::run::{RunExit, RunOutput, Runs};
use orchid_run::scenes::{Scene, Scenes};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::CoreResultExt as _;
use crate::shell::Shell;

use super::blocking;

#[tauri::command]
pub async fn run_file<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    run_id: u32,
    compile: Option<bool>,
    on_output: Channel<RunOutput>,
) -> CmdResult<RunExit> {
    let (file, root) = blocking({
        let app = app.clone();
        move || {
            let vault = app.state::<Shell>().vault()?;
            let file = vault.disk_file(&path).into_cmd()?;
            Ok((file, vault.root().to_path_buf()))
        }
    })
    .await?;
    let runs = app.state::<Runs>();
    if compile.unwrap_or(false) {
        orchid_run::ensure_file_env(&file, &root, runs.search_path())
            .await
            .map_err(CmdError::CantRun)?;
        use tauri_plugin_dialog::DialogExt;
        return blocking(move || {
            app.state::<Runs>().compile_file(
                run_id,
                &file,
                |jar| {
                    let stem = file.file_stem()?.to_string_lossy();
                    let dialog = app.dialog().file();
                    let dialog = if jar {
                        dialog
                            .set_title("Save Runnable JAR (Requires Java)")
                            .add_filter("Runnable JAR", &["jar"])
                            .set_file_name(format!("{stem}.jar"))
                    } else {
                        dialog
                            .set_title("Compile to Executable")
                            .set_file_name(stem)
                    };
                    dialog.blocking_save_file()?.into_path().ok()
                },
                &|o| {
                    let _ = on_output.send(o);
                },
            )
        })
        .await;
    }
    runs.run_file(run_id, &file, &root, &|o| {
        let _ = on_output.send(o);
    })
    .await
}

fn env_folder<R: Runtime>(app: &AppHandle<R>, path: &str) -> CmdResult<std::path::PathBuf> {
    let shell = app.state::<Shell>();
    let vault = shell.vault()?;
    let folder = vault.disk_file(path).into_cmd()?;
    if path.eq_ignore_ascii_case("Books") || path.eq_ignore_ascii_case("Courses") {
        return Err(CmdError::CantRun(
            "Choose a book or course folder first.".into(),
        ));
    }
    if !folder.is_dir() {
        return Err(CmdError::InvalidPath(path.into()));
    }
    Ok(orchid_run::title_folder(&folder, vault.root()).unwrap_or(folder))
}

#[tauri::command]
pub async fn folder_env_settings<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    language: String,
) -> CmdResult<FolderEnv> {
    blocking(move || {
        let folder = env_folder(&app, &path)?;
        Ok(orchid_run::env_settings(&folder, &language))
    })
    .await
}

#[tauri::command]
pub async fn setup_folder_env<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    language: String,
    version: String,
    packages: String,
) -> CmdResult<()> {
    let folder = blocking({
        let app = app.clone();
        move || env_folder(&app, &path)
    })
    .await?;
    let runs = app.state::<Runs>();
    orchid_run::setup_folder_env(&folder, &language, &version, &packages, runs.search_path())
        .await
        .map_err(CmdError::CantRun)
}

#[tauri::command]
pub async fn scene_file<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<bool> {
    blocking(move || {
        Ok(orchid_run::run::is_scene_file(
            &app.state::<Shell>().file(&path)?,
        ))
    })
    .await
}

#[tauri::command]
pub async fn prepare_run<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<()> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        app.state::<Runs>().prepare(&file);
        Ok(())
    })
    .await
}

/// A Lean file in English, as JSON (`LeanReading` in the UI).
#[tauri::command]
pub async fn lean_in_english<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    run_id: u32,
) -> CmdResult<String> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        app.state::<Runs>().lean_in_english(run_id, &file)
    })
    .await
}

/// The last `lean_in_english` of a file unchanged since, or null.
#[tauri::command]
pub async fn saved_lean_english<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> CmdResult<Option<String>> {
    blocking(move || {
        let file = app.state::<Shell>().file(&path)?;
        Ok(app.state::<Runs>().saved_lean_english(&file))
    })
    .await
}

#[tauri::command]
pub async fn render_scene<R: Runtime>(
    app: AppHandle<R>,
    note: String,
    code: String,
) -> CmdResult<Vec<Scene>> {
    blocking(move || {
        let folder = app.state::<Shell>().note_folder(&note)?;
        app.state::<Scenes>()
            .render(&app.state::<Runs>(), &folder, &code)
    })
    .await
}

#[tauri::command(async)]
pub fn stop_run(runs: State<'_, Runs>, run_id: u32) {
    runs.stop(run_id);
}
