//! A formatter's process kept running between formats, quit once unused.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;

pub(super) struct Kept<T> {
    /// The process, if started; one format at a time.
    pub(super) held: tokio::sync::Mutex<Option<T>>,
    /// Formats it has done, so it quits only once unused.
    uses: AtomicU64,
    /// The pending quit, called off when another format runs.
    quit: Mutex<Option<tokio::task::AbortHandle>>,
}

impl<T> Default for Kept<T> {
    fn default() -> Self {
        Kept {
            held: tokio::sync::Mutex::new(None),
            uses: AtomicU64::new(0),
            quit: Mutex::new(None),
        }
    }
}

impl<T: Send + 'static> Kept<T> {
    pub(super) fn quit_later(self: &Arc<Self>, idle: Duration) {
        let used = self.uses.fetch_add(1, Ordering::Relaxed) + 1;
        let kept = self.clone();
        let handle = tokio::spawn(async move {
            tokio::time::sleep(idle).await;
            if kept.uses.load(Ordering::Relaxed) == used
                && let Ok(mut held) = kept.held.try_lock()
            {
                *held = None;
            }
        });
        if let Some(prev) = self.quit.lock().replace(handle.abort_handle()) {
            prev.abort();
        }
    }
}
