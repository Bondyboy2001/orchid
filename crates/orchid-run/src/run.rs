//! Run file (⌘R): picks a program for a source file by its extension, runs it
//! in the file's working folder (see `work`) and streams its output to the
//! UI. Compiled languages build into Orchid's cache, so nothing new appears
//! beside the file.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use crossbeam_channel::RecvTimeoutError;
use parking_lot::Mutex;
use serde::Serialize;
use walkdir::WalkDir;

use crate::cargo_manifest::{CargoManifest, crate_manifest};
use crate::elan::{direct_lean, direct_prefix, direct_tool, lake_env};
use crate::languages::RUST_EDITION;
use orchid_api::error::{CmdError, CmdResult};
use orchid_api::process::tex_dirs;
pub use orchid_api::process::{find_program, isolate_process_group, kill_group};

/// Output past this many bytes is dropped (a runaway loop would otherwise
/// fill the window's memory).
pub const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;

/// Output past this many lines is dropped too: a long print loop (a million
/// numbers) is ~300,000 lines inside 2 MB, a page millions of pixels tall
/// that hangs the window.
pub const LINE_LIMIT: usize = 5_000;

/// How much of `text` fits in `bytes` more bytes and `lines` more lines:
/// where its kept start ends (on a character, before the first line past
/// the limit) and the lines that start begins. `open`: `text` goes on with
/// an unfinished line, which isn't counted again. Run file and cells cut
/// their output with this.
pub fn fit(text: &str, bytes: usize, lines: usize, open: bool) -> (usize, usize) {
    let mut end = bytes.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut kept = 0;
    for start in line_starts(text, open) {
        if start >= end {
            break;
        }
        if kept == lines {
            end = start;
            break;
        }
        kept += 1;
    }
    (end, kept)
}

/// Where each line of `text` starts; the first only if `text` doesn't go on
/// with an unfinished (`open`) line.
pub fn line_starts(text: &str, open: bool) -> impl Iterator<Item = usize> + '_ {
    let first = (!open && !text.is_empty()).then_some(0);
    let rest = text
        .match_indices('\n')
        .map(|(i, _)| i + 1)
        .filter(|&i| i < text.len());
    first.into_iter().chain(rest)
}

/// Once a program exits, its output is read until the pipes have been quiet
/// this long (something it started in the background may hold them open)...
const DRAIN_QUIET: Duration = Duration::from_millis(250);
/// ...or for this long at most (that something may never stop printing).
const DRAIN_MAX: Duration = Duration::from_secs(2);

/// One piece of a run's output, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RunOutput {
    /// A command is starting: the compile step, then the program.
    Command {
        line: String,
    },
    Stdout {
        text: String,
    },
    Stderr {
        text: String,
    },
    /// The output passed `OUTPUT_LIMIT` or `LINE_LIMIT`; the rest is dropped.
    Truncated,
    /// A video or picture the run made (a manim scene), by absolute path.
    Media {
        path: String,
        mime: String,
    },
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RunExit {
    /// The last command's exit code; null if it was killed by a signal.
    pub code: Option<i32>,
    pub millis: u32,
    /// Stopped by the user (or by closing the tab, vault or app).
    pub stopped: bool,
}

/// Run ids share one space: the UI's count from 1, a scene's and a notebook
/// cell's have a bit of their own.
pub(crate) const SCENE_RUN: u32 = 1 << 30;
pub(crate) const CELL_RUN: u32 = 1 << 31;

/// Programs to try for an extension, first found wins, and whether the
/// program is a compiler (`<cmd> -o <binary> <file>`, then the binary).
pub fn runners(ext: &str) -> Option<(&'static [&'static [&'static str]], bool)> {
    let interpreted: &'static [&'static [&'static str]] = match ext {
        "py" => &[&["python3"], &["python"]],
        "js" | "mjs" | "cjs" => &[&["bun"], &["node"], &["deno", "run", "-A"]],
        "ts" | "mts" => &[&["bun"], &["deno", "run", "-A"], &["node"]],
        "rb" => &[&["ruby"]],
        "pl" => &[&["perl"]],
        "sh" | "bash" => &[&["bash"]],
        "zsh" => &[&["zsh"]],
        "fish" => &[&["fish"]],
        "lua" => &[&["lua"]],
        "php" => &[&["php"]],
        "r" => &[&["Rscript"]],
        "jl" => &[&["julia"]],
        "swift" => &[&["swift"]],
        "java" => &[&["java"]],
        "lean" => &[&["lean"]],
        // DuckDB, beside the file's folder, so `from 'data.csv'` reads it;
        // tables drawn in boxes.
        "sql" => &[&["duckdb", "-box", "-f"]],
        "m" => &[
            &["octave-cli", "--quiet"],
            &["octave", "--no-gui", "--quiet"],
        ],
        "hs" => &[&["runghc"]],
        "ml" => &[&["ocaml"]],
        "cs" => &[&["dotnet", "run"]],
        // Its project folder goes with the builds (`plan`), not beside the file.
        "scala" => &[
            &["scala-cli", "run", "--server=false"],
            &["scala", "run", "--server=false"],
        ],
        // Checked: a model needs data to run, which a file alone hasn't.
        "stan" => &[&["stanc", "--o=/dev/null"]],
        _ => {
            let compiled: &'static [&'static [&'static str]] = match ext {
                "rs" => &[&["rustc", "--edition", RUST_EDITION]],
                "c" => &[&["clang", "-std=c17"], &["cc", "-std=c17"]],
                "cpp" | "cc" | "cxx" => &[&["clang++", "-std=c++20"], &["c++", "-std=c++20"]],
                // Not `go run`, which reports 1 for any failing exit code.
                "go" => &[&["go", "build"]],
                // Built as zig and kotlinc name their output (`plan`).
                "zig" => &[&["zig", "build-exe"]],
                "kt" => &[&["kotlinc"]],
                _ => return None,
            };
            return Some((compiled, true));
        }
    };
    Some((interpreted, false))
}

/// Programs that render a manim scene file, first found wins.
const MANIM: &[&[&str]] = &[&["manim"], &["python3", "-m", "manim"]];

/// Every scene, at 720p, with only warnings and errors printed, and no
/// check online for a newer manim (it holds the exit up to 10 s).
const MANIM_FLAGS: &[&str] = &[
    "-qm",
    "-a",
    "-v",
    "WARNING",
    "--progress_bar",
    "none",
    "--silent",
];

/// Whether Python `source` imports manim: then Run file renders its scenes
/// instead of running it.
pub fn is_manim(source: &str) -> bool {
    source.lines().any(|line| {
        let mut words = line
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|w| !w.is_empty());
        matches!(words.next(), Some("from" | "import"))
            && words
                .next()
                .is_some_and(|m| m == "manim" || m.starts_with("manim."))
    })
}

/// A block of scenes as a file of its own: it needn't import manim itself.
pub(crate) fn scene_source(code: &str) -> Cow<'_, str> {
    if is_manim(code) {
        code.into()
    } else {
        format!("from manim import *\n\n{code}").into()
    }
}

/// Whether `file` is a manim scene file: Python that imports manim.
pub fn is_scene_file(file: &Path) -> bool {
    extension(file) == "py" && std::fs::read_to_string(file).is_ok_and(|s| is_manim(&s))
}

fn extension(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

/// One process to start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    /// Extra environment for this step (a folder library's `R_LIBS`).
    pub env: Vec<(String, String)>,
    /// The command as shown above its output.
    pub shown: String,
}

/// The processes that run a file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Plan {
    /// For a language that's compiled first.
    compile: Option<Compile>,
    run: Step,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Compile {
    step: Step,
    /// The program it builds.
    artifact: PathBuf,
    compiler: Compiler,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Compiler {
    Cargo {
        /// It uses a crate that is a folder on this machine.
        local_crates: bool,
        /// The folder holding the Rust environment's `Cargo.toml`.
        env_dir: PathBuf,
    },
    /// Builds a JAR.
    Kotlin,
    C {
        /// Writes the file, its includes resolved, to `PREPROCESSED` in the
        /// build folder; None when that can't tell two builds apart.
        preprocess: Option<Step>,
    },
    Other,
}

const PREPROCESSED: &str = "cell.i";

/// A notebook cell, run from a file outside the vault.
pub(crate) struct Cell<'a> {
    /// Its note's folder.
    pub folder: &'a Path,
    /// Whether rustc's warnings are wanted.
    pub rust_warnings: bool,
}

/// The first of `choices` found on the PATH, and the arguments it comes with.
fn pick<'a>(
    choices: &'a [&'a [&'a str]],
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<(PathBuf, &'a [&'a str]), String> {
    choices
        .iter()
        .find_map(|c| find(c[0]).map(|p| (p, &c[1..])))
        .ok_or_else(|| {
            let names: Vec<String> = choices.iter().map(|c| format!("“{}”", c[0])).collect();
            format!(
                "{} isn't installed (looked in your shell's PATH).",
                names.join(" or ")
            )
        })
}

/// The process that renders the manim scene file `file` into `media`.
fn plan_manim(
    file: &Path,
    media: &Path,
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Step, String> {
    let (program, args) = pick(MANIM, find)?;
    let mut words: Vec<String> = vec![
        program
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
    ];
    words.extend(args.iter().map(ToString::to_string));
    words.push(
        file.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
    );
    let mut argv: Vec<OsString> = args.iter().chain(MANIM_FLAGS).map(OsString::from).collect();
    argv.extend(["--media_dir".into(), media.into(), file.into()]);
    Ok(Step {
        shown: words.join(" "),
        program,
        args: argv,
        cwd: file.parent().unwrap_or(Path::new("/")).to_path_buf(),
        env: vec![],
    })
}

/// Whether Lean `source` defines `main`: then it's run, not only checked.
fn lean_has_main(source: &str) -> bool {
    source.lines().any(|line| {
        // After its attributes (`@[export main]`) and modifiers.
        let line = line.trim_start();
        let line = match line.strip_prefix("@[") {
            Some(rest) => rest.split_once(']').map_or("", |(_, after)| after),
            None => line,
        };
        let mut words = line.split_whitespace().skip_while(|w| {
            matches!(
                *w,
                "private" | "protected" | "unsafe" | "partial" | "noncomputable"
            )
        });
        words.next() == Some("def")
            && words
                .next()
                .is_some_and(|w| w == "main" || w.starts_with("main:") || w.starts_with("main("))
    })
}

/// The nearest Lake project root above `folder`, if any.
pub(crate) fn lake_root(folder: &Path) -> Option<PathBuf> {
    crate::format::find_up(folder, &["lakefile.lean", "lakefile.toml"])
        .and_then(|f| f.parent().map(Path::to_path_buf))
}

/// Lean: checked (`#eval`, `#check` and errors printed), or run with
/// `--run` when it defines `main`; inside a Lake project (the nearest
/// folder above with a lakefile) through `lake env`, so its imports resolve.
fn plan_lean(
    file: &Path,
    choices: &[&[&str]],
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Plan, String> {
    let folder = file.parent().unwrap_or(Path::new("/"));
    let run = std::fs::read_to_string(file).is_ok_and(|s| lean_has_main(&s));
    let mut tail: Vec<OsString> = Vec::new();
    if run {
        tail.push("--run".into());
    }
    tail.push(file.into());
    let lake = lake_root(folder).and_then(|root| Some((root, find("lake")?)));
    let (program, args, shown) = match lake {
        Some((root, lake)) => {
            let mut args: Vec<OsString> =
                vec!["-d".into(), root.into(), "env".into(), "lean".into()];
            args.extend(tail);
            (lake, args, "lake env lean")
        }
        None => (pick(choices, find)?.0, tail, "lean"),
    };
    let flag = if run { " --run" } else { "" };
    let step = Step {
        shown: format!(
            "{shown}{flag} {}",
            file.file_name().unwrap_or_default().to_string_lossy()
        ),
        program,
        args,
        cwd: folder.to_path_buf(),
        env: vec![],
    };
    Ok(Plan {
        compile: None,
        run: step,
    })
}

/// How to run `file`: its program, or a compiler, then the binary it builds
/// in `build`. `find` looks a program up on the PATH.
fn plan(
    file: &Path,
    build: &Path,
    cell: Option<&Cell>,
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Plan, String> {
    let ext = extension(file);
    let Some((choices, compiled)) = runners(&ext) else {
        return Err(if ext.is_empty() {
            "Orchid doesn't know how to run files without an extension.".into()
        } else {
            format!("Orchid doesn't know how to run .{ext} files.")
        });
    };
    if ext == "lean" {
        return plan_lean(file, choices, find);
    }
    let (program, args) = pick(choices, find)?;
    let name = file.file_name().unwrap_or_default();
    let folder = cell
        .map(|c| c.folder)
        .or(file.parent())
        .unwrap_or(Path::new("/"))
        .to_path_buf();
    let shown = |prog: &str, args: &[&str], tail: &OsStr| {
        let mut words = vec![prog.to_string()];
        words.extend(args.iter().map(ToString::to_string));
        words.push(tail.to_string_lossy().into_owned());
        words.join(" ")
    };
    let prog_name = program.file_name().unwrap_or_default().to_string_lossy();
    let mut argv: Vec<OsString> = args.iter().map(OsString::from).collect();
    if ext == "scala" {
        // scala-cli keeps its project in `.scala-build` beside the file
        // unless given a workspace, and picks the first JVM macOS lists
        // (an old applet plugin's, often) unless given the PATH's.
        argv.extend(["--workspace".into(), build.join("scala").into()]);
        if let Some(home) = find("java").and_then(|j| java_home(&j)) {
            argv.extend(["--java-home".into(), home.into()]);
        }
    }
    if !compiled {
        // A folder environment, when the file has one: a Julia project
        // (the hidden `.julia-env` or its own `Project.toml`) above it,
        // an R library (`.Rlib`) above it.
        let mut env: Vec<(String, String)> = Vec::new();
        let mut shown_line = shown(&prog_name, args, name);
        if ext == "jl" {
            let root = folder
                .ancestors()
                .map(crate::folder_env::julia_project)
                .find(|project| project.join("Project.toml").is_file());
            if let Some(root) = root {
                // One argument: `--project <dir>` would run <dir> as the
                // script, the value being optional.
                argv.push(format!("--project={}", root.display()).into());
                shown_line = format!(
                    "{prog_name} --project {} {}",
                    root.display(),
                    name.to_string_lossy()
                );
            }
        }
        if ext == "r"
            && let Some(lib) = folder
                .ancestors()
                .map(crate::folder_env::r_lib_dir)
                .find(|lib| lib.is_dir())
        {
            env.push(("R_LIBS".into(), lib.to_string_lossy().into_owned()));
        }
        argv.push(file.into());
        let run = Step {
            shown: shown_line,
            program,
            args: argv,
            cwd: folder,
            env,
        };
        return Ok(Plan { compile: None, run });
    }
    let stem = file.file_stem().unwrap_or(OsStr::new("main"));
    let binary = build.join(stem);
    if ext == "kt" {
        let jar = binary.with_extension("jar");
        let java = find("java").ok_or("“java” isn't installed (looked in your shell's PATH).")?;
        argv.extend([
            file.into(),
            "-include-runtime".into(),
            "-d".into(),
            jar.clone().into(),
        ]);
        return Ok(Plan {
            compile: Some(Compile {
                step: Step {
                    shown: shown(&prog_name, args, name),
                    program,
                    args: argv,
                    cwd: build.to_path_buf(),
                    env: vec![],
                },
                artifact: jar.clone(),
                compiler: Compiler::Kotlin,
            }),
            run: Step {
                shown: format!("java -jar {}.jar", stem.to_string_lossy()),
                program: java,
                args: vec!["-jar".into(), jar.into()],
                cwd: folder,
                env: vec![],
            },
        });
    }
    if ext == "rs"
        && let Some(manifest) = crate::folder_env::rust_env_manifest(&folder)
    {
        let CargoManifest { edition, deps } = CargoManifest::read(&manifest);
        let needs_cargo = std::fs::read_to_string(file)
            .map(|code| deps.iter().any(|d| code.contains(&d.ident())))
            .unwrap_or(!deps.is_empty());
        if needs_cargo {
            return plan_cargo(file, build, folder, cell, &manifest, find);
        }
        argv = vec!["--edition".into(), edition.into()];
    }
    let mut link_flags: Vec<OsString> = Vec::new();
    if matches!(ext.as_str(), "c" | "cpp" | "cc" | "cxx") {
        let lang = if ext == "c" { "c" } else { "cpp" };
        if cell.is_some() {
            argv.extend(["-iquote".into(), folder.clone().into()]);
        }
        if let Some((std_opt, flags)) = crate::folder_env::c_env_flags(&folder, lang) {
            if let Some(std_val) = std_opt {
                argv.retain(|a| !a.to_string_lossy().starts_with("-std="));
                argv.push(format!("-std={std_val}").into());
            }
            let mut iter = flags.into_iter();
            while let Some(flag) = iter.next() {
                if flag == "-framework" {
                    link_flags.push(flag.into());
                    if let Some(next) = iter.next() {
                        link_flags.push(next.into());
                    }
                } else if flag.starts_with("-l")
                    || flag.starts_with("-L")
                    || flag.starts_with("-Wl,")
                {
                    link_flags.push(flag.into());
                } else {
                    argv.push(flag.into());
                }
            }
        }
    }
    let compiler = if matches!(ext.as_str(), "c" | "cpp" | "cc" | "cxx") {
        // The compiler itself resolves nested includes and conditional
        // macros, with the program's flags; -P leaves out this run's own paths.
        let preprocess = link_flags.is_empty().then(|| {
            let mut args = argv.clone();
            args.extend([
                "-E".into(),
                "-P".into(),
                "-o".into(),
                build.join(PREPROCESSED).into(),
                file.into(),
            ]);
            Step {
                shown: shown(&prog_name, &[], name),
                program: program.clone(),
                args,
                cwd: build.to_path_buf(),
                env: vec![],
            }
        });
        Compiler::C { preprocess }
    } else {
        Compiler::Other
    };
    if ext == "zig" {
        let mut emit = OsString::from("-femit-bin=");
        emit.push(&binary);
        argv.extend([file.into(), emit]);
    } else {
        argv.extend(["-o".into(), binary.clone().into(), file.into()]);
        argv.extend(link_flags);
    }
    if ext == "rs" && cell.is_some_and(|c| !c.rust_warnings) {
        argv.push("-Awarnings".into());
    }
    // Built from inside `build`, so a compiler's side files land there too.
    // Go writes none, and builds from the file's folder so a go.mod there
    // (and the module's dependencies) count.
    let build_cwd = if ext == "go" {
        folder.clone()
    } else {
        build.to_path_buf()
    };
    Ok(Plan {
        compile: Some(Compile {
            step: Step {
                shown: shown(&prog_name, args, name),
                program,
                args: argv,
                cwd: build_cwd,
                env: vec![],
            },
            artifact: binary.clone(),
            compiler,
        }),
        run: Step {
            shown: format!("./{}", stem.to_string_lossy()),
            program: binary,
            args: vec![],
            cwd: folder,
            env: vec![],
        },
    })
}

/// A Rust `file` that uses crates of the environment at `env_manifest`:
/// built by Cargo, as a crate made for it in `build`.
fn plan_cargo(
    file: &Path,
    build: &Path,
    folder: PathBuf,
    cell: Option<&Cell>,
    env_manifest: &Path,
    find: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<Plan, String> {
    let CargoManifest { edition, deps } = CargoManifest::read(env_manifest);
    let cargo = find("cargo").ok_or("“cargo” isn't installed (looked in your shell's PATH).")?;
    let mut bin_name: String = file
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '-' => c,
            _ => '_',
        })
        .collect();
    if bin_name.is_empty() {
        bin_name = "main".into();
    }
    let mut manifest = crate_manifest(
        "orchid-run",
        &edition,
        &format!(
            "[[bin]]\nname = \"{bin_name}\"\npath = {}",
            crate::tool_env::quoted(&file.to_string_lossy())
        ),
        deps.iter().map(|d| d.line.as_str()),
    );
    // A cell inherits crates used by other cells in the same environment.
    if cell.is_some() {
        manifest.push_str("\n[lints.cargo]\nunused_dependencies = \"allow\"\n");
    }
    std::fs::create_dir_all(build).map_err(|e| e.to_string())?;
    let run_manifest = build.join("Cargo.toml");
    std::fs::write(&run_manifest, manifest).map_err(|e| e.to_string())?;
    let _ = std::fs::copy(
        env_manifest.with_file_name("Cargo.lock"),
        build.join("Cargo.lock"),
    );
    let target_dir = build.join("target");
    let artifact = target_dir.join("debug").join(&bin_name);
    let quiet = cell.is_some_and(|c| !c.rust_warnings);
    let mut args: Vec<OsString> = vec![
        if quiet { "rustc" } else { "build" }.into(),
        "--quiet".into(),
        "--manifest-path".into(),
        run_manifest.into(),
        "--target-dir".into(),
        target_dir.into(),
    ];
    if quiet {
        args.extend(["--".into(), "-Awarnings".into()]);
    }
    Ok(Plan {
        compile: Some(Compile {
            step: Step {
                shown: format!(
                    "cargo build {}",
                    file.file_name().unwrap_or_default().to_string_lossy()
                ),
                program: cargo,
                args,
                cwd: build.to_path_buf(),
                env: vec![],
            },
            artifact: artifact.clone(),
            compiler: Compiler::Cargo {
                local_crates: deps.iter().any(|d| d.local),
                env_dir: env_manifest.parent().unwrap_or(Path::new("")).to_path_buf(),
            },
        }),
        run: Step {
            shown: format!("./{bin_name}"),
            program: artifact,
            args: vec![],
            cwd: folder,
            env: vec![],
        },
    })
}

/// The JDK a `java` on the PATH belongs to (its links followed): the
/// folder above its `bin`.
fn java_home(java: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(java).ok()?;
    Some(real.parent()?.parent()?.to_path_buf())
}

/// Runs in progress, by the UI's run id, and where builds go.
pub struct Runs {
    /// `<app cache>/run`: emptied at launch, one folder per compiled run.
    dir: PathBuf,
    /// `<app cache>/bin`: cached compiled binaries across repeated runs.
    bin: PathBuf,
    /// `<app cache>/work`: programs' working folders, one per vault folder.
    work: PathBuf,
    /// `<app cache>/tools`: the files tools make for themselves.
    tools: PathBuf,
    /// Process group of each run's current step.
    live: Mutex<HashMap<u32, i32>>,
    stopped: Mutex<HashSet<u32>>,
    path: OnceLock<OsString>,
    seq: AtomicU64,
    /// Cached `work::prepare` results per source folder, keyed by folder mtime.
    work_cache: Mutex<HashMap<PathBuf, (SystemTime, PathBuf)>>,
    /// Persistent `in-english --serve` workers + compile lock.
    english: english::EnglishPool,
    /// Builds older than this are a crashed run's.
    started: SystemTime,
}

impl Runs {
    /// Builds go in `<cache>/run`, which is cleared now (a crash may have
    /// left some); working folders and tools' files, beside it, are kept.
    /// `path` fixes the PATH programs are found on; `None` asks the login shell.
    pub fn new(cache: &Path, path: Option<OsString>) -> Runs {
        let runs = Self::new_deferred(cache, path);
        remove_dir_background(&runs.dir);
        runs
    }

    /// Like [`Runs::new`], without spawning stale-directory cleanup immediately.
    /// Call [`Runs::housekeeping`] once app launch has settled.
    pub fn new_deferred(cache: &Path, path: Option<OsString>) -> Runs {
        Runs {
            dir: cache.join("run"),
            bin: cache.join("bin"),
            work: cache.join("work"),
            tools: cache.join("tools"),
            live: Mutex::new(HashMap::new()),
            stopped: Mutex::new(HashSet::new()),
            path: path.map_or_else(OnceLock::new, OnceLock::from),
            seq: AtomicU64::new(0),
            work_cache: Mutex::new(HashMap::new()),
            english: english::EnglishPool::default(),
            started: SystemTime::now(),
        }
    }

    /// Remove stale build files left behind by a prior crashed run, not
    /// those of a run started since launch.
    pub fn housekeeping(&self) {
        remove_older(&self.dir, self.started);
    }

    /// Where the working folders are.
    pub fn work_root(&self) -> &Path {
        &self.work
    }
}

/// How far a file's time can run behind the clock: Linux stamps files with the
/// time of its last tick, 10 ms apart at most.
const FILE_TIME_LAG: Duration = Duration::from_millis(10);

/// Delete what in `dir` was last changed before `started`, but nothing that
/// may have been made since and only looks older ([`FILE_TIME_LAG`]).
pub(crate) fn remove_older(dir: &Path, started: SystemTime) {
    orchid_api::fs::prune_where(dir, |entry| {
        entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t + FILE_TIME_LAG < started)
    });
}

/// Move `dir` aside atomically and delete it on a background thread so startup
/// does not block on recursive filesystem deletion.
pub(crate) fn remove_dir_background(dir: &Path) {
    if !dir.exists() {
        return;
    }
    let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
        let _ = std::fs::remove_dir_all(dir);
        return;
    };
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let stale = dir.with_file_name(format!("{name}.old.{}.{nanos}", std::process::id()));
    match std::fs::rename(dir, &stale) {
        Ok(()) => {
            std::thread::spawn(move || {
                let _ = std::fs::remove_dir_all(stale);
            });
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

impl Runs {
    /// The environment for programs run in the vault, so the files tools
    /// make for themselves land in the cache, not beside a note.
    pub fn tool_env(&self) -> Vec<(String, String)> {
        crate::tools::env(&self.tools)
    }

    /// `folder`'s working folder, up to date; `folder` itself if it can't be
    /// made.
    pub fn work_dir(&self, folder: &Path) -> PathBuf {
        let mtime = std::fs::metadata(folder).and_then(|m| m.modified()).ok();
        if let Some(mtime) = mtime
            && let Some((cached_mtime, cached_dir)) = self.work_cache.lock().get(folder)
            && *cached_mtime == mtime
            && cached_dir.is_dir()
            && (cached_dir.join("resources").exists()
                || !folder
                    .parent()
                    .is_some_and(|p| p.join("resources").is_dir()))
        {
            return cached_dir.clone();
        }
        match crate::work::prepare(&self.work, folder) {
            Ok(dir) => {
                if let Some(mtime) = mtime {
                    let mut cache = self.work_cache.lock();
                    if cache.len() >= 128 {
                        cache.clear();
                    }
                    cache.insert(folder.to_path_buf(), (mtime, dir.clone()));
                }
                dir
            }
            Err(e) => {
                eprintln!("working folder for {}: {e}", folder.display());
                folder.to_path_buf()
            }
        }
    }

    /// Where manim scene files render, one folder per run.
    pub fn media_dir(&self) -> PathBuf {
        self.dir.join("media")
    }

    pub fn search_path(&self) -> &OsString {
        self.path.get_or_init(login_path)
    }

    /// Run `file` (absolute, in the vault at `root`), calling `out` with its
    /// output as it comes. Its book's environment is made first, and what a
    /// Python file imports that its Python lacks (a `pygame` game) installed.
    pub async fn run_file(
        &self,
        id: u32,
        file: &Path,
        root: &Path,
        out: &(dyn Fn(RunOutput) + Send + Sync),
    ) -> CmdResult<RunExit> {
        // The UI's ids are reused: an old stop isn't this run's.
        self.stopped.lock().remove(&id);
        crate::folder_env::ensure_file_env(file, root, self.search_path())
            .await
            .map_err(CmdError::CantRun)?;
        let ready = crate::folder_env::ensure_run_python(
            file,
            root,
            self.search_path(),
            &|| self.is_stopped(id),
            &|line| out(RunOutput::Command { line }),
        )
        .await;
        let ended = |code, stopped| {
            Ok(RunExit {
                code,
                millis: 0,
                stopped,
            })
        };
        if self.is_stopped(id) {
            return ended(None, true);
        }
        if let Err(why) = ready {
            out(RunOutput::Stderr {
                text: format!("{why}\n"),
            });
            return ended(Some(1), false);
        }
        tokio::task::block_in_place(|| {
            orchid_api::guard(|| self.run_vault_file(id, file, root, &|o| out(o)))
        })
    }

    /// `run_file`, its environment ready. Blocks until the program ends.
    pub(crate) fn run_vault_file(
        &self,
        id: u32,
        file: &Path,
        root: &Path,
        out: &dyn Fn(RunOutput),
    ) -> CmdResult<RunExit> {
        // The UI's ids are reused: an old stop isn't this run's.
        self.stopped.lock().remove(&id);
        let python = if extension(file) == "py" {
            crate::folder_env::folder_python(file, root).map_err(CmdError::CantRun)?
        } else {
            None
        };
        self.run_in(id, file, None, python.as_deref(), out)
    }

    /// Run `file` with `python`, if it needs one and it's given, else the
    /// PATH's. A `cell`'s program runs in its note's working folder, and a
    /// stop that came before it started counts.
    pub(crate) fn run_in(
        &self,
        id: u32,
        file: &Path,
        cell: Option<&Cell>,
        python: Option<&Path>,
        out: &dyn Fn(RunOutput),
    ) -> CmdResult<RunExit> {
        let started = Instant::now();
        let folder = cell
            .map(|c| c.folder)
            .or(file.parent())
            .unwrap_or(Path::new("/"));
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let build = BuildDir(self.dir.join(format!("{id}-{n}")));
        let find = |name: &str| match (name, python) {
            ("python3" | "python", Some(python)) => Some(python.to_path_buf()),
            _ => find_program(name, self.search_path()),
        };
        // A manim scene file renders into a cache kept for the file (a cell's,
        // for its note's folder), so unchanged animations and formulas aren't
        // made again; what it renders is moved out for the UI to play.
        let cache = is_scene_file(file).then(|| {
            let mut key = DefaultHasher::new();
            (folder, file.file_name()).hash(&mut key);
            self.media_dir()
                .join(format!("cache/{:016x}", key.finish()))
        });
        let mut plan = match &cache {
            Some(cache) => plan_manim(file, cache, &find).map(|run| Plan { compile: None, run }),
            None => plan(file, &build.0, cell, &find),
        }
        .map_err(CmdError::CantRun)?;
        // A compiled program is reused when its source, dependencies and
        // compiler flags match an earlier run's.
        let mut cached = None;
        if let Some(compile) = &mut plan.compile {
            if let Compiler::Cargo { env_dir, .. } = &compile.compiler {
                // Share Cargo intermediates, keeping each run's executable private.
                let mut key = DefaultHasher::new();
                env_dir.hash(&mut key);
                let shared = self
                    .dir
                    .with_file_name("cargo")
                    .join(format!("{:016x}", key.finish()));
                compile.step.env.push((
                    "CARGO_BUILD_BUILD_DIR".into(),
                    shared.to_string_lossy().into_owned(),
                ));
            }
            std::fs::create_dir_all(&build.0).map_err(|e| CmdError::Io(e.to_string()))?;
            cached = self.cached_program(id, file, &build.0, cell.is_some(), compile);
        } else if plan.run.program.file_name().and_then(OsStr::to_str) == Some("lake") {
            let lake_bin = direct_tool(&plan.run.program, folder, self.search_path())
                .unwrap_or_else(|| plan.run.program.clone());
            // Bypass `lake env` startup overhead on repeat runs by caching the
            // Lake environment delta and invoking the direct `lean` binary.
            if plan.run.args.len() >= 4
                && plan.run.args[0] == "-d"
                && plan.run.args[2] == "env"
                && plan.run.args[3] == "lean"
                && let Some(env) =
                    lake_env(Path::new(&plan.run.args[1]), &lake_bin, self.search_path())
            {
                let direct_lean_bin = direct_prefix(&plan.run.program, folder, self.search_path())
                    .map(|p| p.join("bin/lean"))
                    .filter(|p| p.is_file())
                    .or_else(|| {
                        env.iter()
                            .find(|(k, _)| k == "LEAN")
                            .map(|(_, v)| PathBuf::from(v))
                            .filter(|p| p.is_file())
                    })
                    .or_else(|| find("lean"));
                if let Some(lean_bin) = direct_lean_bin {
                    plan.run.program = lean_bin;
                    plan.run.args.drain(..4);
                    plan.run.env.extend(env);
                } else {
                    plan.run.program = lake_bin;
                }
            } else {
                plan.run.program = lake_bin;
            }
        } else if plan.run.program.file_name().and_then(OsStr::to_str) == Some("lean")
            && let Some(direct) = direct_tool(&plan.run.program, folder, self.search_path())
        {
            plan.run.program = direct;
        }
        if let Some(program) = cached.as_ref().filter(|p| p.is_file())
            && let Some(compile) = plan.compile.take()
        {
            if compile.compiler == Compiler::Kotlin {
                plan.run.args = vec!["-jar".into(), program.into()];
            } else {
                plan.run.program.clone_from(program);
            }
        }
        // The program runs in its folder's working folder (a cell's, its
        // note's), so what it writes stays out of the vault.
        let work = self.work_dir(folder);
        plan.run.cwd.clone_from(&work);
        let mut budget = Budget::new(out);
        let mut code = Some(0);
        let since = SystemTime::now();
        if let Some(compile) = &plan.compile
            && !self.is_stopped(id)
        {
            let output_before = budget.left;
            code = self.show_step(id, &compile.step, &mut budget)?;
            // One with warnings is built again, for them to show again.
            if code == Some(0)
                && budget.left == output_before
                && let Some(cached) = &cached
            {
                save_compiled_cache(&compile.artifact, cached, id, n);
            }
        }
        if code == Some(0) && !self.is_stopped(id) {
            let is_lean_check =
                extension(file) == "lean" && !plan.run.args.iter().any(|a| a == "--run");
            code = if is_lean_check
                && let Some(res) = self.try_lean_check(id, file, &plan.run.shown, &mut budget)
            {
                res?
            } else {
                self.show_step(id, &plan.run, &mut budget)?
            };
        }
        // What manim rendered (kept until Orchid next starts), then the
        // pictures and videos the program saved.
        let mut media = cache
            .map(|cache| rendered(&cache, since, &self.media_dir().join(format!("{id}-{n}"))))
            .unwrap_or_default();
        media.extend(crate::work::made(&work, since));
        for (path, mime) in media {
            budget.send(RunOutput::Media {
                path: path.to_string_lossy().into_owned(),
                mime: mime.into(),
            });
        }
        let stopped = self.stopped.lock().remove(&id);
        Ok(RunExit {
            code,
            millis: millis_since(started),
            stopped,
        })
    }

    /// A file opened: for Lean, resolve its toolchain, warm its Lake env (if
    /// in a Lake project), and warm an `in-english` worker with its import
    /// header so the first run and "In English" open fast.
    pub fn prepare(&self, file: &Path) {
        if extension(file) == "lean" {
            if let Some(folder) = file.parent() {
                if let Some(lean) = find_program("lean", self.search_path()) {
                    direct_lean(&lean, folder, self.search_path());
                }
                if let Some(root) = lake_root(folder)
                    && let Some(lake) = find_program("lake", self.search_path())
                {
                    let lake_bin = direct_tool(&lake, folder, self.search_path()).unwrap_or(lake);
                    lake_env(&root, &lake_bin, self.search_path());
                }
            }
            self.warm_lean_in_english(file);
        }
    }

    /// Where the program `compile` builds of `file` is kept between runs;
    /// None if it can't be told from another's.
    fn cached_program(
        &self,
        id: u32,
        file: &Path,
        build: &Path,
        is_cell: bool,
        compile: &Compile,
    ) -> Option<PathBuf> {
        let cached = compiled_cache_entry(&self.bin, file, build, is_cell, compile)?;
        match &compile.compiler {
            Compiler::C { preprocess } => {
                let hash = self.preprocessed_hash(id, preprocess.as_ref()?, build)?;
                Some(cached.with_extension(format!("{hash:016x}")))
            }
            _ => Some(cached),
        }
    }

    fn preprocessed_hash(&self, id: u32, preprocess: &Step, build: &Path) -> Option<u64> {
        if self.is_stopped(id) {
            return None;
        }
        let mut budget = Budget::new(&|_| {});
        if self.step(id, preprocess, &mut budget).ok()? != Some(0) || budget.left != OUTPUT_LIMIT {
            return None;
        }
        let mut hash = DefaultHasher::new();
        let mut input = std::fs::File::open(build.join(PREPROCESSED)).ok()?;
        let mut block = [0; 65536];
        loop {
            let n = input.read(&mut block).ok()?;
            if n == 0 {
                break;
            }
            hash.write(&block[..n]);
        }
        Some(hash.finish())
    }

    /// Run `step`, its command line shown above its output.
    fn show_step(&self, id: u32, step: &Step, budget: &mut Budget) -> CmdResult<Option<i32>> {
        budget.send(RunOutput::Command {
            line: step.shown.clone(),
        });
        self.step(id, step, budget)
    }

    fn step(&self, id: u32, step: &Step, budget: &mut Budget) -> CmdResult<Option<i32>> {
        let mut cmd = Command::new(&step.program);
        cmd.args(&step.args)
            .current_dir(&step.cwd)
            .env("PATH", self.search_path())
            // No `__pycache__` beside the file (the tools' env), and output
            // as it is printed.
            .envs(self.tool_env())
            .envs(step.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .env("PYTHONUNBUFFERED", "1")
            // The panel shows plain text, not terminal colour codes.
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Its own process group, so Stop also ends what it started.
        let mut child = isolate_process_group(&mut cmd)
            .spawn()
            .map_err(|e| CmdError::CantRun(format!("{}: {e}", step.shown)))?;
        let pid = i32::try_from(child.id()).unwrap_or(0);
        self.live.lock().insert(id, pid);
        // A stop that came just before the process existed.
        if self.stopped.lock().contains(&id) {
            kill_group(pid);
        }
        let (tx, rx) = crossbeam_channel::unbounded();
        // Whether stdout, stderr are still being read.
        let mut open = [false, false];
        if let Some(stdout) = child.stdout.take() {
            open[0] = true;
            pump(stdout, false, tx.clone(), budget.spent.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            open[1] = true;
            pump(stderr, true, tx, budget.spent.clone());
        }
        let (exit_tx, exit_rx) = crossbeam_channel::bounded(1);
        std::thread::spawn(move || {
            let _ = exit_tx.send(child.wait());
        });
        let mut decoders = [Utf8::default(), Utf8::default()];
        // Passes a chunk on; at a stream's end, what's left of it. Chunks
        // read just before the limit was reached are dropped here.
        let mut take = |(err, bytes): (bool, Option<Vec<u8>>)| {
            if !budget.spent() {
                let decoder = &mut decoders[usize::from(err)];
                let text = match &bytes {
                    Some(bytes) => decoder.push(bytes),
                    None => decoder.finish(),
                };
                budget.text(err, text);
            }
            bytes.is_none()
        };
        let mut status: Option<std::io::Result<std::process::ExitStatus>> = None;
        let mut exited: Option<Instant> = None;
        let mut heard = Instant::now();
        while open.contains(&true) {
            if let Some(at) = exited {
                let quiet_left = DRAIN_QUIET.saturating_sub(heard.max(at).elapsed());
                let max_left = DRAIN_MAX.saturating_sub(at.elapsed());
                let wait = quiet_left.min(max_left);
                if wait.is_zero() {
                    break;
                }
                match rx.recv_timeout(wait) {
                    Ok(item) => {
                        heard = Instant::now();
                        let err = usize::from(item.0);
                        if take(item) {
                            open[err] = false;
                        }
                    }
                    Err(RecvTimeoutError::Disconnected) | Err(RecvTimeoutError::Timeout) => break,
                }
            } else {
                crossbeam_channel::select! {
                    recv(rx) -> msg => match msg {
                        Ok(item) => {
                            heard = Instant::now();
                            let err = usize::from(item.0);
                            if take(item) {
                                open[err] = false;
                            }
                        }
                        Err(_) => break,
                    },
                    recv(exit_rx) -> msg => match msg {
                        Ok(res) => {
                            status = Some(res);
                            exited = Some(Instant::now());
                        }
                        Err(_) => break,
                    },
                }
            }
        }
        // Everything read before it stopped waiting is kept; not what comes
        // after, which may never end.
        for _ in 0..rx.len() {
            let Ok(item) = rx.try_recv() else { break };
            let err = usize::from(item.0);
            if take(item) {
                open[err] = false;
            }
        }
        for (err, still) in open.into_iter().enumerate() {
            if still {
                take((err == 1, None));
            }
        }
        let status = match status {
            Some(res) => res,
            None => exit_rx
                .recv()
                .map_err(|_| CmdError::Io("process waiter exited unexpectedly".into()))?,
        }
        .map_err(|e| CmdError::Io(e.to_string()))?;
        self.live.lock().remove(&id);
        Ok(status.code())
    }

    /// Whether run `id` was stopped (before or while it ran).
    pub fn is_stopped(&self, id: u32) -> bool {
        self.stopped.lock().contains(&id)
    }

    /// Stop run `id` and everything it started.
    pub fn stop(&self, id: u32) {
        self.stopped.lock().insert(id);
        self.english.notify_waiters();
        if let Some(&pid) = self.live.lock().get(&id) {
            kill_group(pid);
        }
    }

    /// Drop a stop for run `id` that came after it ended.
    pub fn forget(&self, id: u32) {
        self.stopped.lock().remove(&id);
    }

    /// Stop every run (the page reloaded, or Orchid is quitting).
    pub fn stop_all(&self) {
        let ids: Vec<u32> = self.live.lock().keys().copied().collect();
        for id in ids {
            self.stop(id);
        }
        self.english.stop_all();
    }
}

/// Max cached compiled binaries kept under `<cache>/bin`.
const COMPILED_CACHE_MAX: usize = 256;

/// Where a compiled program is kept in `bin_dir`: keyed by its source,
/// extension, compiler program + flags (a vault file's path among them), and
/// for Cargo cells the generated manifest + `Cargo.lock`, so a cell's repeat
/// runs hit the cache across ephemeral directories. None when other files
/// decide what is built too.
fn compiled_cache_entry(
    bin_dir: &Path,
    file: &Path,
    build_dir: &Path,
    is_cell: bool,
    compile: &Compile,
) -> Option<PathBuf> {
    let ext = extension(file);
    let is_cargo = match compile.compiler {
        // Cargo knows every file of a local crate, and those a vault file's
        // modules and `include_str!`s are in, and builds only what changed.
        Compiler::Cargo { local_crates, .. } if local_crates || !is_cell => return None,
        Compiler::Cargo { .. } => true,
        _ => false,
    };
    let source = std::fs::read(file).ok()?;
    if !stands_alone(file, &ext, &String::from_utf8_lossy(&source)) {
        return None;
    }
    let mut h = DefaultHasher::new();
    is_cell.hash(&mut h);
    ext.hash(&mut h);
    source.hash(&mut h);
    if is_cargo {
        let manifest = std::fs::read_to_string(build_dir.join("Cargo.toml")).ok()?;
        let lock = std::fs::read(build_dir.join("Cargo.lock")).ok()?;
        // Not the cell's own file, new each run.
        for line in manifest.lines().filter(|l| !l.starts_with("path =")) {
            line.hash(&mut h);
        }
        lock.hash(&mut h);
    }
    compile.step.program.hash(&mut h);
    let build_str = build_dir.to_string_lossy();
    let file_str = file.to_string_lossy();
    for arg in &compile.step.args {
        let s = arg.to_string_lossy();
        if s.contains(build_str.as_ref()) || (is_cell && s.contains(file_str.as_ref())) {
            continue;
        }
        arg.hash(&mut h);
    }
    let jar = if compile.compiler == Compiler::Kotlin {
        ".jar"
    } else {
        ""
    };
    Some(bin_dir.join(format!("{:016x}{jar}", h.finish())))
}

/// Whether nothing but `file` itself, its text `source`, decides what it
/// compiles to; when in doubt, not. C's headers are told by `preprocessed_hash`.
fn stands_alone(file: &Path, ext: &str, source: &str) -> bool {
    match ext {
        "rs" => !source.contains("include") && !has_outer_module(source),
        "go" => {
            !source.contains("go:embed")
                && !source.contains("\"C\"")
                && !file
                    .ancestors()
                    .skip(1)
                    .any(|dir| dir.join("go.mod").is_file())
        }
        "zig" => {
            !["@embedFile", "@cImport", "@cInclude"]
                .iter()
                .any(|b| source.contains(b))
                && source.matches("@import").count()
                    == source.matches("@import(\"std\")").count()
                        + source.matches("@import(\"builtin\")").count()
        }
        _ => true,
    }
}

/// Whether Rust `source` may have a module in a file of its own: a `mod` not
/// followed by its name and `{`.
fn has_outer_module(source: &str) -> bool {
    let in_word = |c: char| c.is_alphanumeric() || c == '_';
    source.match_indices("mod").any(|(at, word)| {
        let rest = &source[at + word.len()..];
        !source[..at].ends_with(in_word)
            && !rest.starts_with(in_word)
            && !rest
                .trim_start()
                .trim_start_matches(in_word)
                .trim_start()
                .starts_with('{')
    })
}

fn save_compiled_cache(built: &Path, cached: &Path, id: u32, seq: u64) {
    let Some(dir) = cached.parent() else {
        return;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let tmp = dir.join(format!(".tmp-{id}-{seq}"));
    let placed = std::fs::hard_link(built, &tmp)
        .or_else(|_| std::fs::copy(built, &tmp).map(|_| ()))
        .is_ok();
    if placed && std::fs::rename(&tmp, cached).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .filter_map(|e| {
            let mtime = e.metadata().ok()?.modified().ok()?;
            Some((mtime, e.path()))
        })
        .collect();
    if files.len() > COMPILED_CACHE_MAX {
        files.sort_by_key(|(t, _)| *t);
        for (_, path) in files.iter().take(files.len() - COMPILED_CACHE_MAX) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Moves the videos and pictures manim rendered into `media` since `since`
/// (not the cached pieces they were made from) into `into`, oldest first:
/// the order of the scenes.
fn rendered(media: &Path, since: SystemTime, into: &Path) -> Vec<(PathBuf, &'static str)> {
    let mut found: Vec<(SystemTime, PathBuf, &'static str)> = ["videos", "images"]
        .iter()
        .flat_map(|dir| {
            WalkDir::new(media.join(dir))
                .into_iter()
                .filter_entry(|e| e.file_name() != "partial_movie_files")
                .flatten()
        })
        .filter_map(|e| {
            let mime = crate::work::media_mime(e.path())?;
            let modified = e.metadata().ok()?.modified().ok()?;
            (e.file_type().is_file() && modified >= since).then(|| (modified, e.into_path(), mime))
        })
        .collect();
    found.sort();
    if !found.is_empty() {
        let _ = std::fs::create_dir_all(into);
    }
    found
        .into_iter()
        .map(|(_, path, mime)| {
            let to = into.join(path.file_name().unwrap_or_default());
            (
                if std::fs::rename(&path, &to).is_ok() {
                    to
                } else {
                    path
                },
                mime,
            )
        })
        .collect()
}

/// Milliseconds since `started`, for an exit's `millis`.
pub fn millis_since(started: Instant) -> u32 {
    u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX)
}

/// Reads `pipe` on a thread of its own and sends what it reads. Once the
/// output limit is `spent`, it still reads (so the program never blocks on
/// a full pipe) but drops it: a program may print faster than it's shown.
fn pump(
    mut pipe: impl Read + Send + 'static,
    err: bool,
    tx: crossbeam_channel::Sender<(bool, Option<Vec<u8>>)>,
    spent: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        let mut buf = vec![0; 16 * 1024];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) if spent.load(Ordering::Relaxed) => {}
                Ok(n) => {
                    if tx.send((err, Some(buf[..n].to_vec()))).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = tx.send((err, None));
    });
}

/// Sends output until `OUTPUT_LIMIT` or `LINE_LIMIT`, then one `Truncated`.
struct Budget<'a> {
    left: usize,
    lines_left: usize,
    /// The last text sent ended mid-line, so the next text goes on with it.
    open_line: bool,
    /// Set once the output is cut, for the pipe readers to stop sending.
    spent: Arc<AtomicBool>,
    out: &'a dyn Fn(RunOutput),
}

impl<'a> Budget<'a> {
    fn new(out: &'a dyn Fn(RunOutput)) -> Self {
        Self {
            left: OUTPUT_LIMIT,
            lines_left: LINE_LIMIT,
            open_line: false,
            spent: Arc::default(),
            out,
        }
    }

    /// The limit is reached: further output is dropped.
    fn spent(&self) -> bool {
        self.spent.load(Ordering::Relaxed)
    }

    fn send(&mut self, item: RunOutput) {
        (self.out)(item);
    }

    fn text(&mut self, err: bool, mut text: String) {
        if text.is_empty() || self.spent() {
            return;
        }
        let (end, lines) = fit(&text, self.left, self.lines_left, self.open_line);
        let over = end < text.len();
        text.truncate(end);
        self.left -= end;
        self.lines_left -= lines;
        if !text.is_empty() {
            self.open_line = !text.ends_with('\n');
        }
        if over {
            self.spent.store(true, Ordering::Relaxed);
        }
        if !text.is_empty() {
            self.send(if err {
                RunOutput::Stderr { text }
            } else {
                RunOutput::Stdout { text }
            });
        }
        if over {
            self.send(RunOutput::Truncated);
        }
    }
}

/// Turns chunks into text without splitting a character across two.
#[derive(Default)]
struct Utf8 {
    pending: Vec<u8>,
}

impl Utf8 {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let keep = match std::str::from_utf8(&self.pending) {
            Ok(_) => 0,
            // Cut short at the end: keep those bytes for the next chunk.
            Err(e) if e.error_len().is_none() => self.pending.len() - e.valid_up_to(),
            Err(_) => 0,
        };
        let rest = self.pending.split_off(self.pending.len() - keep);
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending = rest;
        text
    }

    fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

/// A compiled run's build folder, deleted when the run ends however it ends.
struct BuildDir(PathBuf);

impl Drop for BuildDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The PATH a Terminal would have. An app opened from the Dock gets only
/// the system folders, so ask the login shell once, and add the usual
/// install folders in case that fails.
fn login_path() -> OsString {
    #[cfg(windows)]
    {
        std::env::var_os("PATH").unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        let default_shell = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/bash"
        };
        let shell = std::env::var_os("SHELL").unwrap_or_else(|| default_shell.into());
        let from_shell = shell_path(&shell, Duration::from_secs(5));
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default();
        let mut dirs: Vec<PathBuf> = Vec::new();
        if let Some(p) = from_shell {
            dirs.extend(std::env::split_paths(&p));
        }
        if let Some(p) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&p));
        }
        dirs.extend(
            [
                "/opt/homebrew/bin",
                "/home/linuxbrew/.linuxbrew/bin",
                "/usr/local/bin",
                "/usr/local/go/bin",
                "/usr/bin",
                "/bin",
                "/usr/sbin",
                "/sbin",
                "/snap/bin",
            ]
            .map(PathBuf::from),
        );
        // A Mac's /home is for network folders: each look in a missing one
        // takes 10 ms, and every program is looked for in all of these.
        #[cfg(target_os = "macos")]
        dirs.retain(|dir| !dir.starts_with("/home") || dir.is_dir());
        dirs.extend(tex_dirs());
        dirs.extend(
            [
                ".cargo/bin",
                ".elan/bin",
                ".bun/bin",
                ".local/bin",
                ".deno/bin",
                ".juliaup/bin",
                "go/bin",
            ]
            .map(|d| home.join(d)),
        );
        let mut seen = HashSet::new();
        dirs.retain(|d| !d.as_os_str().is_empty() && seen.insert(d.clone()));
        std::env::join_paths(dirs).unwrap_or_default()
    }
}

/// The installed Orchid's data folder, as Tauri's `app_data_dir` names it, for
/// tests that use what Orchid installed (formatters, language servers).
#[cfg(any(test, feature = "test-support"))]
pub fn installed_data_dir() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
    };
    Some(base.join("dev.orchid.app"))
}

/// The PATH `shell` has as an interactive login shell, or None if it doesn't
/// say within `limit`.
#[cfg(not(windows))]
fn shell_path(shell: &OsStr, limit: Duration) -> Option<String> {
    let marker = "__ORCHID_PATH__";
    let mut cmd = Command::new(shell);
    cmd.args([
        "-l",
        "-i",
        "-c",
        &format!("printf '\\n{marker}%s\\n' \"$PATH\""),
    ])
    .stdin(Stdio::null())
    .stderr(Stdio::null())
    .stdout(Stdio::piped());
    let child = isolate_process_group(&mut cmd).spawn().ok()?;
    let text = wait_output(child, marker, limit)?;
    marker_line(&text, marker).map(String::from)
}

/// The rest of the first whole line of `text` that starts with `marker`.
fn marker_line<'a>(text: &'a str, marker: &str) -> Option<&'a str> {
    text.split_inclusive('\n')
        .filter(|l| l.ends_with('\n'))
        .find_map(|l| l.strip_prefix(marker))
        .map(|rest| rest.trim_end_matches(['\n', '\r']))
}

/// The child's stdout up to the end of the first line that starts with `marker`
/// (or to the end, if it never comes), or None if that takes longer than
/// `limit`. Either way the child's process group is killed: a job it started
/// in the background may hold stdout open long after it exits.
fn wait_output(mut child: std::process::Child, marker: &str, limit: Duration) -> Option<String> {
    let deadline = Instant::now() + limit;
    let (tx, rx) = crossbeam_channel::unbounded();
    if let Some(stdout) = child.stdout.take() {
        pump(stdout, false, tx, Arc::default());
    }
    let mut bytes = Vec::new();
    let said = loop {
        match rx.recv_deadline(deadline) {
            Ok((_, Some(chunk))) => {
                bytes.extend_from_slice(&chunk);
                if marker_line(&String::from_utf8_lossy(&bytes), marker).is_some() {
                    break true;
                }
            }
            Ok((_, None)) | Err(RecvTimeoutError::Disconnected) => break true,
            Err(RecvTimeoutError::Timeout) => break false,
        }
    };
    // Not yet reaped, so its id still names its group.
    kill_group(i32::try_from(child.id()).unwrap_or(0));
    let _ = child.kill();
    let _ = child.wait();
    said.then(|| String::from_utf8_lossy(&bytes).into_owned())
}

mod english;
mod export;
pub(crate) mod read_ahead;

#[cfg(test)]
mod tests;
