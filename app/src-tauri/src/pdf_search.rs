//! Make the vault's PDFs searchable: their text, a page at a time, read by
//! PDFKit on a low-priority thread and handed to the vault's search index.
//! Each PDF is read once; again only when it changes (the index keeps the
//! size and modified time it was read at). The first read waits until the
//! vault is indexed and a moment after, so opening the app never waits on
//! it. Scanned PDFs have no text to find; PDFs in the cloud are left until
//! they are downloaded (reading one would download it).

use std::sync::{Arc, Weak};
use std::time::Duration;

use orchid_core::{Vault, VaultEvent};
use orchid_pdf::{MOST_THREADS, background_priority, pdf_pages, pdf_pages_with};

use crate::events::next_batch;

/// How long after the vault is ready the first read starts.
const SETTLE: Duration = Duration::from_secs(2);
/// Changes are gathered this long before PDFs are looked at again.
const BATCH: Duration = Duration::from_millis(500);

/// Keep `vault`'s PDFs searchable for as long as it is open.
pub fn start(vault: &Arc<Vault>) {
    let events = vault.subscribe();
    let vault = Arc::downgrade(vault);
    let _ = std::thread::Builder::new()
        .name("pdf-search".into())
        .spawn(move || {
            background_priority();
            let ready = |v: &Weak<Vault>| v.upgrade().is_some_and(|v| v.is_ready());
            let mut settled = false;
            let mut due = ready(&vault);
            loop {
                if due {
                    if !settled {
                        std::thread::sleep(SETTLE);
                        settled = true;
                    }
                    sweep(&vault);
                }
                // Ends when the vault is closed.
                let Some(batch) = next_batch(&events, BATCH, 10_000) else {
                    return;
                };
                due = batch.iter().any(touches_pdfs) && ready(&vault);
            }
        });
}

/// Whether `event` may change which PDFs need reading: one added, changed,
/// moved or deleted (a folder's move or deletion may carry PDFs with it).
fn touches_pdfs(event: &VaultEvent) -> bool {
    match event {
        VaultEvent::IndexReady | VaultEvent::Removed { .. } | VaultEvent::Renamed { .. } => true,
        VaultEvent::Added { path, kind } => {
            *kind == orchid_core::FileKind::Folder || orchid_core::is_pdf(path)
        }
        VaultEvent::Modified { path, .. } => orchid_core::is_pdf(path),
        VaultEvent::IndexProgress { .. } | VaultEvent::Error { .. } => false,
    }
}

/// Read every PDF the index lacks or has an old copy of.
/// The vault is held only between reads, so closing it never waits on one.
fn sweep(vault: &Weak<Vault>) {
    sweep_pdfs(vault);
}

fn sweep_pdfs(vault: &Weak<Vault>) {
    let Some((root, stale)) = vault
        .upgrade()
        .and_then(|v| Some((v.root().to_path_buf(), v.stale_pdfs().ok()?)))
    else {
        return;
    };
    if !stale.gone.is_empty()
        && let Some(v) = vault.upgrade()
    {
        let _ = v.forget_pdfs(&stale.gone);
    }
    let avail = std::thread::available_parallelism().map_or(1, |n| n.get());
    let workers = stale.read.len().min(MOST_THREADS).min(avail);
    if workers <= 1 {
        for (path, stamp) in stale.read {
            // Unreadable (damaged, locked): indexed with no text, so it's
            // found by name and not read again until it changes.
            let pages = pdf_pages(&root.join(&path)).unwrap_or_default();
            let Some(v) = vault.upgrade() else {
                return;
            };
            let _ = v.index_pdf(&path, stamp, &pages);
        }
        return;
    }
    let per_pdf = (MOST_THREADS / workers).max(1);
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let root = &root;
            let read = &stale.read;
            let next = &next;
            scope.spawn(move || {
                background_priority();
                loop {
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some((path, stamp)) = read.get(i) else {
                        return;
                    };
                    let pages = pdf_pages_with(&root.join(path), per_pdf).unwrap_or_default();
                    let Some(v) = vault.upgrade() else {
                        return;
                    };
                    let _ = v.index_pdf(path, *stamp, &pages);
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_changes_that_can_move_pdfs_wake_it() {
        let modified = |path: &str| VaultEvent::Modified {
            path: path.into(),
            hash: String::new(),
            origin: orchid_core::Origin::External,
        };
        assert!(touches_pdfs(&modified("books/a.PDF")));
        assert!(!touches_pdfs(&modified("notes/a.md")));
        assert!(touches_pdfs(&VaultEvent::Renamed {
            from: "a".into(),
            to: "b".into()
        }));
        assert!(touches_pdfs(&VaultEvent::IndexReady));
        assert!(!touches_pdfs(&VaultEvent::IndexProgress {
            done: 1,
            total: 2
        }));
    }
}
