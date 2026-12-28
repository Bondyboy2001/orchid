//! Linux: the files websites download. wry tells every tab's handler of each,
//! whichever tab it came from, as the tabs share one WebKit context; so they
//! are heard here once, with the tab's own label.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::Once;

use gtk::prelude::*;
use tauri::{Runtime, Webview};
use webkit2gtk::{DownloadExt, WebContext, WebContextExt, WebViewExt};

/// A site's download, by its web view's label.
pub enum Download {
    Started,
    Finished { name: String, ok: bool },
}

/// Call `heard` of the downloads of `webview`, just made, and of every site
/// after it. (Those after it add nothing.)
pub fn listen<R: Runtime>(webview: &Webview<R>, heard: impl Fn(&str, Download) + Send + 'static) {
    let _ = webview.with_webview(move |webview| {
        static ONCE: Once = Once::new();
        if let Some(context) = webview.inner().context() {
            ONCE.call_once(|| hear(&context, heard));
        }
    });
}

fn hear(context: &WebContext, heard: impl Fn(&str, Download) + 'static) {
    let heard = Rc::new(heard);
    context.connect_download_started(move |_, download| {
        // Named by `web_sleep::listen`.
        let Some(id) = download.web_view().map(|view| view.widget_name()) else {
            return;
        };
        heard(&id, Download::Started);
        let failed = Rc::new(Cell::new(false));
        let fails = Rc::clone(&failed);
        download.connect_failed(move |_, _| fails.set(true));
        let heard = Rc::clone(&heard);
        // After a failure too.
        download.connect_finished(move |download| {
            let to = download.destination().unwrap_or_default();
            let name = to.rsplit('/').next().unwrap_or_default().to_string();
            let ok = !failed.get();
            heard(&id, Download::Finished { name, ok });
        });
    });
}
