//! Fast parallel execution for batches of independent Rust cells.
//!
//! When Run All (or a multi-cell reactive run) queues multiple Rust cells with
//! no cross-cell symbol dependencies or `stdin` reads, running each cell
//! sequentially through `evcxr_jupyter` pays `cargo` + link + macOS Gatekeeper
//! `dlopen` scan (~160–450 ms per cell). Instead we:
//! 1. Short-circuit comment-only cells as immediate no-ops and reuse an
//!    in-memory per-cell cache for unchanged cells across Run Alls.
//! 2. Link external crates declared in `.orchid/envs/rust/Cargo.toml` once and
//!    cache their `--extern` artifacts under Orchid's cache directory.
//! 3. Type-check uncached cells in a single dynamic worker pool running
//!    multi-module `rustc` waves (`pub mod c{i};` with `--emit=metadata`,
//!    `--emit=obj` for `asm!` cells, and isolated checks for `crate::`/`#![`).
//! 4. Bundle passing runnable cells into one binary so the OS only scans one
//!    executable, pre-execute pure fast cells via a handful of `--batch` worker
//!    subprocesses (catching panics and isolating stdout/stderr per cell), and
//!    run impure/slow cells on demand.

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use parking_lot::{Condvar, Mutex};

use super::output::{Budget, CellOutput, CellStatus};
use super::rust_package;
use super::rust_source::{self, RustCellKind};
use crate::cargo_manifest::{CargoManifest, Dependency, crate_manifest};
use crate::run::{OUTPUT_LIMIT, find_program};

/// Minimum number of batchable cells before batching pays off over `evcxr`.
pub(super) const MIN_BATCH: usize = 2;

/// Soft per-cell budget when pre-executing pure bundled cells in parallel.
/// Slower cells fall back to on-demand streaming execution with no timeout.
const PREEXEC_TIMEOUT: Duration = Duration::from_millis(500);

/// Maximum cached per-cell check/execution results kept in memory.
const MAX_CACHE_ENTRIES: usize = 4096;

/// How long unused `rust-env-deps` build caches stay on disk before pruning.
const ENV_DEPS_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// The file whose age is a `rust-env-deps` build cache's.
pub(super) const ENV_DEPS_STAMP: &str = "externs.json";
/// Maximum number of `rust-env-deps` build caches kept on disk.
const ENV_DEPS_MAX_KEPT: usize = 16;

/// Keeps the compiled bundle binary alive until every cell referencing it runs.
pub(super) struct Bundle {
    _dir: tempfile::TempDir,
    pub binary: PathBuf,
    /// Maps each compiled cell's `cache_key` (which includes edition & extern key)
    /// to `(bundle_idx, line_offset, line_count)` so repeat Run Alls and Restarts
    /// can reuse any cached bundle that already contains all needed cells.
    slots: HashMap<u64, (usize, usize, usize)>,
}

pub(super) struct CompiledCell {
    pub bundle: Arc<Bundle>,
    pub idx: usize,
    /// 1-based line number in `bundle.rs` immediately before cell line 1.
    pub line_offset: usize,
    pub line_count: usize,
    pub code: String,
    pub defines: Vec<String>,
}

/// How a bundled cell ran, and where in `bundle.rs` its lines are (as
/// `CompiledCell` has them).
#[derive(Clone)]
pub(super) struct Executed {
    ok: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    line_offset: usize,
    line_count: usize,
    pub elapsed_millis: u32,
}

type CheckResult = Result<(), (Vec<CellOutput>, u32)>;

#[derive(Clone)]
enum CachedCell {
    CompileError {
        errors: Vec<CellOutput>,
        check_millis: u32,
    },
    ItemOk,
    /// Verified to compile cleanly; still re-bundled/re-executed (nondeterministic).
    CheckOk,
    /// Pure deterministic execution result cached across repeat Run Alls.
    Executed(Executed),
}

/// Bounded in-memory cache of per-cell `rustc` check and deterministic run results,
/// plus a small LRU of compiled bundle binaries so Restart and repeat Run Alls skip
/// redundant `rustc` linking when the runnable cell set is unchanged.
const MAX_CACHED_BUNDLES: usize = 4;
const MAX_LONE_BUNDLES: usize = 8;

#[derive(Default)]
pub(super) struct RustBatchCache {
    entries: HashMap<u64, CachedCell>,
    order: VecDeque<u64>,
    bundles: VecDeque<Arc<Bundle>>,
    /// Single programs' binaries, kept apart so building cells ahead of their
    /// runs never pushes out a Run All's.
    lone: VecDeque<Arc<Bundle>>,
}

impl RustBatchCache {
    fn get(&self, key: u64) -> Option<CachedCell> {
        self.entries.get(&key).cloned()
    }

    fn insert(&mut self, key: u64, value: CachedCell) {
        if self.entries.insert(key, value).is_none() {
            self.order.push_back(key);
            while self.entries.len() > MAX_CACHE_ENTRIES {
                if let Some(old) = self.order.pop_front() {
                    self.entries.remove(&old);
                }
            }
        }
    }

    /// Find the newest cached bundle binary that already contains every `cache_key`.
    fn find_bundle(&self, items: &[BundleItem]) -> Option<Arc<Bundle>> {
        self.bundles
            .iter()
            .chain(&self.lone)
            .rev()
            .find(|b| {
                b.binary.exists()
                    && items
                        .iter()
                        .all(|item| b.slots.contains_key(&item.cache_key))
            })
            .cloned()
    }

    #[cfg(test)]
    pub(super) fn lone_bundles(&self) -> usize {
        self.lone.len()
    }

    fn push_bundle(&mut self, bundle: Arc<Bundle>) {
        let (kept, most) = if bundle.slots.len() == 1 {
            (&mut self.lone, MAX_LONE_BUNDLES)
        } else {
            (&mut self.bundles, MAX_CACHED_BUNDLES)
        };
        kept.push_back(bundle);
        while kept.len() > most {
            kept.pop_front();
        }
    }

    /// Downgrade cached execution results to `CheckOk` (e.g. on Restart) so
    /// every runnable cell re-executes while keeping compile-error/item checks
    /// and compiled bundle binaries.
    pub(super) fn clear_executed(&mut self) {
        for value in self.entries.values_mut() {
            if matches!(value, CachedCell::Executed(_)) {
                *value = CachedCell::CheckOk;
            }
        }
    }
}

fn cell_cache_key(edition: &str, extern_key: &str, kind: &RustCellKind, code: &str) -> u64 {
    let tag: u8 = match kind {
        RustCellKind::NoOp => 0,
        RustCellKind::Main { .. } => 1,
        RustCellKind::ItemsOnly { .. } => 2,
        RustCellKind::Statements { .. } => 3,
    };
    let mut buf = Vec::with_capacity(edition.len() + extern_key.len() + code.len() + 4);
    buf.push(tag);
    buf.extend_from_slice(edition.as_bytes());
    buf.push(0);
    buf.extend_from_slice(extern_key.as_bytes());
    buf.push(0);
    buf.extend_from_slice(code.as_bytes());
    orchid_api::hash::fnv1a_64(&buf)
}

pub(super) enum Prepared {
    Ready(Ready),
    /// Bundled cell to execute on demand in its own isolated subprocess.
    Compiled(CompiledCell),
}

/// A cell whose run is only a matter of showing it.
pub(super) enum Ready {
    /// Comment-only / empty cell: succeeds immediately with no output.
    NoOp,
    /// Passing item-only cell: succeeds with no runtime output; its definitions
    /// are recorded so a later interactive `evcxr` cell can replay them if used.
    ItemOk { code: String, defines: Vec<String> },
    /// Precomputed `rustc` compile errors.
    CompileError {
        errors: Vec<CellOutput>,
        check_millis: u32,
    },
    /// Pure bundled cell already executed in an isolated subprocess.
    Executed {
        result: Executed,
        code: String,
        defines: Vec<String>,
    },
}

pub(super) struct Batch {
    pub work: PathBuf,
    entries: HashMap<String, VecDeque<Prepared>>,
}

impl Batch {
    pub fn take(&mut self, code: &str) -> Option<Prepared> {
        let queue = self.entries.get_mut(code)?;
        let entry = queue.pop_front();
        if queue.is_empty() {
            self.entries.remove(code);
        }
        entry
    }

    /// Take the next precomputed result for `code` if it needs no on-demand
    /// execution (leaving `Prepared::Compiled` cells in order for `take`).
    pub fn take_ready(&mut self, code: &str) -> Option<Ready> {
        if !matches!(self.entries.get(code)?.front(), Some(Prepared::Ready(_))) {
            return None;
        }
        match self.take(code) {
            Some(Prepared::Ready(ready)) => Some(ready),
            _ => None,
        }
    }

    pub fn contains(&self, code: &str) -> bool {
        self.entries.contains_key(code)
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// A folder's Rust environment.
pub(super) struct RustEnv {
    path: Option<PathBuf>,
    manifest: CargoManifest,
    pub crate_names: HashSet<String>,
}

impl RustEnv {
    pub(super) fn discover(folder: &Path) -> Self {
        let path = crate::folder_env::rust_env_manifest(folder);
        let manifest = CargoManifest::read(path.as_deref().unwrap_or(Path::new("")));
        Self {
            crate_names: manifest.deps.iter().map(Dependency::ident).collect(),
            path,
            manifest,
        }
    }

    fn prepare_externs(
        &self,
        cache_root: &Path,
        rustc: &Path,
        path_env: &OsStr,
        kernel_env: Option<&HashMap<String, String>>,
    ) -> Option<(String, Vec<String>)> {
        let manifest = self.path.as_ref()?;
        if self.manifest.deps.is_empty() {
            return None;
        }
        let manifest_bytes = std::fs::read(manifest).ok()?;
        let lock_bytes = manifest
            .parent()
            .and_then(|p| std::fs::read(p.join("Cargo.lock")).ok())
            .unwrap_or_default();

        let mut key_input = Vec::with_capacity(manifest_bytes.len() + lock_bytes.len() + 64);
        key_input.extend_from_slice(&manifest_bytes);
        key_input.push(0);
        key_input.extend_from_slice(&lock_bytes);
        key_input.push(0);
        key_input.extend_from_slice(rustc.as_os_str().as_encoded_bytes());
        let key = orchid_api::hash::fnv1a_64_hex(&key_input);
        let cache_dir = cache_root.join(&key);
        let stamp = cache_dir.join(ENV_DEPS_STAMP);

        if let Ok(text) = std::fs::read_to_string(&stamp)
            && let Ok(cached) = serde_json::from_str::<CachedExterns>(&text)
            && cached.is_valid()
        {
            if let Ok(file) = std::fs::File::options().write(true).open(&stamp) {
                let _ = file.set_modified(SystemTime::now());
            }
            return Some((key, cached.rustc_args()));
        }

        let cargo = find_program("cargo", path_env)?;
        std::fs::create_dir_all(&cache_dir).ok()?;
        let toml = crate_manifest(
            "orchid-env-deps",
            &self.manifest.edition,
            "[lib]\npath = \"lib.rs\"",
            self.manifest.deps.iter().map(|d| d.line.as_str()),
        );
        let cached_toml = cache_dir.join("Cargo.toml");
        std::fs::write(&cached_toml, toml).ok()?;
        std::fs::write(cache_dir.join("lib.rs"), "").ok()?;
        if !lock_bytes.is_empty() {
            let _ = std::fs::write(cache_dir.join("Cargo.lock"), &lock_bytes);
        }

        let target_dir = cache_dir.join("target");
        let output = rustc_cmd(&cargo, path_env, kernel_env)
            .args(["build", "--lib", "--message-format=json", "--manifest-path"])
            .arg(&cached_toml)
            .arg("--target-dir")
            .arg(&target_dir)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }

        let cached = collect_cargo_externs(
            &String::from_utf8_lossy(&output.stdout),
            &self.crate_names,
            target_dir.join("debug").join("deps"),
        )?;
        if let Ok(json) = serde_json::to_string(&cached) {
            let _ = std::fs::write(&stamp, json);
        }
        Some((key, cached.rustc_args()))
    }
}

/// Remove stale or excess `rust-env-deps/` build caches during housekeeping.
pub(super) fn prune_env_deps(cache_root: &Path, stamp: &str) {
    let Ok(entries) = std::fs::read_dir(cache_root) else {
        return;
    };
    let now = SystemTime::now();
    let mut dirs: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let stamp = path.join(stamp);
        let mtime = std::fs::metadata(&stamp)
            .or_else(|_| entry.metadata())
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        dirs.push((mtime, path));
    }
    dirs.sort_by_key(|a| std::cmp::Reverse(a.0));
    for (idx, (mtime, path)) in dirs.into_iter().enumerate() {
        let too_old = now
            .duration_since(mtime)
            .is_ok_and(|age| age > ENV_DEPS_MAX_AGE);
        if idx >= ENV_DEPS_MAX_KEPT || too_old {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

pub(super) struct Candidate {
    /// Cell body (with any leading `%%error` directive stripped).
    pub key: String,
    pub kind: RustCellKind,
    /// Top-level symbols defined by this cell (empty for `fn main()` / `NoOp`).
    pub defines: Vec<String>,
    /// True when the cell imports an external crate from `.orchid/envs/rust/Cargo.toml`.
    pub uses_env_crates: bool,
}

impl Candidate {
    /// A whole program (`fn main()`), which defines nothing for later cells.
    pub fn is_program(&self) -> bool {
        matches!(self.kind, RustCellKind::Main { .. })
    }
}

/// Rust standard prelude / built-in macro names: an earlier textbook snippet
/// shadowing `Iterator` or `Result` should not force unrelated cells into `evcxr`.
fn is_prelude_name(name: &str) -> bool {
    matches!(
        name,
        "Copy"
            | "Send"
            | "Sized"
            | "Sync"
            | "Unpin"
            | "Drop"
            | "Fn"
            | "FnMut"
            | "FnOnce"
            | "Box"
            | "ToOwned"
            | "Clone"
            | "PartialEq"
            | "PartialOrd"
            | "Eq"
            | "Ord"
            | "AsRef"
            | "AsMut"
            | "Into"
            | "From"
            | "Default"
            | "Iterator"
            | "Extend"
            | "IntoIterator"
            | "DoubleEndedIterator"
            | "ExactSizeIterator"
            | "Option"
            | "Some"
            | "None"
            | "Result"
            | "Ok"
            | "Err"
            | "String"
            | "ToString"
            | "Vec"
            | "TryFrom"
            | "TryInto"
            | "FromIterator"
            | "Debug"
            | "Display"
            | "Future"
            | "IntoFuture"
            | "println"
            | "print"
            | "eprintln"
            | "eprint"
            | "format"
            | "vec"
            | "assert"
            | "assert_eq"
            | "assert_ne"
            | "debug_assert"
            | "debug_assert_eq"
            | "debug_assert_ne"
            | "panic"
            | "todo"
            | "unimplemented"
            | "unreachable"
            | "dbg"
            | "matches"
            | "write"
            | "writeln"
            | "cfg"
            | "include_str"
            | "include_bytes"
            | "stringify"
            | "concat"
            | "env"
            | "option_env"
            | "line"
            | "column"
            | "file"
            | "module_path"
            | "compile_error"
            | "asm"
            | "global_asm"
    )
}

fn can_couple(kind: Option<&RustCellKind>) -> bool {
    !matches!(
        kind,
        Some(
            RustCellKind::NoOp
                | RustCellKind::ItemsOnly {
                    has_syntax_error: true,
                    ..
                }
                | RustCellKind::Statements {
                    has_syntax_error: true,
                    ..
                }
        )
    )
}

fn mark_coupled(
    bodies: &[String],
    kinds: &[Option<RustCellKind>],
    symbols: &[Option<orchid_cells::Symbols>],
    evcxr_defined: &HashSet<String>,
) -> Vec<bool> {
    let mut coupled = vec![false; bodies.len()];
    let mut prior_defs: HashMap<&str, Vec<usize>> = HashMap::new();
    for name in evcxr_defined {
        if name != "*" && !is_prelude_name(name) {
            prior_defs
                .entry(name.as_str())
                .or_default()
                .push(usize::MAX);
        }
    }
    let mut prior_wildcard = evcxr_defined.contains("*");

    for j in 0..bodies.len() {
        if !can_couple(kinds[j].as_ref()) {
            continue;
        }
        if prior_wildcard {
            coupled[j] = true;
        }
        let Some(syms) = symbols[j].as_ref() else {
            continue;
        };
        // An exercise with a blank left (`__`) fails whatever the other cells
        // define, so it needs none of them.
        let blank = syms.uses.iter().any(|u| u == "__") || bodies[j].contains("::__;");
        let uses = if blank { &[][..] } else { &syms.uses[..] };
        for used in uses.iter().map(String::as_str) {
            let Some(definers) = (used != "__" && !is_prelude_name(used))
                .then(|| prior_defs.get(used))
                .flatten()
            else {
                continue;
            };
            coupled[j] = true;
            for &d in definers {
                if d != usize::MAX {
                    coupled[d] = true;
                }
            }
        }
        if kinds[j].is_none() && bodies[j].contains("::*") {
            prior_wildcard = true;
        }
        if !matches!(kinds[j], Some(RustCellKind::Main { .. })) {
            for def in &syms.defines {
                if def != "__" && !is_prelude_name(def) {
                    prior_defs.entry(def.as_str()).or_default().push(j);
                }
            }
        }
    }
    coupled
}

/// Partition `codes` into independent Rust batch candidates and everything else
/// (which stays queued for `evcxr_jupyter`).
pub(super) fn split_candidates(
    codes: &[String],
    evcxr_defined: &HashSet<String>,
    env_crates: &HashSet<String>,
    packages: &[String],
) -> (Vec<Candidate>, Vec<String>) {
    let mut bodies = Vec::with_capacity(codes.len());
    let mut kinds = Vec::with_capacity(codes.len());
    let mut uses_env = Vec::with_capacity(codes.len());
    for raw in codes {
        let Some(body) = rust_source::rust_batch_body(raw) else {
            kinds.push(None);
            uses_env.push(false);
            bodies.push(String::new());
            continue;
        };
        // One using a `%%package` needs evcxr, which is told where that is.
        let package = packages.iter().any(|p| rust_package::mentions(body, p));
        let (kind, env) = match (!package)
            .then(|| rust_source::classify_rust_cell(body, env_crates))
            .flatten()
        {
            Some((k, env)) => (Some(k), env),
            None => (None, false),
        };
        kinds.push(kind);
        uses_env.push(env);
        bodies.push(body.to_string());
    }

    // Only cells that can define/use cross-cell bindings need symbol analysis.
    let mut to_analyze_idx = Vec::new();
    let mut to_analyze_src = Vec::new();
    for (j, body) in bodies.iter().enumerate() {
        if can_couple(kinds[j].as_ref()) && !body.is_empty() {
            to_analyze_idx.push(j);
            to_analyze_src.push(body.clone());
        }
    }
    let mut symbols: Vec<Option<orchid_cells::Symbols>> = vec![None; codes.len()];
    for (j, sym) in to_analyze_idx
        .into_iter()
        .zip(orchid_cells::analyze_all("rust", &to_analyze_src))
    {
        symbols[j] = sym;
    }

    let coupled = mark_coupled(&bodies, &kinds, &symbols, evcxr_defined);
    let mut candidates = Vec::new();
    let mut rest = Vec::new();
    for (j, (((raw, body), env_flag), (kind, syms))) in codes
        .iter()
        .zip(bodies)
        .zip(uses_env)
        .zip(kinds.into_iter().zip(symbols))
        .enumerate()
    {
        let Some(kind) = kind else {
            rest.push(raw.clone());
            continue;
        };
        if coupled[j] {
            rest.push(raw.clone());
            continue;
        }
        let defines = match &kind {
            RustCellKind::NoOp | RustCellKind::Main { .. } => Vec::new(),
            RustCellKind::ItemsOnly { .. } | RustCellKind::Statements { .. } => {
                syms.map_or_else(Vec::new, |s| s.defines)
            }
        };
        candidates.push(Candidate {
            key: body,
            kind,
            defines,
            uses_env_crates: env_flag,
        });
    }
    (candidates, rest)
}

#[derive(serde::Serialize, serde::Deserialize)]
struct CachedExterns {
    deps_dir: PathBuf,
    externs: Vec<(String, PathBuf)>,
}

impl CachedExterns {
    fn is_valid(&self) -> bool {
        self.deps_dir.is_dir() && self.externs.iter().all(|(_, p)| p.is_file())
    }

    fn rustc_args(&self) -> Vec<String> {
        let mut args = Vec::with_capacity(2 + self.externs.len() * 2);
        args.push("-L".into());
        args.push(format!("dependency={}", self.deps_dir.display()));
        for (name, path) in &self.externs {
            args.push("--extern".into());
            args.push(format!("{name}={}", path.display()));
        }
        args
    }
}

#[derive(serde::Deserialize)]
struct CargoMessage {
    reason: String,
    #[serde(default)]
    target: Option<CargoTarget>,
    #[serde(default)]
    filenames: Vec<PathBuf>,
}

#[derive(serde::Deserialize)]
struct CargoTarget {
    name: String,
}

fn collect_cargo_externs(
    stdout: &str,
    want: &HashSet<String>,
    deps_dir: PathBuf,
) -> Option<CachedExterns> {
    let mut found: HashMap<String, PathBuf> = HashMap::new();
    for line in stdout.lines() {
        let Ok(msg) = serde_json::from_str::<CargoMessage>(line) else {
            continue;
        };
        if msg.reason != "compiler-artifact" {
            continue;
        }
        let Some(target) = msg.target else {
            continue;
        };
        let norm = target.name.replace('-', "_");
        if !want.contains(&norm) {
            continue;
        }
        let artifact = msg.filenames.into_iter().find(|p| {
            matches!(
                p.extension().and_then(OsStr::to_str),
                Some("rlib" | "dylib" | "so" | "dll")
            )
        });
        if let Some(path) = artifact {
            found.insert(norm, path);
        }
    }
    if found.len() < want.len() {
        return None;
    }
    let mut externs: Vec<(String, PathBuf)> = found.into_iter().collect();
    externs.sort_by(|a, b| a.0.cmp(&b.0));
    let cached = CachedExterns { deps_dir, externs };
    cached.is_valid().then_some(cached)
}

fn rustc_cmd(
    program: &Path,
    path_env: &OsStr,
    kernel_env: Option<&HashMap<String, String>>,
) -> Command {
    let mut cmd = Command::new(program);
    cmd.env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(env) = kernel_env {
        for (k, v) in env {
            cmd.env(k, v);
        }
    }
    cmd
}

struct CheckCtx<'a> {
    rustc: &'a Path,
    dir: &'a Path,
    edition: &'a str,
    extern_args: &'a [String],
    path_env: &'a OsStr,
    kernel_env: Option<&'a HashMap<String, String>>,
    candidates: &'a [Candidate],
    cancel: &'a AtomicBool,
}

fn cell_src_path(dir: &Path, i: usize) -> PathBuf {
    dir.join(format!("c{i}.rs"))
}

fn cell_line_shift(kind: &RustCellKind) -> usize {
    match kind {
        RustCellKind::Statements { .. } => 1,
        _ => 0,
    }
}

fn write_cell_source(dir: &Path, i: usize, cand: &Candidate) -> std::io::Result<()> {
    let src = cell_src_path(dir, i);
    match &cand.kind {
        RustCellKind::Statements { .. } => {
            let wrapped = format!(
                "#[allow(warnings)] pub fn __orchid_cell() {{\n{}\n}}\n",
                cand.key
            );
            std::fs::write(&src, wrapped)
        }
        RustCellKind::Main { .. } | RustCellKind::ItemsOnly { .. } => {
            std::fs::write(&src, &cand.key)
        }
        RustCellKind::NoOp => Ok(()),
    }
}

fn check_cell_isolated(ctx: &CheckCtx<'_>, i: usize) -> Option<CheckResult> {
    let kind = &ctx.candidates[i].kind;
    let src = cell_src_path(ctx.dir, i);
    let (crate_type, emit, ext) = match kind {
        RustCellKind::ItemsOnly { has_asm: true, .. }
        | RustCellKind::Statements { has_asm: true, .. } => ("lib", "obj", "o"),
        RustCellKind::ItemsOnly { has_asm: false, .. }
        | RustCellKind::Statements { has_asm: false, .. } => ("lib", "metadata", "rmeta"),
        RustCellKind::Main { has_asm: true, .. } => ("bin", "obj", "o"),
        RustCellKind::Main { has_asm: false, .. } => ("bin", "metadata", "rmeta"),
        RustCellKind::NoOp => return Some(Ok(())),
    };
    let out = ctx.dir.join(format!("c{i}.{ext}"));
    let started = Instant::now();
    let output = rustc_cmd(ctx.rustc, ctx.path_env, ctx.kernel_env)
        .args([
            "--edition",
            ctx.edition,
            "--crate-type",
            crate_type,
            "--emit",
            emit,
            "-C",
            "debuginfo=0",
            "--error-format=json",
            "--json=diagnostic-rendered-ansi",
            "--crate-name",
            &format!("orchid_cell_{i}"),
        ])
        .args(ctx.extern_args)
        .arg(&src)
        .arg("-o")
        .arg(&out)
        .output()
        .ok()?;
    let elapsed = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
    if output.status.success() {
        return Some(Ok(()));
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let errors = parse_diagnostics(&stderr, &src, cell_line_shift(kind));
    (!errors.is_empty()).then_some(Err((errors, elapsed)))
}

enum ChunkOutcome {
    AllOk,
    Errors(HashMap<usize, Vec<CellOutput>>, u32),
    Unattributed,
}

fn check_wave_chunk(
    ctx: &CheckCtx<'_>,
    wave_id: usize,
    chunk: &[usize],
    emit_obj: bool,
) -> ChunkOutcome {
    let (emit, ext) = if emit_obj {
        ("obj", "o")
    } else {
        ("metadata", "rmeta")
    };
    let root = ctx.dir.join(format!("w{wave_id}.rs"));
    let out = ctx.dir.join(format!("w{wave_id}.{ext}"));
    let mut root_src = String::from("#![allow(warnings)]\n");
    for &i in chunk {
        root_src.push_str(&format!("pub mod c{i};\n"));
    }
    if std::fs::write(&root, &root_src).is_err() {
        return ChunkOutcome::Unattributed;
    }
    let started = Instant::now();
    let Ok(output) = rustc_cmd(ctx.rustc, ctx.path_env, ctx.kernel_env)
        .args([
            "--edition",
            ctx.edition,
            "--crate-type=lib",
            "--emit",
            emit,
            "-C",
            "debuginfo=0",
            "--error-format=json",
            "--json=diagnostic-rendered-ansi",
            "--crate-name",
            &format!("orchid_wave_{wave_id}"),
        ])
        .args(ctx.extern_args)
        .arg(&root)
        .arg("-o")
        .arg(&out)
        .output()
    else {
        return ChunkOutcome::Unattributed;
    };
    let elapsed = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
    if output.status.success() {
        return ChunkOutcome::AllOk;
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let by_cell = parse_wave_diagnostics(&stderr, ctx.dir, chunk, ctx.candidates);
    if by_cell.is_empty() {
        ChunkOutcome::Unattributed
    } else {
        ChunkOutcome::Errors(by_cell, elapsed)
    }
}

enum CheckJob {
    Wave { chunk: Vec<usize>, emit_obj: bool },
    Isolated(usize),
}

struct QueueState {
    jobs: VecDeque<CheckJob>,
    in_flight: usize,
}

fn push_lane_chunks(
    jobs: &mut VecDeque<CheckJob>,
    indices: Vec<usize>,
    max_chunks: usize,
    emit_obj: bool,
) {
    if indices.is_empty() {
        return;
    }
    if indices.len() <= 2 {
        for i in indices {
            jobs.push_back(CheckJob::Isolated(i));
        }
        return;
    }
    let n_chunks = max_chunks.min(indices.len().div_ceil(2)).max(1);
    let mut chunks: Vec<Vec<usize>> = (0..n_chunks).map(|_| Vec::new()).collect();
    for (pos, cid) in indices.into_iter().enumerate() {
        chunks[pos % n_chunks].push(cid);
    }
    for chunk in chunks {
        if !chunk.is_empty() {
            jobs.push_back(CheckJob::Wave { chunk, emit_obj });
        }
    }
}

/// Shared dynamic work-stealing pool for all `rustc` checking jobs: wave chunks
/// re-enqueue surviving cells immediately without barrier stalls or idle cores.
fn run_check_pool(
    ctx: &CheckCtx<'_>,
    initial_jobs: VecDeque<CheckJob>,
    workers: usize,
    outcomes: &[Mutex<Option<CheckResult>>],
) {
    if initial_jobs.is_empty() || ctx.cancel.load(Ordering::Relaxed) {
        return;
    }
    let state = Mutex::new(QueueState {
        jobs: initial_jobs,
        in_flight: 0,
    });
    let cvar = Condvar::new();
    let wave_seq = AtomicUsize::new(1);

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let job = {
                        let mut guard = state.lock();
                        loop {
                            if ctx.cancel.load(Ordering::Relaxed) {
                                return;
                            }
                            if let Some(job) = guard.jobs.pop_front() {
                                guard.in_flight += 1;
                                break job;
                            }
                            if guard.in_flight == 0 {
                                return;
                            }
                            cvar.wait(&mut guard);
                        }
                    };

                    let mut followups: Vec<CheckJob> = Vec::new();
                    match job {
                        CheckJob::Isolated(i) => {
                            *outcomes[i].lock() = check_cell_isolated(ctx, i);
                        }
                        CheckJob::Wave { chunk, emit_obj } => {
                            let id = wave_seq.fetch_add(1, Ordering::Relaxed);
                            let outcome = check_wave_chunk(ctx, id, &chunk, emit_obj);
                            handle_wave_outcome(chunk, emit_obj, outcome, outcomes, &mut followups);
                        }
                    }

                    let mut guard = state.lock();
                    guard.in_flight -= 1;
                    // Multi-pass followups sit on the critical path: prioritize them.
                    for job in followups.into_iter().rev() {
                        guard.jobs.push_front(job);
                    }
                    if !guard.jobs.is_empty() || guard.in_flight == 0 {
                        cvar.notify_all();
                    }
                }
            });
        }
    });
}

fn handle_wave_outcome(
    chunk: Vec<usize>,
    emit_obj: bool,
    outcome: ChunkOutcome,
    outcomes: &[Mutex<Option<CheckResult>>],
    followups: &mut Vec<CheckJob>,
) {
    match outcome {
        ChunkOutcome::AllOk => {
            for cid in chunk {
                *outcomes[cid].lock() = Some(Ok(()));
            }
        }
        ChunkOutcome::Errors(mut by_cell, elapsed) => {
            let mut rem = Vec::new();
            for cid in chunk {
                if let Some(errs) = by_cell.remove(&cid) {
                    *outcomes[cid].lock() = Some(Err((errs, elapsed)));
                } else {
                    rem.push(cid);
                }
            }
            if rem.len() <= 2 {
                followups.extend(rem.into_iter().map(CheckJob::Isolated));
            } else {
                followups.push(CheckJob::Wave {
                    chunk: rem,
                    emit_obj,
                });
            }
        }
        ChunkOutcome::Unattributed => {
            followups.extend(chunk.into_iter().map(CheckJob::Isolated));
        }
    }
}

fn make_pub_main(code: &str, vis_range: Option<std::ops::Range<usize>>) -> String {
    let Some(range) = vis_range else {
        return code.to_string();
    };
    let mut s = String::with_capacity(code.len() + 4);
    s.push_str(&code[..range.start]);
    s.push_str("pub ");
    s.push_str(&code[range.end..]);
    s
}

/// Append a cell module to `bundle_src`, returning `(line_offset, line_count)`.
fn push_bundle_module(
    bundle_src: &mut String,
    current_line: &mut usize,
    header: &str,
    header_lines: usize,
    body: &str,
    footer: &str,
    footer_lines: usize,
) -> (usize, usize) {
    bundle_src.push_str(header);
    let line_offset = *current_line + header_lines - 1;
    *current_line += header_lines;
    bundle_src.push_str(body);
    let line_count = body.lines().count().max(1);
    let newlines = body.bytes().filter(|&b| b == b'\n').count();
    if body.ends_with('\n') {
        *current_line += newlines;
    } else {
        bundle_src.push('\n');
        *current_line += newlines + 1;
    }
    bundle_src.push_str(footer);
    *current_line += footer_lines;
    (line_offset, line_count)
}

fn contains_ident(code: &str, ident: &str) -> bool {
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let bytes = code.as_bytes();
    let mut start = 0;
    while let Some(pos) = code[start..].find(ident) {
        let abs = start + pos;
        let end = abs + ident.len();
        let left_ok = abs == 0 || !is_ident(bytes[abs - 1]);
        let right_ok = end == bytes.len() || !is_ident(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

/// Pure cells with no filesystem, network, process, or sleep calls can safely
/// pre-execute in parallel isolated subprocesses.
fn is_pure_for_preexec(code: &str) -> bool {
    const IMPURE_SUBSTR: &[&str] = &[
        "std::fs",
        "fs::",
        "File::",
        "OpenOptions",
        "Command::",
        "Path::",
        "PathBuf",
        "current_dir",
        "set_var",
        "remove_var",
        "env::var",
        "TcpStream",
        "TcpListener",
        "UdpSocket",
        "UnixStream",
        "UnixListener",
        "exit(",
    ];
    const IMPURE_IDENTS: &[&str] = &["sleep"];
    !IMPURE_SUBSTR.iter().any(|needle| code.contains(needle))
        && !IMPURE_IDENTS.iter().any(|id| contains_ident(code, id))
}

/// Subset of pure cells whose output is deterministic across runs so their
/// executed outputs can be reused from the in-memory cache on repeat Run Alls.
fn is_deterministic_pure(code: &str) -> bool {
    const NONDET_SUBSTR: &[&str] = &["args("];
    const NONDET_IDENTS: &[&str] = &[
        "SystemTime",
        "Instant",
        "rand",
        "HashMap",
        "HashSet",
        "RandomState",
        "thread",
        "Duration",
        "args_os",
    ];
    is_pure_for_preexec(code)
        && !NONDET_SUBSTR.iter().any(|needle| code.contains(needle))
        && !NONDET_IDENTS.iter().any(|id| contains_ident(code, id))
}

struct BundleItem {
    idx: usize,
    cache_key: u64,
    deterministic: bool,
    code: String,
    call: String,
    line_offset: usize,
    line_count: usize,
    defines: Vec<String>,
}

struct CompiledBatch {
    work: PathBuf,
    entries: HashMap<String, VecDeque<Prepared>>,
    bundle: Option<Arc<Bundle>>,
    items: Vec<BundleItem>,
    workers: usize,
}

fn append_bundle_main(bundle_src: &mut String, items: &[BundleItem], edition: &str) {
    bundle_src.push_str("fn run_one(idx: usize) {\n    match idx {\n");
    for item in items {
        bundle_src.push_str(&format!("        {} => {{ {} }}\n", item.idx, item.call));
    }
    bundle_src.push_str("        _ => std::process::exit(2),\n    }\n}\n");

    #[cfg(unix)]
    {
        let extern_kw = if edition == "2024" {
            "unsafe extern \"C\""
        } else {
            "extern \"C\""
        };
        bundle_src.push_str(&format!(
            r#"{extern_kw} {{
    fn dup(fd: i32) -> i32;
    fn dup2(old: i32, new: i32) -> i32;
    fn close(fd: i32) -> i32;
}}
fn run_batch(dir: &str, ids: &[usize]) {{
    use std::io::Write;
    use std::os::unix::io::AsRawFd;
    let orig_out = unsafe {{ dup(1) }};
    let orig_err = unsafe {{ dup(2) }};
    std::panic::set_hook(Box::new(|info| {{
        let loc = info.location().map(|l| format!("{{}}:{{}}:{{}}", l.file(), l.line(), l.column())).unwrap_or_else(|| "bundle.rs:0:0".to_string());
        let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {{
            (*s).to_string()
        }} else if let Some(s) = info.payload().downcast_ref::<String>() {{
            s.clone()
        }} else {{
            "Box<dyn Any>".to_string()
        }};
        let _ = writeln!(std::io::stderr(), "thread 'main' panicked at {{loc}}:\n{{msg}}");
    }}));
    for &idx in ids {{
        let out_path = format!("{{dir}}/o{{idx}}");
        let err_path = format!("{{dir}}/e{{idx}}");
        let Ok(out_f) = std::fs::File::create(&out_path) else {{ break; }};
        let Ok(err_f) = std::fs::File::create(&err_path) else {{ break; }};
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().flush();
        unsafe {{
            dup2(out_f.as_raw_fd(), 1);
            dup2(err_f.as_raw_fd(), 2);
        }}
        let t0 = std::time::Instant::now();
        let ok = std::panic::catch_unwind(|| run_one(idx)).is_ok();
        let ms = t0.elapsed().as_millis();
        let _ = std::io::stdout().flush();
        let _ = std::io::stderr().flush();
        unsafe {{
            dup2(orig_out, 1);
            dup2(orig_err, 2);
        }}
        drop(out_f);
        drop(err_f);
        println!("{{}} {{}} {{}}", if ok {{ 1 }} else {{ 0 }}, idx, ms);
        let _ = std::io::stdout().flush();
    }}
    unsafe {{
        close(orig_out);
        close(orig_err);
    }}
}}
fn main() {{
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--batch") && args.len() >= 3 {{
        let ids: Vec<usize> = args[3..].iter().filter_map(|s| s.parse().ok()).collect();
        run_batch(&args[2], &ids);
        return;
    }}
    let idx: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(usize::MAX);
    run_one(idx);
}}
"#
        ));
    }

    #[cfg(not(unix))]
    {
        let _ = edition;
        bundle_src.push_str(
            "fn main() {\n    let idx: usize = std::env::args().nth(1).unwrap().parse().unwrap();\n    run_one(idx);\n}\n",
        );
    }
}

/// Blocking half of batch preparation: consult cache, check uncached cells in
/// the dynamic `rustc` wave pool, and compile passing runnable cells into one binary.
#[allow(clippy::too_many_arguments)]
fn compile_batch(
    work: PathBuf,
    env: RustEnv,
    deps_cache: &Path,
    mut candidates: Vec<Candidate>,
    path_env: &OsStr,
    kernel_env: Option<&HashMap<String, String>>,
    cache: &Mutex<RustBatchCache>,
    cancel: &AtomicBool,
) -> Option<CompiledBatch> {
    if candidates.is_empty() || cancel.load(Ordering::Relaxed) {
        return None;
    }
    let needs_rustc = candidates
        .iter()
        .any(|c| !matches!(c.kind, RustCellKind::NoOp));
    let rustc = if needs_rustc {
        find_program("rustc", path_env)?
    } else {
        PathBuf::new()
    };

    let (extern_key, extern_args) = if candidates.iter().any(|c| c.uses_env_crates) {
        match env.prepare_externs(deps_cache, &rustc, path_env, kernel_env) {
            Some((k, args)) => (k, args),
            None => {
                candidates.retain(|c| !c.uses_env_crates);
                if candidates.is_empty() {
                    return None;
                }
                ("none".into(), Vec::new())
            }
        }
    } else {
        ("none".into(), Vec::new())
    };

    let cache_keys: Vec<u64> = candidates
        .iter()
        .map(|c| cell_cache_key(&env.manifest.edition, &extern_key, &c.kind, &c.key))
        .collect();

    let cached_hits: Vec<Option<CachedCell>> = {
        let guard = cache.lock();
        candidates
            .iter()
            .zip(&cache_keys)
            .map(|(c, &k)| {
                if matches!(c.kind, RustCellKind::NoOp) {
                    None
                } else {
                    guard.get(k)
                }
            })
            .collect()
    };

    let dir = tempfile::Builder::new()
        .prefix("orchid-rust-batch-")
        .tempdir()
        .ok()?;
    let dir_path = dir.path();
    let workers =
        std::thread::available_parallelism().map_or(4, |n| n.get().saturating_sub(1).clamp(1, 10));

    let outcomes: Vec<Mutex<Option<CheckResult>>> =
        (0..candidates.len()).map(|_| Mutex::new(None)).collect();

    let mut wave_clean = Vec::new();
    let mut wave_likely_err = Vec::new();
    let mut wave_asm = Vec::new();
    let mut isolated = Vec::new();

    for (i, cand) in candidates.iter().enumerate() {
        if matches!(cand.kind, RustCellKind::NoOp) || cached_hits[i].is_some() {
            continue;
        }
        if write_cell_source(dir_path, i, cand).is_err() {
            continue;
        }
        let likely_placeholder = cand.key.contains("__");
        let (iso, asm, syn_err) = match &cand.kind {
            RustCellKind::Main {
                needs_isolated_check,
                has_asm,
                has_syntax_error,
                ..
            }
            | RustCellKind::ItemsOnly {
                needs_isolated_check,
                has_asm,
                has_syntax_error,
                ..
            } => (*needs_isolated_check, *has_asm, *has_syntax_error),
            RustCellKind::Statements {
                has_asm,
                has_syntax_error,
            } => (false, *has_asm, *has_syntax_error),
            RustCellKind::NoOp => continue,
        };
        if iso {
            isolated.push(i);
        } else if asm {
            wave_asm.push(i);
        } else if syn_err || likely_placeholder {
            wave_likely_err.push(i);
        } else {
            wave_clean.push(i);
        }
    }

    // Schedule longest-latency / multi-pass lanes first (LPT) so asm codegen
    // and multi-round error refinement never sit behind single-pass clean waves.
    let mut initial_jobs = VecDeque::new();
    push_lane_chunks(&mut initial_jobs, wave_asm, 2, true);
    push_lane_chunks(&mut initial_jobs, wave_likely_err, workers, false);
    for i in isolated {
        initial_jobs.push_back(CheckJob::Isolated(i));
    }
    push_lane_chunks(&mut initial_jobs, wave_clean, workers, false);

    if !initial_jobs.is_empty() {
        let ctx = CheckCtx {
            rustc: &rustc,
            dir: dir_path,
            edition: &env.manifest.edition,
            extern_args: &extern_args,
            path_env,
            kernel_env,
            candidates: &candidates,
            cancel,
        };
        run_check_pool(&ctx, initial_jobs, workers, &outcomes);
    }

    if cancel.load(Ordering::Relaxed) {
        return None;
    }

    let mut entries: HashMap<String, VecDeque<Prepared>> = HashMap::new();
    let mut ready = |key: String, cell: Ready| {
        let queue = entries.entry(key).or_default();
        queue.push_back(Prepared::Ready(cell));
    };
    let mut bundle_src = String::new();
    let mut items: Vec<BundleItem> = Vec::new();
    let mut current_line = 1usize;
    let mut new_cache_entries: Vec<(u64, CachedCell)> = Vec::new();

    for (i, (cand, (ckey, hit))) in candidates
        .into_iter()
        .zip(cache_keys.into_iter().zip(cached_hits))
        .enumerate()
    {
        if matches!(cand.kind, RustCellKind::NoOp) {
            ready(cand.key, Ready::NoOp);
            continue;
        }

        if let Some(hit) = hit {
            match hit {
                CachedCell::CompileError {
                    errors,
                    check_millis,
                } => {
                    ready(
                        cand.key,
                        Ready::CompileError {
                            errors,
                            check_millis,
                        },
                    );
                    continue;
                }
                CachedCell::ItemOk => {
                    ready(
                        cand.key.clone(),
                        Ready::ItemOk {
                            code: cand.key,
                            defines: cand.defines,
                        },
                    );
                    continue;
                }
                CachedCell::Executed(result) => {
                    ready(
                        cand.key.clone(),
                        Ready::Executed {
                            result,
                            code: cand.key,
                            defines: cand.defines,
                        },
                    );
                    continue;
                }
                CachedCell::CheckOk => {}
            }
        } else {
            let Some(outcome) = outcomes[i].lock().take() else {
                continue;
            };
            if let Err((errors, check_millis)) = outcome {
                new_cache_entries.push((
                    ckey,
                    CachedCell::CompileError {
                        errors: errors.clone(),
                        check_millis,
                    },
                ));
                ready(
                    cand.key,
                    Ready::CompileError {
                        errors,
                        check_millis,
                    },
                );
                continue;
            }
        }

        match cand.kind {
            RustCellKind::NoOp => {}
            RustCellKind::ItemsOnly {
                has_wildcard_use, ..
            } => {
                if !has_wildcard_use {
                    new_cache_entries.push((ckey, CachedCell::ItemOk));
                    ready(
                        cand.key.clone(),
                        Ready::ItemOk {
                            code: cand.key,
                            defines: cand.defines,
                        },
                    );
                }
            }
            RustCellKind::Main {
                invoke,
                vis_range,
                needs_isolated_check,
                ..
            } => {
                if needs_isolated_check {
                    continue;
                }
                new_cache_entries.push((ckey, CachedCell::CheckOk));
                let pub_code = make_pub_main(&cand.key, vis_range);
                let header = format!("#[allow(warnings)] mod c{i} {{\n");
                let (line_offset, line_count) = push_bundle_module(
                    &mut bundle_src,
                    &mut current_line,
                    &header,
                    1,
                    &pub_code,
                    "}\n",
                    1,
                );
                let call = invoke.replace("main(", &format!("c{i}::main("));
                let deterministic = is_deterministic_pure(&cand.key);
                items.push(BundleItem {
                    idx: i,
                    cache_key: ckey,
                    deterministic,
                    code: cand.key,
                    call,
                    line_offset,
                    line_count,
                    defines: Vec::new(),
                });
            }
            RustCellKind::Statements { .. } => {
                new_cache_entries.push((ckey, CachedCell::CheckOk));
                let header = format!("#[allow(warnings)] mod c{i} {{\npub fn __orchid_cell() {{\n");
                let (line_offset, line_count) = push_bundle_module(
                    &mut bundle_src,
                    &mut current_line,
                    &header,
                    2,
                    &cand.key,
                    "}\n}\n",
                    2,
                );
                let deterministic = is_deterministic_pure(&cand.key);
                items.push(BundleItem {
                    idx: i,
                    cache_key: ckey,
                    deterministic,
                    code: cand.key,
                    call: format!("c{i}::__orchid_cell();"),
                    line_offset,
                    line_count,
                    defines: cand.defines,
                });
            }
        }
    }

    if !new_cache_entries.is_empty() {
        let mut guard = cache.lock();
        for (k, v) in new_cache_entries {
            guard.insert(k, v);
        }
    }

    let mut bundle = None;
    if !items.is_empty() && !cancel.load(Ordering::Relaxed) {
        if let Some(cached_bundle) = cache.lock().find_bundle(&items) {
            for item in &mut items {
                let &(idx, line_offset, line_count) = &cached_bundle.slots[&item.cache_key];
                item.idx = idx;
                item.line_offset = line_offset;
                item.line_count = line_count;
            }
            bundle = Some(cached_bundle);
        } else {
            append_bundle_main(&mut bundle_src, &items, &env.manifest.edition);

            let bundle_rs = dir_path.join("bundle.rs");
            let bundle_bin = dir_path.join(if cfg!(windows) {
                "bundle.exe"
            } else {
                "bundle"
            });
            let compiled = std::fs::write(&bundle_rs, &bundle_src).is_ok()
                && rustc_cmd(&rustc, path_env, kernel_env)
                    .args(["--edition", &env.manifest.edition, "-C", "debuginfo=0"])
                    .args(&extern_args)
                    .arg(&bundle_rs)
                    .arg("-o")
                    .arg(&bundle_bin)
                    .output()
                    .is_ok_and(|o| o.status.success());

            if compiled {
                let slots = items
                    .iter()
                    .map(|it| (it.cache_key, (it.idx, it.line_offset, it.line_count)))
                    .collect();
                let built = Arc::new(Bundle {
                    _dir: dir,
                    binary: bundle_bin,
                    slots,
                });
                cache.lock().push_bundle(Arc::clone(&built));
                bundle = Some(built);
            } else {
                items.clear();
            }
        }
    }

    Some(CompiledBatch {
        work,
        entries,
        bundle,
        items,
        workers,
    })
}

/// A program to run, in `folder`.
pub(super) struct Program<'a> {
    pub binary: &'a Path,
    pub args: &'a [&'a OsStr],
    pub folder: &'a Path,
    /// Set over Orchid's own environment.
    pub env: Option<&'a HashMap<String, String>>,
    pub path_env: Option<&'a OsStr>,
}

/// Run `program` to its end; None if it was cancelled first or
/// took longer than `limit`, which ends it and what it started.
pub(super) async fn run_program(
    program: Program<'_>,
    limit: Duration,
    cancel: &AtomicBool,
) -> std::io::Result<Option<std::process::Output>> {
    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }
    let mut cmd = tokio::process::Command::new(program.binary);
    if let Some(path) = program.path_env {
        cmd.env("PATH", path);
    }
    cmd.args(program.args)
        .envs(program.env.into_iter().flatten())
        .current_dir(program.folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    orchid_api::process::isolate_process_group(cmd.as_std_mut());
    let child = cmd.spawn()?;
    let pgid = child.id().and_then(|p| i32::try_from(p).ok()).unwrap_or(0);
    let cancelled = async {
        while !cancel.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    tokio::select! {
        output = child.wait_with_output() => return output.map(Some),
        () = tokio::time::sleep(limit) => {}
        () = cancelled => {}
    }
    if pgid > 0 {
        crate::run::kill_group(pgid);
    }
    Ok(None)
}

struct PreexecOutput {
    ok: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    elapsed_millis: u32,
}

/// Run a slice of pure cells inside ONE `--batch` worker subprocess (Unix).
#[cfg(unix)]
async fn preexec_batch_worker(
    binary: PathBuf,
    work: PathBuf,
    io_dir: PathBuf,
    slice: Vec<(usize, usize)>,
    cancel: Arc<AtomicBool>,
) -> Vec<(usize, PreexecOutput)> {
    let idx_to_pos: HashMap<usize, usize> = slice.iter().map(|&(pos, idx)| (idx, pos)).collect();
    let ids: Vec<String> = slice.iter().map(|(_, idx)| idx.to_string()).collect();
    let mut args = vec![OsStr::new("--batch"), io_dir.as_os_str()];
    args.extend(ids.iter().map(OsStr::new));
    let limit = PREEXEC_TIMEOUT * slice.len().clamp(1, 6) as u32;
    let Ok(Some(done)) = run_program(
        Program {
            binary: &binary,
            args: &args,
            folder: &work,
            env: None,
            path_env: None,
        },
        limit,
        &cancel,
    )
    .await
    else {
        return Vec::new();
    };

    let report = String::from_utf8_lossy(&done.stdout);
    let mut results = Vec::with_capacity(slice.len());
    for line in report.lines() {
        let mut parts = line.split_whitespace();
        let (Some(ok_s), Some(idx_s), Some(ms_s)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let (Ok(idx), Ok(elapsed_millis)) = (idx_s.parse::<usize>(), ms_s.parse::<u32>()) else {
            continue;
        };
        let Some(&pos) = idx_to_pos.get(&idx) else {
            continue;
        };
        let out_path = io_dir.join(format!("o{idx}"));
        let err_path = io_dir.join(format!("e{idx}"));
        let stdout = std::fs::read(&out_path).unwrap_or_default();
        let stderr = std::fs::read(&err_path).unwrap_or_default();
        let _ = std::fs::remove_file(&out_path);
        let _ = std::fs::remove_file(&err_path);
        results.push((
            pos,
            PreexecOutput {
                ok: ok_s == "1",
                stdout,
                stderr,
                elapsed_millis,
            },
        ));
    }
    results
}

/// Run one pure bundled cell (fallback & non-Unix).
async fn preexec_cell(
    pos: usize,
    binary: PathBuf,
    work: PathBuf,
    idx: usize,
    cancel: Arc<AtomicBool>,
) -> (usize, Option<PreexecOutput>) {
    let started = Instant::now();
    let idx = idx.to_string();
    let done = run_program(
        Program {
            binary: &binary,
            args: &[idx.as_ref()],
            folder: &work,
            env: None,
            path_env: None,
        },
        PREEXEC_TIMEOUT,
        &cancel,
    )
    .await;
    let done = done.ok().flatten().map(|output| PreexecOutput {
        ok: output.status.success(),
        stdout: output.stdout,
        stderr: output.stderr,
        elapsed_millis: crate::run::millis_since(started),
    });
    (pos, done)
}

/// Check, compile, and pre-execute independent Rust cells in parallel.
/// Returns `None` if `rustc` isn't available or no cell qualifies.
#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare(
    work: PathBuf,
    env: RustEnv,
    deps_cache: PathBuf,
    candidates: Vec<Candidate>,
    path_env: std::ffi::OsString,
    kernel_env: Option<HashMap<String, String>>,
    cache: Arc<Mutex<RustBatchCache>>,
    cancel: Arc<AtomicBool>,
) -> Option<Batch> {
    let cancel_bg = Arc::clone(&cancel);
    let cache_bg = Arc::clone(&cache);
    let compiled = tokio::task::spawn_blocking(move || {
        compile_batch(
            work,
            env,
            &deps_cache,
            candidates,
            &path_env,
            kernel_env.as_ref(),
            &cache_bg,
            &cancel_bg,
        )
    })
    .await
    .ok()
    .flatten()?;

    if cancel.load(Ordering::Relaxed) {
        return None;
    }

    let CompiledBatch {
        work,
        mut entries,
        bundle,
        items,
        workers,
    } = compiled;

    if let Some(bundle) = bundle {
        let mut preexec: Vec<Option<PreexecOutput>> = (0..items.len()).map(|_| None).collect();
        let pure: Vec<(usize, usize)> = items
            .iter()
            .enumerate()
            // One program is about to run anyway: directly, it streams its output
            // and never starts over after `PREEXEC_TIMEOUT`.
            .filter(|(_, item)| items.len() > 1 && is_pure_for_preexec(&item.code))
            .map(|(pos, item)| (pos, item.idx))
            .collect();

        #[cfg(unix)]
        if pure.len() >= 4 {
            let io_dir = bundle._dir.path().to_path_buf();
            let n_workers = workers.min(pure.len().div_ceil(4)).max(1);
            let mut slices: Vec<Vec<(usize, usize)>> = (0..n_workers).map(|_| Vec::new()).collect();
            for (k, pair) in pure.iter().copied().enumerate() {
                slices[k % n_workers].push(pair);
            }
            let mut jobs = tokio::task::JoinSet::new();
            for slice in slices {
                jobs.spawn(preexec_batch_worker(
                    bundle.binary.clone(),
                    work.clone(),
                    io_dir.clone(),
                    slice,
                    Arc::clone(&cancel),
                ));
            }
            while let Some(res) = jobs.join_next().await {
                if let Ok(done_list) = res {
                    for (pos, out) in done_list {
                        preexec[pos] = Some(out);
                    }
                }
            }
        }

        // Run any remaining pure cells (non-Unix, tiny batches, or worker fallback).
        let remaining_pure: Vec<(usize, usize)> = pure
            .into_iter()
            .filter(|&(pos, _)| preexec[pos].is_none())
            .collect();
        if !remaining_pure.is_empty() && !cancel.load(Ordering::Relaxed) {
            let mut pending = remaining_pure.into_iter();
            let mut jobs = tokio::task::JoinSet::new();
            for (pos, idx) in pending.by_ref().take(workers) {
                jobs.spawn(preexec_cell(
                    pos,
                    bundle.binary.clone(),
                    work.clone(),
                    idx,
                    Arc::clone(&cancel),
                ));
            }
            while let Some(res) = jobs.join_next().await {
                if let Ok((pos, out)) = res {
                    preexec[pos] = out;
                }
                if !cancel.load(Ordering::Relaxed)
                    && let Some((pos, idx)) = pending.next()
                {
                    jobs.spawn(preexec_cell(
                        pos,
                        bundle.binary.clone(),
                        work.clone(),
                        idx,
                        Arc::clone(&cancel),
                    ));
                }
            }
        }

        if cancel.load(Ordering::Relaxed) {
            return None;
        }

        let mut exec_cache_updates: Vec<(u64, CachedCell)> = Vec::new();
        for (item, done) in items.into_iter().zip(preexec) {
            let key = item.code.clone();
            let entry = match done {
                Some(done) => {
                    let result = Executed {
                        ok: done.ok,
                        stdout: done.stdout,
                        stderr: done.stderr,
                        line_offset: item.line_offset,
                        line_count: item.line_count,
                        elapsed_millis: done.elapsed_millis,
                    };
                    if item.deterministic {
                        exec_cache_updates
                            .push((item.cache_key, CachedCell::Executed(result.clone())));
                    }
                    Prepared::Ready(Ready::Executed {
                        result,
                        code: item.code,
                        defines: item.defines,
                    })
                }
                None => Prepared::Compiled(CompiledCell {
                    bundle: Arc::clone(&bundle),
                    idx: item.idx,
                    line_offset: item.line_offset,
                    line_count: item.line_count,
                    code: item.code,
                    defines: item.defines,
                }),
            };
            entries.entry(key).or_default().push_back(entry);
        }
        if !exec_cache_updates.is_empty() {
            let mut guard = cache.lock();
            for (k, v) in exec_cache_updates {
                guard.insert(k, v);
            }
        }
    }

    (!entries.is_empty()).then_some(Batch { work, entries })
}

#[derive(serde::Deserialize)]
pub(super) struct RustcDiagnostic {
    pub level: String,
    pub message: String,
    code: Option<RustcCode>,
    pub rendered: Option<String>,
    #[serde(default)]
    pub spans: Vec<RustcSpan>,
}

#[derive(serde::Deserialize)]
pub(super) struct RustcCode {
    code: String,
}

#[derive(serde::Deserialize)]
pub(super) struct RustcSpan {
    file_name: String,
    #[serde(default)]
    expansion: Option<Box<RustcExpansion>>,
}

#[derive(serde::Deserialize)]
pub(super) struct RustcExpansion {
    span: RustcSpan,
}

fn collect_span_cells(span: &RustcSpan, valid: &HashSet<usize>, out: &mut HashSet<usize>) {
    let mut cur = Some(span);
    while let Some(sp) = cur {
        if let Some(name) = Path::new(&sp.file_name).file_name().and_then(OsStr::to_str)
            && let Some(stem) = name.strip_prefix('c').and_then(|s| s.strip_suffix(".rs"))
            && let Ok(id) = stem.parse::<usize>()
            && valid.contains(&id)
        {
            out.insert(id);
        }
        cur = sp.expansion.as_deref().map(|e| &e.span);
    }
}

/// Skip leading spaces and ANSI SGR escape sequences (`\x1b[...m`) in `s`.
fn skip_ws_and_ansi(s: &str, mut pos: usize) -> usize {
    let bytes = s.as_bytes();
    while pos < bytes.len() {
        if bytes[pos] == b' ' {
            pos += 1;
        } else if bytes[pos] == b'\x1b' && bytes.get(pos + 1) == Some(&b'[') {
            pos += 2;
            while pos < bytes.len() && !bytes[pos].is_ascii_alphabetic() {
                pos += 1;
            }
            if pos < bytes.len() {
                pos += 1;
            }
        } else {
            break;
        }
    }
    pos
}

/// Shift line numbers in a rendered `rustc` diagnostic down by `delta` (for
/// wrapped statement cells where line 1 is `pub fn __orchid_cell() {`).
fn shift_rendered_lines(rendered: &str, delta: usize) -> String {
    if delta == 0 {
        return rendered.to_string();
    }
    let mut out = String::with_capacity(rendered.len());
    for line in rendered.split_inclusive('\n') {
        let mut adjusted = line.to_string();
        // 1. Shift `main.rs:<line>:<col>` spans.
        if let Some(at) = adjusted.find("main.rs:") {
            let start = at + "main.rs:".len();
            let digits_end = adjusted[start..]
                .find(|c: char| !c.is_ascii_digit())
                .map_or(adjusted.len(), |n| start + n);
            if digits_end > start
                && adjusted.as_bytes().get(digits_end) == Some(&b':')
                && let Ok(num) = adjusted[start..digits_end].parse::<usize>()
                && num > delta
            {
                adjusted.replace_range(start..digits_end, &(num - delta).to_string());
            }
        }
        // 2. Shift source gutter line numbers (` 2 | ...` or ANSI-styled).
        let num_start = skip_ws_and_ansi(&adjusted, 0);
        let num_end = adjusted[num_start..]
            .find(|c: char| !c.is_ascii_digit())
            .map_or(adjusted.len(), |n| num_start + n);
        if num_end > num_start {
            let pipe_pos = skip_ws_and_ansi(&adjusted, num_end);
            if adjusted.as_bytes().get(pipe_pos) == Some(&b'|')
                && let Ok(num) = adjusted[num_start..num_end].parse::<usize>()
                && num > delta
            {
                let width = num_end - num_start;
                let replacement = format!("{:>width$}", num - delta);
                adjusted.replace_range(num_start..num_end, &replacement);
            }
        }
        out.push_str(&adjusted);
    }
    out
}

fn make_error_output(diag: &RustcDiagnostic, src_str: &str, line_shift: usize) -> CellOutput {
    let rendered = diag.rendered.as_deref().unwrap_or_default();
    error_output(
        diag,
        &shift_rendered_lines(&rendered.replace(src_str, "main.rs"), line_shift),
    )
}

/// The error `diag`, drawn as `rendered`.
pub(super) fn error_output(diag: &RustcDiagnostic, rendered: &str) -> CellOutput {
    let name = diag
        .code
        .as_ref()
        .map(|c| format!("error[{}]", c.code))
        .unwrap_or_else(|| "Error".into());
    let traceback: Vec<String> = rendered
        .trim_end_matches('\n')
        .lines()
        .map(str::to_owned)
        .collect();
    CellOutput::Error {
        name,
        message: diag.message.clone(),
        traceback,
        parts: None,
    }
}

/// Parse non-summary `level == "error"` JSON diagnostics, returning `None` if
/// `rustc` hit a transient I/O error.
fn parse_error_diags(stderr: &str) -> Option<Vec<RustcDiagnostic>> {
    let mut diags = Vec::new();
    for line in stderr.lines() {
        let Ok(diag) = serde_json::from_str::<RustcDiagnostic>(line) else {
            continue;
        };
        if diag.level != "error" || diag.message.starts_with("aborting due to ") {
            continue;
        }
        if diag.message.starts_with("couldn't create a temp dir")
            || diag.message.starts_with("couldn't read `")
        {
            return None;
        }
        diags.push(diag);
    }
    Some(diags)
}

fn parse_wave_diagnostics(
    stderr: &str,
    dir: &Path,
    chunk: &[usize],
    candidates: &[Candidate],
) -> HashMap<usize, Vec<CellOutput>> {
    let Some(diags) = parse_error_diags(stderr) else {
        return HashMap::new();
    };
    let valid: HashSet<usize> = chunk.iter().copied().collect();
    let mut by_cell: HashMap<usize, Vec<CellOutput>> = HashMap::new();
    let mut matched = HashSet::new();
    for diag in &diags {
        matched.clear();
        for span in &diag.spans {
            collect_span_cells(span, &valid, &mut matched);
        }
        for &cid in &matched {
            let src_str = cell_src_path(dir, cid).to_string_lossy().into_owned();
            let shift = cell_line_shift(&candidates[cid].kind);
            by_cell
                .entry(cid)
                .or_default()
                .push(make_error_output(diag, &src_str, shift));
        }
    }
    by_cell
}

fn parse_diagnostics(stderr: &str, src: &Path, line_shift: usize) -> Vec<CellOutput> {
    let Some(diags) = parse_error_diags(stderr) else {
        return Vec::new();
    };
    let src_str = src.to_string_lossy();
    diags
        .iter()
        .map(|diag| make_error_output(diag, src_str.as_ref(), line_shift))
        .collect()
}

/// Emit a precomputed `CompileError` through `Budget` so ANSI parts are filled.
pub(super) fn emit_errors(
    errors: Vec<CellOutput>,
    out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
) {
    let mut budget = Budget::new(OUTPUT_LIMIT);
    for err in errors {
        for o in budget.admit(err) {
            out(o);
        }
    }
}

/// Emit stdout/stderr/panic from a bundled execution (pre-executed or on-demand).
pub(super) fn emit_executed(
    done: &Executed,
    count: u32,
    out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
) -> CellStatus {
    let mut budget = Budget::new(OUTPUT_LIMIT);
    let mut show = |output| {
        for o in budget.admit(output) {
            out(o);
        }
    };
    for (stderr, bytes) in [(false, &done.stdout), (true, &done.stderr)] {
        if bytes.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(bytes).into_owned();
        if stderr
            && !done.ok
            && let Some(panic) =
                format_bundle_panic(&text, done.line_offset, done.line_count, count)
        {
            show(panic);
            return CellStatus::Error;
        }
        show(CellOutput::Stream {
            stderr,
            text,
            lines: None,
            tail: None,
        });
    }
    if done.ok {
        CellStatus::Ok
    } else {
        CellStatus::Error
    }
}

/// Start `cell`'s binary once without naming a cell, so it exits before running
/// any of its code: macOS scans a new binary the first time it starts (~160 ms).
pub(super) async fn scan_bundled(cell: &CompiledCell) {
    let _ = tokio::process::Command::new(&cell.bundle.binary)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await;
}

/// Execute one compiled cell from `bundle` in its own isolated subprocess.
pub(super) async fn execute_bundled(
    cell: &CompiledCell,
    work: &Path,
    count: u32,
    cancel: &AtomicBool,
    out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
) -> CellStatus {
    let started = Instant::now();
    let idx = cell.idx.to_string();
    let binary = &cell.bundle.binary;
    let done = match run_program(
        Program {
            binary,
            args: &[idx.as_ref()],
            folder: work,
            env: None,
            path_env: None,
        },
        Duration::MAX,
        cancel,
    )
    .await
    {
        Ok(Some(done)) => done,
        Ok(None) => return CellStatus::Stopped,
        Err(e) => {
            out(CellOutput::Error {
                name: "Error".into(),
                message: e.to_string(),
                traceback: vec![],
                parts: None,
            });
            return CellStatus::Error;
        }
    };
    let result = Executed {
        ok: done.status.success(),
        stdout: done.stdout,
        stderr: done.stderr,
        line_offset: cell.line_offset,
        line_count: cell.line_count,
        elapsed_millis: crate::run::millis_since(started),
    };
    emit_executed(&result, count, out)
}

fn format_bundle_panic(
    stderr: &str,
    line_offset: usize,
    line_count: usize,
    count: u32,
) -> Option<CellOutput> {
    format_panic(stderr, |first| match super::session::panic_place(first) {
        Some((_, line)) if line > line_offset && line - line_offset <= line_count => {
            Some(format!("Cell In[{count}], line {}", line - line_offset))
        }
        _ => None,
    })
}

/// A program's panic in `stderr`; `place` says where, from its first line.
pub(super) fn format_panic(
    stderr: &str,
    place: impl Fn(&str) -> Option<String>,
) -> Option<CellOutput> {
    let mut lines = stderr.lines();
    let first = lines.find(|l| !l.is_empty())?;
    if !super::magic::is_panic_line(first) {
        return None;
    }
    let header = match place(first) {
        Some(at) => format!("panicked at {at}:"),
        None => "panicked:".to_string(),
    };
    let mut traceback = vec![header];
    let mut message = Vec::new();
    for line in lines {
        if line == "stack backtrace:" || line.starts_with("note: run with ") {
            break;
        }
        message.push(line);
    }
    traceback.extend(message.iter().map(|s| (*s).to_owned()));
    Some(CellOutput::Error {
        name: "panic".into(),
        message: message.join("\n"),
        traceback,
        parts: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shifts_wrapped_statement_diagnostic_line_numbers() {
        let rendered = "\x1b[1m\x1b[38;5;9merror[E0308]\x1b[0m: mismatched types\n \x1b[1m\x1b[38;5;12m--> \x1b[0mmain.rs:2:14\n\x1b[1m\x1b[38;5;12m  |\x1b[0m\n\x1b[1m\x1b[38;5;12m2 \x1b[0m\x1b[1m\x1b[38;5;12m|\x1b[0m let x: i32 = \"bad\";\n10 | let y: i32 = \"nope\";\n";
        let shifted = shift_rendered_lines(rendered, 1);
        assert!(shifted.contains("main.rs:1:14"), "{shifted}");
        assert!(shifted.contains("\x1b[38;5;12m1 \x1b[0m"), "{shifted}");
        assert!(shifted.contains(" 9 | let y: i32 = \"nope\";"), "{shifted}");
    }

    #[test]
    fn prunes_stale_env_deps_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let old_dir = tmp.path().join("old");
        let fresh_dir = tmp.path().join("fresh");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&fresh_dir).unwrap();
        let old_stamp = old_dir.join("externs.json");
        std::fs::write(&old_stamp, "{}").unwrap();
        let ancient = SystemTime::now() - Duration::from_secs(40 * 24 * 60 * 60);
        std::fs::File::options()
            .write(true)
            .open(&old_stamp)
            .unwrap()
            .set_modified(ancient)
            .unwrap();
        std::fs::write(fresh_dir.join("externs.json"), "{}").unwrap();
        prune_env_deps(tmp.path(), ENV_DEPS_STAMP);
        assert!(!old_dir.exists());
        assert!(fresh_dir.exists());
    }

    #[test]
    fn an_exercise_with_a_blank_left_pulls_no_cell_out_of_the_batch() {
        let split = |user: &str| {
            let codes = [
                "use std::collections::HashMap;\nlet m: HashMap<i32, i32> = HashMap::new();\nassert!(m.is_empty());".to_string(),
                user.to_string(),
            ];
            split_candidates(&codes, &HashSet::new(), &HashSet::new(), &[])
                .0
                .len()
        };
        let main = "fn main() {\n    let _c: HashMap<i32, i32> = HashMap::new();\n}";
        assert_eq!(split(&format!("use std::collections::__;\n{main}")), 2);
        assert_eq!(
            split("fn main() {\n    let _c: HashMap<i32, i32> = __;\n}"),
            2
        );
        assert_eq!(split(main), 0);
    }

    #[test]
    fn splits_independent_rust_cells_from_coupled_and_external_cells() {
        let codes = vec![
            "fn main() { println!(\"hi\"); }".to_string(),
            "fn main() { let x: i32 = \"bad\"; }".to_string(),
            "let shared = 1;".to_string(),
            "println!(\"{shared}\");".to_string(),
            "%%error\nfn main() { panic!(); }".to_string(),
            "use twox_hash::XxHash64;\nfn main() {}".to_string(),
            "use std::io;\nfn main() { let mut s = String::new(); io::stdin().read_line(&mut s).unwrap(); }".to_string(),
            "#[doc(inline)]\npub use bar::Bar;\nmod bar { pub struct Bar; }\nfn main() {}".to_string(),
            "// just a comment".to_string(),
            "1 + 2".to_string(),
        ];
        let (standalone, rest) = split_candidates(&codes, &HashSet::new(), &HashSet::new(), &[]);
        assert_eq!(standalone.len(), 5);
        assert_eq!(rest.len(), 5);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn prepares_and_executes_mixed_ok_error_panic_item_and_noop_batch() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if find_program("rustc", &path).is_none() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let ok_code = "fn main() {\n    println!(\"Success!\");\n}".to_string();
        let err_code = "fn main() {\n    let x: i32 = \"bad\";\n}".to_string();
        let stmt_err = "let x: i32 = \"bad\";".to_string();
        let panic_code = "fn main() {\n    let a = 1;\n    assert_eq!(a, 2);\n}".to_string();
        let item_code = "struct OnlyItem(i32);".to_string();
        let stmt_code = "let v = 42;\nprintln!(\"v={v}\");".to_string();
        let noop_code = "// just a note".to_string();
        let codes = vec![
            ok_code.clone(),
            err_code.clone(),
            stmt_err.clone(),
            panic_code.clone(),
            item_code.clone(),
            stmt_code.clone(),
            noop_code.clone(),
        ];
        let (cands, rest) = split_candidates(&codes, &HashSet::new(), &HashSet::new(), &[]);
        assert!(rest.is_empty());
        let cache = Arc::new(Mutex::new(RustBatchCache::default()));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut batch = prepare(
            work.clone(),
            RustEnv::discover(tmp.path()),
            tmp.path().join("deps-cache"),
            cands,
            path.clone(),
            None,
            Arc::clone(&cache),
            cancel,
        )
        .await
        .expect("batch prepares");

        let got = Mutex::new(Vec::new());
        let status = match batch.take(&ok_code).unwrap() {
            Prepared::Ready(Ready::Executed { result, .. }) => emit_executed(&result, 1, &|o| {
                got.lock().push(o);
                true
            }),
            Prepared::Compiled(c) => {
                execute_bundled(&c, &work, 1, &AtomicBool::new(false), &|o| {
                    got.lock().push(o);
                    true
                })
                .await
            }
            _ => panic!("expected ok cell"),
        };
        assert_eq!(status, CellStatus::Ok);
        assert!(got.lock().iter().any(
            |o| matches!(o, CellOutput::Stream { stderr: false, text, .. } if text == "Success!\n")
        ));

        let Prepared::Ready(Ready::CompileError { errors, .. }) = batch.take(&err_code).unwrap()
        else {
            panic!("expected compile error");
        };
        assert!(!errors.is_empty());

        // Wrapped statement compile error maps to line 1 (not shifted to line 2)
        let Prepared::Ready(Ready::CompileError { errors, .. }) = batch.take(&stmt_err).unwrap()
        else {
            panic!("expected wrapped statement compile error");
        };
        assert!(errors.iter().any(|o| matches!(
            o,
            CellOutput::Error { traceback, .. } if traceback.iter().any(|l| l.contains("main.rs:1:"))
        )));

        // Panic cell maps to exact line 3
        let got = Mutex::new(Vec::new());
        let status = match batch.take(&panic_code).unwrap() {
            Prepared::Ready(Ready::Executed { result, .. }) => emit_executed(&result, 3, &|o| {
                got.lock().push(o);
                true
            }),
            Prepared::Compiled(c) => {
                execute_bundled(&c, &work, 3, &AtomicBool::new(false), &|o| {
                    got.lock().push(o);
                    true
                })
                .await
            }
            _ => panic!("expected panic cell"),
        };
        assert_eq!(status, CellStatus::Error);
        assert!(got.lock().iter().any(|o| matches!(
            o,
            CellOutput::Error { name, traceback, .. }
                if name == "panic" && traceback.first().is_some_and(|l| l == "panicked at Cell In[3], line 3:")
        )));

        let Prepared::Ready(Ready::ItemOk { defines, .. }) = batch.take(&item_code).unwrap() else {
            panic!("expected item ok");
        };
        assert_eq!(defines, vec!["OnlyItem"]);

        let got = Mutex::new(Vec::new());
        let status = match batch.take(&stmt_code).unwrap() {
            Prepared::Ready(Ready::Executed {
                result, defines, ..
            }) => {
                assert_eq!(defines, vec!["v"]);
                emit_executed(&result, 5, &|o| {
                    got.lock().push(o);
                    true
                })
            }
            _ => panic!("expected pre-executed stmt cell"),
        };
        assert_eq!(status, CellStatus::Ok);
        assert!(got.lock().iter().any(
            |o| matches!(o, CellOutput::Stream { stderr: false, text, .. } if text == "v=42\n")
        ));

        assert!(matches!(
            batch.take(&noop_code).unwrap(),
            Prepared::Ready(Ready::NoOp)
        ));

        // Second prepare hits in-memory cache for all cells.
        let (cands2, _) = split_candidates(&codes, &HashSet::new(), &HashSet::new(), &[]);
        let mut batch2 = prepare(
            work,
            RustEnv::discover(tmp.path()),
            tmp.path().join("deps-cache"),
            cands2,
            path,
            None,
            cache,
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .expect("cached batch prepares");
        assert!(matches!(
            batch2.take(&ok_code),
            Some(Prepared::Ready(Ready::Executed { result, .. })) if result.ok
        ));
        assert!(matches!(
            batch2.take(&err_code),
            Some(Prepared::Ready(Ready::CompileError { .. }))
        ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wave_checker_attributes_macro_expanded_errors() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if find_program("rustc", &path).is_none() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let bad = "fn main() {\n    let age = 30;\n    assert_eq!(age, Some(30));\n}".to_string();
        let codes = vec![
            "fn main() { println!(\"a\"); }".to_string(),
            bad.clone(),
            "fn main() { println!(\"b\"); }".to_string(),
            "fn main() { println!(\"c\"); }".to_string(),
            "fn main() { println!(\"d\"); }".to_string(),
            "fn main() { println!(\"e\"); }".to_string(),
        ];
        let (cands, rest) = split_candidates(&codes, &HashSet::new(), &HashSet::new(), &[]);
        assert!(rest.is_empty());
        let cache = Arc::new(Mutex::new(RustBatchCache::default()));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut batch = prepare(
            work,
            RustEnv::discover(tmp.path()),
            tmp.path().join("deps-cache"),
            cands,
            path,
            None,
            cache,
            cancel,
        )
        .await
        .expect("batch prepares");
        assert!(matches!(
            batch.take(&bad),
            Some(Prepared::Ready(Ready::CompileError { errors, .. })) if !errors.is_empty()
        ));
        assert!(matches!(
            batch.take("fn main() { println!(\"a\"); }"),
            Some(Prepared::Ready(Ready::Executed { result, .. })) if result.ok
        ));
    }

    #[test]
    fn main_cell_couples_with_prior_item_without_exposing_main_def() {
        let def_cell = "struct Config { x: i32 }".to_string();
        let main_using =
            "fn main() { let c = Config { x: 1 }; println!(\"{}\", c.x); }".to_string();
        let main_plain = "fn main() { println!(\"hi\"); }".to_string();
        let (cands, rest) = split_candidates(
            &[def_cell.clone(), main_using.clone(), main_plain.clone()],
            &HashSet::new(),
            &HashSet::new(),
            &[],
        );
        assert!(rest.contains(&def_cell));
        assert!(rest.contains(&main_using));
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].key, main_plain);
    }
}
