//! One Jupyter kernel process: start it, run cells one at a time, interrupt
//! and end it. The kernel runs in the note's folder in its own process group;
//! its connection file lives in Orchid's cache, never in the vault.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use jupyter_protocol::{
    CompleteRequest, ConnectionInfo, ExecuteRequest, ExecutionState, InputReply, InterruptRequest,
    JupyterMessage, JupyterMessageContent, KernelInfoRequest, ReplyStatus, ShutdownRequest,
    Transport,
};
use jupyter_zmq_client::{
    ClientControlConnection, ClientIoPubConnection, ClientShellConnection, ClientStdinConnection,
    DealerRecvConnection, DealerSendConnection, KernelspecDir, RuntimeError,
    create_client_control_connection, create_client_iopub_connection,
    create_client_shell_connection_with_identity, create_client_stdin_connection_with_identity,
    peek_ports_with_listeners, peer_identity_for_session,
};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use super::kernels::{self, Kernel};
use super::leftovers;
use super::output::{Budget, CellOutput, CellStatus, output_of};
use crate::run::{OUTPUT_LIMIT, kill_group};

/// How long a kernel may take to start and answer (IJulia's first start is slow).
pub const START_LIMIT: Duration = Duration::from_secs(60);
/// What a kernel prints when a port it was given was taken meanwhile.
const PORT_TAKEN: &str = "Address already in use";
/// How long completion waits for the kernel (Jedi's first look into a big
/// package is slow; a later one is quick). A cell run meanwhile waits too.
const COMPLETE_LIMIT: Duration = Duration::from_secs(1);
/// How many times a kernel is started on new ports after that.
const START_TRIES: u32 = 3;
/// The kernel's own stderr kept for a "couldn't start" message.
const STDERR_KEPT: usize = 8 * 1024;
/// Iopub reads failing this many times in a row mean the channel is gone.
const IOPUB_FAILURES: u32 = 50;
/// Shell messages failing to parse this many times in a row mean it's broken.
const SHELL_FAILURES: u32 = 20;
/// How long a cell waits for its reply once the kernel is idle again (the
/// reply may have been one that didn't parse).
const REPLY_GRACE: Duration = Duration::from_secs(2);
/// evcxr can publish stdout and panic stderr after both idle and execute_reply.
const RUST_OUTPUT_GRACE: Duration = Duration::from_millis(50);
/// How long iopub is still read after the kernel exits: what it printed just
/// before it crashed may not have been read yet.
const IOPUB_DRAIN: Duration = Duration::from_millis(100);

type Route = Arc<parking_lot::Mutex<Option<(String, mpsc::UnboundedSender<JupyterMessage>)>>>;

/// The process group and connection file of each kernel alive now, so a quit
/// can kill them all without waiting for any session's lock.
pub type Groups = Arc<parking_lot::Mutex<HashMap<i32, PathBuf>>>;

/// A kernel's completions, replacing the code from UTF-16 unit `from` to the cursor.
#[derive(Debug, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct KernelCompletions {
    pub matches: Vec<String>,
    pub from: usize,
    /// Each match's call: whether a function takes arguments (null for one
    /// that isn't a function, or a kernel that doesn't say).
    pub calls: Vec<Option<bool>>,
    /// Whether each match is a variable the cells made (not a builtin or
    /// what an import brought); null for a kernel that can't say.
    pub variables: Option<Vec<bool>>,
    /// Whether each match is a key of the dict being subscripted.
    pub keys: Vec<bool>,
}

/// A parameter of the function a call names, as Python's kernel says.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct KernelArgument {
    pub name: String,
    /// "positional", "either", "keyword", "varargs" or "varkw".
    pub kind: String,
    /// The values it allows, as code (`"inner"`, `True`), its default first.
    pub values: Vec<String>,
    /// Its default as code, if a plain value.
    pub default: Option<String>,
}

/// Prints, as JSON, what the function a dotted name names takes.
const ARGUMENTS_HELPER: &str = include_str!("arguments.py");

/// Orchid's own cell magics (`%%error`, a bare `%%writefile name` as a module).
const MAGICS: &str = include_str!("magics.py");
/// Has an R kernel's errors name the cell's line.
const R_LINES: &str = include_str!("r_lines.R");

/// What became of a stderr chunk a `PanicWatch` saw.
#[derive(PartialEq, Eq)]
enum Seen {
    /// Shown as it is.
    Passed,
    /// A panic began in it: from there on it was held (the chunk keeps
    /// what came before).
    Began,
    /// All held: it's more of the panic.
    Held,
}

/// A Rust cell's stderr, watched for a panic; from its first line on,
/// held back to show as the cell's error.
struct PanicWatch {
    on: bool,
    held: Option<String>,
    /// Till then, the unfinished line of stderr seen so far.
    line: String,
}

impl PanicWatch {
    fn new(on: bool) -> Self {
        Self {
            on,
            held: None,
            line: String::new(),
        }
    }

    fn see(&mut self, stderr: bool, text: &mut String) -> Seen {
        if !self.on || !stderr {
            return Seen::Passed;
        }
        if let Some(held) = &mut self.held {
            held.push_str(text);
            text.clear();
            return Seen::Held;
        }
        if let Some(at) = panic_start(self.line.is_empty(), text) {
            self.held = Some(text.split_off(at));
            return Seen::Began;
        }
        self.line.push_str(text);
        let done = self.line.rfind('\n').map_or(0, |i| i + 1);
        self.line.drain(..done);
        Seen::Passed
    }
}

/// Forget stderr waiting to be shown that is only blank lines.
fn drop_blank_stderr(
    buffered: &mut Option<(jupyter_protocol::Stdio, String)>,
    deadline: &mut Option<tokio::time::Instant>,
) {
    if buffered
        .as_ref()
        .is_some_and(|(n, t)| matches!(n, jupyter_protocol::Stdio::Stderr) && t.trim().is_empty())
    {
        *buffered = None;
        *deadline = None;
    }
}

/// Whether `reply` says its cell failed. evcxr says so for a cell that didn't
/// compile and one that ended its process, but not for a panic.
fn is_error_reply(reply: &JupyterMessage) -> bool {
    matches!(&reply.content, JupyterMessageContent::ExecuteReply(r) if matches!(r.status, ReplyStatus::Error))
}

/// Whether evcxr says the process the cell ran in ended.
fn is_rust_crash(content: &JupyterMessageContent) -> bool {
    matches!(content, JupyterMessageContent::ErrorOutput(e) if e.evalue.starts_with("Subprocess terminated"))
}

/// Where in a Rust kernel's stderr chunk `text` a panic's first line starts,
/// if one does (`line_start`: the chunk starts a line).
fn panic_start(line_start: bool, text: &str) -> Option<usize> {
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        if (at > 0 || line_start) && super::magic::is_panic_line(line) {
            return Some(at);
        }
        at += line.len();
    }
    None
}

/// The file and line a Rust panic names (`panicked at src/lib.rs:97:1:`).
pub(super) fn panic_place(panic: &str) -> Option<(&str, usize)> {
    let first = panic.lines().next()?;
    let place = first
        .split(" panicked at ")
        .nth(1)?
        .trim_end()
        .trim_end_matches(':');
    let mut parts = place.rsplitn(3, ':');
    let _column = parts.next()?;
    let line = parts.next()?.parse().ok()?;
    Some((parts.next()?, line))
}

/// A Rust cell's panic, as evcxr printed it, and the source it was
/// compiled in (where the line it names is), if evcxr said.
pub struct RustPanic {
    pub text: String,
    pub source: Option<String>,
}

/// Code that prints, space-separated, the variable names the cells have made:
/// not modules, functions, classes, nor what imports brought. None for a kernel
/// it isn't written for.
fn variables_query(language: &str) -> Option<&'static str> {
    Some(match language {
        "python" => {
            // An import's names are read from the cells run (`from math import
            // pi` brings a float), a star import's from its module.
            r#"def _orchid_variables():
    import ast, inspect, sys
    ip = get_ipython()
    ns, hidden = ip.user_ns, ip.user_ns_hidden
    cells = ns.get("In", [])
    state = ip.__dict__.get("_orchid_vars")
    if state is None or len(cells) < state[0]:
        state = [0, set(), set(), set()]
        ip.__dict__["_orchid_vars"] = state
    at, seen, brought, stars = state
    for cell in cells[at:]:
        if not cell or cell in seen:
            continue
        seen.add(cell)
        try:
            tree = ast.parse(ip.transform_cell(cell))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                brought.update((a.asname or a.name).split(".")[0] for a in node.names)
            if isinstance(node, ast.ImportFrom) and not node.level and any(a.name == "*" for a in node.names) and node.module:
                stars.add(node.module)
    state[0] = len(cells)
    star_names = set()
    for mod_name in stars:
        module = sys.modules.get(mod_name)
        if module:
            star_names.update(getattr(module, "__all__", None) or [n for n in dir(module) if not n.startswith("_")])
    all_brought = brought | star_names if star_names else brought
    def is_non_variable(name, value):
        return (
            name in all_brought
            or inspect.ismodule(value)
            or inspect.isclass(value)
            or inspect.isroutine(value)
        )
    found = [
        name for name in sorted(ns)
        if not name.startswith("_") and name not in hidden and not is_non_variable(name, ns[name])
    ]
    print(" ".join(found))
_orchid_variables()
del _orchid_variables"#
        }
        "r" => {
            "cat(Filter(function(n) !is.function(get(n, envir = globalenv())), ls(globalenv())))"
        }
        "julia" => {
            r#"print(join([
    n for n in string.(names(Main; all = true))
    if !startswith(n, '#')
        && !(n in ("eval", "include", "ans", "In", "Out"))
        && isdefined(Main, Symbol(n))
        && !((v = getfield(Main, Symbol(n))) isa Module || v isa Function || v isa Type)
], ' '))"#
        }
        _ => return None,
    })
}

/// What IPython says each match is: a function or class and whether it takes
/// arguments (its signature isn't `()`), by match.
fn calls_of(metadata: &serde_json::Map<String, serde_json::Value>) -> HashMap<String, bool> {
    let Some(types) = metadata
        .get("_jupyter_types_experimental")
        .and_then(|t| t.as_array())
    else {
        return HashMap::new();
    };
    types
        .iter()
        .filter(|t| t["type"] == "function" || t["type"] == "class")
        .filter_map(|t| {
            let signature = t["signature"].as_str().unwrap_or("");
            Some((
                t["text"].as_str()?.to_string(),
                !signature.starts_with("()"),
            ))
        })
        .collect()
}

/// The matches IPython says are keys of what's being subscripted.
fn dict_keys_of(metadata: &serde_json::Map<String, serde_json::Value>) -> HashSet<String> {
    metadata
        .get("_jupyter_types_experimental")
        .and_then(|t| t.as_array())
        .into_iter()
        .flatten()
        .filter(|t| t["type"] == "dict key")
        .filter_map(|t| Some(t["text"].as_str()?.to_string()))
        .collect()
}

/// `a`, `a.b.c`: names joined by dots, nothing that would run code.
fn is_dotted_name(s: &str) -> bool {
    !s.is_empty()
        && s.split('.').all(|part| {
            let mut chars = part.chars();
            chars.next().is_some_and(|c| c.is_alphabetic() || c == '_')
                && chars.all(|c| c.is_alphanumeric() || c == '_')
        })
}

/// The char index of UTF-16 unit `units` in `s` (Jupyter counts characters).
fn chars_at(s: &str, units: usize) -> usize {
    let mut seen = 0;
    s.chars()
        .take_while(|c| {
            seen += c.len_utf16();
            seen <= units
        })
        .count()
}

/// The UTF-16 unit of char `chars` in `s`.
fn units_at(s: &str, chars: usize) -> usize {
    s.chars().take(chars).map(char::len_utf16).sum()
}

pub struct Session {
    kernel: Kernel,
    group: Group,
    shell: Mutex<ClientShellConnection>,
    control: Mutex<ClientControlConnection>,
    /// Where the kernel asks for typed input (`input()`) and is answered.
    stdin: Mutex<(DealerSendConnection, DealerRecvConnection)>,
    /// The cell waiting for typed input, and where its answer goes.
    asking: parking_lot::Mutex<Option<(u32, oneshot::Sender<String>)>>,
    /// The cell set aside while it asked, so the cells waiting behind it run:
    /// it is interrupted, ends as `Asking`, and runs again once answered.
    parked: parking_lot::Mutex<Option<u32>>,
    /// The request whose iopub messages go to the running cell.
    route: Route,
    /// One cell at a time.
    turn: Mutex<()>,
    /// Cells asked to stop; a stop that comes before its cell's request is
    /// sent still counts. Each is forgotten once its cell has run.
    interrupted: parking_lot::Mutex<HashSet<u32>>,
    /// The cell whose turn it is: only it is ever interrupted, so a stop that
    /// comes as a cell ends leaves the idle kernel alone.
    executing: parking_lot::Mutex<Option<u32>>,
    /// Set by `shutdown`: a cell it ends was stopped, not lost to a crash.
    closing: AtomicBool,
    /// Set once a cell is given the session: one only warmed may be ended.
    claimed: AtomicBool,
    /// Packages already looked for: there, installed, or that wouldn't install.
    pub checked: parking_lot::Mutex<HashSet<String>>,
    /// The cells' variables, as last asked (inner None: the kernel couldn't
    /// say, so it isn't asked again); forgotten when a cell runs.
    variables: parking_lot::Mutex<Option<Option<Arc<HashSet<String>>>>>,
    /// What each function asked about takes (None: the kernel couldn't
    /// say); forgotten when a cell runs.
    arguments: parking_lot::Mutex<HashMap<String, Option<Arc<Vec<KernelArgument>>>>>,
    /// The panic a Rust cell printed in the run just ended (held, not shown).
    panic: parking_lot::Mutex<Option<String>>,
    connection: PathBuf,
}

impl Session {
    pub async fn start(
        kernel: Kernel,
        cwd: &Path,
        path_env: &OsStr,
        conn_dir: &Path,
        groups: &Groups,
    ) -> Result<Session, String> {
        // Ports are free when picked but only bound once the kernel is up:
        // a kernel starting meanwhile can take one. Then it starts on others.
        let mut tries = 1;
        loop {
            match Session::start_once(kernel.clone(), cwd, path_env, conn_dir, groups).await {
                Err(e) if e.contains(PORT_TAKEN) && tries < START_TRIES => tries += 1,
                started => return started,
            }
        }
    }

    async fn start_once(
        kernel: Kernel,
        cwd: &Path,
        path_env: &OsStr,
        conn_dir: &Path,
        groups: &Groups,
    ) -> Result<Session, String> {
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let (ports, listeners) = peek_ports_with_listeners(ip, 5)
            .await
            .map_err(|e| e.to_string())?;
        let info = ConnectionInfo {
            ip: ip.to_string(),
            transport: Transport::TCP,
            shell_port: ports[0],
            iopub_port: ports[1],
            stdin_port: ports[2],
            control_port: ports[3],
            hb_port: ports[4],
            key: super::random_hex::<16>(),
            signature_scheme: "hmac-sha256".into(),
            kernel_name: Some(kernel.name.clone()),
        };
        let session_id = super::random_hex::<16>();
        std::fs::create_dir_all(conn_dir).map_err(|e| e.to_string())?;
        let connection = conn_dir.join(format!("kernel-{session_id}.json"));
        let mut launch = Launch {
            connection: connection.clone(),
            group: None,
            stderr: Arc::default(),
            reader: None,
            done: false,
        };
        // It holds the signing key, so only this user may read it.
        let json = serde_json::to_vec(&info).map_err(|e| e.to_string())?;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        opts.open(&connection)
            .and_then(|mut f| f.write_all(&json))
            .map_err(|e| e.to_string())?;

        let spec_sets_path = kernel
            .spec
            .env
            .as_ref()
            .is_some_and(|e| e.contains_key("PATH"));
        let mut spec = kernel.spec.clone();
        let resource_dir = kernel.dir.to_string_lossy();
        for arg in &mut spec.argv {
            *arg = arg.replace("{resource_dir}", &resource_dir);
        }
        // Found before a `brew upgrade` moved its program.
        kernels::follow_upgrades(&mut spec.argv);
        // Every expression on a line of its own shows its value, not only
        // the cell's last (IPython's default).
        if spec.argv.iter().any(|a| a.contains("ipykernel")) {
            spec.argv
                .push("--InteractiveShell.ast_node_interactivity=all".into());
            // Keep IPython's SQLite history in memory: avoids disk I/O and
            // lock contention on `~/.ipython/profile_default/history.sqlite`
            // at every kernel start while preserving `In`/`Out`.
            spec.argv.push("--HistoryManager.hist_file=:memory:".into());
            // A cell's values wrap at the width its code does.
            spec.argv.push(format!(
                "--PlainTextFormatter.max_width={}",
                crate::format::LINE_LENGTH
            ));
            // Orchid's magics.
            spec.argv.push(format!(
                "--IPKernelApp.exec_lines=exec(bytes.fromhex('{}').decode())",
                MAGICS
                    .bytes()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            ));
        }
        // `R … -e IRkernel::main() …`: before the kernel starts.
        if let Some(main) = spec.argv.iter().position(|a| a == "IRkernel::main()")
            && main > 0
            && spec.argv[main - 1] == "-e"
        {
            spec.argv
                .splice(main - 1..main - 1, ["-e".into(), R_LINES.into()]);
        }
        let dir = KernelspecDir {
            kernel_name: kernel.name.clone(),
            path: kernel.dir.clone(),
            kernelspec: spec,
        };
        let mut command = dir
            .command(&connection, Some(Stdio::piped()), Some(Stdio::null()))
            .map_err(|e| e.to_string())?;
        command
            .current_dir(cwd)
            .env("PYTHONDONTWRITEBYTECODE", "1")
            // ipykernel exits when the process named here goes away.
            .env("JPY_PARENT_PID", std::process::id().to_string())
            .kill_on_drop(true);
        if kernel.language == "rust" {
            // Speed up repeated cell compilations in evcxr. sccache, which
            // Cargo's own settings may put before rustc, refuses to run so.
            command
                .env("CARGO_INCREMENTAL", "1")
                .env("RUSTC_WRAPPER", "");
        }
        orchid_api::process::isolate_process_group(command.as_std_mut());
        if !spec_sets_path {
            command.env("PATH", path_env);
        }
        // `command` checked that argv isn't empty.
        let mut child = command.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound && !cwd.is_dir() {
                format!("{}: {e}", cwd.display())
            } else {
                format!("{}: {e}", kernel.spec.argv[0])
            }
        })?;
        // The kernel binds these ports as it starts; keeping them until now closes the race.
        drop(listeners);
        let pgid = child.id().and_then(|p| i32::try_from(p).ok()).unwrap_or(0);
        groups.lock().insert(pgid, connection.clone());
        leftovers::note_kernel(&connection, pgid);

        if let Some(mut pipe) = child.stderr.take() {
            let kept = launch.stderr.clone();
            // Read to the end, so a chatty kernel never blocks on a full pipe.
            launch.reader = Some(tokio::spawn(async move {
                let mut buf = vec![0; 4096];
                while let Ok(n) = pipe.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut kept = kept.lock();
                    kept.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if kept.len() > STDERR_KEPT {
                        let mut cut = kept.len() - STDERR_KEPT;
                        while !kept.is_char_boundary(cut) {
                            cut += 1;
                        }
                        kept.drain(..cut);
                    }
                }
            }));
        }
        let (exit_tx, exited) = watch::channel(false);
        let live = groups.clone();
        let files = connection.clone();
        tokio::spawn(async move {
            let _ = child.wait().await;
            // Anything the kernel started goes with it.
            kill_group(pgid);
            live.lock().remove(&pgid);
            // A pid file left for a group that has gone could name someone
            // else's group by the next start.
            leftovers::remove_files(&files);
            let _ = exit_tx.send(true);
        });
        let group = Group { pgid, exited };
        launch.group = Some(group.clone());

        // Connect, then wait until a kernel_info request gets both a reply
        // and an iopub message: until then a new subscriber can miss output.
        let deadline = Instant::now() + START_LIMIT;
        let mut last_error = String::new();
        let ready = async {
            // zeromq waits 1.4 s (then longer) to retry a refused connect, and
            // the kernel takes a moment to listen: wait for it here instead,
            // polling all 4 ports concurrently with fast initial intervals.
            let ports = [
                info.shell_port,
                info.iopub_port,
                info.stdin_port,
                info.control_port,
            ];
            let poll_start = Instant::now();
            while !listening(ip, &ports).await {
                let wait = if poll_start.elapsed() < Duration::from_millis(250) {
                    Duration::from_millis(2)
                } else {
                    Duration::from_millis(10)
                };
                tokio::time::sleep(wait).await;
            }
            let (iopub, mut shell, control, stdin) = loop {
                match connect(&info, &session_id).await {
                    Ok(sockets) => break sockets,
                    // zeromq gives up on a connect after 30 s; a slow kernel may need longer.
                    Err(e) => {
                        last_error = e;
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            };
            let route: Route = Arc::default();
            spawn_router(iopub, route.clone(), group.clone());
            // Wait for both shell reply and iopub message concurrently, using
            // short retry timeouts on iopub slow-joiner instead of a fixed 500 ms stall.
            let mut iopub_grace = Duration::from_millis(35);
            loop {
                let request: JupyterMessage = KernelInfoRequest {}.into();
                let id = request.header.msg_id.clone();
                let (tx, mut rx) = mpsc::unbounded_channel();
                *route.lock() = Some((id.clone(), tx));
                if shell.send(request).await.is_err() {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                let mut replied = false;
                let mut heard = false;
                let shell_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
                let mut iopub_deadline = shell_deadline;
                loop {
                    if replied && heard {
                        break;
                    }
                    tokio::select! {
                        r = tokio::time::timeout_at(shell_deadline, reply_to(&mut shell, &id)), if !replied => {
                            if r.is_ok_and(|m| m.is_some()) {
                                replied = true;
                                if !heard {
                                    iopub_deadline = tokio::time::Instant::now() + iopub_grace;
                                }
                            } else {
                                break;
                            }
                        }
                        m = tokio::time::timeout_at(iopub_deadline, rx.recv()), if !heard => {
                            if m.is_ok_and(|msg| msg.is_some()) {
                                heard = true;
                            } else {
                                break;
                            }
                        }
                    }
                }
                if replied && heard {
                    break;
                }
                iopub_grace = (iopub_grace * 2).min(Duration::from_millis(400));
            }
            *route.lock() = None;
            (shell, control, stdin, route)
        };
        // A kernel that couldn't bind a port may not exit: told by what it printed.
        let stderr = launch.stderr.clone();
        let port_taken = async move {
            while !stderr.lock().contains(PORT_TAKEN) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        let started = tokio::select! {
            r = tokio::time::timeout_at(deadline.into(), ready) => r.ok(),
            () = group.wait() => return Err(launch.fail("The kernel exited while starting.".into()).await),
            () = port_taken => return Err(launch.fail("Another program took one of the kernel's ports.".into()).await),
        };
        let Some((shell, control, stdin, route)) = started else {
            let limit = START_LIMIT.as_secs();
            let why = if last_error.is_empty() {
                format!("The kernel didn't answer within {limit} s.")
            } else {
                format!("The kernel didn't answer within {limit} s ({last_error}).")
            };
            return Err(launch.fail(why).await);
        };
        launch.done = true;
        Ok(Session {
            kernel,
            group,
            shell: Mutex::new(shell),
            control: Mutex::new(control),
            stdin: Mutex::new(stdin.split()),
            asking: parking_lot::Mutex::new(None),
            parked: parking_lot::Mutex::new(None),
            route,
            turn: Mutex::new(()),
            interrupted: parking_lot::Mutex::new(HashSet::new()),
            executing: parking_lot::Mutex::new(None),
            closing: AtomicBool::new(false),
            claimed: AtomicBool::new(false),
            checked: parking_lot::Mutex::new(HashSet::new()),
            variables: parking_lot::Mutex::new(None),
            arguments: parking_lot::Mutex::new(HashMap::new()),
            panic: parking_lot::Mutex::new(None),
            connection,
        })
    }

    pub fn display_name(&self) -> &str {
        &self.kernel.spec.display_name
    }

    /// The kernel's program (for Orchid's Python, the environment's python).
    pub fn python(&self) -> PathBuf {
        PathBuf::from(self.kernel.spec.argv.first().map_or("", String::as_str))
    }

    pub fn uses_folder_python(&self) -> bool {
        self.kernel.name == "orchid-folder-python"
    }

    pub fn is_dead(&self) -> bool {
        self.group.exited()
    }

    /// A cell will run in it, so it is no longer only warmed.
    pub fn claim(&self) {
        self.claimed.store(true, Ordering::SeqCst);
    }

    pub fn is_claimed(&self) -> bool {
        self.claimed.load(Ordering::SeqCst)
    }

    /// Run `code`, sending its output to `out` as it arrives. Returns the
    /// execution count and how it ended. Cells wait their turn.
    #[cfg(test)]
    pub async fn execute(
        &self,
        cell: u32,
        code: &str,
        out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
    ) -> (Option<u32>, CellStatus) {
        let (count, status, _) = self.execute_answering(cell, code, Vec::new(), out).await;
        (count, status)
    }

    /// `execute`, its first input requests answered with `answers` in turn
    /// (lines typed before it was parked), as a terminal shows them. A Rust
    /// cell's panic comes back rather than shown, for the caller to place.
    pub async fn execute_answering(
        &self,
        cell: u32,
        code: &str,
        answers: Vec<String>,
        out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
    ) -> (Option<u32>, CellStatus, Option<RustPanic>) {
        let _turn = self.turn.lock().await;
        let (count, status) = self
            .run_in_turn(
                Some(cell),
                code,
                true,
                answers,
                Budget::new(OUTPUT_LIMIT),
                out,
            )
            .await;
        let held = self.panic.lock().take();
        let panic = match held {
            Some(text) => Some(RustPanic {
                source: self.compiled_source_in_turn(&text).await,
                text,
            }),
            None => None,
        };
        (count, status, panic)
    }

    /// The file evcxr compiled the last cell in, which a panic's place
    /// (`panicked at src/lib.rs:97:1:`) is in. None if it won't say.
    async fn compiled_source_in_turn(&self, panic: &str) -> Option<String> {
        let file = panic_place(panic)?.0;
        let said = parking_lot::Mutex::new(String::new());
        let keep = |o| {
            if let CellOutput::Value { text, .. } = o {
                said.lock().push_str(&text);
            }
            true
        };
        let asked = self.run_in_turn(
            None,
            ":last_compile_dir",
            false,
            Vec::new(),
            Budget::new(OUTPUT_LIMIT),
            &keep,
        );
        tokio::time::timeout(COMPLETE_LIMIT, asked).await.ok()?;
        let said = said.into_inner();
        // Older ones print it as a Rust string: `"/var/folders/…/.tmpf7BGDC"`.
        let said = said.trim();
        let dir = serde_json::from_str(said).unwrap_or_else(|_| said.to_owned());
        std::fs::read_to_string(Path::new(&dir).join(file)).ok()
    }

    /// Run `code` for cell `cell` out of sight: kept out of the history and
    /// the execution count, with what it prints returned, not shown.
    pub async fn query(&self, cell: u32, code: &str) -> (CellStatus, String) {
        let _turn = self.turn.lock().await;
        self.query_in_turn(Some(cell), code).await
    }

    /// Run variable-cleanup `code` silently (`store_history = false`, no
    /// execution count bump, no output) and invalidate cached completion state.
    pub async fn forget(&self, code: &str) -> CellStatus {
        let _turn = self.turn.lock().await;
        *self.variables.lock() = None;
        self.arguments.lock().clear();
        self.query_in_turn(None, code).await.0
    }

    async fn query_in_turn(&self, cell: Option<u32>, code: &str) -> (CellStatus, String) {
        let printed = parking_lot::Mutex::new(String::new());
        // Never shown, so no line limit: an install's log ends with why it failed.
        let budget = Budget::with_lines(OUTPUT_LIMIT, usize::MAX);
        let (_, status) = self
            .run_in_turn(cell, code, false, Vec::new(), budget, &|o| {
                match o {
                    CellOutput::Stream { text, .. } => printed.lock().push_str(&text),
                    CellOutput::Error { name, message, .. } => {
                        let mut log = printed.lock();
                        log.push_str(&super::output::error_summary(&name, &message));
                        log.push('\n');
                    }
                    _ => {}
                }
                true
            })
            .await;
        (status, printed.into_inner())
    }

    /// What could go at UTF-16 unit `cursor` of `code`: the kernel's matches
    /// (never IPython's `%magic`s: they aren't code). None while a cell runs
    /// (a kernel answers one request at a time; the cell goes first), from a
    /// dead or slow kernel, or for a kernel that can't complete.
    /// With `variables`, it says which are the cells' variables.
    pub async fn complete(
        &self,
        code: &str,
        cursor: usize,
        variables: bool,
    ) -> Option<KernelCompletions> {
        let _turn = self.turn.try_lock().ok()?;
        if self.is_dead() {
            return None;
        }
        let variables = if variables {
            self.variables_in_turn().await
        } else {
            None
        };
        let request: JupyterMessage = CompleteRequest {
            code: code.to_string(),
            cursor_pos: chars_at(code, cursor),
        }
        .into();
        let id = request.header.msg_id.clone();
        let mut shell = self.shell.lock().await;
        let reply = tokio::time::timeout(COMPLETE_LIMIT, async {
            shell.send(request).await.ok()?;
            reply_to(&mut shell, &id).await
        })
        .await
        .ok()??;
        match reply.content {
            JupyterMessageContent::CompleteReply(r) if matches!(r.status, ReplyStatus::Ok) => {
                let python = self.kernel.language == "python";
                let calls = calls_of(&r.metadata);
                let keys = dict_keys_of(&r.metadata);
                let matches: Vec<String> = r
                    .matches
                    .into_iter()
                    .filter(|m| !(python && m.starts_with('%')))
                    .collect();
                Some(KernelCompletions {
                    calls: matches.iter().map(|m| calls.get(m).copied()).collect(),
                    variables: variables.map(|v| matches.iter().map(|m| v.contains(m)).collect()),
                    keys: matches.iter().map(|m| keys.contains(m)).collect(),
                    matches,
                    from: units_at(code, r.cursor_start),
                })
            }
            _ => None,
        }
    }

    /// What the function `callee` (a dotted name, never called) takes, for
    /// Python's kernel; None while a cell runs, for a name that isn't a
    /// function, or from a kernel that can't say. Asked once per run.
    pub async fn arguments(&self, callee: &str) -> Option<Arc<Vec<KernelArgument>>> {
        if self.kernel.language != "python" || !is_dotted_name(callee) {
            return None;
        }
        if let Some(known) = self.arguments.lock().get(callee) {
            return known.clone();
        }
        let _turn = self.turn.try_lock().ok()?;
        if self.is_dead() {
            return None;
        }
        let code = format!(
            "{ARGUMENTS_HELPER}\n_orchid_arguments({})\ndel _orchid_arguments",
            serde_json::to_string(callee).ok()?
        );
        let asked = self.query_in_turn(None, &code);
        let known = match tokio::time::timeout(COMPLETE_LIMIT, asked).await {
            Ok((CellStatus::Ok, printed)) => {
                serde_json::from_str::<Option<Vec<KernelArgument>>>(printed.trim())
                    .ok()
                    .flatten()
                    .map(Arc::new)
            }
            // Slow or failed: asked again next time.
            _ => return None,
        };
        self.arguments
            .lock()
            .insert(callee.to_string(), known.clone());
        known
    }

    /// The cells' variables, asked once after each run (within the turn
    /// taken); None from a kernel that can't say, or one too slow (not asked
    /// again till the next run: a slow query would pile up in the kernel).
    async fn variables_in_turn(&self) -> Option<Arc<HashSet<String>>> {
        if let Some(known) = self.variables.lock().clone() {
            return known;
        }
        let code = variables_query(&self.kernel.language)?;
        // No cell's: nothing stops it.
        let asked = self.query_in_turn(None, code);
        let known = match tokio::time::timeout(COMPLETE_LIMIT, asked).await {
            Ok((CellStatus::Ok, printed)) => Some(Arc::new(
                printed.split_whitespace().map(str::to_string).collect(),
            )),
            _ => None,
        };
        *self.variables.lock() = Some(known.clone());
        known
    }

    /// Whether cell `cell` has been asked to stop.
    pub fn is_interrupted(&self, cell: u32) -> bool {
        self.interrupted.lock().contains(&cell)
    }

    async fn run_in_turn(
        &self,
        cell: Option<u32>,
        code: &str,
        store_history: bool,
        answers: Vec<String>,
        mut budget: Budget,
        out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
    ) -> (Option<u32>, CellStatus) {
        let mut answers = answers.into_iter();
        if store_history {
            // A cell may make or drop variables, or define functions anew.
            *self.variables.lock() = None;
            self.arguments.lock().clear();
        }
        if self.is_dead() {
            return (None, CellStatus::Died);
        }
        // Before looking for a stop: `interrupt` marks then looks here.
        let _executing = Executing::start(self, cell);
        let stopped = || cell.is_some_and(|c| self.interrupted.lock().contains(&c));
        if stopped() {
            return (None, CellStatus::Stopped);
        }
        // A cell may ask for typed input; Orchid's own queries don't.
        let request: JupyterMessage = ExecuteRequest {
            store_history,
            allow_stdin: store_history,
            ..ExecuteRequest::new(code.to_string())
        }
        .into();
        let id = request.header.msg_id.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        *self.route.lock() = Some((id.clone(), tx));
        let mut shell = self.shell.lock().await;
        let sent = tokio::select! {
            r = shell.send(request) => r.is_ok(),
            () = self.group.wait() => false,
        };
        if !sent {
            *self.route.lock() = None;
            return (None, CellStatus::Died);
        }
        let mut stdin = self.stdin.lock().await;
        let (stdin_tx, stdin_rx) = &mut *stdin;
        let mut stdin_open = store_history;
        // The input request being answered, its prompt, whether it's a
        // password, and where its answer comes.
        let mut asked: Option<(JupyterMessage, String, bool, oneshot::Receiver<String>)> = None;
        let mut reply: Option<JupyterMessage> = None;
        let mut idle = false;
        let mut died = false;
        // evcxr catches a panic, prints it on stderr and still replies `ok`,
        // so the panic message is what fails a Rust cell.
        let mut panic = PanicWatch::new(store_history && self.kernel.language == "rust");
        // A cell that didn't compile ran nothing, so nothing it printed can be
        // late: its error is the last word, unless the program itself ended.
        let mut crashed = false;
        let parked = || cell.is_some() && *self.parked.lock() == cell;
        // Deliver the first nonempty chunk immediately for interactive feedback.
        let mut first_stream = true;
        // Frame-paced stream coalescer (~60 fps): merges rapid iopub stdout/stderr
        // chunks arriving within 16 ms into a single IPC message + UI update,
        // while flushing immediately on non-stream outputs, input requests, or idle.
        const STREAM_FLUSH: Duration = Duration::from_millis(16);
        const MAX_COALESCE: usize = 256 * 1024;
        let mut buffered_stream: Option<(jupyter_protocol::Stdio, String)> = None;
        let mut flush_deadline: Option<tokio::time::Instant> = None;
        let flush_stream = |buf: &mut Option<(jupyter_protocol::Stdio, String)>,
                            deadline: &mut Option<tokio::time::Instant>,
                            budget: &mut Budget| {
            *deadline = None;
            if let Some((name, text)) = buf.take()
                && !parked()
            {
                let o = CellOutput::Stream {
                    stderr: matches!(name, jupyter_protocol::Stdio::Stderr),
                    text,
                    lines: None,
                    tail: None,
                };
                for o in budget.admit(o) {
                    out(o);
                }
            }
        };
        // Passes non-stream output on; true for the status that ends the cell. A parked
        // cell shows nothing more: its interrupt isn't an error.
        let take_non_stream = |msg: JupyterMessage, budget: &mut Budget| match msg.content {
            JupyterMessageContent::Status(s) => s.execution_state == ExecutionState::Idle,
            content => {
                if !parked()
                    && let Some(o) = output_of(content)
                {
                    for o in budget.admit(o) {
                        out(o);
                    }
                }
                false
            }
        };
        {
            let replying = reply_to(&mut shell, &id);
            tokio::pin!(replying);
            let mut drain_until = None;
            loop {
                if reply.is_some() && idle {
                    if !panic.on || (!crashed && reply.as_ref().is_some_and(is_error_reply)) {
                        break;
                    }
                    drain_until
                        .get_or_insert_with(|| tokio::time::Instant::now() + RUST_OUTPUT_GRACE);
                }
                // Output that has arrived is passed on before anything ends the cell.
                tokio::select! {
                    biased;
                    m = rx.recv() => match m {
                        Some(msg) => {
                            let mut next_msg = Some(msg);
                            while let Some(cur) = next_msg.take() {
                                match cur.content {
                                    JupyterMessageContent::StreamContent(mut s) => {
                                        let stderr = matches!(s.name, jupyter_protocol::Stdio::Stderr);
                                        let seen = panic.see(stderr, &mut s.text);
                                        if seen == Seen::Began && s.text.trim().is_empty() {
                                            // evcxr's blank line before it goes too.
                                            drop_blank_stderr(&mut buffered_stream, &mut flush_deadline);
                                        }
                                        if seen != Seen::Passed && s.text.is_empty() {
                                            next_msg = rx.try_recv().ok();
                                            continue;
                                        }
                                        let same = buffered_stream.as_ref().is_some_and(|(n, _)| {
                                            std::mem::discriminant(n)
                                                == std::mem::discriminant(&s.name)
                                        });
                                        if !same && buffered_stream.is_some() {
                                            flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                                        }
                                        if let Some((_, text)) = &mut buffered_stream {
                                            text.push_str(&s.text);
                                        } else {
                                            buffered_stream = Some((s.name, s.text));
                                            flush_deadline = Some(tokio::time::Instant::now() + STREAM_FLUSH);
                                        }
                                        if buffered_stream.as_ref().is_some_and(|(_, t)| t.len() >= MAX_COALESCE || (first_stream && !t.trim().is_empty())) {
                                            first_stream = false;
                                            flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                                        }
                                        if buffered_stream.as_ref().map_or(0, |(_, t)| t.len()) < MAX_COALESCE {
                                            next_msg = rx.try_recv().ok();
                                        }
                                    }
                                    _ => {
                                        flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                                        crashed |= is_rust_crash(&cur.content);
                                        idle |= take_non_stream(cur, &mut budget);
                                    }
                                }
                            }
                        }
                        // The iopub reader ended.
                        None => {
                            flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                            died = true;
                            break;
                        }
                    },
                    () = async {
                        match flush_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending().await,
                        }
                    }, if flush_deadline.is_some() => {
                        flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                    },
                    r = &mut replying, if reply.is_none() => match r {
                        Some(m) => reply = Some(m),
                        None => {
                            flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                            died = true;
                            break;
                        }
                    },
                    m = stdin_rx.read(), if stdin_open => match m {
                        Ok(msg) if msg.parent_header.as_ref().is_some_and(|h| h.msg_id == id) => {
                            if let JupyterMessageContent::InputRequest(r) = &msg.content {
                                flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                                if let Some(value) = answers.next() {
                                    let answer = InputReply { value: value.clone(), ..InputReply::default() };
                                    let _ = stdin_tx.send(answer.as_child_of(&msg)).await;
                                    let shown = if r.password { "" } else { value.as_str() };
                                    out(CellOutput::Stream { stderr: false, text: format!("{}{shown}\n", r.prompt), lines: None, tail: None });
                                    continue;
                                }
                                if let Some(c) = cell {
                                    let (tx, rx) = oneshot::channel();
                                    *self.asking.lock() = Some((c, tx));
                                    out(CellOutput::Input { prompt: r.prompt.clone(), password: r.password });
                                    asked = Some((msg.clone(), r.prompt.clone(), r.password, rx));
                                }
                            }
                        }
                        Err(RuntimeError::ZmqError(_) | RuntimeError::IoError(_)) => stdin_open = false,
                        _ => {}
                    },
                    a = async { match asked.as_mut() {
                        Some((.., rx)) => rx.await.ok(),
                        None => std::future::pending().await,
                    } }, if asked.is_some() => {
                        let (request, prompt, password, _) = asked.take().expect("asked");
                        if let Some(value) = a {
                            let answer = InputReply { value: value.clone(), ..InputReply::default() };
                            let _ = stdin_tx.send(answer.as_child_of(&request)).await;
                            // Shown as a terminal shows it: the prompt, then what was typed.
                            let shown = if password { "" } else { value.as_str() };
                            out(CellOutput::Stream { stderr: false, text: format!("{prompt}{shown}\n"), lines: None, tail: None });
                        }
                    },
                    () = async {
                        if let Some(deadline) = drain_until {
                            tokio::time::sleep_until(deadline).await;
                        }
                    }, if drain_until.is_some() => break,
                    () = tokio::time::sleep(REPLY_GRACE), if idle && reply.is_none() => {
                        flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                        break;
                    },
                    () = self.group.wait() => {
                        // The router reads what is left, then lets go.
                        let _ = tokio::time::timeout(Duration::from_secs(1), async {
                            while let Some(msg) = rx.recv().await {
                                flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                                take_non_stream(msg, &mut budget);
                            }
                        })
                        .await;
                        flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
                        died = true;
                        break;
                    }
                }
            }
            flush_stream(&mut buffered_stream, &mut flush_deadline, &mut budget);
        }
        *self.route.lock() = None;
        drop(stdin);
        self.asking.lock().take();
        if died {
            // A kernel that lost a channel is no use: end it, so `is_dead` agrees.
            self.group.kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), self.group.wait()).await;
        }
        let (count, ok) = match reply.map(|m| m.content) {
            Some(JupyterMessageContent::ExecuteReply(r)) => (
                u32::try_from(r.execution_count.value()).ok(),
                matches!(r.status, ReplyStatus::Ok),
            ),
            _ => (None, false),
        };
        // A kernel ended by `shutdown` (Restart sessions) didn't crash.
        let closed = died && self.closing.load(Ordering::SeqCst);
        let was_parked = {
            let mut p = self.parked.lock();
            let was = cell.is_some() && *p == cell;
            if was {
                *p = None;
            }
            was
        };
        let status = if died && !closed {
            CellStatus::Died
        } else if was_parked && !closed {
            CellStatus::Asking
        } else if closed || stopped() {
            CellStatus::Stopped
        } else if ok && panic.held.is_none() {
            CellStatus::Ok
        } else {
            CellStatus::Error
        };
        if let Some(text) = panic.held {
            *self.panic.lock() = Some(text);
        }
        (count, status)
    }

    /// Give cell `cell` the line it asked for; ignored once it has stopped asking.
    pub fn answer(&self, cell: u32, value: String) {
        let mut asking = self.asking.lock();
        if asking.as_ref().is_some_and(|(c, _)| *c == cell)
            && let Some((_, tx)) = asking.take()
        {
            let _ = tx.send(value);
        }
    }

    /// Set cell `cell` aside while it waits for typed input, so the kernel
    /// is free for the cells behind it: it's interrupted and ends as
    /// `Asking`. False once it has stopped asking (it was answered).
    pub async fn park(&self, cell: u32) -> bool {
        {
            // Under the asking lock, so an answer can't come between.
            let mut asking = self.asking.lock();
            if !asking.as_ref().is_some_and(|(c, _)| *c == cell) {
                return false;
            }
            asking.take();
            *self.parked.lock() = Some(cell);
        }
        self.interrupt(cell).await;
        true
    }

    /// Stop cell `cell`, the way the kernel asks to be interrupted.
    pub async fn interrupt(&self, cell: u32) {
        self.interrupted.lock().insert(cell);
        if *self.executing.lock() != Some(cell) {
            return; // not started (it sees the mark) or already ended
        }
        if self.kernel.spec.interrupt_mode.as_deref() == Some("message") || cfg!(not(unix)) {
            let request: JupyterMessage = InterruptRequest {}.into();
            let _ = tokio::time::timeout(Duration::from_millis(500), async {
                self.control.lock().await.send(request).await
            })
            .await;
        } else if self.group.pgid > 0 && !self.is_dead() {
            #[cfg(unix)]
            // SAFETY: killpg only sends a signal; a stale group id fails harmlessly.
            unsafe {
                libc::killpg(self.group.pgid, libc::SIGINT);
            }
        }
    }

    /// Ask the kernel to exit; kill it if it is still there after 2 s.
    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let request: JupyterMessage = ShutdownRequest { restart: false }.into();
        let _ = tokio::time::timeout(Duration::from_millis(500), async {
            self.control.lock().await.send(request).await
        })
        .await;
        if tokio::time::timeout(Duration::from_secs(2), self.group.wait())
            .await
            .is_err()
        {
            self.group.kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), self.group.wait()).await;
        }
        leftovers::remove_files(&self.connection);
    }
}

/// Marks a cell as executing until dropped, then forgets its stop.
struct Executing<'a>(&'a Session, Option<u32>);

impl<'a> Executing<'a> {
    fn start(session: &'a Session, cell: Option<u32>) -> Executing<'a> {
        *session.executing.lock() = cell;
        Executing(session, cell)
    }
}

impl Drop for Executing<'_> {
    fn drop(&mut self) {
        if let Some(c) = self.1 {
            self.0.interrupted.lock().remove(&c);
        }
        *self.0.executing.lock() = None;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.group.kill();
        leftovers::remove_files(&self.connection);
    }
}

/// The kernel's process group, and whether the kernel has exited.
#[derive(Clone)]
struct Group {
    pgid: i32,
    exited: watch::Receiver<bool>,
}

impl Group {
    fn exited(&self) -> bool {
        *self.exited.borrow()
    }

    /// Kill the whole group. Once the kernel has been reaped its id may be
    /// reused, and the exit watcher has already cleared the group.
    fn kill(&self) {
        if !self.exited() {
            kill_group(self.pgid);
        }
    }

    /// Resolves once the kernel has exited.
    async fn wait(&self) {
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(|d| *d).await;
    }
}

/// A kernel being started. Unless start succeeds it is killed and its
/// connection file removed, also when the start future is dropped part-way.
struct Launch {
    connection: PathBuf,
    group: Option<Group>,
    stderr: Arc<parking_lot::Mutex<String>>,
    reader: Option<JoinHandle<()>>,
    done: bool,
}

impl Launch {
    /// End the kernel and say why, with the end of what it printed to stderr.
    async fn fail(mut self, why: String) -> String {
        if let Some(group) = &self.group {
            group.kill();
        }
        if let Some(reader) = self.reader.take() {
            let _ = tokio::time::timeout(Duration::from_secs(1), reader).await;
        }
        let tail = self.stderr.lock().trim().to_string();
        if tail.is_empty() {
            why
        } else {
            format!("{why}\n{tail}")
        }
    }
}

impl Drop for Launch {
    fn drop(&mut self) {
        if !self.done {
            if let Some(group) = &self.group {
                group.kill();
            }
            leftovers::remove_files(&self.connection);
        }
    }
}

/// Whether something accepts connections on each of `ports` (checked in parallel).
async fn listening(ip: IpAddr, ports: &[u16; 4]) -> bool {
    let (a, b, c, d) = tokio::join!(
        tokio::net::TcpStream::connect((ip, ports[0])),
        tokio::net::TcpStream::connect((ip, ports[1])),
        tokio::net::TcpStream::connect((ip, ports[2])),
        tokio::net::TcpStream::connect((ip, ports[3])),
    );
    a.is_ok() && b.is_ok() && c.is_ok() && d.is_ok()
}

async fn connect(
    info: &ConnectionInfo,
    session_id: &str,
) -> Result<
    (
        ClientIoPubConnection,
        ClientShellConnection,
        ClientControlConnection,
        ClientStdinConnection,
    ),
    String,
> {
    let identity = peer_identity_for_session(session_id).map_err(|e| e.to_string())?;
    let shell_identity = identity.clone();
    let (iopub, shell, stdin, control) = tokio::try_join!(
        async {
            create_client_iopub_connection(info, "", session_id)
                .await
                .map_err(|e| e.to_string())
        },
        async {
            create_client_shell_connection_with_identity(info, session_id, shell_identity)
                .await
                .map_err(|e| e.to_string())
        },
        async {
            create_client_stdin_connection_with_identity(info, session_id, identity)
                .await
                .map_err(|e| e.to_string())
        },
        async {
            create_client_control_connection(info, session_id)
                .await
                .map_err(|e| e.to_string())
        },
    )?;
    Ok((iopub, shell, control, stdin))
}

/// Reads iopub for the session's life, passing each message to the cell
/// whose request it answers.
fn spawn_router(mut iopub: ClientIoPubConnection, route: Route, group: Group) {
    tokio::spawn(async move {
        let mut failures = 0;
        let mut drain_until: Option<Instant> = None;
        loop {
            let read = match drain_until {
                Some(until) => match tokio::time::timeout_at(until.into(), iopub.read()).await {
                    Ok(r) => r,
                    Err(_) => break,
                },
                None => tokio::select! {
                    r = iopub.read() => r,
                    () = group.wait() => {
                        drain_until = Some(Instant::now() + IOPUB_DRAIN);
                        continue;
                    }
                },
            };
            match read {
                Ok(msg) => {
                    failures = 0;
                    let parent = msg.parent_header.as_ref().map(|h| h.msg_id.clone());
                    let target = route
                        .lock()
                        .as_ref()
                        .filter(|(id, _)| Some(id) == parent.as_ref())
                        .map(|(_, tx)| tx.clone());
                    if let Some(tx) = target {
                        let _ = tx.send(msg);
                    }
                }
                // One bad message is skipped; a channel that only fails is
                // gone, and a kernel without one is no use.
                Err(_) => {
                    failures += 1;
                    if failures >= IOPUB_FAILURES {
                        group.kill();
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        }
        // Dropping the sender ends a running cell.
        route.lock().take();
    });
}

/// The shell reply to request `id`, skipping replies to older requests and
/// messages that don't parse. `None` once the channel is gone.
async fn reply_to(shell: &mut ClientShellConnection, id: &str) -> Option<JupyterMessage> {
    let mut failures = 0;
    loop {
        match shell.read().await {
            Ok(msg) => {
                failures = 0;
                if msg.parent_header.as_ref().is_some_and(|h| h.msg_id == id) {
                    return Some(msg);
                }
            }
            Err(RuntimeError::ZmqError(_) | RuntimeError::IoError(_)) => return None,
            // One odd message doesn't make the kernel useless.
            Err(_) => {
                failures += 1;
                if failures >= SHELL_FAILURES {
                    return None;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notebook::kernels;
    use std::sync::Mutex as StdMutex;

    #[test]
    fn only_dotted_names_are_looked_up() {
        for name in ["f", "df.merge", "pd.read_csv", "_x.y2", "é.ü"] {
            assert!(is_dotted_name(name), "{name}");
        }
        for code in [
            "",
            "f()",
            "a.",
            ".a",
            "a..b",
            "a[0].b",
            "2x",
            "a b",
            "__import__('os').system",
        ] {
            assert!(!is_dotted_name(code), "{code}");
        }
    }

    async fn python(cwd: &Path, conn: &Path) -> Option<Session> {
        python_in(cwd, conn, &Groups::default()).await
    }

    async fn python_in(cwd: &Path, conn: &Path, groups: &Groups) -> Option<Session> {
        kernel_in("python", cwd, conn, groups).await
    }

    async fn kernel_in(
        language: &str,
        cwd: &Path,
        conn: &Path,
        groups: &Groups,
    ) -> Option<Session> {
        let found = kernels::scan(&kernels::data_dirs());
        let Some(kernel) = kernels::pick(&found, language).cloned() else {
            eprintln!("skipped: no {language} kernel installed");
            return None;
        };
        let path = std::env::var_os("PATH").unwrap_or_default();
        Some(
            Session::start(kernel, cwd, &path, conn, groups)
                .await
                .expect("kernel starts"),
        )
    }

    fn collect() -> (
        Arc<StdMutex<Vec<CellOutput>>>,
        impl Fn(CellOutput) -> bool + Send + Sync,
    ) {
        let got = Arc::new(StdMutex::new(Vec::new()));
        let sink = got.clone();
        (got, move |o| {
            sink.lock().unwrap().push(o);
            true
        })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_kernel_whose_port_was_taken_is_started_again_not_waited_for() {
        let (dir, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        // As ipykernel can: says so, and hangs rather than exit.
        let script = dir.path().join("kernel.sh");
        std::fs::write(&script, "echo starts >> \"$0.log\"\necho 'zmq.error.ZMQError: Address already in use' >&2\nsleep 60\n").unwrap();
        let spec: jupyter_protocol::JupyterKernelspec = serde_json::from_value(serde_json::json!({
            "argv": ["/bin/sh", script, "{connection_file}"],
            "display_name": "Clash",
            "language": "python",
        }))
        .unwrap();
        let kernel = Kernel {
            name: "clash".into(),
            dir: dir.path().into(),
            spec,
            language: "python".into(),
        };
        let started = Instant::now();
        let path = std::env::var_os("PATH").unwrap_or_default();
        let e = Session::start(kernel, dir.path(), &path, conn.path(), &Groups::default())
            .await
            .err()
            .expect("it can't start");
        assert!(e.contains("took one of the kernel's ports"), "{e}");
        assert!(started.elapsed() < Duration::from_secs(50));
        let log = std::fs::read_to_string(dir.path().join("kernel.sh.log")).unwrap();
        assert_eq!(log.lines().count(), START_TRIES as usize);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_display_handle_updates_its_display() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        let code =
            "from IPython.display import display\nh = display('a', display_id=True)\nh.update('b')";
        assert_eq!(s.execute(1, code, &out).await.1, CellStatus::Ok);
        let shown: Vec<(bool, String)> = got
            .lock()
            .unwrap()
            .iter()
            .filter_map(|o| match o {
                CellOutput::Display { update, output, .. } => match &**output {
                    CellOutput::Value { text, .. } => Some((*update, text.clone())),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        assert_eq!(shown, [(false, "'a'".into()), (true, "'b'".into())]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn input_asks_under_the_cell_and_gets_the_typed_line() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let s = Arc::new(s);
        let got = Arc::new(StdMutex::new(Vec::new()));
        let (sink, answerer) = (got.clone(), s.clone());
        let out = move |o: CellOutput| {
            if let CellOutput::Input { password, .. } = &o {
                answerer.answer(
                    1,
                    if *password {
                        "secret".into()
                    } else {
                        "hi".into()
                    },
                );
            }
            sink.lock().unwrap().push(o);
            true
        };
        let code = "import getpass\nm = input('Say: ')\np = getpass.getpass('Key: ')\nprint(m * 2, len(p))";
        assert_eq!(s.execute(1, code, &out).await.1, CellStatus::Ok);
        let got = got.lock().unwrap().clone();
        let asked: Vec<_> = got
            .iter()
            .filter_map(|o| match o {
                CellOutput::Input { prompt, password } => Some((prompt.as_str(), *password)),
                _ => None,
            })
            .collect();
        assert_eq!(asked, [("Say: ", false), ("Key: ", true)]);
        let printed: String = got
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(printed, "Say: hi\nKey: \nhihi 6\n");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_cell_waiting_for_input_can_be_stopped() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let s = Arc::new(s);
        let stopper = s.clone();
        let out = move |o: CellOutput| {
            if matches!(o, CellOutput::Input { .. }) {
                let stopper = stopper.clone();
                tokio::spawn(async move { stopper.interrupt(1).await });
            }
            true
        };
        let ran =
            tokio::time::timeout(Duration::from_secs(10), s.execute(1, "input()", &out)).await;
        assert_eq!(ran.expect("it stops").1, CellStatus::Stopped);
        let (_, out) = collect();
        assert_eq!(s.execute(2, "1", &out).await.1, CellStatus::Ok);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_parked_input_cell_frees_the_kernel_and_runs_again_answered() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let s = Arc::new(s);
        let got = Arc::new(StdMutex::new(Vec::new()));
        let (sink, parker) = (got.clone(), s.clone());
        let out = move |o: CellOutput| {
            if matches!(o, CellOutput::Input { .. }) {
                let parker = parker.clone();
                tokio::spawn(async move { assert!(parker.park(1).await) });
            }
            sink.lock().unwrap().push(o);
            true
        };
        let code = "print('before')\nn = input('N: ')\nprint(int(n) + 1)";
        let ran = tokio::time::timeout(Duration::from_secs(10), s.execute(1, code, &out)).await;
        assert_eq!(ran.expect("it is set aside").1, CellStatus::Asking);
        // Its interrupt shows no KeyboardInterrupt.
        assert!(
            !got.lock()
                .unwrap()
                .iter()
                .any(|o| matches!(o, CellOutput::Error { .. }))
        );
        // The kernel is free for the next cell, and no longer parks it.
        let (next, out) = collect();
        assert_eq!(s.execute(2, "print('next')", &out).await.1, CellStatus::Ok);
        assert!(next.lock().unwrap().iter().any(|o| matches!(
            o,
            CellOutput::Stream { stderr: false, text, .. } if text == "next\n"
        )));
        assert!(!s.park(1).await);
        // Run again with the typed line, the prompt is answered without asking.
        let (again, out) = collect();
        let (_, status, _) = s.execute_answering(3, code, vec!["41".into()], &out).await;
        assert_eq!(status, CellStatus::Ok);
        let again = again.lock().unwrap().clone();
        assert!(!again.iter().any(|o| matches!(o, CellOutput::Input { .. })));
        let printed: String = again
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(printed, "before\nN: 41\n42\n");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rust_reruns_keep_panics_after_stdout() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = kernel_in("rust", cwd.path(), conn.path(), &Groups::default()).await else {
            return;
        };
        let code = super::super::rust_source::wrap_rust_program(
            r#"fn main() { println!("Success!"); panic!("still failed"); }"#,
        )
        .unwrap();
        for run in 1..=8 {
            let (got, out) = collect();
            let (_, status, panic) = s.execute_answering(run, &code, vec![], &out).await;
            assert_eq!(status, CellStatus::Error, "run {run}");
            assert!(panic.unwrap().text.contains("still failed"), "run {run}");
            assert!(
                got.lock().unwrap().iter().any(|o| matches!(
                    o, CellOutput::Stream { stderr: false, text, .. } if text.contains("Success!")
                )),
                "run {run}"
            );
        }
        let (_, out) = collect();
        let (_, status, panic) = s.execute_answering(9, "let x = 1;", vec![], &out).await;
        assert_eq!(status, CellStatus::Ok);
        assert!(panic.is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_rust_program_that_ends_the_kernel_process_keeps_what_it_printed() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = kernel_in("rust", cwd.path(), conn.path(), &Groups::default()).await else {
            return;
        };
        for (run, (code, printed)) in [
            ("println!(\"before\"); std::process::exit(3);", "before\n"),
            ("let y: i32 = \"a\";", ""),
        ]
        .into_iter()
        .enumerate()
        {
            let (got, out) = collect();
            let (_, status, panic) = s
                .execute_answering(run as u32 + 1, code, vec![], &out)
                .await;
            assert_eq!(status, CellStatus::Error, "{code}");
            assert!(panic.is_none(), "{code}");
            let got = got.lock().unwrap();
            let streamed: String = got
                .iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(streamed, printed, "{got:?}");
            assert!(got.iter().any(|o| matches!(o, CellOutput::Error { .. })));
        }
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cells_share_variables_and_values_show() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        assert_eq!(s.execute(1, "x = 41", &out).await.1, CellStatus::Ok);
        let (count, status) = s.execute(2, "print(x + 1)\nx * 2", &out).await;
        assert_eq!(status, CellStatus::Ok);
        assert_eq!(count, Some(2));
        let got = got.lock().unwrap().clone();
        assert!(
            got.iter().any(|o| matches!(
                o,
                CellOutput::Stream { stderr: false, text, .. } if text == "42\n"
            )),
            "{got:?}"
        );
        assert!(
            got.iter()
                .any(|o| matches!(o, CellOutput::Value { text, .. } if text == "82")),
            "{got:?}"
        );
        s.shutdown().await;
        assert!(s.is_dead());
        // Nothing written where the kernel ran (the note's folder).
        assert_eq!(std::fs::read_dir(cwd.path()).unwrap().count(), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn every_expression_on_its_own_line_shows_not_only_the_last() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        let (_, status) = s.execute(1, "'one'\nx = 2\n'two'\nx * 3", &out).await;
        assert_eq!(status, CellStatus::Ok);
        let values: Vec<_> = got
            .lock()
            .unwrap()
            .iter()
            .filter_map(|o| match o {
                CellOutput::Value { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(values, ["'one'", "'two'", "6"]);
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_error_cell_shows_its_error_as_a_line_and_runs() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let run = |id, code: &'static str| {
            let s = &s;
            async move {
                let (got, out) = collect();
                let status = s.execute(id, code, &out).await.1;
                let got = got.lock().unwrap().clone();
                (status, got)
            }
        };
        // The kernel can flush the newline separately from the message.
        let stdout = |got: &[CellOutput]| -> String {
            got.iter()
                .map(|output| match output {
                    CellOutput::Stream {
                        stderr: false,
                        text,
                        lines: None,
                        tail: None,
                    } => text.as_str(),
                    other => panic!("unexpected output: {other:?}"),
                })
                .collect()
        };
        let (status, got) = run(1, "%%error\nprint(nope)").await;
        assert_eq!(status, CellStatus::Ok);
        assert_eq!(stdout(&got), "NameError: name 'nope' is not defined\n");
        let (status, got) = run(2, "%%error SyntaxError\nprint((1)").await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert!(
            got.iter().all(|o| !matches!(o, CellOutput::Error { .. })),
            "{got:?}"
        );
        // Without an error, or with another kind, the cell fails.
        let (status, got) = run(3, "%%error\nx = 1").await;
        assert_eq!(status, CellStatus::Error, "{got:?}");
        let (status, _) = run(4, "%%error TypeError\nprint(nope)").await;
        assert_eq!(status, CellStatus::Error);
        // Infinite loops stop quickly via step limit without flooding output.
        let (status, got) = run(5, "%%error\nwhile True:\n    pass").await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert_eq!(stdout(&got), "TimeoutError: stopped after 10,000 steps\n");
        let (status, got) = run(
            6,
            "%%error TimeoutError\nx = 1\nwhile x <= 5:\n    print(x)",
        )
        .await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert_eq!(
            stdout(&got),
            "1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n...\nTimeoutError: stopped after 10,000 steps\n"
        );
        // Captured stdout implements standard TextIOBase methods (e.g. for pytest).
        let (status, got) = run(
            7,
            "%%error RuntimeError\nimport sys\nassert not sys.stdout.isatty()\nassert sys.stdout.writable()\nassert sys.stdout.encoding == 'utf-8'\nraise RuntimeError('boom')",
        )
        .await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert_eq!(stdout(&got), "RuntimeError: boom\n");
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failing_shell_escape_fails_the_cell_without_a_traceback() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let run = |id, code: &'static str| {
            let s = &s;
            async move {
                let (got, out) = collect();
                let status = s.execute(id, code, &out).await.1;
                let got = got.lock().unwrap().clone();
                (status, got)
            }
        };
        let text = |got: &[CellOutput]| -> String {
            got.iter()
                .filter_map(|o| match o {
                    CellOutput::Stream { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect()
        };

        // A failing bare `!cmd` fails the cell, prints its output, omits any Python
        // traceback, and stops later statements in the cell.
        let (status, got) = run(1, "!sh -c 'echo boom; exit 1'\nprint('after')").await;
        assert_eq!(status, CellStatus::Error, "{got:?}");
        assert!(
            got.iter().all(|o| !matches!(o, CellOutput::Error { .. })),
            "{got:?}"
        );
        assert_eq!(text(&got), "boom\n");

        // A succeeding `!cmd` (including local `$var` expansion inside a function) is Ok.
        let (status, got) = run(2, "def f():\n    word = 'hi'\n    !echo $word\nf()").await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert_eq!(text(&got), "hi\n");

        // Capturing output (`out = !cmd`) keeps IPython's behaviour and does not fail the cell.
        let (status, got) = run(3, "out = !sh -c 'echo kept; exit 1'\nprint(out[0])").await;
        assert_eq!(status, CellStatus::Ok, "{got:?}");
        assert_eq!(text(&got), "kept\n");

        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_bare_writefile_name_is_a_module_and_rewritten_modules_reimport() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        for (id, code) in [
            (1, "%%writefile pizza\nsize = 12"),
            (2, "import pizza\nprint(pizza.size)"),
            (3, "%%writefile pizza\nsize = 16"),
            (4, "import pizza\nprint(pizza.size)"),
            // Written another way, a module is still imported afresh.
            (5, "open('pizza.py', 'w').write('size = 18')"),
            (6, "import pizza\nprint(pizza.size)"),
        ] {
            assert_eq!(
                s.execute(id, code, &out).await.1,
                CellStatus::Ok,
                "{:?}",
                got.lock().unwrap()
            );
        }
        let printed: Vec<_> = got
            .lock()
            .unwrap()
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } if !text.contains("pizza") => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(printed, ["12\n", "16\n", "18\n"]);
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn writefile_downloads_a_url_body() {
        use tokio::io::AsyncWriteExt;

        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1));
                    let (status, body) = match path {
                        Some("/alice.txt") => ("200 OK", "Down the rabbit-hole.\n"),
                        Some("/more.txt") => ("200 OK", "Curiouser and curiouser.\n"),
                        _ => ("404 Not Found", "not found"),
                    };
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        });

        let (got, out) = collect();
        let write_cmd = format!("%%writefile alice.txt\n\nhttp://127.0.0.1:{port}/alice.txt\n");
        let (_, status) = s.execute(1, &write_cmd, &out).await;
        assert_eq!(status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        assert_eq!(
            std::fs::read_to_string(cwd.path().join("alice.txt")).unwrap(),
            "Down the rabbit-hole.\n"
        );

        let append_cmd = format!("%%writefile -a alice.txt\nhttp://127.0.0.1:{port}/more.txt");
        let (_, status) = s.execute(2, &append_cmd, &out).await;
        assert_eq!(status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        assert_eq!(
            std::fs::read_to_string(cwd.path().join("alice.txt")).unwrap(),
            "Down the rabbit-hole.\nCuriouser and curiouser.\n"
        );

        let missing_cmd = format!("%%writefile missing.txt\nhttp://127.0.0.1:{port}/missing.txt");
        let (_, status) = s.execute(3, &missing_cmd, &out).await;
        assert_eq!(status, CellStatus::Error, "{:?}", got.lock().unwrap());
        assert!(!cwd.path().join("missing.txt").exists());

        server.abort();
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn markdown_latex_and_html_cells_show_as_markup() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        for (id, code, mime) in [
            (1, "%%markdown\n# Hi", "text/markdown"),
            (2, "%%latex\n$x^2$", "text/latex"),
            (3, "%%html\n<b>x</b>", "text/html"),
        ] {
            let (got, out) = collect();
            assert_eq!(s.execute(id, code, &out).await.1, CellStatus::Ok);
            let got = got.lock().unwrap().clone();
            assert!(
                matches!(&got[..], [CellOutput::Markup { mime: m, .. }] if m == mime),
                "{code}: {got:?}"
            );
        }
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_long_print_loop_shows_its_first_lines_then_a_cut() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        let code = "for i in range(1, 50_001):\n    print(i)";
        assert_eq!(s.execute(1, code, &out).await.1, CellStatus::Ok);
        let got = got.lock().unwrap().clone();
        let text: String = got
            .iter()
            .filter_map(|o| match o {
                CellOutput::Stream { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text.lines().count(), crate::run::LINE_LIMIT);
        assert!(text.ends_with("\n5000\n"), "{}", &text[text.len() - 20..]);
        assert_eq!(got.last(), Some(&CellOutput::Truncated));
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_error_after_a_long_print_loop_still_shows() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        let code = "for i in range(6_000):\n    print(i)\nraise ValueError('late')";
        assert_eq!(s.execute(1, code, &out).await.1, CellStatus::Error);
        assert!(got.lock().unwrap().iter().any(
            |o| matches!(o, CellOutput::Error { name, message, .. } if name == "ValueError" && message == "late")
        ));
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn interrupt_stops_a_long_cell_and_keeps_variables() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let s = Arc::new(s);
        let (_, out) = collect();
        s.execute(1, "kept = 7", &out).await;
        let (started, mut on) = tokio::sync::mpsc::unbounded_channel();
        let stopper = s.clone();
        tokio::spawn(async move {
            on.recv().await.unwrap();
            stopper.interrupt(2).await;
        });
        let signal = move |_| started.send(()).is_ok();
        assert_eq!(
            s.execute(
                2,
                "import time\nprint('on', flush=True)\nwhile True: time.sleep(0.05)",
                &signal
            )
            .await
            .1,
            CellStatus::Stopped
        );
        let (got, out) = collect();
        assert_eq!(s.execute(3, "kept", &out).await.1, CellStatus::Ok);
        assert!(
            got.lock()
                .unwrap()
                .iter()
                .any(|o| matches!(o, CellOutput::Value { text, .. } if text == "7"))
        );
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn every_cell_stopped_before_it_is_sent_is_skipped() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        s.interrupt(5).await;
        s.interrupt(6).await;
        let (got, out) = collect();
        for cell in [5, 6] {
            assert_eq!(
                s.execute(cell, "print('ran')", &out).await.1,
                CellStatus::Stopped
            );
        }
        assert!(got.lock().unwrap().is_empty());
        assert_eq!(s.execute(7, "print('next')", &out).await.1, CellStatus::Ok);
        // The stop was used up: the same cell runs next time.
        assert_eq!(s.execute(5, "print('ran')", &out).await.1, CellStatus::Ok);
        s.shutdown().await;
    }

    #[test]
    fn random_hex_is_32_hex_digits_and_differs() {
        let (a, b) = (
            super::super::random_hex::<16>(),
            super::super::random_hex::<16>(),
        );
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_cell_ended_by_shutdown_is_stopped_not_died() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let s = Arc::new(s);
        let (started, mut on) = tokio::sync::mpsc::unbounded_channel();
        let closer = s.clone();
        tokio::spawn(async move {
            on.recv().await.unwrap();
            closer.shutdown().await;
        });
        let signal = move |_| started.send(()).is_ok();
        let ended = tokio::time::timeout(
            Duration::from_secs(10),
            s.execute(
                1,
                "import time\nprint('on', flush=True)\nwhile True: time.sleep(0.05)",
                &signal,
            ),
        )
        .await;
        assert_eq!(ended.expect("doesn't hang").1, CellStatus::Stopped);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_kernel_that_exits_mid_cell_reports_died() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (_, out) = collect();
        let ended = tokio::time::timeout(
            Duration::from_secs(10),
            s.execute(1, "import os\nos._exit(1)", &out),
        )
        .await;
        assert_eq!(ended.expect("doesn't hang").1, CellStatus::Died);
        assert!(s.is_dead());
        // Its connection and pid files went with it.
        assert_eq!(std::fs::read_dir(conn.path()).unwrap().count(), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn output_just_before_a_crash_is_kept() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python(cwd.path(), conn.path()).await else {
            return;
        };
        let (got, out) = collect();
        let (_, status) = s
            .execute(
                1,
                "print('last words', flush=True)\nimport os, time\ntime.sleep(0.01)\nos._exit(1)",
                &out,
            )
            .await;
        assert_eq!(status, CellStatus::Died);
        assert!(
            got.lock().unwrap().iter().any(|o| matches!(
                o,
                CellOutput::Stream { stderr: false, text, .. } if text == "last words\n"
            )),
            "{:?}",
            got.lock().unwrap()
        );
    }

    /// Runs `code` in `language`'s kernel, then completes each of `words`
    /// and says, by match, whether the kernel called it a variable.
    async fn variables_after(
        language: &str,
        code: &str,
        words: &[&str],
    ) -> Option<Vec<(String, bool)>> {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let s = kernel_in(language, cwd.path(), conn.path(), &Groups::default()).await?;
        let (_, out) = collect();
        let (first, status) = s.execute(1, code, &out).await;
        assert_eq!(status, CellStatus::Ok);
        let mut said = Vec::new();
        for word in words {
            let found = s.complete(word, word.len(), true).await.expect("an answer");
            let flags = found.variables.clone().expect("the kernel says");
            said.extend(found.matches.into_iter().zip(flags));
        }
        // Asking ran nothing a cell counts (IJulia counts every request).
        let (next, _) = s.execute(2, "1", &out).await;
        if language != "julia" {
            assert_eq!(next, first.map(|n| n + 1), "{language}");
        }
        s.shutdown().await;
        Some(said)
    }

    fn variable(said: &[(String, bool)], name: &str) -> Option<bool> {
        said.iter().find(|(m, _)| m == name).map(|(_, v)| *v)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn completions_say_which_names_python_cells_made() {
        let code = "import math\nfrom math import sqrt, pi\nfrom cmath import *\nframe_count = 3\ndef frame_area(): pass";
        let Some(said) =
            variables_after("python", code, &["fr", "sq", "ma", "pr", "pi", "inf"]).await
        else {
            return;
        };
        assert_eq!(variable(&said, "frame_count"), Some(true), "{said:?}");
        assert_eq!(variable(&said, "frame_area"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "sqrt"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "math"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "pi"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "print"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "infj"), Some(false), "{said:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn completions_say_which_names_r_cells_made() {
        let Some(said) = variables_after("r", "frame_count <- 3", &["frame_c", "prin"]).await
        else {
            return;
        };
        assert_eq!(variable(&said, "frame_count"), Some(true), "{said:?}");
        assert_eq!(variable(&said, "print"), Some(false), "{said:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn completions_say_which_names_julia_cells_made() {
        let Some(said) = variables_after(
            "julia",
            "using LinearAlgebra\nglobal frame_unset\nframe_count = 3",
            &["frame_c", "printl", "LinearA"],
        )
        .await
        else {
            return;
        };
        assert_eq!(variable(&said, "frame_count"), Some(true), "{said:?}");
        assert_eq!(variable(&said, "println"), Some(false), "{said:?}");
        assert_eq!(variable(&said, "LinearAlgebra"), Some(false), "{said:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_cut_off_jedi_cache_file_is_parsed_again() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let Some(s) = python_in(cwd.path(), conn.path(), &Groups::default()).await else {
            return;
        };
        let (got, out) = collect();
        let code = r#"
import parso, parso.cache, pathlib
pathlib.Path("m.py").write_text("x = 1\n")
def parse():
    parso.cache.parser_cache.clear()
    return parso.load_grammar().parse(path="m.py", cache=True, cache_path=pathlib.Path("cache")).get_code()
first = parse()
[saved] = pathlib.Path("cache").rglob("*.pkl")
whole = saved.stat().st_size
saved.write_bytes(saved.read_bytes()[:20])
assert parse() == first
assert saved.stat().st_size == whole
"#;
        let (_, status) = s.execute(1, code, &out).await;
        assert_eq!(status, CellStatus::Ok, "{:?}", got.lock().unwrap());
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn completions_say_which_are_calls_and_leave_magics_out() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let groups = Groups::default();
        let Some(s) = python_in(cwd.path(), conn.path(), &groups).await else {
            return;
        };
        let (_, out) = collect();
        let code = "class Box:\n    width = 1\n    def area(self): return 1\n    def grow(self, by): pass\nb = Box()";
        s.execute(1, code, &out).await;
        let found = s.complete("b.", 2, false).await.expect("an answer");
        let call = |name: &str| {
            found
                .matches
                .iter()
                .position(|m| m == name)
                .map(|i| found.calls[i])
        };
        assert_eq!(call("area"), Some(Some(false)), "{found:?}");
        assert_eq!(call("grow"), Some(Some(true)), "{found:?}");
        assert_eq!(call("width"), Some(None), "{found:?}");
        let printing = s.complete("pr", 2, true).await.expect("an answer");
        assert!(printing.matches.contains(&"print".into()), "{printing:?}");
        assert!(
            !printing.matches.iter().any(|m| m.starts_with('%')),
            "{printing:?}"
        );
        // Places are in UTF-16 units, as the editor counts: the emoji is two.
        let wide = s
            .complete("s = \"😀\"\ns.up", 13, false)
            .await
            .expect("an answer");
        assert_eq!(wide.from, 11);
        assert!(wide.matches.contains(&"upper".into()), "{wide:?}");
        // Keys are told from what else a subscript's quotes turn up.
        s.execute(2, "d = {'first name': 1}\nl = [1]", &out).await;
        let key = s.complete("d[\"\"]", 3, false).await.expect("an answer");
        assert_eq!(key.matches, ["first name"], "{key:?}");
        assert_eq!(key.keys, [true], "{key:?}");
        let list = s.complete("l[\"", 3, false).await.expect("an answer");
        assert!(!list.keys.contains(&true), "{list:?}");
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn arguments_say_what_values_a_parameter_allows() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let groups = Groups::default();
        let Some(s) = python_in(cwd.path(), conn.path(), &groups).await else {
            return;
        };
        let (_, out) = collect();
        let code = "from typing import Literal\nclass T:\n    def join(self, other, how: Literal['inner', 'left'] = 'left', *, sort=False, n: 'int | None' = None):\n        \"\"\"\n        Parameters\n        ----------\n        n : {1, 2, 3}\n        \"\"\"\nt = T()";
        s.execute(1, code, &out).await;
        let args = s.arguments("t.join").await.expect("an answer");
        let names: Vec<_> = args
            .iter()
            .map(|a| (a.name.as_str(), a.kind.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("other", "either"),
                ("how", "either"),
                ("sort", "keyword"),
                ("n", "keyword")
            ]
        );
        assert_eq!(
            args[1].values,
            ["\"left\"", "\"inner\""],
            "the default first"
        );
        assert_eq!(args[2].values, ["False", "True"]);
        assert_eq!(args[3].values, ["1", "2", "3"], "from the docstring");
        assert!(s.arguments("t.nothing").await.is_none());
        assert!(s.arguments("t.join()").await.is_none(), "never called");
        // A cell may define it anew.
        s.execute(
            2,
            "class T:\n    def join(self, mode: bool): pass\nt = T()",
            &out,
        )
        .await;
        let again = s.arguments("t.join").await.expect("an answer");
        assert_eq!(again[0].name, "mode");
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_running_cell_is_not_kept_waiting_by_completion() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let groups = Groups::default();
        let Some(s) = python_in(cwd.path(), conn.path(), &groups).await else {
            return;
        };
        let s = Arc::new(s);
        let (started, mut on) = tokio::sync::mpsc::unbounded_channel();
        let running = {
            let s = s.clone();
            tokio::spawn(async move {
                let out = move |_| started.send(()).is_ok();
                let code = "import time\nprint('on', flush=True)\ntime.sleep(60)";
                s.execute(1, code, &out).await
            })
        };
        on.recv().await.unwrap();
        let asked = Instant::now();
        assert!(s.complete("tim", 3, true).await.is_none());
        assert!(asked.elapsed() < COMPLETE_LIMIT);
        s.interrupt(1).await;
        assert_eq!(running.await.unwrap().1, CellStatus::Stopped);
        s.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_shell_message_that_does_not_parse_is_skipped() {
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let (ports, listeners) = peek_ports_with_listeners(ip, 5).await.unwrap();
        drop(listeners);
        let info = ConnectionInfo {
            ip: ip.to_string(),
            transport: Transport::TCP,
            shell_port: ports[0],
            iopub_port: ports[1],
            stdin_port: ports[2],
            control_port: ports[3],
            hb_port: ports[4],
            key: super::super::random_hex::<16>(),
            signature_scheme: "hmac-sha256".into(),
            kernel_name: None,
        };
        let mut kernel = jupyter_zmq_client::create_kernel_shell_connection(&info, "kernel")
            .await
            .unwrap();
        let identity = peer_identity_for_session("client").unwrap();
        let mut shell = create_client_shell_connection_with_identity(&info, "client", identity)
            .await
            .unwrap();
        let request: JupyterMessage = ExecuteRequest::new("1".into()).into();
        let id = request.header.msg_id.clone();
        shell.send(request).await.unwrap();
        let request = kernel.read().await.unwrap();
        // An execute_reply whose content isn't one, then a good message.
        let garbled = jupyter_protocol::UnknownMessage {
            msg_type: "execute_reply".into(),
            content: serde_json::json!({ "status": 5 }),
        };
        kernel
            .send(JupyterMessage::new(garbled, Some(&request)))
            .await
            .unwrap();
        kernel
            .send(JupyterMessage::new(KernelInfoRequest {}, Some(&request)))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(5), reply_to(&mut shell, &id))
            .await
            .expect("doesn't hang");
        assert_eq!(
            reply.map(|m| m.header.msg_type),
            Some("kernel_info_request".into())
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_kernel_that_cannot_start_says_why_and_leaves_nothing() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let spec = serde_json::from_value(serde_json::json!({
            "argv": ["/bin/sh", "-c", "echo no such module >&2; exit 3", "{connection_file}"],
            "display_name": "Broken",
            "language": "python",
        }))
        .unwrap();
        let kernel = Kernel {
            name: "broken".into(),
            dir: conn.path().into(),
            spec,
            language: "python".into(),
        };
        let path = std::env::var_os("PATH").unwrap_or_default();
        let groups = Groups::default();
        let err = match Session::start(kernel, cwd.path(), &path, conn.path(), &groups).await {
            Ok(_) => panic!("started"),
            Err(e) => e,
        };
        assert!(
            err.contains("exited while starting") && err.contains("no such module"),
            "{err}"
        );
        assert_eq!(std::fs::read_dir(conn.path()).unwrap().count(), 0);
        // Its group leaves the registry once the exit watcher has seen it go.
        let deadline = Instant::now() + Duration::from_secs(20);
        while !groups.lock().is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(groups.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_live_kernel_is_registered_with_a_pid_file_until_it_ends() {
        let (cwd, conn) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let groups = Groups::default();
        let Some(s) = python_in(cwd.path(), conn.path(), &groups).await else {
            return;
        };
        assert_eq!(
            *groups.lock(),
            HashMap::from([(s.group.pgid, s.connection.clone())])
        );
        let pid = super::super::leftovers::pid_file(&s.connection);
        assert_eq!(
            std::fs::read_to_string(&pid).unwrap(),
            format!("{} {}\n", s.group.pgid, std::process::id())
        );
        // ipykernel watches the process JPY_PARENT_PID names.
        let (got, out) = collect();
        s.execute(1, "import os\nos.environ['JPY_PARENT_PID']", &out)
            .await;
        let expected_pid = format!("'{}'", std::process::id());
        assert!(
            got.lock()
                .unwrap()
                .iter()
                .any(|o| matches!(o, CellOutput::Value { text, .. } if text == &expected_pid)),
            "{:?}",
            got.lock().unwrap()
        );
        s.shutdown().await;
        assert!(groups.lock().is_empty());
        assert!(!pid.exists());
        assert_eq!(std::fs::read_dir(conn.path()).unwrap().count(), 0);
    }
}
