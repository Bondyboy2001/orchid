//! Linux: what `web_hole.rs` does on macOS. The site is a GTK widget over the
//! page's, both drawn into the one window: where it has a hole, it's kept from
//! drawing, and takes no clicks.

use std::cell::RefCell;
use std::collections::HashMap;

use gtk::cairo::{Context, RectangleInt, Region};
use gtk::glib::{Propagation, translate::ToGlibPtr};
use gtk::prelude::*;
use tauri::{DragDropEvent, Emitter, EventTarget, Manager, Runtime, WebviewEvent};
use webkit2gtk::WebView;

use crate::live_webviews::WebHole;

#[derive(Default)]
struct Site {
    size: (f64, f64),
    holes: Vec<WebHole>,
    /// A menu or dialog is open: every click is Orchid's page's.
    under_layer: bool,
    /// How much of it shows, over Orchid's page: 1 but for a dialog's dimming.
    shows: f64,
}

thread_local! {
    /// The sites that have had a hole, by web view label.
    static SITES: RefCell<HashMap<String, Site>> = RefCell::default();
}

/// Leave `holes` (from the site's top left corner) out of `webview`, now
/// `size`; none makes it whole. `under_layer`, every click on it goes to
/// Orchid's page, and `shows` of it is drawn (1: all).
pub fn cut<R: Runtime>(
    webview: &tauri::Webview<R>,
    size: (f64, f64),
    holes: Vec<WebHole>,
    under_layer: bool,
    shows: f64,
) {
    let id = webview.label().to_string();
    let _ = webview.with_webview(move |webview| {
        let view = webview.inner();
        let site = Site {
            size,
            holes,
            under_layer,
            shows,
        };
        let known = SITES.with_borrow_mut(|s| s.insert(id.clone(), site));
        if known.is_none() {
            let drawn = id.clone();
            view.connect_draw(move |view, cr| draw(&drawn, view, cr));
            let shaped = id.clone();
            view.connect_realize(move |view| shape(&shaped, view));
        }
        shape(&id, &view);
        view.queue_draw();
    });
}

/// Site `id` is closing. On the main thread.
pub fn forget(id: &str) {
    SITES.with_borrow_mut(|sites| sites.remove(id));
}

/// Files dragged over `webview` go to Orchid's page, as if it weren't there.
/// GTK gives a drag to the widget in front, whatever its shape, so the page
/// is told of it as Tauri tells it of its own.
pub fn pass_drops<R: Runtime>(webview: &tauri::Webview<R>) {
    let app = webview.app_handle().clone();
    let id = webview.label().to_string();
    webview.on_webview_event(move |event| {
        let WebviewEvent::DragDrop(drag) = event else {
            return;
        };
        let Some(site) = app.get_webview(&id) else {
            return;
        };
        let (app, drag) = (app.clone(), drag.clone());
        let window = EventTarget::webview_window(site.window().label());
        let _ = site.with_webview(move |webview| {
            let view = webview.inner();
            let (left, top) = view
                .parent()
                .and_then(|above| view.translate_coordinates(&above, 0, 0))
                .unwrap_or_default();
            let (name, paths, at) = match drag {
                DragDropEvent::Enter { paths, position } => ("enter", Some(paths), position),
                DragDropEvent::Over { position } => ("over", None, position),
                DragDropEvent::Drop { paths, position } => ("drop", Some(paths), position),
                _ => {
                    let _ = app.emit_to(window, "tauri://drag-leave", ());
                    return;
                }
            };
            let at = serde_json::json!({ "x": at.x + f64::from(left), "y": at.y + f64::from(top) });
            let drag = serde_json::json!({ "paths": paths, "position": at });
            let _ = app.emit_to(window, &format!("tauri://drag-{name}"), drag);
        });
    });
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> RectangleInt {
    RectangleInt::new(x as i32, y as i32, width as i32, height as i32)
}

/// The whole pixels in `hole`, a row at a time round its corners. In whole
/// pixels, WebKit's frame is drawn straight from the graphics card.
fn region(hole: &WebHole) -> Region {
    let (left, top) = (hole.x.ceil(), hole.y.ceil());
    let (right, bottom) = (
        (hole.x + hole.width).floor(),
        (hole.y + hole.height).floor(),
    );
    let (width, height) = ((right - left).max(0.0), (bottom - top).max(0.0));
    let radius = hole.radius.min(width / 2.0).min(height / 2.0).max(0.0);
    let corner = radius.ceil();
    let middle = rect(left, top + corner, width, (height - 2.0 * corner).max(0.0));
    let mut rows = vec![middle];
    for row in 0..corner as i32 {
        let row = f64::from(row);
        let from_centre = radius - row - 0.5;
        let inset = (radius
            - (radius * radius - from_centre * from_centre)
                .max(0.0)
                .sqrt())
        .round();
        for y in [top + row, bottom - 1.0 - row] {
            rows.push(rect(left + inset, y, (width - 2.0 * inset).max(0.0), 1.0));
        }
    }
    Region::create_rectangles(&rows)
}

/// What of `site` is drawn, and how strongly: all but its holes, then those
/// that let some of it show. A hole lies over the ones before it.
fn parts(site: &Site) -> Vec<(Region, f64)> {
    let whole = Region::create_rectangle(&rect(0.0, 0.0, site.size.0, site.size.1));
    let mut parts = vec![(whole, site.shows)];
    for hole in &site.holes {
        let region = region(hole);
        for (part, _) in &parts {
            let _ = part.subtract(&region);
        }
        if hole.shows > 0.0 {
            parts.push((region, hole.shows * site.shows));
        }
    }
    parts
}

fn clip(cr: &Context, region: &Region) {
    for i in 0..region.num_rectangles() {
        let r = region.rectangle(i);
        cr.rectangle(
            r.x().into(),
            r.y().into(),
            r.width().into(),
            r.height().into(),
        );
    }
    cr.clip();
}

fn draw(id: &str, view: &WebView, cr: &Context) -> Propagation {
    let Some(parts) = SITES.with_borrow(|sites| {
        let site = sites.get(id)?;
        (!site.holes.is_empty() || site.shows < 1.0).then(|| parts(site))
    }) else {
        return Propagation::Proceed;
    };
    if let [(all, 1.0)] = &parts[..] {
        clip(cr, all);
        draw_whole(view, cr);
        return Propagation::Stop;
    }
    cr.push_group();
    draw_whole(view, cr);
    let Ok(site) = cr.pop_group() else {
        return Propagation::Stop;
    };
    for (part, shows) in &parts {
        let _ = cr.save();
        clip(cr, part);
        let _ = cr.set_source(&site);
        let _ = cr.paint_with_alpha(*shows);
        let _ = cr.restore();
    }
    Propagation::Stop
}

/// As GTK would next; it undoes a handler's clip before it does.
fn draw_whole(view: &WebView, cr: &Context) {
    // SAFETY: a live widget and its own class.
    unsafe {
        let widget: *mut gtk::ffi::GtkWidget = view.upcast_ref::<gtk::Widget>().to_glib_none().0;
        let class = (*widget.cast::<gtk::glib::gobject_ffi::GTypeInstance>()).g_class;
        if let Some(draw) = (*class.cast::<gtk::ffi::GtkWidgetClass>()).draw {
            draw(widget, cr.to_glib_none().0);
        }
    }
}

/// Take clicks only where the site is; those elsewhere go to what's behind.
fn shape(id: &str, view: &WebView) {
    let Some(window) = view.window() else { return };
    SITES.with_borrow(|sites| {
        let Some(site) = sites.get(id) else { return };
        let clicked = if site.under_layer {
            Region::create()
        } else {
            let whole = Region::create_rectangle(&rect(0.0, 0.0, site.size.0, site.size.1));
            for hole in &site.holes {
                let _ = whole.subtract(&region(hole));
            }
            whole
        };
        window.input_shape_combine_region(&clicked, 0, 0);
    });
}
