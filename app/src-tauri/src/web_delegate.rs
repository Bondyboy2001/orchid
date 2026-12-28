//! macOS: what wry's delegates leave out for a live website: a page that
//! couldn't be loaded, and the page's own `alert` and `confirm`.
//!
//! The methods are added to wry's delegate classes, which Orchid's own page
//! shares, so each looks up its web view here and does nothing for others.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::CStr;
use std::rc::Rc;
use std::sync::{Once, OnceLock};

use block2::{Block, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, Imp, Sel};
use objc2::{msg_send, sel};
use tauri::Runtime;

/// NSURLErrorCancelled: another load took over.
const CANCELLED: isize = -999;
/// WebKitErrorFrameLoadInterruptedByPolicyChange: it became a download.
const INTERRUPTED: isize = 102;

pub enum Said {
    /// The page at `url` couldn't be loaded.
    Failed { url: Option<String>, why: String },
    /// The load ended without a new page, or partway through one.
    Stopped,
    /// The page waits for `answer(question, …)`.
    Asked {
        question: u32,
        text: String,
        /// `confirm`, not `alert`.
        choice: bool,
    },
}

type Listener = Rc<dyn Fn(Said)>;

/// WebKit throws if one of these goes without being called.
enum Reply {
    Alert(RcBlock<dyn Fn()>),
    Confirm(RcBlock<dyn Fn(Bool)>),
}

impl Reply {
    fn send(self, ok: bool) {
        match self {
            Self::Alert(done) => done.call(()),
            Self::Confirm(done) => done.call((Bool::new(ok),)),
        }
    }
}

struct Site {
    id: String,
    listener: Listener,
}

#[derive(Default)]
struct Questions {
    last: u32,
    /// By number: the site that asked, and its reply.
    open: HashMap<u32, (String, Reply)>,
}

thread_local! {
    /// By web view.
    static SITES: RefCell<HashMap<usize, Site>> = RefCell::default();
    static QUESTIONS: RefCell<Questions> = RefCell::default();
}

/// Tell `listener` what `webview` says from now on, on the main thread.
pub fn listen<R: Runtime>(webview: &tauri::Webview<R>, listener: impl Fn(Said) + Send + 'static) {
    let id = webview.label().to_string();
    let _ = webview.with_webview(move |webview| {
        let view = webview.inner() as *mut AnyObject;
        // SAFETY: `inner()` is a live WKWebView, on the main thread.
        let Some(view) = (unsafe { view.as_ref() }) else {
            return;
        };
        unsafe { add_methods(view) };
        SITES.with_borrow_mut(|sites| {
            sites.insert(
                std::ptr::from_ref(view) as usize,
                Site {
                    id,
                    listener: Rc::new(listener),
                },
            )
        });
    });
}

/// Site `id` is closing: answer what it still asks with "no". On the main thread.
pub fn forget(id: &str) {
    SITES.with_borrow_mut(|sites| sites.retain(|_, site| site.id != id));
    let left: Vec<Reply> = QUESTIONS.with_borrow_mut(|questions| {
        questions
            .open
            .extract_if(|_, (asker, _)| asker == id)
            .map(|(_, (_, reply))| reply)
            .collect()
    });
    for reply in left {
        reply.send(false);
    }
}

/// Answer a site's question, once. On the main thread.
pub fn answer(question: u32, ok: bool) {
    let asked = QUESTIONS.with_borrow_mut(|questions| questions.open.remove(&question));
    if let Some((_, reply)) = asked {
        reply.send(ok);
    }
}

/// Whether site `id` waits for an answer. On the main thread.
pub fn asking(id: &str) -> bool {
    QUESTIONS.with_borrow(|questions| questions.open.values().any(|(asker, _)| asker == id))
}

/// The address of the page in `view`.
///
/// # Safety
/// `view` is a live WKWebView or NSURLRequest, on the main thread.
pub unsafe fn address_of(view: &AnyObject) -> Option<String> {
    unsafe {
        let url: Option<Retained<AnyObject>> = msg_send![view, URL];
        let url: Option<Retained<AnyObject>> = msg_send![&*url?, absoluteString];
        text_of(&*url?)
    }
}

type Decide = unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject, &AnyObject, *mut AnyObject);

/// wry's own answer to whether a page may go somewhere.
static DECIDE: OnceLock<Decide> = OnceLock::new();

/// Note the forms a site sends, then answer as wry does.
unsafe extern "C-unwind" fn decide(
    this: &AnyObject,
    name: Sel,
    view: &AnyObject,
    action: &AnyObject,
    done: *mut AnyObject,
) {
    if let Some((id, _)) = listener_of(view) {
        // SAFETY: WebKit's own live WKNavigationAction and its parts.
        unsafe {
            let request: Option<Retained<AnyObject>> = msg_send![action, request];
            let method: Option<Retained<AnyObject>> = match &request {
                Some(request) => msg_send![&**request, HTTPMethod],
                None => None,
            };
            let method = method.and_then(|m| text_of(&m));
            if method.is_some_and(|m| m != "GET") {
                let frame: Option<Retained<AnyObject>> = msg_send![action, targetFrame];
                let main = frame.is_none_or(|frame| {
                    let main: Bool = msg_send![&*frame, isMainFrame];
                    main.as_bool()
                });
                let to = request.as_deref().and_then(|r| address_of(r));
                let at = if main { None } else { address_of(view) };
                for url in [to, at].into_iter().flatten() {
                    crate::web_sleep::sent(&id, &url);
                }
            }
        }
    }
    if let Some(wry) = DECIDE.get() {
        unsafe { wry(this, name, view, action, done) };
    }
}

fn listener_of(view: &AnyObject) -> Option<(String, Listener)> {
    SITES.with_borrow(|sites| {
        sites
            .get(&(std::ptr::from_ref(view) as usize))
            .map(|site| (site.id.clone(), Rc::clone(&site.listener)))
    })
}

unsafe fn add_methods(view: &AnyObject) {
    static ONCE: Once = Once::new();
    type Failure =
        unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject, *mut AnyObject, &AnyObject);
    type Alert = unsafe extern "C-unwind" fn(
        &AnyObject,
        Sel,
        &AnyObject,
        &AnyObject,
        *mut AnyObject,
        &Block<dyn Fn()>,
    );
    type Confirm = unsafe extern "C-unwind" fn(
        &AnyObject,
        Sel,
        &AnyObject,
        &AnyObject,
        *mut AnyObject,
        &Block<dyn Fn(Bool)>,
    );
    unsafe {
        let pages: Option<Retained<AnyObject>> = msg_send![view, navigationDelegate];
        let dialogs: Option<Retained<AnyObject>> = msg_send![view, UIDelegate];
        ONCE.call_once(|| {
            let add = |to: &AnyObject, name: Sel, imp: Imp, types: &CStr| {
                // Leaves a method that's already there alone.
                objc2::ffi::class_addMethod(
                    std::ptr::from_ref(to.class()).cast_mut(),
                    name,
                    imp,
                    types.as_ptr(),
                );
            };
            if let Some(pages) = &pages {
                let name = sel!(webView:decidePolicyForNavigationAction:decisionHandler:);
                let class = std::ptr::from_ref(pages.class()).cast_mut();
                let method = objc2::ffi::class_getInstanceMethod(class, name);
                if !method.is_null()
                    && let Some(wry) = objc2::ffi::method_getImplementation(method)
                {
                    // Known before it's replaced: it's called from then on.
                    let _ = DECIDE.set(std::mem::transmute::<Imp, Decide>(wry));
                    objc2::ffi::method_setImplementation(
                        method.cast_mut(),
                        std::mem::transmute::<Decide, Imp>(decide),
                    );
                }
                for name in [
                    sel!(webView:didFailProvisionalNavigation:withError:),
                    sel!(webView:didFailNavigation:withError:),
                ] {
                    let imp = std::mem::transmute::<Failure, Imp>(failed);
                    add(pages, name, imp, c"v@:@@@");
                }
            }
            if let Some(dialogs) = &dialogs {
                add(
                    dialogs,
                    sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
                    std::mem::transmute::<Alert, Imp>(alert),
                    c"v@:@@@@?",
                );
                add(
                    dialogs,
                    sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
                    std::mem::transmute::<Confirm, Imp>(confirm),
                    c"v@:@@@@?",
                );
            }
        });
        // WebKit looks at what a delegate can do only when it's set.
        let none = std::ptr::null::<AnyObject>();
        if let Some(pages) = &pages {
            let _: () = msg_send![view, setNavigationDelegate: none];
            let _: () = msg_send![view, setNavigationDelegate: &**pages];
        }
        if let Some(dialogs) = &dialogs {
            let _: () = msg_send![view, setUIDelegate: none];
            let _: () = msg_send![view, setUIDelegate: &**dialogs];
        }
    }
}

unsafe extern "C-unwind" fn failed(
    _: &AnyObject,
    name: Sel,
    view: &AnyObject,
    _navigation: *mut AnyObject,
    error: &AnyObject,
) {
    let Some((_, listener)) = listener_of(view) else {
        return;
    };
    // SAFETY: WebKit's own live NSError.
    unsafe {
        let code: isize = msg_send![error, code];
        if code == CANCELLED {
            return;
        }
        // Partway through a page, what came of it is showing.
        if code == INTERRUPTED || name == sel!(webView:didFailNavigation:withError:) {
            return listener(Said::Stopped);
        }
        let why: Option<Retained<AnyObject>> = msg_send![error, localizedDescription];
        let info: Option<Retained<AnyObject>> = msg_send![error, userInfo];
        let url = info.and_then(|info| {
            let key = string(c"NSErrorFailingURLKey")?;
            let url: Option<Retained<AnyObject>> = msg_send![&*info, objectForKey: &*key];
            let url: Option<Retained<AnyObject>> = msg_send![&*url?, absoluteString];
            text_of(&*url?)
        });
        listener(Said::Failed {
            url,
            why: why
                .and_then(|why| text_of(&why))
                .unwrap_or_else(|| "The page couldn’t be loaded.".into()),
        });
    }
}

unsafe extern "C-unwind" fn alert(
    _: &AnyObject,
    _: Sel,
    view: &AnyObject,
    message: &AnyObject,
    _frame: *mut AnyObject,
    done: &Block<dyn Fn()>,
) {
    ask(view, message, Reply::Alert(done.copy()), false);
}

unsafe extern "C-unwind" fn confirm(
    _: &AnyObject,
    _: Sel,
    view: &AnyObject,
    message: &AnyObject,
    _frame: *mut AnyObject,
    done: &Block<dyn Fn(Bool)>,
) {
    ask(view, message, Reply::Confirm(done.copy()), true);
}

fn ask(view: &AnyObject, message: &AnyObject, reply: Reply, choice: bool) {
    let Some((id, listener)) = listener_of(view) else {
        return reply.send(false);
    };
    let question = QUESTIONS.with_borrow_mut(|questions| {
        questions.last = questions.last.wrapping_add(1);
        questions.open.insert(questions.last, (id, reply));
        questions.last
    });
    listener(Said::Asked {
        question,
        // SAFETY: WebKit's own live NSString.
        text: unsafe { text_of(message) }.unwrap_or_default(),
        choice,
    });
}

unsafe fn string(text: &CStr) -> Option<Retained<AnyObject>> {
    unsafe {
        msg_send![objc2::runtime::AnyClass::get(c"NSString")?, stringWithUTF8String: text.as_ptr()]
    }
}

/// An NSString's text.
unsafe fn text_of(string: &AnyObject) -> Option<String> {
    unsafe {
        let text: *const std::ffi::c_char = msg_send![string, UTF8String];
        (!text.is_null()).then(|| CStr::from_ptr(text).to_string_lossy().into_owned())
    }
}
