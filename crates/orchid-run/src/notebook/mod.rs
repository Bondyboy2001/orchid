//! Notebook cells: run a note's code blocks in Jupyter kernels, one session
//! per (note, language), or fresh through Run file when a language has no
//! kernel. Everything Orchid writes goes under its cache, never the vault.

mod cells;
pub mod convert;
pub mod envs;
pub mod kernels;
mod label;
mod leftovers;
mod magic;
mod note_state;
pub mod output;
mod packages;
mod panic;
mod rust_batch;
mod rust_cells;
mod rust_package;
mod rust_source;
pub mod session;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant, SystemTime};

use tokio::sync::Mutex;

use crate::languages;
use crate::run::{CELL_RUN, Runs, kill_group, millis_since, scene_source};
use cells::{Cells, Key, Running};
use kernels::Kernel;
#[cfg(test)]
pub(crate) use label::magic_first;
pub(crate) use magic::has_magic;
use note_state::{LanguageState, NoteState};
use orchid_api::error::{CmdError, CmdResult};
pub use output::{BatchCellResult, CellExit, CellOutput, CellStatus};
use rust_cells::{Place, RustCells};
pub(crate) use rust_package::{file_line as package_file_line, package_body};
pub(crate) use rust_source::evcxr_command;
use session::{Groups, Session};

/// Snippet that deletes top-level `names` from a live session, for the
/// languages that support clean global removal (Python, R). JS/TS `let`/`const`
/// bindings aren't on `globalThis`, so they are intentionally omitted.
pub(crate) fn forget_code(language: &str, names: &[String]) -> Option<String> {
    let encoded: Vec<String> = names
        .iter()
        .filter(|n| !n.is_empty())
        .filter_map(|n| serde_json::to_string(n).ok())
        .collect();
    if encoded.is_empty() {
        return None;
    }
    let joined = encoded.join(", ");
    match language {
        "python" => Some(format!(
            "for _orchid_name in [{joined}]:\n    globals().pop(_orchid_name, None)\ndel _orchid_name"
        )),
        "r" => Some(format!(
            "rm(list = intersect(c({joined}), ls(all.names = TRUE)))"
        )),
        _ => None,
    }
}

/// How long a look for kernels that found none for a language stands, so
/// cells without a kernel don't read the kernel folders on every run.
const RESCAN_AFTER: Duration = Duration::from_secs(2);
/// How long a failure to make Orchid's Python environment stands before a
/// run tries again (it may have been offline).
const PYTHON_RETRY_AFTER: Duration = Duration::from_secs(60);

/// Where a cell's outputs go; false once nothing is listening.
pub type Out<'a> = dyn Fn(CellOutput) -> bool + Send + Sync + 'a;

/// A cell to run.
pub struct CellRun<'a> {
    pub note: &'a str,
    /// The note's folder, on disk.
    pub folder: &'a Path,
    /// The fence's language.
    pub fence: &'a str,
    pub code: &'a str,
    pub cell_id: u32,
    /// The lines typed for a parked cell, which runs again: its first input
    /// requests are answered with these.
    pub answers: Vec<String>,
    /// Whether rustc's warnings are wanted.
    pub rust_warnings: bool,
}

/// A run's turn, held till it ends.
pub struct Turn {
    _held: tokio::sync::OwnedMutexGuard<()>,
    note: Arc<NoteState>,
}

impl Turn {
    /// The note's name now: one renamed while the run waited runs under
    /// its new name, in the session that moved with it.
    pub fn note(&self) -> String {
        self.note.name()
    }
}

pub struct Notebook {
    /// Connection files.
    kernels_dir: PathBuf,
    /// Each note's own environments, that packages its cells import are
    /// installed into; None leaves packages alone.
    envs: Option<Arc<envs::Envs>>,
    /// Held while Orchid's Python environment is made.
    python_setup: Mutex<()>,
    /// Why Orchid's Python environment couldn't be made, if it couldn't, and when.
    python_failed: parking_lot::Mutex<Option<(String, Instant)>>,
    /// Sources of cells run fresh, one folder per run.
    cells_dir: PathBuf,
    data_dirs: Vec<PathBuf>,
    found: parking_lot::Mutex<Option<Vec<Kernel>>>,
    /// When `found` was last read from disk.
    scanned: parking_lot::Mutex<Option<Instant>>,
    /// Kernels Orchid is installing, or why one couldn't be, by language;
    /// set from the installing thread, which also marks `found` stale.
    installs: Arc<parking_lot::Mutex<HashMap<String, Option<String>>>>,
    kernels_added: Arc<std::sync::atomic::AtomicBool>,
    /// What is kept of each open note. Never held across an await, so a page
    /// reload can empty it at once.
    notes: parking_lot::Mutex<HashMap<String, Arc<NoteState>>>,
    cells: Cells,
    /// Numbers runs for the session and Run file, so a stop that reaches
    /// them late can't match a later run of the same cell.
    seq: AtomicU32,
    hinted: parking_lot::Mutex<HashSet<String>>,
    rust: Arc<RustCells>,
    /// Every live kernel's process group, for `kill_all`.
    groups: Groups,
    /// Cell folders older than this are a crashed session's.
    started: std::time::SystemTime,
}

impl Notebook {
    /// Under `cache`, cleared now (a crash may have left files); packages
    /// cells import are installed under `envs`, one environment per note.
    pub fn new(cache: &Path, envs: Option<PathBuf>) -> Notebook {
        let book = Self::new_deferred(cache, envs);
        leftovers::clear_kernels(&book.kernels_dir);
        crate::run::remove_dir_background(&book.cells_dir);
        if let Some(envs) = &book.envs {
            let bg = Arc::clone(envs);
            std::thread::spawn(move || bg.prune());
        }
        let rust = Arc::clone(&book.rust);
        std::thread::spawn(move || rust.prune());
        book
    }

    /// Like [`Notebook::new`], deferring kernel/cell/env cleanup until
    /// [`Notebook::housekeeping`] runs after app launch.
    pub fn new_deferred(cache: &Path, envs: Option<PathBuf>) -> Notebook {
        let envs = envs.map(|p| Arc::new(envs::Envs::new(p)));
        Notebook {
            envs,
            ..Notebook::with_dirs_raw(cache, kernels::data_dirs())
        }
    }

    /// Clean up stale kernel files, cell scratch dirs, and unused envs.
    pub fn housekeeping(&self) {
        leftovers::clear_kernels(&self.kernels_dir);
        crate::run::remove_older(&self.cells_dir, self.started);
        self.rust.prune();
        if let Some(envs) = &self.envs {
            envs.prune();
        }
    }

    #[cfg(test)]
    fn with_dirs(cache: &Path, data_dirs: Vec<PathBuf>) -> Notebook {
        let book = Self::with_dirs_raw(cache, data_dirs);
        leftovers::clear_kernels(&book.kernels_dir);
        crate::run::remove_dir_background(&book.cells_dir);
        book
    }

    fn with_dirs_raw(cache: &Path, data_dirs: Vec<PathBuf>) -> Notebook {
        let (kernels_dir, cells_dir) = (cache.join("kernels"), cache.join("cells"));
        Notebook {
            kernels_dir,
            envs: None,
            python_setup: Mutex::new(()),
            python_failed: parking_lot::Mutex::new(None),
            started: std::time::SystemTime::now(),
            cells_dir,
            data_dirs,
            found: parking_lot::Mutex::new(None),
            scanned: parking_lot::Mutex::new(None),
            installs: Arc::default(),
            kernels_added: Arc::default(),
            notes: parking_lot::Mutex::default(),
            cells: Cells::default(),
            seq: AtomicU32::new(0),
            hinted: parking_lot::Mutex::new(HashSet::new()),
            rust: Arc::new(RustCells::new(cache)),
            groups: Groups::default(),
        }
    }

    /// The kernel for `language`; looks again if none was found before (and
    /// the last look is a moment old), so a kernel installed while Orchid
    /// runs is picked up.
    fn kernel_for(&self, language: &str) -> Option<Kernel> {
        let mut found = self.found.lock();
        if let Some(k) = found.as_deref().and_then(|ks| kernels::pick(ks, language)) {
            return Some(k.clone());
        }
        let mut scanned = self.scanned.lock();
        let added = self.kernels_added.swap(false, Ordering::SeqCst);
        if !added && found.is_some() && scanned.is_some_and(|at| at.elapsed() < RESCAN_AFTER) {
            return None;
        }
        let fresh = kernels::scan(&self.data_dirs);
        let pick = kernels::pick(&fresh, language).cloned();
        *found = Some(fresh);
        *scanned = Some(Instant::now());
        pick
    }

    /// The kernel a cell of `language` in `note` (on disk) runs in: with
    /// environments, the note's own Python (made now if need be), and Julia
    /// and R set to install into the note's; else the installed kernel.
    async fn kernel(&self, runs: &Runs, note: &Path, language: &str) -> Option<Kernel> {
        let note_envs = packages::installs(language)
            .then(|| self.note_envs(note))
            .flatten();
        self.kernel_with_envs(runs, note_envs.as_deref(), language)
            .await
    }

    async fn kernel_with_envs(
        &self,
        runs: &Runs,
        note_envs: Option<&Path>,
        language: &str,
    ) -> Option<Kernel> {
        let Some(note_envs) = note_envs else {
            return self.kernel_for(language);
        };
        let retry = || {
            self.python_failed
                .lock()
                .as_ref()
                .is_none_or(|(_, at)| at.elapsed() >= PYTHON_RETRY_AFTER)
        };
        if language == "python" && retry() {
            let _setup = self.python_setup.lock().await;
            // Made from the user's own kernel's Python, keeping their version.
            let base = self
                .kernel_for("python")
                .and_then(|k| k.spec.argv.first().cloned());
            let shared = self.envs.as_ref().expect("has note_envs").kernel();
            match packages::python_kernel(&shared, note_envs, runs.search_path(), base.as_deref())
                .await
            {
                Ok(kernel) => {
                    *self.python_failed.lock() = None;
                    return Some(kernel);
                }
                Err(e) => *self.python_failed.lock() = Some((e, Instant::now())),
            }
        }
        self.kernel_for(language)
            .map(|k| packages::with_env(k, note_envs))
    }

    /// `note`'s (on disk) folder of environments; None without environments.
    fn note_envs(&self, note: &Path) -> Option<PathBuf> {
        self.envs.as_ref()?.for_note(note).ok()
    }

    /// `path` (vault-relative; `disk`, on disk) was deleted: the kernels of
    /// the note, or of every note in the folder, end, and their
    /// environments are deleted with them.
    pub async fn deleted(&self, runs: &Runs, path: &str, disk: &Path) {
        let under = format!("{path}/");
        self.shutdown_matching(|n| n == path || n.starts_with(&under))
            .await;
        let Some(envs) = &self.envs else {
            return;
        };
        let envs = Arc::clone(envs);
        let disk = disk.to_path_buf();
        let search_path = runs.search_path().to_os_string();
        let _ = tokio::task::spawn_blocking(move || {
            envs.remove(&disk, Some(&search_path));
        })
        .await;
    }

    /// Where folder `from` (on disk) went, if one of `added` holds its notes.
    pub fn moved_envs(&self, from: &Path, added: &[PathBuf]) -> Option<PathBuf> {
        self.envs.as_ref()?.moved_to(from, added)
    }

    /// A note or folder was renamed on disk: its notes keep their environments.
    pub fn rename_envs(&self, from: &Path, to: &Path) {
        if let Some(envs) = &self.envs {
            envs.rename(from, to);
        }
    }

    /// Every language a cell can run in: Run file's, and every installed
    /// kernel's (the UI puts a run button on these).
    pub fn cell_languages(&self) -> Vec<String> {
        let mut found = self.found.lock();
        let kernels = found.get_or_insert_with(|| {
            *self.scanned.lock() = Some(Instant::now());
            kernels::scan(&self.data_dirs)
        });
        let mut names: Vec<String> = languages::fence_names().map(String::from).collect();
        for k in kernels.iter() {
            if !names.contains(&k.language) {
                names.push(k.language.clone());
            }
        }
        names
    }

    /// What is kept of `note`, from now if nothing was.
    fn note(&self, note: &str) -> Arc<NoteState> {
        note_in(&mut self.notes.lock(), note)
    }

    /// `note` for a cell of page load `page`; None once that page has
    /// reloaded (its sessions are ended, and it mustn't make new ones).
    /// Looked at under the lock `page_loaded` empties the map under, after it
    /// counts the new page.
    fn page_note(&self, page: u32, note: &str) -> Option<Arc<NoteState>> {
        let mut notes = self.notes.lock();
        (self.cells.page() == page).then(|| note_in(&mut notes, note))
    }

    /// `note`'s cells in `fence`, if any have run.
    fn open_language(&self, note: &str, fence: &str) -> Option<Arc<LanguageState>> {
        let language = languages::canonical(fence)?;
        let note = self.notes.lock().get(note)?.clone();
        note.open_language(&language)
    }

    /// Held by a run of a cell of `note` in `fence` from before it starts
    /// until it ends, so those runs go one at a time, in the order they
    /// came: the page sends the next once one has started, and it starts
    /// the moment that one ends, without waiting for the round trip.
    pub async fn order(&self, note: &str, fence: &str) -> Turn {
        let language = languages::canonical(fence).unwrap_or_else(|| fence.to_lowercase());
        let note = self.note(note);
        let turn = Arc::clone(&note.language(&language).turn);
        Turn {
            _held: turn.lock_owned().await,
            note,
        }
    }

    /// The next cell of `note` in `fence`'s language installs what `codes`
    /// (cells queued behind it) import too.
    pub fn install_ahead(&self, note: &str, fence: &str, codes: Vec<String>) {
        if let Some(language) = languages::canonical(fence) {
            *self.note(note).language(&language).ahead.lock() = codes;
        }
    }

    /// The file `%%writefile` cell `code` wrote goes from the working folder
    /// (the cell was deleted, or changed), unless one of `kept` writes it;
    /// so does what a `%%package` cell of `note` wrote.
    pub fn drop_written_files(
        &self,
        runs: &Runs,
        note: &str,
        folder: &Path,
        fence: &str,
        code: &str,
        kept: &[String],
    ) {
        let Some(language) = languages::canonical(fence) else {
            return;
        };
        if language == "rust"
            && let Some(note) = self.notes.lock().get(note)
        {
            note.rust.lock().packages.drop_cell(code, kept);
        }
        let Some(file) = magic::obsolete_file(&language, code, kept) else {
            return;
        };
        let work = runs.work_dir(folder);
        let path = work.join(file);
        // Never remove a vault file, even if the working folder couldn't be made.
        if work != folder
            && path.parent() == Some(work.as_path())
            && path
                .symlink_metadata()
                .is_ok_and(|m| m.file_type().is_file())
        {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Run a cell, streaming to `out`.
    pub async fn run(&self, runs: &Runs, cell: CellRun<'_>, out: &Out<'_>) -> CmdResult<CellExit> {
        let key = self.cells.key(cell.cell_id);
        self.cells.begin(key);
        let exit = self.run_once(runs, cell, key, out).await;
        self.cells.end(runs, key);
        exit
    }

    async fn run_once(
        &self,
        runs: &Runs,
        cell: CellRun<'_>,
        key: Key,
        out: &Out<'_>,
    ) -> CmdResult<CellExit> {
        let CellRun {
            note: note_path,
            folder,
            fence,
            code,
            answers,
            rust_warnings,
            ..
        } = cell;
        let run = self.seq.fetch_add(1, Ordering::Relaxed) & !CELL_RUN;
        let started = Instant::now();
        let unknown = || CmdError::CantRun(format!("Orchid doesn't know how to run {fence} code."));
        let Some(language) = languages::canonical(fence) else {
            return Err(unknown());
        };
        let exit = |count, status| CellExit {
            count,
            millis: millis_since(started),
            status,
        };
        if self.cells.take_stop(key) {
            return Ok(exit(None, CellStatus::Stopped));
        }
        // IPython handles its own directives, including chained magics.
        let python = language == "python";
        // As written, which a Rust panic's line is found in.
        let block = code;
        let header = if python {
            None
        } else {
            magic::parse(code, false)
        };
        let (code, expected) = match header {
            Some(magic::Magic::Write { args, title, body }) => {
                out(CellOutput::Started {
                    kernel: "Orchid".into(),
                });
                let work = runs.work_dir(folder);
                let written = if work == folder {
                    Err("Could not prepare the working folder".into())
                } else {
                    magic::write(&work, &language, args, title, body)
                };
                return Ok(exit(None, magic::result(written, out)));
            }
            Some(magic::Magic::Package { args, body }) => {
                if language != "rust" {
                    out(CellOutput::Started {
                        kernel: "Orchid".into(),
                    });
                    let why = Err("%%package works in Rust cells".into());
                    return Ok(exit(None, magic::result(why, out)));
                }
                let Some(note) = self.page_note(key.0, note_path) else {
                    return Ok(exit(None, CellStatus::Stopped));
                };
                let kernel = || self.kernel_for("rust");
                let place = self.place(runs, folder, &note, &kernel);
                let (count, status) = self
                    .rust
                    .run_package(&place, code, args, body, key, rust_warnings, out)
                    .await;
                return Ok(exit(count, status));
            }
            Some(magic::Magic::Error { want, body }) => (body, Some(want)),
            None => (code, None),
        };
        let capture = parking_lot::Mutex::new(magic::Capture::default());
        let record = |o| capture.lock().record(o, out);
        let finish = |count, status| {
            let status = match expected {
                Some(want) => {
                    std::mem::take(&mut *capture.lock()).finish(&language, want, status, out)
                }
                None => status,
            };
            exit(count, status)
        };
        let out: &Out<'_> = if expected.is_some() { &record } else { out };
        let Some(note) = self.page_note(key.0, note_path) else {
            return Ok(finish(None, CellStatus::Stopped));
        };
        if language == "rust"
            && let Some(exit) = self
                .rust
                .run(
                    &self.place(runs, folder, &note, &|| self.kernel_for("rust")),
                    code,
                    key,
                    started,
                    out,
                )
                .await
        {
            let mut done = finish(exit.count, exit.status);
            done.millis = exit.millis;
            return Ok(done);
        }
        let file = note_file(folder, note_path);
        let title = cell_title(&file, note_path, &language).filter(|_| {
            !matches!(language.as_str(), "rust" | "c" | "cpp")
                || self.kernel_for(&language).is_none()
        });
        // A stop while the environment is made ends the making of it.
        let cancel = Arc::new(AtomicBool::new(false));
        if !self
            .cells
            .run_as(key, cells::Running::Batch(Arc::clone(&cancel)))
        {
            return Ok(finish(None, CellStatus::Stopped));
        }
        let stopped = || cancel.load(Ordering::Relaxed);
        let ready = |made: Result<(), String>| match made {
            Err(_) if stopped() => Ok(()),
            made => made.map_err(CmdError::CantRun),
        };
        if let Some(dir) = &title {
            // Julia and R kernels resolve their own imports in packages::ensure.
            let source = if matches!(language.as_str(), "julia" | "r") {
                ""
            } else {
                code
            };
            let path = runs.search_path();
            ready(
                crate::folder_env::ensure_title_env(dir, &language, source, folder, path, &stopped)
                    .await,
            )?;
        } else if matches!(language.as_str(), "rust" | "c" | "cpp")
            && self.kernel_for(&language).is_none()
            && let Some(root) = note_root(&file, note_path)
        {
            crate::folder_env::ensure_code_env(folder, root, &language, code, runs.search_path())
                .await
                .map_err(CmdError::CantRun)?;
        }
        if language == "python"
            && !stopped()
            && let Some(root) = note_root(&file, note_path)
        {
            let path = runs.search_path();
            let notify = |text| {
                out(CellOutput::Note { text });
            };
            ready(
                crate::folder_env::ensure_recorded_python(&file, root, path, &stopped, &notify)
                    .await,
            )?;
        }
        self.cells.leave(key);
        if stopped() {
            return Ok(finish(None, CellStatus::Stopped));
        }
        let folder_python =
            cell_folder_python(&file, note_path, &language).map_err(CmdError::CantRun)?;
        // Again: closed meanwhile, the note's sessions are looked for afresh.
        let Some(note) = self.page_note(key.0, &note.name()) else {
            return Ok(finish(None, CellStatus::Stopped));
        };
        let here = note.language(&language);
        let mut note_envs = title.as_deref().map(crate::folder_env::env_root);
        let live_session = {
            let mut held = here.session.lock().await;
            if self.cells.page() != key.0 {
                return Ok(finish(None, CellStatus::Stopped));
            }
            if let Some(session) = held.as_ref()
                && folder_python.as_deref()
                    != session
                        .uses_folder_python()
                        .then(|| session.python())
                        .as_deref()
            {
                let session = held.take().expect("session present");
                session.shutdown().await;
                out(CellOutput::Note {
                    text: "The Python environment changed. Earlier variables are gone.".into(),
                });
            }
            held.as_ref().filter(|s| !s.is_dead()).map(|s| {
                // Under the slot's lock, so `cool` can't end it now.
                s.claim();
                s.clone()
            })
        };
        let (session, work) = if let Some(session) = live_session {
            (session, runs.work_dir(folder))
        } else {
            let kernel = if let Some(python) = &folder_python {
                Some(
                    packages::folder_python_kernel(python)
                        .await
                        .map_err(CmdError::CantRun)?,
                )
            } else if packages::installs(&language) {
                note_envs = note_envs.or_else(|| self.note_envs(&file));
                self.kernel_with_envs(runs, note_envs.as_deref(), &language)
                    .await
            } else {
                self.kernel_for(&language)
            };
            let Some(kernel) = kernel else {
                if languages::by_id(&language).is_none() {
                    return Err(unknown());
                }
                if let Some(text) = self.install_kernel(runs, &language) {
                    out(CellOutput::Note { text });
                } else if self.hinted.lock().insert(language.clone())
                    && let Some(text) = kernels::install_hint(&language)
                {
                    out(CellOutput::Note { text });
                }
                let status =
                    self.run_fresh(runs, &language, folder, code, key, run, rust_warnings, out)?;
                return Ok(finish(None, status));
            };
            // The kernel runs in the note's working folder, its links brought up
            // to date for each cell; shown after the cell are the pictures and
            // videos it saved there.
            let work = runs.work_dir(folder);
            let session = {
                let mut held = here.session.lock().await;
                // The page reloaded while this waited for the slot: its shutdown
                // is waiting too.
                if self.cells.page() != key.0 {
                    return Ok(finish(None, CellStatus::Stopped));
                }
                let restarted = held.as_ref().is_some_and(|s| s.is_dead());
                if held.is_none() || restarted {
                    *held = Some(self.start(runs, &kernel, &work).await?);
                    if restarted {
                        if language == "rust" {
                            note.rust.lock().session_lost();
                        }
                        out(CellOutput::Note {
                            text: "The session restarted, so earlier variables are gone.".into(),
                        });
                    }
                }
                let session = held.clone().expect("just started");
                // Under the slot's lock, so `cool` can't end it now.
                session.claim();
                session
            };
            (session, work)
        };
        // A stop may have come while the session started.
        if !self
            .cells
            .run_as(key, Running::Kernel(session.clone(), run))
        {
            return Ok(finish(None, CellStatus::Stopped));
        }
        out(CellOutput::Started {
            kernel: session.display_name().to_string(),
        });
        if language == "python"
            && let Some((why, _)) = self.python_failed.lock().clone()
            && self.hinted.lock().insert("python-env".into())
        {
            out(CellOutput::Note {
                text: format!(
                    "Couldn't make Orchid's Python environment, so packages won't install: {why}"
                ),
            });
        }
        let (code, rust_wrapped_main) = if language == "rust"
            && let Some(wrapped) = rust_source::wrap_rust_program(code)
        {
            (wrapped.into(), true)
        } else if python {
            (label::magic_first(code), false)
        } else {
            (code.into(), false)
        };
        let code = code.as_ref();
        let ahead = std::mem::take(&mut *here.ahead.lock());
        if language == "rust" {
            let kernel = || self.kernel_for("rust");
            let place = self.place(runs, folder, &note, &kernel);
            if let Some(status) = self
                .rust
                .load_packages(&place, &session, run, code, &ahead, out)
                .await
            {
                return Ok(finish(None, status));
            }
        }
        let ahead: Vec<_> = ahead
            .iter()
            .filter(|c| {
                python
                    || !matches!(
                        magic::parse(c, false),
                        Some(magic::Magic::Write { .. } | magic::Magic::Package { .. })
                    )
            })
            .map(|c| {
                if python {
                    label::magic_first(c)
                } else {
                    c.into()
                }
            })
            .collect();
        let ahead = ahead.join("\n");
        let r_store = self
            .envs
            .as_ref()
            .map(|e| e.r_store())
            .unwrap_or_else(|| self.cells_dir.with_file_name("r-store"));
        if (folder_python.is_none() || title.is_some())
            && packages::installs(&language)
            && let Some(note_envs) = note_envs.or_else(|| self.note_envs(&file))
            && !packages::ensure(
                &session,
                &language,
                code,
                &ahead,
                run,
                &note_envs,
                &r_store,
                runs.search_path(),
                out,
            )
            .await
        {
            return Ok(finish(None, CellStatus::Stopped));
        }
        if language == "rust" {
            rust_cells::replay(&note, &session, run, block).await;
        }
        let since = SystemTime::now();
        let (count, status, panic) = session.execute_answering(run, code, answers, out).await;
        if language == "rust" && status == CellStatus::Ok && !rust_wrapped_main {
            rust_cells::record_defined(&note, block);
        }
        if let Some(panic) = panic {
            out(panic::panic_output(&panic, block, count));
        }
        show_made(&work, since, out);
        Ok(finish(count, status))
    }

    fn place<'a>(
        &'a self,
        runs: &'a Runs,
        folder: &'a Path,
        note: &'a NoteState,
        kernel: &'a (dyn Fn() -> Option<Kernel> + Sync),
    ) -> Place<'a> {
        Place {
            runs,
            folder,
            note,
            cells: &self.cells,
            kernel,
        }
    }

    /// Start `kernel` in working folder `work`.
    async fn start(&self, runs: &Runs, kernel: &Kernel, work: &Path) -> CmdResult<Arc<Session>> {
        let session = Session::start(
            kernel.clone(),
            work,
            runs.search_path(),
            &self.kernels_dir,
            &self.groups,
        )
        .await
        .map_err(|e| {
            CmdError::CantRun(format!(
                "Couldn't start the {} kernel: {e}",
                kernel.spec.display_name
            ))
        })?;
        Ok(Arc::new(session))
    }

    /// Start `note`'s kernel for `fence` before any cell runs, so the first
    /// run needn't wait for it. Nothing for a language without a kernel, or
    /// one whose session is already there; a kernel that won't start is
    /// left for the run to report.
    /// The kernel's name once it's ready.
    pub async fn warm(
        &self,
        runs: &Runs,
        note: &str,
        folder: &Path,
        fence: &str,
    ) -> Option<String> {
        let page = self.cells.page();
        let language = languages::canonical(fence)?;
        let file = note_file(folder, note);
        // Opening a chapter must not create a title environment or a per-note kernel.
        if cell_title(&file, note, &language).is_some() {
            return None;
        }
        let kernel = match cell_folder_python(&file, note, &language).ok()? {
            Some(python) => packages::folder_python_kernel(&python).await.ok()?,
            None => self.kernel(runs, &file, &language).await?,
        };
        let here = self.page_note(page, note)?.language(&language);
        let mut held = here.session.lock().await;
        if held.is_none() && self.cells.page() == page {
            *held = self.start(runs, &kernel, &runs.work_dir(folder)).await.ok();
        }
        held.as_ref()
            .filter(|s| !s.is_dead())
            .map(|s| s.display_name().to_string())
    }

    /// Build the Rust program `code` before it's run (see `RustCells`);
    /// nothing for another language.
    pub async fn build_ahead(
        &self,
        runs: &Runs,
        note: &str,
        folder: &Path,
        fence: &str,
        code: &str,
    ) {
        if languages::canonical(fence).as_deref() == Some("rust") {
            let note = self.note(note);
            let kernel = || self.kernel_for("rust");
            let place = self.place(runs, folder, &note, &kernel);
            self.rust.build_ahead(&place, code).await;
        }
    }

    /// Run a batch of Rust cells in one call (see `RustCells::run_batch`).
    pub async fn run_rust_batch(
        &self,
        runs: &Runs,
        note: &str,
        folder: &Path,
        codes: &[String],
        cell_ids: &[u32],
    ) -> Vec<Option<BatchCellResult>> {
        let note = self.note(note);
        let kernel = || self.kernel_for("rust");
        let place = self.place(runs, folder, &note, &kernel);
        self.rust.run_batch(&place, codes, cell_ids).await
    }

    /// Completions from the kernel `note`'s cells in `fence` run in (see
    /// `Session::complete`); None if it has none yet: completion starts none.
    pub async fn complete(
        &self,
        note: &str,
        fence: &str,
        code: &str,
        cursor: usize,
        variables: bool,
    ) -> Option<session::KernelCompletions> {
        let here = self.open_language(note, fence)?;
        // Held while its kernel starts: nothing to ask yet.
        let session = here.session.try_lock().ok()?.clone()?;
        session.complete(code, cursor, variables).await
    }

    /// What the function `callee` takes, from the kernel `note`'s cells in
    /// `fence` run in (see `Session::arguments`); None if it has none yet.
    pub async fn arguments(
        &self,
        note: &str,
        fence: &str,
        callee: &str,
    ) -> Option<std::sync::Arc<Vec<session::KernelArgument>>> {
        let here = self.open_language(note, fence)?;
        let session = here.session.try_lock().ok()?.clone()?;
        session.arguments(callee).await
    }

    /// Silently delete `names` from `note`'s live `fence` kernel session
    /// (serialized behind earlier queued runs). Never starts a kernel, never
    /// bumps execution counts, and never pollutes history. Returns whether
    /// cleanup ran in a live session.
    pub async fn forget_variables(&self, note: &str, fence: &str, names: &[String]) -> bool {
        let Some(language) = languages::canonical(fence) else {
            return false;
        };
        let Some(code) = forget_code(&language, names) else {
            return false;
        };
        if self.open_language(note, fence).is_none() {
            return false;
        }
        let turn = self.order(note, fence).await;
        let Some(here) = self.open_language(&turn.note(), fence) else {
            return false;
        };
        let session = here
            .session
            .lock()
            .await
            .as_ref()
            .filter(|s| !s.is_dead())
            .cloned();
        let Some(session) = session else {
            return false;
        };
        session.forget(&code).await == CellStatus::Ok
    }

    /// `note` left the screen: end the kernels warmed for it that no cell
    /// has run in. Ones a cell ran in keep their variables until it closes.
    pub async fn cool(&self, note: &str) {
        let state = self.notes.lock().get(note).cloned();
        for here in state.iter().flat_map(|note| note.languages()) {
            let mut held = here.session.lock().await;
            if held.as_ref().is_some_and(|s| !s.is_claimed()) {
                let session = held.take().expect("just checked");
                drop(held);
                session.shutdown().await;
            }
        }
    }

    /// Install `language`'s kernel in the background if its language is
    /// there to install it with (once a run of Orchid); the next cell after
    /// it's ready runs in it. What to tell the cell, if anything.
    fn install_kernel(&self, runs: &Runs, language: &str) -> Option<String> {
        self.envs.as_ref()?;
        let kernel = languages::by_id(language)?.kernel.as_ref()?;
        let name = kernel.name;
        let &languages::Installer { program, script } = kernel.installer.as_ref()?;
        let path_env = runs.search_path().clone();
        crate::run::find_program(program, &path_env)?;
        // ~/Library/Jupyter on a Mac, ~/.local/share/jupyter on Linux.
        let data_dir = jupyter_zmq_client::user_data_dir().ok()?;
        // Languages whose kernel is one program share its install.
        let key = program.to_string();
        let mut installs = self.installs.lock();
        match installs.get(&key) {
            Some(None) => return None,
            Some(Some(why)) => {
                let why = why.clone();
                installs.insert(key, None);
                return Some(format!("Couldn't install the {name} kernel: {why}"));
            }
            None => {}
        }
        installs.insert(key.clone(), None);
        let (states, added) = (self.installs.clone(), self.kernels_added.clone());
        std::thread::spawn(move || {
            let mut cmd = if cfg!(windows) {
                let mut c = std::process::Command::new("cmd");
                c.args(["/C", script]);
                c
            } else {
                let mut c = std::process::Command::new("/bin/sh");
                c.args(["-c", script]);
                c
            };
            let result = cmd
                .env("PATH", &path_env)
                .env("JUPYTER_DATA_DIR", &data_dir)
                .stdin(std::process::Stdio::null())
                .output();
            match result {
                Ok(o) if o.status.success() => added.store(true, Ordering::SeqCst),
                Ok(o) => {
                    let tail = String::from_utf8_lossy(&o.stderr)
                        .trim()
                        .lines()
                        .last()
                        .unwrap_or("")
                        .to_string();
                    states.lock().insert(key, Some(tail));
                }
                Err(e) => {
                    states.lock().insert(key, Some(e.to_string()));
                }
            }
        });
        Some(format!(
            "Installing the {name} kernel. Until it's ready, cells run on their own."
        ))
    }

    /// Run `code` as a one-off program through Run file, in the note's folder.
    #[allow(clippy::too_many_arguments)]
    fn run_fresh(
        &self,
        runs: &Runs,
        language: &str,
        folder: &Path,
        code: &str,
        key: Key,
        run: u32,
        rust_warnings: bool,
        out: &Out<'_>,
    ) -> CmdResult<CellStatus> {
        let ext = languages::by_id(language).expect("checked by run_once").ext;
        out(CellOutput::Started {
            kernel: "Run fresh".into(),
        });
        let dir = self.cells_dir.join(run.to_string());
        std::fs::create_dir_all(&dir).map_err(|e| CmdError::Io(e.to_string()))?;
        let file = dir.join(format!("cell.{ext}"));
        let code = if language == "manim" {
            scene_source(code)
        } else {
            code.into()
        };
        std::fs::write(&file, code.as_bytes()).map_err(|e| CmdError::Io(e.to_string()))?;
        if !self.cells.run_as(key, Running::Fresh(run)) {
            let _ = std::fs::remove_dir_all(&dir);
            return Ok(CellStatus::Stopped);
        }
        // Run file blocks; this worker thread may (Tauri's runtime is multi-threaded).
        let exit = tokio::task::block_in_place(|| {
            let cell = crate::run::Cell {
                folder,
                rust_warnings,
            };
            runs.run_in(CELL_RUN | run, &file, Some(&cell), None, &|o| {
                if let Some(o) = output::from_run(o) {
                    let _ = out(o);
                }
            })
        });
        let _ = std::fs::remove_dir_all(&dir);
        let exit = exit?;
        Ok(if exit.stopped {
            CellStatus::Stopped
        } else if exit.code == Some(0) {
            CellStatus::Ok
        } else {
            CellStatus::Error
        })
    }

    /// Stop cell `cell_id`, running or not yet started (the UI may stop it
    /// before its run request arrives). Once it has finished, nothing.
    pub async fn stop_cell(&self, runs: &Runs, cell_id: u32) {
        if let Some((session, run)) = self.cells.stop(runs, self.cells.key(cell_id)) {
            session.interrupt(run).await;
        }
    }

    /// Set cell `cell_id` aside while it waits for typed input, so the cells
    /// queued behind it run (it ends as `Asking`). False if it isn't asking.
    pub async fn park_cell(&self, cell_id: u32) -> bool {
        match self.cells.session(self.cells.key(cell_id)) {
            Some((session, run)) => session.park(run).await,
            None => false,
        }
    }

    /// Give cell `cell_id` the line it asked for (`input()`).
    pub fn answer_input(&self, cell_id: u32, value: String) {
        if let Some((session, run)) = self.cells.session(self.cells.key(cell_id)) {
            session.answer(run, value);
        }
    }

    /// The page (re)loaded: it counts cell ids from 1 again, so its cells are
    /// told apart from the old page's, which are stopped (nothing shows them).
    /// The old page's sessions end too: the new page can't reach them, and
    /// after a vault switch a note at the same path mustn't run in them.
    pub fn page_loaded(&self, runs: &Runs) {
        self.cells.reload(runs);
        self.rust.reload();
        // A session still starting is ended once it has started.
        let notes = std::mem::take(&mut *self.notes.lock());
        for here in notes.values().flat_map(|note| note.languages()) {
            orchid_api::rt::spawn(async move { here.end_session().await });
        }
    }

    async fn shutdown_matching(&self, mut matches: impl FnMut(&str) -> bool) {
        let closed: Vec<_> = self
            .notes
            .lock()
            .extract_if(|name, _| matches(name))
            .collect();
        let mut set = tokio::task::JoinSet::new();
        for here in closed.iter().flat_map(|(_, note)| note.languages()) {
            set.spawn(async move { here.end_session().await });
        }
        while set.join_next().await.is_some() {}
    }

    /// End `note`'s sessions (closed, or Restart sessions).
    pub async fn close_sessions(&self, note: &str) {
        self.shutdown_matching(|n| n == note).await;
    }

    /// A note or folder was renamed: what is kept of the notes in it follows,
    /// so a run after the rename waits behind theirs, in their sessions.
    pub fn rename_sessions(&self, from: &str, to: &str) {
        let under = format!("{from}/");
        let mut notes = self.notes.lock();
        let moved: Vec<_> = notes
            .extract_if(|name, _| name == from || name.starts_with(&under))
            .collect();
        for (name, note) in moved {
            let name = format!("{to}{}", &name[from.len()..]);
            let there = notes.insert(name.clone(), Arc::clone(&note));
            note.rename(name, there);
        }
    }

    /// Kill every kernel now (Orchid is quitting), also ones still starting
    /// or shutting down: no session lock is needed.
    pub fn kill_all(&self) {
        for (&pgid, connection) in self.groups.lock().iter() {
            kill_group(pgid);
            leftovers::remove_files(connection);
        }
    }
}

fn note_in(notes: &mut HashMap<String, Arc<NoteState>>, note: &str) -> Arc<NoteState> {
    notes
        .entry(note.to_string())
        .or_insert_with(|| Arc::new(NoteState::new(note)))
        .clone()
}

/// Show the pictures and videos saved in `work` since `since`.
fn show_made(work: &Path, since: SystemTime, out: &Out<'_>) {
    for (path, mime) in crate::work::made(work, since) {
        out(CellOutput::Media {
            path: path.to_string_lossy().into_owned(),
            mime: mime.into(),
        });
    }
}

/// The note `note` (vault-relative) whose folder on disk is `folder`.
fn note_file(folder: &Path, note: &str) -> PathBuf {
    folder.join(Path::new(note).file_name().unwrap_or_default())
}

fn note_root<'a>(file: &'a Path, note: &str) -> Option<&'a Path> {
    file.ancestors().nth(Path::new(note).components().count())
}

fn cell_title(file: &Path, note: &str, language: &str) -> Option<PathBuf> {
    languages::environment(language)?;
    crate::folder_env::title_folder(file.parent()?, note_root(file, note)?)
}

fn cell_folder_python(file: &Path, note: &str, language: &str) -> Result<Option<PathBuf>, String> {
    if language == "python"
        && let Some(root) = note_root(file, note)
    {
        return crate::folder_env::folder_python(file, root);
    }
    Ok(None)
}

/// `N` random bytes as `2N` hex digits, for ids and connection keys.
pub fn random_hex<const N: usize>() -> String {
    const { assert!(N <= 256, "getentropy gives at most 256 bytes") };
    let mut bytes = [0u8; N];
    #[cfg(unix)]
    {
        // SAFETY: the buffer is `N` bytes, within getentropy's 256-byte limit.
        let filled = unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), N) } == 0;
        assert!(filled, "getentropy failed");
    }
    #[cfg(not(unix))]
    {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        for chunk in bytes.chunks_mut(8) {
            let word = RandomState::new().build_hasher().finish().to_ne_bytes();
            chunk.copy_from_slice(&word[..chunk.len()]);
        }
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    impl Notebook {
        #[allow(clippy::too_many_arguments)]
        async fn run_cell(
            &self,
            runs: &Runs,
            note: &str,
            folder: &Path,
            fence: &str,
            code: &str,
            cell_id: u32,
            out: &Out<'_>,
        ) -> CmdResult<CellExit> {
            let cell = CellRun {
                note,
                folder,
                fence,
                code,
                cell_id,
                answers: vec![],
                rust_warnings: true,
            };
            self.run(runs, cell, out).await
        }

        /// The live session for `note`'s `language`, if any.
        async fn held(&self, note: &str, language: &str) -> Option<Arc<Session>> {
            self.open_language(note, language)?
                .session
                .lock()
                .await
                .clone()
        }

        fn has_sessions(&self) -> bool {
            let notes = self.notes.lock();
            let mut languages = notes.values().flat_map(|note| note.languages());
            languages.any(|here| here.session.try_lock().is_ok_and(|held| held.is_some()))
        }
    }

    fn sink() -> (
        Arc<StdMutex<Vec<CellOutput>>>,
        impl Fn(CellOutput) -> bool + Send + Sync,
    ) {
        let got = Arc::new(StdMutex::new(Vec::new()));
        let s = got.clone();
        (got, move |o| {
            s.lock().unwrap().push(o);
            true
        })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn portable_magics_fresh() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("notes");
        std::fs::create_dir_all(&folder).unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (got, out) = sink();
        for (i, (lang, code, status)) in [
            (
                "rust",
                "// 1. My File\n%%writefile\nhello\n",
                CellStatus::Ok,
            ),
            ("js", "%%writefile -a my_file.rs\nworld", CellStatus::Ok),
            ("bash", "cat my_file.rs", CellStatus::Ok),
            ("bash", "%%error\necho oops >&2; exit 1", CellStatus::Ok),
            ("bash", "%%error\necho warning >&2", CellStatus::Error),
            ("bash", "%%writefile ../escape\nx", CellStatus::Error),
        ]
        .into_iter()
        .enumerate()
        {
            let exit = book
                .run_cell(&runs, "a.md", &folder, lang, code, i as u32 + 1, &out)
                .await
                .unwrap();
            assert_eq!(exit.status, status, "{code} {:?}", got.lock().unwrap());
        }
        let outputs = got.lock().unwrap();
        let text: String = outputs
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            text.contains("hello\nworld")
                && text.ends_with("oops\n")
                && !text.contains("Error: oops"),
            "{text}"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn lone_rust_program_runs_without_evcxr() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let run = async |code: &str, id| {
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "l.notebook", folder.path(), "rust", code, id, &out)
                .await
                .unwrap();
            let text: String = got
                .lock()
                .unwrap()
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.clone()),
                    _ => None,
                })
                .collect();
            (exit.status, text)
        };
        let program = "fn main() { println!(\"alone\"); }";
        assert_eq!(run(program, 1).await, (CellStatus::Ok, "alone\n".into()));
        assert_eq!(
            run("fn main() { let x: i32 = \"bad\"; }", 2).await.0,
            CellStatus::Error
        );
        assert!(!book.has_sessions());

        // A definition alone goes to evcxr, and so does a program using it.
        assert_eq!(run("struct Lone { x: i32 }", 3).await.0, CellStatus::Ok);
        assert!(book.has_sessions());
        let uses = "fn main() { println!(\"{}\", Lone { x: 7 }.x); }";
        assert_eq!(run(uses, 4).await, (CellStatus::Ok, "7\n".into()));

        // So does one using a definition that a batch kept for replay.
        rust_cells::defer(
            &book.note("l.notebook"),
            "struct Kept { y: i32 }".into(),
            vec!["Kept".into()],
        );
        let uses = "fn main() { println!(\"{}\", Kept { y: 9 }.y); }";
        assert_eq!(run(uses, 5).await, (CellStatus::Ok, "9\n".into()));
        book.close_sessions("l.notebook").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_package_cell_builds_runs_and_is_used_by_later_cells() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let run = async |code: &str, id| {
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "p.notebook", folder.path(), "rust", code, id, &out)
                .await
                .unwrap();
            let text: String = got
                .lock()
                .unwrap()
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.clone()),
                    CellOutput::Error {
                        message, traceback, ..
                    } => Some(format!("{message}\n{}\n", traceback.join("\n"))),
                    _ => None,
                })
                .collect();
            (exit.status, text)
        };
        let uses = "fn main() {\n    println!(\"{}\", hello_package::hosting::seat());\n}";
        let lib = "%%package hello-package\npub mod hosting {\n    pub fn seat() -> i32 { 1 }\n}";
        assert_eq!(run(lib, 1).await, (CellStatus::Ok, String::new()));
        // Queued together, as Run All sends them, with a `use` in one.
        let with_use =
            "use hello_package::hosting;\nfn main() { println!(\"{}\", hosting::seat() + 1); }";
        book.install_ahead("p.notebook", "rust", vec![with_use.into()]);
        assert_eq!(run(uses, 2).await, (CellStatus::Ok, "1\n".into()));
        assert_eq!(run(with_use, 3).await, (CellStatus::Ok, "2\n".into()));

        // Edited, in files, with programs of its own.
        let files = "%%package hello-package\n-- lib.rs --\npub mod hosting;\n\n-- hosting.rs --\npub fn seat() -> i32 { 7 }\n\n-- main.rs --\nfn main() { println!(\"m {}\", hello_package::hosting::seat()); }\n\n-- bin/again.rs --\nfn main() { println!(\"again\"); }\n";
        book.drop_written_files(
            &runs,
            "p.notebook",
            folder.path(),
            "rust",
            lib,
            &[files.into()],
        );
        assert_eq!(
            run(files, 4).await,
            (
                CellStatus::Ok,
                "hello-package:\nm 7\nagain:\nagain\n".into()
            )
        );
        assert_eq!(run(uses, 5).await, (CellStatus::Ok, "7\n".into()));

        // Its errors are the cell's lines.
        let (status, text) = run(&files.replace("{ 7 }", "{ \"no\" }"), 6).await;
        assert_eq!(status, CellStatus::Error);
        assert!(text.contains("line 6 (src/hosting.rs:1:"), "{text}");
        let (status, text) = run(uses, 7).await;
        assert_eq!(status, CellStatus::Error);
        assert!(text.starts_with("hello-package didn't build"), "{text}");
        // Cells that have nothing to do with it still run in the session.
        let other = "println!(\"hi\");";
        assert_eq!(run(other, 10).await, (CellStatus::Ok, "hi\n".into()));
        let program = "%%package only\n\nfn main() {\n    panic!(\"oh\");\n}";
        let (status, text) = run(program, 8).await;
        assert_eq!(status, CellStatus::Error);
        assert!(
            text.starts_with("oh\n") && text.contains("line 4 (src/main.rs)"),
            "{text}"
        );
        let (status, text) = run("only::x()", 9).await;
        assert_eq!(status, CellStatus::Error);
        assert!(text.starts_with("only is only a program"), "{text}");
        assert!(std::fs::read_dir(folder.path()).unwrap().next().is_none());
        book.close_sessions("p.notebook").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_package_changed_under_another_stops_only_what_uses_that() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let next = std::cell::Cell::new(0);
        let run = async |code: &str| {
            next.set(next.get() + 1);
            let (got, out) = sink();
            let exit = book
                .run_cell(
                    &runs,
                    "u.notebook",
                    folder.path(),
                    "rust",
                    code,
                    next.get(),
                    &out,
                )
                .await
                .unwrap();
            let text = got
                .lock()
                .unwrap()
                .iter()
                .fold(String::new(), |all, o| match o {
                    CellOutput::Stream { text, .. } => all + text,
                    CellOutput::Error { message, .. } => all + message,
                    _ => all,
                });
            (exit.status, text)
        };
        let ok = |text: &str| (CellStatus::Ok, text.to_string());
        let b = |code: &str| format!("%%package low\npub fn {code}");
        let a = |name: &str| format!("%%package high\npub fn two() -> i32 {{ low::{name}() + 1 }}");
        let uses_a = "println!(\"{}\", high::two());";
        assert_eq!(run(&b("one() -> i32 { 1 }")).await, ok(""));
        assert_eq!(run(&a("one")).await, ok(""));
        assert_eq!(run(uses_a).await, ok("2\n"));
        assert_eq!(run("println!(\"{}\", low::one());").await, ok("1\n"));
        // A change it still builds with reaches it.
        assert_eq!(run(&b("one() -> i32 { 5 }")).await, ok(""));
        assert_eq!(run(uses_a).await, ok("6\n"));
        // One it doesn't build with stops only the cells that use it.
        assert_eq!(run(&b("uno() -> i32 { 7 }")).await, ok(""));
        assert_eq!(run("println!(\"hi\");").await, ok("hi\n"));
        assert_eq!(run("println!(\"{}\", low::uno());").await, ok("7\n"));
        let (status, text) = run(uses_a).await;
        assert_eq!(status, CellStatus::Error);
        assert!(text.starts_with("high didn't build"), "{text}");
        // Undone, it's usable again without being run; and so on.
        assert_eq!(run(&b("one() -> i32 { 5 }")).await, ok(""));
        assert_eq!(run(uses_a).await, ok("6\n"));
        assert_eq!(run(&b("uno() -> i32 { 7 }")).await, ok(""));
        assert_eq!(run(uses_a).await.0, CellStatus::Error);
        assert_eq!(run(&a("uno")).await, ok(""));
        assert_eq!(run(uses_a).await, ok("8\n"));
        book.close_sessions("u.notebook").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "downloads crates"]
    async fn a_package_cell_gets_its_crates() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        for (id, code, want) in [
            (
                1,
                "%%package c\nuse twox_hash::XxHash64;\nfn main() { println!(\"{}\", XxHash64::oneshot(0, b\"\") > 0); }",
                "Stream { stderr: false, text: \"true",
            ),
            (
                2,
                "%%package d\n-- Cargo.toml --\n[dependencies]\nitoa = \"1\"\n-- main.rs --\nfn main() { println!(\"{}\", itoa::Buffer::new().format(5)); }",
                "Stream { stderr: false, text: \"5",
            ),
            (
                3,
                "%%package e\nuse no_such_crate_as_this::x;\nfn main() {}",
                "no matching package",
            ),
        ] {
            let (got, out) = sink();
            book.run_cell(&runs, "c.notebook", tmp.path(), "rust", code, id, &out)
                .await
                .unwrap();
            let got = format!("{:?}", got.lock().unwrap());
            assert!(got.contains(want), "{got}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rust_batch_runs_standalone_cells_via_ahead() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let c1 = "fn main() {\n    println!(\"one\");\n}";
        let c2 = "fn main() {\n    let x: i32 = \"bad\";\n}";
        let c3 = "fn main() {\n    println!(\"two\");\n}";
        let c4 = "1 + 2";
        book.install_ahead("a.notebook", "rust", vec![c2.into(), c3.into(), c4.into()]);
        for (id, code, want_status) in [
            (1, c1, CellStatus::Ok),
            (2, c2, CellStatus::Error),
            (3, c3, CellStatus::Ok),
        ] {
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "a.notebook", folder.path(), "rust", code, id, &out)
                .await
                .unwrap();
            assert_eq!(
                exit.status,
                want_status,
                "{code}: {:?}",
                got.lock().unwrap()
            );
            if id == 1 {
                assert!(got.lock().unwrap().iter().any(|o| matches!(
                    o,
                    CellOutput::Stream { stderr: false, text, .. } if text == "one\n"
                )));
            }
            if id == 2 {
                assert!(
                    got.lock()
                        .unwrap()
                        .iter()
                        .any(|o| matches!(o, CellOutput::Error { .. }))
                );
            }
            if id == 3 {
                assert!(got.lock().unwrap().iter().any(|o| matches!(
                    o,
                    CellOutput::Stream { stderr: false, text, .. } if text == "two\n"
                )));
            }
        }
        // Non-standalone cell was preserved in `ahead` for evcxr.
        assert_eq!(*book.note("a.notebook").language("rust").ahead.lock(), [c4]);
        // No evcxr session was even started for the standalone cells.
        assert!(!book.has_sessions());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rust_batch_handles_error_magic_and_replays_deferred_defs() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let c1 = "%%error\nfn main() { panic!(\"boom\"); }";
        let c2 = "%%error\nfn main() { let x: i32 = \"bad\"; }";
        let c3 = "struct DeferredPoint { x: i32 }";
        let c4 = "// comment only";
        book.install_ahead("b.notebook", "rust", vec![c2.into(), c3.into(), c4.into()]);
        for (id, code) in [(1, c1), (2, c2), (3, c3), (4, c4)] {
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "b.notebook", folder.path(), "rust", code, id, &out)
                .await
                .unwrap();
            assert_eq!(
                exit.status,
                CellStatus::Ok,
                "{code}: {:?}",
                got.lock().unwrap()
            );
        }
        assert!(!book.has_sessions());

        // Follow-up interactive cell referencing DeferredPoint replays c3 into evcxr.
        let (got, out) = sink();
        let followup = "let p = DeferredPoint { x: 7 };\nprintln!(\"{}\", p.x);";
        let exit = book
            .run_cell(
                &runs,
                "b.notebook",
                folder.path(),
                "rust",
                followup,
                5,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        assert!(got.lock().unwrap().iter().any(|o| matches!(
            o,
            CellOutput::Stream { stderr: false, text, .. } if text == "7\n"
        )));
        book.close_sessions("b.notebook").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn run_rust_batch_resolves_precomputed_cells_in_one_call() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let codes = vec![
            "fn main() { println!(\"hello\"); }".to_string(),
            "fn main() { let x: i32 = \"bad\"; }".to_string(),
            "%%error\nfn main() { panic!(\"boom\"); }".to_string(),
            "struct BatchPoint { x: i32 }".to_string(),
            "// comment only".to_string(),
            "1 + 2".to_string(),
        ];
        let ids = vec![1, 2, 3, 4, 5, 6];
        let results = book
            .run_rust_batch(&runs, "batch.notebook", folder.path(), &codes, &ids)
            .await;
        assert_eq!(results.len(), 6);
        let r0 = results[0].as_ref().expect("main ok");
        assert_eq!(r0.exit.status, CellStatus::Ok);
        assert!(r0.outputs.iter().any(|o| matches!(
            o,
            CellOutput::Stream { stderr: false, text, .. } if text == "hello\n"
        )));
        let r1 = results[1].as_ref().expect("compile error");
        assert_eq!(r1.exit.status, CellStatus::Error);
        assert!(
            r1.outputs
                .iter()
                .any(|o| matches!(o, CellOutput::Error { .. }))
        );
        let r2 = results[2].as_ref().expect("%%error panic");
        assert_eq!(r2.exit.status, CellStatus::Ok);
        assert_eq!(
            results[3].as_ref().expect("item ok").exit.status,
            CellStatus::Ok
        );
        assert_eq!(
            results[4].as_ref().expect("noop ok").exit.status,
            CellStatus::Ok
        );
        // Interactive expression is left for run_cell/evcxr.
        assert!(results[5].is_none());
        assert_eq!(
            *book.note("batch.notebook").language("rust").ahead.lock(),
            ["1 + 2"]
        );
        assert!(!book.has_sessions());

        // Repeat call hits in-memory RustBatchCache and returns identical statuses.
        let results2 = book
            .run_rust_batch(&runs, "batch.notebook", folder.path(), &codes, &ids)
            .await;
        assert_eq!(results2[0].as_ref().unwrap().exit.status, CellStatus::Ok);
        assert_eq!(results2[1].as_ref().unwrap().exit.status, CellStatus::Error);
        assert_eq!(results2[2].as_ref().unwrap().exit.status, CellStatus::Ok);
        assert!(results2[5].is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn portable_magics_rust_kernel() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let cases = [
            (
                "fn main() {\n    let (x, y, z);\n    (y, z, x) = (1, 2, 3);\n    assert_eq!(x, 3);\n    assert_eq!(y, 1);\n    assert_eq!(z, 2);\n    println!(\"Success!\");\n}",
                CellStatus::Ok,
                "Success!",
            ),
            (
                "%%error\nfn main() { never_return(); println!(\"Failed!\"); }\nfn never_return() -> ! { panic!() }",
                CellStatus::Ok,
                "panic: explicit panic",
            ),
            (
                "%%error\nlet x: i32 = \"bad\";",
                CellStatus::Ok,
                "mismatched types",
            ),
            (
                "%%error\nfn main() { println!(\"ok\"); }",
                CellStatus::Error,
                "ran without one",
            ),
        ];
        for (i, (code, status, expected)) in cases.into_iter().enumerate() {
            let (got, out) = sink();
            let exit = book
                .run_cell(
                    &runs,
                    "a.md",
                    folder.path(),
                    "rust",
                    code,
                    i as u32 + 1,
                    &out,
                )
                .await
                .unwrap();
            let outputs = got.lock().unwrap();
            assert_eq!(exit.status, status, "{outputs:?}");
            assert!(
                outputs.iter().any(|o| match o {
                    CellOutput::Stream { text, .. } => text.contains(expected),
                    CellOutput::Error { message, .. } => message.contains(expected),
                    _ => false,
                }),
                "{outputs:?}"
            );
            if i == 0 {
                assert!(
                    !outputs
                        .iter()
                        .any(|o| matches!(o, CellOutput::Value { .. })),
                    "wrapped fn main() should not emit a unit value: {outputs:?}"
                );
            }
        }
        book.close_sessions("a.md").await;
    }

    /// evcxr replies `ok` to a cell that panicked; it still fails, its panic
    /// shown as the error at the cell's own line, without evcxr's frames.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_panic_in_the_rust_kernel_fails_the_cell_at_its_line() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("rust").is_none() {
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let cases = [
            (
                "let a = 1;\nlet b = 2;\nassert_eq!(a, b);",
                CellStatus::Error,
            ),
            ("let n = 2;", CellStatus::Ok),
        ];
        for (i, (code, status)) in cases.into_iter().enumerate() {
            let (got, out) = sink();
            let exit = book
                .run_cell(
                    &runs,
                    "a.md",
                    folder.path(),
                    "rust",
                    code,
                    i as u32 + 1,
                    &out,
                )
                .await
                .unwrap();
            let outputs = got.lock().unwrap();
            assert_eq!(exit.status, status, "{outputs:?}");
            let streamed = outputs
                .iter()
                .any(|o| matches!(o, CellOutput::Stream { .. }));
            assert!(!streamed, "{outputs:?}");
            if status == CellStatus::Error {
                let at = format!("panicked at Cell In[{}], line 3:", exit.count.unwrap());
                assert!(
                    outputs.iter().any(|o| matches!(o, CellOutput::Error { name, traceback, .. }
                        if name == "panic" && traceback == &[at.as_str(), "assertion `left == right` failed", "  left: 1", " right: 2"])),
                    "{outputs:?}"
                );
            }
        }
        book.close_sessions("a.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rust_cell_warnings_leave_panics_visible() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path();
        let env = crate::folder_env::env_dir(folder, "rust");
        std::fs::create_dir_all(&env).unwrap();
        std::fs::write(env.join("Cargo.toml"), "[package]\nedition = \"2024\"\n").unwrap();
        let cache = folder.join("cache");
        let book = Notebook::with_dirs(&cache, vec![]);
        let runs = Runs::new(&cache, std::env::var_os("PATH"));
        for warnings in [true, false] {
            let (got, out) = sink();
            let exit = book
                .run(
                    &runs,
                    CellRun {
                        note: "a.md",
                        folder,
                        fence: "rust",
                        code: r#"fn main() { panic!("still visible"); println!("unreachable"); }"#,
                        cell_id: 1,
                        answers: vec![],
                        rust_warnings: warnings,
                    },
                    &out,
                )
                .await
                .unwrap();
            assert_eq!(exit.status, CellStatus::Error);
            let text: String = got
                .lock()
                .unwrap()
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(text.contains("warning:"), warnings, "{text}");
            assert!(
                text.contains("panicked") && text.contains("still visible"),
                "{text}"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_language_without_a_kernel_runs_fresh_in_the_notes_working_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tmp.path().join("vault/notes");
        std::fs::create_dir_all(&note_dir).unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (got, out) = sink();
        let exit = book
            .run_cell(
                &runs,
                "notes/a.md",
                &note_dir,
                "bash",
                "pwd -P; echo hi",
                1,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Ok);
        let got = got.lock().unwrap().clone();
        assert_eq!(
            got[0],
            CellOutput::Started {
                kernel: "Run fresh".into()
            }
        );
        let text: String = got
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            text,
            format!(
                "{}\nhi\n",
                runs.work_dir(&note_dir).canonicalize().unwrap().display()
            )
        );
        // The source went in the cache and is gone; the vault gained nothing.
        assert_eq!(std::fs::read_dir(&note_dir).unwrap().count(), 0);
        assert_eq!(
            std::fs::read_dir(tmp.path().join("cache/cells"))
                .unwrap()
                .count(),
            0
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_manim_cell_renders_its_scene_without_importing_manim() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if crate::run::find_program("manim", &path).is_none() {
            eprintln!("manim isn't installed; skipped");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tmp.path().join("vault/notes");
        std::fs::create_dir_all(&note_dir).unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), Some(path));
        let (got, out) = sink();
        let code = "class Dot1(Scene):\n    def construct(self):\n        self.add(Dot())\n";
        let exit = book
            .run_cell(&runs, "notes/a.md", &note_dir, "manim", code, 1, &out)
            .await
            .unwrap();
        let got = got.lock().unwrap().clone();
        assert_eq!(exit.status, CellStatus::Ok, "{got:?}");
        assert!(
            got.iter()
                .any(|o| matches!(o, CellOutput::Media { path, mime }
                if path.contains("Dot1") && mime == "image/png" && Path::new(path).exists())),
            "{got:?}"
        );
        assert_eq!(std::fs::read_dir(&note_dir).unwrap().count(), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_notes_runs_in_a_language_take_turns_in_the_order_they_came() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let first = book.order("a.md", "python").await;
        let soon = Duration::from_millis(50);
        // Another note's, or another language's, needn't wait.
        drop(book.order("b.md", "python").await);
        drop(book.order("a.md", "bash").await);
        let second = book.order("a.md", "Python");
        tokio::pin!(second);
        assert!(tokio::time::timeout(soon, &mut second).await.is_err());
        // Renamed, the note's turns move with it.
        book.rename_sessions("a.md", "c.md");
        assert!(
            tokio::time::timeout(soon, book.order("c.md", "python"))
                .await
                .is_err()
        );
        assert_eq!(first.note(), "c.md");
        drop(first);
        // Sent before the rename, it runs under the new name.
        let second = tokio::time::timeout(soon, &mut second)
            .await
            .expect("its turn");
        assert_eq!(second.note(), "c.md");
        drop(second);
        drop(
            tokio::time::timeout(soon, book.order("c.md", "python"))
                .await
                .expect("free"),
        );
    }

    #[test]
    fn a_renamed_writefile_cell_deletes_its_old_module() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let work = runs.work_dir(tmp.path());
        for f in ["printing_models.py", "keep.py"] {
            std::fs::write(work.join(f), "x = 1").unwrap();
        }
        let was = "# 8-15. Printing Models\n%%writefile\ndef f(): pass";
        let code = "# 8-15. Printing Models\n%%writefile printing_functions\ndef f(): pass";
        book.drop_written_files(&runs, "a.md", tmp.path(), "py", was, &[code.into()]);
        assert!(!work.join("printing_models.py").exists());
        assert!(work.join("keep.py").exists());
        // A shell cell's implicit extension is not .py.
        std::fs::write(work.join("printing_models.py"), "x = 1").unwrap();
        book.drop_written_files(&runs, "a.md", tmp.path(), "bash", was, &[code.into()]);
        assert!(work.join("printing_models.py").exists());
    }

    #[test]
    fn deleting_a_writefile_cell_removes_its_file_unless_another_cell_writes_it() {
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tmp.path().join("notes");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::write(note_dir.join("vault.txt"), "keep").unwrap();

        let book = Notebook::with_dirs(&cache_dir, vec![]);
        let runs = Runs::new(&cache_dir, std::env::var_os("PATH"));
        let work = runs.work_dir(&note_dir);
        std::fs::write(work.join("siddhartha.txt"), "text").unwrap();
        std::fs::write(work.join("shared.txt"), "text").unwrap();

        let deleted = "%%writefile siddhartha.txt\nhttps://example.com/pg2500.txt";
        book.drop_written_files(&runs, "a.md", &note_dir, "python", deleted, &[]);
        assert!(!work.join("siddhartha.txt").exists());

        // A file still written by another remaining cell stays.
        let shared = "%%writefile shared.txt\nhello";
        book.drop_written_files(
            &runs,
            "a.md",
            &note_dir,
            "python",
            shared,
            &[shared.to_string()],
        );
        assert!(work.join("shared.txt").exists());

        // A symlink pointing into the vault is never deleted.
        let vault_link_cell = "%%writefile vault.txt\noverwrite";
        book.drop_written_files(&runs, "a.md", &note_dir, "python", vault_link_cell, &[]);
        assert!(work.join("vault.txt").symlink_metadata().is_ok());
        assert!(note_dir.join("vault.txt").exists());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_install_hint_shows_once_per_language() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let notes = |got: &[CellOutput]| {
            got.iter()
                .filter(|o| matches!(o, CellOutput::Note { .. }))
                .count()
        };
        for (id, expect) in [(1, 1), (2, 0)] {
            let (got, out) = sink();
            // Python is in the table but this notebook sees no kernels (empty dirs).
            let _ = book
                .run_cell(&runs, "a.md", tmp.path(), "python", "print(1)", id, &out)
                .await;
            assert_eq!(notes(&got.lock().unwrap()), expect);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires installed language toolchains"]
    async fn fresh_compiled_language_cells() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("notes");
        std::fs::create_dir(&folder).unwrap();
        let cache = tmp.path().join("cache");
        let book = Notebook::with_dirs(&cache, vec![]);
        let runs = Runs::new(&cache, std::env::var_os("PATH"));
        for (i, (lang, code)) in [
            (
                "zig",
                r#"pub fn main() void { @import("std").debug.print("hello", .{}); }"#,
            ),
            ("kt", r#"fun main() { println("hello") }"#),
            ("hs", r#"main = putStrLn "hello""#),
            ("ml", r#"let () = print_endline "hello""#),
            ("scala", r#"@main def hi() = println("hello")"#),
            ("lean4", r#"def main : IO Unit := IO.println "hello""#),
            ("cs", r#"System.Console.WriteLine("hello");"#),
        ]
        .into_iter()
        .enumerate()
        {
            if lang == "cs" && crate::run::find_program("dotnet", runs.search_path()).is_none() {
                eprintln!("Skipping C# without dotnet");
                continue;
            }
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "a.notebook", &folder, lang, code, i as u32 + 1, &out)
                .await
                .unwrap();
            let outputs = got.lock().unwrap();
            assert_eq!(exit.status, CellStatus::Ok, "{lang}: {outputs:?}");
            assert!(matches!(&outputs[0], CellOutput::Started { kernel } if kernel == "Run fresh"));
            let text: String = outputs
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert!(text.contains("hello"), "{lang}: {outputs:?}");
            eprintln!("{lang} passed");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn unknown_fences_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (_, out) = sink();
        let err = book
            .run_cell(&runs, "a.md", tmp.path(), "mermaid", "graph", 1, &out)
            .await
            .unwrap_err();
        assert!(matches!(err, CmdError::CantRun(_)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn any_installed_kernels_language_runs() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        std::fs::create_dir_all(data.join("kernels/ihaskell")).unwrap();
        std::fs::write(
            data.join("kernels/ihaskell/kernel.json"),
            r#"{"argv":["/bin/sh","{connection_file}"],"display_name":"Haskell","language":"haskell"}"#,
        )
        .unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![data]);
        let languages = book.cell_languages();
        assert!(languages.contains(&"haskell".to_string()));
        assert!(languages.contains(&"py".to_string()));
        assert!(!languages.contains(&"mermaid".to_string()));
        assert_eq!(book.kernel_for("haskell").unwrap().name, "ihaskell");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_stop_after_a_cell_ends_is_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let run = |id| {
            let (book, runs, folder) = (&book, &runs, tmp.path());
            async move {
                let (_, out) = sink();
                book.run_cell(runs, "a.md", folder, "bash", "echo ran", id, &out)
                    .await
                    .unwrap()
                    .status
            }
        };
        assert_eq!(run(9).await, CellStatus::Ok);
        // Stop reached the backend just after the cell ended.
        book.stop_cell(&runs, 9).await;
        assert_eq!(run(9).await, CellStatus::Ok);
        // A stop before the run still counts, for that run only.
        book.stop_cell(&runs, 10).await;
        assert_eq!(run(10).await, CellStatus::Stopped);
        assert_eq!(run(10).await, CellStatus::Ok);
        // A reloaded page counts ids from 1 again: its early stop still counts.
        book.page_loaded(&runs);
        book.stop_cell(&runs, 9).await;
        assert_eq!(run(9).await, CellStatus::Stopped);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_dead_session_restarts_with_a_note() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (_, out) = sink();
        let died = book
            .run_cell(
                &runs,
                "a.md",
                tmp.path(),
                "python",
                "import os\nos._exit(1)",
                1,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(died.status, CellStatus::Died);
        let (got, out) = sink();
        let next = book
            .run_cell(
                &runs,
                "a.md",
                tmp.path(),
                "python",
                "print('back')",
                2,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(next.status, CellStatus::Ok);
        assert!(
            got.lock()
                .unwrap()
                .iter()
                .any(|o| matches!(o, CellOutput::Note { text } if text.contains("restarted")))
        );
        book.close_sessions("a.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_reloaded_page_ends_the_old_pages_sessions() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (_, out) = sink();
        book.run_cell(&runs, "a.md", tmp.path(), "python", "x = 1", 1, &out)
            .await
            .unwrap();
        let session = book.held("a.md", "python").await.unwrap();
        book.page_loaded(&runs);
        // Nothing the new page runs lands in the old page's session.
        assert!(!book.has_sessions());
        let ended = tokio::time::timeout(Duration::from_secs(30), async {
            while !session.is_dead() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(ended.is_ok(), "the old page's kernel outlived the reload");
        let (_, out) = sink();
        let exit = book
            .run_cell(&runs, "a.md", tmp.path(), "python", "x", 1, &out)
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Error);
        book.close_sessions("a.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_warmed_kernel_is_the_one_the_first_cell_runs_in() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        book.warm(&runs, "a.md", tmp.path(), "py").await;
        let warmed = book.held("a.md", "python").await.expect("warmed");
        assert!(!warmed.is_claimed());
        let (_, out) = sink();
        book.run_cell(&runs, "a.md", tmp.path(), "python", "x = 1", 1, &out)
            .await
            .unwrap();
        let ran_in = book.held("a.md", "python").await.unwrap();
        assert!(Arc::ptr_eq(&warmed, &ran_in));
        // A cell ran in it, so leaving the screen keeps it.
        book.cool("a.md").await;
        assert!(book.held("a.md", "python").await.is_some());
        book.close_sessions("a.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_program_built_ahead_runs_only_when_asked_and_from_that_build() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        if book.kernel_for("rust").is_none() {
            eprintln!("skipped: no Rust kernel installed");
            return;
        }
        let made = tmp.path().join("made");
        let code = format!(
            "fn main() {{\n    std::fs::write({:?}, \"x\").unwrap();\n    println!(\"ran\");\n}}",
            made.to_string_lossy()
        );
        book.build_ahead(&runs, "a.notebook", tmp.path(), "rust", &code)
            .await;
        assert!(!made.exists(), "building ahead ran the cell");
        assert_eq!(book.rust.lone_bundles(), 1);
        let (got, out) = sink();
        let exit = book
            .run_cell(&runs, "a.notebook", tmp.path(), "rust", &code, 1, &out)
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Ok);
        assert!(made.exists());
        assert_eq!(book.rust.lone_bundles(), 1, "built twice");
        assert!(got.lock().unwrap().iter().any(
            |o| matches!(o, CellOutput::Stream { stderr: false, text, .. } if text == "ran\n")
        ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_warmed_kernel_no_cell_ran_in_ends_when_the_note_leaves() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        book.warm(&runs, "a.md", tmp.path(), "python").await;
        let warmed = book.held("a.md", "python").await.expect("warmed");
        book.cool("a.md").await;
        assert!(book.held("a.md", "python").await.is_none());
        assert!(warmed.is_dead());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn completion_asks_the_note_s_kernel_and_starts_none() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        assert!(book.complete("a.md", "py", "pri", 3, true).await.is_none());
        assert!(!book.has_sessions());
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (_, out) = sink();
        book.run_cell(
            &runs,
            "a.md",
            tmp.path(),
            "python",
            "frame_count = 1",
            1,
            &out,
        )
        .await
        .unwrap();
        let found = book
            .complete("a.md", "py", "frame_c", 7, true)
            .await
            .expect("an answer");
        assert!(found.matches.contains(&"frame_count".into()), "{found:?}");
        assert!(
            book.complete("b.md", "py", "frame_c", 7, true)
                .await
                .is_none()
        );
        book.close_sessions("a.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn warming_a_language_without_a_kernel_starts_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        book.warm(&runs, "a.md", tmp.path(), "bash").await;
        book.warm(&runs, "a.md", tmp.path(), "not a fence").await;
        assert!(!book.has_sessions());
    }

    #[test]
    fn a_missing_kernel_is_looked_for_again_only_after_a_moment() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![data.clone()]);
        assert!(book.kernel_for("haskell").is_none());
        std::fs::create_dir_all(data.join("kernels/ihaskell")).unwrap();
        std::fs::write(
            data.join("kernels/ihaskell/kernel.json"),
            r#"{"argv":["/bin/sh","{connection_file}"],"display_name":"Haskell","language":"haskell"}"#,
        )
        .unwrap();
        assert!(book.kernel_for("haskell").is_none());
        *book.scanned.lock() = Some(Instant::now() - RESCAN_AFTER);
        assert_eq!(book.kernel_for("haskell").unwrap().name, "ihaskell");
    }

    #[test]
    fn a_kernel_orchid_installed_is_looked_for_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![data.clone()]);
        assert!(book.kernel_for("haskell").is_none());
        std::fs::create_dir_all(data.join("kernels/ihaskell")).unwrap();
        std::fs::write(
            data.join("kernels/ihaskell/kernel.json"),
            r#"{"argv":["/bin/sh","{connection_file}"],"display_name":"Haskell","language":"haskell"}"#,
        )
        .unwrap();
        book.kernels_added.store(true, Ordering::SeqCst);
        assert_eq!(book.kernel_for("haskell").unwrap().name, "ihaskell");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_old_pages_cell_starts_no_session_after_a_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        std::fs::create_dir_all(data.join("kernels/ihaskell")).unwrap();
        std::fs::write(
            data.join("kernels/ihaskell/kernel.json"),
            r#"{"argv":["/bin/sh","{connection_file}"],"display_name":"Haskell","language":"haskell"}"#,
        )
        .unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![data]);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        // The cell began on the old page; the reload came before its session.
        let key = book.cells.key(1);
        book.page_loaded(&runs);
        let (got, out) = sink();
        let exit = book
            .run_once(
                &runs,
                CellRun {
                    note: "a.md",
                    folder: tmp.path(),
                    fence: "haskell",
                    code: "main",
                    cell_id: 1,
                    answers: vec![],
                    rust_warnings: true,
                },
                key,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Stopped);
        assert!(got.lock().unwrap().is_empty());
        assert!(!book.has_sessions());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn kill_all_kills_a_kernel_whose_session_is_locked() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped: no Python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (_, out) = sink();
        book.run_cell(&runs, "a.md", tmp.path(), "python", "x = 1", 1, &out)
            .await
            .unwrap();
        let slot = book.open_language("a.md", "python").unwrap();
        // As while a session starts or shuts down.
        let held = slot.session.lock().await;
        let session = held.clone().unwrap();
        book.kill_all();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while !session.is_dead() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(ended.is_ok(), "the kernel outlived kill_all");
        assert_eq!(
            std::fs::read_dir(tmp.path().join("cache/kernels"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn renaming_a_folder_moves_its_notes_sessions() {
        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::with_dirs(&tmp.path().join("cache"), vec![]);
        book.note("old/a.md");
        book.note("older.md");
        book.rename_sessions("old", "new");
        let notes = book.notes.lock();
        let mut names: Vec<_> = notes.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, ["new/a.md", "older.md"]);
        assert_eq!(notes["new/a.md"].name(), "new/a.md");
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires uv and Python packages"]
    async fn folder_python_serves_scripts_and_cells_without_sharing_state() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("vault");
        let course = vault.join("course");
        std::fs::create_dir_all(&course).unwrap();
        let runs = Runs::new(&tmp.path().join("runs"), std::env::var_os("PATH"));
        // On record, not yet made here: the first run makes it.
        std::fs::write(course.join(".python-version"), "3.13\n").unwrap();
        std::fs::write(course.join("requirements.txt"), "pytest==9.2.0\n").unwrap();
        let source = course.join("exercise.py");
        std::fs::write(
            &source,
            "import pytest; assert pytest.__version__ == '9.2.0'",
        )
        .unwrap();
        assert_eq!(
            runs.run_file(1, &source, &vault, &|_| {})
                .await
                .unwrap()
                .code,
            Some(0)
        );

        let envs = tmp.path().join("private-envs");
        let book = Notebook::new(&tmp.path().join("kernels"), Some(envs.clone()));
        for (id, note, code) in [
            (1, "course/study.notebook", "import pytest; marker = 42"),
            (
                2,
                "course/example.md",
                "import pytest; assert 'marker' not in globals()",
            ),
            (3, "course/study.notebook", "assert marker == 42"),
        ] {
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, note, &course, "python", code, id, &out)
                .await
                .unwrap();
            assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        }
        assert!(!envs.join("notes.json").exists());
        // The environment's packages keep their byte code, so the next session
        // needn't compile them; a module a cell writes leaves none, and is
        // read afresh when rewritten.
        for (id, code) in [
            (4, "%%writefile shapes.py\nside = 1"),
            (5, "import shapes; assert shapes.side == 1"),
            (6, "%%writefile shapes.py\nside = 2"),
            (7, "import shapes; assert shapes.side == 2"),
            (
                8,
                "import os, pytest\nassert os.path.exists(pytest.__cached__)\nassert not os.path.exists('__pycache__')\nassert not os.path.exists(shapes.__cached__)",
            ),
        ] {
            let (got, out) = sink();
            let exit = book
                .run_cell(
                    &runs,
                    "course/study.notebook",
                    &course,
                    "python",
                    code,
                    id,
                    &out,
                )
                .await
                .unwrap();
            assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        }
        book.close_sessions("course/study.notebook").await;
        book.close_sessions("course/example.md").await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires uv and Python"]
    async fn title_cells_and_scripts_share_only_their_own_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault");
        let runs = Runs::new(&tmp.path().join("runs"), std::env::var_os("PATH"));
        let envs = tmp.path().join("private-envs");
        let book = Notebook::new(&tmp.path().join("kernels"), Some(envs.clone()));
        for (id, path) in [
            "Books/A/One",
            "Books/A/Two",
            "Books/B/One",
            "Courses/A/Labs",
        ]
        .iter()
        .enumerate()
        {
            let folder = root.join(path);
            std::fs::create_dir_all(&folder).unwrap();
            let note = format!("{path}/study.md");
            let title = folder.parent().unwrap();
            let env = title.join(".orchid/envs/python");
            assert!(book.warm(&runs, &note, &folder, "python").await.is_none());
            assert_eq!(env.exists(), id == 1);
            let code = format!(
                "import sys, pathlib\nassert pathlib.Path(sys.prefix).resolve() == pathlib.Path({:?}).resolve()",
                env
            );
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, &note, &folder, "python", &code, id as u32, &out)
                .await
                .unwrap();
            assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
            book.close_sessions(&note).await;
            let source = folder.join("check.py");
            std::fs::write(&source, &code).unwrap();
            crate::folder_env::ensure_run_python(
                &source,
                &root,
                runs.search_path(),
                &|| false,
                &|_| {},
            )
            .await
            .unwrap();
            assert_eq!(
                runs.run_vault_file(10, &source, &root, &|_| {})
                    .unwrap()
                    .code,
                Some(0)
            );
            assert!(!folder.join(".orchid/envs").exists());
            assert_eq!(
                std::fs::read_dir(title.join(".orchid/envs"))
                    .unwrap()
                    .count(),
                1
            );
            assert!(!title.parent().unwrap().join(".orchid/envs").exists());
        }
        assert!(!envs.join("notes.json").exists());
    }

    /// Queued cells' packages install with the first cell's, but a module
    /// the running cell writes is none, and one of theirs that won't install
    /// says nothing there and is looked for again at its own cell's run. Needs the network. Run with
    /// `cargo test --lib notebook::tests::real_queued -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Jupyter kernel and package install"]
    async fn real_queued_cells_packages_install_quietly() {
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tempfile::tempdir().unwrap();
        let book = Notebook::new_deferred(&tmp.path().join("cache"), Some(tmp.path().join("envs")));
        // These notes exist only in memory. Finish pruning before their environments are created.
        book.housekeeping();
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let run = |code: &'static str, id| {
            let (book, runs, dir) = (&book, &runs, note_dir.path());
            async move {
                let (got, out) = sink();
                let exit = book
                    .run_cell(runs, "n.md", dir, "python", code, id, &out)
                    .await
                    .unwrap();
                let got = got.lock().unwrap().clone();
                (exit.status, got)
            }
        };
        let said_couldnt = |got: &[CellOutput]| {
            got.iter().any(
                |o| matches!(o, CellOutput::Note { text } if text.starts_with("Couldn't install")),
            )
        };
        // The running cell writes `pizza`: a queued `import pizza` is no package.
        book.install_ahead("n.md", "python", vec!["import pizza".into()]);
        let (status, got) = run("%%writefile pizza.py\ndef make(): pass", 1).await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert!(
            !got.iter()
                .any(|o| matches!(o, CellOutput::Installing { .. })),
            "{got:?}"
        );
        // So does a labelled bare `%%writefile`, named by its label.
        book.install_ahead("n.md", "python", vec!["import printing_models".into()]);
        let (status, got) = run("# 8-15. Printing Models\n%%writefile\ndef make(): pass", 2).await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert!(
            !got.iter()
                .any(|o| matches!(o, CellOutput::Installing { .. })),
            "{got:?}"
        );
        let wrote = |o: &CellOutput| matches!(o, CellOutput::Stream { text, .. } if text.contains("printing_models.py"));
        assert!(got.iter().any(wrote), "{got:?}");
        // A queued guess that won't install is quiet on the first cell...
        book.install_ahead(
            "n.md",
            "python",
            vec!["import tabulate\nimport orchid_no_such_pkg_42".into()],
        );
        let (status, got) = run("print(1)", 2).await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert!(
            !said_couldnt(&got),
            "a queued cell's guess was told on the first: {got:?}"
        );
        // ...the others then install at their own runs...
        let (status, got) = run("import tabulate", 3).await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert!(!said_couldnt(&got), "{got:?}");
        // ...and the guess is looked for again at its own, and told there.
        let (_, got) = run("import orchid_no_such_pkg_42", 4).await;
        assert!(said_couldnt(&got), "{got:?}");
        book.close_sessions("n.md").await;
    }

    /// A package a cell imports is installed into the note's environment
    /// and the cell runs; the next run doesn't look again, and another note
    /// installs its own. Needs the network.
    /// Run with
    /// `cargo test --lib notebook::tests::real_packages -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Jupyter kernel and package install"]
    async fn real_packages_install_as_cells_import_them() {
        let cases = [
            (
                "python",
                "import tabulate  # @0.8\nassert tabulate.__version__.startswith('0.8')\nprint(tabulate.tabulate([[42]]).splitlines()[1])",
            ),
            (
                "julia",
                "using Example  # @0.5\n@assert pkgversion(Example) < v\"0.6\"\nprintln(Example.hello(\"42\"))",
            ),
            (
                "r",
                "library(praise)  # @1.0.0\nstopifnot(packageVersion(\"praise\") == \"1.0.0\")\ncat(42, \"\\n\")",
            ),
            (
                "rust",
                "use itoa; // @1\nprintln!(\"{}\", itoa::Buffer::new().format(42));",
            ),
        ];
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tempfile::tempdir().unwrap();
        let envs = tmp.path().join("envs");
        let book = Notebook::new_deferred(&tmp.path().join("cache"), Some(envs.clone()));
        // These notes exist only in memory. Finish pruning before their environments are created.
        book.housekeeping();
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        for (lang, code) in cases {
            if lang != "python" && book.kernel_for(lang).is_none() {
                eprintln!("{lang}: skipped, no kernel installed");
                continue;
            }
            let started = Instant::now();
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "n.md", note_dir.path(), lang, code, 1, &out)
                .await
                .unwrap();
            let got = got.lock().unwrap().clone();
            assert_eq!(exit.status, CellStatus::Ok, "{lang}: {got:?}");
            assert!(
                got.iter()
                    .any(|o| matches!(o, CellOutput::Installing { .. })),
                "{lang}: {got:?}"
            );
            let text: String = got
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream {
                        stderr: false,
                        text,
                        ..
                    } => Some(text.clone()),
                    _ => None,
                })
                .collect();
            assert!(text.contains("42"), "{lang}: printed {text:?}");
            // Known now: the second run neither looks nor installs.
            let (again, out) = sink();
            book.run_cell(&runs, "n.md", note_dir.path(), lang, code, 2, &out)
                .await
                .unwrap();
            assert!(
                !again
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|o| matches!(o, CellOutput::Note { .. } | CellOutput::Installing { .. })),
                "{lang}: installed twice"
            );
            book.close_sessions("n.md").await;
            eprintln!("{lang}: ok in {:.1?}", started.elapsed());
            // Another note has an environment of its own: it installs again.
            let started = Instant::now();
            let (other, out) = sink();
            let exit = book
                .run_cell(&runs, "m.md", note_dir.path(), lang, code, 4, &out)
                .await
                .unwrap();
            let other = other.lock().unwrap().clone();
            assert_eq!(exit.status, CellStatus::Ok, "{lang}: {other:?}");
            assert!(
                other
                    .iter()
                    .any(|o| matches!(o, CellOutput::Installing { .. })),
                "{lang}: the second note saw the first's packages"
            );
            book.close_sessions("m.md").await;
            eprintln!("{lang}: second note ok in {:.1?}", started.elapsed());
        }
        // A new pin under a loaded package installs it, and asks for a restart.
        let (got, out) = sink();
        book.run_cell(
            &runs,
            "n.md",
            note_dir.path(),
            "python",
            "import tabulate  # @0.8",
            5,
            &out,
        )
        .await
        .unwrap();
        let (got2, out2) = sink();
        book.run_cell(
            &runs,
            "n.md",
            note_dir.path(),
            "python",
            "import tabulate  # @0.9",
            6,
            &out2,
        )
        .await
        .unwrap();
        drop(got);
        assert!(got2.lock().unwrap().iter().any(
            |o| matches!(o, CellOutput::Note { text } if text == "Restart sessions to load tabulate @0.9.")
        ), "{:?}", got2.lock().unwrap());
        book.close_sessions("n.md").await;
        let (got, out) = sink();
        book.run_cell(
            &runs,
            "n.md",
            note_dir.path(),
            "python",
            "import tabulate\nassert tabulate.__version__.startswith('0.9')",
            7,
            &out,
        )
        .await
        .unwrap();
        assert!(
            !got.lock()
                .unwrap()
                .iter()
                .any(|o| matches!(o, CellOutput::Error { .. })),
            "{:?}",
            got.lock().unwrap()
        );
        book.close_sessions("n.md").await;
        // A package that doesn't exist says so, and the cell fails as it would.
        let (got, out) = sink();
        let exit = book
            .run_cell(
                &runs,
                "n.md",
                note_dir.path(),
                "python",
                "import orchid_no_such_package_zz",
                3,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Error);
        assert!(got.lock().unwrap().iter().any(
            |o| matches!(o, CellOutput::Note { text } if text == "Couldn't install orchid_no_such_package_zz.")
        ));
        book.close_sessions("n.md").await;
        assert!(envs.join("kernel/orchid-ready").exists());
        assert_eq!(std::fs::read_dir(note_dir.path()).unwrap().count(), 0);
        // Its Python links to what the kernel's does, not to a versioned
        // path an upgrade removes; one that's gone anyway is made again.
        let python = book
            .note_envs(&note_dir.path().join("n.md"))
            .unwrap()
            .join("python/bin/python");
        assert_eq!(
            std::fs::read_link(&python).unwrap(),
            std::fs::read_link(envs.join("kernel/bin/python")).unwrap()
        );
        std::fs::remove_file(&python).unwrap();
        std::os::unix::fs::symlink(tmp.path().join("upgraded-away"), &python).unwrap();
        let (got, out) = sink();
        let exit = book
            .run_cell(
                &runs,
                "n.md",
                note_dir.path(),
                "python",
                "print(42)",
                8,
                &out,
            )
            .await
            .unwrap();
        assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        book.close_sessions("n.md").await;
        // Deleting a note deletes its environments.
        let note = note_dir.path().join("n.md");
        let note_envs = book.note_envs(&note).unwrap();
        assert!(note_envs.join("python").exists());
        book.deleted(&runs, "n.md", &note).await;
        assert!(!note_envs.exists());
    }

    /// A real Python kernel reads the note's files and what it saves stays
    /// out of the vault; skipped without the kernel.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Jupyter kernel"]
    async fn a_real_kernel_reads_the_notes_files_and_saves_out_of_the_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::write(note_dir.join("data.txt"), "41").unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        if book.kernel_for("python").is_none() {
            eprintln!("skipped, no python kernel installed");
            return;
        }
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (got, out) = sink();
        let code = "n = int(open('data.txt').read())\nopen('plot.png', 'w').write(str(n + 1))";
        let exit = book
            .run_cell(&runs, "n.md", &note_dir, "python", code, 1, &out)
            .await
            .unwrap();
        book.close_sessions("n.md").await;
        assert_eq!(exit.status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        let saved = runs.work_dir(&note_dir).join("plot.png");
        assert_eq!(std::fs::read_to_string(&saved).unwrap(), "42");
        assert!(got.lock().unwrap().contains(&CellOutput::Media {
            path: saved.to_string_lossy().into_owned(),
            mime: "image/png".into()
        }));
        let names: Vec<_> = std::fs::read_dir(&note_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(names, ["data.txt"]);
    }

    /// Real kernels share variables between cells; skips any language whose
    /// kernel isn't installed. Run with
    /// `cargo test --lib notebook::tests::real_kernels -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Jupyter kernels"]
    async fn real_kernels_share_variables_between_cells() {
        let cases: [(&str, &str, &str); 8] = [
            ("python", "x = 41", "print(x + 1)"),
            ("julia", "y = 41", "println(y + 1)"),
            ("r", "z <- 41", "cat(z + 1, \"\\n\")"),
            ("rust", "let w = 41;", "println!(\"{}\", w + 1);"),
            (
                "cpp",
                "#include <iostream>\nint v = 41;",
                "std::cout << v + 1 << std::endl;",
            ),
            (
                "c",
                "#include <stdio.h>\nint u = 41;",
                "printf(\"%d\\n\", u + 1);",
            ),
            ("typescript", "const t: number = 41;", "console.log(t + 1);"),
            ("javascript", "var s = 41;", "console.log(s + 1);"),
        ];
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tempfile::tempdir_in(tmp.path()).unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let mut ran = 0;
        for (lang, define, usage) in cases {
            if book.kernel_for(lang).is_none() {
                eprintln!("{lang}: skipped, no kernel installed");
                continue;
            }
            ran += 1;
            if matches!(lang, "c" | "cpp") {
                let env = crate::folder_env::env_dir(tmp.path(), lang);
                std::fs::create_dir_all(&env).unwrap();
                std::fs::write(env.join("flags.txt"), "-DORCHID_TEST").unwrap();
            }
            let started = Instant::now();
            let (_, out) = sink();
            let first = book
                .run_cell(&runs, "n.md", note_dir.path(), lang, define, 1, &out)
                .await
                .unwrap();
            assert_eq!(first.status, CellStatus::Ok, "{lang}: definition cell");
            let (got, out) = sink();
            let second = book
                .run_cell(&runs, "n.md", note_dir.path(), lang, usage, 2, &out)
                .await
                .unwrap();
            assert_eq!(second.status, CellStatus::Ok, "{lang}: use cell");
            let text: String = got
                .lock()
                .unwrap()
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.clone()),
                    _ => None,
                })
                .collect();
            assert!(text.contains("42"), "{lang}: printed {text:?}");
            book.close_sessions("n.md").await;
            eprintln!(
                "{lang}: ok, printed {:?} in {:.1?}",
                text.trim(),
                started.elapsed()
            );
        }
        assert_eq!(std::fs::read_dir(note_dir.path()).unwrap().count(), 0);
        assert!(ran > 0, "no kernel installed, so nothing was tested");
    }

    /// Real kernels' errors name the cell's line, by the count the cell gets,
    /// in the forms traceback.ts reads. Run with
    /// `cargo test --lib notebook::tests::real_errors -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Jupyter kernels"]
    async fn real_errors_name_the_cells_line() {
        // `{n}` is the cell's count; the second cell fails.
        let cases: [(&str, &str, &str, &str); 9] = [
            ("julia", "a = 1", "b = 1\nerror(\"no\")", "In[{n}]:2"),
            ("julia", "a = 1", "b = 1\nb = ]", "In[{n}]:2:"),
            (
                "r",
                "a <- 1",
                "# c\n\nb <- a + nope",
                "Cell In[{n}], line 3",
            ),
            (
                "r",
                "f <- function(a) {\n  a + nope\n}",
                "b <- 1\n\nf(1)\nb",
                "Cell In[{n}], line 3",
            ),
            (
                "r",
                "a <- 1",
                "for (i in 1:2) {\n  a <- 2\n  stop(\"no\")\n}",
                "Cell In[{n}], line 3",
            ),
            ("r", "a <- 1", "b <- 1\nb <- )", "<text>:2:6:"),
            (
                "cpp",
                "int a = 1;",
                "int b = 1;\nint c = zz;",
                ":2:9: error:",
            ),
            ("c", "int a = 1;", "int b = 1;\nint c = zz;", ":2:9: error:"),
            (
                "typescript",
                "const a: number = 1;",
                "const b = 1;\nthrow new Error(\"x\");",
                "<anonymous>:2:",
            ),
        ];
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tempfile::tempdir_in(tmp.path()).unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let mut wrong = Vec::new();
        for (lang, first, failing, says) in cases {
            if book.kernel_for(lang).is_none() {
                eprintln!("{lang}: skipped, no kernel installed");
                continue;
            }
            let (_, out) = sink();
            book.run_cell(&runs, "n.md", note_dir.path(), lang, first, 1, &out)
                .await
                .unwrap();
            let (got, out) = sink();
            let exit = book
                .run_cell(&runs, "n.md", note_dir.path(), lang, failing, 2, &out)
                .await
                .unwrap();
            let says = says.replace("{n}", &exit.count.unwrap_or_default().to_string());
            let said = got
                .lock()
                .unwrap()
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Error { traceback, .. } => Some(traceback.join("\n")),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            eprintln!("{lang}: {says:?} in {said:?}");
            if exit.status != CellStatus::Error || !said.contains(&says) {
                wrong.push(format!("{lang}: {failing:?}"));
            }
            book.close_sessions("n.md").await;
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A real Python kernel wraps a cell's value at the code's line length
    /// (72): a dict wider than that one entry per line, a short one on one.
    /// Run with `cargo test --lib notebook::tests::a_real_python -- --ignored`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires local Python Jupyter kernel"]
    async fn a_real_python_kernel_wraps_values_at_the_line_length() {
        let tmp = tempfile::tempdir().unwrap();
        let note_dir = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        let runs = Runs::new(&tmp.path().join("cache"), std::env::var_os("PATH"));
        let (got, out) = sink();
        let cell =
            "{'name': 'orchid', 'theme': 'paper', 'font_size': 16, 'width': 72000000000}\n[1, 2]";
        let run = book
            .run_cell(&runs, "n.md", note_dir.path(), "python", cell, 1, &out)
            .await
            .unwrap();
        assert_eq!(run.status, CellStatus::Ok);
        let values: Vec<String> = got
            .lock()
            .unwrap()
            .iter()
            .filter_map(|o| match o {
                CellOutput::Value { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            values,
            [
                "{'name': 'orchid',\n 'theme': 'paper',\n 'font_size': 16,\n 'width': 72000000000}",
                "[1, 2]"
            ]
        );
        book.close_sessions("n.md").await;
    }

    #[tokio::test]
    async fn forgetting_drops_only_the_named_variables_and_starts_no_session() {
        let names = vec!["x".to_string(), "never_set".to_string()];
        let path = std::env::var_os("PATH").unwrap_or_default();
        for (language, program, flag, set, left) in [
            (
                "python",
                "python3",
                "-c",
                "x = 1\ny = 2",
                "print('x' in globals(), y, '_orchid_name' in globals())",
            ),
            (
                "r",
                "Rscript",
                "-e",
                "x <- 1\ny <- 2",
                "cat(exists('x'), y, exists('_orchid_name'))",
            ),
        ] {
            let Some(program) = crate::run::find_program(program, &path) else {
                continue;
            };
            let code = format!("{set}\n{}\n{left}", forget_code(language, &names).unwrap());
            let out = std::process::Command::new(program)
                .args([flag, &code])
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).trim().to_lowercase(),
                "false 2 false",
                "{language}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        assert_eq!(forget_code("javascript", &names), None);
        assert_eq!(forget_code("typescript", &names), None);
        assert_eq!(forget_code("julia", &names), None);
        assert_eq!(forget_code("python", &[]), None);

        let tmp = tempfile::tempdir().unwrap();
        let book = Notebook::new(&tmp.path().join("cache"), None);
        assert!(!book.forget_variables("a.notebook", "python", &names).await);
        assert!(!book.has_sessions());
        assert!(book.notes.lock().is_empty());
    }

    #[tokio::test]
    async fn deleting_a_note_drops_what_was_kept_of_it() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        let book = Notebook::new(&cache, None);
        book.note("gone.notebook");
        let runs = Runs::new(&cache, None);
        book.deleted(&runs, "gone.notebook", tmp.path()).await;
        assert!(book.notes.lock().is_empty());
    }
}
