//! Linux's part of `web_sleep.rs`. All of a tab's pages run in one process,
//! which goes when the tab closes.

use std::sync::Once;

use gtk::glib::gobject_ffi::{
    GSignalInvocationHint, GValue, g_signal_add_emission_hook, g_signal_lookup,
};
use gtk::glib::translate::{FromGlibPtrNone, IntoGlib};
use gtk::glib::{self, Value};
use gtk::prelude::*;
use tauri::{Runtime, Webview};
use webkit2gtk::{
    LoadEvent, MediaCaptureState, NavigationPolicyDecision, NavigationPolicyDecisionExt,
    URIRequestExt, WebView, WebViewExt,
};

/// Note what `look` asks of `webview`, just made.
pub fn listen<R: Runtime>(webview: &Webview<R>) {
    let id = webview.label().to_string();
    let _ = webview.with_webview(move |webview| {
        let view = webview.inner();
        // Whose it is, for `note_form` and `web_downloads`.
        view.set_widget_name(&id);
        let played = id.clone();
        view.connect_is_playing_audio_notify(move |view| {
            if view.is_playing_audio() {
                super::with_tab(&played, |tab| tab.played = true);
            }
        });
        view.connect_load_changed(move |_, event| {
            if event == LoadEvent::Committed {
                super::with_tab(&id, |tab| tab.played = false);
            }
        });
        hear_forms();
    });
}

/// Have `note_form` told of every page about to load. As a hook, since wry's
/// own handler, there first, lets no other hear of it.
fn hear_forms() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // SAFETY: the signal is the live class's own, and the hook takes what
        // GLib gives one; it has no data to free.
        unsafe {
            let signal = g_signal_lookup(
                c"decide-policy".as_ptr(),
                WebView::static_type().into_glib(),
            );
            g_signal_add_emission_hook(signal, 0, Some(note_form), std::ptr::null_mut(), None);
        }
    });
}

/// Note the forms a site sends.
unsafe extern "C" fn note_form(
    _: *mut GSignalInvocationHint,
    _: u32,
    values: *const GValue,
    _: glib::ffi::gpointer,
) -> glib::ffi::gboolean {
    // SAFETY: the signal's first two arguments, live for the call.
    let [view, decision] = [0, 1].map(|i| unsafe { Value::from_glib_none(values.add(i)) });
    // (Another kind of decision is about an answer, not a page to load.)
    if let (Ok(view), Ok(decision)) = (
        view.get::<WebView>(),
        decision.get::<NavigationPolicyDecision>(),
    ) && let Some(request) = decision.navigation_action().and_then(|a| a.request())
        && request.http_method().is_some_and(|method| method != "GET")
    {
        // It may be a frame's, which isn't said: then the page it's in would
        // send it again.
        for url in [request.uri(), view.uri()].into_iter().flatten() {
            super::sent(&view.widget_name(), &url);
        }
    }
    glib::ffi::GTRUE
}

/// Have the page's process ended, unless something would be lost: it's loading
/// or saving a file, plays sound or is partway through some or a film, uses the
/// camera or microphone, waits for an answer (it can't be asked then), came of
/// a form sent, or holds something typed.
pub fn look<R: Runtime>(webview: &Webview<R>, turn: u64) {
    let site = webview.clone();
    let _ = webview.with_webview(move |webview| {
        let view = webview.inner();
        let uses =
            |device: &str| view.property::<MediaCaptureState>(device) != MediaCaptureState::None;
        let Some(url) = view.uri() else { return };
        if view.is_loading()
            || view.is_playing_audio()
            || uses("camera-capture-state")
            || uses("microphone-capture-state")
            || super::kept(site.label(), &url)
        {
            return;
        }
        // Heard before, it may be partway through what the page doesn't show.
        let media = if super::with_tab(site.label(), |tab| tab.played) {
            "true"
        } else {
            "!!document.querySelector('video, audio')"
        };
        super::ask(&site, turn, media);
    });
}

/// End the page's process; the web view stays.
pub fn end<R: Runtime>(webview: &Webview<R>) {
    let _ = webview.with_webview(|webview| webview.inner().terminate_web_process());
}
