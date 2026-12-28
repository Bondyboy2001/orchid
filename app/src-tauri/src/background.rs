//! What Orchid lets go of while it's in the background.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Runtime};

/// How long Orchid is left in the background before its pages give memory
/// back. Only on a Mac: WebKitGTK's own release gives back 20 MB of 370
/// (measured 2026-12-25), and takes a program inside WebKit to ask for it.
const TRIM_AFTER: Duration = Duration::from_secs(30);

/// How long before the pages are told to let go of what takes seconds to get
/// back (a Lean file's checker, ~570 MB with Mathlib; the copilot's agent).
const REST_AFTER: Duration = Duration::from_secs(5 * 60);

/// Tells the pages Orchid has been in the background for `REST_AFTER`, or is
/// back in front.
const EVENT: &str = "orchid:background";

struct Background {
    /// Whether the pages were last told it's in the background.
    resting: AtomicBool,
    /// Counts the windows' focus changes: a wait since an older one is off.
    changes: AtomicU64,
}

static BACKGROUND: Background = Background::new();

/// A window of Orchid's came to the front or left it (or Orchid started, with
/// none in front yet). Once none has been in front for `TRIM_AFTER`, every page
/// gives back the memory it can, and after `REST_AFTER` rests.
pub fn focus_changed<R: Runtime>(app: &AppHandle<R>, focused: bool) {
    BACKGROUND.focus_changed(app, focused, TRIM_AFTER, REST_AFTER);
}

impl Background {
    const fn new() -> Self {
        Self {
            resting: AtomicBool::new(false),
            changes: AtomicU64::new(0),
        }
    }

    fn focus_changed<R: Runtime>(
        &'static self,
        app: &AppHandle<R>,
        focused: bool,
        trim_after: Duration,
        rest_after: Duration,
    ) {
        let change = self.changes.fetch_add(1, Ordering::Relaxed) + 1;
        if focused {
            if self.resting.swap(false, Ordering::Relaxed) {
                let _ = app.emit(EVENT, false);
            }
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(trim_after).await;
            if self.changes.load(Ordering::Relaxed) != change {
                return;
            }
            #[cfg(target_os = "macos")]
            tauri::Manager::webviews(&app)
                .values()
                .for_each(crate::macos::release_memory);
            tokio::time::sleep(rest_after.saturating_sub(trim_after)).await;
            if self.changes.load(Ordering::Relaxed) == change
                && !self.resting.swap(true, Ordering::Relaxed)
            {
                let _ = app.emit(EVENT, true);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Receiver, channel};

    use tauri::Listener;
    use tauri::test::{MockRuntime, mock_app};

    use super::*;

    const TRIM: Duration = Duration::from_millis(20);
    const REST: Duration = Duration::from_millis(100);
    const LONG: Duration = Duration::from_secs(5);

    fn told(app: &AppHandle<MockRuntime>) -> Receiver<String> {
        let (send, got) = channel();
        app.listen_any(EVENT, move |e| {
            let _ = send.send(e.payload().to_string());
        });
        got
    }

    #[test]
    fn pages_rest_once_no_window_is_in_front_and_wake_when_one_is() {
        static B: Background = Background::new();
        let app = mock_app();
        let app = app.handle();
        let got = told(app);
        B.focus_changed(app, false, TRIM, REST);
        assert_eq!(got.recv_timeout(LONG).unwrap(), "true");
        // Another window losing the focus tells them nothing new.
        B.focus_changed(app, false, TRIM, REST);
        assert!(got.recv_timeout(REST * 3).is_err());
        B.focus_changed(app, true, TRIM, REST);
        assert_eq!(got.recv_timeout(LONG).unwrap(), "false");
    }

    #[test]
    fn coming_back_in_time_or_going_to_another_window_rests_nothing() {
        static B: Background = Background::new();
        let app = mock_app();
        let app = app.handle();
        let got = told(app);
        B.focus_changed(app, false, TRIM, REST);
        B.focus_changed(app, true, TRIM, REST);
        assert!(got.recv_timeout(REST * 3).is_err());
    }
}
