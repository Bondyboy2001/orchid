//! A website tab out of sight for a while gives back its memory (100–300 MB a
//! site): the process its page runs in is ended, and the page loaded again once
//! the tab shows.
//!
//! The web view itself stays, and with it the page's history, session and
//! place, so it comes back where it was. What it can't bring back is what only
//! the page knew, so a page with any of that is left alone (`system::look`).
//!
//! All of it on the main thread.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use tauri::{Manager, Runtime, Webview};

#[cfg_attr(target_os = "macos", path = "web_sleep_macos.rs")]
#[cfg_attr(target_os = "linux", path = "web_sleep_linux.rs")]
#[cfg_attr(target_os = "windows", path = "web_sleep_windows.rs")]
mod system;
#[cfg(target_os = "linux")]
pub use system::listen;
#[cfg(target_os = "macos")]
pub use system::{ended, loaded};

/// How long out of sight before a page goes, and between looks at one that
/// couldn't.
const SLEEP_AFTER: Duration = Duration::from_secs(10 * 60);

/// Run in every frame of a site as it starts: `__orchidIdle()` says whether
/// the page holds nothing of the reader's: nothing typed or chosen that's still
/// there, and no asking before it's left; and `__orchidIdle(true)`, asked when
/// it has sound or video, that none of it is partway through.
pub const IDLE_JS: &str = r#"(() => {
  if (Object.prototype.hasOwnProperty.call(window, "__orchidIdle")) return;
  const seen = new WeakSet();
  let touched = [];
  let asks = false;
  const touch = (e) => {
    const el = e.composedPath()[0];
    if (!e.isTrusted || !(el instanceof Element) || seen.has(el)) return;
    seen.add(el);
    touched.push(new WeakRef(el));
  };
  addEventListener("input", touch, true);
  addEventListener("change", touch, true);
  const add = window.addEventListener;
  window.addEventListener = function (type, ...rest) {
    if (type === "beforeunload") asks = true;
    return add.call(this ?? window, type, ...rest);
  };
  const holds = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.isContentEditable) return el.textContent.trim() !== "";
    if (el instanceof HTMLTextAreaElement) return el.value !== "";
    if (el instanceof HTMLInputElement && !/^(checkbox|radio|range|color|file)$/.test(el.type)) return el.value !== "";
    return true;
  };
  // A film never started or seen to its end has no place to lose, nor has a
  // backdrop. What has none in the page (a sound alone) can't be looked at.
  const unplayed = () => {
    const all = [...document.querySelectorAll("video, audio")];
    return all.every((m) => m.currentTime === 0 || m.ended || (m.muted && m.loop)) && all.length;
  };
  Object.defineProperty(window, "__orchidIdle", { value: (media, inside) => {
    if (asks || window.onbeforeunload) return false;
    touched = touched.filter((ref) => ref.deref());
    if (touched.some((ref) => holds(ref.deref()))) return false;
    let found = media ? unplayed() : 1;
    if (found === false) return false;
    for (const frame of document.querySelectorAll("iframe, frame")) {
      try {
        const idle = frame.contentWindow?.__orchidIdle?.(media, true);
        if (idle === false) return false;
        if (typeof idle === "number") found += idle;
      } catch {
        // Another site's: it can't be asked, so not if it was the last used,
        // or the film may be in it.
        if (media || document.activeElement === frame) return false;
      }
    }
    return inside ? found : found > 0;
  } });
})();"#;

#[derive(Default)]
struct Tab {
    /// Counts its comings and goings: what waits since an older one is off.
    turn: u64,
    asleep: bool,
    downloads: u32,
    /// Its page has been heard.
    #[cfg(target_os = "linux")]
    played: bool,
    /// Addresses a form was sent to, or of a page with a frame one was sent
    /// in: loading them again would send it again.
    sent: HashSet<String>,
}

thread_local! {
    /// By web view label.
    static TABS: RefCell<HashMap<String, Tab>> = RefCell::default();
}

fn with_tab<T>(id: &str, f: impl FnOnce(&mut Tab) -> T) -> T {
    TABS.with_borrow_mut(|tabs| f(tabs.entry(id.to_string()).or_default()))
}

fn current(id: &str, turn: u64) -> bool {
    TABS.with_borrow(|tabs| tabs.get(id).is_some_and(|t| t.turn == turn && !t.asleep))
}

fn without_fragment(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

/// `webview`'s tab shows, or no longer does.
pub fn shows<R: Runtime>(webview: &Webview<R>, visible: bool) {
    let (turn, slept) = with_tab(webview.label(), |tab| {
        tab.turn += 1;
        (tab.turn, visible && std::mem::take(&mut tab.asleep))
    });
    if slept {
        let _ = webview.reload();
    }
    if !visible {
        look_later(webview.clone(), turn);
    }
}

fn look_later<R: Runtime>(webview: Webview<R>, turn: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SLEEP_AFTER).await;
        let app = webview.app_handle().clone();
        let _ = app.run_on_main_thread(move || {
            if current(webview.label(), turn) {
                system::look(&webview, turn);
                look_later(webview, turn);
            }
        });
    });
}

/// Whether loading `url` again in site `id` would lose something: it's saving a
/// file, or the page came of a form sent.
fn kept(id: &str, url: &str) -> bool {
    with_tab(id, |tab| {
        tab.downloads > 0 || tab.sent.contains(without_fragment(url))
    })
}

/// Ask the page itself, of its sound and video too if `media` (a script) says
/// so, and end its process if it holds nothing.
fn ask<R: Runtime>(webview: &Webview<R>, turn: u64, media: &str) {
    let js = format!("window.__orchidIdle?.({media}) === true");
    let asked = webview.clone();
    let _ = webview.eval_with_callback(js, move |idle| {
        if idle == "true" {
            let site = asked.clone();
            let _ = asked
                .app_handle()
                .run_on_main_thread(move || sleep(&site, turn));
        }
    });
}

fn sleep<R: Runtime>(webview: &Webview<R>, turn: u64) {
    // Shown again, or closed, while it was asked.
    if current(webview.label(), turn) {
        with_tab(webview.label(), |tab| tab.asleep = true);
        system::end(webview);
    }
}

/// Load the page of a sleeping tab though it doesn't show, for something that
/// reads it; whether it slept.
pub fn wake<R: Runtime>(webview: &Webview<R>) -> bool {
    let slept = with_tab(webview.label(), |tab| {
        std::mem::take(&mut tab.asleep).then(|| {
            tab.turn += 1;
            tab.turn
        })
    });
    let Some(turn) = slept else {
        return false;
    };
    let _ = webview.reload();
    look_later(webview.clone(), turn);
    true
}

/// A form was sent to `url` from site `id`, or from a frame in the page at it.
pub fn sent(id: &str, url: &str) {
    with_tab(id, |tab| tab.sent.insert(without_fragment(url).to_string()));
}

/// Site `id` started saving a file (`on`), or is done.
pub fn saving(id: &str, on: bool) {
    with_tab(id, |tab| {
        tab.downloads = if on {
            tab.downloads + 1
        } else {
            tab.downloads.saturating_sub(1)
        };
    });
}

/// `webview` is closing.
pub fn closing<R: Runtime>(webview: &Webview<R>) {
    TABS.with_borrow_mut(|tabs| tabs.remove(webview.label()));
    #[cfg(target_os = "macos")]
    system::closing(webview);
}
