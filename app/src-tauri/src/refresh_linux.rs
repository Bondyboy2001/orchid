//! Drawing at the screen's own rate on Linux.
//!
//! WebKitGTK paces its pages by `drmWaitVBlank`. NVIDIA's driver doesn't have
//! it, and WebKitGTK then falls back to a 60 Hz timer, whatever the screen
//! (2.54; later ones time it by the screen). That pacing runs in Orchid's own
//! process, so `wait_vblank`, which the program exports as `drmWaitVBlank`
//! (`main.rs`, `build.rs`), stands in: the driver's own where it works, and a
//! clock at the screen's rate where it doesn't. WebKit also holds pages near
//! 60 fps on faster screens; `unlock` turns that off.

use std::cell::Cell;
use std::ffi::{CStr, c_char, c_int, c_ulong, c_void};
use std::time::{Duration, Instant};

use tauri::Runtime;
use webkit2gtk::glib::translate::ToGlibPtr;
use webkit2gtk::{Settings, WebViewExt};

const FEATURE: &CStr = c"PreferPageRenderingUpdatesNear60FPS";

// WebKit's calls for its feature switches (2.42 on), which the `webkit2gtk`
// crate leaves out.
#[link(name = "webkit2gtk-4.1")]
unsafe extern "C" {
    fn webkit_settings_get_all_features() -> *mut c_void;
    fn webkit_feature_list_get_length(list: *mut c_void) -> usize;
    fn webkit_feature_list_get(list: *mut c_void, index: usize) -> *mut c_void;
    fn webkit_feature_list_unref(list: *mut c_void);
    fn webkit_feature_get_identifier(feature: *mut c_void) -> *const c_char;
    fn webkit_settings_set_feature_enabled(
        settings: *mut c_void,
        feature: *mut c_void,
        enabled: c_int,
    );
}

/// Let `webview`, just made, draw as often as its screen does. (WebKit doesn't
/// heed it from a page already loaded.)
pub fn unlock<R: Runtime>(webview: &tauri::Webview<R>) {
    let _ = webview.with_webview(|webview| {
        if let Some(settings) = webview.inner().settings() {
            disable_cap(&settings);
        }
    });
}

fn disable_cap(settings: &Settings) {
    let settings: *mut webkit2gtk::ffi::WebKitSettings = settings.to_glib_none().0;
    // SAFETY: `settings` is live for the call; the list is ours until the
    // unref, and its features live as long as it does.
    unsafe {
        let list = webkit_settings_get_all_features();
        if list.is_null() {
            return;
        }
        for i in 0..webkit_feature_list_get_length(list) {
            let feature = webkit_feature_list_get(list, i);
            if CStr::from_ptr(webkit_feature_get_identifier(feature)) == FEATURE {
                webkit_settings_set_feature_enabled(settings.cast(), feature, 0);
            }
        }
        webkit_feature_list_unref(list);
    }
}

/// libdrm's `drmVBlank`, as it is asked.
#[repr(C)]
pub struct VBlank {
    kind: u32,
    sequence: u32,
    signal: c_ulong,
}

/// The start of libdrm's `drmModeRes`.
#[repr(C)]
struct Resources {
    count_fbs: c_int,
    fbs: *const u32,
    count_crtcs: c_int,
    crtcs: *const u32,
}

/// The start of libdrm's `drmModeCrtc`, down to its mode's refresh rate.
#[repr(C)]
struct Crtc {
    ids: [u32; 2],
    place: [u32; 4],
    mode_valid: c_int,
    /// In kHz.
    clock: u32,
    /// Display, sync start, sync end, total, skew.
    horizontal: [u16; 5],
    /// Display, sync start, sync end, total, scan.
    vertical: [u16; 5],
}

/// The next function called `name` after this program's own.
fn next(name: &CStr) -> Option<*mut c_void> {
    // SAFETY: a lookup by a C string.
    let found = unsafe { libc::dlsym(libc::RTLD_NEXT, name.as_ptr()) };
    (!found.is_null()).then_some(found)
}

/// Which of the card's screens `kind` asks about.
fn crtc_index(kind: u32) -> usize {
    const SECONDARY: u32 = 0x2000_0000;
    const HIGH: u32 = 0x3e;
    if kind & SECONDARY != 0 {
        1
    } else {
        ((kind & HIGH) >> 1) as usize
    }
}

/// One frame of a mode of `clock` kHz and these totals; none if it isn't one.
fn frame(clock: u32, horizontal: u16, vertical: u16) -> Option<Duration> {
    let pixels = u64::from(horizontal) * u64::from(vertical);
    let nanos = (pixels * 1_000_000).checked_div(u64::from(clock))?;
    // 10 to 1000 Hz: anything else isn't a screen's.
    (1_000_000..=100_000_000)
        .contains(&nanos)
        .then(|| Duration::from_nanos(nanos))
}

/// How long the screen `index` of the card open as `fd` shows a frame.
fn screen_frame(fd: c_int, index: usize) -> Option<Duration> {
    type GetResources = unsafe extern "C" fn(c_int) -> *mut Resources;
    type GetCrtc = unsafe extern "C" fn(c_int, u32) -> *mut Crtc;
    type Free = unsafe extern "C" fn(*mut c_void);
    // SAFETY: libdrm's own functions by their own types; what they return is
    // checked for null, read within its counts and freed once.
    unsafe {
        let get_resources: GetResources = std::mem::transmute(next(c"drmModeGetResources")?);
        let free_resources: Free = std::mem::transmute(next(c"drmModeFreeResources")?);
        let get_crtc: GetCrtc = std::mem::transmute(next(c"drmModeGetCrtc")?);
        let free_crtc: Free = std::mem::transmute(next(c"drmModeFreeCrtc")?);
        let resources = get_resources(fd);
        if resources.is_null() {
            return None;
        }
        let count = usize::try_from((*resources).count_crtcs).unwrap_or(0);
        let id = (index < count).then(|| *(*resources).crtcs.add(index));
        free_resources(resources.cast());
        let crtc = get_crtc(fd, id?);
        if crtc.is_null() {
            return None;
        }
        let found = ((*crtc).mode_valid != 0)
            .then(|| frame((*crtc).clock, (*crtc).horizontal[3], (*crtc).vertical[3]))
            .flatten();
        free_crtc(crtc.cast());
        found
    }
}

/// When the next frame is due, one `frame` after the last (`due`), without
/// catching up on any missed.
fn next_due(due: Option<Instant>, now: Instant, frame: Duration) -> Instant {
    due.map(|due| due + frame)
        .filter(|&next| next > now && next <= now + frame)
        .unwrap_or(now + frame)
}

/// libdrm's `drmWaitVBlank`, timed by a clock where the driver hasn't got it.
///
/// # Safety
/// As libdrm's: `fd` is an open card and `vblank` a `drmVBlank`.
pub unsafe fn wait_vblank(fd: c_int, vblank: *mut VBlank) -> c_int {
    type Wait = unsafe extern "C" fn(c_int, *mut VBlank) -> c_int;
    thread_local! {
        static DUE: Cell<Option<Instant>> = const { Cell::new(None) };
        /// The screen's frame, and when it was read: its mode may change.
        static FRAME: Cell<Option<(Duration, Instant)>> = const { Cell::new(None) };
    }
    let Some(real) = next(c"drmWaitVBlank") else {
        return -1;
    };
    // SAFETY: the caller's arguments, to the function they were meant for;
    // `vblank` is read before the driver may write its reply over it.
    let (kind, sequence, answer) = unsafe {
        let (kind, sequence) = ((*vblank).kind, (*vblank).sequence);
        let real: Wait = std::mem::transmute(real);
        (kind, sequence, real(fd, vblank))
    };
    if answer == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EOPNOTSUPP) {
        return answer;
    }
    // None to wait for: WebKit is only asking whether this works.
    if sequence == 0 {
        return 0;
    }
    let now = Instant::now();
    let frame = match FRAME.get() {
        Some((frame, read)) if now - read < Duration::from_secs(1) => frame,
        _ => {
            // 60 Hz while the screen is off.
            let frame =
                screen_frame(fd, crtc_index(kind)).unwrap_or(Duration::from_nanos(16_666_667));
            FRAME.set(Some((frame, now)));
            frame
        }
    };
    let due = next_due(DUE.get(), now, frame);
    DUE.set(Some(due));
    std::thread::sleep(due - now);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mode_gives_its_exact_frame() {
        // 1080p60: 148.5 MHz over 2200 × 1125.
        assert_eq!(
            frame(148_500, 2200, 1125),
            Some(Duration::from_nanos(16_666_666))
        );
        assert_eq!(frame(0, 2200, 1125), None);
        assert_eq!(frame(148_500, 0, 0), None);
    }

    #[test]
    fn the_screen_asked_about_is_read_from_the_request() {
        assert_eq!(crtc_index(1), 0);
        assert_eq!(crtc_index(0x2000_0001), 1);
        assert_eq!(crtc_index(1 | (3 << 1)), 3);
    }

    #[test]
    fn frames_keep_their_beat_and_missed_ones_are_dropped() {
        let (start, frame) = (Instant::now(), Duration::from_millis(4));
        let ms = |n| start + Duration::from_millis(n);
        assert_eq!(next_due(None, start, frame), ms(4));
        // Woken 1 ms late: the next is still on the beat.
        assert_eq!(next_due(Some(ms(4)), ms(5), frame), ms(8));
        assert_eq!(next_due(Some(ms(4)), ms(50), frame), ms(54));
    }
}
