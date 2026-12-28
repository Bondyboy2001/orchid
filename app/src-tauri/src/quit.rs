//! Quitting waits for the UI to save. A quit or window close is held back
//! and the UI is asked (`quit-requested`); it saves every note, asks about
//! anything it can't save, then calls `exit_app`. If the UI doesn't answer
//! (hung page), a second quit after a grace period goes through.
//!
//! With more than one window, each saves and calls `exit_app`; Orchid exits
//! once every window has. Closing a window other than the main one saves just
//! that window (`close-requested`), which then calls `close_window`.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

pub const EVENT: &str = "quit-requested";
/// Sent to a window other than the main one when it is being closed.
pub const CLOSE_EVENT: &str = "close-requested";
const GRACE: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct QuitGate {
    state: Mutex<(bool, Option<Instant>)>,
    /// Windows that saved and agreed to the quit under way.
    ready: Mutex<HashSet<String>>,
    /// Windows being closed (not quitting), and when that was first asked.
    closing: Mutex<HashMap<String, Instant>>,
}

impl QuitGate {
    /// The UI finished saving: let the next exit through.
    pub fn allow(&self) {
        self.state.lock().0 = true;
    }

    /// Whether to hold back a quit requested at `now` (and ask the UI).
    pub fn should_hold(&self, now: Instant) -> bool {
        let mut state = self.state.lock();
        if state.0 {
            return false;
        }
        match state.1 {
            Some(first) if now.duration_since(first) >= GRACE => false,
            Some(_) => true,
            None => {
                state.1 = Some(now);
                true
            }
        }
    }

    /// A window asked to quit at `now` without being asked to (⌘Q in it):
    /// true if no quit was under way, so the other windows must be asked.
    pub fn start(&self, now: Instant) -> bool {
        let mut state = self.state.lock();
        let first = state.1.is_none();
        state.1.get_or_insert(now);
        first
    }

    /// Window `label` saved and agreed to quit: true once all of `open` have.
    pub fn ready(&self, label: &str, open: &[String]) -> bool {
        let mut ready = self.ready.lock();
        ready.insert(label.to_owned());
        open.iter().all(|l| ready.contains(l))
    }

    /// Whether to hold back closing window `label` at `now` (and ask it to
    /// save first): like `should_hold`, a hung window closes on a late retry.
    pub fn should_hold_close(&self, label: &str, now: Instant) -> bool {
        if self.state.lock().0 {
            return false;
        }
        let mut closing = self.closing.lock();
        match closing.get(label) {
            Some(first) if now.duration_since(*first) >= GRACE => false,
            Some(_) => true,
            None => {
                closing.insert(label.to_owned(), now);
                true
            }
        }
    }

    /// Window `label` is gone.
    pub fn closed(&self, label: &str) {
        self.closing.lock().remove(label);
        self.ready.lock().remove(label);
    }

    /// The UI decided not to quit or close (the user cancelled): start over.
    pub fn reset(&self) {
        *self.state.lock() = (false, None);
        self.ready.lock().clear();
        self.closing.lock().clear();
    }
}

/// The UI has saved everything: quit for real.
#[tauri::command]
pub fn exit_app<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::Window<R>,
    gate: tauri::State<'_, QuitGate>,
) {
    use tauri::Emitter as _;
    use tauri::Manager as _;
    let now = Instant::now();
    // A quit asked in this window (⌘Q): the other windows save too.
    if gate.start(now) {
        for other in app.windows().into_keys().filter(|l| l != window.label()) {
            let _ = app.emit_to(other.as_str(), EVENT, ());
        }
    }
    let open: Vec<String> = app.windows().into_keys().collect();
    // Exit once every window has saved, or when one that hasn't is hung (a
    // quit asked again after the grace period).
    if gate.ready(window.label(), &open) || !gate.should_hold(now) {
        gate.allow();
        app.exit(0);
    }
}

/// The user cancelled a quit (e.g. to deal with a note that couldn't be saved).
#[tauri::command]
pub fn cancel_quit(gate: tauri::State<'_, QuitGate>) {
    gate.reset();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_until_allowed_or_a_late_second_request() {
        let gate = QuitGate::default();
        let t0 = Instant::now();
        assert!(gate.should_hold(t0));
        assert!(
            gate.should_hold(t0 + Duration::from_secs(1)),
            "repeat within grace still waits for the UI"
        );
        assert!(
            !gate.should_hold(t0 + Duration::from_secs(6)),
            "hung UI: second quit goes through"
        );
        gate.reset();
        assert!(gate.should_hold(t0 + Duration::from_secs(7)));
        gate.allow();
        assert!(!gate.should_hold(t0 + Duration::from_secs(7)));
    }

    #[test]
    fn quits_once_every_window_is_ready() {
        let gate = QuitGate::default();
        let open = ["main".to_owned(), "window-1".to_owned()];
        assert!(
            gate.start(Instant::now()),
            "a quit from a window asks the others"
        );
        assert!(!gate.start(Instant::now()), "but only once");
        assert!(!gate.ready("window-1", &open));
        assert!(gate.ready("main", &open));
        gate.reset();
        assert!(!gate.ready("main", &open), "a cancel forgets who was ready");
    }

    #[test]
    fn holds_a_window_close_until_saved_or_a_late_retry() {
        let gate = QuitGate::default();
        let t0 = Instant::now();
        assert!(gate.should_hold_close("window-1", t0));
        assert!(gate.should_hold_close("window-1", t0 + Duration::from_secs(1)));
        assert!(!gate.should_hold_close("window-1", t0 + Duration::from_secs(6)));
        gate.closed("window-1");
        assert!(gate.should_hold_close("window-1", t0 + Duration::from_secs(7)));
    }
}
