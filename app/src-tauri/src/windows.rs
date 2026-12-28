//! More windows on the open vault. The main window is the one Orchid starts
//! with: it owns the vault (switching it), links from other apps, and the
//! saved tabs. Each other window shows one file to begin with; the page
//! learns which from `window.__ORCHID_WINDOW__`.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

use crate::quit::{self, QuitGate};
use orchid_api::{CmdError, CmdResult};

pub const MAIN: &str = "main";
const LABEL_PREFIX: &str = "window-";

/// The script that tells window `number` it is not the main one and which
/// file to show.
fn init_script(number: u32, path: &str) -> String {
    let data = serde_json::json!({ "number": number, "open": path });
    format!("window.__ORCHID_WINDOW__ = {data};")
}

/// This window's traffic lights go `x` in and `y` down (points): centred
/// in its title strip, whose height zoom and the interface size set.
#[tauri::command]
pub fn set_traffic_lights<R: Runtime>(window: tauri::Window<R>, x: f64, y: f64) {
    #[cfg(target_os = "macos")]
    {
        window
            .state::<crate::macos::TrafficLights>()
            .set(&window, x, y);
        if window.label() == MAIN
            && let Some(ws) = window.try_state::<crate::window_state::WindowState>()
        {
            ws.set_lights((x, y));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, x, y);
}

/// Name this window, as the Window menu and the Dock list it. AppKit puts the
/// traffic lights back in its own place for a new title, so they are moved
/// back to ours after it.
#[tauri::command]
pub fn set_window_title<R: Runtime>(window: tauri::Window<R>, title: String) -> CmdResult<()> {
    let internal = |e: tauri::Error| CmdError::Internal(e.to_string());
    window.set_title(&title).map_err(internal)?;
    #[cfg(target_os = "macos")]
    {
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                target.state::<crate::macos::TrafficLights>().place(&target);
            })
            .map_err(internal)?;
    }
    Ok(())
}

/// What every Orchid window has in common.
pub fn builder<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &str,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Orchid")
        .min_inner_size(720.0, 480.0)
        .theme(Some(tauri::Theme::Light));
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    // No GTK title bar on Linux: tiling window managers (Hyprland) frame
    // windows themselves.
    #[cfg(target_os = "linux")]
    let builder = builder.decorations(false);
    builder
}

/// How another window opens: its top-left corner at screen point `at`
/// (points), and the page's background colour until it has drawn. A window
/// a tab is being dragged out into opens `behind`, unfocused: the drag goes
/// on in the window it started in, and focuses it once the tab is let go.
#[derive(serde::Deserialize, Default)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, optional_fields))]
pub struct WindowPlace {
    at: Option<ScreenPoint>,
    background: Option<(u8, u8, u8)>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>"))]
    behind: bool,
}

/// A point on the screen, in points from the top-left of the main display.
#[derive(serde::Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct ScreenPoint {
    x: f64,
    y: f64,
}

/// Open another window showing `path` (none: an empty tab); returns its label.
#[tauri::command]
pub fn open_window<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    place: Option<WindowPlace>,
) -> CmdResult<String> {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let place = place.unwrap_or_default();
    let number = NEXT.fetch_add(1, Ordering::Relaxed);
    let label = format!("{LABEL_PREFIX}{number}");
    let mut builder = builder(&app, &label)
        .initialization_script(init_script(number, &path))
        .inner_size(1100.0, 780.0)
        .focused(!place.behind);
    if let Some(ScreenPoint { x, y }) = place.at {
        builder = builder.position(x, y);
    }
    if let Some((r, g, b)) = place.background {
        builder = builder.background_color(tauri::window::Color(r, g, b, 255));
    }
    let window = builder
        .build()
        .map_err(|e| CmdError::Internal(e.to_string()))?;
    #[cfg(target_os = "macos")]
    {
        crate::macos::unlock_high_refresh(window.as_ref());
        app.state::<crate::macos::TrafficLights>()
            .place(&window.as_ref().window());
    }
    #[cfg(target_os = "linux")]
    crate::refresh::unlock(window.as_ref());
    if !place.behind {
        let _ = window.set_focus();
    }
    Ok(label)
}

/// Another window that isn't the main one, by label.
///
/// `Window`, here and in every command: Tauri's `WebviewWindow` lookups and
/// arguments fail for a window that also holds a live website.
fn other<R: Runtime>(app: &AppHandle<R>, label: &str) -> CmdResult<tauri::Window<R>> {
    app.get_window(label)
        .filter(|w| w.label() != MAIN)
        .ok_or_else(|| CmdError::Internal(format!("no window {label}")))
}

/// Put window `label`'s top-left corner at screen point (`x`, `y`): it
/// follows a tab being dragged out.
#[tauri::command]
pub fn move_window<R: Runtime>(app: AppHandle<R>, label: String, x: f64, y: f64) -> CmdResult<()> {
    other(&app, &label)?
        .set_position(tauri::LogicalPosition::new(x, y))
        .map_err(|e| CmdError::Internal(e.to_string()))
}

/// The tab dragged out into window `label` was let go: bring it forward.
#[tauri::command]
pub fn focus_window<R: Runtime>(app: AppHandle<R>, label: String) -> CmdResult<()> {
    other(&app, &label)?
        .set_focus()
        .map_err(|e| CmdError::Internal(e.to_string()))
}

/// The tab dragged out into window `label` came back in, or the drag was
/// cancelled: the window goes without saving (it has nothing to save).
#[tauri::command]
pub fn discard_window<R: Runtime>(app: AppHandle<R>, label: String) -> CmdResult<()> {
    other(&app, &label)?
        .destroy()
        .map_err(|e| CmdError::Internal(e.to_string()))
}

/// The calling window saved its notes after `close-requested`: close it.
#[tauri::command]
pub fn close_window<R: Runtime>(window: tauri::Window<R>) -> CmdResult<()> {
    window
        .destroy()
        .map_err(|e| CmdError::Internal(e.to_string()))
}

/// Close every window but the main one, each saving first, before the main
/// window switches vaults. False if one is still open (its user chose to
/// stay, or it didn't answer).
#[tauri::command]
pub async fn close_other_windows<R: Runtime>(app: AppHandle<R>) -> bool {
    let others = |app: &AppHandle<R>| {
        app.windows()
            .into_values()
            .filter(|w| w.label() != MAIN)
            .collect::<Vec<_>>()
    };
    for window in others(&app) {
        let _ = window.close();
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if others(&app).is_empty() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// The window the user is working in, for menu shortcuts: the focused one,
/// else the main one.
pub fn focused<R: Runtime>(app: &AppHandle<R>) -> String {
    app.windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false))
        .map_or_else(|| MAIN.to_owned(), |w| w.label().to_owned())
}

/// A close was asked for `window` (red button, or `close_other_windows`).
/// Off macOS (where it only hides, `lib.rs`), the main window's close quits
/// Orchid, after every window saved; another
/// window saves just itself first. True if the close must wait.
pub fn hold_close<R: Runtime>(window: &tauri::Window<R>) -> bool {
    let gate = window.state::<QuitGate>();
    let now = Instant::now();
    if window.label() == MAIN {
        if gate.should_hold(now) {
            let _ = window.app_handle().emit(quit::EVENT, ());
            return true;
        }
        return false;
    }
    if gate.should_hold_close(window.label(), now) {
        let _ = window.emit_to(window.label(), quit::CLOSE_EVENT, ());
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_init_script_quotes_the_path() {
        assert_eq!(
            init_script(2, r#"a "b"/c.md"#),
            r#"window.__ORCHID_WINDOW__ = {"number":2,"open":"a \"b\"/c.md"};"#
        );
    }
}
