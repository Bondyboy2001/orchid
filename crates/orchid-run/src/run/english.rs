//! A Lean file in English: `lean/InEnglish.lean` run by the file's own Lean.
//!
//! Compiled once per Lean toolchain prefix into a standalone native binary
//! (`in-english`) shared across all files and Lake projects using that
//! toolchain, then kept warm in a small persistent `--serve` worker pool so
//! repeated saves reuse the imported environment (`Init`/`Mathlib`) and
//! unchanged command prefixes in tens of milliseconds.

use std::cell::Cell;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout};

use parking_lot::Condvar;

use super::*;
use std::sync::Weak;

use crate::elan::{direct_prefix, direct_tool, lake_env, lean_toolchain};
use crate::stderr::stderr_tail;

const PROGRAM: &str = include_str!("../lean/InEnglish.lean");

/// Max idle `in-english --serve` workers kept warm across different import headers.
const MAX_WORKERS: usize = 3;
/// Shut down idle workers after this long.
const WORKER_IDLE_TTL: Duration = Duration::from_secs(5 * 60);
/// Max compiled toolchain directories kept under `<cache>/lean`.
const COMPILED_KEEP: usize = 4;
/// A load that took this long wasn't helped enough by what was read ahead.
const SLOW_LOAD: Duration = Duration::from_secs(10);
/// The run id of `compile_english_ahead`: the UI's own count up from 1.
const AHEAD_ID: u32 = u32::MAX;

#[derive(Hash, PartialEq, Eq, Clone)]
struct WorkerKey {
    compiled: PathBuf,
    lake_root: Option<PathBuf>,
    header_hash: u64,
}

struct Worker {
    child: Child,
    pid: i32,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr: std::thread::JoinHandle<String>,
    last_used: Instant,
    /// It closed its output, so it is ending by itself.
    dying: bool,
}

/// Before each line of a worker's own; the file's programs print the rest.
const SENTINEL: &[u8] = b"\x01ORCHID";

impl Worker {
    /// Send `req` and wait for its reply, what follows `\x01ORCHID:`; None if
    /// the worker ended first. `on_text` gets the file's output as it comes:
    /// the first call, maybe with no text, is when its commands start to run.
    fn ask(&mut self, req: &serde_json::Value, on_text: &mut dyn FnMut(String)) -> Option<String> {
        writeln!(self.stdin, "{req}").ok()?;
        self.stdin.flush().ok()?;
        let mut line = Vec::new();
        loop {
            line.clear();
            if self.stdout.read_until(b'\n', &mut line).ok()? == 0 {
                self.dying = true;
                return None;
            }
            // A program that didn't end its last line leaves it before ours.
            let at = line
                .windows(SENTINEL.len())
                .position(|w| w == SENTINEL)
                .unwrap_or(line.len());
            let (printed, own) = line.split_at(at);
            if !printed.is_empty() {
                on_text(String::from_utf8_lossy(printed).into_owned());
            }
            match own.get(SENTINEL.len()..).and_then(<[u8]>::split_first) {
                Some((b':', reply)) => {
                    return Some(String::from_utf8_lossy(reply).trim_end().to_owned());
                }
                Some((b'+', text)) => {
                    if let Ok(text) = serde_json::from_slice(text) {
                        on_text(text);
                    }
                }
                _ => {}
            }
        }
    }

    fn terminate(self) -> String {
        self.end().1
    }

    /// Its exit code, if it ended by itself with one, and its last errors.
    fn end(mut self) -> (Option<i32>, String) {
        // It closes its output just before it has ended.
        let mut exited = None;
        for _ in 0..20 {
            exited = self.child.try_wait().ok().flatten();
            if exited.is_some() || !self.dying {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        kill_group(self.pid);
        let status = exited.or(self.child.wait().ok());
        (
            status.and_then(|s| s.code()),
            self.stderr.join().unwrap_or_default(),
        )
    }
}

/// Workers ready to serve another request.
struct Idle {
    workers: HashMap<WorkerKey, Worker>,
    /// How long one is kept unused.
    ttl: Duration,
    /// A thread is waiting to stop those unused for `ttl`.
    reaping: bool,
}

impl Default for Idle {
    fn default() -> Self {
        Idle {
            workers: HashMap::new(),
            ttl: WORKER_IDLE_TTL,
            reaping: false,
        }
    }
}

/// Stop each worker once it has been idle for its time. A worker holds
/// Mathlib (over 500 MB) if its file imports it. Ends when none are left.
fn reap(idle: &Weak<Mutex<Idle>>, mut wait: Duration) {
    loop {
        std::thread::sleep(wait);
        let Some(idle) = idle.upgrade() else { return };
        let mut pool = idle.lock();
        let ttl = pool.ttl;
        let expired: Vec<Worker> = pool
            .workers
            .extract_if(|_, w| w.last_used.elapsed() >= ttl)
            .map(|(_, w)| w)
            .collect();
        let next = pool
            .workers
            .values()
            .map(|w| ttl.saturating_sub(w.last_used.elapsed()))
            .min();
        pool.reaping = next.is_some();
        drop(pool);
        for w in expired {
            let _ = w.terminate();
        }
        let Some(next) = next else { return };
        wait = next;
    }
}

#[derive(Default)]
pub(super) struct EnglishPool {
    idle: Arc<Mutex<Idle>>,
    /// Serializes compiling `InEnglish.lean` per compiled cache directory.
    compile_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    /// Keys currently being warmed in the background, paired with a condvar so
    /// `join_warmup` wakes immediately on completion or cancellation (no polling).
    warming_keys: Mutex<HashSet<WorkerKey>>,
    warm_done: Condvar,
    /// Process groups of in-flight background warmups, killed on `stop_all()`.
    warming_pids: Mutex<HashSet<i32>>,
    /// Cached `--print-prefix` for non-elan or override Lean installations.
    prefixes: Mutex<HashMap<(PathBuf, Option<String>), PathBuf>>,
}

impl EnglishPool {
    fn compile_lock(&self, compiled: &Path) -> Arc<Mutex<()>> {
        self.compile_locks
            .lock()
            .entry(compiled.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn begin_warm(&self, key: &WorkerKey) -> bool {
        let mut warming = self.warming_keys.lock();
        if warming.contains(key) {
            return false;
        }
        warming.insert(key.clone());
        true
    }

    fn end_warm(&self, key: &WorkerKey) {
        self.warming_keys.lock().remove(key);
        self.warm_done.notify_all();
    }

    pub(super) fn notify_waiters(&self) {
        self.warm_done.notify_all();
    }

    fn has_idle(&self, key: &WorkerKey) -> bool {
        self.idle.lock().workers.contains_key(key)
    }

    fn take(&self, key: &WorkerKey) -> Option<Worker> {
        self.idle.lock().workers.remove(key)
    }

    fn put(&self, key: WorkerKey, mut worker: Worker) {
        worker.last_used = Instant::now();
        let mut evicted = Vec::new();
        {
            let mut idle = self.idle.lock();
            if let Some(old) = idle.workers.insert(key, worker) {
                evicted.push(old);
            }
            while idle.workers.len() > MAX_WORKERS {
                if let Some(oldest) = idle
                    .workers
                    .iter()
                    .min_by_key(|(_, w)| w.last_used)
                    .map(|(k, _)| k.clone())
                    && let Some(w) = idle.workers.remove(&oldest)
                {
                    evicted.push(w);
                } else {
                    break;
                }
            }
            if !idle.reaping {
                idle.reaping = true;
                let (pool, ttl) = (Arc::downgrade(&self.idle), idle.ttl);
                std::thread::spawn(move || reap(&pool, ttl));
            }
        }
        for w in evicted {
            let _ = w.terminate();
        }
    }

    pub(super) fn stop_all(&self) {
        let warming: Vec<i32> = self.warming_pids.lock().drain().collect();
        for pid in warming {
            kill_group(pid);
        }
        self.warming_keys.lock().clear();
        self.warm_done.notify_all();
        let workers: Vec<Worker> = self.idle.lock().workers.drain().map(|(_, w)| w).collect();
        for w in workers {
            let _ = w.terminate();
        }
    }
}

impl Drop for EnglishPool {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// Stable 64-bit FNV-1a hash so cache keys survive Rust compiler upgrades.
pub(super) fn fnv1a(parts: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for part in parts {
        for &b in *part {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Extract the normalized import-header lines of a Lean file, skipping
/// whitespace and `--` / `/- ... -/` comments.
fn header_lines(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut depth = 0usize;
    let mut lines = Vec::new();
    while i < bytes.len() {
        while i < bytes.len() {
            if depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'-' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            } else if bytes[i].is_ascii_whitespace() {
                i += 1;
            } else if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'-' {
                depth = 1;
                i += 2;
            } else {
                break;
            }
        }
        if i >= bytes.len() {
            break;
        }
        let line_start = i;
        while i < bytes.len() && bytes[i] != b'\n' {
            i += 1;
        }
        let line = text[line_start..i].trim();
        let first = line.split_whitespace().next().unwrap_or("");
        let is_header =
            matches!(
                first,
                "module" | "prelude" | "import" | "public" | "private" | "meta" | "all"
            ) && (first != "public" && first != "private" && first != "meta" && first != "all"
                || line.contains("import"));
        if !is_header {
            break;
        }
        lines.push(line);
    }
    lines
}

/// Cheap hash of a Lean file's leading `import`/`module`/`prelude` header,
/// ignoring leading blank lines and comments. Used only to route requests to
/// the matching warm worker; `InEnglish --serve` still verifies the exact
/// parsed header and `.olean` stamps.
pub(super) fn header_key_of_str(text: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for line in header_lines(text) {
        for &b in line.as_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= u64::from(b'\n');
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Module names directly imported in `text`'s header (e.g. `Mathlib.Tactic.Ring`).
pub(super) fn imported_modules(text: &str) -> Vec<&str> {
    let mut mods = Vec::new();
    for line in header_lines(text) {
        let mut saw_import = false;
        for tok in line.split_whitespace() {
            if tok == "import" {
                saw_import = true;
            } else if saw_import
                && tok != "all"
                && tok != "meta"
                && tok != "public"
                && tok != "private"
            {
                mods.push(tok);
                break;
            }
        }
    }
    mods
}

fn push_stamp(out: &mut Vec<u8>, path: &Path) {
    if let Some((modified, len)) = file_stamp(path) {
        let nanos = modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        out.extend_from_slice(&nanos.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
    } else {
        out.push(0);
    }
}

/// Freshness stamps for `file`'s direct imports (empty when `file` has no imports).
fn import_stamps(file: &Path, text: &str) -> Vec<u8> {
    let mods = imported_modules(text);
    if mods.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let folder = file.parent().unwrap_or(Path::new("/"));
    if let Some(tc) = lean_toolchain(folder) {
        out.extend_from_slice(tc.as_bytes());
        out.push(0);
    }
    let root = lake_root(folder);
    if let Some(root) = &root {
        push_stamp(&mut out, &root.join("lake-manifest.json"));
    }
    for m in mods {
        out.extend_from_slice(m.as_bytes());
        out.push(0);
        let rel = PathBuf::from(m.replace('.', "/")).with_extension("olean");
        if let Some(root) = &root {
            let local = root.join(".lake/build/lib/lean").join(&rel);
            if local.is_file() {
                push_stamp(&mut out, &local);
                continue;
            }
            if let Some(pkg) = m.split('.').next() {
                let pkg_olean = root
                    .join(".lake/packages")
                    .join(pkg.to_ascii_lowercase())
                    .join(".lake/build/lib/lean")
                    .join(&rel);
                if pkg_olean.is_file() {
                    push_stamp(&mut out, &pkg_olean);
                    continue;
                }
            }
        }
        push_stamp(&mut out, &folder.join(&rel));
    }
    out
}

fn header_key(file: &Path) -> u64 {
    std::fs::read_to_string(file)
        .map(|s| header_key_of_str(&s))
        .unwrap_or(0)
}

pub(super) fn file_stamp(file: &Path) -> Option<(SystemTime, u64)> {
    let md = std::fs::metadata(file).ok()?;
    Some((md.modified().ok()?, md.len()))
}

/// Remove older compiled `<cache>/lean/<hash>` folders, keeping `keep` and up
/// to `COMPILED_KEEP - 1` most recently modified siblings.
fn prune_compiled_cache(lean_cache: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(lean_cache) else {
        return;
    };
    let mut dirs: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p == keep || !p.is_dir() {
                return None;
            }
            let mtime = e.metadata().ok()?.modified().ok()?;
            Some((mtime, p))
        })
        .collect();
    if dirs.len() < COMPILED_KEEP {
        return;
    }
    dirs.sort_by_key(|(t, _)| *t);
    let remove = dirs.len() + 1 - COMPILED_KEEP;
    for (_, p) in dirs.into_iter().take(remove) {
        let _ = std::fs::remove_dir_all(p);
    }
}

/// Hash of `file`'s bytes plus its direct-import `.olean` stamps.
fn english_file_version_bytes(file: &Path, bytes: &[u8]) -> String {
    let stamps = std::str::from_utf8(bytes)
        .map(|s| import_stamps(file, s))
        .unwrap_or_default();
    format!("{:016x}", fnv1a(&[bytes, &stamps]))
}

fn english_program_version() -> String {
    format!("{:016x}", fnv1a(&[PROGRAM.as_bytes()]))
}

/// Combined cache header `<file_ver> <program_ver>` for `file`.
fn english_version_bytes(file: &Path, bytes: &[u8]) -> String {
    format!(
        "{} {}",
        english_file_version_bytes(file, bytes),
        english_program_version()
    )
}

fn english_version(file: &Path) -> Option<String> {
    let text = std::fs::read(file).ok()?;
    Some(english_version_bytes(file, &text))
}

enum ServeOutcome {
    Ok(String),
    Reload,
    Error(CmdError),
}

enum CheckServeOutcome {
    /// The file was run, its output sent on; the code as a program's.
    Ran(Option<i32>),
    Reload,
    /// None of the file was run.
    Error(CmdError),
}

impl Runs {
    /// Pre-compile `InEnglish.lean` (if needed) and warm a `--serve` worker
    /// with `file`'s import header in the background (without elaborating its
    /// body or running `#eval`s), so the first "In English" click is fast.
    pub(crate) fn warm_lean_in_english(&self, file: &Path) {
        let folder = file.parent().unwrap_or(Path::new("/"));
        let Some(lean_prog) = find_program("lean", self.search_path()) else {
            return;
        };
        let toolchain = lean_toolchain(folder);
        let Ok(prefix) = self.lean_prefix(0, &lean_prog, folder, toolchain.as_deref()) else {
            return;
        };
        let lean_bin = prefix.join("bin/lean");
        let lean_bin = if lean_bin.is_file() {
            lean_bin
        } else {
            lean_prog
        };
        let compiled = self.compiled_dir(&prefix);
        let root = lake_root(folder);
        let key = WorkerKey {
            compiled: compiled.clone(),
            lake_root: root.clone(),
            header_hash: header_key(file),
        };
        if self.english.has_idle(&key) {
            return;
        }
        if !self.english.begin_warm(&key) {
            return;
        }
        struct WarmGuard<'a>(&'a EnglishPool, WorkerKey);
        impl Drop for WarmGuard<'_> {
            fn drop(&mut self) {
                self.0.end_warm(&self.1);
            }
        }
        let warm_guard = WarmGuard(&self.english, key.clone());
        if self.english.has_idle(&key) {
            return;
        }
        let work = self.work_dir(folder);
        if self
            .ensure_compiled(0, &lean_bin, &prefix, &work, &compiled)
            .is_err()
        {
            return;
        }
        let program = compiled.join("in-english");
        if !program.is_file() {
            return;
        }
        let Ok(mut worker) =
            self.spawn_english_worker(&program, &prefix, &key, folder, &work, toolchain.as_deref())
        else {
            return;
        };
        let pid = worker.pid;
        self.english.warming_pids.lock().insert(pid);
        let started = Instant::now();
        let ok = worker
            .ask(
                &serde_json::json!({ "warm": file.to_string_lossy() }),
                &mut |_| {},
            )
            .and_then(|reply| serde_json::from_str::<serde_json::Value>(&reply).ok())
            .is_some_and(|reply| {
                reply["ok"].as_bool() == Some(true) && reply["exit"].as_bool() != Some(true)
            });
        self.english.warming_pids.lock().remove(&pid);
        if ok {
            let record = self.pages_record(&prefix, &key);
            let slow = started.elapsed() > SLOW_LOAD;
            self.english.put(key, worker);
            // Whoever waits for the worker needn't wait for the rest.
            drop(warm_guard);
            // It may be in use by now, or gone: neither matters to this.
            if slow || !record.is_file() {
                read_ahead::save(pid, &record);
            }
        } else {
            let _ = worker.terminate();
        }
    }

    /// Wait if a background warmup for `key` is already loading the same
    /// import header, waking immediately when warmup finishes or `id` is stopped.
    fn join_warmup(&self, id: u32, key: &WorkerKey) {
        let mut warming = self.english.warming_keys.lock();
        while warming.contains(key) {
            if self.is_stopped(id) {
                return;
            }
            self.english.warm_done.wait(&mut warming);
        }
    }

    /// What `file` says, as the JSON `InEnglish.lean` writes, saved in the
    /// cache. `id` stops it, as a run's does: its `#eval`s run, and may never
    /// end.
    pub fn lean_in_english(&self, id: u32, file: &Path) -> CmdResult<String> {
        let before_stamp = file_stamp(file);
        let before_bytes = std::fs::read(file).ok();
        let version = before_bytes
            .as_deref()
            .map(|b| english_version_bytes(file, b));
        let header_hash = before_bytes
            .as_deref()
            .and_then(|b| std::str::from_utf8(b).ok())
            .map(header_key_of_str)
            .unwrap_or(0);
        let json = self.translate(id, file, header_hash)?;
        // Changed while it was read: which version this is can't be told.
        // Fast path: unchanged (mtime, size) avoids re-reading the file.
        let unchanged = match (&version, before_stamp) {
            (Some(_), Some(s)) if file_stamp(file) == Some(s) => true,
            (Some(v), _) => english_version(file).as_ref() == Some(v),
            (None, _) => false,
        };
        if let Some(version) = version.filter(|_| unchanged) {
            let saved = self.saved_english_file(file);
            if let Some(dir) = saved.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(saved, format!("{version}\n{json}"));
        }
        Ok(json)
    }

    /// What `lean_in_english` last gave for `file`, if the file and its direct
    /// imports haven't changed since. When only `InEnglish.lean` itself was
    /// upgraded, returns the previous translation marked `"stale":true` so the
    /// UI shows it immediately while regenerating in the background.
    pub fn saved_lean_english(&self, file: &Path) -> Option<String> {
        let saved = std::fs::read_to_string(self.saved_english_file(file)).ok()?;
        let (header, json) = saved.split_once('\n')?;
        let text = std::fs::read(file).ok()?;
        let file_ver = english_file_version_bytes(file, &text);
        let prog_ver = english_program_version();
        if let Some((saved_file, saved_prog)) = header.split_once(' ') {
            if saved_file != file_ver {
                return None;
            }
            if saved_prog == prog_ver {
                return Some(json.to_owned());
            }
            return Some(json.replacen('{', "{\"stale\":true,", 1));
        }
        None
    }

    /// One for each Lean file, in `<cache>/english`.
    fn saved_english_file(&self, file: &Path) -> PathBuf {
        let name = fnv1a(&[file.as_os_str().as_encoded_bytes()]);
        self.dir
            .with_file_name("english")
            .join(format!("{name:016x}"))
    }

    fn translate(&self, id: u32, file: &Path, header_hash: u64) -> CmdResult<String> {
        // The UI's ids are reused: an old stop isn't this run's.
        self.stopped.lock().remove(&id);
        let folder = file.parent().unwrap_or(Path::new("/"));
        let lean_prog = find_program("lean", self.search_path()).ok_or_else(|| {
            CmdError::CantRun("“lean” isn't installed (looked in your shell's PATH).".into())
        })?;
        let toolchain = lean_toolchain(folder);
        let prefix = self.lean_prefix(id, &lean_prog, folder, toolchain.as_deref())?;
        let lean_bin = prefix.join("bin/lean");
        let lean_bin = if lean_bin.is_file() {
            lean_bin
        } else {
            lean_prog.clone()
        };

        // Shared across every file and Lake project using this Lean toolchain.
        let compiled = self.compiled_dir(&prefix);

        let work = self.work_dir(folder);
        let root = lake_root(folder);

        // Compile `InEnglish.lean` once per toolchain prefix (serialized across
        // concurrent callers for the same prefix).
        let had = self.ensure_compiled(id, &lean_bin, &prefix, &work, &compiled)?;

        // Its `#eval`s have run: it isn't read again.
        let ran = Cell::new(false);
        let read_once = || {
            self.read_in_english(
                id,
                &lean_bin,
                &prefix,
                root.as_deref(),
                folder,
                &work,
                file,
                header_hash,
                &compiled,
                toolchain.as_deref(),
                &ran,
            )
        };
        match read_once() {
            Err(CmdError::CantRun(_)) if had && !ran.get() && !self.is_stopped(id) => {
                // A Lean updated in place can't read what the last one compiled:
                // recompile once and retry.
                self.compile_in_english(id, &lean_bin, &prefix, &work, &compiled)?;
                read_once()
            }
            read => read,
        }
    }

    /// Resolve the Lean toolchain prefix (`$LEAN_SYSROOT`) for `folder`.
    fn lean_prefix(
        &self,
        id: u32,
        lean_prog: &Path,
        folder: &Path,
        toolchain: Option<&str>,
    ) -> CmdResult<PathBuf> {
        if let Some(prefix) = direct_prefix(lean_prog, folder, self.search_path()) {
            return Ok(prefix);
        }
        let key = (lean_prog.to_path_buf(), toolchain.map(str::to_owned));
        if let Some(prefix) = self.english.prefixes.lock().get(&key).cloned()
            && prefix.is_dir()
        {
            return Ok(prefix);
        }
        let mut step = Step {
            program: lean_prog.to_path_buf(),
            args: vec!["--print-prefix".into()],
            cwd: folder.to_path_buf(),
            env: Vec::new(),
            shown: "lean --print-prefix".into(),
        };
        if let Some(tc) = toolchain {
            step.env.push(("ELAN_TOOLCHAIN".into(), tc.to_owned()));
        }
        let out = self.lean_step(id, &step, None)?;
        let prefix = PathBuf::from(out.trim());
        self.english.prefixes.lock().insert(key, prefix.clone());
        Ok(prefix)
    }

    /// Where `InEnglish.lean`, as it is now, is compiled for the Lean at `prefix`.
    fn compiled_dir(&self, prefix: &Path) -> PathBuf {
        let key = fnv1a(&[PROGRAM.as_bytes(), prefix.as_os_str().as_encoded_bytes()]);
        self.dir.with_file_name("lean").join(format!("{key:016x}"))
    }

    /// Names the Lean last used, for `compile_english_ahead`.
    fn last_prefix_file(&self) -> PathBuf {
        self.dir.with_file_name("last-lean")
    }

    /// After an update that changed `InEnglish.lean`, compile it (about 15 s)
    /// for the Lean last used, before a file needs it. Nothing if no Lean file
    /// was ever opened, or that Lean is gone.
    pub fn compile_english_ahead(&self) {
        let Ok(prefix) = std::fs::read_to_string(self.last_prefix_file()) else {
            return;
        };
        let prefix = PathBuf::from(prefix);
        let lean_bin = prefix.join("bin/lean");
        if !lean_bin.is_file() {
            return;
        }
        let compiled = self.compiled_dir(&prefix);
        let work = self.dir.with_file_name("");
        // If it fails, or is stopped, the first file opened compiles it.
        let _ = self.ensure_compiled(AHEAD_ID, &lean_bin, &prefix, &work, &compiled);
        self.forget(AHEAD_ID);
    }

    /// Ensure `compiled` contains a built `InEnglish.olean` (and linked
    /// `in-english` when `leanc` succeeds). Returns whether it already existed.
    fn ensure_compiled(
        &self,
        id: u32,
        lean_bin: &Path,
        prefix: &Path,
        work: &Path,
        compiled: &Path,
    ) -> CmdResult<bool> {
        let last = self.last_prefix_file();
        let prefix_text = prefix.to_string_lossy();
        if std::fs::read_to_string(&last).ok().as_deref() != Some(&*prefix_text) {
            if let Some(dir) = last.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(&last, prefix_text.as_bytes());
        }
        if compiled.join("InEnglish.olean").is_file() {
            return Ok(true);
        }
        let lock = self.english.compile_lock(compiled);
        let _guard = lock.lock();
        if compiled.join("InEnglish.olean").is_file() {
            return Ok(true);
        }
        self.compile_in_english(id, lean_bin, prefix, work, compiled)?;
        Ok(false)
    }

    fn compile_in_english(
        &self,
        id: u32,
        lean_bin: &Path,
        prefix: &Path,
        work: &Path,
        compiled: &Path,
    ) -> CmdResult<()> {
        let io = |e: std::io::Error| CmdError::Io(e.to_string());
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let scratch = BuildDir(self.dir.join(format!("compile-{id}-{n}")));
        std::fs::create_dir_all(&scratch.0).map_err(io)?;
        let source = scratch.0.join("InEnglish.lean");
        let olean = scratch.0.join("InEnglish.olean");
        let cfile = scratch.0.join("InEnglish.c");
        std::fs::write(&source, PROGRAM).map_err(io)?;
        let compile = Step {
            program: lean_bin.to_path_buf(),
            args: vec![
                "-R".into(),
                scratch.0.clone().into(),
                "-o".into(),
                olean.clone().into(),
                "-c".into(),
                cfile.clone().into(),
                source.into(),
            ],
            cwd: work.to_path_buf(),
            env: vec![("LEAN_SYSROOT".into(), prefix.to_string_lossy().into_owned())],
            shown: "lean InEnglish.lean".into(),
        };
        self.lean_step(id, &compile, Some(&olean))?;

        // Link with the toolchain's own C compiler. Where that fails, `lean`
        // runs the compiled `.olean` directly as a fallback.
        let program = scratch.0.join("in-english");
        let link = Step {
            program: prefix.join("bin/leanc"),
            args: vec![
                "-o".into(),
                program.clone().into(),
                cfile.into(),
                "-lInit_shared".into(),
                "-lleanshared".into(),
                format!("-Wl,-rpath,{}", prefix.join("lib/lean").display()).into(),
            ],
            cwd: work.to_path_buf(),
            env: vec![("LEAN_SYSROOT".into(), prefix.to_string_lossy().into_owned())],
            shown: "leanc in-english".into(),
        };
        let linked = self.lean_step(id, &link, Some(&program)).is_ok();
        if self.is_stopped(id) {
            return Err(CmdError::CantRun("Stopped".into()));
        }
        std::fs::create_dir_all(compiled).map_err(io)?;
        let kept = compiled.join("in-english");
        if linked {
            std::fs::rename(&program, &kept).map_err(io)?;
        } else {
            let _ = std::fs::remove_file(&kept);
        }
        std::fs::write(compiled.join("run.lean"), "import InEnglish\n").map_err(io)?;
        std::fs::rename(&olean, compiled.join("InEnglish.olean")).map_err(io)?;
        if let Some(lean_cache) = compiled.parent() {
            prune_compiled_cache(lean_cache, compiled);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn read_in_english(
        &self,
        id: u32,
        lean_bin: &Path,
        prefix: &Path,
        lake_root: Option<&Path>,
        folder: &Path,
        work: &Path,
        file: &Path,
        header_hash: u64,
        compiled: &Path,
        toolchain: Option<&str>,
        ran: &Cell<bool>,
    ) -> CmdResult<String> {
        let program = compiled.join("in-english");
        if program.is_file() {
            let key = WorkerKey {
                compiled: compiled.to_path_buf(),
                lake_root: lake_root.map(Path::to_path_buf),
                header_hash,
            };
            // Try a warm pooled worker first (joining any in-flight warmup for
            // the same header); on reload or dead reused worker, spawn fresh once.
            for attempt in 0..2 {
                if self.is_stopped(id) {
                    return Err(CmdError::CantRun("Stopped".into()));
                }
                let reused = attempt == 0;
                if reused && !self.english.has_idle(&key) {
                    self.join_warmup(id, &key);
                    if self.is_stopped(id) {
                        return Err(CmdError::CantRun("Stopped".into()));
                    }
                }
                let (worker, was_reused) = if reused && let Some(w) = self.english.take(&key) {
                    (w, true)
                } else {
                    (
                        self.spawn_english_worker(&program, prefix, &key, folder, work, toolchain)?,
                        false,
                    )
                };
                match self.query_english_worker(id, worker, file, work, &key, ran) {
                    ServeOutcome::Ok(json) => return Ok(json),
                    ServeOutcome::Reload if attempt == 0 => continue,
                    ServeOutcome::Error(_) if was_reused && !ran.get() && !self.is_stopped(id) => {
                        continue;
                    }
                    ServeOutcome::Reload => {
                        return Err(CmdError::CantRun(
                            "Lean stopped before it had read the file.".into(),
                        ));
                    }
                    ServeOutcome::Error(e) => return Err(e),
                }
            }
        }
        // Fallback when `in-english` couldn't be linked: one-shot `lean --run`.
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let scratch = BuildDir(self.dir.join(format!("oneshot-{id}-{n}")));
        std::fs::create_dir_all(&scratch.0).map_err(|e| CmdError::Io(e.to_string()))?;
        let out = scratch.0.join("english.json");
        let mut step = self.lean_exec_step(
            lean_bin,
            lake_root,
            folder,
            work,
            toolchain,
            vec!["--run".into(), compiled.join("run.lean").into()],
        );
        // Prepend `compiled` to any cached `LEAN_PATH` from Lake so both
        // `InEnglish.olean` and project imports resolve.
        if let Some((_, existing)) = step.env.iter_mut().find(|(k, _)| k == "LEAN_PATH") {
            let mut paths = vec![compiled.to_path_buf()];
            paths.extend(std::env::split_paths(existing));
            if let Ok(joined) = std::env::join_paths(paths) {
                *existing = joined.to_string_lossy().into_owned();
            }
        } else {
            step.env
                .push(("LEAN_PATH".into(), compiled.to_string_lossy().into_owned()));
        }
        step.args.extend([file.into(), out.clone().into()]);
        self.lean_step(id, &step, Some(&out))?;
        std::fs::read_to_string(&out).map_err(|e| CmdError::Io(e.to_string()))
    }

    fn lean_exec_step(
        &self,
        program: &Path,
        lake_root: Option<&Path>,
        folder: &Path,
        work: &Path,
        toolchain: Option<&str>,
        tail: Vec<OsString>,
    ) -> Step {
        let mut env = Vec::new();
        let lake = lake_root.and_then(|root| {
            let lake = find_program("lake", self.search_path())?;
            let lake = direct_tool(&lake, folder, self.search_path()).unwrap_or(lake);
            Some((root, lake))
        });
        let (exec, mut args) = match lake {
            Some((root, lake)) => {
                // Prefer cached `lake env` delta so we spawn `program` directly
                // without `lake env` startup overhead (~75–350 ms) or wrapper proc.
                if let Some(cached_env) = lake_env(root, &lake, self.search_path()) {
                    env.extend(cached_env);
                    (program.to_path_buf(), Vec::new())
                } else {
                    (
                        lake,
                        vec!["-d".into(), root.into(), "env".into(), program.into()],
                    )
                }
            }
            None => (program.to_path_buf(), Vec::new()),
        };
        args.extend(tail);
        if let Some(tc) = toolchain
            && !env.iter().any(|(k, _)| k == "ELAN_TOOLCHAIN")
        {
            env.push(("ELAN_TOOLCHAIN".into(), tc.to_owned()));
        }
        Step {
            program: exec,
            args,
            cwd: work.to_path_buf(),
            env,
            shown: "in-english".into(),
        }
    }

    /// Where the pages loading `key`'s imports uses are recorded, for this
    /// build of the Lean at `prefix`.
    fn pages_record(&self, prefix: &Path, key: &WorkerKey) -> PathBuf {
        let lean = file_stamp(&prefix.join("bin/lean"));
        let root = key.lake_root.as_deref().unwrap_or(Path::new(""));
        let name = fnv1a(&[
            prefix.as_os_str().as_encoded_bytes(),
            format!("{lean:?}").as_bytes(),
            root.as_os_str().as_encoded_bytes(),
            &key.header_hash.to_le_bytes(),
        ]);
        self.dir
            .with_file_name("lean-pages")
            .join(format!("{name:016x}"))
    }

    fn spawn_english_worker(
        &self,
        program: &Path,
        prefix: &Path,
        key: &WorkerKey,
        folder: &Path,
        work: &Path,
        toolchain: Option<&str>,
    ) -> CmdResult<Worker> {
        read_ahead::start(self.pages_record(prefix, key));
        let mut step = self.lean_exec_step(
            program,
            key.lake_root.as_deref(),
            folder,
            work,
            toolchain,
            vec!["--serve".into()],
        );
        if !step.env.iter().any(|(k, _)| k == "LEAN_SYSROOT") {
            step.env
                .push(("LEAN_SYSROOT".into(), prefix.to_string_lossy().into_owned()));
        }
        let mut cmd = Command::new(&step.program);
        cmd.args(&step.args)
            .current_dir(&step.cwd)
            .env("PATH", self.search_path())
            .envs(self.tool_env())
            .envs(step.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = isolate_process_group(&mut cmd)
            .spawn()
            .map_err(|e| CmdError::CantRun(format!("in-english: {e}")))?;
        let pid = i32::try_from(child.id()).unwrap_or(0);
        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = BufReader::new(child.stdout.take().expect("stdout is piped"));
        let stderr_pipe = child.stderr.take().expect("stderr is piped");
        let stderr = std::thread::spawn(move || stderr_tail(stderr_pipe));
        Ok(Worker {
            child,
            pid,
            stdin,
            stdout,
            stderr,
            last_used: Instant::now(),
            dying: false,
        })
    }

    fn query_english_worker(
        &self,
        id: u32,
        mut worker: Worker,
        file: &Path,
        work: &Path,
        key: &WorkerKey,
        ran: &Cell<bool>,
    ) -> ServeOutcome {
        let pid = worker.pid;
        self.live.lock().insert(id, pid);
        if self.is_stopped(id) {
            self.live.lock().remove(&id);
            let _ = worker.terminate();
            return ServeOutcome::Error(CmdError::CantRun("Stopped".into()));
        }
        let mut stray = String::new();
        let payload = worker.ask(
            &serde_json::json!({ "file": file.to_string_lossy(), "cwd": work.to_string_lossy() }),
            &mut |text| {
                ran.set(true);
                if stray.len() < 4096 {
                    stray.push_str(&text);
                }
            },
        );
        self.live.lock().remove(&id);

        if self.is_stopped(id) {
            let _ = worker.terminate();
            return ServeOutcome::Error(CmdError::CantRun("Stopped".into()));
        }
        let Some(payload) = payload else {
            let err = worker.terminate();
            return ServeOutcome::Error(cant_run_msg(if err.trim().is_empty() {
                &stray
            } else {
                &err
            }));
        };
        let (header, inline_json) = match payload.split_once('\t') {
            Some((h, data)) => (h, Some(data)),
            None => (payload.as_str(), None),
        };
        let Ok(reply) = serde_json::from_str::<serde_json::Value>(header) else {
            let err = worker.terminate();
            return ServeOutcome::Error(cant_run_msg(&err));
        };
        if reply["reload"].as_bool() == Some(true) {
            let _ = worker.terminate();
            return ServeOutcome::Reload;
        }
        if reply["ok"].as_bool() == Some(true)
            && let Some(json) = inline_json
        {
            let json = json.to_owned();
            if reply["exit"].as_bool() == Some(true) {
                let _ = worker.terminate();
            } else {
                self.english.put(key.clone(), worker);
            }
            return ServeOutcome::Ok(json);
        }
        let msg = reply["error"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let err = worker.terminate();
        ServeOutcome::Error(match msg {
            Some(m) => CmdError::CantRun(m),
            None => cant_run_msg(&err),
        })
    }

    /// Run a Lean file check (no `main`) through a warm `in-english --serve`
    /// worker when the native binary is already compiled. Returns `None` when
    /// no compiled worker exists or spawning fails before output is emitted so
    /// the caller falls back to `lean`.
    pub(super) fn try_lean_check(
        &self,
        id: u32,
        file: &Path,
        shown: &str,
        budget: &mut Budget,
    ) -> Option<CmdResult<Option<i32>>> {
        let folder = file.parent().unwrap_or(Path::new("/"));
        let lean_prog = find_program("lean", self.search_path())?;
        let toolchain = lean_toolchain(folder);
        let prefix = self
            .lean_prefix(id, &lean_prog, folder, toolchain.as_deref())
            .ok()?;
        let compiled = self.compiled_dir(&prefix);
        let program = compiled.join("in-english");
        if !program.is_file() {
            return None;
        }
        let root = lake_root(folder);
        let work = self.work_dir(folder);
        let key = WorkerKey {
            compiled,
            lake_root: root.clone(),
            header_hash: header_key(file),
        };
        let mut announced = false;
        for attempt in 0..2 {
            if self.is_stopped(id) {
                return Some(Ok(None));
            }
            let reused = attempt == 0;
            if reused && !self.english.has_idle(&key) {
                self.join_warmup(id, &key);
                if self.is_stopped(id) {
                    return Some(Ok(None));
                }
            }
            let (worker, was_reused) = if reused && let Some(w) = self.english.take(&key) {
                (w, true)
            } else {
                match self.spawn_english_worker(
                    &program,
                    &prefix,
                    &key,
                    folder,
                    &work,
                    toolchain.as_deref(),
                ) {
                    Ok(w) => (w, false),
                    Err(e) => return if announced { Some(Err(e)) } else { None },
                }
            };
            if !announced {
                budget.send(RunOutput::Command {
                    line: shown.to_owned(),
                });
                announced = true;
            }
            match self.query_english_check(id, worker, file, &work, &key, budget) {
                CheckServeOutcome::Ran(code) => return Some(Ok(code)),
                CheckServeOutcome::Reload if attempt == 0 => continue,
                CheckServeOutcome::Error(_) if was_reused && !self.is_stopped(id) => continue,
                CheckServeOutcome::Error(_) if self.is_stopped(id) => return Some(Ok(None)),
                CheckServeOutcome::Reload => {
                    return Some(Err(CmdError::CantRun(
                        "Lean stopped before it had read the file.".into(),
                    )));
                }
                CheckServeOutcome::Error(e) => return Some(Err(e)),
            }
        }
        None
    }

    fn query_english_check(
        &self,
        id: u32,
        mut worker: Worker,
        file: &Path,
        work: &Path,
        key: &WorkerKey,
        budget: &mut Budget,
    ) -> CheckServeOutcome {
        let pid = worker.pid;
        self.live.lock().insert(id, pid);
        if self.is_stopped(id) {
            self.live.lock().remove(&id);
            let _ = worker.terminate();
            return CheckServeOutcome::Error(CmdError::CantRun("Stopped".into()));
        }
        let mut started = false;
        let payload = worker.ask(
            &serde_json::json!({ "check": file.to_string_lossy(), "cwd": work.to_string_lossy() }),
            &mut |text| {
                started = true;
                budget.text(false, text);
            },
        );
        self.live.lock().remove(&id);

        if self.is_stopped(id) {
            let _ = worker.terminate();
            return CheckServeOutcome::Error(CmdError::CantRun("Stopped".into()));
        }
        let Some(payload) = payload else {
            let (code, err) = worker.end();
            if !started {
                return CheckServeOutcome::Error(cant_run_msg(&err));
            }
            // The file ended Lean, as it would have `lean`.
            if !err.is_empty() {
                budget.text(true, format!("{err}\n"));
            }
            return CheckServeOutcome::Ran(code);
        };
        let reply: serde_json::Value = serde_json::from_str(&payload).unwrap_or_default();
        if reply["reload"].as_bool() == Some(true) {
            let _ = worker.terminate();
            return CheckServeOutcome::Reload;
        }
        if reply["ok"].as_bool() == Some(true)
            && let Some(code) = reply["code"].as_i64().and_then(|c| i32::try_from(c).ok())
        {
            if reply["exit"].as_bool() == Some(true) {
                let _ = worker.terminate();
            } else {
                self.english.put(key.clone(), worker);
            }
            return CheckServeOutcome::Ran(Some(code));
        }
        let msg = reply["error"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let err = worker.terminate();
        let msg = msg.unwrap_or(err);
        if started {
            budget.text(true, format!("{msg}\n"));
            return CheckServeOutcome::Ran(Some(1));
        }
        CheckServeOutcome::Error(cant_run_msg(&msg))
    }

    /// Run `step`, which writes `made`; gives what it printed, as the error
    /// if it failed.
    fn lean_step(&self, id: u32, step: &Step, made: Option<&Path>) -> CmdResult<String> {
        let printed = std::cell::RefCell::new(String::new());
        let out = |o: RunOutput| {
            if let RunOutput::Stdout { text } | RunOutput::Stderr { text } = o {
                printed.borrow_mut().push_str(&text);
            }
        };
        let code = if self.is_stopped(id) {
            None
        } else {
            self.step(id, step, &mut Budget::new(&out))?
        };
        if code == Some(0) && made.is_none_or(Path::is_file) {
            return Ok(printed.into_inner());
        }
        if self.is_stopped(id) {
            return Err(CmdError::CantRun("Stopped".into()));
        }
        Err(cant_run_msg(&printed.into_inner()))
    }
}

fn cant_run_msg(printed: &str) -> CmdError {
    CmdError::CantRun(if printed.trim().is_empty() {
        "Lean stopped before it had read the file.".into()
    } else {
        printed.trim().to_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// None without a Lean that runs: elan's `lean` stays when its toolchain is gone.
    fn runs(dir: &Path) -> Option<Runs> {
        let runs = Runs::new(&dir.join("cache"), None);
        let lean = find_program("lean", runs.search_path())?;
        let version = std::process::Command::new(lean).arg("--version").output();
        version.ok()?.status.success().then_some(runs)
    }

    fn read(runs: &Runs, dir: &Path, source: &str) -> Value {
        let file = dir.join("Some file.lean");
        std::fs::write(&file, source).unwrap();
        let json = runs.lean_in_english(1, &file).unwrap();
        serde_json::from_str(&json).unwrap()
    }

    #[test]
    fn header_key_ignores_body_and_comments_and_detects_import_changes() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("A.lean");
        std::fs::write(
            &f,
            "-- comment\n/- nested /- c -/ -/\nimport Lean\ntheorem a : 1 = 1 := rfl\n",
        )
        .unwrap();
        let h1 = header_key(&f);
        std::fs::write(&f, "import Lean\ntheorem b : 2 = 2 := rfl\n").unwrap();
        let h2 = header_key(&f);
        assert_eq!(h1, h2);
        std::fs::write(&f, "import Init\ntheorem b : 2 = 2 := rfl\n").unwrap();
        let h3 = header_key(&f);
        assert_ne!(h1, h3);
    }

    /// `examples.lean` has a proof for each wording; `examples.md` is what
    /// each should say. After a change that's meant, check the new text
    /// against the proofs, then write it with `UPDATE_ENGLISH=1`.
    #[test]
    fn examples_read_as_written_down() {
        reads_as("examples", include_str!("../lean/examples.lean"));
    }

    /// The same for Mathlib's matrices, casts, linear maps and lemmas.
    #[test]
    fn mathlib_proofs_read_as_written_down() {
        reads_as("mathlib", include_str!("../lean/mathlib.lean"));
    }

    fn reads_as(name: &str, source: &str) {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let read = read(&runs, dir.path(), source);
        // A Lean without Mathlib can't read a file that imports it.
        if name == "mathlib" && read["errors"].to_string().contains("unknown module prefix") {
            return;
        }
        assert_eq!(read["errors"], serde_json::json!([]));
        let text = read["text"].as_str().unwrap();
        let expected = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("src/lean/{name}.md"));
        if std::env::var_os("UPDATE_ENGLISH").is_some() {
            std::fs::write(&expected, text).unwrap();
        }
        assert_eq!(text, std::fs::read_to_string(expected).unwrap());
    }

    #[test]
    fn a_translation_is_saved_until_its_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let file = dir.path().join("Some file.lean");
        assert_eq!(runs.saved_lean_english(&file), None);
        let text = read(&runs, dir.path(), "theorem one : 1 = 1 := rfl\n");
        // Still there after a relaunch, and nothing is put beside the file.
        let again = Runs::new(&dir.path().join("cache"), None);
        let saved = again.saved_lean_english(&file).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&saved).unwrap(), text);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        std::fs::write(&file, "theorem two : 2 = 2 := rfl\n").unwrap();
        assert_eq!(again.saved_lean_english(&file), None);

        // Changing a direct local import `.olean` invalidates the cached version.
        let imported = dir.path().join("UsesHelper.lean");
        std::fs::write(&imported, "import Helper\ntheorem a : 1 = 1 := rfl\n").unwrap();
        let olean = dir.path().join("Helper.olean");
        std::fs::write(&olean, b"v1").unwrap();
        let v1 = english_version(&imported).unwrap();
        std::fs::write(&olean, b"v2-longer").unwrap();
        let v2 = english_version(&imported).unwrap();
        assert_ne!(v1, v2);
    }

    #[test]
    fn housekeeping_after_launch_leaves_a_build_in_progress() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("run/1-0");
        std::fs::create_dir_all(&old).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let runs = Runs::new_deferred(dir.path(), None);
        let live = dir.path().join("run/1-1");
        std::fs::create_dir_all(&live).unwrap();
        runs.housekeeping();
        assert!(!old.exists() && live.exists());
    }

    #[test]
    fn a_file_that_does_not_check_gives_its_errors_and_no_text() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let source =
            "theorem fine : 1 = 1 := rfl\ntheorem bad (n : Nat) : n = n + 1 := by\n  omega\n";
        let wrong = read(&runs, dir.path(), source);
        assert_eq!(wrong["errors"][0]["line"], 3);
        assert_eq!(wrong["text"], "");

        // Incremental reuse on the persistent worker after fixing the error
        // keeps earlier error-free theorems in the translation.
        let fine = read(
            &runs,
            dir.path(),
            "theorem fine : 1 = 1 := rfl\ntheorem fixed (n : Nat) : n + 0 = n := rfl\n",
        );
        assert_eq!(fine["errors"], serde_json::json!([]));
        let fine_text = fine["text"].as_str().unwrap();
        assert!(fine_text.contains("**fine**") && fine_text.contains("**fixed**"));

        // Corrupting the compiled binary (simulating an in-place Lean upgrade)
        // triggers a recompile and succeeds.
        runs.stop_all();
        let kept = dir.path().join("cache/lean");
        let kept = std::fs::read_dir(kept).unwrap().next().unwrap().unwrap();
        // Renamed into place, as an upgrade is: Linux won't have a program
        // written over for ~15 ms after the last worker running it was killed.
        let (program, old) = (kept.path().join("in-english"), dir.path().join("old"));
        std::fs::write(&old, "old").unwrap();
        let mode = std::fs::metadata(&program).unwrap().permissions();
        std::fs::set_permissions(&old, mode).unwrap();
        std::fs::rename(&old, &program).unwrap();
        let fine2 = read(&runs, dir.path(), "theorem fine : 1 = 1 := rfl\n");
        assert!(fine2["text"].as_str().unwrap().contains("**fine**"));
    }

    #[test]
    fn persistent_worker_handles_incremental_edits_and_import_changes() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let base = "theorem one : 1 = 1 := rfl\n";
        let r1 = read(&runs, dir.path(), base);
        assert_eq!(r1["errors"], serde_json::json!([]));
        assert!(r1["text"].as_str().unwrap().contains("**one**"));

        // Append a second theorem: reuses warm worker and first command snapshot.
        let r2 = read(
            &runs,
            dir.path(),
            "theorem one : 1 = 1 := rfl\ntheorem two : 2 = 2 := rfl\n",
        );
        assert_eq!(r2["errors"], serde_json::json!([]));
        let t2 = r2["text"].as_str().unwrap();
        assert!(t2.contains("**one**") && t2.contains("**two**"));

        // Change header imports: routes cleanly to a fresh worker.
        let r3 = read(
            &runs,
            dir.path(),
            "import Init.Data.Nat.Basic\ntheorem three (n : Nat) : n + 0 = n := rfl\n",
        );
        assert_eq!(r3["errors"], serde_json::json!([]));
        assert!(r3["text"].as_str().unwrap().contains("**three**"));

        // Bad import returns header error cleanly without poisoning future reads.
        let bad = read(&runs, dir.path(), "import DoesNotExistAtAll12345\n");
        assert!(!bad["errors"].as_array().unwrap().is_empty());
        assert_eq!(bad["text"], "");

        let recovered = read(&runs, dir.path(), base);
        assert_eq!(recovered["errors"], serde_json::json!([]));
        assert!(recovered["text"].as_str().unwrap().contains("**one**"));

        // `prepare` warms a worker for the file's header so the next read reuses it.
        runs.stop_all();
        let warmed_file = dir.path().join("Warmed.lean");
        std::fs::write(&warmed_file, "theorem warmed : 3 = 3 := rfl\n").unwrap();
        runs.prepare(&warmed_file);
        let got: Value =
            serde_json::from_str(&runs.lean_in_english(2, &warmed_file).unwrap()).unwrap();
        assert_eq!(got["errors"], serde_json::json!([]));
        assert!(got["text"].as_str().unwrap().contains("**warmed**"));
    }

    #[test]
    fn an_update_compiles_it_ahead_for_the_lean_last_used() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let lean = find_program("lean", runs.search_path()).unwrap();
        let prefix = runs.lean_prefix(1, &lean, dir.path(), None).unwrap();
        let compiled = runs.compiled_dir(&prefix);

        // No Lean file opened yet, or that Lean is gone: nothing is compiled.
        runs.compile_english_ahead();
        assert!(!runs.last_prefix_file().exists());
        std::fs::create_dir_all(dir.path().join("cache")).unwrap();
        std::fs::write(runs.last_prefix_file(), "/no/such/lean").unwrap();
        runs.compile_english_ahead();
        assert!(!compiled.exists());

        std::fs::write(runs.last_prefix_file(), prefix.to_str().unwrap()).unwrap();
        runs.compile_english_ahead();
        let program = compiled.join("in-english");
        let built = file_stamp(&program).unwrap();
        // Only compiled: no worker holds memory.
        assert!(runs.english.idle.lock().workers.is_empty());

        // A file uses what was compiled, and its Lean is remembered.
        std::fs::remove_file(runs.last_prefix_file()).unwrap();
        let text = read(&runs, dir.path(), "theorem one : 1 = 1 := rfl\n");
        assert!(text["text"].as_str().unwrap().contains("**one**"));
        assert_eq!(file_stamp(&program), Some(built));
        let last = std::fs::read_to_string(runs.last_prefix_file()).unwrap();
        assert_eq!(Path::new(&last), prefix);
    }

    #[test]
    fn an_idle_worker_stops_by_itself() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let ttl = Duration::from_millis(1500);
        runs.english.idle.lock().ttl = ttl;
        let count = || runs.english.idle.lock().workers.len();
        let pid = || {
            runs.english
                .idle
                .lock()
                .workers
                .values()
                .next()
                .unwrap()
                .pid
        };
        // SAFETY: signal 0 only asks whether the process is there.
        let runs_still = |pid| unsafe { libc::kill(pid, 0) } == 0;
        // A second time round: the thread that stops them starts again.
        for text in ["theorem a : 1 = 1 := rfl\n", "theorem b : 1 = 1 := rfl\n"] {
            read(&runs, dir.path(), text);
            let first = pid();
            // Used again, it is kept for as long again.
            std::thread::sleep(ttl * 2 / 3);
            read(&runs, dir.path(), text);
            std::thread::sleep(ttl * 2 / 3);
            assert_eq!((count(), pid()), (1, first));
            let started = Instant::now();
            while (count() > 0 || runs_still(first)) && started.elapsed() < Duration::from_secs(10)
            {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert_eq!(count(), 0);
            assert!(!runs_still(first));
        }
    }

    #[test]
    fn warm_worker_check_handles_eval_warnings_incremental_edits_and_errors() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let vault = dir.path().join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let file = vault.join("Check.lean");
        let run_check = |id: u32, src: &str| {
            std::fs::write(&file, src).unwrap();
            let stdout = Mutex::new(String::new());
            let stderr = Mutex::new(String::new());
            let exit = runs
                .run_vault_file(id, &file, &vault, &|o| match o {
                    RunOutput::Stdout { text } => stdout.lock().push_str(&text),
                    RunOutput::Stderr { text } => stderr.lock().push_str(&text),
                    RunOutput::Command { .. } | RunOutput::Media { .. } | RunOutput::Truncated => {}
                })
                .unwrap();
            (exit.code, stdout.into_inner(), stderr.into_inner())
        };

        // Compile and warm the worker via `prepare`.
        let base = "theorem ok_thm (x : Nat) : x + 0 = x := by omega\n";
        std::fs::write(&file, base).unwrap();
        runs.prepare(&file);

        // `#eval` + warning matches CLI output and exits 0.
        let s1 = format!("{base}theorem warn_thm (unused : Nat) : 1 = 1 := rfl\n#eval 6 * 7\n");
        let (c1, out1, err1) = run_check(1, &s1);
        assert_eq!(c1, Some(0), "stdout={out1} stderr={err1}");
        assert!(out1.contains("42"), "{out1}");
        assert!(
            out1.contains("unused") && out1.contains("warning"),
            "{out1}"
        );

        // Incremental edit at the tail still re-runs impure `#eval` and catches warnings.
        let s2 = format!("{s1}theorem ok_tail : 2 + 2 = 4 := rfl\n#eval 10 + 1\n");
        let (c2, out2, err2) = run_check(2, &s2);
        assert_eq!(c2, Some(0), "stdout={out2} stderr={err2}");
        assert!(out2.contains("42") && out2.contains("11"), "{out2}");
        assert!(
            out2.contains("unused") && out2.contains("warning"),
            "{out2}"
        );

        // Error exits 1 and reports the error text; fixing it returns to 0.
        let s_err = format!("{base}theorem bad : 1 = 2 := rfl\n");
        let (ce, oute, erre) = run_check(3, &s_err);
        assert_eq!(ce, Some(1), "stdout={oute} stderr={erre}");
        assert!(
            oute.contains("type mismatch") || oute.contains("error"),
            "{oute}"
        );

        let (cf, outf, errf) = run_check(4, base);
        assert_eq!(cf, Some(0), "stdout={outf} stderr={errf}");
        assert!(outf.is_empty(), "{outf}");
    }

    /// Run `file` with `runs`: its exit code and everything it printed.
    fn check(runs: &Runs, vault: &Path, file: &Path) -> (Option<i32>, String) {
        let printed = Mutex::new(String::new());
        let exit = runs
            .run_vault_file(1, file, vault, &|o| {
                if let RunOutput::Stdout { text } | RunOutput::Stderr { text } = o {
                    printed.lock().push_str(&text);
                }
            })
            .unwrap();
        (exit.code, printed.into_inner())
    }

    #[test]
    fn a_warm_worker_runs_files_as_lean_does() {
        let dir = tempfile::tempdir().unwrap();
        let Some(runs) = runs(dir.path()) else { return };
        let vault = dir.path().join("vault");
        let write = |name: &str, text: &str| {
            let file = vault.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, text).unwrap();
            file
        };

        // Files in two folders share a worker; each runs in its own folder.
        let own = "#eval do IO.println (← IO.FS.readFile \"data.txt\")\n";
        let files = ["a", "b"].map(|folder| {
            let file = write(&format!("{folder}/x.lean"), own);
            std::fs::write(
                runs.work_dir(file.parent().unwrap()).join("data.txt"),
                format!("from {folder}"),
            )
            .unwrap();
            file
        });
        runs.prepare(&files[0]);
        assert!(check(&runs, &vault, &files[0]).1.contains("from a"));
        assert!(check(&runs, &vault, &files[1]).1.contains("from b"));
        assert_eq!(runs.english.idle.lock().workers.len(), 1);

        // Whatever runs code runs each time.
        let clock = write(
            "clock.lean",
            "open Nat in\n#eval IO.monoNanosNow\nmacro \"now!\" : command => `(#eval IO.monoNanosNow)\nnow!\n",
        );
        let first = check(&runs, &vault, &clock).1;
        let second = check(&runs, &vault, &clock).1;
        assert_eq!(first.lines().count(), 2, "{first}");
        for (a, b) in first.lines().zip(second.lines()) {
            assert_ne!(a, b);
        }

        // What doesn't parse is an error.
        let wrong = write("wrong.lean", "theorem a : 1 = 1 := rfl\ndef := 3\n");
        let (code, text) = check(&runs, &vault, &wrong);
        assert_eq!(code, Some(1), "{text}");
        assert!(text.contains("unexpected token"), "{text}");
        let read = runs.lean_in_english(1, &wrong).unwrap();
        assert!(read.contains("unexpected token"), "{read}");

        // One that ends Lean isn't run again, and its output stays.
        let ends = write(
            "ends.lean",
            "#eval do\n  let h ← IO.FS.Handle.mk \"log.txt\" .append\n  h.putStrLn \"ran\"\n#eval \"before\"\n#eval (IO.Process.exit 3 : IO Unit)\n",
        );
        let log = runs.work_dir(&vault).join("log.txt");
        let (code, text) = check(&runs, &vault, &ends);
        assert_eq!(code, Some(3), "{text}");
        assert!(text.contains("before"), "{text}");
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "ran\n");
        runs.prepare(&ends);
        assert!(runs.lean_in_english(1, &ends).is_err());
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "ran\nran\n");

        // Output shows while the file runs, and stopping it keeps that.
        let endless = write("endless.lean", "#eval \"early\"\n#eval IO.sleep 60000\n");
        let printed = Mutex::new(String::new());
        let started = Instant::now();
        let exit = runs
            .run_vault_file(7, &endless, &vault, &|o| {
                if let RunOutput::Stdout { text } = o {
                    printed.lock().push_str(&text);
                    runs.stop(7);
                }
            })
            .unwrap();
        assert!(exit.stopped && started.elapsed() < Duration::from_secs(30));
        assert!(printed.into_inner().contains("early"));
    }
}
