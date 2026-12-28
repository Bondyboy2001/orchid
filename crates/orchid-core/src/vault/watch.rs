//! Folder watcher. FSEvents coalesces and reorders events, so their kinds are
//! not trusted: every reported path is reconciled against disk, and a file
//! that vanished while an unindexed file with identical content appeared is
//! treated as a rename (keeping links attached).

use std::collections::BTreeSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, DebouncedEventBatch, Debouncer, new_debouncer};

use super::Inner;
use crate::events::{Origin, VaultEvent};
use crate::index::{Hash, LinkScope};
use crate::paths::{self, FileKind};
use crate::sync::{self, Scope};
use crate::{Error, Result};

#[cfg(test)]
thread_local! {
    /// Appeared files `detect_renames` read and hashed on this thread.
    pub(crate) static HASHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Keeps the watcher running; dropping it stops watching.
pub(crate) struct WatchHandle {
    _debouncer: Debouncer<RecommendedWatcher>,
}

pub(crate) fn start(inner: Arc<Inner>) -> Result<WatchHandle> {
    let weak: Weak<Inner> = Arc::downgrade(&inner);
    let mut debouncer = new_debouncer(
        Duration::from_millis(100),
        move |res: DebounceEventResult| {
            let Some(inner) = weak.upgrade() else { return };
            if let Err(e) = inner.on_fs_events(res) {
                inner.bus.emit(VaultEvent::Error {
                    message: e.to_string(),
                });
            }
        },
    )
    .map_err(|e| Error::Watch(e.to_string()))?;
    debouncer
        .watcher()
        .watch(&inner.root, RecursiveMode::Recursive)
        .map_err(|e| Error::Watch(e.to_string()))?;
    Ok(WatchHandle {
        _debouncer: debouncer,
    })
}

impl Inner {
    pub(crate) fn on_fs_events(&self, res: DebounceEventResult) -> Result<()> {
        let Ok(DebouncedEventBatch::Events(events)) = res else {
            // The watcher lost track or requested a rescan: fall back to a full rescan.
            return self.rescan();
        };
        if !events.is_empty() && events.iter().all(|e| e.path == self.root) {
            return self.rescan();
        }
        let mut touched: BTreeSet<String> = events
            .iter()
            .filter_map(|e| paths::to_rel(&self.root, &e.path))
            .filter(|p| !paths::is_ignored(p))
            .collect();
        if touched.is_empty() {
            return Ok(());
        }
        let _g = self.lock_mutate();
        // An event may name a file as it was spelled before a case-only
        // rename: that spelling is gone, and the one on disk is looked at.
        let respelled: Vec<String> = touched
            .iter()
            .filter_map(|p| sync::respelled(&self.root, p))
            .collect();
        touched.extend(respelled);
        self.detect_renames(&mut touched)?;
        if !touched.is_empty() {
            let list: Vec<String> = touched.into_iter().collect();
            self.sync(Scope::Paths(&list), Origin::External)?;
        }
        Ok(())
    }

    /// Pair vanished indexed files with new moved files and apply them as
    /// moves. First matches in O(1) by `(dev, ino)` without reading disk (fast
    /// for large PDFs and empty files); falls back to content hashing for
    /// copy+delete moves. Paired paths are removed from `touched`.
    fn detect_renames(&self, touched: &mut BTreeSet<String>) -> Result<()> {
        let paths_vec: Vec<String> = touched.iter().cloned().collect();
        let stamps = self.index.stamps_for_paths(&paths_vec)?;
        let mut gone_by_ino: std::collections::HashMap<(u64, u64), (String, FileKind)> =
            std::collections::HashMap::new();
        let mut gone_by_size: std::collections::HashMap<(u64, &'static str), Vec<(String, Hash)>> =
            std::collections::HashMap::new();
        let mut appeared: Vec<(String, FileKind, u64, u64, u64)> = Vec::new();
        for p in &paths_vec {
            match (stamps.get(p), sync::stat_as_spelled(&self.root, p)) {
                (Some(s), None) if s.kind != FileKind::Folder => {
                    if s.ino != 0 {
                        gone_by_ino.insert((s.dev, s.ino), (p.clone(), s.kind));
                    }
                    if s.size > 0
                        && let Some(h) = s.hash
                    {
                        gone_by_size
                            .entry((s.size, paths::kind_of_file(p).as_str()))
                            .or_default()
                            .push((p.clone(), h));
                    }
                }
                (None, Some(e)) if e.kind != FileKind::Folder && e.mtime_ns != sync::DATALESS => {
                    appeared.push((p.clone(), e.kind, e.size, e.dev, e.ino));
                }
                _ => {}
            }
        }
        let mut matched: Vec<(String, String)> = Vec::new();
        let mut remaining_appeared: Vec<(String, u64)> = Vec::new();
        let mut matched_old: std::collections::HashSet<String> = std::collections::HashSet::new();
        for (new, kind, size, dev, ino) in appeared {
            if ino != 0
                && let Some((old, old_kind)) = gone_by_ino.get(&(dev, ino))
                && *old_kind == kind
            {
                let old = old.clone();
                gone_by_ino.remove(&(dev, ino));
                matched_old.insert(old.clone());
                matched.push((old, new));
                continue;
            }
            if size > 0 {
                remaining_appeared.push((new, size));
            }
        }
        if !matched_old.is_empty() && !remaining_appeared.is_empty() {
            for bucket in gone_by_size.values_mut() {
                bucket.retain(|(o, _)| !matched_old.contains(o));
            }
        }
        for (new, size) in remaining_appeared {
            let kind = paths::kind_of_file(&new).as_str();
            let Some(bucket) = gone_by_size.get_mut(&(size, kind)) else {
                continue;
            };
            if bucket.is_empty() {
                continue;
            }
            #[cfg(test)]
            HASHED.with(|n| n.set(n.get() + 1));
            let Ok(mut file) = std::fs::File::open(self.root.join(&new)) else {
                continue;
            };
            let mut hasher = blake3::Hasher::new();
            if hasher.update_reader(&mut file).is_err() {
                continue;
            }
            let hash: Hash = hasher.finalize().into();
            let Some(i) = bucket.iter().position(|(_, h)| *h == hash) else {
                continue;
            };
            let (old, _) = bucket.swap_remove(i);
            matched.push((old, new));
        }
        if matched.is_empty() {
            return Ok(());
        }
        self.note_touched(
            matched
                .iter()
                .flat_map(|(old, new)| [old.as_str(), new.as_str()]),
        );
        let (srcs, keys) = self.with_search_dirty(|| {
            self.index.write(|tx| {
                for (old, new) in &matched {
                    tx.rename(old, new)?;
                }
                Ok(())
            })?;
            self.remap_moved_files(&matched)
        })?;
        for (old, new) in &matched {
            self.note_moved(old, new);
            self.bus.emit(VaultEvent::Renamed {
                from: old.clone(),
                to: new.clone(),
            });
            touched.remove(old);
            touched.remove(new);
        }
        self.index
            .resolve_links(&self.resolver.read(), &LinkScope::Targeted { srcs, keys })?;
        Ok(())
    }
}
