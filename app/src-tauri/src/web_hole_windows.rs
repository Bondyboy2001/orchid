//! Windows: in place of what `web_hole.rs` does on macOS. A site is a window of
//! its own in front of Orchid's page, and nothing is cut out of it: it makes way
//! for a menu or a dialog, and covers anything else over it (the copilot's
//! window). Never run on Windows yet, only compiled for it.

use tauri::{LogicalPosition, Runtime};

use crate::live_webviews::WebHole;

/// Move `webview`, just put in place and `size`, out of sight while a menu or
/// a dialog is open (`under_layer`); it's put back in place as that shuts.
pub fn cut<R: Runtime>(
    webview: &tauri::Webview<R>,
    size: (f64, f64),
    _holes: Vec<WebHole>,
    under_layer: bool,
    _shows: f64,
) {
    if under_layer {
        // Not hidden: whether its tab shows is `website_live_visible`'s to say.
        let _ = webview.set_position(LogicalPosition::new(-size.0 - 1.0, 0.0));
    }
}

/// Files dragged over a site are the site's.
pub fn pass_drops<R: Runtime>(_webview: &tauri::Webview<R>) {}

/// Nothing is kept of a site.
pub fn forget(_id: &str) {}
