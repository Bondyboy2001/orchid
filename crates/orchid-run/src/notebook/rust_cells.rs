//! Rust cells that need nothing from a session, built with `rustc`: many at
//! once, or one ahead of its run (see `rust_batch`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Instant, SystemTime};

use tokio::sync::Mutex;

use super::cells::{Cells, Key, Running};
use super::kernels::Kernel;
use super::magic::{self, Magic};
use super::note_state::NoteState;
use super::rust_batch::{
    self, Batch, Candidate, MIN_BATCH, Prepared, Ready, RustBatchCache, RustEnv,
};
use super::rust_package::{self, Build, PackageCell, Packages};
use super::rust_source::rust_batch_body;
use super::session::Session;
use super::{BatchCellResult, CellExit, CellOutput, CellStatus, Out, show_made};
use crate::run::{Runs, millis_since};

/// What a note's Rust cells leave for the ones after them.
#[derive(Default)]
pub(super) struct RustNote {
    /// Cells prepared by an earlier cell's batch.
    batch: Option<Batch>,
    /// What batched cells defined, which a session gets once a cell in it
    /// uses it.
    deferred: Vec<DeferredDef>,
    /// The top-level symbols the live session has ("*": it may have any).
    defined: HashSet<String>,
    /// What its `%%package` cells wrote.
    pub packages: Packages,
}

struct DeferredDef {
    code: String,
    defines: Vec<String>,
    uses: Vec<String>,
}

/// Partition `entries` into those transitively needed by `initial_uses`
/// (preserving document order) and those remaining.
fn select_deferred(entries: &mut Vec<DeferredDef>, initial_uses: Vec<String>) -> Vec<DeferredDef> {
    let mut needed: HashSet<String> = initial_uses.into_iter().collect();
    if needed.is_empty() || entries.is_empty() {
        return Vec::new();
    }
    let mut pick = vec![false; entries.len()];
    // Walk backward so transitive dependencies of picked cells are included.
    for idx in (0..entries.len()).rev() {
        if entries[idx].defines.iter().any(|d| needed.contains(d)) {
            pick[idx] = true;
            needed.extend(entries[idx].uses.iter().cloned());
        }
    }
    if !pick.iter().any(|&p| p) {
        return Vec::new();
    }
    let mut picked = Vec::new();
    let mut kept = Vec::new();
    for (flag, entry) in pick.into_iter().zip(entries.drain(..)) {
        if flag {
            picked.push(entry);
        } else {
            kept.push(entry);
        }
    }
    *entries = kept;
    picked
}

impl RustNote {
    /// The session ended, and what it had with it.
    pub fn session_lost(&mut self) {
        self.deferred.clear();
        self.defined.clear();
    }

    /// Whether `code` names something an earlier batched cell defined, which
    /// only a session can give it (see `replay`).
    fn uses_deferred(&self, code: &str) -> bool {
        !self.deferred.is_empty()
            && orchid_cells::analyze("rust", code).is_none_or(|syms| {
                self.deferred
                    .iter()
                    .any(|e| e.defines.iter().any(|d| syms.uses.contains(d)))
            })
    }
}

/// `block` ran in `note`'s session, which has what it defines now.
pub(super) fn record_defined(note: &NoteState, block: &str) {
    let Some(body) = rust_batch_body(block) else {
        return;
    };
    let symbols = orchid_cells::analyze("rust", body);
    let defined = &mut note.rust.lock().defined;
    if symbols.is_none() || body.contains("::*") {
        defined.insert("*".into());
    }
    defined.extend(symbols.into_iter().flat_map(|s| s.defines));
}

pub(super) fn defer(note: &NoteState, code: String, defines: Vec<String>) {
    if defines.is_empty() {
        return;
    }
    let uses = orchid_cells::analyze("rust", &code)
        .map(|s| s.uses)
        .unwrap_or_default();
    let deferred = &mut note.rust.lock().deferred;
    // Drop exact duplicates or superseded entries that define the same symbol set.
    deferred.retain(|existing| existing.code != code && existing.defines != defines);
    deferred.push(DeferredDef {
        code,
        defines,
        uses,
    });
}

/// Give `session` what `note`'s batched cells defined that `code` uses.
pub(super) async fn replay(note: &NoteState, session: &Session, run: u32, code: &str) {
    if note.rust.lock().deferred.is_empty() {
        return;
    }
    let Some(symbols) = orchid_cells::analyze("rust", code) else {
        return;
    };
    let used = select_deferred(&mut note.rust.lock().deferred, symbols.uses);
    for def in used {
        let (status, _) = session.query(run, &def.code).await;
        if status == CellStatus::Ok {
            note.rust.lock().defined.extend(def.defines);
        }
    }
}

/// A note's cells, as a run of them needs them.
pub(super) struct Place<'a> {
    pub runs: &'a Runs,
    pub folder: &'a Path,
    pub note: &'a NoteState,
    pub cells: &'a Cells,
    pub kernel: &'a (dyn Fn() -> Option<Kernel> + Sync),
}

impl Place<'_> {
    /// Which of `codes` need no session, and the rest.
    fn split(&self, codes: &[String]) -> (RustEnv, Vec<Candidate>, Vec<String>) {
        let env = RustEnv::discover(self.folder);
        let (defined, packages) = {
            let rust = self.note.rust.lock();
            (rust.defined.clone(), rust.packages.idents(codes))
        };
        let (alone, rest) =
            rust_batch::split_candidates(codes, &defined, &env.crate_names, &packages);
        (env, alone, rest)
    }
}

/// The program being built ahead of its run: its code, the lock held until
/// it's built, and what calls it off.
struct BuildAhead {
    code: String,
    built: Arc<Mutex<()>>,
    cancel: Arc<AtomicBool>,
}

pub(super) struct RustCells {
    /// Folders' crates, built once for all their cells.
    deps: PathBuf,
    /// Notes' `%%package`s, a folder each.
    packages: PathBuf,
    /// What cells compiled to and printed, kept across repeat Run Alls.
    cache: Arc<parking_lot::Mutex<RustBatchCache>>,
    building: parking_lot::Mutex<Option<BuildAhead>>,
    /// The execution count of cells run without a session.
    count: AtomicU32,
}

impl RustCells {
    pub fn new(cache: &Path) -> RustCells {
        RustCells {
            deps: cache.join("rust-env-deps"),
            packages: cache.join("rust-packages"),
            cache: Arc::default(),
            building: parking_lot::Mutex::default(),
            count: AtomicU32::new(1),
        }
    }

    pub fn prune(&self) {
        rust_batch::prune_env_deps(&self.deps, rust_batch::ENV_DEPS_STAMP);
        rust_batch::prune_env_deps(&self.packages, rust_package::STAMP);
    }

    #[cfg(test)]
    pub fn lone_bundles(&self) -> usize {
        self.cache.lock().lone_bundles()
    }

    /// The page reloaded: every cell runs again, from what it compiled to.
    pub fn reload(&self) {
        self.cache.lock().clear_executed();
    }

    async fn prepare(
        &self,
        at: &Place<'_>,
        kernel: &Kernel,
        env: RustEnv,
        cells: Vec<Candidate>,
        cancel: &Arc<AtomicBool>,
    ) -> Option<Batch> {
        rust_batch::prepare(
            at.runs.work_dir(at.folder),
            env,
            self.deps.clone(),
            cells,
            at.runs.search_path().clone(),
            kernel.spec.env.clone(),
            Arc::clone(&self.cache),
            Arc::clone(cancel),
        )
        .await
    }

    /// Build the program `code` before it's run, so its run needn't wait for
    /// `rustc` or macOS's scan of the new binary. None of its code runs. Nothing
    /// for a cell that isn't a program of its own, or that needs crates.
    pub async fn build_ahead(&self, at: &Place<'_>, code: &str) {
        let Some(code) = rust_batch_body(code) else {
            return;
        };
        let (env, cells, _) = at.split(&[code.to_string()]);
        if !cells
            .first()
            .is_some_and(|c| c.is_program() && !c.uses_env_crates)
            || at.note.rust.lock().uses_deferred(code)
        {
            return;
        }
        let Some(kernel) = (at.kernel)() else {
            return;
        };
        let built = Arc::new(Mutex::new(()));
        let _building = built.lock().await;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut building = self.building.lock();
            if let Some(old) = building.as_ref() {
                if old.code == code && old.built.try_lock().is_err() {
                    return;
                }
                old.cancel.store(true, Ordering::Relaxed);
            }
            *building = Some(BuildAhead {
                code: code.to_string(),
                built: Arc::clone(&built),
                cancel: Arc::clone(&cancel),
            });
        }
        let batch = self.prepare(at, &kernel, env, cells, &cancel).await;
        if let Some(Prepared::Compiled(cell)) = batch.and_then(|mut b| b.take(code)) {
            rust_batch::scan_bundled(&cell).await;
        }
    }

    /// Wait for `code`'s build if it's being built ahead.
    async fn built_ahead(&self, code: &str) {
        let built = self
            .building
            .lock()
            .as_ref()
            .filter(|b| b.code == code && !b.cancel.load(Ordering::Relaxed))
            .map(|b| Arc::clone(&b.built));
        if let Some(built) = built {
            drop(built.lock().await);
        }
    }

    /// Where the packages of `note`, in `folder`, are.
    pub fn packages_of(&self, folder: &Path, note: &NoteState) -> PathBuf {
        let file = super::note_file(folder, &note.name());
        self.packages.join(orchid_api::hash::fnv1a_64_hex(
            file.as_os_str().as_encoded_bytes(),
        ))
    }

    /// Run the `%%package` cell `code`, whose header has `args`.
    #[allow(clippy::too_many_arguments)]
    pub async fn run_package(
        &self,
        at: &Place<'_>,
        code: &str,
        args: &str,
        body: &str,
        key: Key,
        warnings: bool,
        out: &Out<'_>,
    ) -> (Option<u32>, CellStatus) {
        out(CellOutput::Started {
            kernel: "Rust".into(),
        });
        let cell = match PackageCell::read(code, args, body) {
            Ok(cell) => cell,
            Err(message) => return (None, magic::result(Err(message), out)),
        };
        let cancel = Arc::new(AtomicBool::new(false));
        if !at.cells.run_as(key, Running::Batch(Arc::clone(&cancel))) {
            return (None, CellStatus::Stopped);
        }
        let kernel = (at.kernel)();
        let root = self.packages_of(at.folder, at.note);
        let work = at.runs.work_dir(at.folder);
        let count = self.count.fetch_add(1, Ordering::Relaxed);
        let since = SystemTime::now();
        let build = Build {
            root: &root,
            work: &work,
            path_env: at.runs.search_path(),
            kernel_env: kernel.as_ref().and_then(|k| k.spec.env.as_ref()),
            warnings,
            count,
            cancel: &cancel,
        };
        let status = build.run(&at.note.rust, cell, out).await;
        show_made(&work, since, out);
        (Some(count), status)
    }

    /// Tell `session` where the packages `code` uses are, and that those of
    /// the note, or of the cells `queued`, aren't crates to install. How the
    /// cell ends if one can't be used.
    pub async fn load_packages(
        &self,
        at: &Place<'_>,
        session: &Session,
        run: u32,
        code: &str,
        queued: &[String],
        out: &Out<'_>,
    ) -> Option<CellStatus> {
        let (used, idents) = {
            let rust = at.note.rust.lock();
            (rust.packages.used_by(code), rust.packages.idents(queued))
        };
        session.checked.lock().extend(idents);
        for package in used {
            let why = match package.unusable() {
                Some(why) => why,
                None => {
                    let dep = package.dep(&self.packages_of(at.folder, at.note));
                    if session.checked.lock().contains(&dep) {
                        continue;
                    }
                    let (status, printed) = session.query(run, &dep).await;
                    match status {
                        CellStatus::Ok => {
                            session.checked.lock().insert(dep);
                            continue;
                        }
                        CellStatus::Error => printed.trim().to_string(),
                        ended => return Some(ended),
                    }
                }
            };
            out(CellOutput::Error {
                name: "Error".into(),
                message: why,
                traceback: vec![],
                parts: None,
            });
            return Some(CellStatus::Error);
        }
        None
    }

    /// Run cell `code`, with the cells queued behind it prepared alongside,
    /// if it needs no session; None if it does.
    pub async fn run(
        &self,
        at: &Place<'_>,
        code: &str,
        key: Key,
        started: Instant,
        out: &Out<'_>,
    ) -> Option<CellExit> {
        let stopped = || {
            Some(CellExit {
                count: None,
                millis: millis_since(started),
                status: CellStatus::Stopped,
            })
        };
        let mut announced = false;
        let language = at.note.language("rust");
        let queued = language.ahead.lock().clone();
        // Already prepared by an earlier cell's batch: taken below.
        let ready = {
            let rust = at.note.rust.lock();
            rust.batch.as_ref().is_some_and(|b| b.contains(code))
        };
        if !queued.is_empty() || !ready {
            let mut all = vec![code.to_string()];
            all.extend(queued);
            let (env, cells, rest) = at.split(&all);
            let first_batched = cells.first().is_some_and(|c| c.key == code);
            // A program run on its own needs nothing from the session, so it
            // skips `evcxr` too, unless it uses a definition kept for replay.
            let lone_program = !ready
                && first_batched
                && cells.len() == 1
                && cells[0].is_program()
                && !at.note.rust.lock().uses_deferred(code);
            if (cells.len() >= MIN_BATCH || lone_program)
                && let Some(kernel) = (at.kernel)()
            {
                if first_batched {
                    out(CellOutput::Started {
                        kernel: kernel.spec.display_name.clone(),
                    });
                    announced = true;
                }
                // Those left install their crates together, on the first one.
                *language.ahead.lock() = rest;
                let cancel = Arc::new(AtomicBool::new(false));
                if !at.cells.run_as(key, Running::Batch(Arc::clone(&cancel))) {
                    return stopped();
                }
                if lone_program {
                    self.built_ahead(code).await;
                }
                let batch = self.prepare(at, &kernel, env, cells, &cancel).await;
                if batch.is_some() {
                    at.note.rust.lock().batch = batch;
                }
                if cancel.load(Ordering::Relaxed) {
                    return stopped();
                }
            }
        }
        let (work, cell) = {
            let mut rust = at.note.rust.lock();
            let batch = rust.batch.as_mut()?;
            let taken = (batch.work.clone(), batch.take(code));
            if batch.is_empty() {
                rust.batch = None;
            }
            taken
        };
        let cell = cell?;
        if !announced {
            out(CellOutput::Started {
                kernel: (at.kernel)().map_or_else(|| "Rust".into(), |k| k.spec.display_name),
            });
        }
        if at.cells.take_stop(key) {
            return stopped();
        }
        let count = self.count.fetch_add(1, Ordering::Relaxed);
        let (status, millis) = match cell {
            Prepared::Ready(cell) => {
                let (status, took) = settle(at.note, cell, count, out);
                let took = if announced { 0 } else { took };
                (status, took.max(millis_since(started)))
            }
            Prepared::Compiled(cell) => {
                let cancel = Arc::new(AtomicBool::new(false));
                if !at.cells.run_as(key, Running::Batch(Arc::clone(&cancel))) {
                    return stopped();
                }
                let since = SystemTime::now();
                let status = rust_batch::execute_bundled(&cell, &work, count, &cancel, out).await;
                if status == CellStatus::Ok {
                    defer(at.note, cell.code, cell.defines);
                }
                show_made(&work, since, out);
                (status, millis_since(started))
            }
        };
        Some(CellExit {
            count: Some(count),
            millis,
            status,
        })
    }

    /// Run several cells in one call: a result for each that is ready once
    /// they're prepared, None for one to run by itself (one that needs a
    /// session, a `%%writefile`, or a program that takes its time).
    pub async fn run_batch(
        &self,
        at: &Place<'_>,
        codes: &[String],
        cell_ids: &[u32],
    ) -> Vec<Option<BatchCellResult>> {
        if codes.len() != cell_ids.len() || codes.len() < MIN_BATCH {
            return vec![None; codes.len()];
        }
        let started = Instant::now();
        let keys: Vec<Key> = cell_ids.iter().map(|&id| at.cells.key(id)).collect();
        let mut stopped: Vec<bool> = keys
            .iter()
            .map(|&key| {
                at.cells.begin(key);
                at.cells.take_stop(key)
            })
            .collect();
        let mut results: Vec<Option<BatchCellResult>> = vec![None; codes.len()];
        self.batch_results(at, codes, &keys, &mut stopped, &mut results)
            .await;
        for ((&key, result), stopped) in keys.iter().zip(&mut results).zip(stopped) {
            if stopped {
                *result = Some(BatchCellResult {
                    outputs: Vec::new(),
                    exit: CellExit {
                        count: None,
                        millis: millis_since(started),
                        status: CellStatus::Stopped,
                    },
                });
            }
            if result.is_some() {
                at.cells.end(at.runs, key);
            }
        }
        results
    }

    /// Fill in the `results` of the cells that are ready, and mark the `stopped`.
    async fn batch_results(
        &self,
        at: &Place<'_>,
        codes: &[String],
        keys: &[Key],
        stopped: &mut [bool],
        results: &mut [Option<BatchCellResult>],
    ) {
        let wanted: Vec<String> = codes
            .iter()
            .zip(&*stopped)
            .filter(|&(_, &stopped)| !stopped)
            .map(|(code, _)| code.clone())
            .collect();
        if wanted.is_empty() {
            return;
        }
        let Some(kernel) = (at.kernel)() else {
            return;
        };
        let (env, cells, rest) = at.split(&wanted);
        if cells.len() < MIN_BATCH {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        for (&key, stopped) in keys.iter().zip(&mut *stopped) {
            *stopped = *stopped || !at.cells.run_as(key, Running::Batch(Arc::clone(&cancel)));
        }
        *at.note.language("rust").ahead.lock() = rest;
        let batch = self.prepare(at, &kernel, env, cells, &cancel).await;
        for &key in keys {
            at.cells.leave(key);
        }
        if cancel.load(Ordering::Relaxed) || keys[0].0 != at.cells.page() {
            stopped.fill(true);
            return;
        }
        let Some(mut batch) = batch else {
            return;
        };
        for ((code, stopped), result) in codes.iter().zip(&*stopped).zip(results) {
            if *stopped {
                continue;
            }
            let (body, expected) = match magic::parse(code, false) {
                Some(Magic::Write { .. } | Magic::Package { .. }) => continue,
                Some(Magic::Error { want, body }) => (body, Some(want)),
                None => (code.as_str(), None),
            };
            if let Some(cell) = batch.take_ready(body) {
                let name = &kernel.spec.display_name;
                *result = Some(self.ready_result(at.note, name, cell, expected));
            }
        }
        if !batch.is_empty() {
            at.note.rust.lock().batch = Some(batch);
        }
    }

    fn ready_result(
        &self,
        note: &NoteState,
        kernel: &str,
        cell: Ready,
        expected: Option<&str>,
    ) -> BatchCellResult {
        let outputs = parking_lot::Mutex::new(Vec::new());
        let show = |o: CellOutput| {
            outputs.lock().push(o);
            true
        };
        let capture = parking_lot::Mutex::new(magic::Capture::default());
        let record = |o: CellOutput| capture.lock().record(o, &show);
        let out: &Out<'_> = if expected.is_some() { &record } else { &show };
        out(CellOutput::Started {
            kernel: kernel.to_string(),
        });
        let count = self.count.fetch_add(1, Ordering::Relaxed);
        let (mut status, millis) = settle(note, cell, count, out);
        if let Some(want) = expected {
            status = std::mem::take(&mut *capture.lock()).finish("rust", want, status, &show);
        }
        BatchCellResult {
            outputs: outputs.into_inner(),
            exit: CellExit {
                count: Some(count),
                millis,
                status,
            },
        }
    }
}

/// Show what `cell` came to: how it ended, and how long it took when it was
/// checked or run.
fn settle(note: &NoteState, cell: Ready, count: u32, out: &Out<'_>) -> (CellStatus, u32) {
    match cell {
        Ready::NoOp => (CellStatus::Ok, 0),
        Ready::ItemOk { code, defines } => {
            defer(note, code, defines);
            (CellStatus::Ok, 0)
        }
        Ready::CompileError {
            errors,
            check_millis,
        } => {
            rust_batch::emit_errors(errors, out);
            (CellStatus::Error, check_millis)
        }
        Ready::Executed {
            result,
            code,
            defines,
        } => {
            let status = rust_batch::emit_executed(&result, count, out);
            if status == CellStatus::Ok {
                defer(note, code, defines);
            }
            (status, result.elapsed_millis)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deferred_definition_replaces_one_of_the_same_names() {
        let note = NoteState::new("n.notebook");
        for i in [0, 1, 2, 3, 4, 4] {
            defer(&note, format!("let x = {i};"), vec!["x".into()]);
        }
        let deferred = &note.rust.lock().deferred;
        assert_eq!(deferred.len(), 1);
        assert_eq!(deferred[0].code, "let x = 4;");
        assert!(deferred[0].uses.is_empty());
    }

    #[test]
    fn select_deferred_picks_transitive_chain_in_order() {
        let mut entries = vec![
            DeferredDef {
                code: "fn base() -> i32 { 1 }".into(),
                defines: vec!["base".into()],
                uses: vec![],
            },
            DeferredDef {
                code: "fn unused() -> i32 { 0 }".into(),
                defines: vec!["unused".into()],
                uses: vec![],
            },
            DeferredDef {
                code: "fn mid() -> i32 { base() + 1 }".into(),
                defines: vec!["mid".into()],
                uses: vec!["base".into()],
            },
        ];
        let picked = select_deferred(&mut entries, vec!["mid".into()]);
        assert_eq!(
            picked
                .iter()
                .map(|d| d.defines[0].as_str())
                .collect::<Vec<_>>(),
            vec!["base", "mid"]
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].defines, vec!["unused"]);
    }
}
