//! Copilot: runs an agent program that speaks the Agent Client Protocol
//! (`opencode acp`, `gemini --acp`, …) in the vault folder, and pipes its
//! stdio to the UI a line (one JSON-RPC message) at a time, a burst of lines
//! together. The protocol itself lives in the UI; this is only the process.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};
use tokio::sync::oneshot;

use crate::acp::{self, AcpRpcError, AgentEvent};
#[cfg(unix)]
use crate::processes::{children, program_path};
use crate::run::{find_program, kill_group};
use crate::stderr::stderr_tail;
use orchid_api::error::{CmdError, CmdResult};

/// A batch of lines is sent once it is this long, even mid-burst.
const BATCH_MAX: usize = 256 * 1024;

/// Files an agent may have open at once. An app gets 256, too few for Codex
/// (the shell's `codex` raises it to this too).
#[cfg(unix)]
const OPEN_FILES: libc::rlim_t = 10240;

/// How long output is still read after the agent exits, before what it
/// started (which may hold its output open) is ended. As Run file's.
const EXIT_DRAIN: Duration = Duration::from_millis(250);

/// How an agent ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AgentExit {
    /// Exit code; null if it was killed by a signal (Stop, New chat).
    pub code: Option<i32>,
    /// The end of what it printed to stderr (its own error messages).
    pub stderr: String,
    /// Whether Orchid stopped it.
    pub stopped: bool,
}

/// What to start: a program (a name looked up on the PATH, or a path), its
/// arguments, and extra environment.
pub struct Spawn<'a> {
    pub program: &'a str,
    pub args: &'a [String],
    pub env: &'a [(String, String)],
    pub cwd: &'a Path,
}

struct Live {
    pid: i32,
    stdin: Arc<Mutex<ChildStdin>>,
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, AcpRpcError>>>;

/// Agents running, by the UI's agent id.
pub struct Agents {
    live: Mutex<HashMap<u32, Live>>,
    /// Lines sent before the agent's process exists (the UI says hello as
    /// soon as it asks for the start, and finding the program can take a
    /// while); written to it, in order, once it does.
    queued: Mutex<HashMap<u32, Vec<String>>>,
    stopped: Mutex<HashSet<u32>>,
    /// Agent ids that have already exited, so late `send()` calls fail fast
    /// instead of leaking into `queued`.
    ended: Mutex<HashSet<u32>>,
    next_rpc_id: AtomicU64,
    pending: Mutex<HashMap<u32, PendingMap>>,
}

impl Default for Agents {
    fn default() -> Self {
        Self {
            live: Mutex::default(),
            queued: Mutex::default(),
            stopped: Mutex::default(),
            ended: Mutex::default(),
            next_rpc_id: AtomicU64::new(1),
            pending: Mutex::default(),
        }
    }
}

impl Agents {
    /// Start ACP agent `id`, parsing stdout bursts in Rust into coalesced
    /// `AgentEvent` batches, resolving pending `start_request` waiters, and
    /// replying directly to unsupported incoming requests.
    pub fn run_acp(
        &self,
        id: u32,
        spawn: &Spawn,
        path: &OsStr,
        out: &dyn Fn(Vec<AgentEvent>) -> bool,
    ) -> CmdResult<AgentExit> {
        self.run_lines(id, spawn, path, &|batch| {
            let res = acp::process_acp_lines(batch);
            if !res.events.is_empty() && !out(res.events) {
                return false;
            }
            for reply_line in res.immediate_replies {
                let _ = self.send(id, &reply_line);
            }
            if !res.responses.is_empty() {
                let mut pending = self.pending.lock();
                if let Some(map) = pending.get_mut(&id) {
                    for (rpc_id, outcome) in res.responses {
                        if let Some(tx) = map.remove(&rpc_id) {
                            let _ = tx.send(outcome);
                        }
                    }
                }
            }
            true
        })
    }

    /// Run agent `id` to its end, handing its stdout to `on_batch` in bursts of lines.
    fn run_lines(
        &self,
        id: u32,
        spawn: &Spawn,
        path: &OsStr,
        on_batch: &dyn Fn(&[String]) -> bool,
    ) -> CmdResult<AgentExit> {
        self.ended.lock().remove(&id);
        let exit = self.run_process(id, spawn, path, on_batch);
        // What it was sent but never got (it couldn't start).
        if !self.live.lock().contains_key(&id) {
            self.ended.lock().insert(id);
            self.queued.lock().remove(&id);
            self.fail_pending(id, "The agent stopped");
        }
        exit
    }

    fn run_process(
        &self,
        id: u32,
        spawn: &Spawn,
        path: &OsStr,
        on_batch: &dyn Fn(&[String]) -> bool,
    ) -> CmdResult<AgentExit> {
        self.stopped.lock().remove(&id);
        let program = find_program(spawn.program, path).ok_or_else(|| {
            CmdError::CantRun(format!(
                "{} isn't installed (looked in your shell's PATH).",
                spawn.program
            ))
        })?;
        let mut command = Command::new(&program);
        command
            .args(spawn.args)
            .envs(spawn.env.iter().map(|(k, v)| (k, v)))
            .env("PATH", path)
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .current_dir(spawn.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Its own process group, so stopping it also ends what it started.
        crate::run::isolate_process_group(&mut command);
        #[cfg(unix)]
        // SAFETY: getrlimit and setrlimit are async-signal-safe and touch
        // only the child's own limits.
        unsafe {
            command.pre_exec(|| {
                raise_open_files();
                Ok(())
            });
        }
        let mut child = command
            .spawn()
            .map_err(|e| CmdError::CantRun(format!("{}: {e}", spawn.program)))?;
        let pid = i32::try_from(child.id()).unwrap_or(0);
        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        let stdin = Arc::new(Mutex::new(stdin));
        let (stale, queued, mut writing) = {
            // Under the lock `send` takes, so nothing it sends is queued after
            // this; and holding stdin before letting go, so nothing it sends
            // overtakes what was queued.
            let mut live = self.live.lock();
            let queued = self.queued.lock().remove(&id).unwrap_or_default();
            let writing = stdin.lock();
            let stale = live.insert(
                id,
                Live {
                    pid,
                    stdin: stdin.clone(),
                },
            );
            (stale, queued, writing)
        };
        // An agent of a page that reloaded had this id: it is no one's now.
        if let Some(stale) = stale {
            kill_group(stale.pid);
        }
        // A stop that came just before the process existed: then the queued
        // lines just fail to write.
        if self.stopped.lock().contains(&id) {
            kill_group(pid);
        }
        // Not under `live`: an agent that doesn't read them yet mustn't hold
        // up a stop.
        for line in queued {
            let _ = write_line(&mut *writing, &line);
        }
        drop(writing);
        let reaped = Arc::new(Mutex::new(false));
        watch_exit(pid, reaped.clone());
        let tail = std::thread::spawn(move || stderr_tail(stderr));
        let mut reader = BufReader::with_capacity(64 * 1024, stdout);
        let mut line = String::new();
        let mut batch: Vec<String> = Vec::new();
        let mut batch_bytes = 0usize;
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let line = line.trim_end_matches(['\n', '\r']);
            if !line.trim().is_empty() {
                batch_bytes += line.len() + 1;
                batch.push(line.to_owned());
            }
            // Send once no other whole line is waiting.
            let more = reader.buffer().contains(&b'\n');
            if !batch.is_empty() && (!more || batch_bytes >= BATCH_MAX) {
                let keep_going = on_batch(&batch);
                batch.clear();
                batch_bytes = 0;
                if !keep_going {
                    // Nobody is listening (the window reloaded): end it.
                    kill_group(pid);
                    break;
                }
            }
        }
        if !batch.is_empty() {
            let _ = on_batch(&batch);
        }
        // Once reaped its id may be reused: the watcher mustn't kill it then.
        *reaped.lock() = true;
        let status = child.wait().map_err(|e| CmdError::Io(e.to_string()))?;
        {
            // Unless a new agent took the id meanwhile.
            let mut live = self.live.lock();
            if live.get(&id).is_some_and(|l| l.pid == pid) {
                live.remove(&id);
            }
        }
        Ok(AgentExit {
            code: status.code(),
            stderr: tail.join().unwrap_or_default(),
            stopped: self.stopped.lock().remove(&id),
        })
    }

    /// Write one line (a JSON-RPC message) to agent `id`; kept until its
    /// process exists if it doesn't yet.
    pub fn send(&self, id: u32, line: &str) -> CmdResult<()> {
        let stdin = {
            let live = self.live.lock();
            let Some(l) = live.get(&id) else {
                if self.stopped.lock().contains(&id) || self.ended.lock().contains(&id) {
                    return Err(CmdError::Io("agent has exited".into()));
                }
                self.queued
                    .lock()
                    .entry(id)
                    .or_default()
                    .push(line.to_string());
                return Ok(());
            };
            l.stdin.clone()
        };
        let mut stdin = stdin.lock();
        write_line(&mut *stdin, line).map_err(|e| CmdError::Io(e.to_string()))
    }

    /// Send a JSON-RPC request to agent `id` and return its allocated RPC id
    /// plus a oneshot receiver for its result or JSON-RPC error.
    pub fn start_request(
        &self,
        id: u32,
        method: &str,
        params: Value,
    ) -> CmdResult<(u64, oneshot::Receiver<Result<Value, AcpRpcError>>)> {
        if self.stopped.lock().contains(&id) || self.ended.lock().contains(&id) {
            return Err(CmdError::Io("agent has exited".into()));
        }
        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .entry(id)
            .or_default()
            .insert(rpc_id, tx);
        if self.stopped.lock().contains(&id) || self.ended.lock().contains(&id) {
            self.cancel_pending(id, rpc_id);
            return Err(CmdError::Io("agent has exited".into()));
        }
        let line = acp::format_request(rpc_id, method, params);
        if let Err(e) = self.send(id, &line) {
            self.cancel_pending(id, rpc_id);
            return Err(e);
        }
        Ok((rpc_id, rx))
    }

    /// Remove a pending RPC waiter if the caller's request future was dropped.
    pub fn cancel_pending(&self, id: u32, rpc_id: u64) {
        let mut pending = self.pending.lock();
        if let Some(map) = pending.get_mut(&id) {
            map.remove(&rpc_id);
            if map.is_empty() {
                pending.remove(&id);
            }
        }
    }

    /// Send a JSON-RPC notification to agent `id`.
    pub fn notify(&self, id: u32, method: &str, params: Value) -> CmdResult<()> {
        self.send(id, &acp::format_notification(method, params))
    }

    /// Send a JSON-RPC response (result or error) to an incoming agent request.
    pub fn reply(
        &self,
        id: u32,
        req_id: Value,
        result: Option<Value>,
        error: Option<AcpRpcError>,
    ) -> CmdResult<()> {
        self.send(id, &acp::format_reply(req_id, result, error))
    }

    fn fail_pending(&self, id: u32, reason: &str) {
        if let Some(map) = self.pending.lock().remove(&id) {
            for (_, tx) in map {
                let _ = tx.send(Err(AcpRpcError::closed(reason)));
            }
        }
    }

    /// Stop agent `id` and everything it started.
    pub fn stop(&self, id: u32) {
        self.stopped.lock().insert(id);
        if let Some(live) = self.live.lock().get(&id) {
            kill_group(live.pid);
        }
        self.fail_pending(id, "The agent was stopped");
    }

    /// Whether agent `id` runs with nothing it started but its own helpers and
    /// Orchid's tools: a command it left running would end with it.
    pub fn idle(&self, id: u32) -> bool {
        let pid = self.live.lock().get(&id).map(|l| l.pid);
        pid.is_some_and(only_helpers)
    }

    /// Stop every agent (the page reloaded, or Orchid is quitting), and drop
    /// lines sent to any not yet started: no page is waiting for them now.
    pub fn stop_all(&self) {
        self.queued.lock().clear();
        self.ended.lock().clear();
        let ids: Vec<u32> = self.live.lock().keys().copied().collect();
        for id in ids {
            self.stop(id);
        }
        let pending_ids: Vec<u32> = self.pending.lock().keys().copied().collect();
        for id in pending_ids {
            self.fail_pending(id, "The agent was stopped");
        }
    }
}

/// What runs an agent that is a script: anything else may be run by it too.
#[cfg(unix)]
const RUNTIMES: [&str; 4] = ["node", "bun", "deno", "python"];

/// Whether all that `agent` started, and what those started, is Orchid or a
/// program with the agent's own name in its path (`opencode serve`,
/// `opencode-pty/…`).
#[cfg(unix)]
fn only_helpers(agent: i32) -> bool {
    let Some(name) = program_path(agent).and_then(|p| Some(p.file_stem()?.to_owned())) else {
        return false;
    };
    let name = name.to_string_lossy().into_owned();
    let script = RUNTIMES.iter().any(|r| name.starts_with(r));
    let own = |path: &Path| {
        !script
            && path
                .iter()
                .any(|part| part.to_string_lossy().starts_with(&name))
    };
    let orchid = std::env::current_exe().ok();
    let mut look = vec![agent];
    while let Some(pid) = look.pop() {
        let Some(started) = children(pid) else {
            return false;
        };
        for child in started {
            // (None: it has just ended.)
            let Some(path) = program_path(child) else {
                continue;
            };
            if orchid.as_ref() != Some(&path) && !own(&path) {
                return false;
            }
            look.push(child);
        }
    }
    true
}

#[cfg(not(unix))]
fn only_helpers(_agent: i32) -> bool {
    false
}

fn split_diff_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

/// Compute the exact `FileDiff` JSON structure expected by `transcript.ts`
/// (`{ path, hunks, added, removed }`) off the WebView main thread.
pub(crate) fn precompute_file_diff(path: &str, before: &str, after: &str) -> Value {
    let old_lines = split_diff_lines(before);
    let new_lines = split_diff_lines(after);
    let diff = TextDiff::from_slices(&old_lines, &new_lines);

    let mut lines: Vec<(&'static str, &str)> = Vec::new();
    let mut added = 0usize;
    let mut removed = 0usize;
    for change in diff.iter_all_changes() {
        let op = match change.tag() {
            ChangeTag::Equal => " ",
            ChangeTag::Insert => {
                added += 1;
                "+"
            }
            ChangeTag::Delete => {
                removed += 1;
                "-"
            }
        };
        lines.push((op, change.value()));
    }

    const CONTEXT: usize = 2;
    let mut near = vec![false; lines.len()];
    for (i, (op, _)) in lines.iter().enumerate() {
        if *op != " " {
            let lo = i.saturating_sub(CONTEXT);
            let hi = (i + CONTEXT + 1).min(lines.len());
            for flag in &mut near[lo..hi] {
                *flag = true;
            }
        }
    }

    let mut hunks: Vec<Value> = Vec::new();
    let mut run: Vec<Value> = Vec::new();
    let mut skipped = 0usize;
    for (i, (op, text)) in lines.iter().enumerate() {
        if near[i] {
            if skipped > 0 {
                hunks.push(json!({ "skipped": skipped }));
                skipped = 0;
            }
            run.push(json!({ "op": op, "text": text }));
        } else {
            if !run.is_empty() {
                hunks.push(Value::Array(std::mem::take(&mut run)));
            }
            skipped += 1;
        }
    }
    if !run.is_empty() {
        hunks.push(Value::Array(run));
    }
    if skipped > 0 {
        hunks.push(json!({ "skipped": skipped }));
    }

    json!({
        "path": path,
        "hunks": hunks,
        "added": added,
        "removed": removed,
    })
}

/// Once process `pid` (an agent, leading its own process group) exits, end
/// what it started after `EXIT_DRAIN`: something in the background may hold
/// its output open, and its end is only seen at the end of its output.
/// Unless `reaped` is set first.
#[cfg(unix)]
fn watch_exit(pid: i32, reaped: Arc<Mutex<bool>>) {
    let Ok(id) = libc::id_t::try_from(pid) else {
        return;
    };
    std::thread::spawn(move || {
        // SAFETY: siginfo_t is plain data, so all zeroes is a valid value.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // WNOWAIT leaves it a zombie, so its id (and its group's) isn't
        // reused until `run_process` reaps it.
        let waited = loop {
            // SAFETY: `info` is a siginfo_t for waitid to write to.
            let r = unsafe {
                libc::waitid(
                    libc::P_PID,
                    id,
                    &raw mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if r == 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                break r == 0;
            }
        };
        if !waited {
            return; // already reaped: its output ended
        }
        std::thread::sleep(EXIT_DRAIN);
        let reaped = reaped.lock();
        if !*reaped {
            kill_group(pid);
        }
    });
}

#[cfg(not(unix))]
fn watch_exit(_pid: i32, _reaped: Arc<Mutex<bool>>) {}

/// Raise this process's open-file limit to `OPEN_FILES`, as far as its hard
/// limit allows; never lowers it.
#[cfg(unix)]
fn raise_open_files() {
    // SAFETY: rlimit is plain data, written by getrlimit before it's read.
    let mut limit: libc::rlimit = unsafe { std::mem::zeroed() };
    // SAFETY: `limit` is an rlimit for getrlimit to write to.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) } != 0
        || limit.rlim_cur >= OPEN_FILES
    {
        return;
    }
    limit.rlim_cur = OPEN_FILES.min(limit.rlim_max);
    // SAFETY: `limit` is a valid rlimit.
    unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit) };
}

fn write_line(to: &mut impl Write, line: &str) -> std::io::Result<()> {
    to.write_all(line.as_bytes())?;
    to.write_all(b"\n")?;
    to.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn system_path() -> std::ffi::OsString {
        "/usr/bin:/bin".into()
    }

    fn start(
        agents: &Arc<Agents>,
        program: &str,
        args: &[&str],
    ) -> (
        mpsc::Receiver<String>,
        std::thread::JoinHandle<CmdResult<AgentExit>>,
    ) {
        let (tx, rx) = mpsc::channel();
        let agents = agents.clone();
        let program = program.to_string();
        let args: Vec<String> = args.iter().map(|a| (*a).to_string()).collect();
        let handle = std::thread::spawn(move || {
            let dir = std::env::temp_dir();
            let spawn = Spawn {
                program: &program,
                args: &args,
                env: &[],
                cwd: &dir,
            };
            agents.run_lines(1, &spawn, &system_path(), &|batch| {
                tx.send(batch.join("\n")).is_ok()
            })
        });
        (rx, handle)
    }

    fn wait_live(agents: &Agents) {
        for _ in 0..4000 {
            if agents.live.lock().contains_key(&1) {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("agent never started");
    }

    #[cfg(unix)]
    #[test]
    fn idle_until_it_leaves_a_command_running() {
        let agents = Arc::new(Agents::default());
        assert!(!agents.idle(1));
        let (rx, handle) = start(
            &agents,
            "bash",
            &["-c", "echo up; read x; sleep 60 & echo left; read x"],
        );
        let heard = || rx.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(heard(), "up");
        assert!(agents.idle(1));
        agents.send(1, "go").unwrap();
        assert_eq!(heard(), "left");
        // (`sleep` is still bash for a moment after it's forked.)
        let left = (0..2000).any(|_| {
            std::thread::sleep(Duration::from_millis(5));
            !agents.idle(1)
        });
        assert!(left);
        agents.stop(1);
        assert!(handle.join().unwrap().unwrap().stopped);
    }

    #[test]
    fn lines_round_trip_and_stop_ends_it() {
        let agents = Arc::new(Agents::default());
        let (rx, handle) = start(&agents, "cat", &[]);
        wait_live(&agents);
        agents.send(1, r#"{"jsonrpc":"2.0","id":1}"#).unwrap();
        agents.send(1, "second").unwrap();
        // In one batch or two, depending on how fast `cat` echoes them.
        let mut lines: Vec<String> = Vec::new();
        while lines.len() < 2 {
            let batch = rx.recv_timeout(Duration::from_secs(30)).unwrap();
            lines.extend(batch.split('\n').map(String::from));
        }
        assert_eq!(lines, [r#"{"jsonrpc":"2.0","id":1}"#, "second"]);
        agents.stop(1);
        let exit = handle.join().unwrap().unwrap();
        assert!(exit.stopped);
        assert_eq!(exit.code, None);
    }

    #[test]
    fn lines_sent_before_it_starts_arrive_first_in_order() {
        let agents = Arc::new(Agents::default());
        agents.send(1, "hello").unwrap();
        agents.send(1, "again").unwrap();
        let (rx, handle) = start(&agents, "cat", &[]);
        wait_live(&agents);
        agents.send(1, "after").unwrap();
        let mut lines: Vec<String> = Vec::new();
        while lines.len() < 3 {
            let batch = rx.recv_timeout(Duration::from_secs(30)).unwrap();
            lines.extend(batch.split('\n').map(String::from));
        }
        assert_eq!(lines, ["hello", "again", "after"]);
        agents.stop(1);
        handle.join().unwrap().unwrap();
        // They were sent once: the next start doesn't get them again.
        let (rx, handle) = start(&agents, "cat", &[]);
        wait_live(&agents);
        agents.send(1, "next").unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap(), "next");
        agents.stop(1);
        handle.join().unwrap().unwrap();
    }

    #[test]
    fn a_stop_is_not_held_up_by_queued_lines_the_agent_does_not_read() {
        let agents = Arc::new(Agents::default());
        // More than a pipe holds.
        let line = "x".repeat(1024);
        for _ in 0..256 {
            agents.send(1, &line).unwrap();
        }
        let started = std::time::Instant::now();
        let (_rx, handle) = start(&agents, "sleep", &["30"]);
        wait_live(&agents);
        agents.stop(1);
        assert!(handle.join().unwrap().unwrap().stopped);
        // Not when `sleep` ended by itself, which let the writes fail.
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn an_agent_that_exits_ends_though_what_it_started_holds_its_output() {
        let agents = Arc::new(Agents::default());
        let started = std::time::Instant::now();
        let (rx, handle) = start(&agents, "sh", &["-c", "sleep 30 & echo hi; exit 4"]);
        let exit = handle.join().unwrap().unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(exit.code, Some(4));
        assert!(!exit.stopped);
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), ["hi"]);
    }

    #[test]
    fn stop_all_drops_lines_queued_for_an_agent_that_never_started() {
        let agents = Arc::new(Agents::default());
        agents.send(1, "the old page's").unwrap();
        agents.stop_all();
        let (rx, handle) = start(&agents, "cat", &[]);
        wait_live(&agents);
        agents.send(1, "the new page's").unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(30)).unwrap(),
            "the new page's"
        );
        agents.stop(1);
        handle.join().unwrap().unwrap();
    }

    #[test]
    fn lines_that_come_together_go_together() {
        let agents = Arc::new(Agents::default());
        // `cat` writes the file at once (`printf` may write it in pieces).
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("lines");
        std::fs::write(&file, "a\n\nb\r\nc\n").unwrap();
        let (rx, handle) = start(&agents, "cat", &[file.to_str().unwrap()]);
        handle.join().unwrap().unwrap();
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), ["a\nb\nc"]);
    }

    #[test]
    fn a_reused_id_ends_the_old_agent_and_keeps_the_new() {
        let agents = Arc::new(Agents::default());
        let (_rx1, old) = start(&agents, "cat", &[]);
        wait_live(&agents);
        let old_pid = agents.live.lock()[&1].pid;
        let (rx2, new) = start(&agents, "cat", &[]);
        for _ in 0..4000 {
            if agents.live.lock()[&1].pid != old_pid {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        // The old one is killed and its end leaves the new one in place.
        assert_eq!(old.join().unwrap().unwrap().code, None);
        agents.send(1, "still here").unwrap();
        assert_eq!(
            rx2.recv_timeout(Duration::from_secs(30)).unwrap(),
            "still here"
        );
        agents.stop(1);
        new.join().unwrap().unwrap();
    }

    #[test]
    fn an_agent_may_open_many_files() {
        let agents = Arc::new(Agents::default());
        let (rx, handle) = start(&agents, "sh", &["-c", "ulimit -n"]);
        handle.join().unwrap().unwrap();
        let limit: u64 = rx.recv().unwrap().trim().parse().unwrap();
        assert!(limit >= OPEN_FILES, "{limit}");
    }

    #[test]
    fn exit_keeps_the_end_of_stderr() {
        let agents = Arc::new(Agents::default());
        let (_rx, handle) = start(&agents, "sh", &["-c", "echo 'not logged in' >&2; exit 3"]);
        let exit = handle.join().unwrap().unwrap();
        assert_eq!(exit.code, Some(3));
        assert_eq!(exit.stderr, "not logged in");
        assert!(!exit.stopped);
    }

    #[test]
    fn a_missing_program_says_so() {
        let agents = Arc::new(Agents::default());
        let (_rx, handle) = start(&agents, "no-such-agent-here", &[]);
        let err = handle.join().unwrap().unwrap_err();
        assert!(matches!(err, CmdError::CantRun(m) if m.contains("isn't installed")));
    }

    #[test]
    fn run_acp_resolves_queued_and_live_requests_and_fails_on_stop() {
        let agents = Arc::new(Agents::default());
        let (_rpc_id, queued_rx) = agents
            .start_request(1, "initialize", json!({ "v": 1 }))
            .unwrap();

        let (tx, rx) = mpsc::channel();
        let agents_run = agents.clone();
        let script = r#"while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"ok":true}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}}}\n{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"hang"'*)
      ;;
  esac
done"#;
        let handle = std::thread::spawn(move || {
            let dir = std::env::temp_dir();
            let args = vec!["-c".to_string(), script.to_string()];
            let spawn = Spawn {
                program: "sh",
                args: &args,
                env: &[],
                cwd: &dir,
            };
            agents_run.run_acp(1, &spawn, &system_path(), &|events| tx.send(events).is_ok())
        });

        assert_eq!(
            queued_rx.blocking_recv().unwrap(),
            Ok(json!({ "ok": true }))
        );

        let (_prompt_id, prompt_rx) = agents
            .start_request(1, "session/prompt", json!({ "sessionId": "s1" }))
            .unwrap();
        assert_eq!(
            prompt_rx.blocking_recv().unwrap(),
            Ok(json!({ "stopReason": "end_turn" }))
        );
        // The update event was already sent on `tx` before `prompt_rx` resolved.
        let events = rx.try_recv().unwrap();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            AgentEvent::Update { session_id, update }
                if session_id == "s1" && update.pointer("/content/text") == Some(&json!("Hi"))
        ));

        let (_hang_id, hang_rx) = agents.start_request(1, "hang", json!({})).unwrap();
        agents.stop(1);
        let err = hang_rx.blocking_recv().unwrap().unwrap_err();
        assert_eq!(err.code, acp::CLOSED_ERROR);
        assert!(handle.join().unwrap().unwrap().stopped);
    }
}
