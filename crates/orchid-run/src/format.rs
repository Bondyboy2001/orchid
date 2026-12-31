//! Format code as its language's own formatter does (`3*4` → `3 * 4`): a
//! notebook's cell, a note's code block or a whole source file, through
//! stdin or a private batch of temporary files. The style is the formatter's default, or the
//! config file it finds from the file's folder up (`ruff.toml`, `air.toml`,
//! `.clang-format`, `rustfmt.toml`, `deno.json`), so a notebook and the
//! source files beside it agree. Python's imports are sorted too; with no
//! Ruff config, lines are [`LINE_LENGTH`] wide, a bracket splits one item
//! per line only when its line is too long (trailing commas don't hold it
//! open), and docstring examples are formatted. Rust cells are as wide,
//! with no `rustfmt.toml`. Without a formatter config,
//! Orchid groups simple statements and leaves one blank line around
//! control-flow blocks. Kernel commands such as evcxr's `:dep` and
//! xeus-cpp's `%%file` stay as written.
//!
//! Ruff, Air and clang-format come from the login PATH, else install into
//! Orchid's own venv the first time; Runic (Julia's) into a Julia project
//! beside it. rustfmt, Deno (JavaScript, TypeScript, JSON, CSS, HTML, YAML)
//! and gofmt must be installed.
//!
//! A note's Python cells go to one Ruff, as one notebook; Runic runs in a
//! Julia kept for it (a Julia takes 0.2 s to start, Runic 1 ms to format),
//! which quits once unused for a while.
//!
//! formatters/
//!   python/   venv with ruff, air, clang-format
//!   julia/    project with Runic

mod batch;
mod blank_lines;
mod c;
mod config;
mod go;
mod guard;
mod install;
mod julia;
mod kept;
mod process;
mod python;
mod rust;

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::run::find_program;
use c::{Indents, clang_cell};
use config::{ByMtime, CargoManifest};
use julia::Runic;
use kept::Kept;
use process::{Spare, cwd_for, pipe, pipe_spared};
use python::RuffServer;
use rust::{above_the_function, in_main, put_back, unwrap_body};

pub(crate) use config::find_up;
pub use python::LINE_LENGTH;

/// A formatter that hangs is given up on; Runic's first run compiles.
const TIMEOUT: Duration = Duration::from_secs(30);

/// How many formatters a note's cells start at once: one a core.
fn at_once() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get())
}

/// Pull work only when a slot opens, so large notes don't queue a task
/// (and its owned formatter arguments) for every cell at once.
async fn run_cells<T, F>(mut pending: impl Iterator<Item = F>, mut done: impl FnMut(usize, T))
where
    T: Send + 'static,
    F: Future<Output = (usize, T)> + Send + 'static,
{
    let mut jobs = tokio::task::JoinSet::new();
    for job in pending.by_ref().take(at_once()) {
        jobs.spawn(job);
    }
    while let Some(result) = jobs.join_next().await {
        if let Ok((i, value)) = result {
            done(i, value);
        }
        if let Some(job) = pending.next() {
            jobs.spawn(job);
        }
    }
}

/// Ends `out` with a newline only if `code` had one, and never with more: Deno
/// adds one to SQL whose last string never closes, each time.
fn end_as(out: &mut String, code: &str) {
    let ended = out.ends_with('\n') && code.ends_with('\n');
    out.truncate(out.trim_end_matches('\n').len());
    if ended {
        out.push('\n');
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tool {
    Ruff,
    Air,
    Runic,
    Rustfmt,
    ClangFormat,
    Deno,
    Gofmt,
}

impl Tool {
    /// The files that hold a style of the user's for it, in place of the house one.
    fn configs(self) -> &'static [&'static str] {
        match self {
            Tool::Air => &["air.toml", ".air.toml"],
            Tool::ClangFormat => &[".clang-format", "_clang-format"],
            Tool::Deno => &["deno.json", "deno.jsonc"],
            Tool::Ruff | Tool::Runic | Tool::Rustfmt | Tool::Gofmt => &[],
        }
    }
}

type Formatter = (Tool, &'static str);

/// Each formatter's languages (as `languages::canonical` has them), by the
/// extension their code is passed as.
const FORMATS: &[(Tool, &str, &[&str])] = &[
    (Tool::Ruff, "py", &["python", "manim"]),
    (Tool::Ruff, "pyi", &["pyi"]),
    (Tool::Runic, "jl", &["julia"]),
    (Tool::Air, "R", &["r"]),
    (Tool::Rustfmt, "rs", &["rust"]),
    (Tool::ClangFormat, "c", &["c", "h"]),
    (Tool::ClangFormat, "cpp", &["cpp", "hpp", "hh", "hxx"]),
    (Tool::Gofmt, "go", &["go"]),
    (Tool::Deno, "js", &["javascript", "mjs", "cjs"]),
    (Tool::Deno, "jsx", &["jsx"]),
    (Tool::Deno, "ts", &["typescript", "mts", "cts"]),
    (Tool::Deno, "tsx", &["tsx"]),
    (Tool::Deno, "xml", &["xml"]),
    (Tool::Deno, "sql", &["sql"]),
    (Tool::Deno, "svelte", &["svelte"]),
    (Tool::Deno, "vue", &["vue"]),
    (Tool::Deno, "astro", &["astro"]),
    (Tool::Deno, "json", &["json"]),
    (Tool::Deno, "jsonc", &["jsonc"]),
    (Tool::Deno, "css", &["css"]),
    (Tool::Deno, "scss", &["scss"]),
    (Tool::Deno, "less", &["less"]),
    (Tool::Deno, "html", &["html", "htm"]),
    (Tool::Deno, "svg", &["svg"]),
    (Tool::Deno, "yaml", &["yaml", "yml"]),
];

/// The formatter for `language` (a fence name or a file extension), and the
/// extension the code is passed as.
fn tool(language: &str) -> Option<Formatter> {
    let name = crate::languages::canonical(language)?;
    FORMATS
        .iter()
        .find(|(_, _, names)| names.contains(&name.as_str()))
        .map(|&(tool, ext, _)| (tool, ext))
}

type Formatted = Result<Option<String>, String>;

/// `done`, unless the formatter spoiled `code`.
fn guarded(formatter: Option<Formatter>, code: &str, done: Formatted) -> Formatted {
    match (formatter, &done) {
        (Some((_, ext)), Ok(Some(out))) if !guard::intact(ext, code, out) => {
            Err(guard::SPOILED.into())
        }
        _ => done,
    }
}

pub struct Formatters(Arc<Inner>);

struct Inner {
    dir: PathBuf,
    /// Concurrent language batches share one budget for external processes.
    processes: tokio::sync::Semaphore,
    /// One install at a time: cells formatted at once wait for the first.
    install: tokio::sync::Mutex<()>,
    /// The Julia kept for Runic.
    julia: Arc<Kept<Runic>>,
    /// The `ruff server` for house-style Python formatting (0.1 ms warm vs
    /// ~7-15 ms per CLI spawn).
    ruff: Arc<Kept<RuffServer>>,
    /// The next rustfmt, started ahead.
    rustfmt_spare: Arc<Kept<Spare>>,
    /// The next clang-format, started ahead.
    clang_spare: Arc<Kept<Spare>>,
    clang_indents: Indents,
    /// Recent failed installs, shared by concurrent requests.
    failed: Mutex<HashMap<&'static str, (Instant, String)>>,
    /// Whether each `air` on the PATH is Posit's (Go's live-reloader is
    /// `air` too).
    airs: Mutex<HashMap<PathBuf, bool>>,
    /// Cached `find_program` lookups (`(name, PATH) -> path`), avoiding full
    /// `$PATH` scans on every single-cell format.
    programs: Mutex<HashMap<(&'static str, OsString), PathBuf>>,
    /// Existing formatter config files per directory, keyed by directory mtime
    /// so repeated `config()` lookups avoid 12 failed `stat` calls per ancestor.
    config_dirs: ByMtime<Vec<PathBuf>>,
    /// Whether a `pyproject.toml` has `[tool.ruff`, keyed by file mtime.
    pyproject_ruff: ByMtime<bool>,
    /// Parsed edition metadata from `Cargo.toml`, keyed by file mtime.
    cargo_manifests: ByMtime<CargoManifest>,
    /// Contents of `rustfmt.toml` / `.rustfmt.toml`, keyed by file mtime.
    rustfmt_configs: ByMtime<toml::Table>,
    /// Runic was installed again, once, after it wouldn't load.
    reinstalled: AtomicBool,
}

impl Formatters {
    pub fn new(dir: PathBuf) -> Formatters {
        Formatters(Arc::new(Inner {
            dir,
            processes: tokio::sync::Semaphore::new(at_once()),
            install: tokio::sync::Mutex::new(()),
            julia: Arc::default(),
            ruff: Arc::default(),
            rustfmt_spare: Arc::default(),
            clang_spare: Arc::default(),
            clang_indents: Indents::default(),
            failed: Mutex::new(HashMap::new()),
            airs: Mutex::new(HashMap::new()),
            programs: Mutex::new(HashMap::new()),
            config_dirs: Mutex::new(HashMap::new()),
            pyproject_ruff: Mutex::new(HashMap::new()),
            cargo_manifests: Mutex::new(HashMap::new()),
            rustfmt_configs: Mutex::new(HashMap::new()),
            reinstalled: AtomicBool::new(false),
        }))
    }

    /// `code` (in `language`) formatted; None for a language Orchid can't
    /// format. `file` is where it lives on disk (absolute): its folder is
    /// where the formatter looks for its config. A `cell` is part of a
    /// note, and keeps its lack of a final newline. An error is the
    /// formatter's (often the code doesn't parse). Unless `wait`, a
    /// formatter not installed yet is installed in the background, and
    /// this fails meanwhile.
    pub async fn format(
        &self,
        language: &str,
        code: &str,
        file: Option<&Path>,
        cell: bool,
        wait: bool,
        path_env: &OsStr,
    ) -> Result<Option<String>, String> {
        let formatter = tool(language);
        let done = self
            .0
            .format(formatter, code, file, cell, wait, path_env)
            .await;
        guarded(formatter, code, done)
    }

    /// Each of `codes`, a note's cells in `language`, formatted as `format`
    /// formats a cell.
    pub async fn format_cells(
        &self,
        language: &str,
        codes: Vec<String>,
        file: Option<PathBuf>,
        wait: bool,
        path_env: OsString,
    ) -> Vec<Result<Option<String>, String>> {
        let formatter = tool(language);
        let done = self
            .0
            .format_cells(formatter, &codes, file, wait, path_env)
            .await;
        std::iter::zip(&codes, done)
            .map(|(code, done)| guarded(formatter, code, done))
            .collect()
    }

    /// Each of `blocks` (language, code), a note's code blocks, formatted on
    /// its own as `format` formats a cell, a few at a time. Unlike
    /// `format_cells`, Python's aren't one Ruff: a clip's snippets often
    /// don't parse, and each one that doesn't makes a batch run again.
    pub async fn format_each(
        &self,
        blocks: Vec<(String, String)>,
        file: Option<PathBuf>,
        wait: bool,
        path_env: OsString,
    ) -> Vec<Result<Option<String>, String>> {
        let blocks: Vec<_> = blocks
            .into_iter()
            .map(|(lang, code)| (tool(&lang), code))
            .collect();
        let done = self
            .0
            .format_each(blocks.iter().cloned(), file, wait, path_env)
            .await;
        std::iter::zip(&blocks, done)
            .map(|((formatter, code), done)| guarded(*formatter, code, done))
            .collect()
    }

    /// The formatters' config files found from `file`'s folder up, as they
    /// are now (each one's path, size and when it last changed): what was
    /// formatted while this read the same still stands.
    pub fn config(&self, file: Option<&Path>) -> String {
        self.config_in(file, None)
    }

    /// Like `config`, stopping the ancestor walk at `root` when `file` is
    /// inside it.
    pub fn config_in(&self, file: Option<&Path>, root: Option<&Path>) -> String {
        let (folder, _) = self.0.place(file);
        let bound = root.filter(|r| folder.starts_with(r));
        let mut out = String::new();
        for dir in folder
            .ancestors()
            .take_while(|d| bound.is_none_or(|r| d.starts_with(r)))
        {
            for path in self.0.dir_configs(dir) {
                let Ok(meta) = std::fs::metadata(&path) else {
                    continue;
                };
                let changed = meta
                    .modified()
                    .ok()
                    .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |since| since.as_nanos());
                out += &format!("{}\t{}\t{changed}\n", path.display(), meta.len());
            }
        }
        out
    }
}

impl Inner {
    pub(super) fn find_cached(&self, name: &'static str, path_env: &OsStr) -> Option<PathBuf> {
        let key = (name, path_env.to_os_string());
        if let Some(cached) = self.programs.lock().get(&key).cloned()
            && cached.is_file()
        {
            return Some(cached);
        }
        let found = find_program(name, path_env)?;
        self.programs.lock().insert(key, found.clone());
        Some(found)
    }

    async fn format(
        self: &Arc<Self>,
        formatter: Option<Formatter>,
        code: &str,
        file: Option<&Path>,
        cell: bool,
        wait: bool,
        path_env: &OsStr,
    ) -> Result<Option<String>, String> {
        let Some((tool, ext)) = formatter else {
            return Ok(None);
        };
        if code.trim().is_empty() {
            return Ok(Some(code.to_string()));
        }
        if cell
            && tool == Tool::Rustfmt
            && let Some(mut parts) = rust::package_parts(code)
        {
            for (_, text, rust) in &mut parts {
                if *rust && !text.trim().is_empty() {
                    let one = self.format(formatter, text, file, true, wait, path_env);
                    // A file that can't be read is left as it is: running
                    // the cell says why.
                    if let Ok(Some(done)) = Box::pin(one).await {
                        *text = done;
                    }
                }
            }
            let mut out = rust::join_package(&parts);
            end_as(&mut out, code);
            return Ok(Some(out));
        }
        if cell && tool != Tool::Ruff && crate::notebook::has_magic(code) {
            return Ok(Some(code.to_string()));
        }
        // A C or C++ cell that starts as its kernel's command (`%%file a.txt`,
        // `?std::vector`, `!ls`) isn't code, and clang-format refuses nothing.
        if cell && tool == Tool::ClangFormat && c::kernel_command(code) {
            return Ok(Some(code.to_string()));
        }
        if cell && tool == Tool::Runic && julia::repl_command(code) {
            return Ok(Some(code.to_string()));
        }
        // A Python cell is a notebook's (`%timeit`, `!ls`).
        if cell && ext == "py" {
            let mut done = self
                .ruff_cells(&[code.to_string()], file, wait, path_env)
                .await;
            return done.pop().unwrap_or(Ok(None));
        }
        let (folder, stem) = self.place(file);
        let cwd = cwd_for(&folder);
        if tool == Tool::Runic {
            let out = self.runic_format(code, path_env, wait, &cwd).await?;
            let mut out = blank_lines::normalize(ext, out);
            end_as(&mut out, code);
            return Ok(Some(out));
        }
        // A source file is passed as itself (`types.pyi`, `a.h`); a cell as
        // its language's file beside the note.
        let named = match file {
            Some(file) if !cell => file.to_path_buf(),
            _ => folder.join(format!("{stem}.{ext}")),
        };
        let real_ext = named
            .extension()
            .map_or_else(|| ext.to_string(), |e| e.to_string_lossy().to_lowercase());
        let named = named.to_string_lossy().into_owned();

        let strings = |args: &[&str]| args.iter().map(|a| (*a).to_string()).collect::<Vec<_>>();
        // A Rust cell is statements: formatted as a function's body, each
        // line a level in, the level rustfmt indents by, so it comes off
        // exactly (and a string over lines keeps its text).
        let mut indent = None;
        let mut rust_configured = false;
        let (program, mut args) = match tool {
            Tool::Ruff => {
                return self
                    .ruff_source(code, &named, &folder, wait, path_env)
                    .await
                    .map(Some);
            }
            Tool::Runic => unreachable!("Runic formats in its own Julia"),
            Tool::Air => (
                self.python_tool("air", "air-formatter", path_env, wait)
                    .await?,
                strings(&["format", "--stdin-file-path", &named]),
            ),
            Tool::ClangFormat => (
                self.python_tool("clang-format", "clang-format", path_env, wait)
                    .await?,
                vec![format!("--assume-filename={named}")],
            ),
            Tool::Rustfmt => {
                let call = self.rustfmt(&folder, cell, path_env).await?;
                indent = call.indent;
                rust_configured = call.configured;
                (call.program, call.args)
            }
            Tool::Deno => {
                let program = self
                    .find_cached("deno", path_env)
                    .ok_or("Install Deno to format this file")?;
                let extension = if cell || real_ext == "htm" {
                    ext
                } else {
                    &real_ext
                };
                let mut args = strings(&["fmt", "--ext", extension]);
                if let Some(flag) = batch::deno_feature(extension) {
                    args.push(flag.into());
                }
                args.push("-".into());
                (program, args)
            }
            Tool::Gofmt => (
                self.find_cached("gofmt", path_env)
                    .ok_or("Install Go to format Go")?,
                Vec::new(),
            ),
        };
        let house = match tool {
            Tool::Rustfmt => !rust_configured,
            Tool::Gofmt => true,
            Tool::Ruff | Tool::Runic => false,
            Tool::Deno if !batch::is_script(ext) => false,
            _ => {
                let inner = self.clone();
                tokio::task::spawn_blocking(move || !inner.has_any_config(&folder, tool.configs()))
                    .await
                    .map_err(|e| e.to_string())?
            }
        };
        let finish = |out: String| {
            if house {
                blank_lines::normalize(ext, out)
            } else {
                out
            }
        };
        let _permit = self
            .processes
            .acquire()
            .await
            .expect("formatter pool is open");
        let mut out = if cell && tool == Tool::ClangFormat {
            if house {
                // Account for the two spaces of the LLVM wrapper indent.
                args.push(c::CELL_STYLE.into());
            }
            clang_cell(self, finish, &program, &args, code, &cwd, path_env).await?
        } else if let Some(indent) = &indent {
            let (wrapped, held) = in_main(code, indent);
            let spare = &self.rustfmt_spare;
            let out = pipe_spared(spare, &program, &args, wrapped, &cwd, path_env)
                .await
                .map_err(|e| above_the_function(&e))?;
            match unwrap_body(&finish(out), indent).and_then(|body| put_back(body, &held)) {
                Some(body) => body,
                None => return Ok(Some(code.to_string())),
            }
        } else if tool == Tool::Gofmt {
            finish(go::gofmt(&program, code, &cwd, path_env).await?)
        } else {
            let spare = match tool {
                Tool::Rustfmt => Some(&self.rustfmt_spare),
                Tool::ClangFormat => Some(&self.clang_spare),
                _ => None,
            };
            finish(match spare {
                Some(spare) => {
                    pipe_spared(spare, &program, &args, code.to_string(), &cwd, path_env).await?
                }
                None => pipe(&program, &args, code.to_string(), &cwd, path_env)
                    .await
                    .map_err(|why| process::locate_failure(ext, code, why))?,
            })
        };
        end_as(&mut out, code);
        Ok(Some(out))
    }

    /// The folder `file` is in (where config is looked for), and its name
    /// without its extension: Orchid's own and "cell" without one.
    fn place(&self, file: Option<&Path>) -> (PathBuf, String) {
        let folder = file
            .and_then(Path::parent)
            .map_or_else(|| self.dir.clone(), Path::to_path_buf);
        let stem = file
            .and_then(Path::file_stem)
            .map_or_else(|| "cell".into(), |s| s.to_string_lossy().into_owned());
        (folder, stem)
    }

    /// Each of `codes` formatted as `format` formats a cell: Python's by
    /// one Ruff, the rest a few at a time.
    async fn format_cells(
        self: &Arc<Self>,
        formatter: Option<Formatter>,
        codes: &[String],
        file: Option<PathBuf>,
        wait: bool,
        path_env: OsString,
    ) -> Vec<Result<Option<String>, String>> {
        match formatter {
            None => return vec![Ok(None); codes.len()],
            Some((Tool::Ruff, "py")) => {
                return self
                    .ruff_cells(codes, file.as_deref(), wait, &path_env)
                    .await;
            }
            Some((Tool::Runic, "jl")) if codes.len() >= 2 => {
                let (folder, _) = self.place(file.as_deref());
                let cwd = cwd_for(&folder);
                return self.runic_cells(codes, &path_env, wait, &cwd).await;
            }
            Some((Tool::Rustfmt, "rs")) if codes.len() >= 2 => {
                return self
                    .rust_file_batch(codes, file.as_deref(), wait, &path_env)
                    .await;
            }
            Some(formatter @ (Tool::Deno | Tool::ClangFormat | Tool::Gofmt | Tool::Air, _))
                if codes.len() >= 2 =>
            {
                if let Some(results) = self
                    .file_batch(formatter, codes, file.as_deref(), wait, &path_env)
                    .await
                {
                    return results;
                }
            }
            Some(_) => {}
        }
        let blocks = codes.iter().map(|code| (formatter, code.clone()));
        self.format_each(blocks, file, wait, path_env).await
    }

    async fn format_each(
        self: &Arc<Self>,
        blocks: impl ExactSizeIterator<Item = (Option<Formatter>, String)>,
        file: Option<PathBuf>,
        wait: bool,
        path_env: OsString,
    ) -> Vec<Result<Option<String>, String>> {
        let mut out = vec![Err("The formatter failed".to_string()); blocks.len()];
        let jobs = blocks.enumerate().map(|(i, (formatter, code))| {
            let inner = self.clone();
            let (file, path_env) = (file.clone(), path_env.clone());
            async move {
                let done = inner
                    .format(formatter, &code, file.as_deref(), true, wait, &path_env)
                    .await;
                (i, done)
            }
        });
        run_cells(jobs, |i, value| out[i] = value).await;
        out
    }
}

#[cfg(test)]
mod tests;
