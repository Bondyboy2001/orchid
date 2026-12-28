//! Language servers for source files' completion: which server a file's
//! language has and the project folder it works in, and the server's
//! process, its stdio piped to the UI a message (JSON-RPC, without LSP's
//! `Content-Length` header) at a time, after an empty one once it has
//! started (installing it can take minutes, which no request should wait
//! out). The protocol itself lives in the UI.
//!
//! Servers come from the login PATH. ty (Python), gopls (Go) and
//! LanguageServer.jl (Julia) are installed the first time if not, and
//! rust-analyzer as a rustup component:
//!
//! language-servers/
//!   python/   venv with ty
//!   go/bin/   gopls
//!   julia/    project with LanguageServer
//!
//! What a server makes for itself stays out of the vault: rust-analyzer's
//! `cargo check` builds under the cache, clangd keeps no index.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;

use crate::folder_env::folder_python;
use crate::languages::RUST_EDITION;
use crate::run::read_ahead::ServedLean;
use crate::run::{find_program, kill_group};
use crate::stderr::{STDERR_TAIL, stderr_tail};
use crate::tool_env::{READY, install_tool, venv_bin};
use orchid_api::error::{CmdError, CmdResult};

/// The language server for a file, and where it works.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LspServer {
    /// Which server (`python`, `rust`, `clangd`…): `lsp_start` takes it.
    pub server: String,
    /// The project folder it works in (absolute): the nearest above the
    /// file with the language's project file, else the vault's.
    pub root: String,
    /// The file, absolute.
    pub file: String,
    /// The file's LSP language id (`python`, `cpp`, `typescriptreact`…).
    pub language_id: String,
    /// Files with the same key share a server.
    pub key: String,
    /// Settings for the server beyond its usual ones (JSON), if any: a
    /// Rust file in no crate is described as a crate of its own.
    pub settings: Option<String>,
}

/// How a server ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct LspExit {
    /// Exit code; null if it was killed by a signal.
    pub code: Option<i32>,
    /// The end of what it printed to stderr.
    pub stderr: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Server {
    Python,
    Rust,
    Clangd,
    Go,
    Julia,
    Deno,
    Swift,
    Lua,
    Zig,
    Lean,
}

/// A server: the file extensions it serves (each with its language id),
/// and the files that mark a project's folder.
struct Spec {
    server: Server,
    name: &'static str,
    languages: &'static [(&'static str, &'static str)],
    markers: &'static [&'static str],
}

const SPECS: &[Spec] = &[
    Spec {
        server: Server::Python,
        name: "python",
        languages: &[("py", "python"), ("pyi", "python")],
        markers: &["pyproject.toml", "ty.toml", "setup.py", "setup.cfg"],
    },
    Spec {
        server: Server::Rust,
        name: "rust",
        languages: &[("rs", "rust")],
        markers: &["Cargo.toml"],
    },
    Spec {
        server: Server::Clangd,
        name: "clangd",
        languages: &[
            ("c", "c"),
            ("h", "c"),
            ("cc", "cpp"),
            ("cpp", "cpp"),
            ("cxx", "cpp"),
            ("hh", "cpp"),
            ("hpp", "cpp"),
            ("hxx", "cpp"),
            ("mm", "objective-cpp"),
        ],
        markers: &[
            "compile_commands.json",
            "compile_flags.txt",
            ".clangd",
            "CMakeLists.txt",
        ],
    },
    Spec {
        server: Server::Go,
        name: "go",
        languages: &[("go", "go")],
        markers: &["go.work", "go.mod"],
    },
    Spec {
        server: Server::Julia,
        name: "julia",
        languages: &[("jl", "julia")],
        markers: &["Project.toml"],
    },
    Spec {
        server: Server::Deno,
        name: "deno",
        languages: &[
            ("js", "javascript"),
            ("mjs", "javascript"),
            ("cjs", "javascript"),
            ("jsx", "javascriptreact"),
            ("ts", "typescript"),
            ("mts", "typescript"),
            ("cts", "typescript"),
            ("tsx", "typescriptreact"),
        ],
        markers: &["deno.json", "deno.jsonc", "package.json", "tsconfig.json"],
    },
    Spec {
        server: Server::Swift,
        name: "swift",
        languages: &[("swift", "swift")],
        markers: &["Package.swift"],
    },
    Spec {
        server: Server::Lua,
        name: "lua",
        languages: &[("lua", "lua")],
        markers: &[".luarc.json"],
    },
    Spec {
        server: Server::Zig,
        name: "zig",
        languages: &[("zig", "zig")],
        markers: &["build.zig"],
    },
    Spec {
        server: Server::Lean,
        name: "lean",
        languages: &[("lean", "lean4")],
        markers: &["lakefile.toml", "lakefile.lean", "lean-toolchain"],
    },
];

/// The languages whose notebook cells get a server.
pub const CELL_LANGUAGES: &[&str] = &["python", "julia", "rust", "javascript", "typescript"];

/// The extensions of the files that have a server.
pub fn extensions() -> impl Iterator<Item = &'static str> {
    SPECS
        .iter()
        .flat_map(|s| s.languages.iter().map(|(ext, _)| *ext))
}

/// The server for `file` (absolute, inside `vault`), if its language has one.
/// `path` is the PATH its toolchain is looked up on.
pub fn server_for(file: &Path, vault: &Path, path: &OsStr) -> Option<LspServer> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    let (spec, language_id) = SPECS.iter().find_map(|s| {
        s.languages
            .iter()
            .find(|(e, _)| *e == ext)
            .map(|(_, id)| (s, *id))
    })?;
    let project = file
        .ancestors()
        .skip(1)
        .take_while(|d| d.starts_with(vault))
        .find(|d| spec.markers.iter().any(|m| d.join(m).exists()));
    let python = (spec.server == Server::Python)
        .then(|| python_environment(file, vault))
        .flatten();
    let project = if let Some(folder) = python.as_deref().and_then(Path::parent) {
        project.filter(|p| p.starts_with(folder)).or(Some(folder))
    } else {
        project
    };
    let root = project.unwrap_or(vault).to_string_lossy().into_owned();
    let file_name = file.to_string_lossy().into_owned();
    // rust-analyzer finds no crate for a loose file: it gets a server of its own.
    let loose_rust = spec.server == Server::Rust && project.is_none();
    let mut server = LspServer {
        server: spec.name.into(),
        key: if loose_rust {
            format!("{}\n{file_name}", spec.name)
        } else {
            format!("{}\n{root}", spec.name)
        },
        root,
        file: file_name,
        language_id: language_id.into(),
        settings: if loose_rust {
            loose_rust_settings(file, path)
        } else {
            None
        },
    };
    if let Some(env) = python {
        set_python_environment(&mut server, &env);
    }
    Some(server)
}

/// Python cells appear to ty in the kernel's working folder, but use the
/// environment selected from the original note's location.
pub fn python_cell_server(
    note: &Path,
    vault: &Path,
    generated: &Path,
    path: &OsStr,
) -> Option<LspServer> {
    let mut server = server_for(generated, generated.parent()?, path)?;
    if let Some(env) = python_environment(note, vault) {
        set_python_environment(&mut server, &env);
    }
    Some(server)
}

fn python_environment(file: &Path, vault: &Path) -> Option<PathBuf> {
    let python = folder_python(file, vault).ok()??;
    Some(python.parent()?.parent()?.to_path_buf())
}

fn set_python_environment(server: &mut LspServer, env: &Path) {
    server.key.push('\n');
    server.key.push_str(&env.to_string_lossy());
    server.settings = Some(
        serde_json::json!({
            "configuration": { "environment": { "python": env } },
        })
        .to_string(),
    );
}

/// Cached `rustc --print sysroot` per `rustc` binary path so opening loose
/// Rust files doesn't spawn `rustc` every time.
static RUST_SYSROOTS: std::sync::LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// The toolchain's folder, from `rustc` on `path`.
fn rust_sysroot(path: &OsStr) -> Option<PathBuf> {
    let rustc = find_program("rustc", path)?;
    if let Some(cached) = RUST_SYSROOTS.lock().get(&rustc).cloned()
        && cached.is_dir()
    {
        Some(cached)
    } else {
        let out = Command::new(&rustc)
            .args(["--print", "sysroot"])
            .env("PATH", path)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        let found = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        RUST_SYSROOTS.lock().insert(rustc, found.clone());
        Some(found)
    }
}

/// The standard library's docs, as Markdown, of Rust's built-in types (`str`)
/// and keywords (`match`), by name. rust-analyzer has none for them: they're
/// on items only rustdoc reads.
static RUST_WORDS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// The docs of `word`, a Rust built-in type or keyword; None for any other,
/// or with no toolchain (or its source) installed.
pub fn rust_word_docs(word: &str, path: &OsStr) -> Option<String> {
    let mut words = RUST_WORDS.lock();
    if words.is_none() {
        let library = rust_sysroot(path)?.join("lib/rustlib/src/rust/library");
        let mut found = HashMap::new();
        for file in [
            "core/src/primitive_docs.rs",
            "core/src/keyword_docs.rs",
            // Where they were in older toolchains.
            "std/src/keyword_docs.rs",
        ] {
            if let Ok(source) = std::fs::read_to_string(library.join(file)) {
                read_word_docs(&source, &mut found);
            }
        }
        // Not kept if there were none: the source may be installed later.
        if found.is_empty() {
            return None;
        }
        *words = Some(found);
    }
    words.as_ref()?.get(word).cloned()
}

/// Adds each documented word of `source` (`#[rustc_doc_primitive = "str"]`,
/// `#[doc(keyword = "match")]`, then `///` lines) to `words`. Its examples are
/// marked as Rust, without the lines rustdoc hides (`# use …`).
fn read_word_docs(source: &str, words: &mut HashMap<String, String>) {
    let mut word: Option<&str> = None;
    // Inside a code block: whether it's Rust.
    let mut code: Option<bool> = None;
    for line in source.lines() {
        if line.starts_with("#[") {
            if let Some((attribute, value)) = line.split_once(" = \"")
                && (attribute.ends_with("doc_primitive") || attribute.ends_with("keyword"))
            {
                word = value.split('"').next();
                code = None;
                // `fn` is both: its keyword's docs, read last, stand.
                words.extend(word.map(|w| (w.to_owned(), String::new())));
            }
            continue;
        }
        let Some(text) = line.strip_prefix("///") else {
            continue;
        };
        let Some(word) = word else { continue };
        let text = text.strip_prefix(' ').unwrap_or(text);
        let docs = words.entry(word.to_owned()).or_default();
        let trimmed = text.trim();
        if let Some(info) = trimmed.strip_prefix("```") {
            if code.take().is_some() {
                docs.push_str("```\n");
            } else {
                let rust = info != "text" && info != "console";
                code = Some(rust);
                docs.push_str("```");
                docs.push_str(if rust { "rust" } else { info });
                docs.push('\n');
            }
        } else if code == Some(true) && (trimmed == "#" || trimmed.starts_with("# ")) {
            // Hidden.
        } else {
            docs.push_str(text);
            docs.push('\n');
        }
    }
}

/// rust-analyzer's settings for `file`, a Rust file in no crate: a project
/// of one crate, it, with the toolchain's standard library (found from
/// `rustc` on `path`).
fn loose_rust_settings(file: &Path, path: &OsStr) -> Option<String> {
    let sysroot = rust_sysroot(path)?;
    let library = sysroot.join("lib/rustlib/src/rust/library");
    let mut project = serde_json::json!({
        "sysroot": sysroot,
        "sysroot_src": library,
        "crates": [{
            "root_module": file,
            "edition": RUST_EDITION,
            "deps": [],
            "cfg": [],
            "is_workspace_member": true,
        }],
    });
    if let Some(described) = lean_rust_library(&library, uses_intrinsics(file)) {
        // Else it reads the whole folder besides what's described.
        project["sysroot_src"] = serde_json::json!(library.join("core/src"));
        project["sysroot_project"] = described;
    }
    Some(serde_json::json!({ "linkedProjects": [project] }).to_string())
}

/// Does `file`, or the note whose cells it stands for (`.note.md.rs`), name
/// the processor's own functions (`std::arch`)?
fn uses_intrinsics(file: &Path) -> bool {
    let note = file
        .file_name()
        .and_then(OsStr::to_str)
        .and_then(|n| n.strip_prefix('.')?.strip_suffix(".rs"))
        .map(|n| file.with_file_name(n));
    let text = std::fs::read_to_string(note.as_deref().unwrap_or(file));
    text.is_ok_and(|t| t.contains("arch::"))
}

/// A crate of Rust's standard library: its name, its folder in `library/`
/// (`vendor/x` stands for `vendor/x-1.2.3`), the crates before it that it
/// uses, its features, and folders its source is in besides `src`.
type LibraryCrate = (
    &'static str,
    &'static str,
    &'static [&'static str],
    &'static [&'static str],
    &'static [&'static str],
);

const RUST_LIBRARY: &[LibraryCrate] = &[
    (
        "core",
        "core",
        &[],
        &[],
        &[
            "stdarch/crates/core_arch/src",
            "portable-simd/crates/core_simd/src",
        ],
    ),
    ("alloc", "alloc", &["core"], &[], &[]),
    (
        "cfg_if",
        "vendor/cfg-if",
        &["core"],
        &["rustc-dep-of-std"],
        &[],
    ),
    ("unwind", "unwind", &["core", "cfg_if"], &[], &[]),
    (
        "panic_unwind",
        "panic_unwind",
        &["core", "alloc", "unwind", "cfg_if"],
        &[],
        &[],
    ),
    // HashMap's: without it, what iterating one gives has no type.
    (
        "hashbrown",
        "vendor/hashbrown",
        &["core", "alloc"],
        &["rustc-dep-of-std", "nightly", "rustc-internal-api"],
        &[],
    ),
    (
        "std_detect",
        "std_detect",
        &["core", "alloc", "cfg_if"],
        &[],
        &[],
    ),
    (
        "std",
        "std",
        &[
            "core",
            "alloc",
            "cfg_if",
            "unwind",
            "panic_unwind",
            "hashbrown",
            "std_detect",
        ],
        &["panic-unwind"],
        &["portable-simd/crates/std_float/src", "backtrace/src"],
    ),
    (
        "proc_macro",
        "proc_macro",
        &["core", "alloc", "std"],
        &["rustc-dep-of-std"],
        &[],
    ),
    ("test", "test", &["core", "alloc", "std"], &[], &[]),
];

/// The standard library in `library` as a project for rust-analyzer: only
/// the crates names come from, without their tests, other processors'
/// functions or (unless `intrinsics`) this one's. Left to find it itself, it
/// keeps all 55 MB of source and 28 crates: 320 MB, not 195, for the same
/// suggestions and docs. None if a crate isn't where it's expected (another
/// Rust version), for rust-analyzer to find it all itself.
fn lean_rust_library(library: &Path, intrinsics: bool) -> Option<serde_json::Value> {
    let folder = |at: &str| {
        let Some(name) = at.strip_prefix("vendor/") else {
            return Some(library.join(at));
        };
        let versions = std::fs::read_dir(library.join("vendor")).ok()?;
        versions.flatten().map(|e| e.path()).find(|p| {
            let version = p.file_name().and_then(OsStr::to_str);
            let version = version.and_then(|n| n.strip_prefix(name)?.strip_prefix('-'));
            version.is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit()))
        })
    };
    let mut crates = Vec::new();
    for (name, at, uses, features, also) in RUST_LIBRARY {
        let dir = folder(at)?;
        let root = dir.join("src/lib.rs");
        let manifest = std::fs::read_to_string(dir.join("Cargo.toml")).ok()?;
        let edition = manifest
            .lines()
            .find_map(|l| l.strip_prefix("edition = \"")?.strip_suffix('"'))?;
        if !root.is_file() {
            return None;
        }
        let mut include = vec![dir.join("src")];
        include.extend(also.iter().map(|a| library.join(a)));
        let exclude: Vec<PathBuf> = if *name == "core" {
            let processors = std::fs::read_dir(library.join(also[0])).ok()?;
            let own: &[&str] = match std::env::consts::ARCH {
                _ if !intrinsics => &[],
                "aarch64" => &["aarch64", "arm_shared"],
                "x86_64" => &["x86", "x86_64"],
                other => &[other],
            };
            processors
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir() && !own.iter().any(|o| p.ends_with(o)))
                .collect()
        } else {
            Vec::new()
        };
        let deps: Vec<_> = RUST_LIBRARY
            .iter()
            .enumerate()
            .filter(|(_, c)| uses.contains(&c.0))
            .map(|(i, c)| serde_json::json!({ "crate": i, "name": c.0 }))
            .collect();
        let cfg: Vec<_> = features
            .iter()
            .map(|f| format!("feature=\"{f}\""))
            .collect();
        crates.push(serde_json::json!({
            "display_name": name,
            "root_module": root,
            "edition": edition,
            "deps": deps,
            "cfg": cfg,
            "is_workspace_member": false,
            "source": { "include_dirs": include, "exclude_dirs": exclude },
        }));
    }
    Some(serde_json::json!({ "crates": crates }))
}

/// A server Orchid installs itself.
#[derive(Clone, Copy)]
enum Tool {
    Ty,
    Gopls,
    JuliaServer,
}

impl Tool {
    fn name(self) -> &'static str {
        match self {
            Tool::Ty => "ty",
            Tool::Gopls => "gopls",
            Tool::JuliaServer => "LanguageServer.jl",
        }
    }
}

/// How to start a server: the program, its arguments and extra variables.
struct Launch {
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
}

impl Launch {
    /// macOS's compact allocator, at the same speed: half the memory for
    /// rust-analyzer (~370 -> ~185 MB on a Rust notebook) and less for ty.
    fn use_less_memory(&mut self) {
        #[cfg(target_os = "macos")]
        self.env.push(("MallocSpaceEfficient".into(), "1".into()));
    }
}

struct Live {
    pid: i32,
    stdin: Arc<Mutex<ChildStdin>>,
    lean: Option<Arc<ServedLean>>,
}

/// Servers running, by the UI's server id.
pub struct LanguageServers {
    /// Where servers Orchid installs go (`language-servers/` in app data).
    dir: PathBuf,
    /// Where what servers build for themselves goes (in the cache).
    cache: PathBuf,
    live: Mutex<HashMap<u32, Live>>,
    /// Messages sent before the server's process exists (installing or
    /// finding it can take a while); written, in order, once it does.
    queued: Mutex<HashMap<u32, Vec<String>>>,
    stopped: Mutex<HashSet<u32>>,
    /// Server ids that have already exited, so late `send()` calls fail fast
    /// instead of leaking into `queued`.
    ended: Mutex<HashSet<u32>>,
    /// Per-server-kind install locks so installing e.g. LanguageServer.jl
    /// doesn't block ty or rust-analyzer.
    installing: Mutex<HashMap<&'static str, Arc<Mutex<()>>>>,
    /// Installs that failed, not tried again until Orchid restarts.
    failed: Mutex<HashMap<&'static str, String>>,
}

impl LanguageServers {
    pub fn new(dir: PathBuf, cache: PathBuf) -> LanguageServers {
        LanguageServers {
            dir,
            cache,
            live: Mutex::new(HashMap::new()),
            queued: Mutex::new(HashMap::new()),
            stopped: Mutex::new(HashSet::new()),
            ended: Mutex::new(HashSet::new()),
            installing: Mutex::new(HashMap::new()),
            failed: Mutex::new(HashMap::new()),
        }
    }

    fn install_lock(&self, what: &'static str) -> Arc<Mutex<()>> {
        self.installing
            .lock()
            .entry(what)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Start `server` (as `server_for` names it) as server `id`, working in
    /// `root`, and call `out` with each message it sends. Blocks until it
    /// ends. `path` is the PATH it's looked up on and runs with; `env`
    /// comes first in its environment.
    pub fn run(
        &self,
        id: u32,
        server: &str,
        root: &Path,
        env: &[(String, String)],
        path: &OsStr,
        out: &dyn Fn(String) -> bool,
    ) -> CmdResult<LspExit> {
        self.ended.lock().remove(&id);
        let exit = self.run_process(id, server, root, env, path, out);
        self.ended.lock().insert(id);
        self.queued.lock().remove(&id);
        exit
    }

    fn run_process(
        &self,
        id: u32,
        server: &str,
        root: &Path,
        env: &[(String, String)],
        path: &OsStr,
        out: &dyn Fn(String) -> bool,
    ) -> CmdResult<LspExit> {
        self.stopped.lock().remove(&id);
        let spec = SPECS.iter().find(|s| s.name == server);
        let spec =
            spec.ok_or_else(|| CmdError::CantRun(format!("no language server for {server}")))?;
        let launch = self.launch(spec.server, root, path)?;
        if self.stopped.lock().contains(&id) {
            return Ok(LspExit {
                code: None,
                stderr: String::new(),
            });
        }
        // `lake serve` finds what a file imports itself.
        let lean = (launch.args == ["--server"])
            .then(|| launch.env.iter().find(|(name, _)| name == "LEAN_SYSROOT"))
            .flatten()
            .map(|(_, prefix)| {
                let pages = self.cache.with_file_name("lean-pages");
                Arc::new(ServedLean::new(pages, prefix.into()))
            });
        let mut command = Command::new(&launch.program);
        command
            .args(&launch.args)
            .envs(env.iter().map(|(k, v)| (k, v)))
            .envs(launch.env.iter().map(|(k, v)| (k, v)))
            .env("PATH", path)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Its own process group, so stopping it ends what it started
        // (rust-analyzer's cargo, its proc-macro server).
        crate::run::isolate_process_group(&mut command);
        let mut child = command
            .spawn()
            .map_err(|e| CmdError::CantRun(format!("{}: {e}", launch.program.display())))?;
        let pid = i32::try_from(child.id()).unwrap_or(0);
        let stdin = Arc::new(Mutex::new(child.stdin.take().expect("stdin is piped")));
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        let (stale, queued, mut writing) = {
            // Under the lock `send` takes, so nothing it sends is queued after
            // this, nor overtakes what was.
            let mut live = self.live.lock();
            let queued = self.queued.lock().remove(&id).unwrap_or_default();
            let writing = stdin.lock();
            let stale = live.insert(
                id,
                Live {
                    pid,
                    stdin: stdin.clone(),
                    lean: lean.clone(),
                },
            );
            (stale, queued, writing)
        };
        if let Some(stale) = stale {
            kill_group(stale.pid);
        }
        if self.stopped.lock().contains(&id) {
            kill_group(pid);
        }
        for message in queued {
            let _ = write_message(&mut *writing, &message);
        }
        drop(writing);
        let tail = std::thread::spawn(move || stderr_tail(stderr));
        // Started: the UI says hello now.
        let mut listening = out(String::new());
        let mut reader = BufReader::with_capacity(64 * 1024, stdout);
        while listening && let Ok(Some(message)) = read_message(&mut reader) {
            if let Some(lean) = &lean {
                lean.received(pid, &message);
            }
            // False once nobody is listening (the window reloaded).
            listening = out(message);
        }
        // Ended, or not wanted: what it started goes too.
        kill_group(pid);
        let status = child.wait().map_err(|e| CmdError::Io(e.to_string()))?;
        {
            let mut live = self.live.lock();
            if live.get(&id).is_some_and(|l| l.pid == pid) {
                live.remove(&id);
            }
        }
        self.stopped.lock().remove(&id);
        Ok(LspExit {
            code: status.code(),
            stderr: tail.join().unwrap_or_default(),
        })
    }

    fn send_with(
        &self,
        id: u32,
        queue: impl FnOnce(&mut Vec<String>),
        write: impl FnOnce(&mut ChildStdin) -> std::io::Result<()>,
    ) -> CmdResult<()> {
        let stdin = {
            let live = self.live.lock();
            let Some(l) = live.get(&id) else {
                if self.stopped.lock().contains(&id) || self.ended.lock().contains(&id) {
                    return Err(CmdError::Io("language server has exited".into()));
                }
                let mut queued = self.queued.lock();
                queue(queued.entry(id).or_default());
                return Ok(());
            };
            l.stdin.clone()
        };
        let mut stdin = stdin.lock();
        write(&mut stdin).map_err(|e| CmdError::Io(e.to_string()))
    }

    /// What's on its way to server `id`, if it's Lean's. (The UI opens a file
    /// once the server has answered it, so never while messages are queued.)
    fn tell_lean<'a>(&self, id: u32, messages: impl Iterator<Item = &'a str>) {
        let lean = self.live.lock().get(&id).and_then(|l| l.lean.clone());
        if let Some(lean) = lean {
            messages.for_each(|m| lean.sent(m));
        }
    }

    /// Write one message to server `id`; kept until its process exists if
    /// it doesn't yet.
    pub fn send(&self, id: u32, message: &str) -> CmdResult<()> {
        self.tell_lean(id, std::iter::once(message));
        self.send_with(
            id,
            |q| q.push(message.to_string()),
            |stdin| write_message(stdin, message),
        )
    }

    /// Write multiple messages to server `id` in order with a single lock and
    /// flush, reducing IPC round-trips during rapid typing or `didOpen` bursts.
    pub fn send_batch(&self, id: u32, messages: &[String]) -> CmdResult<()> {
        if messages.is_empty() {
            return Ok(());
        }
        self.tell_lean(id, messages.iter().map(String::as_str));
        self.send_with(
            id,
            |q| q.extend(messages.iter().cloned()),
            |stdin| {
                for message in messages {
                    write!(stdin, "Content-Length: {}\r\n\r\n{message}", message.len())?;
                }
                stdin.flush()
            },
        )
    }

    /// Stop server `id` and everything it started.
    pub fn stop(&self, id: u32) {
        self.stopped.lock().insert(id);
        self.queued.lock().remove(&id);
        if let Some(live) = self.live.lock().get(&id) {
            kill_group(live.pid);
        }
    }

    /// Stop every server (the page reloaded, or Orchid is quitting).
    pub fn stop_all(&self) {
        self.queued.lock().clear();
        self.ended.lock().clear();
        let ids: Vec<u32> = self.live.lock().keys().copied().collect();
        for id in ids {
            self.stop(id);
        }
    }

    /// How to start `server` in `root`, installing it first if Orchid can.
    fn launch(&self, server: Server, root: &Path, path: &OsStr) -> CmdResult<Launch> {
        let found = |program: &str, args: &[&str]| {
            find_program(program, path).map(|program| Launch {
                program,
                args: args.iter().map(|a| (*a).to_string()).collect(),
                env: Vec::new(),
            })
        };
        let missing = |program: &str| CmdError::CantRun(format!("{program} isn't installed"));
        match server {
            Server::Python => {
                let mut l = match found("ty", &["server"]) {
                    Some(l) => l,
                    None => Launch {
                        program: self.installed(Tool::Ty, path)?,
                        args: vec!["server".into()],
                        env: Vec::new(),
                    },
                };
                l.use_less_memory();
                Ok(l)
            }
            Server::Rust => {
                let mut l = Launch {
                    program: self.rust_analyzer(path)?,
                    args: Vec::new(),
                    env: Vec::new(),
                };
                // Its `cargo check` (build scripts, proc macros) builds here,
                // not in a `target/` beside the code.
                let target = self.cache.join("rust-analyzer");
                l.env.push((
                    "CARGO_TARGET_DIR".into(),
                    target.to_string_lossy().into_owned(),
                ));
                l.use_less_memory();
                Ok(l)
            }
            // No background index: it would be written beside the code. A
            // function comes with its brackets, not its parameters' names.
            Server::Clangd => found(
                "clangd",
                &[
                    "--background-index=false",
                    "--function-arg-placeholders=0",
                    "--log=error",
                ],
            )
            .ok_or_else(|| missing("clangd")),
            Server::Go => match found("gopls", &[]) {
                Some(l) => Ok(l),
                None => Ok(Launch {
                    program: self.installed(Tool::Gopls, path)?,
                    args: Vec::new(),
                    env: Vec::new(),
                }),
            },
            Server::Julia => {
                let julia = find_program("julia", path).ok_or_else(|| missing("julia"))?;
                let project = self.installed(Tool::JuliaServer, path)?;
                // The folder's own environment if it has one, else Julia's default.
                let env = if root.join("Project.toml").is_file() {
                    julia_string(&root.to_string_lossy())
                } else {
                    "LanguageServer.choose_env()".into()
                };
                Ok(Launch {
                    program: julia,
                    args: vec![
                        "--startup-file=no".into(),
                        "--history-file=no".into(),
                        format!("--project={}", project.display()),
                        "-e".into(),
                        format!("using LanguageServer; runserver(stdin, stdout, {env})"),
                    ],
                    env: Vec::new(),
                })
            }
            Server::Deno => found("deno", &["lsp"]).ok_or_else(|| missing("deno")),
            Server::Swift => found("sourcekit-lsp", &[]).ok_or_else(|| missing("sourcekit-lsp")),
            Server::Lua => {
                found("lua-language-server", &[]).ok_or_else(|| missing("lua-language-server"))
            }
            Server::Zig => found("zls", &[]).ok_or_else(|| missing("zls")),
            Server::Lean => {
                let has_lakefile =
                    root.join("lakefile.toml").is_file() || root.join("lakefile.lean").is_file();
                let mut l = if has_lakefile && let Some(lake) = found("lake", &["serve"]) {
                    lake
                } else {
                    found("lean", &["--server"]).ok_or_else(|| missing("lean"))?
                };
                if let Some(prefix) = crate::elan::direct_prefix(&l.program, root, path) {
                    if let Some(name) = l.program.file_name() {
                        let direct = prefix.join("bin").join(name);
                        if direct.is_file() {
                            l.program = direct;
                        }
                    }
                    l.env
                        .push(("LEAN_SYSROOT".into(), prefix.to_string_lossy().into_owned()));
                    let direct_lean = prefix.join("bin/lean");
                    if direct_lean.is_file() {
                        l.env
                            .push(("LEAN".into(), direct_lean.to_string_lossy().into_owned()));
                    }
                    #[cfg(unix)]
                    if l.program == direct_lean
                        && let Some(unindexed) = self.unindexed_lean(&prefix)
                    {
                        l.program = unindexed;
                    }
                }
                l.use_less_memory();
                Ok(l)
            }
        }
    }

    /// The `lean` at `prefix`, from a folder without its library, so `--server`
    /// doesn't index every reference in it: 1.1 GB with Mathlib, for finding
    /// references, renaming and symbol search, which Orchid doesn't ask for.
    /// It looks beside its own program (hence a copy, not a link), but starts
    /// the process that checks a file from `LEAN_SYSROOT`, the real one. None
    /// if it can't be made or doesn't run.
    #[cfg(unix)]
    fn unindexed_lean(&self, prefix: &Path) -> Option<PathBuf> {
        use std::hash::{DefaultHasher, Hash, Hasher};

        let real = prefix.join("bin/lean");
        let made = std::fs::metadata(&real).ok()?;
        // Another build of Lean is another folder.
        let mut hash = DefaultHasher::new();
        (prefix, made.len(), made.modified().ok()?).hash(&mut hash);
        let home = self.cache.join(format!("lean-{:016x}", hash.finish()));
        let program = home.join("bin/lean");
        if program.is_file() {
            return Some(program);
        }

        std::fs::create_dir_all(&self.cache).ok()?;
        let new = tempfile::tempdir_in(&self.cache).ok()?;
        let libraries = new.path().join("lib/lean");
        std::fs::create_dir_all(new.path().join("bin")).ok()?;
        std::fs::create_dir_all(&libraries).ok()?;
        std::fs::copy(&real, new.path().join("bin/lean")).ok()?;
        for file in std::fs::read_dir(prefix.join("lib/lean")).ok()?.flatten() {
            if file
                .path()
                .extension()
                .is_some_and(|e| e == std::env::consts::DLL_EXTENSION)
            {
                std::os::unix::fs::symlink(file.path(), libraries.join(file.file_name())).ok()?;
            }
        }
        let mut version = Command::new(new.path().join("bin/lean"));
        version
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // A program Orchid starts as the copy is written holds it open for a
        // moment, and it can't run until that lets go.
        let mut tries = 0;
        let ran = loop {
            match version.status() {
                Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && tries < 50 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                ran => break ran,
            }
        };
        if !ran.is_ok_and(|status| status.success()) {
            return None;
        }
        // Fails if another window has just made it, which does as well.
        let _ = std::fs::rename(new.path(), &home);
        program.is_file().then_some(program)
    }

    fn ensure_with(
        &self,
        what: &'static str,
        probe: impl Fn() -> Option<PathBuf>,
        install: impl FnOnce() -> Result<(), String>,
    ) -> CmdResult<PathBuf> {
        if let Some(found) = probe() {
            return Ok(found);
        }
        let lock = self.install_lock(what);
        let _one = lock.lock();
        if let Some(found) = probe() {
            return Ok(found);
        }
        if let Some(why) = self.failed.lock().get(what) {
            return Err(CmdError::CantRun(why.clone()));
        }
        match install().and_then(|()| probe().ok_or_else(|| format!("Couldn't install {what}"))) {
            Ok(found) => Ok(found),
            Err(why) => {
                self.failed.lock().insert(what, why.clone());
                Err(CmdError::CantRun(why))
            }
        }
    }

    /// rust-analyzer: rustup's (its component added the first time, as
    /// `rustup` installs only a stand-in for it), else the PATH's.
    fn rust_analyzer(&self, path: &OsStr) -> CmdResult<PathBuf> {
        let Some(rustup) = find_program("rustup", path) else {
            return find_program("rust-analyzer", path)
                .ok_or_else(|| CmdError::CantRun("rust-analyzer isn't installed".into()));
        };
        self.ensure_with(
            "rust-analyzer",
            || {
                Command::new(&rustup)
                    .args(["which", "rust-analyzer"])
                    .env("PATH", path)
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| PathBuf::from(String::from_utf8_lossy(&o.stdout).trim()))
            },
            || {
                run_install(
                    Command::new(&rustup)
                        .args(["component", "add", "rust-analyzer"])
                        .env("PATH", path),
                )
            },
        )
    }

    /// `tool` installed under `dir`, returning the program (or for
    /// LanguageServer.jl, the project); one that failed isn't tried again.
    fn installed(&self, tool: Tool, path: &OsStr) -> CmdResult<PathBuf> {
        let (place, ready) = match tool {
            Tool::Ty => {
                let program = venv_bin(&self.dir.join("python")).join("ty");
                (program.clone(), program)
            }
            Tool::Gopls => {
                let name = if cfg!(windows) { "gopls.exe" } else { "gopls" };
                let program = self.dir.join("go/bin").join(name);
                (program.clone(), program)
            }
            Tool::JuliaServer => {
                let project = self.dir.join("julia");
                (project.clone(), project.join(READY))
            }
        };
        let probe = || ready.is_file().then(|| place.clone());
        self.ensure_with(tool.name(), probe, || self.install(tool, path))
    }

    fn install(&self, tool: Tool, path: &OsStr) -> Result<(), String> {
        match tool {
            Tool::Ty => {
                orchid_api::rt::block_on(install_tool(&self.dir.join("python"), "ty", "ty", path))
            }
            Tool::Gopls => {
                let go = find_program("go", path).ok_or("Install Go to get gopls")?;
                let bin = self.dir.join("go/bin");
                run_install(
                    Command::new(go)
                        .args(["install", "golang.org/x/tools/gopls@latest"])
                        .env("GOBIN", &bin)
                        .env("PATH", path),
                )
            }
            Tool::JuliaServer => {
                let julia = find_program("julia", path)
                    .ok_or("Install Julia to get its language server")?;
                let project = self.dir.join("julia");
                std::fs::create_dir_all(&project).map_err(|e| e.to_string())?;
                run_install(
                    Command::new(julia)
                        .arg("--startup-file=no")
                        .arg(format!("--project={}", project.display()))
                        .args([
                            "-e",
                            "using Pkg; Pkg.add([\"LanguageServer\", \"SymbolServer\"]; io=devnull); using LanguageServer",
                        ])
                        .env("PATH", path),
                )?;
                std::fs::write(project.join(READY), "").map_err(|e| e.to_string())
            }
        }
    }
}

/// Run an install command to its end; its error output if it fails.
fn run_install(command: &mut Command) -> Result<(), String> {
    let out = command
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        Err(err
            .trim()
            .chars()
            .rev()
            .take(STDERR_TAIL)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect())
    }
}

/// `s` as a Julia string literal.
fn julia_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        if matches!(c, '"' | '\\' | '$') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// The next message from a server: its body, after the headers. None at
/// the end of its output.
fn read_message(from: &mut impl BufRead) -> std::io::Result<Option<String>> {
    let mut length: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        if from.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let header = line.trim_end_matches(['\r', '\n']);
        if header.is_empty() {
            // Headers end at a blank line; one before any header is skipped.
            if length.is_some() {
                break;
            }
            continue;
        }
        if let Some((name, value)) = header.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().ok();
        }
    }
    let mut body = vec![0; length.unwrap_or(0)];
    from.read_exact(&mut body)?;
    Ok(Some(String::from_utf8_lossy(&body).into_owned()))
}

fn write_message(to: &mut impl Write, message: &str) -> std::io::Result<()> {
    write!(to, "Content-Length: {}\r\n\r\n{message}", message.len())?;
    to.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_words_docs_are_read_as_rustdoc_shows_them() {
        let mut words = HashMap::new();
        read_word_docs(
            "//! Not a word.\n\n#[rustc_doc_primitive = \"str\"]\n#[doc(alias = \"text\")]\n//\n/// String slices.\n///\n/// ```\n/// # hidden();\n/// #[inline]\n/// let a = \"b\";\n/// ```\n///\n/// # Heading\n///\n/// ```text\n/// # shown\n/// ```\nconst _: () = ();\n\n#[doc(keyword = \"match\")]\n//\n/// Control flow.\nconst _: () = ();\n",
            &mut words,
        );
        assert_eq!(words.len(), 2);
        assert_eq!(
            words["str"],
            "String slices.\n\n```rust\n#[inline]\nlet a = \"b\";\n```\n\n# Heading\n\n```text\n# shown\n```\n"
        );
        assert_eq!(words["match"], "Control flow.\n");
    }

    #[test]
    fn rusts_library_is_described_without_what_isnt_needed() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path();
        for (_, at, ..) in RUST_LIBRARY {
            let at = match at.strip_prefix("vendor/") {
                Some(name) => format!("vendor/{name}-0.17.1"),
                None => (*at).to_string(),
            };
            std::fs::create_dir_all(library.join(&at).join("src")).unwrap();
            std::fs::write(library.join(&at).join("src/lib.rs"), "").unwrap();
            let manifest = "[package]\nedition = \"2024\"\n";
            std::fs::write(library.join(&at).join("Cargo.toml"), manifest).unwrap();
        }
        let arch = library.join("stdarch/crates/core_arch/src");
        for processor in ["aarch64", "arm_shared", "x86", "x86_64", "mips"] {
            std::fs::create_dir_all(arch.join(processor)).unwrap();
        }
        let skipped = |intrinsics| {
            let project = lean_rust_library(library, intrinsics).unwrap();
            let core = &project["crates"][0]["source"]["exclude_dirs"];
            core.as_array().unwrap().len()
        };
        assert_eq!(skipped(false), 5);
        assert_eq!(skipped(true), 3);
        let project = lean_rust_library(library, false).unwrap();
        let std = &project["crates"][7];
        assert_eq!(std["display_name"], "std");
        assert_eq!(std["deps"][5]["name"], "hashbrown");
        assert_eq!(std["deps"][5]["crate"], 5);
        // Another version's layout: rust-analyzer finds it itself.
        std::fs::remove_dir_all(library.join("vendor")).unwrap();
        assert!(lean_rust_library(library, false).is_none());
    }

    #[test]
    fn a_note_naming_std_arch_gets_the_processors_functions() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("simd.notebook");
        let cells = dir.path().join(".simd.notebook.rs");
        assert!(!uses_intrinsics(&cells));
        std::fs::write(&note, "```rust\nuse std::arch::aarch64::*;\n```").unwrap();
        assert!(uses_intrinsics(&cells));
        assert!(!uses_intrinsics(&dir.path().join("a.rs")));
    }

    #[test]
    fn messages_are_framed_both_ways() {
        let mut wire = Vec::new();
        write_message(&mut wire, r#"{"id":1,"é":"ü"}"#).unwrap();
        write_message(&mut wire, "{}").unwrap();
        let mut from = std::io::Cursor::new(wire);
        assert_eq!(
            read_message(&mut from).unwrap().as_deref(),
            Some(r#"{"id":1,"é":"ü"}"#)
        );
        assert_eq!(read_message(&mut from).unwrap().as_deref(), Some("{}"));
        assert_eq!(read_message(&mut from).unwrap(), None);
    }

    #[test]
    fn other_headers_and_any_case_are_read() {
        let wire = "content-length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{}";
        let mut from = std::io::Cursor::new(wire.as_bytes().to_vec());
        assert_eq!(read_message(&mut from).unwrap().as_deref(), Some("{}"));
    }

    #[test]
    fn the_root_is_the_nearest_project_folder_inside_the_vault() {
        let vault = tempfile::tempdir().unwrap();
        let v = vault.path();
        std::fs::create_dir_all(v.join("crate/src/bin")).unwrap();
        std::fs::write(v.join("crate/Cargo.toml"), "").unwrap();
        let file = v.join("crate/src/bin/main.rs");
        let found = server_for(&file, v, OsStr::new("")).unwrap();
        assert_eq!(found.server, "rust");
        assert_eq!(Path::new(&found.root), v.join("crate"));
        assert_eq!(found.key, format!("rust\n{}", v.join("crate").display()));
        // A Rust file in no crate has a server of its own.
        let lone = server_for(&v.join("a.rs"), v, OsStr::new("")).unwrap();
        assert_eq!(lone.key, format!("rust\n{}", v.join("a.rs").display()));
        // No project file: the vault's own folder.
        let loose = server_for(&v.join("scripts/plot.py"), v, OsStr::new("")).unwrap();
        assert_eq!(
            (loose.server.as_str(), Path::new(&loose.root)),
            ("python", v)
        );
        // A project file above the vault isn't the vault's.
        let inner = v.join("notes");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::write(v.join("pyproject.toml"), "").unwrap();
        let below = server_for(&inner.join("deep/x.py"), &inner, OsStr::new("")).unwrap();
        assert_eq!(Path::new(&below.root), inner);
    }

    #[test]
    fn python_servers_use_the_nearest_folder_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let book = vault.join("Python Crash Course");
        let game = book.join("alien_invasion");
        for folder in [&book, &game] {
            let python = crate::tool_env::venv_python(&folder.join(".venv"));
            std::fs::create_dir_all(python.parent().unwrap()).unwrap();
            std::fs::write(python, "").unwrap();
        }

        let game_file = game.join("src/game.py");
        let server = server_for(&game_file, vault, OsStr::new("")).unwrap();
        assert_eq!(Path::new(&server.root), game);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&server.settings.unwrap()).unwrap(),
            serde_json::json!({ "configuration": { "environment": { "python": game.join(".venv") } } }),
        );

        let work = tmp.path().join("kernel-work");
        let cell = python_cell_server(
            &game.join("example.md"),
            vault,
            &work.join(".example.md.py"),
            OsStr::new(""),
        )
        .unwrap();
        assert_eq!(Path::new(&cell.root), work);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&cell.settings.unwrap()).unwrap(),
            serde_json::json!({ "configuration": { "environment": { "python": game.join(".venv") } } }),
        );

        let loose = server_for(&vault.join("loose.py"), vault, OsStr::new("")).unwrap();
        assert!(loose.settings.is_none());
    }

    #[test]
    fn language_ids_follow_the_extension() {
        let v = Path::new("/v");
        let id =
            |f: &str| server_for(&v.join(f), v, OsStr::new("")).map(|s| (s.server, s.language_id));
        assert_eq!(id("a.HPP"), Some(("clangd".into(), "cpp".into())));
        assert_eq!(id("a.h"), Some(("clangd".into(), "c".into())));
        assert_eq!(id("a.tsx"), Some(("deno".into(), "typescriptreact".into())));
        assert_eq!(id("a.jl"), Some(("julia".into(), "julia".into())));
        assert_eq!(id("a.lean"), Some(("lean".into(), "lean4".into())));
        assert_eq!(id("a.html"), None);
        assert_eq!(id("Makefile"), None);
    }

    #[test]
    fn lean_project_root_and_launch_command() {
        let vault = tempfile::tempdir().unwrap();
        let v = vault.path();
        std::fs::create_dir_all(v.join("grh/src")).unwrap();
        std::fs::write(v.join("grh/lakefile.toml"), "").unwrap();
        let in_project = server_for(&v.join("grh/src/Main.lean"), v, OsStr::new("")).unwrap();
        assert_eq!(in_project.server, "lean");
        assert_eq!(in_project.language_id, "lean4");
        assert_eq!(Path::new(&in_project.root), v.join("grh"));

        let standalone = server_for(&v.join("Scratch.lean"), v, OsStr::new("")).unwrap();
        assert_eq!(standalone.server, "lean");
        assert_eq!(Path::new(&standalone.root), v);

        // Fake `lake` and `lean` on PATH so launch() can be checked without elan.
        let bin = tempfile::tempdir().unwrap();
        for tool in ["lake", "lean"] {
            let p = bin.path().join(tool);
            std::fs::write(&p, "#!/bin/sh\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let servers = LanguageServers::new(v.join(".ls"), v.join(".cache"));
        let lake_launch = servers
            .launch(Server::Lean, &v.join("grh"), bin.path().as_os_str())
            .unwrap();
        assert_eq!(lake_launch.program, bin.path().join("lake"));
        assert_eq!(lake_launch.args, vec!["serve"]);

        let lean_launch = servers
            .launch(Server::Lean, v, bin.path().as_os_str())
            .unwrap();
        assert_eq!(lean_launch.program, bin.path().join("lean"));
        assert_eq!(lean_launch.args, vec!["--server"]);
    }

    #[cfg(unix)]
    #[test]
    fn lean_is_served_from_a_folder_with_nothing_to_index() {
        use std::os::unix::fs::PermissionsExt;
        let shared = format!("libleanshared.{}", std::env::consts::DLL_EXTENSION);
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path().join("toolchain");
        std::fs::create_dir_all(prefix.join("bin")).unwrap();
        std::fs::create_dir_all(prefix.join("lib/lean/Mathlib")).unwrap();
        for file in [shared.as_str(), "Init.ilean", "Mathlib/A.ilean"] {
            std::fs::write(prefix.join("lib/lean").join(file), file).unwrap();
        }
        let lean = |script: &str| {
            let lean = prefix.join("bin/lean");
            std::fs::write(&lean, script).unwrap();
            std::fs::set_permissions(&lean, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let cache = dir.path().join("cache");
        let servers = LanguageServers::new(dir.path().join("ls"), cache.clone());

        // One that doesn't run from there is started as it was, and nothing is left.
        lean("#!/bin/sh\nexit 1\n");
        assert_eq!(servers.unindexed_lean(&prefix), None);
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);

        lean("#!/bin/sh\nexit 0\n");
        let program = servers.unindexed_lean(&prefix).unwrap();
        let home = program.ancestors().nth(2).unwrap();
        let library: Vec<_> = std::fs::read_dir(home.join("lib/lean"))
            .unwrap()
            .map(|f| f.unwrap().file_name())
            .collect();
        assert_eq!(library, [shared.as_str()]);
        // The library itself, not a link to nothing.
        let linked = std::fs::read(home.join("lib/lean").join(&shared)).unwrap();
        assert_eq!(linked, shared.as_bytes());
        assert!(!program.is_symlink());

        // Kept for the next start; an updated Lean gets its own.
        assert_eq!(servers.unindexed_lean(&prefix).unwrap(), program);
        lean("#!/bin/sh\n# updated\nexit 0\n");
        assert_ne!(servers.unindexed_lean(&prefix).unwrap(), program);
    }

    #[test]
    fn julia_strings_are_escaped() {
        assert_eq!(julia_string(r#"/a "b"/$c\d"#), r#""/a \"b\"/\$c\\d""#);
    }

    /// Each real server answers a completion with names that should be
    /// there; installs what's missing into Orchid's own folder. Slow (Julia
    /// indexes for minutes the first time):
    /// `cargo test -p orchid-run --lib real_servers -- --ignored --nocapture`
    #[test]
    #[ignore = "starts real language servers"]
    fn real_servers() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};
        let support = crate::run::installed_data_dir().unwrap();
        let servers = Arc::new(LanguageServers::new(
            support.join("language-servers"),
            std::env::temp_dir().join("orchid-lsp-test-cache"),
        ));
        let path = crate::run::Runs::new(&std::env::temp_dir(), None)
            .search_path()
            .clone();
        let only = std::env::var("ONLY").ok();
        let cases: &[(&str, &str, &str, &str, &[&str])] = &[
            ("python", "a.py", "python", "import os\nos.pa", &["path"]),
            (
                "rust",
                "main.rs",
                "rust",
                "fn main() {\n    let v: Vec<i32> = Vec::new();\n    v.it",
                &["iter"],
            ),
            (
                "clangd",
                "a.c",
                "c",
                "#include <stdio.h>\nint main(void) {\n    pri",
                &["printf"],
            ),
            (
                "clangd",
                "a.cpp",
                "cpp",
                "#include <vector>\nint main() {\n    std::vector<int> v;\n    v.pu",
                &["push_back"],
            ),
            (
                "go",
                "main.go",
                "go",
                "package main\n\nimport \"fmt\"\n\nfunc main() {\n\tfmt.Pri",
                &["Println"],
            ),
            (
                "deno",
                "a.ts",
                "typescript",
                "const s = \"x\";\ns.toUp",
                &["toUpperCase"],
            ),
            ("julia", "a.jl", "julia", "x = [1, 2]\nlengt", &["length"]),
        ];
        let mut failures = Vec::new();
        for (n, (server, file, language, text, want)) in cases.iter().enumerate() {
            if only.as_deref().is_some_and(|o| o != *server) {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join(file);
            std::fs::write(&file, text).unwrap();
            let uri = format!("file://{}", file.display());
            let root = format!("file://{}", dir.path().display());
            let (tx, rx) = mpsc::channel::<String>();
            let id = n as u32 + 1;
            let (s, r, p) = (servers.clone(), dir.path().to_path_buf(), path.clone());
            let server_name = server.to_string();
            std::thread::spawn(move || {
                let exit = s.run(id, &server_name, &r, &[], &p, &|m| tx.send(m).is_ok());
                eprintln!("{server_name} ended: {exit:?}");
            });
            let send = |m: serde_json::Value| servers.send(id, &m.to_string()).unwrap();
            let started = Instant::now();
            // Wait for it to start (installing it may take minutes).
            let first = rx.recv_timeout(Duration::from_secs(900));
            if first.as_deref() != Ok("") {
                failures.push(format!("{server}: didn't start"));
                continue;
            }
            let settings = match *server {
                "deno" => serde_json::json!({"enable":true,"lint":false}),
                "rust" => {
                    let mut v: serde_json::Value =
                        serde_json::from_str(&loose_rust_settings(&file, &path).unwrap()).unwrap();
                    v["checkOnSave"] = false.into();
                    v
                }
                _ => serde_json::Value::Null,
            };
            send(
                serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "processId":null,"rootUri":root,"capabilities":{"textDocument":{"completion":{"completionItem":{"labelDetailsSupport":true}}}},
                "initializationOptions": settings}}),
            );
            let lines: Vec<&str> = text.lines().collect();
            let position = serde_json::json!({"line": lines.len() - 1, "character": lines.last().unwrap().chars().count()});
            let mut asked = 0;
            let mut initialized = false;
            let mut next_ask = Instant::now();
            let deadline =
                Instant::now() + Duration::from_secs(if *server == "julia" { 600 } else { 120 });
            let mut got: Option<Vec<String>> = None;
            let mut last: Vec<String> = Vec::new();
            while Instant::now() < deadline && got.is_none() {
                if initialized && Instant::now() >= next_ask {
                    asked += 1;
                    send(
                        serde_json::json!({"jsonrpc":"2.0","id":100 + asked,"method":"textDocument/completion","params":{"textDocument":{"uri":uri},"position":position}}),
                    );
                    next_ask = Instant::now() + Duration::from_secs(3);
                }
                let Ok(m) = rx.recv_timeout(Duration::from_millis(200)) else {
                    continue;
                };
                let v: serde_json::Value = serde_json::from_str(&m).unwrap();
                if v.get("method").is_some() && v.get("id").is_some() {
                    // A request of the editor: answered as the UI does, roughly.
                    let result = if v["method"] == "workspace/configuration" {
                        serde_json::Value::Array(vec![
                            serde_json::Value::Null;
                            v["params"]["items"]
                                .as_array()
                                .map_or(0, Vec::len)
                        ])
                    } else {
                        serde_json::Value::Null
                    };
                    send(serde_json::json!({"jsonrpc":"2.0","id":v["id"],"result":result}));
                    continue;
                }
                if v["id"] == 1 {
                    send(serde_json::json!({"jsonrpc":"2.0","method":"initialized","params":{}}));
                    send(
                        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":language,"version":0,"text":text}}}),
                    );
                    initialized = true;
                    next_ask = Instant::now() + Duration::from_millis(500);
                    continue;
                }
                if v["id"].as_i64().is_some_and(|i| i > 100) {
                    let items = v["result"]
                        .get("items")
                        .cloned()
                        .unwrap_or_else(|| v["result"].clone());
                    let labels: Vec<String> = items
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|i| {
                            i["filterText"]
                                .as_str()
                                .or(i["label"].as_str())
                                .map(|l| l.trim().to_string())
                        })
                        .collect();
                    if want.iter().all(|w| labels.iter().any(|l| l == w)) {
                        got = Some(labels);
                    } else {
                        last = labels;
                    }
                }
            }
            servers.stop(id);
            match got {
                Some(labels) => eprintln!(
                    "{server} {language}: {:?} ✓ in {:.1}s ({} names, e.g. {:?})",
                    want,
                    started.elapsed().as_secs_f64(),
                    labels.len(),
                    &labels[..labels.len().min(5)]
                ),
                None => failures.push(format!(
                    "{server} {language}: no {want:?} after {asked} asks; last {:?}",
                    &last[..last.len().min(12)]
                )),
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }
}
