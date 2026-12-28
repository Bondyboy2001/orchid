//! Generic bounded LRU cache supporting O(1) amortized count and/or byte-budget eviction
//! via generation-stamped queue entries and a running byte total.

use std::borrow::Borrow;
use std::collections::{HashMap, VecDeque};
use std::hash::Hash;

struct Slot<V> {
    value: V,
    stamp: u64,
    bytes: usize,
}

pub(crate) struct LruCache<K, V> {
    max_entries: usize,
    max_bytes: usize,
    entries: HashMap<K, Slot<V>>,
    order: VecDeque<(K, u64)>,
    total_bytes: usize,
    tick: u64,
}

impl<K: Eq + Hash + Clone, V> LruCache<K, V> {
    pub(crate) fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            tick: 0,
        }
    }

    pub(crate) fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    fn next_stamp(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    fn compact_if_needed(&mut self) {
        if self.order.len() > self.entries.len().saturating_mul(4).saturating_add(64) {
            let entries = &self.entries;
            self.order
                .retain(|(k, g)| entries.get(k).is_some_and(|s| s.stamp == *g));
        }
    }

    pub(crate) fn get<Q>(&mut self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let stored_key = self.entries.get_key_value(key)?.0;
        if self.order.back().is_none_or(|(k, _)| k.borrow() != key) {
            let stored_key = stored_key.clone();
            let stamp = self.next_stamp();
            self.entries.get_mut(key)?.stamp = stamp;
            self.order.push_back((stored_key, stamp));
            self.compact_if_needed();
        }
        self.entries.get(key).map(|s| &s.value)
    }

    pub(crate) fn get_mut<Q>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.entries.get_mut(key).map(|s| &mut s.value)
    }

    pub(crate) fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let slot = self.entries.remove(key)?;
        self.total_bytes = self.total_bytes.saturating_sub(slot.bytes);
        self.compact_if_needed();
        Some(slot.value)
    }

    fn pop_lru(&mut self) -> Option<(K, Slot<V>)> {
        while let Some((old_key, old_stamp)) = self.order.pop_front() {
            let matches = self
                .entries
                .get(&old_key)
                .is_some_and(|s| s.stamp == old_stamp);
            if matches {
                let slot = self.entries.remove(&old_key)?;
                self.total_bytes = self.total_bytes.saturating_sub(slot.bytes);
                return Some((old_key, slot));
            }
        }
        None
    }

    pub(crate) fn insert_with_budget(&mut self, key: K, value: V, incoming_bytes: usize) {
        let stamp = self.next_stamp();
        if let Some(existing) = self.entries.get_mut(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(existing.bytes);
            existing.value = value;
            existing.stamp = stamp;
            existing.bytes = incoming_bytes;
            self.total_bytes = self.total_bytes.saturating_add(incoming_bytes);
            self.order.push_back((key, stamp));
            self.compact_if_needed();
            return;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.max_entries
                || (self.max_bytes < usize::MAX
                    && self.total_bytes.saturating_add(incoming_bytes) > self.max_bytes))
        {
            if self.pop_lru().is_none() {
                break;
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(incoming_bytes);
        self.order.push_back((key.clone(), stamp));
        self.entries.insert(
            key,
            Slot {
                value,
                stamp,
                bytes: incoming_bytes,
            },
        );
        self.compact_if_needed();
    }

    /// Re-sync cached byte totals after an entry grows in place (e.g. a Parquet
    /// table decoding row groups after open) and evict oldest other entries
    /// until the global byte budget is respected.
    pub(crate) fn enforce_budget<F>(&mut self, mut size_of: F, keep: Option<&K>)
    where
        F: FnMut(&V) -> usize,
    {
        if self.max_bytes == usize::MAX {
            return;
        }
        let mut total = 0usize;
        for slot in self.entries.values_mut() {
            slot.bytes = size_of(&slot.value);
            total = total.saturating_add(slot.bytes);
        }
        self.total_bytes = total;
        if self.total_bytes <= self.max_bytes {
            return;
        }
        let mut skipped: Vec<(K, u64)> = Vec::new();
        while self.total_bytes > self.max_bytes && self.entries.len() > 1 {
            let Some((old_key, old_stamp)) = self.order.pop_front() else {
                break;
            };
            let matches = self
                .entries
                .get(&old_key)
                .is_some_and(|s| s.stamp == old_stamp);
            if !matches {
                continue;
            }
            if keep.is_some_and(|k| k == &old_key) {
                skipped.push((old_key, old_stamp));
                continue;
            }
            if let Some(slot) = self.entries.remove(&old_key) {
                self.total_bytes = self.total_bytes.saturating_sub(slot.bytes);
            }
        }
        for pair in skipped.into_iter().rev() {
            self.order.push_front(pair);
        }
    }

    pub(crate) fn values(&self) -> impl Iterator<Item = &V> {
        self.entries.values().map(|s| &s.value)
    }

    pub(crate) fn retain(&mut self, mut keep: impl FnMut(&K, &mut V) -> bool) {
        let mut total = 0usize;
        self.entries.retain(|k, slot| {
            let kept = keep(k, &mut slot.value);
            if kept {
                total = total.saturating_add(slot.bytes);
            }
            kept
        });
        self.total_bytes = total;
        self.compact_if_needed();
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}
