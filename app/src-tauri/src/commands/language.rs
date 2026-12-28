use orchid_api::{CmdError, CmdResult};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::language::{Translation, Translator, identify};

/// Which of the languages `among` the text is in, if any.
#[tauri::command]
pub async fn identify_language(text: String, among: Vec<String>) -> CmdResult<Option<String>> {
    super::blocking(move || Ok(identify(&text, &among))).await
}

/// `text` in language `to`; `within` is the sentence it's a word of, if it's one.
#[tauri::command]
pub async fn translate_text<R: Runtime>(
    app: AppHandle<R>,
    translator: State<'_, Translator>,
    from: String,
    to: String,
    text: String,
    within: Option<String>,
) -> CmdResult<Translation> {
    let Some(within) = within else {
        return translator.translate(&from, &to, &text, None).await;
    };
    let folder = app
        .path()
        .app_cache_dir()
        .map_err(|e| CmdError::Internal(e.to_string()))?
        .join("translations");
    translator.word(&folder, &from, &to, &text, &within).await
}

/// The languages Orchid reads aloud itself: none where the page has the
/// computer's own voices.
#[tauri::command]
pub fn spoken_languages() -> Vec<&'static str> {
    #[cfg(target_os = "linux")]
    return crate::language::voices();
    #[cfg(not(target_os = "linux"))]
    Vec::new()
}

/// `text`, in language `code`, said aloud: a WAV file.
#[tauri::command]
pub async fn say_text(
    translator: State<'_, Translator>,
    code: String,
    text: String,
) -> CmdResult<tauri::ipc::Response> {
    #[cfg(target_os = "linux")]
    return translator
        .say(&code, &text)
        .await
        .map(tauri::ipc::Response::new);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (translator, code, text);
        Err(CmdError::CantRun("The page has voices of its own".into()))
    }
}
