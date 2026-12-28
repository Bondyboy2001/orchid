//! The render server's client: LaTeX, Typst and Manim go to orchid-render
//! (on the Mac, over Tailscale or the local network, or a cloud machine).
//! Its address and token are kept in `render.json` in the app's config.

use std::path::PathBuf;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Settings {
    /// `http://my-mac.tailnet.ts.net:7878`
    pub server: String,
    pub token: String,
}

pub struct Client {
    file: PathBuf,
    settings: Mutex<Option<Settings>>,
    http: reqwest::Client,
}

impl Client {
    pub fn new(file: PathBuf) -> Client {
        Client {
            file,
            settings: Mutex::new(None),
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                // Manim's first render of a scene can take a while.
                .timeout(Duration::from_secs(120))
                .build()
                .expect("http client"),
        }
    }

    fn settings(&self) -> Settings {
        let mut s = self.settings.lock();
        s.get_or_insert_with(|| {
            std::fs::read(&self.file)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default()
        })
        .clone()
    }

    fn save(&self, settings: Settings) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
        std::fs::write(&self.file, json).map_err(|e| e.to_string())?;
        *self.settings.lock() = Some(settings);
        Ok(())
    }
}

#[tauri::command]
pub fn render_settings(state: tauri::State<'_, crate::AppState>) -> Settings {
    state.render.settings()
}

#[tauri::command]
pub fn set_render_settings(
    state: tauri::State<'_, crate::AppState>,
    settings: Settings,
) -> Result<(), String> {
    state.render.save(Settings {
        server: settings.server.trim().trim_end_matches('/').to_string(),
        token: settings.token.trim().to_string(),
    })
}

async fn post_remote(
    state: &tauri::State<'_, crate::AppState>,
    kind: &str,
    body: &serde_json::Value,
) -> Result<reqwest::Response, String> {
    let s = state.render.settings();
    if s.server.is_empty() {
        return Err("No render server is set. Add one in Settings.".into());
    }
    let res = state
        .render
        .http
        .post(format!("{}/v1/{kind}", s.server))
        .bearer_auth(&s.token)
        .json(body)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach the render server: {e}"))?;
    let status = res.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("The render server refused the token.".into());
    }
    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        return Err(format!("The render server answered {status}: {text}"));
    }
    Ok(res)
}

/// `kind` is `latex` or `typst`; returns the server's binary frame directly.
#[tauri::command]
pub async fn render_typeset(
    state: tauri::State<'_, crate::AppState>,
    kind: String,
    body: serde_json::Value,
) -> Result<tauri::ipc::Response, String> {
    if !matches!(kind.as_str(), "latex" | "typst") {
        return Err(format!("Nothing renders {kind}"));
    }
    let res = post_remote(&state, &kind, &body).await?;
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

/// `body` is passed through as the server takes it, and its answer comes back
/// as is.
#[tauri::command]
pub async fn render_manim(
    state: tauri::State<'_, crate::AppState>,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let res = post_remote(&state, "manim", &body).await?;
    res.json().await.map_err(|e| e.to_string())
}
