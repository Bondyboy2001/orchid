//! macOS: holes in a live website, so what floats over it in Orchid's own page
//! (the copilot) shows and is clicked. The site is a view in front of the whole
//! page, whatever the page's stacking; it keeps its size, and isn't drawn or
//! touched where there's a hole. A hole can also let some of it show, tinted by
//! what the page has there (where a dragged tab would split it).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
use std::sync::OnceLock;

use objc2::encode::Encoding;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use tauri::Runtime;

use crate::live_webviews::WebHole;
use crate::macos::{Point, Rect, Size};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPathCreateMutable() -> *mut CGPath;
    fn CGPathAddRoundedRect(
        path: *mut CGPath,
        transform: *const c_void,
        rect: Rect,
        corner_width: f64,
        corner_height: f64,
    );
    fn CGPathAddPath(path: *mut CGPath, transform: *const c_void, other: *const CGPath);
    fn CGPathRelease(path: *mut CGPath);
}

type Subtract = unsafe extern "C" fn(*const CGPath, *const CGPath, bool) -> *mut CGPath;

/// CoreGraphics' own, from macOS 13.
fn subtract() -> Option<Subtract> {
    static FOUND: OnceLock<Option<Subtract>> = OnceLock::new();
    unsafe extern "C" {
        fn dlsym(library: *mut c_void, name: *const c_char) -> *mut c_void;
    }
    /// `RTLD_DEFAULT`: whatever is loaded.
    const LOADED: *mut c_void = -2isize as *mut c_void;
    // SAFETY: null, or the function of that signature.
    *FOUND.get_or_init(|| unsafe {
        let found = dlsym(LOADED, c"CGPathCreateCopyBySubtractingPath".as_ptr());
        std::mem::transmute::<*mut c_void, Option<Subtract>>(found)
    })
}

/// A path of ours.
struct Path(*mut CGPath);

impl Path {
    fn rounded(rect: Rect, radius: f64) -> Self {
        // CoreGraphics aborts on a corner past half the side.
        let radius = radius
            .min(rect.size.width / 2.0)
            .min(rect.size.height / 2.0)
            .max(0.0);
        // SAFETY: a new path, freed on drop.
        unsafe {
            let path = CGPathCreateMutable();
            CGPathAddRoundedRect(path, std::ptr::null(), rect, radius, radius);
            Self(path)
        }
    }
}

impl Drop for Path {
    fn drop(&mut self) {
        // SAFETY: made by a `Create` function, and only ours.
        unsafe { CGPathRelease(self.0) }
    }
}

#[repr(C)]
struct CGPath([u8; 0]);

// SAFETY: the encoding QuartzCore gives its CGPathRef arguments.
unsafe impl objc2::encode::RefEncode for CGPath {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGPath", &[]));
}

struct Site {
    id: String,
    /// The window it belongs in: full screen, in WebKit's own, it's whole.
    window: usize,
    size: Size,
    holes: Vec<WebHole>,
    /// A menu or dialog is open: every click is Orchid's page's.
    under_layer: bool,
    /// How much of it shows, over Orchid's page: 1 but for a dialog's dimming.
    shows: f64,
}

type ChildEnter = (String, Box<dyn Fn()>);

thread_local! {
    /// The sites with holes, by web view.
    static SITES: RefCell<HashMap<usize, Site>> = RefCell::default();
    /// The sites that take no drops, by web view, and their ids.
    static PASSING: RefCell<HashMap<usize, String>> = RefCell::default();
    /// Child web views that notify their owner page when the pointer enters them,
    /// so hover states along the seam (like the sidebar resizer) clear immediately.
    static CHILDREN: RefCell<HashMap<usize, ChildEnter>> = RefCell::default();
    /// Whether the last non-null `hitTest:` landed on a child web view.
    static OVER_CHILD: Cell<bool> = const { Cell::new(false) };
}

fn key(view: &AnyObject) -> usize {
    std::ptr::from_ref(view) as usize
}

/// Leave `holes` (from the site's top left corner) out of `webview`, now
/// `width` by `height`; none makes it whole. `under_layer`, every click on it
/// goes to Orchid's page, and `shows` of it is drawn (1: all).
pub fn cut<R: Runtime>(
    webview: &tauri::Webview<R>,
    (width, height): (f64, f64),
    holes: Vec<WebHole>,
    under_layer: bool,
    shows: f64,
) {
    let id = webview.label().to_string();
    let _ = webview.with_webview(move |webview| {
        // SAFETY: `inner()` is a live WKWebView, on the main thread.
        let Some(view) = (unsafe { (webview.inner() as *mut AnyObject).as_ref() }) else {
            return;
        };
        if holes.is_empty() && !under_layer {
            if SITES.with_borrow_mut(|s| s.remove(&key(view))).is_some() {
                unsafe {
                    mask(view, None);
                    fade(view, 1.0);
                }
            }
            return;
        }
        // Not drawn there but still in the way of clicks would be worse than whole.
        if !unsafe { add_methods(view) } {
            return;
        }
        let site = Site {
            id,
            window: webview.ns_window() as usize,
            size: Size { width, height },
            holes,
            under_layer,
            shows,
        };
        SITES.with_borrow_mut(|s| s.insert(key(view), site));
        unsafe { redraw(view) };
    });
}

/// Files dragged over `webview` go to Orchid's page behind it, until `forget`.
pub fn pass_drops<R: Runtime>(webview: &tauri::Webview<R>) {
    let id = webview.label().to_string();
    let _ = webview.with_webview(move |webview| {
        // SAFETY: `inner()` is a live WKWebView, on the main thread.
        if let Some(view) = unsafe { (webview.inner() as *mut AnyObject).as_ref() }
            && unsafe { add_methods(view) }
        {
            PASSING.with_borrow_mut(|p| p.insert(key(view), id));
        }
    });
}

/// Notify `owner` once whenever the pointer moves from Orchid's page onto `child`.
pub fn track_hover<R: Runtime>(child: &tauri::Webview<R>, owner: tauri::Webview<R>) {
    let id = child.label().to_string();
    let _ = child.with_webview(move |webview| {
        // SAFETY: `inner()` is a live WKWebView, on the main thread.
        if let Some(view) = unsafe { (webview.inner() as *mut AnyObject).as_ref() }
            && unsafe { add_methods(view) }
        {
            CHILDREN.with_borrow_mut(|c| {
                c.insert(
                    key(view),
                    (
                        id,
                        Box::new(move || {
                            let _ = owner
                                .eval("window.dispatchEvent(new Event('orchid:native-enter'))");
                        }),
                    ),
                );
            });
        }
    });
}

/// Site `id` is closing. On the main thread.
pub fn forget(id: &str) {
    SITES.with_borrow_mut(|sites| sites.retain(|_, site| site.id != id));
    PASSING.with_borrow_mut(|passing| passing.retain(|_, site| site != id));
    CHILDREN.with_borrow_mut(|children| children.retain(|_, (site, _)| site != id));
}

/// Read what `view` has cut out of it, if it's in its own window.
fn with_site<T>(view: &AnyObject, read: impl FnOnce(&Site) -> T) -> Option<T> {
    // SAFETY: a live NSView, on the main thread.
    let window: *const AnyObject = unsafe { msg_send![view, window] };
    SITES.with_borrow(|sites| {
        sites
            .get(&key(view))
            .filter(|site| site.window == window as usize)
            .map(read)
    })
}

/// What of `site` is drawn, and how strongly: all but its holes, then those
/// that let some of it show. A hole lies over the ones before it.
fn drawn(site: &Site) -> Vec<(Path, f64)> {
    let origin = Point { x: 0.0, y: 0.0 };
    let size = site.size;
    let mut parts = vec![(Path::rounded(Rect { origin, size }, 0.0), 1.0)];
    for h in &site.holes {
        let rect = Rect {
            origin: Point { x: h.x, y: h.y },
            size: Size {
                width: h.width,
                height: h.height,
            },
        };
        let hole = Path::rounded(rect, h.radius);
        if let Some(subtract) = subtract() {
            for (part, _) in &mut parts {
                // SAFETY: two live paths; the new one is ours.
                let left = unsafe { subtract(part.0, hole.0, true) };
                if !left.is_null() {
                    *part = Path(left);
                }
            }
            if h.shows > 0.0 {
                parts.push((hole, h.shows));
            }
        } else if h.shows <= 0.0 {
            // Even-odd leaves it out, but for where it meets another hole.
            // SAFETY: the first part is still the mutable path made above.
            unsafe { CGPathAddPath(parts[0].0.0, std::ptr::null(), hole.0) };
        }
    }
    parts
}

unsafe fn redraw(view: &AnyObject) {
    // Whole and clear in WebKit's full-screen window.
    let parts = with_site(view, drawn);
    let shows = with_site(view, |site| site.shows).unwrap_or(1.0);
    unsafe {
        mask(view, parts.as_deref());
        fade(view, shows);
    }
}

unsafe fn fade(view: &AnyObject, shows: f64) {
    // SAFETY: a live NSView, on the main thread.
    unsafe {
        let _: () = msg_send![view, setAlphaValue: shows.clamp(0.0, 1.0)];
    }
}

/// Draw only `parts`, each as strongly as it says; all with none.
unsafe fn mask(view: &AnyObject, parts: Option<&[(Path, f64)]>) {
    unsafe {
        let layer: Option<Retained<AnyObject>> = msg_send![view, layer];
        let Some(layer) = layer else { return };
        let transaction = class!(CATransaction);
        let _: () = msg_send![transaction, begin];
        // No fade from one shape to the next.
        let _: () = msg_send![transaction, setDisableActions: true];
        if let Some(parts) = parts {
            let old: Option<Retained<AnyObject>> = msg_send![&*layer, mask];
            let whole = old.unwrap_or_else(|| msg_send![class!(CALayer), layer]);
            let shapes: Retained<AnyObject> = msg_send![class!(NSMutableArray), array];
            let rule: Retained<AnyObject> =
                msg_send![class!(NSString), stringWithUTF8String: c"even-odd".as_ptr()];
            for (path, shows) in parts {
                let shape: Retained<AnyObject> = msg_send![class!(CAShapeLayer), layer];
                let _: () = msg_send![&*shape, setFillRule: &*rule];
                let _: () = msg_send![&*shape, setPath: path.0.cast_const()];
                let _: () = msg_send![&*shape, setOpacity: *shows as f32];
                let _: () = msg_send![&*shapes, addObject: &*shape];
            }
            let _: () = msg_send![&*whole, setSublayers: &*shapes];
            let _: () = msg_send![&*layer, setMask: &*whole];
        } else {
            let _: () = msg_send![&*layer, setMask: std::ptr::null::<AnyObject>()];
        }
        let _: () = msg_send![transaction, commit];
    }
}

type HitTest = unsafe extern "C-unwind" fn(&AnyObject, Sel, Point) -> *mut AnyObject;
type HitTestFor = unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> *mut AnyObject;
type DropTest =
    unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut Point, *const AnyObject) -> *mut AnyObject;
type Moved = unsafe extern "C-unwind" fn(&AnyObject, Sel);

/// Give wry's web view class its own `hitTest:`s and `viewDidMoveToWindow`;
/// false if it can't have them. Orchid's page shares the class: a view without
/// holes does as WebKit's own.
unsafe fn add_methods(view: &AnyObject) -> bool {
    static ADDED: OnceLock<bool> = OnceLock::new();
    *ADDED.get_or_init(|| unsafe {
        // What it says its class is: an observed object's real one is KVO's.
        let class: *mut AnyClass = msg_send![view, class];
        let add = |name: Sel, imp: Imp, types: &CStr| {
            objc2::ffi::class_addMethod(class, name, imp, types.as_ptr()).as_bool()
        };
        // SAFETY: each function has the signature its type string gives.
        let hit = std::mem::transmute::<HitTest, Imp>(hit_test);
        let moved = std::mem::transmute::<Moved, Imp>(moved);
        let added = add(sel!(viewDidMoveToWindow), moved, c"v@:")
            && add(sel!(hitTest:), hit, c"@@:{CGPoint=dd}");
        // From macOS 27, clicks ask this instead. AppKit answers it with the
        // `hitTest:` a class had when it loaded, so never with the one above.
        let for_context = sel!(hitTestForContext:);
        if added && (*class).responds_to(for_context) {
            let hit = std::mem::transmute::<HitTestFor, Imp>(hit_test_for);
            objc2::ffi::class_replaceMethod(class, for_context, hit, c"@@:@".as_ptr());
        }
        // AppKit's question for a drag. WebKit answers it itself, with the view
        // whatever types it's registered for.
        let for_drop = sel!(_hitTest:dragTypes:);
        if (*class).responds_to(for_drop) {
            let hit = std::mem::transmute::<DropTest, Imp>(drop_test);
            add(for_drop, hit, c"@@:^{CGPoint=dd}@");
        }
        added
    })
}

/// Whether `at`, in `from` (the window with none), is Orchid's page's: in a hole
/// in `view`, or anywhere on it under a menu or dialog.
unsafe fn in_hole(view: &AnyObject, at: Point, from: *const AnyObject) -> bool {
    // SAFETY: a live view, on the main thread.
    let p: Point = unsafe { msg_send![view, convertPoint: at, fromView: from] };
    with_site(view, |site| {
        let inside = |x: f64, y: f64, width: f64, height: f64| {
            p.x >= x && p.x < x + width && p.y >= y && p.y < y + height
        };
        (site.under_layer && inside(0.0, 0.0, site.size.width, site.size.height))
            || site
                .holes
                .iter()
                .any(|h| inside(h.x, h.y, h.width, h.height))
    }) == Some(true)
}

fn note_hit(view: &AnyObject, hit: bool) {
    if !hit {
        return;
    }
    let k = key(view);
    CHILDREN.with_borrow(|children| {
        if let Some((_, notify)) = children.get(&k) {
            if !OVER_CHILD.replace(true) {
                notify();
            }
        } else {
            OVER_CHILD.set(false);
        }
    });
}

/// WebKit asks this too, to tell whether the pointer is over the page.
unsafe extern "C-unwind" fn hit_test(view: &AnyObject, _: Sel, at: Point) -> *mut AnyObject {
    // SAFETY: AppKit's call on a live view; `at` is in its superview.
    unsafe {
        let above: *const AnyObject = msg_send![view, superview];
        if in_hole(view, at, above) {
            return std::ptr::null_mut();
        }
        let hit: *mut AnyObject = msg_send![super(view, class!(WKWebView)), hitTest: at];
        note_hit(view, !hit.is_null());
        hit
    }
}

unsafe extern "C-unwind" fn hit_test_for(
    view: &AnyObject,
    _: Sel,
    context: &AnyObject,
) -> *mut AnyObject {
    // SAFETY: AppKit's call on a live view; the context's point is in its window.
    unsafe {
        let at: Point = msg_send![context, point];
        if in_hole(view, at, std::ptr::null()) {
            return std::ptr::null_mut();
        }
        let hit: *mut AnyObject =
            msg_send![super(view, class!(WKWebView)), hitTestForContext: context];
        note_hit(view, !hit.is_null());
        hit
    }
}

unsafe extern "C-unwind" fn drop_test(
    view: &AnyObject,
    _: Sel,
    at: *mut Point,
    types: *const AnyObject,
) -> *mut AnyObject {
    if PASSING.with_borrow(|p| p.contains_key(&key(view))) {
        return std::ptr::null_mut();
    }
    // SAFETY: AppKit's call on a live view.
    unsafe { msg_send![super(view, class!(WKWebView)), _hitTest: at, dragTypes: types] }
}

unsafe extern "C-unwind" fn moved(view: &AnyObject, _: Sel) {
    // SAFETY: as in `hit_test`.
    unsafe {
        let _: () = msg_send![super(view, class!(WKWebView)), viewDidMoveToWindow];
        if SITES.with_borrow(|s| s.contains_key(&key(view))) {
            redraw(view);
        }
    }
}
