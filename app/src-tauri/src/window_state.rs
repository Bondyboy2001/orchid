//! Remembers the main window's position and size without `tauri-plugin-window-state`.
//!
//! Passing the saved frame straight to `WebviewWindowBuilder` avoids creating
//! the window at a default size and immediately resizing/zooming it during launch.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

const FILE: &str = ".window-state.json";
const DEFAULT_WIDTH: f64 = 1280.0;
const DEFAULT_HEIGHT: f64 = 820.0;
/// The default theme's (File colours) white page as RGB, used before a saved theme color is known.
const DEFAULT_BG: [u8; 3] = [255, 255, 255];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
    /// Last theme background RGB so the next launch's native window opens
    /// in the right color before the webview paints.
    #[serde(default)]
    pub bg: Option<[u8; 3]>,
    /// The traffic lights' last inset (x, y in points), so the next launch
    /// puts them there at once, not where the default interface size does.
    #[serde(default)]
    pub lights: Option<(f64, f64)>,
}

impl SavedFrame {
    /// Nothing known yet: the default size, wherever the OS puts it.
    fn unplaced() -> Self {
        Self {
            x: f64::NAN,
            y: f64::NAN,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
            bg: None,
            lights: None,
        }
    }
}

pub struct WindowState {
    path: PathBuf,
    main: Mutex<Option<SavedFrame>>,
}

impl WindowState {
    pub fn load(config_dir: &Path) -> Self {
        let path = config_dir.join(FILE);
        let main = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| parse_main(&raw));
        Self {
            path,
            main: Mutex::new(main),
        }
    }

    fn initial_frame_with_monitors(&self, monitors: &[tauri::Monitor]) -> Option<SavedFrame> {
        let frame = self.main.lock().clone()?;
        if frame.width < 320.0 || frame.height < 240.0 {
            return None;
        }
        // Only apply the saved position if it intersects a connected monitor;
        // otherwise let the OS place the window on the active display.
        if !monitors.is_empty() {
            let on_screen = monitors.iter().any(|m| {
                let s = m.scale_factor().max(1.0);
                let mx = m.position().x as f64 / s;
                let my = m.position().y as f64 / s;
                let mw = m.size().width as f64 / s;
                let mh = m.size().height as f64 / s;
                let cx = frame.x + frame.width * 0.5;
                let cy = frame.y + frame.height * 0.5;
                cx >= mx && cx <= mx + mw && cy >= my && cy <= my + mh
            });
            if !on_screen {
                return Some(SavedFrame {
                    x: f64::NAN,
                    y: f64::NAN,
                    ..frame
                });
            }
        }
        Some(frame)
    }

    /// Record the main window's current logical frame in memory (no disk I/O).
    pub fn capture<R: Runtime>(&self, window: &tauri::Window<R>) {
        if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
            return;
        }
        let maximized = window.is_maximized().unwrap_or(false);
        let Ok(scale) = window.scale_factor() else {
            return;
        };
        let scale = scale.max(1.0);
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
            return;
        };
        let mut slot = self.main.lock();
        let bg = slot.as_ref().and_then(|f| f.bg);
        let lights = slot.as_ref().and_then(|f| f.lights);
        if maximized {
            if let Some(prev) = slot.as_mut() {
                prev.maximized = true;
            } else {
                *slot = Some(SavedFrame {
                    x: pos.x as f64 / scale,
                    y: pos.y as f64 / scale,
                    width: DEFAULT_WIDTH,
                    height: DEFAULT_HEIGHT,
                    maximized: true,
                    bg,
                    lights,
                });
            }
            return;
        }
        let width = size.width as f64 / scale;
        let height = size.height as f64 / scale;
        if width < 320.0 || height < 240.0 {
            return;
        }
        *slot = Some(SavedFrame {
            x: pos.x as f64 / scale,
            y: pos.y as f64 / scale,
            width,
            height,
            maximized: false,
            bg,
            lights,
        });
    }

    /// Record the main window's theme background RGB in memory (persisted on close/quit).
    pub fn set_bg(&self, rgb: [u8; 3]) {
        self.main.lock().get_or_insert_with(SavedFrame::unplaced).bg = Some(rgb);
    }

    /// Where the main window's traffic lights were last put, if known.
    #[cfg(target_os = "macos")]
    pub fn lights(&self) -> Option<(f64, f64)> {
        self.main.lock().as_ref()?.lights
    }

    /// Record where the main window's traffic lights go (persisted on close/quit).
    #[cfg(target_os = "macos")]
    pub fn set_lights(&self, inset: (f64, f64)) {
        self.main
            .lock()
            .get_or_insert_with(SavedFrame::unplaced)
            .lights = Some(inset);
    }

    pub fn save(&self) {
        if let Some((path, frame)) = self.snapshot() {
            Self::write_frame(&path, frame);
        }
    }

    /// Snapshot the target path and recorded frame without doing disk I/O.
    pub fn snapshot(&self) -> Option<(PathBuf, SavedFrame)> {
        self.main.lock().clone().map(|f| (self.path.clone(), f))
    }

    pub fn write_frame(path: &Path, frame: SavedFrame) {
        let mut map = HashMap::new();
        map.insert(crate::windows::MAIN, frame);
        if let Ok(json) = serde_json::to_string_pretty(&map) {
            let _ = orchid_api::fs::write_whole(path, json);
        }
    }

    /// Build the main window directly at its saved frame.
    pub fn build_main<R: Runtime>(&self, app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
        let saved = if self.main.lock().is_some() {
            let monitors = app.available_monitors().unwrap_or_default();
            let frame = self.initial_frame_with_monitors(&monitors);
            // `[NSScreen screens][0]` is the primary display.
            #[cfg(target_os = "macos")]
            let frame = frame.map(|f| filling(f, &work_areas(&monitors)));
            frame
        } else {
            None
        };
        let (w, h) = saved
            .as_ref()
            .map_or((DEFAULT_WIDTH, DEFAULT_HEIGHT), |f| (f.width, f.height));
        let bg = saved.as_ref().and_then(|f| f.bg).unwrap_or(DEFAULT_BG);
        let mut builder = crate::windows::builder(app, crate::windows::MAIN)
            .inner_size(w, h)
            .background_color(tauri::window::Color(bg[0], bg[1], bg[2], 255));

        if let Some(f) = &saved {
            if f.x.is_finite() && f.y.is_finite() {
                builder = builder.position(f.x, f.y);
            }
            if f.maximized {
                builder = builder.maximized(true);
            }
        }

        #[cfg(target_os = "macos")]
        if let Some(config) = crate::macos::own_page_config() {
            builder = builder.with_webview_configuration(config);
        }
        #[cfg(target_os = "linux")]
        {
            builder = builder.min_inner_size(320.0, 240.0);
        }

        let window = builder.build()?;
        // Now, not once the page has loaded: WebKit then goes on at 60 fps.
        #[cfg(target_os = "linux")]
        crate::refresh::unlock(window.as_ref());
        Ok(window)
    }
}

/// Each screen's room for a window (x, y, width, height in points: below the
/// menu bar, clear of the Dock), the primary one first.
#[cfg(target_os = "macos")]
fn work_areas(monitors: &[tauri::Monitor]) -> Vec<[f64; 4]> {
    monitors
        .iter()
        .map(|m| {
            let (scale, area) = (m.scale_factor().max(1.0), m.work_area());
            [
                f64::from(area.position.x) / scale,
                f64::from(area.position.y) / scale,
                f64::from(area.size.width) / scale,
                f64::from(area.size.height) / scale,
            ]
        })
        .collect()
}

/// A maximized or screen-sized frame, put exactly over its screen's room.
/// AppKit counts a window of that size as zoomed wherever it is, so asking to
/// maximize left one that had been dragged aside where it was, at every launch.
#[cfg(any(target_os = "macos", test))]
fn filling(frame: SavedFrame, areas: &[[f64; 4]]) -> SavedFrame {
    let (cx, cy) = (frame.x + frame.width * 0.5, frame.y + frame.height * 0.5);
    let holds = |[x, y, w, h]: &[f64; 4]| cx >= *x && cx <= x + w && cy >= *y && cy <= y + h;
    let Some(&[x, y, width, height]) = areas.iter().find(|a| holds(a)).or(areas.first()) else {
        return frame;
    };
    if !frame.maximized && (frame.width < width || frame.height < height) {
        return frame;
    }
    SavedFrame {
        x,
        y,
        width,
        height,
        maximized: true,
        ..frame
    }
}

fn parse_main(raw: &str) -> Option<SavedFrame> {
    let map: HashMap<String, SavedFrame> = serde_json::from_str(raw).ok()?;
    map.get(crate::windows::MAIN).cloned()
}

/// Match the window's native background color to the active theme so launches
/// and theme switches don't flash white.
#[tauri::command]
pub fn set_window_bg<R: Runtime>(webview: tauri::Webview<R>, rgb: [u8; 3]) {
    let window = webview.window();
    if window.label() == crate::windows::MAIN
        && let Some(ws) = window.try_state::<WindowState>()
    {
        ws.set_bg(rgb);
    }
    let color = Some(tauri::window::Color(rgb[0], rgb[1], rgb[2], 255));
    let _ = window.set_background_color(color);
    let _ = webview.set_background_color(color);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_maximized_frame_dragged_aside_fills_its_screen_again() {
        let raw = r#"{"main":{"x":-112,"y":62,"width":1728,"height":927,"maximized":true}}"#;
        let screen = [0.0, 33.0, 1728.0, 956.0];
        let f = filling(parse_main(raw).expect("main entry"), &[screen]);
        assert_eq!([f.x, f.y, f.width, f.height], screen);
        // A smaller window stays where it was put.
        let small = SavedFrame {
            width: 900.0,
            maximized: false,
            ..parse_main(raw).expect("main entry")
        };
        assert_eq!(filling(small, &[screen]).x, -112.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_traffic_lights_inset_outlives_a_quit() {
        let dir = tempfile::tempdir().expect("temp dir");
        // A file from before the inset was kept.
        std::fs::write(
            dir.path().join(FILE),
            r#"{"main":{"x":0,"y":34,"width":1728,"height":927}}"#,
        )
        .expect("state file");
        let state = WindowState::load(dir.path());
        assert_eq!(state.lights(), None);
        state.set_lights((22.0, 32.5));
        state.save();
        assert_eq!(WindowState::load(dir.path()).lights(), Some((22.0, 32.5)));
    }
}
