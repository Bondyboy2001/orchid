//! The page's cells: which are running, and which were stopped.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use parking_lot::Mutex;

use super::session::Session;
use crate::run::{CELL_RUN, Runs};

/// How many ended runs `Cells::finished` remembers.
const FINISHED_KEPT: usize = 256;

/// A cell run as the page knows it: the page load and its id there, which a
/// reloaded page counts again from 1.
pub(super) type Key = (u32, u32);

/// A cell being run, with the run's own number (see `Notebook::seq`).
pub(super) enum Running {
    Kernel(Arc<Session>, u32),
    Fresh(u32),
    /// Rust built or run without a session, until this is set.
    Batch(Arc<AtomicBool>),
}

#[derive(Default)]
pub(super) struct Cells {
    /// Counts page loads, so a reloaded page's cell ids are its own.
    page: AtomicU32,
    /// Held to look at `stopped` and `finished` too, so a stop can't fall
    /// between them.
    running: Mutex<HashMap<Key, Running>>,
    /// Cells stopped before they started.
    stopped: Mutex<HashSet<Key>>,
    /// The latest runs to end: a stop that comes after the end is ignored.
    finished: Mutex<VecDeque<Key>>,
}

impl Cells {
    pub fn page(&self) -> u32 {
        self.page.load(Ordering::SeqCst)
    }

    pub fn key(&self, cell_id: u32) -> Key {
        (self.page(), cell_id)
    }

    /// `key` is to run (again): a stop from now on is this run's.
    pub fn begin(&self, key: Key) {
        self.finished.lock().retain(|k| *k != key);
    }

    /// `key` runs as `running`; false if it was stopped before it did.
    pub fn run_as(&self, key: Key, running: Running) -> bool {
        self.running.lock().insert(key, running);
        !self.take_stop(key)
    }

    /// Whether `key` was stopped before it ran as anything.
    pub fn take_stop(&self, key: Key) -> bool {
        self.stopped.lock().remove(&key)
    }

    /// `key` runs as nothing for now.
    pub fn leave(&self, key: Key) {
        self.running.lock().remove(&key);
    }

    pub fn end(&self, runs: &Runs, key: Key) {
        let mut running = self.running.lock();
        if let Some(Running::Fresh(run)) = running.remove(&key) {
            runs.forget(CELL_RUN | run); // a stop that came as it ended
        }
        self.stopped.lock().remove(&key);
        let mut finished = self.finished.lock();
        finished.push_back(key);
        if finished.len() > FINISHED_KEPT {
            finished.pop_front();
        }
    }

    /// Stop `key`, running or not yet started; once it has ended, nothing.
    /// One in a session is left to the caller to interrupt.
    pub fn stop(&self, runs: &Runs, key: Key) -> Option<(Arc<Session>, u32)> {
        let running = self.running.lock();
        match running.get(&key) {
            Some(Running::Kernel(session, run)) => return Some((session.clone(), *run)),
            Some(Running::Fresh(run)) => runs.stop(CELL_RUN | run),
            Some(Running::Batch(cancel)) => cancel.store(true, Ordering::Relaxed),
            None if !self.finished.lock().contains(&key) => {
                self.stopped.lock().insert(key);
            }
            None => {}
        }
        None
    }

    /// The session `key` runs in, and its run's number there.
    pub fn session(&self, key: Key) -> Option<(Arc<Session>, u32)> {
        match self.running.lock().get(&key) {
            Some(Running::Kernel(session, run)) => Some((session.clone(), *run)),
            _ => None,
        }
    }

    /// The page reloaded: the old one's cells stop (nothing shows them). One
    /// in a session ends as its kernel does.
    pub fn reload(&self, runs: &Runs) {
        self.page.fetch_add(1, Ordering::SeqCst);
        self.stopped.lock().clear();
        for running in self.running.lock().values() {
            match running {
                Running::Fresh(run) => runs.stop(CELL_RUN | run),
                Running::Batch(cancel) => cancel.store(true, Ordering::Relaxed),
                Running::Kernel(..) => {}
            }
        }
    }
}
