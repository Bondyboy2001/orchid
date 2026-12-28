//! Native child webviews for live websites.
//!
//! Each Web Viewer tab embeds a real `WKWebView` (or platform WebView)
//! positioned over the tab's stage rect via `Window::add_child`, so streaming
//! video, SSE (`EventSource`), WebSockets, cookies, custom headers, and sites
//! with `X-Frame-Options` all work natively with zero proxying.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use orchid_api::{CmdError, CmdResult};
use orchid_sites::USER_AGENT;
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "linux"))]
use tauri::webview::DownloadEvent;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Runtime, State, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt as _;
use url::Url;

#[cfg(target_os = "linux")]
use crate::web_downloads::Download;
use crate::websites::WebsiteText;

pub const STATE_EVENT: &str = "live-web:state";
#[cfg(target_os = "macos")]
pub const ASK_EVENT: &str = "live-web:ask";
pub const SAVED_EVENT: &str = "live-web:saved";

/// Injected into the top frame of every live child webview so SPA client-side
/// navigations (`pushState` / `replaceState` / `popstate` / `hashchange`)
/// immediately sync the Orchid URL bar and back/forward buttons.
const LIVE_BRIDGE_JS: &str = r#"(() => {
  if (window !== window.top) return;
  const nonce = "NONCE";
  let last = "";
  const notify = () => {
    const href = location.href;
    if (!href || href === last) return;
    last = href;
    try {
      const f = document.createElement("iframe");
      f.hidden = true;
      f.src = "orchid-live://nav?n=" + nonce + "&u=" + encodeURIComponent(href);
      (document.documentElement || document.head || document.body)?.appendChild(f);
      setTimeout(() => f.remove(), 0);
    } catch {}
  };
  for (const name of ["pushState", "replaceState"]) {
    const orig = history[name];
    if (typeof orig !== "function") continue;
    history[name] = function (...args) {
      const res = orig.apply(this, args);
      notify();
      return res;
    };
  }
  addEventListener("popstate", notify);
  addEventListener("hashchange", notify);
})();"#;

/// Bundled Orchid Clipper (`orchid-clipper/scripts/build-embed.mjs`) evaluated
/// inside a live child webview for "Clip page to note", so Orchid's Web Viewer
/// uses the exact same clipper pipeline as the Chrome extension.
const CLIP_JS: &str = concat!(
    "(() => { if (typeof window.__orchidClipPage !== 'function') { ",
    include_str!("orchid_clipper.js"),
    " } return window.__orchidClipPage(); })()",
);

/// Find in a live child webview: defines `__orchidFind` once per page.
const FIND_JS: &str = include_str!("web_find.js");

/// Evaluates inside a live child webview to extract plain text for Copilot.
const TEXT_JS: &str = r#"(() => {
  const raw = document.body ? (document.body.innerText || "") : "";
  return {
    url: location.href,
    title: document.title || "",
    text: raw.length > 200000 ? raw.slice(0, 200000) : raw,
  };
})()"#;

/// Where a web page shows in its window, in CSS pixels.
#[derive(Deserialize, Debug, Clone, Copy)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct WebBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Where Orchid's own page shows through a web page and is clicked instead: a
/// rounded box, in CSS pixels from the web page's top left corner.
#[cfg_attr(target_os = "windows", allow(dead_code))]
#[derive(Deserialize, Debug, Clone, Copy)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct WebHole {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub radius: f64,
    /// How much of the web page still shows there, over Orchid's: 0 for none.
    pub shows: f64,
}

/// What an open web page last said of itself.
#[derive(Serialize, Clone, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LiveWebState {
    pub id: String,
    pub url: String,
    pub title: Option<String>,
    pub can_back: bool,
    pub can_forward: bool,
    pub loading: Option<bool>,
    /// Why the page at `url` couldn't be loaded.
    pub error: Option<String>,
}

/// A page's `alert` or `confirm`, waiting for `website_live_answer`.
/// Elsewhere WebKit asks them itself.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Serialize, Clone, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LiveWebAsk {
    pub id: String,
    pub question: u32,
    pub url: String,
    pub text: String,
    /// `confirm`, not `alert`.
    pub choice: bool,
}

/// A file a page downloaded, or couldn't.
#[derive(Serialize, Clone, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LiveWebSaved {
    pub id: String,
    pub name: String,
    pub ok: bool,
}

/// Result of running Orchid Clipper inside a live child webview.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LiveWebClip {
    pub title: String,
    pub markdown: String,
    pub url: String,
}

/// What to find in an open web page, and where to go.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LiveWebFind {
    pub query: String,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regexp: bool,
    pub step: LiveWebFindStep,
    /// The colours of a match and of the current one, in CSS.
    pub colours: (String, String),
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum LiveWebFindStep {
    /// The search changed: to its first match from the current place on.
    Type,
    Next,
    Previous,
    /// Paint and count, without moving the page.
    Show,
    /// Stop, leaving the current match selected.
    Close,
}

/// The matches found in an open web page; `current` counts from 1, 0 for none.
#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct LiveWebFound {
    pub current: u32,
    pub total: u32,
}

struct Entry {
    owner: String,
    path: Option<String>,
    visible: bool,
}

#[derive(Default)]
pub struct LiveWebviews {
    entries: Mutex<HashMap<String, Entry>>,
    /// One hidden, empty webview per window (window label → webview id) whose
    /// web process already runs, so the next site skips ~200 ms of starting one.
    spares: Mutex<HashMap<String, String>>,
}

/// How long after a site opens its window's next spare is made: the site has
/// its first paint by then.
#[cfg(target_os = "macos")]
const SPARE_DELAY: Duration = Duration::from_millis(1500);

/// How long a spare waits for a site before it goes (~25 MB).
#[cfg(target_os = "macos")]
const SPARE_FOR: Duration = Duration::from_secs(5 * 60);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn parse_web_url(raw: &str) -> CmdResult<Url> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let url = Url::parse(&with_scheme).map_err(|e| CmdError::InvalidPath(e.to_string()))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(CmdError::InvalidPath(
            "Only http:// and https:// URLs can be opened".into(),
        ));
    }
    Ok(url)
}

fn rect_of(b: WebBounds) -> Rect {
    Rect {
        position: LogicalPosition::new(b.x, b.y).into(),
        size: LogicalSize::new(b.width.max(1.0), b.height.max(1.0)).into(),
    }
}

fn emit_state<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
    id: &str,
    url: String,
    title: Option<String>,
    loading: Option<bool>,
    error: Option<String>,
) {
    let Some(wv) = app.get_webview(id) else {
        return;
    };
    let app = app.clone();
    let owner = owner.to_string();
    let id = id.to_string();
    let emit = move |can_back, can_forward| {
        let state = LiveWebState {
            id,
            url,
            title,
            can_back,
            can_forward,
            loading,
            error,
        };
        let _ = app.emit_to(&owner, STATE_EVENT, state);
    };
    #[cfg(target_os = "macos")]
    crate::macos::webview_nav_state(&wv, emit);
    #[cfg(target_os = "linux")]
    let _ = wv.with_webview(move |wv| {
        use webkit2gtk::WebViewExt as _;
        let view = wv.inner();
        emit(view.can_go_back(), view.can_go_forward());
    });
    // Not asked there: going where there's nothing does nothing.
    #[cfg(target_os = "windows")]
    {
        let _ = wv;
        emit(true, true);
    }
}

/// Run `js` in the page and read what it returns.
async fn eval_json<R: Runtime, T: DeserializeOwned>(
    wv: &tauri::Webview<R>,
    js: &str,
    limit: Duration,
) -> CmdResult<T> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    wv.eval_with_callback(js, move |result| {
        if let Some(sender) = tx.lock().take() {
            let _ = sender.send(result);
        }
    })
    .map_err(|e| CmdError::Io(e.to_string()))?;
    let raw = tokio::time::timeout(limit, rx)
        .await
        .map_err(|_| CmdError::Io("The page didn't respond".into()))?
        .map_err(|_| CmdError::Io("The page couldn't be read".into()))?;
    serde_json::from_str(&raw).map_err(|e| CmdError::Io(format!("Couldn't read the page: {e}")))
}

fn close_ids<R: Runtime>(app: &AppHandle<R>, ids: impl IntoIterator<Item = String>) {
    for id in ids {
        if let Some(wv) = app.get_webview(&id) {
            let site = wv.clone();
            let _ = app.run_on_main_thread(move || {
                crate::web_hole::forget(&id);
                #[cfg(target_os = "macos")]
                crate::web_delegate::forget(&id);
                crate::web_sleep::closing(&site);
            });
            let _ = wv.close();
        }
    }
}

fn valid_zoom(zoom: f64) -> bool {
    zoom.is_finite() && zoom > 0.25 && zoom < 4.0
}

impl LiveWebviews {
    /// Destroy every child webview owned by window `owner` (on close or reload).
    pub fn close_owner<R: Runtime>(&self, app: &AppHandle<R>, owner: &str) {
        let ids: Vec<String> = {
            let mut map = self.entries.lock();
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, e)| e.owner == owner)
                .map(|(k, _)| k.clone())
                .collect();
            for id in &ids {
                map.remove(id);
            }
            ids
        };
        let spare = self.spares.lock().remove(owner);
        close_ids(app, ids.into_iter().chain(spare));
    }

    /// Destroy all live child webviews across all windows (vault closed).
    pub fn close_all<R: Runtime>(&self, app: &AppHandle<R>) {
        let ids: Vec<String> = self.entries.lock().drain().map(|(k, _)| k).collect();
        let spares: Vec<String> = self.spares.lock().drain().map(|(_, id)| id).collect();
        close_ids(app, ids.into_iter().chain(spares));
    }

    /// Read the address, title and text of an open child webview for vault `path`
    /// so Copilot can read live websites currently open in tabs.
    pub async fn live_text<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        path: &str,
    ) -> Option<WebsiteText> {
        let id = {
            let map = self.entries.lock();
            map.iter()
                .find(|(_, e)| e.path.as_deref() == Some(path))
                .map(|(k, _)| k.clone())
        }?;
        let wv = app.get_webview(&id)?;
        wake(&wv).await;
        eval_json(&wv, TEXT_JS, Duration::from_secs(2)).await.ok()
    }
}

/// If `site`'s page was let go of, load it and wait until it's there (a few
/// seconds at most).
async fn wake<R: Runtime>(site: &tauri::Webview<R>) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let sleeper = site.clone();
    let asked = site.app_handle().run_on_main_thread(move || {
        let _ = tx.send(crate::web_sleep::wake(&sleeper));
    });
    if asked.is_err() || !rx.await.unwrap_or(false) {
        return;
    }
    let secs = Duration::from_secs;
    until_loaded(|| load_state(site), LOOK_EVERY, secs(2), secs(6)).await;
}

/// Add a child webview showing `url` to `window`; returns its id and handle.
fn build_child<R: Runtime>(
    app: &AppHandle<R>,
    window: &tauri::Window<R>,
    url: Url,
    bounds: WebBounds,
) -> CmdResult<(String, tauri::Webview<R>)> {
    let owner = window.label().to_string();
    let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let id = format!("live-web-{seq}");
    let nonce: String = (0..20).map(|_| fastrand::alphanumeric()).collect();
    let init_script = LIVE_BRIDGE_JS.replace("NONCE", &nonce);

    let nav_app = app.clone();
    let nav_owner = owner.clone();
    let nav_id = id.clone();
    let nav_nonce = nonce.clone();

    let new_win_app = app.clone();
    let new_win_id = id.clone();

    let load_app = app.clone();
    let load_owner = owner.clone();
    let load_id = id.clone();

    let title_app = app.clone();
    let title_owner = owner.clone();
    let title_id = id.clone();

    let builder = WebviewBuilder::new(&id, WebviewUrl::External(url))
        .user_agent(USER_AGENT)
        .focused(false)
        .initialization_script(&init_script)
        .on_navigation(move |to| {
            if to.scheme() == "orchid-live" {
                if to.host_str() == Some("nav") {
                    let mut got_nonce = None;
                    let mut got_url = None;
                    for (k, v) in to.query_pairs() {
                        if k == "n" {
                            got_nonce = Some(v.into_owned());
                        } else if k == "u" {
                            got_url = Some(v.into_owned());
                        }
                    }
                    if got_nonce.as_deref() == Some(nav_nonce.as_str())
                        && let Some(u) = got_url
                        && (u.starts_with("http://") || u.starts_with("https://"))
                    {
                        emit_state(&nav_app, &nav_owner, &nav_id, u, None, None, None);
                    }
                }
                return false;
            }
            if matches!(to.scheme(), "mailto" | "tel") {
                let _ = nav_app.opener().open_url(to.as_str(), None::<&str>);
                return false;
            }
            matches!(to.scheme(), "http" | "https" | "about" | "blob" | "data")
        })
        .on_new_window(move |target, _features| {
            if matches!(target.scheme(), "http" | "https")
                && let Some(wv) = new_win_app.get_webview(&new_win_id)
            {
                let _ = wv.navigate(target);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |wv, payload| {
            #[cfg(target_os = "macos")]
            crate::web_sleep::loaded(&wv);
            #[cfg(not(target_os = "macos"))]
            let _ = wv;
            let u = payload.url().to_string();
            if u.starts_with("http://") || u.starts_with("https://") {
                let loading = match payload.event() {
                    PageLoadEvent::Started => Some(true),
                    PageLoadEvent::Finished => Some(false),
                };
                emit_state(&load_app, &load_owner, &load_id, u, None, loading, None);
            }
        })
        .on_document_title_changed(move |wv, title| {
            let u = wv.url().map(|u| u.to_string()).unwrap_or_default();
            if u.starts_with("http://") || u.starts_with("https://") {
                emit_state(
                    &title_app,
                    &title_owner,
                    &title_id,
                    u,
                    Some(title),
                    None,
                    None,
                );
            }
        })
        .initialization_script_for_all_frames(crate::web_sleep::IDLE_JS);
    let builder = save_downloads(builder, app, &id);

    let child = window
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0)),
        )
        .map_err(|e| CmdError::Internal(e.to_string()))?;

    crate::web_hole::pass_drops(&child);
    #[cfg(target_os = "macos")]
    {
        crate::macos::unlock_high_refresh(&child);
        listen(app, &owner, &child);
        if let Some(owner_wv) = app.get_webview(&owner) {
            crate::web_hole::track_hover(&child, owner_wv);
        }
    }
    #[cfg(target_os = "linux")]
    {
        crate::refresh::unlock(&child);
        crate::web_sleep::listen(&child);
        let app = app.clone();
        crate::web_downloads::listen(&child, move |id, download| match download {
            Download::Started => crate::web_sleep::saving(id, true),
            Download::Finished { name, ok } => saved(&app, id, name, ok),
        });
    }

    Ok((id, child))
}

/// Have what a site downloads put into Downloads, under a name not taken there.
fn save_downloads<R: Runtime>(
    builder: WebviewBuilder<R>,
    app: &AppHandle<R>,
    id: &str,
) -> WebviewBuilder<R> {
    #[cfg(not(target_os = "linux"))]
    {
        let (app, id) = (app.clone(), id.to_string());
        // It's said where a file went only as it starts.
        let saving = Mutex::new(HashMap::<Url, String>::new());
        builder.on_download(move |_wv, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    crate::web_sleep::saving(&id, true);
                    let name = destination.file_name().unwrap_or_default();
                    saving
                        .lock()
                        .insert(url, name.to_string_lossy().into_owned());
                }
                DownloadEvent::Finished { url, success, .. } => {
                    let name = saving.lock().remove(&url).unwrap_or_default();
                    saved(&app, &id, name, success);
                }
                _ => {}
            }
            true
        })
    }
    // `web_downloads` hears of them.
    #[cfg(target_os = "linux")]
    {
        let _ = (app, id);
        builder.on_download(|_, _| true)
    }
}

/// Site `id` is done with a file, saved or not.
fn saved<R: Runtime>(app: &AppHandle<R>, id: &str, name: String, ok: bool) {
    crate::web_sleep::saving(id, false);
    let live = app.state::<LiveWebviews>();
    let owner = live.entries.lock().get(id).map(|e| e.owner.clone());
    if let Some(owner) = owner {
        let id = id.to_string();
        let _ = app.emit_to(&owner, SAVED_EVENT, LiveWebSaved { id, name, ok });
    }
}

/// Pass on what wry doesn't say of `child`.
#[cfg(target_os = "macos")]
fn listen<R: Runtime>(app: &AppHandle<R>, owner: &str, child: &tauri::Webview<R>) {
    use crate::web_delegate::Said;
    let app = app.clone();
    let owner = owner.to_string();
    let site = child.clone();
    crate::web_delegate::listen(child, move |said| {
        let id = site.label();
        let url = site.url().map(|u| u.to_string()).unwrap_or_default();
        match said {
            Said::Failed { url: failed, why } => {
                let url = failed.unwrap_or(url);
                emit_state(&app, &owner, id, url, None, Some(false), Some(why));
            }
            Said::Stopped => emit_state(&app, &owner, id, url, None, Some(false), None),
            Said::Asked {
                question,
                text,
                choice,
            } => {
                let ask = LiveWebAsk {
                    id: id.to_string(),
                    question,
                    url,
                    text,
                    choice,
                };
                if app.emit_to(&owner, ASK_EVENT, ask).is_err() {
                    crate::web_delegate::answer(question, false);
                }
            }
        }
    });
}

/// Answer a page's `alert` or `confirm`. Its script waits until then.
#[tauri::command]
pub fn website_live_answer<R: Runtime>(app: AppHandle<R>, question: u32, ok: bool) {
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(move || crate::web_delegate::answer(question, ok));
    #[cfg(not(target_os = "macos"))]
    let _ = (app, question, ok);
}

/// Make `window`'s spare webview if it has none. Runs on the main thread.
#[cfg(target_os = "macos")]
fn make_spare<R: Runtime>(app: &AppHandle<R>, window: &tauri::Window<R>) {
    let live = app.state::<LiveWebviews>();
    if live.spares.lock().contains_key(window.label()) {
        return;
    }
    let Ok(blank) = Url::parse("about:blank") else {
        return;
    };
    let bounds = WebBounds {
        x: 0.0,
        y: 0.0,
        width: 800.0,
        height: 600.0,
    };
    // Tauri loads nothing for about:blank, so the site's page is the first
    // entry in the webview's back list.
    if let Ok((id, child)) = build_child(app, window, blank, bounds) {
        let _ = child.hide();
        crate::macos::start_web_process(&child);
        let owner = window.label().to_string();
        live.spares.lock().insert(owner.clone(), id.clone());
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SPARE_FOR).await;
            let unused = {
                let live = app.state::<LiveWebviews>();
                let mut spares = live.spares.lock();
                (spares.get(&owner) == Some(&id)).then(|| spares.remove(&owner))
            };
            close_ids(&app, unused.flatten());
        });
    }
}

/// The page expects a site to be opened soon (an empty Web Viewer tab or the
/// link dialog is showing): have a webview ready for it.
#[tauri::command]
pub fn website_live_warm<R: Runtime>(app: AppHandle<R>, window: tauri::Window<R>) {
    #[cfg(target_os = "macos")]
    make_spare(&app, &window);
    #[cfg(not(target_os = "macos"))]
    let _ = (app, window);
}

/// A page of `url`'s site is about to be asked for: connect to it now.
#[tauri::command]
pub fn website_live_connect<R: Runtime>(webview: tauri::Webview<R>, url: String) -> CmdResult<()> {
    let url = parse_web_url(&url)?;
    #[cfg(target_os = "macos")]
    crate::macos::webview_connect(&webview, url.into());
    #[cfg(not(target_os = "macos"))]
    let _ = (webview, url);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn website_live_open<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
    live: State<'_, LiveWebviews>,
    url: String,
    bounds: WebBounds,
    visible: bool,
    path: Option<String>,
    zoom: Option<f64>,
) -> CmdResult<String> {
    let parsed = parse_web_url(&url)?;
    let owner = window.label().to_string();
    let spare = live.spares.lock().remove(&owner);
    let spare = spare.and_then(|id| app.get_webview(&id).map(|wv| (id, wv)));
    let (id, child) = if let Some((id, child)) = spare {
        let shown = child
            .set_bounds(rect_of(bounds))
            .and_then(|()| if visible { child.show() } else { Ok(()) })
            .and_then(|()| child.navigate(parsed));
        if let Err(e) = shown {
            let _ = child.close();
            return Err(CmdError::Internal(e.to_string()));
        }
        (id, child)
    } else {
        build_child(&app, &window, parsed, bounds)?
    };

    if let Some(z) = zoom.filter(|z| valid_zoom(*z)) {
        let _ = child.set_zoom(z);
    }

    if !visible {
        let _ = child.hide();
    }
    crate::web_sleep::shows(&child, visible);

    live.entries.lock().insert(
        id.clone(),
        Entry {
            owner,
            path,
            visible,
        },
    );
    #[cfg(target_os = "macos")]
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SPARE_DELAY).await;
        let main = app.clone();
        let _ = main.run_on_main_thread(move || {
            if app.get_window(window.label()).is_some() {
                make_spare(&app, &window);
            }
        });
    });
    Ok(id)
}

#[tauri::command]
pub fn website_live_zoom<R: Runtime>(app: AppHandle<R>, id: String, zoom: f64) -> CmdResult<()> {
    if valid_zoom(zoom)
        && let Some(wv) = app.get_webview(&id)
    {
        wv.set_zoom(zoom)
            .map_err(|e| CmdError::Internal(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_bounds<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    id: String,
    bounds: WebBounds,
    holes: Vec<WebHole>,
    under_layer: bool,
    shows: f64,
) -> CmdResult<()> {
    if let Some(wv) = app.get_webview(&id) {
        wv.set_bounds(rect_of(bounds))
            .map_err(|e| CmdError::Internal(e.to_string()))?;
        crate::web_hole::cut(
            &wv,
            (bounds.width, bounds.height),
            holes,
            under_layer,
            shows,
        );
        // The keyboard is the menu's or the dialog's.
        if under_layer {
            let _ = webview.set_focus();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_visible<R: Runtime>(
    app: AppHandle<R>,
    live: State<'_, LiveWebviews>,
    id: String,
    visible: bool,
) -> CmdResult<()> {
    {
        let mut map = live.entries.lock();
        let Some(entry) = map.get_mut(&id) else {
            return Ok(());
        };
        if entry.visible == visible {
            return Ok(());
        }
        entry.visible = visible;
    }
    if let Some(wv) = app.get_webview(&id) {
        crate::web_sleep::shows(&wv, visible);
        if visible {
            wv.show().map_err(|e| CmdError::Internal(e.to_string()))?;
        } else {
            wv.hide().map_err(|e| CmdError::Internal(e.to_string()))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_navigate<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    url: String,
) -> CmdResult<()> {
    let parsed = parse_web_url(&url)?;
    if let Some(wv) = app.get_webview(&id) {
        wv.navigate(parsed)
            .map_err(|e| CmdError::Internal(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_go<R: Runtime>(app: AppHandle<R>, id: String, dir: i8) -> CmdResult<()> {
    let Some(wv) = app.get_webview(&id) else {
        return Ok(());
    };
    #[cfg(target_os = "macos")]
    {
        crate::macos::webview_go(&wv, dir);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let js = if dir < 0 {
            "history.back()"
        } else {
            "history.forward()"
        };
        let _ = wv.eval(js);
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_reload<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    if let Some(wv) = app.get_webview(&id) {
        wv.reload().map_err(|e| CmdError::Internal(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub fn website_live_focus<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    if let Some(wv) = app.get_webview(&id) {
        let _ = wv.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub async fn website_live_find<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    find: LiveWebFind,
) -> CmdResult<LiveWebFound> {
    let wv = app
        .get_webview(&id)
        .ok_or_else(|| CmdError::Io("Live website is not open".into()))?;
    let find = serde_json::to_string(&find).map_err(|e| CmdError::Internal(e.to_string()))?;
    let js = format!(
        "(() => {{ if (typeof window.__orchidFind !== 'function') {{ {FIND_JS} }} return window.__orchidFind({find}); }})()"
    );
    eval_json(&wv, &js, Duration::from_secs(10)).await
}

/// Give the keyboard back to Orchid's page, for a field in it.
#[tauri::command]
pub fn website_live_blur<R: Runtime>(webview: tauri::Webview<R>) -> CmdResult<()> {
    webview
        .set_focus()
        .map_err(|e| CmdError::Internal(e.to_string()))
}

/// Waits until a page has loaded, asking `state` for its `readyState` every
/// `pause`: all of it, or its text for `text_only` (a picture or an ad may
/// never come). False if the text isn't there within `limit`, or the page is
/// `closed`.
async fn until_loaded<F: Future<Output = Option<String>>>(
    mut state: impl FnMut() -> F,
    pause: Duration,
    text_only: Duration,
    limit: Duration,
) -> bool {
    let start = Instant::now();
    let mut text_since = None;
    loop {
        match state().await.as_deref() {
            Some("complete") => return true,
            Some("interactive") => {
                if text_since.get_or_insert_with(Instant::now).elapsed() >= text_only {
                    return true;
                }
            }
            Some("closed") => return false,
            Some(_) => text_since = None,
            None => {} // too busy to say
        }
        if start.elapsed() >= limit {
            return false;
        }
        tokio::time::sleep(pause).await;
    }
}

/// Between looks at whether a page has loaded.
const LOOK_EVERY: Duration = Duration::from_millis(100);

/// The `readyState` of the page in `wv` (see `until_loaded`).
async fn load_state<R: Runtime>(wv: &tauri::Webview<R>) -> Option<String> {
    const STATE_JS: &str = "location.protocol === 'about:' ? 'loading' : document.readyState";
    if wv.app_handle().get_webview(wv.label()).is_none() {
        return Some("closed".to_owned());
    }
    eval_json(wv, STATE_JS, Duration::from_secs(2)).await.ok()
}

async fn run_clipper<R: Runtime>(wv: &tauri::Webview<R>) -> CmdResult<LiveWebClip> {
    eval_json(wv, CLIP_JS, Duration::from_secs(10)).await
}

#[tauri::command]
pub async fn website_live_clip<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> CmdResult<LiveWebClip> {
    let wv = app
        .get_webview(&id)
        .ok_or_else(|| CmdError::Io("Live website is not open".into()))?;
    // Clipped any sooner, the note would have only what has come so far.
    let secs = Duration::from_secs;
    if !until_loaded(|| load_state(&wv), LOOK_EVERY, secs(2), secs(20)).await {
        return Err(CmdError::Io("The page hasn't loaded".into()));
    }
    run_clipper(&wv).await
}

/// Load `url` in a hidden child webview, run Orchid Clipper inside it, and save
/// the resulting note into `folder`.
#[tauri::command]
pub async fn website_clip_url<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
    folder: String,
    url: String,
) -> CmdResult<String> {
    let parsed = parse_web_url(&url)?;
    let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let id = format!("clip-web-{seq}");

    let (load_tx, load_rx) = tokio::sync::oneshot::channel::<()>();
    let load_tx = Mutex::new(Some(load_tx));
    let (open_tx, open_rx) = tokio::sync::oneshot::channel::<CmdResult<()>>();
    let open_id = id.clone();
    let open_window = window.clone();

    app.run_on_main_thread(move || {
        let builder = WebviewBuilder::new(&open_id, WebviewUrl::External(parsed))
            .user_agent(USER_AGENT)
            .focused(false)
            .on_navigation(|to| matches!(to.scheme(), "http" | "https" | "about" | "blob" | "data"))
            .on_page_load(move |_wv, payload| {
                if matches!(payload.event(), PageLoadEvent::Finished)
                    && matches!(payload.url().scheme(), "http" | "https")
                    && let Some(tx) = load_tx.lock().take()
                {
                    let _ = tx.send(());
                }
            });
        let res = open_window
            .add_child(
                builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(1280.0, 900.0),
            )
            .map_err(|e| CmdError::Internal(e.to_string()))
            .map(|child| {
                let _ = child.hide();
            });
        let _ = open_tx.send(res);
    })
    .map_err(|e| CmdError::Internal(e.to_string()))?;

    open_rx
        .await
        .map_err(|_| CmdError::Internal("Couldn't open hidden webview".into()))??;

    let clip_result = async {
        tokio::time::timeout(Duration::from_secs(20), load_rx)
            .await
            .map_err(|_| CmdError::Io("The page took too long to load".into()))?
            .map_err(|_| CmdError::Io("The page couldn't be loaded".into()))?;
        let wv = app
            .get_webview(&id)
            .ok_or_else(|| CmdError::Io("Hidden webview closed unexpectedly".into()))?;
        run_clipper(&wv).await
    }
    .await;

    close_ids(&app, [id]);

    let clip = clip_result?;
    crate::clip_post::save_clipped_markdown(app, folder, clip.title, clip.markdown).await
}

#[tauri::command]
pub fn website_live_close<R: Runtime>(
    app: AppHandle<R>,
    live: State<'_, LiveWebviews>,
    id: String,
) {
    live.entries.lock().remove(&id);
    close_ids(&app, [id]);
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);
    const LONG: Duration = Duration::from_secs(60);

    /// What `until_loaded` makes of a page that is each of `states` in turn,
    /// and how many of them it looked at.
    async fn loads(states: &[Option<&str>], limit: Duration) -> (bool, usize) {
        let mut asked = 0;
        let done = until_loaded(
            || {
                let state = states[asked.min(states.len() - 1)].map(str::to_owned);
                asked += 1;
                async move { state }
            },
            MS,
            30 * MS,
            limit,
        )
        .await;
        (done, asked)
    }

    #[tokio::test]
    async fn a_page_is_clipped_once_it_has_loaded() {
        assert_eq!(loads(&[Some("complete")], LONG).await, (true, 1), "at once");
        let slow = [Some("loading"), None, Some("interactive"), Some("complete")];
        assert_eq!(loads(&slow, LONG).await, (true, 4));
    }

    #[tokio::test]
    async fn a_picture_that_never_comes_doesnt_hold_up_a_clip() {
        let start = Instant::now();
        assert!(loads(&[Some("interactive")], LONG).await.0);
        assert!((30 * MS..LONG).contains(&start.elapsed()));
    }

    #[tokio::test]
    async fn a_page_whose_text_never_comes_isnt_clipped() {
        assert!(!loads(&[Some("loading")], 50 * MS).await.0);
        assert!(!loads(&[None], 50 * MS).await.0);
        assert_eq!(loads(&[Some("closed")], LONG).await, (false, 1), "at once");
    }
}
