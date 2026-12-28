//! Windows' part of `web_sleep.rs`: a tab's page isn't ended yet.

use tauri::{Runtime, Webview};

/// Leave the page be.
pub fn look<R: Runtime>(_webview: &Webview<R>, _turn: u64) {}

/// Never asked for, as `look` finds nothing to end.
pub fn end<R: Runtime>(_webview: &Webview<R>) {}
