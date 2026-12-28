//! Change notifications from the vault to any number of subscribers.

use crossbeam_channel::{Receiver, Sender, unbounded};
use parking_lot::Mutex;
use serde::Serialize;

use crate::paths::FileKind;

/// Told of notes' text as the vault changes it or finds it changed, and of
/// moves, as they happen and in order (under the vault's lock): what keeping
/// notes' earlier versions needs. Paths are vault-relative, as on disk.
pub trait NoteObserver: Send + Sync {
    /// Whether it keeps `path`'s text: `before`, `changed` and `ready` tell
    /// only of the files it keeps.
    fn keeps(&self, path: &str) -> bool;
    /// `path` held `text` just before this vault changed it.
    fn before(&self, path: &str, text: &str);
    /// `path` now holds `text`: changed by this vault (`Local`) or found
    /// changed on disk (`External`, the first index included).
    fn changed(&self, path: &str, text: &str, origin: Origin);
    /// A file or folder moved, by this vault or on disk.
    fn moved(&self, from: &str, to: &str);
    /// A file or folder is gone, deleted by this vault or on disk.
    fn removed(&self, path: &str);
    /// A file or folder deleted from `from` is back from the vault's trash,
    /// at `to` (told before its text is).
    fn restored(&self, from: &str, to: &str);
    /// The first index has ended (or had when the observer was set), and
    /// `notes` are the vault's notes then: what changed while nothing was
    /// watching is for the observer to find. Told once, before any change
    /// after it.
    fn ready(&self, notes: Vec<String>);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// Caused by a call on this `Vault` (write, create, rename, ...).
    Local,
    /// Seen on disk: another app, git, iCloud, or the initial scan.
    External,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum VaultEvent {
    Added {
        path: String,
        kind: FileKind,
    },
    Removed {
        path: String,
    },
    Renamed {
        from: String,
        to: String,
    },
    Modified {
        path: String,
        hash: String,
        origin: Origin,
    },
    /// Not sent to the UI.
    #[cfg_attr(feature = "ts", ts(skip))]
    IndexProgress {
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        done: usize,
        #[cfg_attr(feature = "ts", ts(type = "number"))]
        total: usize,
    },
    IndexReady,
    /// A background task failed; the vault keeps running.
    Error {
        message: String,
    },
}

/// Fan-out of `VaultEvent`s to every subscriber (used by `Vault`).
#[derive(Default)]
pub struct Bus {
    subs: Mutex<Vec<Sender<VaultEvent>>>,
}

impl Bus {
    pub fn subscribe(&self) -> Receiver<VaultEvent> {
        let (tx, rx) = unbounded();
        self.subs.lock().push(tx);
        rx
    }

    /// Send to every live subscriber; dropped receivers are forgotten.
    pub fn emit(&self, event: VaultEvent) {
        self.subs.lock().retain(|s| s.send(event.clone()).is_ok());
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fan_out_and_forget_dropped() {
        let bus = Bus::default();
        let a = bus.subscribe();
        let b = bus.subscribe();
        let c = bus.subscribe();
        drop(b);
        bus.emit(VaultEvent::IndexReady);
        assert_eq!(a.try_recv().unwrap(), VaultEvent::IndexReady);
        assert_eq!(c.try_recv().unwrap(), VaultEvent::IndexReady);
    }

    #[test]
    fn serializes_with_type_tag() {
        let e = VaultEvent::Modified {
            path: "a.md".into(),
            hash: "h".into(),
            origin: Origin::Local,
        };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"type":"modified","path":"a.md","hash":"h","origin":"local"}"#
        );
    }
}
