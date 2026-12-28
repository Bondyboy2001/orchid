//! What the notebook keeps of a note while it's open. All of it moves with
//! the note, and goes when it closes.

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use super::rust_cells::RustNote;
use super::session::Session;

pub(super) struct NoteState {
    name: parking_lot::Mutex<String>,
    languages: parking_lot::Mutex<HashMap<String, Arc<LanguageState>>>,
    pub rust: parking_lot::Mutex<RustNote>,
}

/// A note's cells of one language.
#[derive(Default)]
pub(super) struct LanguageState {
    /// Locked while its kernel starts.
    pub session: Mutex<Option<Arc<Session>>>,
    /// Held by a run from before it starts until it ends (see `Notebook::order`).
    pub turn: Arc<Mutex<()>>,
    /// The code of cells queued behind the next one (a run of several):
    /// their packages install with that cell's, in one go.
    pub ahead: parking_lot::Mutex<Vec<String>>,
}

impl NoteState {
    pub fn new(name: &str) -> NoteState {
        NoteState {
            name: parking_lot::Mutex::new(name.into()),
            languages: parking_lot::Mutex::default(),
            rust: parking_lot::Mutex::default(),
        }
    }

    /// The note's name now.
    pub fn name(&self) -> String {
        self.name.lock().clone()
    }

    pub fn language(&self, language: &str) -> Arc<LanguageState> {
        let mut languages = self.languages.lock();
        languages.entry(language.into()).or_default().clone()
    }

    pub fn open_language(&self, language: &str) -> Option<Arc<LanguageState>> {
        self.languages.lock().get(language).cloned()
    }

    pub fn languages(&self) -> Vec<Arc<LanguageState>> {
        self.languages.lock().values().cloned().collect()
    }

    /// The note is now `name`, which `there` had been: its languages that
    /// this one has no cells of stay.
    pub fn rename(&self, name: String, there: Option<Arc<NoteState>>) {
        *self.name.lock() = name;
        if let Some(there) = there {
            let theirs = there.languages.lock().clone();
            let mut languages = self.languages.lock();
            for (language, state) in theirs {
                languages.entry(language).or_insert(state);
            }
        }
    }
}

impl LanguageState {
    /// End its session, once started if it's starting.
    pub async fn end_session(&self) {
        if let Some(session) = self.session.lock().await.take() {
            session.shutdown().await;
        }
    }
}
