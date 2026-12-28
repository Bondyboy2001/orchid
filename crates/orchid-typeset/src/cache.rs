//! Bounded LRU cache of per-file slots with ticket-based superseding so
//! queued compiles skip work once a newer edit arrives for the same file.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;

pub(crate) struct Slot<T> {
    pub(crate) ticket: AtomicU64,
    pub(crate) value: Mutex<T>,
}

impl<T> Slot<T> {
    pub(crate) fn new(value: T) -> Self {
        Self {
            ticket: AtomicU64::new(0),
            value: Mutex::new(value),
        }
    }

    pub(crate) fn next_ticket(&self) -> u64 {
        self.ticket.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub(crate) fn is_current(&self, ticket: u64) -> bool {
        self.ticket.load(Ordering::Acquire) == ticket
    }
}

pub(crate) struct SlotCache<T> {
    max_entries: usize,
    entries: HashMap<PathBuf, Arc<Slot<T>>>,
    order: VecDeque<PathBuf>,
}

impl<T> SlotCache<T> {
    pub(crate) fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(crate) fn get(&mut self, path: &Path) -> Option<Arc<Slot<T>>> {
        let slot = self.entries.get(path).cloned()?;
        self.touch(path);
        Some(slot)
    }

    pub(crate) fn get_or_insert_with(
        &mut self,
        path: &Path,
        make: impl FnOnce() -> T,
    ) -> (Arc<Slot<T>>, Vec<Arc<Slot<T>>>) {
        if let Some(slot) = self.get(path) {
            return (slot, Vec::new());
        }
        let slot = Arc::new(Slot::new(make()));
        let evicted = self.insert(path.to_path_buf(), Arc::clone(&slot));
        (slot, evicted)
    }

    pub(crate) fn insert(&mut self, path: PathBuf, slot: Arc<Slot<T>>) -> Vec<Arc<Slot<T>>> {
        if self.entries.contains_key(&path) {
            self.entries.insert(path.clone(), slot);
            self.touch(&path);
            return Vec::new();
        }
        let mut evicted = Vec::new();
        while self.order.len() >= self.max_entries {
            if let Some(old) = self.order.pop_front()
                && let Some(old_slot) = self.entries.remove(&old)
            {
                evicted.push(old_slot);
            }
        }
        self.order.push_back(path.clone());
        self.entries.insert(path, slot);
        evicted
    }

    pub(crate) fn remove(&mut self, path: &Path) -> Option<Arc<Slot<T>>> {
        self.order.retain(|p| p != path);
        self.entries.remove(path)
    }

    pub(crate) fn all(&self) -> Vec<Arc<Slot<T>>> {
        self.entries.values().cloned().collect()
    }

    pub(crate) fn take_all(&mut self) -> Vec<Arc<Slot<T>>> {
        self.order.clear();
        self.entries.drain().map(|(_, v)| v).collect()
    }

    fn touch(&mut self, path: &Path) {
        self.order.retain(|p| p != path);
        self.order.push_back(path.to_path_buf());
    }
}
