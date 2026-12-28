#[cfg(target_os = "macos")]
use std::borrow::Cow;
#[cfg(target_os = "macos")]
use std::path::{Component, PathBuf};

#[cfg(target_os = "macos")]
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};

/// Serves frontend assets from `<app>/Contents/Resources/web` when present
/// (installed by local `scripts/install.sh` so UI-only edits swap files in ~2s
/// without relinking Rust). Those builds embed only `missing-web`, a page that
/// says the folder is gone. Public/dist releases omit the folder and serve the
/// embedded rodata assets directly.
#[cfg(target_os = "macos")]
struct DiskAssets {
    root: PathBuf,
}

#[cfg(target_os = "macos")]
impl DiskAssets {
    fn from_bundle() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let root = exe.parent()?.parent()?.join("Resources/web");
        if root.join("index.html").is_file() {
            Some(Self { root })
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
impl<R: tauri::Runtime> tauri::Assets<R> for DiskAssets {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let raw = key.as_ref().trim_start_matches('/');
        let rel = if raw.is_empty() { "index.html" } else { raw };
        let rel_path = std::path::Path::new(rel);
        if rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        }) {
            return None;
        }
        std::fs::read(self.root.join(rel_path)).ok().map(Cow::Owned)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// Found by WebKitGTK before libdrm's own (`build.rs` exports it).
///
/// # Safety
/// As libdrm's: `fd` is an open card and `vblank` a `drmVBlank`.
#[cfg(target_os = "linux")]
#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn drmWaitVBlank(
    fd: std::ffi::c_int,
    vblank: *mut orchid_app::refresh::VBlank,
) -> std::ffi::c_int {
    // SAFETY: the caller's own arguments.
    unsafe { orchid_app::refresh::wait_vblank(fd, vblank) }
}

fn main() {
    // `Orchid --version`: the version, without starting the app. install.sh
    // runs it so macOS checks a new build then, not at its first launch.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("Orchid {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    // Started by the copilot's agent for Orchid's tools: no app, no window.
    if std::env::args().nth(1).as_deref() == Some(orchid_app::copilot_tools::FLAG) {
        orchid_app::copilot_tools::run_server(std::env::args().skip(2));
        return;
    }
    // Started by an agent outside Orchid (Claude Code, Codex): the same tools,
    // answered by the running app.
    if std::env::args().nth(1).as_deref() == Some(orchid_app::copilot_tools::MCP_FLAG) {
        orchid_app::copilot_tools::run_mcp();
        return;
    }
    // Headless MCP server over a disposable temp vault for automated skill benchmarks.
    if std::env::args().nth(1).as_deref() == Some(orchid_app::copilot_tools::BENCHMARK_MCP_FLAG) {
        orchid_app::copilot_tools::run_benchmark_mcp(std::env::args().skip(2));
        return;
    }
    // WebKitGTK's DMA-BUF renderer is the fast path, but NVIDIA's Wayland
    // explicit sync makes WebKitGTK commit one shared-memory frame after the
    // EGL surface exists; the compositor then disconnects it (Error 71). Turn
    // off just that NVIDIA feature. X11 doesn't use it, and WebKitGTK's DMA-BUF
    // framebuffer setup fails there on NVIDIA, so X11 keeps the software
    // fallback. Explicit choices in the environment win either way.
    #[cfg(target_os = "linux")]
    {
        let nvidia = std::path::Path::new("/sys/module/nvidia").exists();
        let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        if nvidia && wayland {
            if std::env::var_os("__NV_DISABLE_EXPLICIT_SYNC").is_none() {
                // SAFETY: still single-threaded; nothing else reads the environment yet.
                unsafe { std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1") };
            }
        } else if nvidia && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            // SAFETY: still single-threaded; nothing else reads the environment yet.
            unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
        }
        // Every video on a website crashed its page inside NVIDIA's driver
        // (620.85, GStreamer 1.28), where GStreamer makes its frames
        // OpenGL textures. WebKit makes them itself instead: 1080p at 60 fps
        // plays without a dropped frame.
        if nvidia && std::env::var_os("WEBKIT_GST_DISABLE_GL_SINK").is_none() {
            // SAFETY: still single-threaded; nothing else reads the environment yet.
            unsafe { std::env::set_var("WEBKIT_GST_DISABLE_GL_SINK", "1") };
        }
        // GStreamer's older player stopped at the first frames of a 1080p60
        // MP4 with sound; this one plays it.
        if std::env::var_os("WEBKIT_GST_USE_PLAYBIN3").is_none() {
            // SAFETY: still single-threaded; nothing else reads the environment yet.
            unsafe { std::env::set_var("WEBKIT_GST_USE_PLAYBIN3", "1") };
        }
    }
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    let mut context = context;
    #[cfg(target_os = "macos")]
    if let Some(disk_assets) = DiskAssets::from_bundle() {
        context.set_assets(Box::new(disk_assets));
    }
    orchid_app::run(context);
}
