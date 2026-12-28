//! Two web views, as in Orchid: its page, and a website over part of it with a
//! hole. Each notes the presses it gets in its title. The events go through
//! `-[NSApplication sendEvent:]`, as the mouse's do: asking `hitTest:` alone
//! once passed while every real click went to the wrong one.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use tauri::webview::WebviewBuilder;
use tauri::{ActivationPolicy, AppHandle, LogicalPosition, LogicalSize, Webview, WebviewUrl, Wry};

use live_webviews::WebHole;
use macos::Point;

#[allow(dead_code)]
#[path = "../../app/src-tauri/src/web_hole.rs"]
mod web_hole;

/// What `web_hole.rs` takes from Orchid's own modules.
mod live_webviews {
    #[derive(Clone, Copy)]
    pub struct WebHole {
        pub x: f64,
        pub y: f64,
        pub width: f64,
        pub height: f64,
        pub radius: f64,
        pub shows: f64,
    }
}
mod macos {
    use objc2::encode::{Encode, Encoding, RefEncode};

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct Point {
        pub x: f64,
        pub y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct Size {
        pub width: f64,
        pub height: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct Rect {
        pub origin: Point,
        pub size: Size,
    }
    // SAFETY: laid out as CoreGraphics' own.
    unsafe impl Encode for Point {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl RefEncode for Point {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }
    unsafe impl Encode for Size {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl Encode for Rect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
    }
}

const WIDTH: f64 = 900.0;
const HEIGHT: f64 = 600.0;
/// The website's left edge: Orchid's page shows to the left of it.
const SITE_X: f64 = 200.0;
/// From the site's corner: x 300 to 700, y 80 to 480 in the window.
const HOLE: WebHole = WebHole {
    x: 100.0,
    y: 80.0,
    width: 400.0,
    height: 400.0,
    radius: 24.0,
    shows: 0.0,
};

// NSEventType
const LEFT_DOWN: usize = 1;
const LEFT_UP: usize = 2;
const RIGHT_DOWN: usize = 3;
const RIGHT_UP: usize = 4;
const LEFT_DRAGGED: usize = 6;

const PAGE: &str = r#"<!doctype html><body style="margin:0;height:100vh"><script>
let seen = [], held = false;
for (const type of ["pointerdown", "pointermove", "pointerup"])
  addEventListener(type, (e) => {
    const what = type.slice(7);
    // Moves count in a drag only, and as one: the real mouse can send some of
    // its own, and WebKit can join several.
    if (what === "move" && (!held || seen.at(-1) === "move")) return;
    if (what === "down" && e.button === 0) document.body.setPointerCapture(e.pointerId);
    held = what === "down" || (held && what === "move");
    seen.push(what);
    document.title = "ready " + seen.join(" ");
  });
addEventListener("contextmenu", (e) => e.preventDefault());
// Orchid's page is as wide as the window.
document.body.style.background = innerWidth === 900 ? "rgb(0, 0, 255)" : "rgb(255, 255, 255)";
document.title = "ready";
</script>"#;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGSMainConnectionID() -> i32;
    /// The window as the screen has it, web pages and video too.
    fn CGSHWCaptureWindowList(
        connection: i32,
        windows: *const u32,
        count: i32,
        options: u32,
    ) -> *mut AnyObject;
}

/// The buttons the test holds down, as `pressedMouseButtons` gives them.
static PRESSED: AtomicUsize = AtomicUsize::new(0);

/// WebKit asks AppKit which buttons are down, not the event: a real click
/// during the test would make its release a move.
fn use_own_buttons() {
    type Pressed = extern "C-unwind" fn(&AnyClass, Sel) -> usize;
    extern "C-unwind" fn pressed(_: &AnyClass, _: Sel) -> usize {
        PRESSED.load(Ordering::Relaxed)
    }
    // SAFETY: the method's own signature.
    unsafe {
        let imp = std::mem::transmute::<Pressed, Imp>(pressed);
        let class = std::ptr::from_ref(class!(NSEvent).metaclass()).cast_mut();
        objc2::ffi::class_replaceMethod(class, sel!(pressedMouseButtons), imp, c"Q@:".as_ptr());
    }
}

struct Rig {
    app: AppHandle,
    window: usize,
    page: Webview,
    site: Webview,
    seen: [String; 2],
    failed: bool,
}

impl Rig {
    /// Run `work` on the main thread and wait for it.
    fn on_main<T: Send + 'static>(&self, work: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = channel();
        self.app
            .run_on_main_thread(move || {
                let _ = tx.send(work());
            })
            .unwrap();
        rx.recv().unwrap()
    }

    fn title(&self, view: &Webview) -> String {
        let (tx, rx) = channel();
        view.with_webview(move |view| {
            // SAFETY: a live WKWebView, on the main thread.
            let title: Option<Retained<AnyObject>> =
                unsafe { msg_send![view.inner().cast::<AnyObject>(), title] };
            let title = title.map_or(String::new(), |title| unsafe {
                let text: *const std::ffi::c_char = msg_send![&*title, UTF8String];
                std::ffi::CStr::from_ptr(text)
                    .to_string_lossy()
                    .into_owned()
            });
            let _ = tx.send(title);
        })
        .unwrap();
        rx.recv().unwrap()
    }

    fn mouse(&self, kind: usize, x: f64, y: f64) {
        let window = self.window;
        let pressed = match kind {
            LEFT_DOWN | LEFT_DRAGGED => 1,
            RIGHT_DOWN => 2,
            _ => 0,
        };
        // SAFETY: a live window, on the main thread; the types are AppKit's.
        self.on_main(move || unsafe {
            PRESSED.store(pressed, Ordering::Relaxed);
            let number: isize = msg_send![window as *const AnyObject, windowNumber];
            let process: Retained<AnyObject> = msg_send![class!(NSProcessInfo), processInfo];
            let now: f64 = msg_send![&*process, systemUptime];
            let event: Retained<AnyObject> = msg_send![
                class!(NSEvent),
                mouseEventWithType: kind,
                location: Point { x, y: HEIGHT - y },
                modifierFlags: 0usize,
                timestamp: now,
                windowNumber: number,
                context: std::ptr::null::<AnyObject>(),
                eventNumber: 1isize,
                clickCount: 1isize,
                pressure: 1f32
            ];
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![&*app, sendEvent: &*event];
        });
        std::thread::sleep(Duration::from_millis(30));
    }

    /// What `act` sends must reach only the page (or only the site), as `wanted`.
    fn expect(&mut self, what: &str, to_page: bool, wanted: &str, act: impl FnOnce(&Self)) {
        act(self);
        let start = Instant::now();
        let (page, site) = loop {
            std::thread::sleep(Duration::from_millis(100));
            let now = [self.title(&self.page), self.title(&self.site)];
            let new: Vec<String> = (0..2)
                .map(|i| now[i][self.seen[i].len()..].trim().to_string())
                .collect();
            let right = if to_page { &new[0] } else { &new[1] };
            if right == wanted || start.elapsed() > Duration::from_secs(2) {
                self.seen = now;
                break (new[0].clone(), new[1].clone());
            }
        };
        let (right, wrong) = if to_page {
            (&page, &site)
        } else {
            (&site, &page)
        };
        let to = if to_page { "Orchid" } else { "the site" };
        if right == wanted && wrong.is_empty() {
            println!("✓ {what}: {to}");
        } else {
            println!("✗ {what}: should go to {to}. Orchid got [{page}], the site got [{site}]");
            self.failed = true;
        }
    }

    fn click(&mut self, what: &str, to_page: bool, x: f64, y: f64) {
        self.expect(what, to_page, "down up", |rig| {
            rig.mouse(LEFT_DOWN, x, y);
            rig.mouse(LEFT_UP, x, y);
        });
    }

    /// The colour (red, green, blue, 0 to 1) drawn at `x`, `y` in the window.
    fn pixel(&self, x: f64, y: f64) -> [f64; 3] {
        let window = self.window;
        // SAFETY: a live window of ours, on the main thread; the capture is an
        // array of CGImages, ours to release.
        self.on_main(move || unsafe {
            let number: isize = msg_send![window as *const AnyObject, windowNumber];
            let id = number as u32;
            let shots = CGSHWCaptureWindowList(CGSMainConnectionID(), &id, 1, 1 << 8);
            let shots = Retained::from_raw(shots).expect("the window can't be captured");
            let image: *const AnyObject = msg_send![&*shots, firstObject];
            let rep: *mut AnyObject = msg_send![class!(NSBitmapImageRep), alloc];
            type Init = unsafe extern "C-unwind" fn(
                *mut AnyObject,
                Sel,
                *const AnyObject,
            ) -> *mut AnyObject;
            let init: Init = std::mem::transmute(objc2::ffi::objc_msgSend as *const ());
            let rep = init(rep, sel!(initWithCGImage:), image);
            let rep = Retained::from_raw(rep).unwrap();
            let wide: isize = msg_send![&*rep, pixelsWide];
            let scale = wide as f64 / WIDTH;
            let color: Retained<AnyObject> =
                msg_send![&*rep, colorAtX: (x * scale) as isize, y: (y * scale) as isize];
            let red: f64 = msg_send![&*color, redComponent];
            let green: f64 = msg_send![&*color, greenComponent];
            let blue: f64 = msg_send![&*color, blueComponent];
            [red, green, blue]
        })
    }

    /// What's drawn at `x`, `y` is about `wanted` (the screen's colours are a little off).
    fn expect_color(&mut self, what: &str, wanted: [f64; 3], x: f64, y: f64) {
        let start = Instant::now();
        loop {
            let got = self.pixel(x, y);
            if (0..3).all(|i| (got[i] - wanted[i]).abs() < 0.2) {
                return println!("✓ {what}: {got:.2?}");
            }
            if start.elapsed() > Duration::from_secs(2) {
                println!("✗ {what}: should be about {wanted:.2?}, is {got:.2?}");
                self.failed = true;
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn view(&self, view: &Webview) -> usize {
        let (tx, rx) = channel();
        view.with_webview(move |view| {
            let _ = tx.send(view.inner() as usize);
        })
        .unwrap();
        rx.recv().unwrap()
    }

    /// Which view AppKit gives a file dragged over the site (asked as it asks
    /// itself: only the real mouse can drag one).
    fn expect_drop(&mut self, what: &str, page: bool, x: f64) {
        let window = self.window;
        let page_view = self.view(&self.page);
        let got = self.on_main(move || unsafe {
            let window = window as *const AnyObject;
            let content: Retained<AnyObject> = msg_send![window, contentView];
            let above: Retained<AnyObject> = msg_send![&*content, superview];
            let files: Retained<AnyObject> =
                msg_send![class!(NSString), stringWithUTF8String: c"public.file-url".as_ptr()];
            let types: Retained<AnyObject> = msg_send![class!(NSArray), arrayWithObject: &*files];
            let types: Retained<AnyObject> = msg_send![class!(NSSet), setWithArray: &*types];
            let mut at = Point { x, y: 300.0 };
            let hit: *const AnyObject =
                msg_send![&*above, _hitTest: &raw mut at, dragTypes: &*types];
            hit as usize
        });
        let ok = (got == page_view) == page;
        println!(
            "{} {what}: goes to {}",
            if ok { "✓" } else { "✗" },
            if got == page_view {
                "Orchid"
            } else {
                "the site"
            }
        );
        self.failed |= !ok;
    }

    fn cut(&self, holes: Vec<WebHole>) {
        web_hole::cut(&self.site, (WIDTH - SITE_X, HEIGHT), holes, false, 1.0);
        self.on_main(|| ());
    }

    fn run(&mut self) {
        let start = Instant::now();
        while [&self.page, &self.site].map(|v| self.title(v)) != ["ready", "ready"] {
            assert!(
                start.elapsed() < Duration::from_secs(20),
                "the pages didn't load"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        self.expect_drop("a file over the site, untouched", false, 500.0);
        web_hole::pass_drops(&self.site);
        self.expect_drop("a file over the site", true, 500.0);
        self.expect_drop("a file beside the site", true, 50.0);
        // First without: AppKit must have met the views before the hole comes.
        self.click("no hole, click on the site", false, 500.0, 300.0);
        self.cut(vec![HOLE]);
        self.expect(
            "drag from the hole to outside it",
            true,
            "down move up",
            |rig| {
                rig.mouse(LEFT_DOWN, 500.0, 100.0);
                for y in [90.0, 60.0, 30.0] {
                    rig.mouse(LEFT_DRAGGED, 500.0, y);
                }
                rig.mouse(LEFT_UP, 500.0, 30.0);
            },
        );
        self.click("click just inside the hole's left edge", true, 303.0, 300.0);
        self.click("click just inside its bottom edge", true, 500.0, 477.0);
        self.click("click just outside its left edge", false, 297.0, 300.0);
        self.click("click just above it", false, 500.0, 77.0);
        self.click("click beside the site", true, 50.0, 300.0);
        self.cut(vec![WebHole {
            x: 0.0,
            y: 0.0,
            width: 80.0,
            height: 80.0,
            ..HOLE
        }]);
        self.click("hole moved, click where it was", false, 500.0, 300.0);
        self.click("click where it is now", true, 240.0, 40.0);
        self.cut(vec![HOLE]);
        self.expect("right-click in the hole", true, "down up", |rig| {
            rig.mouse(RIGHT_DOWN, 500.0, 300.0);
            rig.mouse(RIGHT_UP, 500.0, 300.0);
        });
        web_hole::cut(&self.site, (WIDTH - SITE_X, HEIGHT), vec![HOLE], true, 0.5);
        self.on_main(|| ());
        self.expect_color("in the dialog", [0.0, 0.0, 1.0], 500.0, 300.0);
        self.expect_color("the site beside it, dimmed", [0.5, 0.5, 1.0], 800.0, 300.0);
        self.click("dialog open, click in it", true, 500.0, 300.0);
        self.click(
            "dialog open, click on the dimmed site beside it",
            true,
            297.0,
            300.0,
        );
        // A question over that dialog, partly off it.
        let question = WebHole {
            x: 400.0,
            y: 200.0,
            width: 200.0,
            height: 100.0,
            radius: 8.0,
            shows: 0.0,
        };
        self.cut(vec![HOLE, question]);
        self.expect_color("a dialog over a dialog", [0.0, 0.0, 1.0], 650.0, 250.0);
        self.expect_color("its part off the first", [0.0, 0.0, 1.0], 750.0, 250.0);
        // Where a dragged tab would split the site: tinted, more at its edge,
        // with the tab's name over it.
        let edge = WebHole { shows: 0.3, ..HOLE };
        let fill = WebHole {
            x: HOLE.x + 40.0,
            y: HOLE.y + 40.0,
            width: HOLE.width - 80.0,
            height: HOLE.height - 80.0,
            radius: 0.0,
            shows: 0.7,
        };
        self.cut(vec![edge, fill, question]);
        self.expect_color("the drop's edge", [0.3, 0.3, 1.0], 320.0, 300.0);
        self.expect_color("the drop's tint", [0.7, 0.7, 1.0], 500.0, 350.0);
        self.expect_color("the name over it", [0.0, 0.0, 1.0], 620.0, 250.0);
        self.expect_color("the site beside it", [1.0, 1.0, 1.0], 850.0, 300.0);
        self.cut(vec![]);
        self.expect_color("the site, dialog shut", [1.0, 1.0, 1.0], 800.0, 300.0);
        self.click("hole gone, click on the site", false, 500.0, 300.0);
    }
}

fn main() {
    use_own_buttons();
    let file = std::env::temp_dir().join(format!("web-clicks-{}.html", std::process::id()));
    std::fs::write(&file, PAGE).unwrap();
    let url = tauri::Url::from_file_path(&file).unwrap();
    // Whatever hangs, this ends.
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(60));
        println!("✗ gave up after 60 s");
        std::process::exit(1);
    });
    tauri::Builder::<Wry>::new()
        .setup(move |app| {
            app.set_activation_policy(ActivationPolicy::Accessory);
            let window = tauri::window::WindowBuilder::new(app, "main")
                .visible(false)
                .position(60.0, 60.0)
                .inner_size(WIDTH, HEIGHT)
                .decorations(false)
                .focused(false)
                .build()?;
            let add = |name: &str, x: f64| {
                window.add_child(
                    // The window is never the active one.
                    WebviewBuilder::new(name, WebviewUrl::External(url.clone()))
                        .accept_first_mouse(true),
                    LogicalPosition::new(x, 0.0),
                    LogicalSize::new(WIDTH - x, HEIGHT),
                )
            };
            let (page, site) = (add("page", 0.0)?, add("site", SITE_X)?);
            let ns_window = window.ns_window()? as usize;
            // SAFETY: a live window, on the main thread. Behind the desktop
            // picture, and not in the way of the real mouse.
            unsafe {
                let native = ns_window as *const AnyObject;
                let _: () = msg_send![native, setLevel: -2_147_483_000isize];
                let _: () = msg_send![native, setIgnoresMouseEvents: true];
                let _: () = msg_send![native, orderFrontRegardless];
            }
            // Nor slowed down or paused for being out of sight.
            for view in [&page, &site] {
                view.with_webview(|view| unsafe {
                    let view = view.inner().cast::<AnyObject>();
                    let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: false];
                })?;
            }
            let mut rig = Rig {
                app: app.handle().clone(),
                window: ns_window,
                page,
                site,
                seen: ["ready".into(), "ready".into()],
                failed: false,
            };
            std::thread::spawn(move || {
                let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| rig.run()));
                let _ = std::fs::remove_file(&file);
                std::process::exit(i32::from(done.is_err() || rig.failed));
            });
            Ok(())
        })
        .run(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
}
