//! macOS's part of `web_sleep.rs`.
//!
//! WebKit can't be left to end the processes: one out of sight for some seconds
//! is suspended, and stays (126 MB of a 165 MB page) though its page was let go
//! of or its tab closed; so do those of the pages before it, kept for Back
//! (~70 MB each). So a tab's processes are noted, and ended here.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::{AnyObject, Bool};
use objc2::{msg_send, sel};
use tauri::{Manager, Runtime, Webview};

/// How long a closed tab's page has to finish by itself, as one on screen does.
const CLOSE_GRACE: Duration = Duration::from_secs(5);

/// A page's process. Its number is given to another once it's gone, so when it
/// started tells them apart.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Process {
    pid: libc::pid_t,
    started: (u64, u64),
}

impl Process {
    fn running(pid: libc::pid_t) -> Option<Self> {
        if pid <= 0 {
            return None;
        }
        let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: plain numbers, for which zero is a value; the kernel fills in
        // at most `size` bytes of them.
        let (got, info) = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let into = (&raw mut info).cast();
            let got = libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, into, size);
            (got, info)
        };
        (got == size).then_some(Self {
            pid,
            started: (info.pbi_start_tvsec, info.pbi_start_tvusec),
        })
    }

    fn end(self) {
        if Self::running(self.pid) == Some(self) {
            // SAFETY: a signal to a process just seen to be the one noted.
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
    }
}

/// The process `webview`'s page runs in. On the main thread.
fn process_of<R: Runtime>(webview: &Webview<R>) -> Option<Process> {
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = webview.with_webview(move |wv| {
        let view = wv.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        // SAFETY: `inner()` is a live WKWebView, on the main thread; the
        // private property, a `pid_t`, is checked for.
        let pid: libc::pid_t = unsafe {
            let has: Bool = msg_send![view, respondsToSelector: sel!(_webProcessIdentifier)];
            if !has.as_bool() {
                return;
            }
            msg_send![view, _webProcessIdentifier]
        };
        let _ = tx.send(pid);
    });
    // Run already, as this is the main thread.
    rx.try_recv().ok().and_then(Process::running)
}

thread_local! {
    /// Those each web view's pages ran in, the ones kept for Back too, by its
    /// label.
    static PROCESSES: RefCell<HashMap<String, HashSet<Process>>> = RefCell::default();
}

/// A page of `webview` started or finished loading: another site's runs in
/// another process.
pub fn loaded<R: Runtime>(webview: &Webview<R>) {
    let now = process_of(webview);
    PROCESSES.with_borrow_mut(|all| {
        let its = all.entry(webview.label().to_string()).or_default();
        its.retain(|p| Process::running(p.pid) == Some(*p));
        its.extend(now);
    });
}

/// Those `webview`'s pages ran in, no longer noted.
fn take_processes<R: Runtime>(webview: &Webview<R>) -> HashSet<Process> {
    let now = process_of(webview);
    let mut its = PROCESSES
        .with_borrow_mut(|all| all.remove(webview.label()))
        .unwrap_or_default();
    its.extend(now);
    its
}

/// Have the page's process ended, unless something would be lost: it's loading or
/// saving a file, plays sound or video or is partway through some, uses the camera or
/// microphone, waits for an answer, came of a form sent, or holds something
/// typed.
pub fn look<R: Runtime>(webview: &Webview<R>, turn: u64) {
    // A suspended page answers nothing until a script is run in it, which
    // starts it for a few seconds.
    let site = webview.clone();
    let _ = webview.eval_with_callback("0", move |_| {
        let asked = site.clone();
        let _ = site
            .app_handle()
            .run_on_main_thread(move || look_awake(&asked, turn));
    });
}

fn look_awake<R: Runtime>(webview: &Webview<R>, turn: u64) {
    let site = webview.clone();
    let _ = webview.with_webview(move |wv| {
        let view = wv.inner() as *mut AnyObject;
        if view.is_null() || crate::web_delegate::asking(site.label()) {
            return;
        }
        // SAFETY: `inner()` is a live WKWebView, on the main thread. The
        // private method is checked for; the others are macOS 12's.
        unsafe {
            let has: Bool =
                msg_send![view, respondsToSelector: sel!(_killWebContentProcessAndResetState)];
            let loading: Bool = msg_send![view, isLoading];
            let audible = {
                let has: Bool = msg_send![view, respondsToSelector: sel!(_isPlayingAudio)];
                has.as_bool() && {
                    let playing: Bool = msg_send![view, _isPlayingAudio];
                    playing.as_bool()
                }
            };
            let camera: isize = msg_send![view, cameraCaptureState];
            let microphone: isize = msg_send![view, microphoneCaptureState];
            let Some(url) = crate::web_delegate::address_of(&*view) else {
                return;
            };
            if !has.as_bool()
                || audible
                || loading.as_bool()
                || camera != 0
                || microphone != 0
                || super::kept(site.label(), &url)
            {
                return;
            }
            let answer = RcBlock::new(move |state: isize| {
                // `WKMediaPlaybackStateNone`; or `Playing` or `Paused`, both
                // said of a film never started, so the page is looked at.
                match state {
                    0 => super::ask(&site, turn, "false"),
                    1 | 2 => super::ask(&site, turn, "true"),
                    _ => {}
                }
            });
            let _: () = msg_send![view, requestMediaPlaybackStateWithCompletionHandler: &*answer];
        }
    });
}

/// End the page's processes; the web view stays.
pub fn end<R: Runtime>(webview: &Webview<R>) {
    let processes = take_processes(webview);
    let _ = webview.with_webview(|wv| {
        let view = wv.inner() as *mut AnyObject;
        if !view.is_null() {
            // SAFETY: as in `look`, which saw that it has the method.
            let _: () = unsafe { msg_send![view, _killWebContentProcessAndResetState] };
        }
    });
    processes.into_iter().for_each(Process::end);
}

/// A page's process ended: Tauri's way with one that crashed, unless it was
/// ended here.
pub fn ended<R: Runtime>(webview: &Webview<R>) {
    let asleep =
        super::TABS.with_borrow(|tabs| tabs.get(webview.label()).is_some_and(|t| t.asleep));
    if !asleep {
        let _ = webview.reload();
    }
}

/// `webview` is closing: what of its processes is left a little later is ended.
pub fn closing<R: Runtime>(webview: &Webview<R>) {
    let processes = take_processes(webview);
    if processes.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(CLOSE_GRACE).await;
        processes.into_iter().for_each(Process::end);
    });
}

#[cfg(test)]
mod tests {
    use super::Process;

    #[test]
    fn only_the_process_noted_is_ended() {
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let noted = Process::running(child.id() as i32).unwrap();
        // Its number, but another's start: one that took the number since.
        let other = Process {
            started: (noted.started.0 - 1, noted.started.1),
            ..noted
        };
        other.end();
        assert!(child.try_wait().unwrap().is_none());
        noted.end();
        assert!(!child.wait().unwrap().success());
        assert!(Process::running(child.id() as i32).is_none());
        noted.end();
        assert!(Process::running(0).is_none());
    }
}
