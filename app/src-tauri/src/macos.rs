//! macOS: let the web view render at the display's full refresh rate, keep
//! the traffic lights centred in the title strip, and restore a maximized
//! window without waiting on its zoom animation.
//!
//! WebKit paces `requestAnimationFrame` near 60 fps by default, even on 120 Hz
//! ProMotion screens (still true on macOS 27, measured in spike S2). Turning
//! off the private `PreferPageRenderingUpdatesNear60FPSEnabled` feature lifts
//! the cap. Private API: fine outside the Mac App Store; if Apple removes it,
//! this logs and the app runs at 60 fps.

use std::collections::HashMap;

use objc2::encode::{Encode, Encoding};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{msg_send, sel};
use parking_lot::Mutex;
use tauri::{Emitter, Runtime, Window};

const FEATURE: &str = "PreferPageRenderingUpdatesNear60FPSEnabled";

pub fn unlock_high_refresh<R: Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|webview| {
        // SAFETY: `inner()` is a live WKWebView; every selector below
        // exists on macOS 12+ and results are null-checked.
        if let Err(why) = unsafe { disable_feature(webview.inner()) } {
            eprintln!("orchid: high refresh rate unavailable: {why}");
        }
    });
}

/// Query native `(can_go_back, can_go_forward)` on a child `WKWebView`.
pub fn webview_nav_state<R: Runtime>(
    webview: &tauri::Webview<R>,
    cb: impl FnOnce(bool, bool) + Send + 'static,
) {
    let _ = webview.with_webview(move |wv| {
        let view = wv.inner() as *mut AnyObject;
        let (back, fwd) = if view.is_null() {
            (false, false)
        } else {
            // SAFETY: `inner()` is a live WKWebView; `canGoBack` and
            // `canGoForward` are standard macOS 10.10+ properties.
            unsafe {
                let back: Bool = msg_send![view, canGoBack];
                let fwd: Bool = msg_send![view, canGoForward];
                (back.as_bool(), fwd.as_bool())
            }
        };
        cb(back, fwd);
    });
}

/// The configuration of Orchid's own windows: WebKit's fraudulent-website check
/// is off, as they only ever show the app's bundled page. Each launch waited
/// for its answer before showing that page, now and then for 0.1-0.3 s. Live
/// websites have their own webviews, which keep the check.
pub fn own_page_config() -> Option<objc2::rc::Retained<objc2_web_kit::WKWebViewConfiguration>> {
    let main = objc2::MainThreadMarker::new()?;
    // SAFETY: on the main thread, as both calls need.
    unsafe {
        let config = objc2_web_kit::WKWebViewConfiguration::new(main);
        config
            .preferences()
            .setFraudulentWebsiteWarningEnabled(false);
        Some(config)
    }
}

/// Start an empty child `WKWebView`'s web process now rather than at its first
/// load (WebKit starts it to answer the script; wry's own `eval` waits for a page).
pub fn start_web_process<R: Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|wv| {
        let view = wv.inner() as *mut AnyObject;
        let Some(string) = AnyClass::get(c"NSString").filter(|_| !view.is_null()) else {
            return;
        };
        // SAFETY: `inner()` is a live WKWebView; `evaluateJavaScript:completionHandler:`
        // is standard and its handler is nullable.
        unsafe {
            let script: *mut AnyObject = msg_send![string, stringWithUTF8String: c"0".as_ptr()];
            let done: Option<&block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>> = None;
            let _: () = msg_send![view, evaluateJavaScript: script, completionHandler: done];
        }
    });
}

/// `WKMediaPlaybackStatePlaying`.
const MEDIA_PLAYING: isize = 1;

/// Have `webview`'s page drop what it can make again: compiled scripts, caches
/// and spare tiles (a used notebook's page 200 -> 135 MB), which macOS's WebKit
/// keeps until the whole Mac is short of memory. WebKit drops the scripts and
/// caches only the first time in a page's life, later just the spare tiles; the
/// scripts are kept small all along by `LSEnvironment` in Info.plist. It is
/// what WebKit does before a page is suspended, undone at once: timers, video
/// and canvases go on, and nothing on screen changes (filmed, 2026-12-25).
/// Private to WebKit, so skipped where it's missing. Not done to a page playing
/// sound or video, whose media WebKit suspends too.
pub fn release_memory<R: Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|wv| {
        let view = wv.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        let playback = sel!(requestMediaPlaybackStateWithCompletionHandler:);
        let suspend = sel!(_processWillSuspendImminentlyForTesting);
        let resume = sel!(_processDidResumeForTesting);
        // SAFETY: `inner()` is a live WKWebView, on the main thread, and has
        // each method sent. It is retained until WebKit answers, on the main
        // thread too; suspend and resume take and return nothing.
        unsafe {
            for method in [playback, suspend, resume] {
                let has: Bool = msg_send![view, respondsToSelector: method];
                if !has.as_bool() {
                    return;
                }
            }
            let Some(page) = Retained::retain(view) else {
                return;
            };
            let answer = block2::RcBlock::new(move |state: isize| {
                if state != MEDIA_PLAYING {
                    let _: () = msg_send![&*page, _processWillSuspendImminentlyForTesting];
                    let _: () = msg_send![&*page, _processDidResumeForTesting];
                }
            });
            let _: () = msg_send![view, requestMediaPlaybackStateWithCompletionHandler: &*answer];
        }
    });
}

/// Connect to `url`'s server ahead of a load by any web view that shares this
/// one's cookies and cache, as a live website does. Nothing is asked for yet.
pub fn webview_connect<R: Runtime>(webview: &tauri::Webview<R>, url: String) {
    let _ = webview.with_webview(move |wv| {
        let (Ok(url), Some(string), Some(urls)) = (
            std::ffi::CString::new(url),
            AnyClass::get(c"NSString"),
            AnyClass::get(c"NSURL"),
        ) else {
            return;
        };
        let connect = sel!(_preconnectToServer:);
        // SAFETY: `inner()` is a live WKWebView; the private method takes an
        // NSURL and is checked for first.
        unsafe {
            let Some(view) = (wv.inner() as *mut AnyObject).as_ref() else {
                return;
            };
            let url: *mut AnyObject = msg_send![string, stringWithUTF8String: url.as_ptr()];
            let url: *mut AnyObject = msg_send![urls, URLWithString: url];
            if !url.is_null() && view.class().responds_to(connect) {
                let _: () = msg_send![view, _preconnectToServer: url];
            }
        }
    });
}

/// Step a child `WKWebView`'s native back/forward list (`dir < 0`: back, `dir > 0`: forward).
pub fn webview_go<R: Runtime>(webview: &tauri::Webview<R>, dir: i8) {
    let _ = webview.with_webview(move |wv| {
        let view = wv.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        // SAFETY: `inner()` is a live WKWebView; `goBack` / `goForward` are
        // standard macOS 10.10+ methods returning nullable WKNavigation.
        unsafe {
            if dir < 0 {
                let _: *mut AnyObject = msg_send![view, goBack];
            } else if dir > 0 {
                let _: *mut AnyObject = msg_send![view, goForward];
            }
        }
    });
}

/// Have the web view paste the clipboard's text alone: WebKit's paste event
/// then holds only the plain text.
pub fn paste_plain<R: Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|webview| {
        let view = webview.inner() as *mut AnyObject;
        // SAFETY: `inner()` is the window's live WKWebView, and the selector
        // is only sent once it says it answers to it.
        unsafe {
            let answers: Bool = msg_send![view, respondsToSelector: sel!(pasteAsPlainText:)];
            if answers.as_bool() {
                let _: () = msg_send![view, pasteAsPlainText: std::ptr::null_mut::<AnyObject>()];
            }
        }
    });
}

unsafe fn disable_feature(wk: *mut std::ffi::c_void) -> Result<(), &'static str> {
    let webview = wk as *mut AnyObject;
    if webview.is_null() {
        return Err("no webview");
    }
    unsafe {
        let config: *mut AnyObject = msg_send![webview, configuration];
        let prefs: *mut AnyObject = msg_send![config, preferences];
        let class = AnyClass::get(c"WKPreferences").ok_or("no WKPreferences")?;
        let features: *mut AnyObject = msg_send![class, _features];
        if features.is_null() {
            return Err("no _features");
        }
        let count: usize = msg_send![features, count];
        for i in 0..count {
            let feature: *mut AnyObject = msg_send![features, objectAtIndex: i];
            let key: *mut AnyObject = msg_send![feature, key];
            let utf8: *const std::ffi::c_char = msg_send![key, UTF8String];
            if !utf8.is_null() && std::ffi::CStr::from_ptr(utf8).to_bytes() == FEATURE.as_bytes() {
                let _: () = msg_send![prefs, _setEnabled: Bool::NO, forFeature: feature];
                return Ok(());
            }
        }
    }
    Err("feature not found")
}

/// Whether AppKit animates resizing a window. Restoring a maximized window
/// (`window_state::WindowState`) zooms it, and AppKit plays that zoom on the
/// main thread: ≈0.35 s in which the page can't start loading, at every
/// launch. Off until the first page has loaded, so later zooms animate.
pub fn animate_resizes(on: bool) {
    // SAFETY: these classes and selectors exist on every macOS; results are
    // null-checked.
    unsafe {
        let (Some(defaults), Some(number), Some(string), Some(dictionary)) = (
            AnyClass::get(c"NSUserDefaults"),
            AnyClass::get(c"NSNumber"),
            AnyClass::get(c"NSString"),
            AnyClass::get(c"NSDictionary"),
        ) else {
            return;
        };
        let defaults: *mut AnyObject = msg_send![defaults, standardUserDefaults];
        // Seconds per 150 points of resize: AppKit's own, or next to none.
        let seconds: *mut AnyObject =
            msg_send![number, numberWithDouble: if on { 0.2 } else { 0.001 }];
        let key: *mut AnyObject =
            msg_send![string, stringWithUTF8String: c"NSWindowResizeTime".as_ptr()];
        if defaults.is_null() || seconds.is_null() || key.is_null() {
            return;
        }
        let default: *mut AnyObject =
            msg_send![dictionary, dictionaryWithObject: seconds, forKey: key];
        if !default.is_null() {
            let _: () = msg_send![defaults, registerDefaults: default];
        }
    }
}

/// Where each window's traffic lights go (their inset, in points), centred
/// in the title strip as zoom and the interface size change its height
/// (`trafficLights.ts` works it out), as Obsidian keeps them. Windows are
/// given no inset of their own: tao would put them back there on every
/// redraw. AppKit lays them out again when a window resizes, so they're
/// placed again then.
#[derive(Default)]
pub struct TrafficLights {
    insets: Mutex<HashMap<String, (f64, f64)>>,
    fullscreen: Mutex<HashMap<String, bool>>,
}

/// Tells a window's page it went into full screen, or came out.
const FULLSCREEN_EVENT: &str = "orchid:fullscreen";

/// Where they go until the page says, if no launch has: 16pt in and 25pt down, centred in the
/// title strip at its default height.
const DEFAULT_INSET: (f64, f64) = (16.0, 25.0);

impl TrafficLights {
    /// The main window's lights start where the last launch left them.
    pub fn starting_at(main: Option<(f64, f64)>) -> Self {
        let lights = Self::default();
        if let Some(inset) = main {
            lights
                .insets
                .lock()
                .insert(crate::windows::MAIN.to_string(), inset);
        }
        lights
    }

    /// `window`'s lights go `x` in and `y` down from now on.
    pub fn set<R: Runtime>(&self, window: &Window<R>, x: f64, y: f64) {
        self.insets
            .lock()
            .insert(window.label().to_string(), (x, y));
        let target = window.clone();
        let _ = window.run_on_main_thread(move || place(&target, x, y));
    }

    /// Put `window`'s lights back where they go. On the main thread.
    pub fn place<R: Runtime>(&self, window: &Window<R>) {
        let label = window.label();
        // A new window's go where the main one's do until its page says.
        let (x, y) = {
            let insets = self.insets.lock();
            insets
                .get(label)
                .or_else(|| insets.get(crate::windows::MAIN))
                .copied()
                .unwrap_or(DEFAULT_INSET)
        };
        let fs = window.is_fullscreen().unwrap_or(false);
        let changed = {
            let mut map = self.fullscreen.lock();
            map.insert(label.to_string(), fs) != Some(fs)
        };
        if changed {
            let _ = window.emit_to(label, FULLSCREEN_EVENT, fs);
        }
        place(window, x, y);
    }

    pub fn forget(&self, label: &str) {
        self.insets.lock().remove(label);
        self.fullscreen.lock().remove(label);
    }
}

fn place<R: Runtime>(window: &Window<R>, x: f64, y: f64) {
    // Full screen hides them in a title bar of its own.
    if window.is_fullscreen().unwrap_or(false) {
        return;
    }
    if let Ok(ns_window) = window.ns_window() {
        // SAFETY: on the main thread, with the window's live NSWindow; every
        // object is null-checked.
        unsafe { inset_traffic_lights(ns_window.cast(), x, y) };
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct Point {
    pub x: f64,
    pub y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct Size {
    pub width: f64,
    pub height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct Rect {
    pub origin: Point,
    pub size: Size,
}

// SAFETY: laid out as CoreGraphics' CGPoint, CGSize and CGRect.
unsafe impl Encode for Point {
    const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl objc2::encode::RefEncode for Point {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}
unsafe impl Encode for Size {
    const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl Encode for Rect {
    const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
}
// SAFETY: a pointer to the same.
unsafe impl objc2::encode::RefEncode for Rect {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

/// As tao insets them: the buttons' container as tall as a button plus `y`,
/// at the window's top, and the buttons `x` in, as far apart as before.
unsafe fn inset_traffic_lights(window: *mut AnyObject, x: f64, y: f64) {
    if window.is_null() {
        return;
    }
    unsafe {
        // NSWindowCloseButton, NSWindowMiniaturizeButton, NSWindowZoomButton.
        let buttons: [*mut AnyObject; 3] = [
            msg_send![window, standardWindowButton: 0usize],
            msg_send![window, standardWindowButton: 1usize],
            msg_send![window, standardWindowButton: 2usize],
        ];
        if buttons.iter().any(|b| b.is_null()) {
            return;
        }
        let parent: *mut AnyObject = msg_send![buttons[0], superview];
        if parent.is_null() {
            return;
        }
        let container: *mut AnyObject = msg_send![parent, superview];
        if container.is_null() {
            return;
        }
        let close: Rect = msg_send![buttons[0], frame];
        let next: Rect = msg_send![buttons[1], frame];
        let frame: Rect = msg_send![window, frame];
        let mut bar: Rect = msg_send![container, frame];
        bar.size.height = close.size.height + y;
        bar.origin.y = frame.size.height - bar.size.height;
        let _: () = msg_send![container, setFrame: bar];
        let gap = next.origin.x - close.origin.x;
        for (i, button) in buttons.into_iter().enumerate() {
            let mut rect: Rect = msg_send![button, frame];
            rect.origin.x = x + i as f64 * gap;
            let _: () = msg_send![button, setFrameOrigin: rect.origin];
        }
    }
}

/// The app that opens web links: the user's default browser, as a path
/// (`/Applications/Safari.app`). None if Launch Services names none.
pub fn default_browser() -> Option<std::path::PathBuf> {
    // SAFETY: these classes and selectors exist on macOS 10.6+; every result
    // is null-checked, and the C string is copied before the pool drains.
    unsafe {
        let workspace = AnyClass::get(c"NSWorkspace")?;
        let url_class = AnyClass::get(c"NSURL")?;
        let string = AnyClass::get(c"NSString")?;
        let workspace: *mut AnyObject = msg_send![workspace, sharedWorkspace];
        let link: *mut AnyObject =
            msg_send![string, stringWithUTF8String: c"https://example.com".as_ptr()];
        if workspace.is_null() || link.is_null() {
            return None;
        }
        let url: *mut AnyObject = msg_send![url_class, URLWithString: link];
        if url.is_null() {
            return None;
        }
        let app: *mut AnyObject = msg_send![workspace, URLForApplicationToOpenURL: url];
        if app.is_null() {
            return None;
        }
        let path: *mut AnyObject = msg_send![app, path];
        if path.is_null() {
            return None;
        }
        let utf8: *const std::ffi::c_char = msg_send![path, UTF8String];
        if utf8.is_null() {
            return None;
        }
        Some(
            std::ffi::CStr::from_ptr(utf8)
                .to_string_lossy()
                .into_owned()
                .into(),
        )
    }
}
