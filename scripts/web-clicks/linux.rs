//! `main.rs`, for Linux: the same page and website, in a desktop of its own
//! that no screen shows (`web-clicks.sh` starts it), with a mouse of its own.

use std::process::Command;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Listener, LogicalPosition, LogicalSize, Webview, WebviewUrl, Wry};
use wayland_client::protocol::{wl_pointer, wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, QueueHandle, delegate_noop};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1 as Mice,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1 as Mouse,
};
use webkit2gtk::WebViewExt;

use live_webviews::WebHole;

#[path = "../../app/src-tauri/src/web_hole_linux.rs"]
mod web_hole;

/// What `web_hole_linux.rs` takes from Orchid's own modules.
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

const WIDTH: f64 = 900.0;
const HEIGHT: f64 = 600.0;
/// The website's left edge: Orchid's page shows to the left of it.
const SITE_X: f64 = 200.0;
/// The desktop's: a window to drag a file from is beside this one.
const DESKTOP: u32 = 1000;
/// From the site's corner: x 300 to 700, y 80 to 480 in the window.
const HOLE: WebHole = WebHole {
    x: 100.0,
    y: 80.0,
    width: 400.0,
    height: 400.0,
    radius: 24.0,
    shows: 0.0,
};
const LEFT: u32 = 0x110;

/// Notes presses, and draws a patch in the middle that changes colour ten
/// times a second: green and red, seen only where the page is.
const PAGE: &str = r#"<!doctype html><body style="margin:0;height:100vh"><script>
let seen = [], held = false;
for (const type of ["pointerdown", "pointermove", "pointerup"])
  addEventListener(type, (e) => {
    const what = type.slice(7);
    if (what === "move" && (!held || seen.at(-1) === "move")) return;
    held = what === "down" || (held && what === "move");
    seen.push(what);
    document.title = "ready " + seen.join(" ");
  });
const page = innerWidth > 800;
document.body.style.background = page ? "rgb(0, 0, 255)" : "rgb(255, 255, 255)";
if (page) {
  const box = document.body.appendChild(document.createElement("div"));
  box.style = "position:fixed;left:600px;top:400px;width:60px;height:60px";
  setInterval(() => (box.style.background = Date.now() % 200 < 100 ? "rgb(0,255,0)" : "rgb(255,0,0)"), 100 / 3);
}
document.title = "ready";
</script>"#;

struct Nothing;
impl Dispatch<wl_registry::WlRegistry, wayland_client::globals::GlobalListContents> for Nothing {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &wayland_client::globals::GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(Nothing: ignore wl_seat::WlSeat);
delegate_noop!(Nothing: ignore Mice);
delegate_noop!(Nothing: ignore Mouse);

struct Rig {
    app: AppHandle,
    page: Webview,
    site: Webview,
    seen: [String; 2],
    dropped: Arc<Mutex<Vec<String>>>,
    connection: Connection,
    mouse: Mouse,
    start: Instant,
    failed: bool,
}

impl Rig {
    fn settle(&self) {
        let (tx, rx) = channel();
        self.app
            .run_on_main_thread(move || {
                let _ = tx.send(());
            })
            .unwrap();
        rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(120));
    }

    fn title(&self, view: &Webview) -> String {
        let (tx, rx) = channel();
        view.with_webview(move |view| {
            let _ = tx.send(view.inner().title().map_or(String::new(), Into::into));
        })
        .unwrap();
        rx.recv().unwrap()
    }

    fn now(&self) -> u32 {
        self.start.elapsed().as_millis() as u32
    }

    fn to(&self, x: f64, y: f64) {
        self.mouse
            .motion_absolute(self.now(), x as u32, y as u32, DESKTOP, HEIGHT as u32);
        self.mouse.frame();
        self.connection.flush().unwrap();
        std::thread::sleep(Duration::from_millis(30));
    }

    fn press(&self, down: bool) {
        let state = if down {
            wl_pointer::ButtonState::Pressed
        } else {
            wl_pointer::ButtonState::Released
        };
        self.mouse.button(self.now(), LEFT, state);
        self.mouse.frame();
        self.connection.flush().unwrap();
        std::thread::sleep(Duration::from_millis(30));
    }

    fn say(&mut self, ok: bool, what: &str, got: &str) {
        println!("{} {what}: {got}", if ok { "✓" } else { "✗" });
        self.failed |= !ok;
    }

    /// `act` is told of by the page, or the site, alone.
    fn expect(&mut self, what: &str, page: bool, wanted: &str, act: impl FnOnce(&Self)) {
        act(self);
        let start = Instant::now();
        loop {
            let now = [self.title(&self.page), self.title(&self.site)];
            let new = |i: usize| now[i][self.seen[i].len()..].trim().to_string();
            let (its, others) = (new(usize::from(!page)), new(usize::from(page)));
            if (its == wanted && others.is_empty()) || start.elapsed() > Duration::from_secs(2) {
                let ok = its == wanted && others.is_empty();
                let who = if page { "Orchid" } else { "the site" };
                self.say(
                    ok,
                    what,
                    &format!("{who} got “{its}”, the other “{others}”"),
                );
                self.seen = now;
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn click(&mut self, what: &str, page: bool, x: f64, y: f64) {
        self.expect(what, page, "down up", |rig| {
            rig.to(x, y);
            rig.press(true);
            rig.press(false);
        });
    }

    fn pixel(&self, x: f64, y: f64) -> [f64; 3] {
        let at = format!("{x},{y} 1x1");
        let shot = Command::new("grim")
            .args(["-t", "ppm", "-g", &at, "-"])
            .output()
            .unwrap();
        let rgb = &shot.stdout[shot.stdout.len() - 3..];
        [0, 1, 2].map(|i| f64::from(rgb[i]) / 255.0)
    }

    fn expect_color(&mut self, what: &str, wanted: [f64; 3], x: f64, y: f64) {
        let start = Instant::now();
        loop {
            let got = self.pixel(x, y);
            let ok = (0..3).all(|i| (got[i] - wanted[i]).abs() < 0.03);
            if ok || start.elapsed() > Duration::from_secs(2) {
                return self.say(ok, what, &format!("{got:.2?}, for {wanted:.2?}"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn cut(&self, holes: Vec<WebHole>, under_layer: bool, shows: f64) {
        web_hole::cut(
            &self.site,
            (WIDTH - SITE_X, HEIGHT),
            holes,
            under_layer,
            shows,
        );
        self.settle();
    }

    /// Drag the file from the window beside this one, to `x`, `y`.
    fn drag_file(&mut self, what: &str, x: f64, y: f64) {
        self.dropped.lock().unwrap().clear();
        self.to(950.0, 300.0);
        self.press(true);
        for from in [940.0, 920.0, 890.0] {
            self.to(from, 300.0);
        }
        std::thread::sleep(Duration::from_millis(300));
        for part in 1..=8 {
            self.to(
                890.0 + (x - 890.0) * f64::from(part) / 8.0,
                300.0 + (y - 300.0) * f64::from(part) / 8.0,
            );
        }
        std::thread::sleep(Duration::from_millis(300));
        self.press(false);
        std::thread::sleep(Duration::from_millis(500));
        let said = self.dropped.lock().unwrap().clone();
        let wanted = |name: &str| said.iter().any(|s| s.starts_with(name));
        let last = said.last().cloned().unwrap_or_default();
        let ok = wanted("enter")
            && wanted("over")
            && last.starts_with("drop")
            && last.contains("/etc/hostname")
            && last.contains(&format!("{x:.1}"))
            && last.contains(&format!("{y:.1}"));
        self.say(ok, what, &format!("{} events, last {last}", said.len()));
    }

    fn run(&mut self) {
        while [&self.page, &self.site].map(|v| self.title(v)) != ["ready", "ready"] {
            assert!(
                self.start.elapsed() < Duration::from_secs(20),
                "the pages didn't load"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(500));
        self.expect_color("the site, whole", [1.0, 1.0, 1.0], 500.0, 300.0);
        self.click("no hole, click on the site", false, 500.0, 300.0);
        self.cut(vec![HOLE], false, 1.0);
        self.expect_color("in the hole", [0.0, 0.0, 1.0], 500.0, 300.0);
        self.expect_color("beside it", [1.0, 1.0, 1.0], 800.0, 300.0);
        self.expect_color("outside its round corner", [1.0, 1.0, 1.0], 302.0, 82.0);
        self.expect_color(
            "the page goes on drawing in it",
            [0.0, 1.0, 0.0],
            630.0,
            430.0,
        );
        self.expect_color("and changing", [1.0, 0.0, 0.0], 630.0, 430.0);
        self.click("click just inside its left edge", true, 303.0, 300.0);
        self.click("click just outside it", false, 297.0, 300.0);
        self.click("click beside the site", true, 50.0, 300.0);
        self.expect(
            "drag from the hole to outside it",
            true,
            "down move up",
            |rig| {
                rig.to(500.0, 100.0);
                rig.press(true);
                for y in [90.0, 60.0, 30.0] {
                    rig.to(500.0, y);
                }
                rig.press(false);
            },
        );
        self.cut(vec![HOLE], true, 0.5);
        self.expect_color("in a dialog", [0.0, 0.0, 1.0], 500.0, 300.0);
        self.expect_color("the site beside it, dimmed", [0.5, 0.5, 1.0], 800.0, 300.0);
        self.click(
            "dialog open, click on the site beside it",
            true,
            800.0,
            300.0,
        );
        let question = WebHole {
            x: 400.0,
            y: 200.0,
            width: 200.0,
            height: 100.0,
            radius: 8.0,
            shows: 0.0,
        };
        let edge = WebHole { shows: 0.3, ..HOLE };
        let fill = WebHole {
            x: 140.0,
            y: 120.0,
            width: 320.0,
            height: 320.0,
            radius: 0.0,
            shows: 0.7,
        };
        self.cut(vec![edge, fill, question], false, 1.0);
        self.expect_color("a drop's edge", [0.3, 0.3, 1.0], 320.0, 300.0);
        self.expect_color("a drop's tint", [0.7, 0.7, 1.0], 500.0, 350.0);
        self.expect_color("a name over it", [0.0, 0.0, 1.0], 620.0, 250.0);
        self.cut(vec![], false, 1.0);
        self.expect_color("the site, whole again", [1.0, 1.0, 1.0], 500.0, 300.0);
        self.click("hole gone, click on the site", false, 500.0, 300.0);
        let _ = self.app.run_on_main_thread(|| web_hole::forget("site"));
        self.settle();
        self.click("the site forgotten, click on it", false, 500.0, 300.0);
        self.drag_file("a file dropped on the page", 100.0, 200.0);
        self.drag_file("a file dropped on the site", 500.0, 200.0);
    }
}

fn main() {
    let connection = Connection::connect_to_env().unwrap();
    let (globals, mut queue) =
        wayland_client::globals::registry_queue_init::<Nothing>(&connection).unwrap();
    let handle = queue.handle();
    let mice: Mice = globals.bind(&handle, 1..=2, ()).unwrap();
    let mouse = mice.create_virtual_pointer(None, &handle, ());
    queue.roundtrip(&mut Nothing).unwrap();

    let file = std::env::temp_dir().join(format!("web-clicks-{}.html", std::process::id()));
    std::fs::write(&file, PAGE).unwrap();
    let url = tauri::Url::from_file_path(&file).unwrap();
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(60));
        println!("✗ gave up after 60 s");
        std::process::exit(1);
    });
    tauri::Builder::<Wry>::new()
        .setup(move |app| {
            let window = tauri::window::WindowBuilder::new(app, "main")
                .title("web-clicks")
                .inner_size(WIDTH, HEIGHT)
                .decorations(false)
                .build()?;
            let add = |name: &str, x: f64| {
                window.add_child(
                    WebviewBuilder::new(name, WebviewUrl::External(url.clone())),
                    LogicalPosition::new(x, 0.0),
                    LogicalSize::new(WIDTH - x, HEIGHT),
                )
            };
            let (page, site) = (add("page", 0.0)?, add("site", SITE_X)?);
            let dropped = Arc::new(Mutex::new(Vec::new()));
            for name in ["enter", "over", "drop", "leave"] {
                let dropped = dropped.clone();
                // As the page listens: to its window.
                window.listen(format!("tauri://drag-{name}"), move |event| {
                    dropped
                        .lock()
                        .unwrap()
                        .push(format!("{name} {}", event.payload()));
                });
            }
            web_hole::pass_drops(&page);
            web_hole::pass_drops(&site);
            let mut rig = Rig {
                app: app.handle().clone(),
                page,
                site,
                seen: ["ready".into(), "ready".into()],
                dropped,
                connection: connection.clone(),
                mouse: mouse.clone(),
                start: Instant::now(),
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
