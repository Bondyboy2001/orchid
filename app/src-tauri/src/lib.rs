//! Orchid desktop shell: a thin Tauri layer over `orchid_core::Vault`.

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod background;
mod checkpoints;
mod clip_post;
mod commands;
pub mod copilot_tools;
mod deep_link;
mod diagnostics;
mod events;
mod history;
mod language;
mod live_webviews;
#[cfg(target_os = "macos")]
mod macos;
mod menu;
mod outputs;
mod pages;
mod pasted;
mod pdf_kit;
mod pdf_search;
mod pdf_text;
mod quit;
mod recent;
#[cfg(target_os = "linux")]
#[path = "refresh_linux.rs"]
pub mod refresh;
mod sample_vault;
mod shell;
mod skills;
mod sync_conflicts;
mod terminals;
mod textbook;
mod updates;
mod vault_state;
#[cfg(target_os = "macos")]
mod web_delegate;
#[cfg(target_os = "linux")]
#[path = "web_downloads_linux.rs"]
mod web_downloads;
#[cfg(target_os = "macos")]
mod web_fullscreen;
#[cfg(target_os = "macos")]
mod web_hole;
#[cfg(target_os = "linux")]
#[path = "web_hole_linux.rs"]
mod web_hole;
#[cfg(target_os = "windows")]
#[path = "web_hole_windows.rs"]
mod web_hole;
// (Windows leaves pages be: `web_sleep_windows.rs`.)
#[cfg_attr(target_os = "windows", allow(dead_code))]
mod web_sleep;
mod websites;
mod window_state;
mod windows;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

const CACHE_SCENES: &str = "scenes";
const CACHE_LATEX: &str = "latex";
pub(crate) const CACHE_PDF_TEXT: &str = "pdf-text";
pub(crate) const CACHE_PREVIEWS: &str = "previews";
const CACHE_PRUNE_SUBDIRS: [&str; 5] = [
    CACHE_LATEX,
    CACHE_SCENES,
    CACHE_PDF_TEXT,
    CACHE_PREVIEWS,
    "english",
];

pub(crate) fn core_err(e: orchid_core::Error) -> orchid_api::CmdError {
    use orchid_core::Error as E;
    match e {
        E::InvalidPath(p) => orchid_api::CmdError::InvalidPath(p),
        E::NotFound(p) => orchid_api::CmdError::NotFound(p),
        E::AlreadyExists(p) => orchid_api::CmdError::AlreadyExists(p),
        E::NotText(p) => orchid_api::CmdError::NotText(p),
        E::Io { .. } => orchid_api::CmdError::Io(e.to_string()),
        other => orchid_api::CmdError::Internal(other.to_string()),
    }
}

pub(crate) trait CoreResultExt<T> {
    fn into_cmd(self) -> orchid_api::CmdResult<T>;
}

impl<T> CoreResultExt<T> for orchid_core::Result<T> {
    fn into_cmd(self) -> orchid_api::CmdResult<T> {
        self.map_err(core_err)
    }
}

/// `ORCHID_PROFILE_STARTUP=1`: print each launch stage's time since `run`
/// began, the page's own `orchid:*` marks included (`startup_mark`).
pub(crate) struct StartupProf(Option<(Instant, std::time::SystemTime)>);
struct PostLoadTasks(AtomicBool);
struct DeferredStartup(AtomicBool);
struct FirstLoadDone(AtomicBool);
#[cfg(target_os = "macos")]
struct MenuInstalled(AtomicBool);

impl StartupProf {
    fn new() -> Self {
        Self(
            std::env::var_os("ORCHID_PROFILE_STARTUP")
                .map(|_| (Instant::now(), std::time::SystemTime::now())),
        )
    }

    fn on(&self) -> bool {
        self.0.is_some()
    }

    pub(crate) fn log(&self, stage: &str) {
        if let Some((start, _)) = self.0 {
            Self::print(start.elapsed().as_secs_f64() * 1000.0, stage);
        }
    }

    /// A stage the page timed, at `epoch_ms` (`performance.timeOrigin + now()`).
    fn log_at(&self, stage: &str, epoch_ms: f64) {
        if let Some((_, wall)) = self.0 {
            let start = wall
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
            Self::print(epoch_ms - start, stage);
        }
    }

    fn print(ms: f64, stage: &str) {
        eprintln!("[orchid-startup] {ms:>7.2} ms  {stage}");
    }
}

/// Sends the page's `orchid:*` performance marks to `startup_mark`, and
/// `page:painted` once the frame after the restored workspace is drawn.
const STARTUP_PROF_JS: &str = r#"(() => {
  const send = (name, t) => window.__TAURI_INTERNALS__?.invoke("startup_mark", { name, epochMs: performance.timeOrigin + t }).catch(() => {});
  // For 3 s after the first frame: how long the page went without answering
  // (the longest gap between timer ticks, and the sum of gaps over 50 ms),
  // and how often it drew.
  const probe = () => {
    let last = performance.now(), worst = 0, worstAt = 0, blocked = 0;
    const end = last + 3000;
    const tick = () => {
      const now = performance.now(), gap = now - last;
      if (gap > worst) { worst = gap; worstAt = last; }
      if (gap > 50) blocked += gap;
      last = now;
      if (now < end) setTimeout(tick, 0);
      else send(`page:longest-stall ${Math.round(worst)} ms (blocked ${Math.round(blocked)} ms in 3 s), began`, worstAt);
    };
    setTimeout(tick, 0);
    const began = last;
    let frames = 0;
    const draw = () => {
      frames++;
      if (performance.now() < end) requestAnimationFrame(draw);
      else send(`page:frames ${Math.round((frames * 1000) / (performance.now() - began))} a second, from`, began);
    };
    requestAnimationFrame(draw);
  };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (!e.name.startsWith("orchid:")) continue;
      send(e.name, e.startTime);
      if (e.name === "orchid:workspace-restored") requestAnimationFrame(() => requestAnimationFrame(() => { send("page:painted", performance.now()); probe(); }));
    }
  }).observe({ type: "mark", buffered: true });
  addEventListener("load", () => setTimeout(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    if (nav) {
      for (const k of ["responseStart", "responseEnd", "domInteractive", "domContentLoadedEventEnd", "loadEventStart"]) send("nav:" + k, nav[k]);
    }
    for (const r of performance.getEntriesByType("resource")) {
      if (r.duration < 5) continue;
      const base = (r.name.split("/").pop() || r.name).split("?")[0];
      send(`res:${base} dur=${Math.round(r.duration)}ms`, r.startTime);
      send(`res:${base}:end`, r.responseEnd);
    }
  }));
})();"#;

/// Log a startup stage when `ORCHID_PROFILE_STARTUP=1` is set (no-op otherwise).
pub(crate) fn prof_log<R: Runtime>(app: &tauri::AppHandle<R>, stage: &str) {
    if let Some(prof) = app.try_state::<StartupProf>() {
        prof.log(stage);
    }
}

/// A stage the page timed (only sent while profiling, see `STARTUP_PROF_JS`).
#[tauri::command]
fn startup_mark(prof: tauri::State<'_, StartupProf>, name: String, epoch_ms: f64) {
    prof.log_at(&name, epoch_ms);
}

/// Install the macOS menu bar and non-launch plugins after the first painted frame.
fn install_deferred<R: Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(target_os = "macos")]
    if let Some(installed) = app.try_state::<MenuInstalled>()
        && !installed.0.swap(true, Ordering::AcqRel)
    {
        if let Ok(m) = menu::build(app) {
            let _ = app.set_menu(m);
        }
        if let Some(prof) = app.try_state::<StartupProf>() {
            prof.log("menu:built");
        }
    }
    if let Some(deferred) = app.try_state::<DeferredStartup>()
        && !deferred.0.swap(true, Ordering::AcqRel)
    {
        let _ = app.plugin(tauri_plugin_dialog::init());
        let _ = app.plugin(tauri_plugin_opener::init());
        let _ = app.plugin(tauri_plugin_updater::Builder::new().build());
        if let Some(prof) = app.try_state::<StartupProf>() {
            prof.log("plugins:deferred");
        }
    }
}

/// Called by the frontend right after its first frame paints so menu bar
/// creation and secondary plugins never delay initial render.
#[tauri::command]
async fn finish_startup<R: Runtime>(app: tauri::AppHandle<R>) {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let handle = app.clone();
    if app
        .run_on_main_thread(move || {
            install_deferred(&handle);
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.await;
    } else {
        install_deferred(&app);
    }
}

use tauri::ipc::Invoke;
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent, Runtime, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;

/// Every command the UI can call (also used by the IPC tests).
pub fn handler<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        startup_mark,
        finish_startup,
        commands::vault::open_vault,
        commands::vault::close_vault,
        commands::vault::current_vault,
        commands::vault::recent_vaults,
        commands::vault::forget_vault,
        commands::vault::take_open_request,
        commands::vault::is_ready,
        commands::vault::vault_available,
        commands::vault::rescan,
        commands::vault::tree,
        commands::vault::list_hidden,
        commands::notes::read_note,
        commands::notes::read_note_lines,
        commands::notes::note_hashes,
        commands::notes::bibliography_keys,
        textbook::textbook_preview,
        commands::notes::write_note,
        commands::notes::write_note_merged,
        history::note_history,
        history::note_version,
        history::keep_note_version,
        checkpoints::checkpoint_take,
        checkpoints::checkpoint_close,
        checkpoints::checkpoint_revert,
        checkpoints::checkpoint_diff,
        skills::skill_list,
        skills::skill_read,
        history::keep_note_text,
        commands::notes::create_note,
        commands::notes::create_folder,
        commands::notes::create_attachment,
        commands::notes::replace_file,
        commands::notes::import_file,
        commands::notes::trash_removed_images,
        commands::notes::delete_path,
        commands::notes::folder_lock,
        commands::notes::check_delete_paths,
        commands::notes::trash,
        commands::notes::trashed_text,
        commands::notes::trashed_folder,
        commands::notes::restore_trashed,
        commands::notes::delete_trashed,
        commands::notes::empty_trash,
        commands::notes::rename_path,
        commands::search::quick_switch,
        commands::search::search,
        commands::search::resolve_link,
        commands::search::links_from,
        commands::search::linked_from,
        commands::search::link_contexts,
        commands::search::headings_matching,
        commands::search::open_tasks,
        commands::search::count_matches,
        commands::search::replace_matches,
        commands::notes::headings_of,
        commands::notes::unlinked_mentions,
        commands::search::tags,
        commands::search::link_health,
        commands::search::dead_links,
        commands::vault::reveal_path,
        commands::vault::open_page_in_browser,
        commands::vault::open_pdf_in_browser,
        commands::vault::open_media_in_browser,
        commands::run::run_file,
        commands::run::folder_env_settings,
        commands::run::setup_folder_env,
        commands::run::scene_file,
        commands::typeset::typeset,
        commands::typeset::forget_typeset,
        commands::typeset::typeset_place,
        commands::typeset::typeset_spot,
        commands::typeset::prepare_typeset,
        commands::run::prepare_run,
        commands::run::lean_in_english,
        commands::run::saved_lean_english,
        commands::typeset::print_page,
        commands::run::render_scene,
        commands::run::stop_run,
        commands::notebook::cell_languages,
        commands::notebook::run_cell,
        commands::notebook::run_rust_batch,
        commands::notebook::stop_cell,
        commands::notebook::answer_input,
        commands::notebook::park_cell,
        commands::notebook::close_sessions,
        commands::notebook::forget_variables,
        commands::notebook::drop_written_files,
        commands::notebook::warm_session,
        commands::notebook::build_ahead,
        commands::notebook::complete_code,
        commands::notebook::code_arguments,
        commands::notebook::cool_sessions,
        commands::notebook::rename_sessions,
        commands::notebook::analyze_cells,
        commands::format::format_code,
        commands::format::format_cells,
        commands::format::format_config,
        outputs::load_outputs,
        outputs::reformat_outputs,
        outputs::save_outputs,
        commands::agent::agent_start,
        commands::agent::agent_request,
        commands::agent::agent_notify,
        commands::agent::agent_reply,
        commands::agent::agent_stop,
        commands::agent::agent_idle,
        commands::lsp::lsp_server,
        commands::lsp::rust_word_docs,
        commands::lsp::lsp_start,
        commands::lsp::lsp_send,
        commands::lsp::lsp_send_batch,
        commands::lsp::lsp_stop,
        copilot_tools::copilot_tools,
        copilot_tools::copilot_tool_reply,
        commands::agent::chats_list,
        commands::agent::chat_load,
        commands::agent::chat_save,
        commands::agent::chat_delete,
        commands::agent::chat_search,
        commands::agent::chat_rename_notes,
        commands::pdf::pdf_read_pages,
        commands::pdf::pdf_extract_text,
        commands::pdf::pdf_outline,
        commands::pdf::pdf_annotations,
        commands::pdf::pdf_page_sizes,
        commands::pdf::pdf_page_image,
        commands::pdf::pdf_open_range,
        commands::pdf::pdf_read_range,
        commands::typeset::typeset_page_sizes,
        commands::typeset::typeset_page_image,
        commands::typeset::typeset_page_text,
        pdf_text::pdf_text_save,
        pdf_text::pdf_context,
        pdf_text::pdf_context_read,
        pasted::pasted_image_save,
        quit::exit_app,
        quit::cancel_quit,
        commands::notes::paste_plain,
        commands::notes::rich_paste,
        commands::notes::paste_aster_figures,
        windows::open_window,
        windows::move_window,
        windows::focus_window,
        windows::discard_window,
        windows::set_traffic_lights,
        windows::set_window_title,
        window_state::set_window_bg,
        menu::set_shortcuts,
        menu::set_menu_state,
        updates::install_update,
        updates::restart,
        vault_state::vault_state,
        vault_state::write_vault_state,
        vault_state::vault_snippets,
        vault_state::import_snippet,
        sample_vault::open_sample_vault,
        diagnostics::diagnostics_report,
        windows::close_window,
        windows::close_other_windows,
        terminals::terminal_open,
        terminals::terminal_write,
        terminals::terminal_resize,
        terminals::terminal_theme,
        websites::website_text,
        clip_post::website_clip_save,
        live_webviews::website_clip_url,
        live_webviews::website_live_open,
        live_webviews::website_live_warm,
        live_webviews::website_live_connect,
        live_webviews::website_live_bounds,
        live_webviews::website_live_visible,
        live_webviews::website_live_zoom,
        live_webviews::website_live_navigate,
        live_webviews::website_live_go,
        live_webviews::website_live_reload,
        live_webviews::website_live_focus,
        live_webviews::website_live_blur,
        live_webviews::website_live_find,
        live_webviews::website_live_clip,
        live_webviews::website_live_close,
        live_webviews::website_live_answer,
        commands::language::identify_language,
        commands::language::translate_text,
        commands::language::spoken_languages,
        commands::language::say_text,
        commands::tables::table_open,
        commands::tables::table_window,
        commands::tables::table_copy_range,
        commands::tables::table_edit_csv,
        commands::notebook::parse_jupyter_cmd,
        commands::notebook::import_jupyter,
        commands::notebook::export_jupyter,
        commands::notebook::pluto_to_orchid,
        commands::notebook::orchid_to_pluto,
    ]
}

/// The vault folder passed on the command line (`Orchid /path/to/vault`):
/// the first argument that is not a flag and is a directory.
pub fn vault_arg(args: impl IntoIterator<Item = String>) -> Option<std::path::PathBuf> {
    args.into_iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .map(std::path::PathBuf::from)
        .find(|p| p.is_dir())
}

/// Hand a link or a plain launch to the Orchid already running, and quit. It
/// must be the first plugin, before this process sets anything up. A vault on
/// the command line still gets an Orchid of its own, as does `tauri dev`.
#[cfg(target_os = "linux")]
fn one_instance(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    if tauri::is_dev() || vault_arg(std::env::args()).is_some() {
        return builder;
    }
    builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
        // `deep_link::received` has the link, and shows the window unless
        // it's a silent one. Without a link, bring it forward.
        if args.len() < 2
            && let Some(window) = app.get_window(windows::MAIN)
        {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }))
}

/// Run Orchid with `context`: the binary's `tauri::generate_context!()`,
/// which embeds the frontend. It's made there so a frontend change rebuilds
/// only the small binary crate, not this one.
pub fn run(context: tauri::Context<tauri::Wry>) {
    // Domain crates run their async work on Tauri's own runtime.
    orchid_api::rt::set(tauri::async_runtime::handle().inner().clone());
    let prof = StartupProf::new();
    prof.log("run:start");
    // Before the main window's restored maximize (in `setup`'s `window_state::build_main`).
    #[cfg(target_os = "macos")]
    macos::animate_resizes(false);
    // Do not install the macOS menu before `app.run()`: an Edit menu present
    // during `-[NSApplication finishLaunching]` makes AppKit synchronously
    // dlopen WritingToolsUI/GenerativeModels before the window is created.
    // `install_deferred` installs `menu::build` after the first painted frame.
    let builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let builder = one_instance(builder);
    #[cfg(target_os = "macos")]
    let builder = builder
        .enable_macos_default_menu(false)
        .manage(MenuInstalled(AtomicBool::new(false)))
        .on_web_content_process_terminate(web_sleep::ended);
    let builder = if prof.on() {
        builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("startup-prof")
                .js_init_script(STARTUP_PROF_JS)
                .build(),
        )
    } else {
        builder
    };
    let app = builder
        .manage(prof)
        .manage(PostLoadTasks(AtomicBool::new(false)))
        .manage(DeferredStartup(AtomicBool::new(false)))
        .manage(FirstLoadDone(AtomicBool::new(false)))
        .plugin(tauri_plugin_deep_link::init())
        .manage(quit::QuitGate::default())
        .manage(orchid_tables::Tables::default())
        .manage(live_webviews::LiveWebviews::default())
        .manage(pdf_kit::Previews::default())
        // HTML and SVG pages beside their editor, read off the main thread
        // (`pages`).
        .register_asynchronous_uri_scheme_protocol("page", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let uri = request.uri().to_string();
            tauri::async_runtime::spawn_blocking(move || {
                let vault = app.try_state::<shell::Shell>().and_then(|s| s.vault().ok());
                responder.respond(pages::respond(vault.as_deref(), &uri));
            });
        })
        // Sandboxed shell for interactive HTML+JS blocks in Markdown notes.
        .register_uri_scheme_protocol("widget", |_ctx, _request| {
            tauri::http::Response::builder()
                .header(tauri::http::header::CONTENT_TYPE, "text/html; charset=utf-8")
                .header(
                    tauri::http::header::CONTENT_SECURITY_POLICY,
                    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data: https: http:;",
                )
                .header(tauri::http::header::CACHE_CONTROL, "no-store")
                .body(include_bytes!("../../src/lib/editor/widgetShell.html").to_vec())
                .expect("a plain response")
        })
        // On macOS, closing the main window hides it (standard macOS behavior:
        // instant reopen from Dock/Spotlight; ⌘Q / Dock Quit saves and exits).
        // Closing another window saves and closes it.
        .on_window_event(|window, event| match event {
            #[cfg(target_os = "macos")]
            WindowEvent::CloseRequested { api, .. } if window.label() == windows::MAIN => {
                if let Some(ws) = window.try_state::<window_state::WindowState>() {
                    ws.capture(window);
                    if let Some((path, frame)) = ws.snapshot() {
                        tauri::async_runtime::spawn_blocking(move || {
                            window_state::WindowState::write_frame(&path, frame);
                        });
                    }
                }
                api.prevent_close();
                let _ = window.hide();
            }
            WindowEvent::CloseRequested { api, .. } if windows::hold_close(window) => {
                api.prevent_close();
            }
            WindowEvent::Destroyed => {
                window.state::<quit::QuitGate>().closed(window.label());
                terminals::forget(window);
                if let Some(live) = window.try_state::<live_webviews::LiveWebviews>() {
                    live.close_owner(window.app_handle(), window.label());
                }
                #[cfg(target_os = "macos")]
                if let Some(lights) = window.try_state::<macos::TrafficLights>() {
                    lights.forget(window.label());
                }
            }
            WindowEvent::Moved(_) if window.label() == windows::MAIN => {
                if let Some(ws) = window.try_state::<window_state::WindowState>() {
                    ws.capture(window);
                }
            }
            // AppKit lays the traffic lights out again: put them back.
            WindowEvent::Resized(_) => {
                if window.label() == windows::MAIN
                    && let Some(ws) = window.try_state::<window_state::WindowState>()
                {
                    ws.capture(window);
                }
                #[cfg(target_os = "macos")]
                if let Some(lights) = window.try_state::<macos::TrafficLights>() {
                    lights.place(window);
                }
            }
            #[cfg(target_os = "macos")]
            WindowEvent::Focused(_)
            | WindowEvent::ThemeChanged(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                if let WindowEvent::Focused(focused) = event {
                    background::focus_changed(window.app_handle(), *focused);
                }
                if let Some(lights) = window.try_state::<macos::TrafficLights>() {
                    lights.place(window);
                }
            }
            #[cfg(target_os = "linux")]
            WindowEvent::Focused(focused) => {
                background::focus_changed(window.app_handle(), *focused);
            }
            _ => {}
        })
        // A reloaded page starts its own agents: end the old page's now, not
        // when one of them next prints (an idle one never would). Its cells
        // too, as it counts cell ids from 1 again, and its Run file runs,
        // whose output nothing shows now.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished && webview.label() == windows::MAIN {
                if let Some(prof) = webview.try_state::<StartupProf>() {
                    prof.log("page:finished");
                }
                #[cfg(target_os = "macos")]
                {
                    macos::animate_resizes(true);
                    web_fullscreen::install();
                    macos::unlock_high_refresh(webview);
                }
                // Safety fallback: if the frontend hasn't called `finish_startup`
                // within 1s (e.g. unexpected error before mount), install menu & plugins.
                let fallback = webview.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    let handle = fallback.clone();
                    let _ = fallback.run_on_main_thread(move || install_deferred(&handle));
                });
                // Off the launch path: wait briefly past initial paint and PDF/editor
                // hydration before running background disk pruning and login-shell init.
                if let Some(tasks) = webview.try_state::<PostLoadTasks>()
                    && !tasks.0.swap(true, Ordering::AcqRel)
                {
                    let handle = webview.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        handle
                            .state::<shell::Shell>()
                            .pasted
                            .prune(std::time::Duration::from_secs(7 * 24 * 60 * 60));
                        handle.state::<orchid_run::run::Runs>().housekeeping();
                        handle
                            .state::<orchid_run::notebook::Notebook>()
                            .housekeeping();
                        handle.state::<outputs::Outputs>().prune_stale();
                        handle.state::<checkpoints::Checkpoints>().prune();
                        if let Ok(cache) = handle.path().app_cache_dir() {
                            let max_age = std::time::Duration::from_secs(30 * 24 * 60 * 60);
                            let now = std::time::SystemTime::now();
                            for sub in CACHE_PRUNE_SUBDIRS {
                                orchid_api::fs::prune_older_than(&cache.join(sub), now, max_age);
                            }
                        }
                    });
                    let handle = webview.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        handle.state::<orchid_run::run::Runs>().search_path();
                    });
                    let handle = webview.app_handle().clone();
                    std::thread::spawn(move || {
                        // Well after launch has settled: it keeps a core busy.
                        std::thread::sleep(std::time::Duration::from_secs(10));
                        handle
                            .state::<orchid_run::run::Runs>()
                            .compile_english_ahead();
                    });
                }
            }
            // Other windows' pages leave them be: the main one's runs go on.
            if payload.event() != PageLoadEvent::Started || webview.label() != windows::MAIN {
                return;
            }
            if let Some(prof) = webview.try_state::<StartupProf>() {
                prof.log("page:started");
            }
            // Initial launch has no prior page runs/agents/servers to tear down.
            if let Some(first) = webview.try_state::<FirstLoadDone>()
                && !first.0.swap(true, Ordering::AcqRel)
            {
                return;
            }
            if let Some(runs) = webview.try_state::<orchid_run::run::Runs>()
                && let Some(book) = webview.try_state::<orchid_run::notebook::Notebook>()
            {
                book.page_loaded(&runs);
            }
            let handle = webview.app_handle().clone();
            let label = webview.label().to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(live) = handle.try_state::<live_webviews::LiveWebviews>() {
                    live.close_owner(&handle, &label);
                }
                if let Some(terminals) = handle.try_state::<terminals::Terminals>() {
                    terminals.forget_label(&label);
                }
                if let Some(agents) = handle.try_state::<orchid_run::agent::Agents>() {
                    agents.stop_all();
                }
                if let Some(servers) = handle.try_state::<orchid_run::lsp::LanguageServers>() {
                    servers.stop_all();
                }
                if let Some(runs) = handle.try_state::<orchid_run::run::Runs>() {
                    runs.stop_all();
                }
            });
        })
        .setup(|app| {
            app.state::<StartupProf>().log("setup:start");
            let cache = app.path().app_cache_dir()?;
            let config = app.path().app_config_dir()?;
            let data = app.path().app_data_dir()?;

            // Minimal state required before building the window and kicking off
            // the background vault open + early `prepaint.js` IPC prefetches.
            app.manage(outputs::Outputs::new(&cache));
            let recent = recent::Recent::new(&config);
            app.manage(history::History::new(&data, move || recent.list()));
            let shell = shell::Shell::new(cache.clone(), &config);
            let pasted_dir = shell.pasted.dir().to_path_buf();
            app.manage(shell);

            // Start opening the launch vault on a background thread immediately.
            let shell = app.state::<shell::Shell>();
            let launch = match vault_arg(std::env::args()) {
                Some(root) => Some((root, false)),
                None => shell
                    .link_vault()
                    .or_else(|| shell.launch_vault())
                    .map(|root| (root, true)),
            };
            if let Some((root, remember)) = launch {
                shell.begin_launch(root.clone());
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let prof = handle.state::<StartupProf>();
                    prof.log("finish_launch:start");
                    let shell = handle.state::<shell::Shell>();
                    crate::sample_vault::maybe_seed_sample_vault(&handle, &root);
                    let wire = |vault: &_| commands::wire(&handle, vault);
                    if let Err(e) = shell.finish_launch(&root, Default::default(), remember, wire) {
                        eprintln!("orchid: could not open {}: {e:?}", root.display());
                    }
                    prof.log("finish_launch:end");
                });
            }

            // Create the main window as early as possible so WKWebView starts
            // launching its WebContent/GPU/Network processes while we finish
            // registering secondary subsystems below.
            let win_state = window_state::WindowState::load(&config);
            #[cfg(target_os = "macos")]
            app.manage(macos::TrafficLights::starting_at(win_state.lights()));
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            background::focus_changed(app.handle(), false);
            let _window = win_state.build_main(app.handle())?;
            app.state::<StartupProf>().log("setup:window_built");
            app.manage(win_state);
            #[cfg(target_os = "macos")]
            app.state::<macos::TrafficLights>()
                .place(&_window.as_ref().window());

            // Secondary subsystems and asset scopes overlap with WKWebView's
            // asynchronous WebContent process launch.
            let runs = orchid_run::run::Runs::new_deferred(&cache, None);
            let _ = app
                .asset_protocol_scope()
                .allow_directory(runs.media_dir(), true);
            let _ = app
                .asset_protocol_scope()
                .allow_directory(runs.work_root(), true);
            app.manage(runs);
            let scenes = orchid_run::scenes::Scenes::new(cache.join(CACHE_SCENES));
            let _ = app
                .asset_protocol_scope()
                .allow_directory(scenes.dir(), true);
            app.manage(scenes);
            let _ = app
                .asset_protocol_scope()
                .allow_directory(&pasted_dir, true);
            // And Claude's fonts, from the installed Claude app, for the
            // Claude theme. Claude's desktop app is macOS/Windows-only;
            // Linux falls back to the theme's next fonts, as any machine
            // without the app does.
            #[cfg(target_os = "macos")]
            let _ = app
                .asset_protocol_scope()
                .allow_directory("/Applications/Claude.app/Contents/Resources/fonts", false);
            #[cfg(target_os = "windows")]
            if let Ok(local) = app.path().local_data_dir() {
                let _ = app
                    .asset_protocol_scope()
                    .allow_directory(local.join("Programs/Claude/resources/fonts"), false);
            }
            let handle = app.handle().clone();
            app.manage(language::Translator::new(data.join("language"), move || {
                handle.state::<orchid_run::run::Runs>().search_path().clone()
            }));
            app.manage(orchid_typeset::Typesetter::new(cache.join("typst")));
            app.manage(orchid_typeset::latex::Latex::new(cache.join(CACHE_LATEX)));
            app.manage(orchid_typeset::page_pdf::PagePrinter::new(
                cache.join("print"),
            ));
            app.manage(orchid_run::notebook::Notebook::new_deferred(
                &cache,
                Some(data.join("envs")),
            ));
            app.manage(orchid_run::format::Formatters::new(data.join("formatters")));
            app.manage(orchid_run::lsp::LanguageServers::new(
                data.join("language-servers"),
                cache.join("language-servers"),
            ));
            app.manage(checkpoints::Checkpoints::new(&cache));
            app.manage(orchid_run::agent::Agents::default());
            app.manage(copilot_tools::CopilotTools::default());
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    handle
                        .state::<copilot_tools::CopilotTools>()
                        .listen_for_agents(&handle);
                });
            }
            app.manage(terminals::Terminals::default());
            // `orchid://open?path=…` links, now and while Orchid runs. On
            // macOS the one that launched Orchid can come after this, while
            // the last vault opens; the UI then switches vaults.
            let handle = app.handle().clone();
            app.deep_link()
                .on_open_url(move |event| deep_link::received(&handle, event.urls()));
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                deep_link::received(app.handle(), urls);
            }
            // A shortcut is for the window it was pressed in.
            app.on_menu_event(|app, event| {
                let _ = app.emit_to(
                    windows::focused(app).as_str(),
                    menu::EVENT,
                    event.id().as_ref(),
                );
            });
            app.state::<StartupProf>().log("setup:end");
            Ok(())
        })
        .invoke_handler(handler())
        .build(context)
        .expect("error while building Orchid");
    app.state::<StartupProf>().log("builder:built");
    app.run(|app, event| {
        // Clicking the Dock icon or Spotlight after hiding the main window.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
            && let Some(window) = app.get_window(windows::MAIN)
        {
            let _ = window.show();
            let _ = window.set_focus();
        }
        // Programs Orchid started (Run file, kernels, agents) don't outlive it.
        if let RunEvent::Exit = event {
            if let Some(ws) = app.try_state::<window_state::WindowState>() {
                ws.save();
            }
            app.state::<orchid_run::run::Runs>().stop_all();
            app.state::<orchid_run::notebook::Notebook>().kill_all();
            app.state::<orchid_run::agent::Agents>().stop_all();
            app.state::<orchid_run::lsp::LanguageServers>().stop_all();
            app.state::<orchid_typeset::latex::Latex>().stop_all();
            app.state::<terminals::Terminals>().close_all();
            app.state::<copilot_tools::CopilotTools>().close();
        }
        // A quit from the Dock or the system (not our own `exit_app`).
        if let RunEvent::ExitRequested {
            api, code: None, ..
        } = event
            && app.state::<quit::QuitGate>().should_hold(Instant::now())
        {
            api.prevent_exit();
            let _ = app.emit(quit::EVENT, ());
        }
    });
}

/// The command handler driven through Tauri's mock runtime.
#[cfg(test)]
mod ipc_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_arg_is_the_first_existing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().display().to_string();
        let args = |rest: &[&str]| -> Vec<String> {
            std::iter::once("Orchid")
                .chain(rest.iter().copied())
                .map(String::from)
                .collect()
        };
        assert_eq!(vault_arg(args(&[])), None);
        assert_eq!(
            vault_arg(args(&["-psn_0_12345", "/does/not/exist", &d])),
            Some(dir.path().into())
        );
    }
}
