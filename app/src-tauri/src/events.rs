//! Forward a vault's events to the UI as `vault-events`, in batches: a first
//! index produces one event per file, and sending tens of thousands of
//! separate messages would make the UI re-render for each one.

use std::sync::Arc;
use std::time::{Duration, Instant};

use crossbeam_channel::Receiver;
use orchid_core::{Vault, VaultEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use orchid_run::notebook::Notebook;
use orchid_run::run::Runs;

pub const EVENT: &str = "vault-events";
/// A window saved a PDF, which any other showing it then shows anew.
pub const PDF_WRITTEN_EVENT: &str = "pdf-written";
const WINDOW: Duration = Duration::from_millis(30);
const MAX_BATCH: usize = 2000;

/// Wait for one event, then gather whatever else arrives within `window`
/// (at most `max`). `None` once the vault is gone.
pub fn next_batch(
    events: &Receiver<VaultEvent>,
    window: Duration,
    max: usize,
) -> Option<Vec<VaultEvent>> {
    let first = events.recv().ok()?;
    let deadline = Instant::now() + window;
    let mut batch = vec![first];
    while batch.len() < max {
        let Ok(e) = events.recv_timeout(deadline.saturating_duration_since(Instant::now())) else {
            break;
        };
        batch.push(e);
    }
    Some(batch)
}

/// Subscribe now (the UI calls `is_ready` afterwards, so `indexReady` can't
/// be missed) and forward on a thread that ends when the vault is dropped.
/// A background `Error` (e.g. the watcher failed) triggers a full rescan.
pub fn forward<R: Runtime>(app: AppHandle<R>, vault: &Arc<Vault>) {
    let events = vault.subscribe();
    let vault = Arc::downgrade(vault);
    std::thread::spawn(move || {
        while let Some(mut batch) = next_batch(&events, WINDOW, MAX_BATCH) {
            if let Some(v) = vault.upgrade() {
                follow_notes(&app, v.root(), &batch);
            }
            let failed = batch.iter().any(|e| matches!(e, VaultEvent::Error { .. }));
            // The UI shows no index progress (tests and tools wait on it).
            batch.retain(|e| !matches!(e, VaultEvent::IndexProgress { .. }));
            if !batch.is_empty() {
                let _ = app.emit(EVENT, &batch);
            }
            if failed && let Some(v) = vault.upgrade() {
                let _ = v.rescan();
            }
        }
    });
}

/// Notes' environments go where their notes do: deleted with them, moved
/// with them, whether Orchid or something else did it.
fn follow_notes<R: Runtime>(app: &AppHandle<R>, root: &std::path::Path, batch: &[VaultEvent]) {
    let added: Vec<std::path::PathBuf> = batch
        .iter()
        .filter_map(|e| match e {
            VaultEvent::Added { path, .. } => Some(root.join(path)),
            _ => None,
        })
        .collect();
    // A folder another app moved goes as removals and additions: its notes
    // keep their environments. Moved first, before any removal deletes them.
    if let Some(notebook) = app.try_state::<Notebook>() {
        for event in batch {
            if let VaultEvent::Removed { path } = event
                && let Some(to) = notebook.moved_envs(&root.join(path), &added)
            {
                notebook.rename_envs(&root.join(path), &to);
            }
        }
    }
    let mut removed: Vec<(String, std::path::PathBuf)> = Vec::new();
    for event in batch {
        match event {
            VaultEvent::Removed { path } => {
                removed.push((path.clone(), root.join(path)));
            }
            VaultEvent::Renamed { from, to } => {
                if let Some(notebook) = app.try_state::<Notebook>() {
                    notebook.rename_envs(&root.join(from), &root.join(to));
                }
            }
            _ => {}
        }
    }
    if !removed.is_empty() {
        let app = app.clone();
        orchid_api::rt::spawn(async move {
            if let (Some(notebook), Some(runs)) =
                (app.try_state::<Notebook>(), app.try_state::<Runs>())
            {
                for (path, disk) in removed {
                    notebook.deleted(&runs, &path, &disk).await;
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossbeam_channel::unbounded;

    #[test]
    fn gathers_a_burst_into_one_batch_and_ends_when_closed() {
        let (tx, rx) = unbounded();
        for _ in 0..5 {
            tx.send(VaultEvent::IndexReady).unwrap();
        }
        assert_eq!(
            next_batch(&rx, Duration::from_millis(20), 100)
                .unwrap()
                .len(),
            5
        );
        for _ in 0..5 {
            tx.send(VaultEvent::IndexReady).unwrap();
        }
        assert_eq!(
            next_batch(&rx, Duration::from_millis(20), 3).unwrap().len(),
            3,
            "capped"
        );
        assert_eq!(
            next_batch(&rx, Duration::from_millis(20), 3).unwrap().len(),
            2
        );
        drop(tx);
        assert!(next_batch(&rx, Duration::from_millis(20), 3).is_none());
    }
}
