//! macOS: a page's full screen (a video's full-screen button) fades in over the
//! desktop it's on, rather than moving to a Space of its own.
//!
//! WebKit shows a full-screen page in a window of its own and has AppKit give
//! that window a Space: over half a second each way, with the video resized
//! partway through. Here the window covers the screen where it is.
//!
//! Each way is one fade between two finished pictures. WebKit shows its working
//! meanwhile: a grey panel where the page was, and the video at the wrong size.
//! So the last picture stays up over that until the next is drawn: the tab's on
//! the way in, the full-screen page's on the way out.
//!
//! WebKit asks for the Space with `enterFullScreenMode:` on its window and waits for
//! `windowDidEnterFullScreen:`; its window class gets its own version of that method
//! and its counterpart. The names are private: if any is gone, or Orchid's window
//! is itself in a full-screen Space, the page goes full screen the usual way.

use std::cell::RefCell;
use std::ffi::{CStr, c_char, c_void};
use std::rc::Rc;
use std::sync::{Once, OnceLock};
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{Message, msg_send, sel};

use crate::macos::{Point, Rect, Size};

const SHOWN: f64 = 1.0;
/// Too faint to see, but WebKit draws the page: it wouldn't at nothing.
const UNSEEN: f64 = 0.02;
/// Seconds a fade takes, either way.
const FADE: f64 = 0.2;
/// Seconds for a new picture to reach the screen before its window moves.
const A_FRAME: f64 = 0.017;
/// How often a video's size is looked at while the page changes size, and how
/// long it's waited for: a page with none, or one that stays the size it was,
/// never gives one to settle.
const LOOK: f64 = 0.008;
const LOOKS: u32 = 30;
/// Looks with nothing changing size before the page counts as settled.
const STILL: u32 = 3;
/// Seconds the settled page has to draw before it's shown regardless.
const DRAW: f64 = 0.1;
/// How often, in seconds, a video with no picture is looked at again.
const LOOK_AGAIN: f64 = 0.016;
/// The longest either way waits for one, however busy the Mac is: a flash then
/// is better than a full screen that won't come or go.
const WAIT_IN: Duration = Duration::from_millis(250);
const WAIT_OUT: Duration = Duration::from_millis(350);
/// Looks in a row with a picture before it's there to stay.
const STAYS: u32 = 3;
/// Of 255, the brightest a video with no picture is: under a dark scene's noise.
const BLACK: f64 = 3.0;

/// NSApplicationPresentationAutoHideDock | …AutoHideMenuBar.
const HIDE_BARS: usize = 1 | 1 << 2;
/// NSWindowStyleMaskFullScreen.
const IN_A_SPACE: usize = 1 << 14;
/// NSPopUpMenuWindowLevel: over the app's own windows.
const ABOVE: isize = 101;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGImageGetWidth(image: *const AnyObject) -> usize;
    fn CGImageCreateWithImageInRect(image: *const AnyObject, area: Rect) -> *mut AnyObject;
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits: usize,
        row: usize,
        space: *mut c_void,
        info: u32,
    ) -> *mut c_void;
    fn CGContextSetInterpolationQuality(context: *mut c_void, quality: i32);
    fn CGContextDrawImage(context: *mut c_void, area: Rect, image: *const AnyObject);
    fn CGContextRelease(context: *mut c_void);
}

/// The page now full screen over the desktop.
struct Shown {
    window: Retained<AnyObject>,
    /// Black behind it, beside the camera housing. On the way out it goes in
    /// front, holding the page's last picture.
    backdrop: Retained<AnyObject>,
    /// The tab's last picture, over WebKit's panel.
    tab: Option<Retained<AnyObject>>,
    leaving: bool,
    /// What the window and the app go back to.
    style: usize,
    options: usize,
}

thread_local! {
    static SHOWING: RefCell<Option<Shown>> = const { RefCell::new(None) };
    /// `Shown::tab`, before there's a `Shown`.
    static TAB: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

type Start = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut c_void);
/// WebKit's own way of putting its panel in the tab.
static START: OnceLock<Start> = OnceLock::new();

/// Give WebKit's full-screen window its own way in and out. On the main
/// thread, once a web view exists.
pub fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let (Some(window), Some(controller)) = (
            AnyClass::get(c"WebCoreFullScreenWindow"),
            AnyClass::get(c"WKFullScreenWindowController"),
        ) else {
            return;
        };
        let known = [
            sel!(windowDidEnterFullScreen:),
            sel!(windowDidExitFullScreen:),
            sel!(webViewPlaceholder),
        ];
        if !known.iter().all(|s| controller.responds_to(*s))
            || !window.responds_to(sel!(enterFullScreenMode:))
            || !window.responds_to(sel!(exitFullScreenMode:))
        {
            return;
        }
        type Action = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);
        type Plain = unsafe extern "C-unwind" fn(&AnyObject, Sel);
        // SAFETY: each function has the signature its type string gives. The way
        // in goes last, so it's only there if the ways out are.
        unsafe {
            let add = |name: Sel, imp: Imp, types: &CStr| {
                objc2::ffi::class_addMethod(
                    std::ptr::from_ref(window).cast_mut(),
                    name,
                    imp,
                    types.as_ptr(),
                )
                .as_bool()
            };
            let action = |f: Action| std::mem::transmute::<Action, Imp>(f);
            let plain = |f: Plain| std::mem::transmute::<Plain, Imp>(f);
            let _ = add(sel!(orderOut:), action(order_out), c"v@:@")
                && add(sel!(close), plain(close), c"v@:")
                && add(sel!(exitFullScreenMode:), action(exit), c"v@:@")
                && add(sel!(enterFullScreenMode:), action(enter), c"v@:@")
                && keep_tabs(controller);
        }
    });
}

/// Have `start` run where WebKit puts its panel in the tab.
unsafe fn keep_tabs(controller: &AnyClass) -> bool {
    let name = sel!(_continueEnteringFullscreenAfterPostingNotification:);
    let Some(method) = controller.instance_method(name) else {
        return false;
    };
    // One pointer (WebKit's completion handler), nothing back.
    let types = unsafe { CStr::from_ptr(objc2::ffi::method_getTypeEncoding(method)) };
    if types != c"v24@0:8^v16" {
        return false;
    }
    // SAFETY: the signature was just checked.
    unsafe {
        START.get_or_init(|| std::mem::transmute::<Imp, Start>(method.implementation()));
        method.set_implementation(std::mem::transmute::<Start, Imp>(start));
    }
    true
}

unsafe extern "C-unwind" fn start(controller: &AnyObject, name: Sel, handler: *mut c_void) {
    let Some(webkit) = START.get() else { return };
    // SAFETY: WebKit's own arguments, on the main thread.
    unsafe {
        webkit(controller, name, handler);
        let panel: Option<Retained<AnyObject>> = msg_send![controller, webViewPlaceholder];
        // The panel is in the tab, but not on screen till this call is over.
        TAB.set(panel.and_then(|panel| {
            // WebKit puts the panel's grey as far off the tab's corner as the tab
            // is off its window's: it would show as a pale edge beside the tab.
            if panel.class().responds_to(sel!(setClipsToBounds:)) {
                let _: () = msg_send![&*panel, setClipsToBounds: true];
            }
            let host: Option<Retained<AnyObject>> = msg_send![&*panel, window];
            keep_tab(&*host?, &panel)
        }));
    }
}

unsafe extern "C-unwind" fn enter(window: &AnyObject, _: Sel, sender: *mut AnyObject) {
    // SAFETY: WebKit calls this on the main thread with its live window.
    unsafe {
        let until = Instant::now() + WAIT_IN;
        put_back();
        let Some(shown) = cover(window) else {
            uncover(&TAB.take());
            let _: () = msg_send![super(window, parent(window)), enterFullScreenMode: sender];
            return;
        };
        let controller: Option<Retained<AnyObject>> = msg_send![window, windowController];
        let backdrop = shown.backdrop.clone();
        SHOWING.set(Some(shown));
        let mut frame: Rect = msg_send![window, frame];
        let screen: Rect = msg_send![&*backdrop, frame];
        frame.origin = screen.origin;
        let _: () = msg_send![window, setAlphaValue: UNSEEN];
        let _: () = msg_send![&*backdrop, orderFront: std::ptr::null::<AnyObject>()];
        let _: () = msg_send![window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        // From the screen's bottom up to the camera housing: AppKit nudges a
        // plain window as it comes forward.
        let _: () = msg_send![window, setFrame: frame, display: true];
        let window = window.retain();
        // WebKit is still inside the call that asked for this.
        later(0.0, move || {
            if is_showing(&window)
                && let Some(controller) = controller
            {
                let _: () = msg_send![&*controller, windowDidEnterFullScreen: &*window];
                let page = web_view_in(&window);
                settle_videos(page.clone(), 0, None, move || {
                    when_playing(page, until, 1, 0, move || reveal(&window));
                });
            }
        });
    }
}

/// Fade the full-screen page in, unless it's gone or going.
fn reveal(window: &AnyObject) {
    let Some((backdrop, tab)) = SHOWING.with_borrow(|s| {
        s.as_ref()
            .filter(|s| std::ptr::eq(&raw const *s.window, window) && !s.leaving)
            .map(|s| (s.backdrop.clone(), s.tab.clone()))
    }) else {
        return;
    };
    fade(&[&backdrop, window], SHOWN, FADE, move || uncover(&tab));
}

unsafe extern "C-unwind" fn exit(window: &AnyObject, _: Sel, sender: *mut AnyObject) {
    // SAFETY: as in `enter`.
    unsafe {
        if !is_showing(window) {
            let _: () = msg_send![super(window, parent(window)), exitFullScreenMode: sender];
            return;
        }
        let Some(backdrop) = SHOWING.with_borrow_mut(|s| {
            s.as_mut().map(|s| {
                s.leaving = true;
                s.backdrop.clone()
            })
        }) else {
            return;
        };
        let controller: Option<Retained<AnyObject>> = msg_send![window, windowController];
        let page = web_view_in(window);
        // A black scene has no picture to wait for in the tab.
        let black = page.as_ref().and_then(|page| a_video_is_blank(page));
        let mut until = Instant::now();
        if black != Some(true) {
            until += WAIT_OUT;
        }
        // Without a picture the backdrop is black: a dip, but nothing half done.
        if let Some(picture) = picture_of(window) {
            let mut area: Rect = msg_send![window, frame];
            let screen: Rect = msg_send![&*backdrop, frame];
            area.origin.x -= screen.origin.x;
            area.origin.y -= screen.origin.y;
            let view: Option<Retained<AnyObject>> = msg_send![&*backdrop, contentView];
            if let Some(view) = view {
                let _: () = msg_send![&*view, setWantsLayer: true];
                show(&picture, &view, area);
            }
        }
        // Left before it was shown: there's nothing to fade.
        let alpha: f64 = msg_send![window, alphaValue];
        let _: () = msg_send![&*backdrop, setAlphaValue: alpha];
        let window = window.retain();
        later(A_FRAME, move || {
            // Its tab may have closed meanwhile.
            if !is_showing(&window) {
                return;
            }
            let _: () = msg_send![&*backdrop, setLevel: ABOVE];
            let _: () = msg_send![&*backdrop, orderFront: std::ptr::null::<AnyObject>()];
            // Kept past `put_back`, which WebKit's `orderOut:` leads to.
            let _: () = msg_send![&*backdrop, setIgnoresMouseEvents: true];
            let shown = SHOWING.take();
            draw_when_covered(page.as_deref(), true);
            if let Some(controller) = &controller {
                let _: () = msg_send![&**controller, windowDidExitFullScreen: &*window];
            }
            // Behind the picture, and before the page can go full screen again.
            if let Some(shown) = shown {
                restore(&shown);
            }
            settle_videos(page.clone(), 0, None, move || {
                when_playing(page.clone(), until, STAYS, 0, move || {
                    let gone = backdrop.clone();
                    fade(&[&backdrop], 0.0, FADE, move || {
                        draw_when_covered(page.as_deref(), false);
                        let _: () = msg_send![&*gone, orderOut: std::ptr::null::<AnyObject>()];
                    });
                });
            });
        });
    }
}

/// WebKit takes the window away without a way out when its tab closes.
unsafe extern "C-unwind" fn order_out(window: &AnyObject, _: Sel, sender: *mut AnyObject) {
    // SAFETY: as in `enter`.
    unsafe {
        if is_showing(window) {
            put_back();
        }
        let _: () = msg_send![super(window, parent(window)), orderOut: sender];
    }
}

unsafe extern "C-unwind" fn close(window: &AnyObject, _: Sel) {
    // SAFETY: as in `enter`.
    unsafe {
        if is_showing(window) {
            put_back();
        }
        let _: () = msg_send![super(window, parent(window)), close];
    }
}

fn parent(window: &AnyObject) -> &'static AnyClass {
    AnyClass::get(c"WebCoreFullScreenWindow")
        .and_then(AnyClass::superclass)
        .unwrap_or_else(|| window.class())
}

fn is_showing(window: &AnyObject) -> bool {
    SHOWING.with_borrow(|s| {
        s.as_ref()
            .is_some_and(|s| std::ptr::eq(&raw const *s.window, window))
    })
}

/// Take the backdrop away and give the bars back, at once.
fn put_back() {
    if let Some(shown) = SHOWING.take() {
        restore(&shown);
        // SAFETY: a live NSWindow, on the main thread.
        let _: () = unsafe { msg_send![&*shown.backdrop, orderOut: std::ptr::null::<AnyObject>()] };
    }
}

fn restore(shown: &Shown) {
    uncover(&shown.tab);
    // SAFETY: live objects, on the main thread.
    unsafe {
        let _: () = msg_send![&*shown.window, setStyleMask: shown.style];
        if let Some(app) = app() {
            let _: () = msg_send![&*app, setPresentationOptions: shown.options];
        }
    }
}

fn uncover(tab: &Option<Retained<AnyObject>>) {
    if let Some(tab) = tab {
        // SAFETY: a live CALayer, on the main thread.
        let _: () = unsafe { msg_send![&**tab, removeFromSuperlayer] };
    }
}

fn app() -> Option<Retained<AnyObject>> {
    let class = AnyClass::get(c"NSApplication")?;
    // SAFETY: standard, on the main thread.
    unsafe { msg_send![class, sharedApplication] }
}

/// Make `window` plain and the bars hidden, with black ready behind it. None
/// if the page's own window is in a full-screen Space.
unsafe fn cover(window: &AnyObject) -> Option<Shown> {
    unsafe {
        let controller: Option<Retained<AnyObject>> = msg_send![window, windowController];
        let placeholder: Option<Retained<AnyObject>> = msg_send![&*controller?, webViewPlaceholder];
        let placeholder = placeholder?;
        let host: Option<Retained<AnyObject>> = msg_send![&*placeholder, window];
        let host = host?;
        let host_style: usize = msg_send![&*host, styleMask];
        if host_style & IN_A_SPACE != 0 {
            return None;
        }
        let screen: Option<Retained<AnyObject>> = msg_send![window, screen];
        let area: Rect = msg_send![&*screen?, frame];
        let app = app()?;
        let backdrop: Allocated<AnyObject> = msg_send![AnyClass::get(c"NSWindow")?, alloc];
        // Borderless, NSBackingStoreBuffered.
        let backdrop: Option<Retained<AnyObject>> = msg_send![
            backdrop,
            initWithContentRect: area,
            styleMask: 0usize,
            backing: 2usize,
            defer: false
        ];
        let backdrop = backdrop?;
        let black: Option<Retained<AnyObject>> = msg_send![AnyClass::get(c"NSColor")?, blackColor];
        let _: () = msg_send![&*backdrop, setReleasedWhenClosed: false];
        let _: () = msg_send![&*backdrop, setBackgroundColor: &*black?];
        let _: () = msg_send![&*backdrop, setHasShadow: false];
        let _: () = msg_send![&*backdrop, setAlphaValue: UNSEEN];
        // NSWindowAnimationBehaviorNone; …CollectionBehaviorTransient | …IgnoresCycle.
        let _: () = msg_send![&*backdrop, setAnimationBehavior: 2isize];
        let _: () = msg_send![&*backdrop, setCollectionBehavior: 1usize << 3 | 1usize << 6];

        let options: usize = msg_send![&*app, presentationOptions];
        let _: () = msg_send![&*app, setPresentationOptions: options | HIDE_BARS];
        // No title bar over the page's top, and square corners.
        let style: usize = msg_send![window, styleMask];
        let _: () = msg_send![window, setStyleMask: 0usize];
        Some(Shown {
            window: window.retain(),
            backdrop,
            tab: TAB.take(),
            leaving: false,
            style,
            options,
        })
    }
}

/// What `window` has on screen now, its video too (which the public ways leave
/// black). It's how WebKit takes its own pictures of a page; ~2 ms.
unsafe fn picture_of(window: &AnyObject) -> Option<Retained<AnyObject>> {
    type Connection = unsafe extern "C" fn() -> i32;
    type Capture = unsafe extern "C" fn(i32, *const u32, i32, u32) -> *mut AnyObject;
    unsafe extern "C" {
        fn dlsym(library: *mut c_void, name: *const c_char) -> *mut c_void;
    }
    /// RTLD_DEFAULT.
    const LOADED: *mut c_void = -2isize as *mut c_void;
    /// Ignore the global clip shape, at the screen's own resolution.
    const OPTIONS: u32 = 1 << 11 | 1 << 8;
    unsafe {
        let connection = dlsym(LOADED, c"CGSMainConnectionID".as_ptr());
        let capture = dlsym(LOADED, c"CGSHWCaptureWindowList".as_ptr());
        if connection.is_null() || capture.is_null() {
            return None;
        }
        let connection = std::mem::transmute::<*mut c_void, Connection>(connection);
        let capture = std::mem::transmute::<*mut c_void, Capture>(capture);
        let number: isize = msg_send![window, windowNumber];
        let number = u32::try_from(number).ok()?;
        // A CFArray of CGImages, ours to release.
        let pictures = Retained::from_raw(capture(connection(), &raw const number, 1, OPTIONS))?;
        msg_send![&*pictures, firstObject]
    }
}

/// Put `picture` in `view`, over all else there.
unsafe fn show(picture: &AnyObject, view: &AnyObject, area: Rect) -> Option<Retained<AnyObject>> {
    unsafe {
        let inside: Option<Retained<AnyObject>> = msg_send![view, layer];
        let layer: Option<Retained<AnyObject>> = msg_send![AnyClass::get(c"CALayer")?, layer];
        let layer = layer?;
        let _: () = msg_send![&*layer, setFrame: area];
        let _: () = msg_send![&*layer, setContents: picture];
        let _: () = msg_send![&*layer, setZPosition: 1000.0f64];
        let _: () = msg_send![&*inside?, addSublayer: &*layer];
        Some(layer)
    }
}

/// Keep what the tab shows over `panel`, WebKit's stand-in for the page.
unsafe fn keep_tab(host: &AnyObject, panel: &AnyObject) -> Option<Retained<AnyObject>> {
    unsafe {
        let picture = picture_of(host)?;
        let frame: Rect = msg_send![host, frame];
        let bounds: Rect = msg_send![panel, bounds];
        let area: Rect =
            msg_send![panel, convertRect: bounds, toView: std::ptr::null::<AnyObject>()];
        let part = part_of(&picture, frame, area)?;
        show(&part, panel, bounds)
    }
}

/// The part of a window's `picture` at `area`. The window is at `frame`.
unsafe fn part_of(picture: &AnyObject, frame: Rect, area: Rect) -> Option<Retained<AnyObject>> {
    unsafe {
        let scale = CGImageGetWidth(picture) as f64 / frame.size.width;
        // Pictures are measured from the top, windows from the bottom.
        let part = Rect {
            origin: Point {
                x: area.origin.x * scale,
                y: (frame.size.height - area.origin.y - area.size.height) * scale,
            },
            size: Size {
                width: area.size.width * scale,
                height: area.size.height * scale,
            },
        };
        Retained::from_raw(CGImageCreateWithImageInRect(picture, part))
    }
}

/// The web view `window` shows, wherever WebKit has put it.
unsafe fn web_view_in(window: &AnyObject) -> Option<Retained<AnyObject>> {
    unsafe fn find(view: &AnyObject, class: &AnyClass) -> Option<Retained<AnyObject>> {
        unsafe {
            let is: Bool = msg_send![view, isKindOfClass: class];
            if is.as_bool() {
                return Some(view.retain());
            }
            let inside: Retained<AnyObject> = msg_send![view, subviews];
            let count: usize = msg_send![&*inside, count];
            (0..count).find_map(|i| {
                let view: Retained<AnyObject> = msg_send![&*inside, objectAtIndex: i];
                find(&view, class)
            })
        }
    }
    unsafe {
        let content: Option<Retained<AnyObject>> = msg_send![window, contentView];
        find(&*content?, AnyClass::get(c"WKWebView")?)
    }
}

/// WebKit scales a video to its new size, and only 0.35 s later gives it that
/// size. The video itself can have changed by then, so it's scaled twice and shows
/// far too small. Have WebKit give it the size as soon as the page is laid
/// out, then run `done` once that's drawn.
fn settle_videos(
    page: Option<Retained<AnyObject>>,
    looks: u32,
    settled: Option<u32>,
    done: impl FnOnce() + 'static,
) {
    let now = page.as_ref().map_or(Videos::None, |page| {
        // SAFETY: a live WKWebView, on the main thread.
        unsafe {
            let layer: Option<Retained<AnyObject>> = msg_send![&**page, layer];
            layer.map_or(Videos::None, |layer| settle_in(&layer))
        }
    });
    let settled = match now {
        Videos::Settled => Some(looks),
        Videos::None => settled.or(Some(0)),
        Videos::Same => settled,
    };
    if looks >= LOOKS || settled.is_some_and(|at| looks >= at + STILL) {
        return when_drawn(page.as_deref(), done);
    }
    later(LOOK, move || settle_videos(page, looks + 1, settled, done));
}

/// Run `done` once what `page` looks like now is on screen.
fn when_drawn(page: Option<&AnyObject>, done: impl FnOnce() + 'static) {
    let done = Rc::new(RefCell::new(Some(done)));
    let run = move || {
        let done = done.take();
        if let Some(done) = done {
            done();
        }
    };
    if let Some(page) = page
        && page
            .class()
            .responds_to(sel!(_doAfterNextPresentationUpdate:))
    {
        let drawn = RcBlock::new(run.clone());
        // SAFETY: a live WKWebView, on the main thread; WebKit copies the block.
        let _: () = unsafe { msg_send![page, _doAfterNextPresentationUpdate: &*drawn] };
        later(DRAW, run);
    } else {
        later(DRAW, run);
    }
}

/// Whether `page` draws, and plays, with its window covered. WebKit stops both
/// under the backdrop, and the tab's picture would never come.
fn draw_when_covered(page: Option<&AnyObject>, draw: bool) {
    let setting = sel!(_setWindowOcclusionDetectionEnabled:);
    if let Some(page) = page
        && page.class().responds_to(setting)
    {
        // SAFETY: a live WKWebView, on the main thread.
        let _: () = unsafe { msg_send![page, _setWindowOcclusionDetectionEnabled: !draw] };
    }
}

/// Run `done` once every video in `page` has had a picture for `stays` looks in
/// a row, or by `until`. One that's changed windows can be black till its
/// next frame, and WebKit pauses a silent one a moment after it's back.
fn when_playing(
    page: Option<Retained<AnyObject>>,
    until: Instant,
    stays: u32,
    seen: u32,
    done: impl FnOnce() + 'static,
) {
    // SAFETY: a live WKWebView, on the main thread.
    let blank = page
        .as_ref()
        .and_then(|page| unsafe { a_video_is_blank(page) });
    let seen = if blank == Some(true) { 0 } else { seen + 1 };
    // Nothing to wait for without a video.
    if blank.is_none() || seen >= stays || Instant::now() >= until {
        return done();
    }
    later(LOOK_AGAIN, move || {
        when_playing(page, until, stays, seen, done);
    });
}

/// None if no video in `page` is on screen.
unsafe fn a_video_is_blank(page: &AnyObject) -> Option<bool> {
    unsafe {
        let mut videos = Vec::new();
        let layer: Option<Retained<AnyObject>> = msg_send![page, layer];
        find_videos(&*layer?, &mut videos);
        if videos.is_empty() {
            return None;
        }
        let window: Option<Retained<AnyObject>> = msg_send![page, window];
        let window = window?;
        let frame: Rect = msg_send![&*window, frame];
        // A window's picture is as faint as it is.
        let alpha: f64 = msg_send![&*window, alphaValue];
        let black = (BLACK * alpha) as u8;
        let picture = picture_of(&window)?;
        let mut blank = None;
        for video in &videos {
            let bounds: Rect = msg_send![&**video, bounds];
            let area: Rect =
                msg_send![&**video, convertRect: bounds, toLayer: std::ptr::null::<AnyObject>()];
            // One scrolled out of sight has no part in the picture.
            if let Some(part) = part_of(&picture, frame, area) {
                blank = Some(blank == Some(true) || is_blank(&part, black)?);
            }
        }
        blank
    }
}

unsafe fn find_videos(layer: &AnyObject, found: &mut Vec<Retained<AnyObject>>) {
    if layer.class().name() == c"WebAVPlayerLayer" {
        found.push(layer.retain());
    }
    unsafe {
        let inside: Option<Retained<AnyObject>> = msg_send![layer, sublayers];
        let Some(inside) = inside else { return };
        let count: usize = msg_send![&*inside, count];
        for i in 0..count {
            let layer: Retained<AnyObject> = msg_send![&*inside, objectAtIndex: i];
            find_videos(&layer, found);
        }
    }
}

/// Whether nothing in `picture` is brighter than `black`, going by a few points of it.
unsafe fn is_blank(picture: &AnyObject, black: u8) -> Option<bool> {
    const ACROSS: usize = 32;
    const DOWN: usize = 18;
    /// kCGImageAlphaPremultipliedLast.
    const RGBA: u32 = 1;
    let mut points = [0u8; ACROSS * DOWN * 4];
    let area = Rect {
        origin: Point { x: 0.0, y: 0.0 },
        size: Size {
            width: ACROSS as f64,
            height: DOWN as f64,
        },
    };
    // SAFETY: the context is as big as `points`, and gone before it.
    unsafe {
        let colours = CGColorSpaceCreateDeviceRGB();
        let context = CGBitmapContextCreate(
            points.as_mut_ptr().cast(),
            ACROSS,
            DOWN,
            8,
            ACROSS * 4,
            colours,
            RGBA,
        );
        CGColorSpaceRelease(colours);
        if context.is_null() {
            return None;
        }
        // kCGInterpolationNone.
        CGContextSetInterpolationQuality(context, 1);
        CGContextDrawImage(context, area, picture);
        CGContextRelease(context);
    }
    Some(
        points
            .as_chunks::<4>()
            .0
            .iter()
            .all(|point| point[..3].iter().all(|c| *c <= black)),
    )
}

#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Videos {
    None,
    /// None was being scaled.
    Same,
    Settled,
}

/// Settle the videos in `layer` that are being scaled to a new size.
unsafe fn settle_in(layer: &AnyObject) -> Videos {
    unsafe {
        let mut found = Videos::None;
        let settle = sel!(resolveBounds);
        if layer.class().name() == c"WebAVPlayerLayer" && layer.class().responds_to(settle) {
            found = Videos::Same;
            let video: Option<Retained<AnyObject>> = msg_send![layer, videoSublayer];
            if let Some(video) = video {
                let bounds: Rect = msg_send![&*video, bounds];
                let shown: Rect = msg_send![&*video, frame];
                if (bounds.size.width - shown.size.width).abs() > 0.5
                    || (bounds.size.height - shown.size.height).abs() > 0.5
                {
                    let _: () = msg_send![layer, resolveBounds];
                    found = Videos::Settled;
                }
            }
        }
        let inside: Option<Retained<AnyObject>> = msg_send![layer, sublayers];
        if let Some(inside) = inside {
            let count: usize = msg_send![&*inside, count];
            for i in 0..count {
                let layer: Retained<AnyObject> = msg_send![&*inside, objectAtIndex: i];
                let more = settle_in(&layer);
                if more > found {
                    found = more;
                }
            }
        }
        found
    }
}

fn fade(windows: &[&AnyObject], to: f64, seconds: f64, done: impl Fn() + 'static) {
    let Some(context) = AnyClass::get(c"NSAnimationContext") else {
        return done();
    };
    let done = RcBlock::new(done);
    // SAFETY: standard AppKit animation of live windows, on the main thread.
    unsafe {
        let _: () = msg_send![context, beginGrouping];
        let current: Retained<AnyObject> = msg_send![context, currentContext];
        let _: () = msg_send![&*current, setDuration: seconds];
        let _: () = msg_send![&*current, setCompletionHandler: &*done];
        for window in windows {
            let animator: Retained<AnyObject> = msg_send![*window, animator];
            let _: () = msg_send![&*animator, setAlphaValue: to];
        }
        let _: () = msg_send![context, endGrouping];
    }
}

/// Run `work` on the main run loop, `seconds` from now.
fn later(seconds: f64, work: impl FnOnce() + 'static) {
    let work = RefCell::new(Some(work));
    let block = RcBlock::new(move |_timer: *mut AnyObject| {
        if let Some(work) = work.take() {
            work();
        }
    });
    if let Some(timer) = AnyClass::get(c"NSTimer") {
        // SAFETY: standard; the run loop keeps the timer and its block.
        let _: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                timer,
                scheduledTimerWithTimeInterval: seconds,
                repeats: Bool::NO,
                block: &*block
            ]
        };
    }
}
