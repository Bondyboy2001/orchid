//! Python: Ruff, its house style, and a note's cells formatted as one notebook.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::batch::{on_threads, private_tempdir};
use super::blank_lines;
use super::process::{TOO_LONG, cwd_for, pipe, run_stderr};
use super::{Inner, TIMEOUT, end_as, run_cells};

mod server;

pub(super) use server::RuffServer;

/// The persistent `ruff server` quits once unused this long.
const RUFF_IDLE: Duration = Duration::from_secs(300);

/// From this many cells, starting Ruff to format them all as files is quicker
/// than asking the server about one after another.
const AS_FILES: usize = 40;

/// Ruff, formatting Python cells as a notebook's, `stem`.ipynb, in its
/// note's folder.
struct Ruff {
    program: PathBuf,
    sort: Vec<String>,
    args: Vec<String>,
    cwd: PathBuf,
    path_env: OsString,
    stem: String,
}

impl Ruff {
    /// Each of `cells` formatted, or Ruff's error.
    async fn format(&self, cells: &[&str]) -> Result<Vec<String>, String> {
        let input = notebook_of(cells.iter().copied());
        let has_imports = cells.iter().any(|c| has_python_import(c));
        let out = sorted_and_formatted(
            &self.program,
            &self.sort,
            &self.args,
            input,
            has_imports,
            &self.cwd,
            &self.path_env,
        )
        .await?;
        cells_of(&out)
            .filter(|c| c.len() == cells.len())
            .ok_or_else(|| "Ruff gave no cell back".into())
    }

    /// Ruff's error `e` about a notebook of one cell, as about that cell.
    fn failure(&self, e: String) -> String {
        cell_failure(&e, &self.stem).map_or(e, |(_, why)| why)
    }
}

/// Whether Python cell `code` contains IPython magics or shell escapes
/// (`%timeit`, `%%bash`, `!ls`, `?obj`, `obj?`) that `ruff server` on a `.py`
/// document doesn't parse as standard Python.
fn has_ipython_magic(code: &str) -> bool {
    code.lines().any(|line| magic_line(line.trim()))
        && orchid_cells::syntax_tree("py", code).is_none_or(|t| t.root_node().has_error())
}

pub(super) fn magic_line(t: &str) -> bool {
    !t.starts_with('#')
        && (t.starts_with(['%', '!', '?'])
            || t.ends_with('?')
            || t.split_once('=')
                .is_some_and(|(_, rhs)| rhs.trim_start().starts_with(['%', '!'])))
}

/// If `code` is a `%%writefile` / `%%file` cell writing a Python module
/// (`.py` or a bare name with no extension, or bare `%%writefile`), returns
/// `(header, body, body_line_offset)` so `body` can be formatted as Python
/// and reattached under `header`. Returns `None` for non-Python targets
/// (`.txt`, `.json`, …), empty bodies, or single-URL download bodies.
fn split_python_writefile(code: &str) -> Option<(&str, &str, usize)> {
    let mut offset = 0usize;
    let mut line_no = 0usize;
    let mut magic_start = None;
    let mut magic_end = None;
    for part in code.split_inclusive('\n') {
        let line = part.trim_end_matches(['\r', '\n']);
        if magic_start.is_none() {
            let trimmed = line.trim_start();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                offset += part.len();
                line_no += 1;
                continue;
            }
            let mut words = trimmed.split_whitespace();
            let Some(kind @ ("%%writefile" | "%%file" | "%%pytest")) = words.next() else {
                return None;
            };
            if kind != "%%pytest"
                && let Some(target) = words.rfind(|w| !w.starts_with('-'))
            {
                let target = target.trim_matches(['"', '\'']);
                if Path::new(target).extension().is_some_and(|e| e != "py") {
                    return None;
                }
            }
            magic_start = Some(offset);
            magic_end = Some(offset + line.len());
            offset += part.len();
            line_no += 1;
            if !line.trim_end().ends_with('\\') {
                break;
            }
        } else {
            magic_end = Some(offset + line.len());
            offset += part.len();
            line_no += 1;
            if !line.trim_end().ends_with('\\') {
                break;
            }
        }
    }
    let header_end = magic_end?;
    let header = &code[..header_end];
    let rest = &code[offset..];
    let mut body_offset = 0usize;
    let mut body_line_offset = line_no;
    for part in rest.split_inclusive('\n') {
        if part.trim().is_empty() {
            body_offset += part.len();
            body_line_offset += 1;
        } else {
            break;
        }
    }
    let body = &rest[body_offset..];
    let trimmed_body = body.trim();
    if trimmed_body.is_empty()
        || ((trimmed_body.starts_with("http://") || trimmed_body.starts_with("https://"))
            && !trimmed_body.chars().any(char::is_whitespace))
    {
        return None;
    }
    Some((header, body, body_line_offset))
}

/// Shift the line number in a Ruff parse error (`Failed to parse <file>:<line>:<col>: …`)
/// by `offset` lines, for code whose header lines were stripped before formatting.
fn shift_error_line(err: String, offset: usize) -> String {
    if offset == 0 {
        return err;
    }
    let Some(start) = err.find("Failed to parse ") else {
        return err;
    };
    let rest = &err[start + "Failed to parse ".len()..];
    let bytes = rest.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b != b':' {
            continue;
        }
        let after_first = &rest[i + 1..];
        let Some((line_str, tail)) = after_first.split_once(':') else {
            break;
        };
        let Some((col_str, _)) = tail.split_once(':') else {
            continue;
        };
        if !line_str.is_empty()
            && line_str.bytes().all(|c| c.is_ascii_digit())
            && !col_str.is_empty()
            && col_str.bytes().all(|c| c.is_ascii_digit())
            && let Ok(line) = line_str.parse::<usize>()
        {
            let prefix_end = start + "Failed to parse ".len() + i + 1;
            let line_end = prefix_end + line_str.len();
            return format!(
                "{}{}{}",
                &err[..prefix_end],
                line + offset,
                &err[line_end..]
            );
        }
    }
    err
}

// Python's house style, for where no Ruff config has the say. Ruff runs two
// ways, as a server and from the command line: both take the rules from here.

/// How wide Python's lines are, with no Ruff config: code, and a cell's
/// shown values.
pub const LINE_LENGTH: usize = 72;

/// A bracket is split by width alone (a trailing comma doesn't hold it open,
/// imports' included), and docstrings' examples are formatted.
const HOUSE_STYLE: &[(&str, bool)] = &[
    ("format.skip-magic-trailing-comma", true),
    ("lint.isort.split-on-trailing-comma", false),
    ("format.docstring-code-format", true),
];

/// The one lint rule run, to sort imports: isort's (never I002, which adds
/// a config's required imports).
const SORT_IMPORTS: &str = "I001";

/// Ruff's command to sort imports.
const SORT: [&str; 5] = [
    "check",
    "--select",
    SORT_IMPORTS,
    "--fix-only",
    "--exit-zero",
];

/// The house style as command-line arguments.
fn house_style_args() -> impl Iterator<Item = String> {
    std::iter::once(format!("--line-length={LINE_LENGTH}")).chain(
        HOUSE_STYLE
            .iter()
            .map(|(key, value)| format!("--config={key}={value}")),
    )
}

/// The house style and the import sort as `ruff server`'s settings.
fn house_style_settings(cwd: &Path) -> serde_json::Value {
    let mut configuration =
        serde_json::json!({ "src": [cwd, cwd.join("src")], "lint": { "select": [SORT_IMPORTS] } });
    for &(key, value) in HOUSE_STYLE {
        let setting = key
            .split('.')
            .fold(&mut configuration, |table, part| &mut table[part]);
        *setting = value.into();
    }
    serde_json::json!({ "lineLength": LINE_LENGTH, "configuration": configuration })
}

/// Ruff's arguments to sort `named`'s imports, in the house style unless
/// `configured`.
fn ruff_sort_args(named: &str, configured: bool) -> Vec<String> {
    let mut args: Vec<String> = SORT.map(String::from).into();
    if !configured {
        args.extend(house_style_args());
    }
    args.extend(["--stdin-filename", named, "-"].map(String::from));
    args
}

/// Ruff's arguments to format `named`, in the house style unless
/// `configured`.
fn ruff_format_args(named: &str, configured: bool) -> Vec<String> {
    let mut args: Vec<String> = vec!["format".into()];
    if !configured {
        args.extend(house_style_args());
    }
    args.extend(["--stdin-filename", named, "-"].map(String::from));
    args
}

/// Whether Python `code` has a top-level or indented `import` / `from` statement.
fn has_python_import(code: &str) -> bool {
    code.lines().any(|line| {
        let t = line.trim_start();
        t.strip_prefix("import")
            .is_some_and(|s| s.starts_with(char::is_whitespace))
            || t.strip_prefix("from")
                .is_some_and(|s| s.starts_with('.') || s.starts_with(char::is_whitespace))
    })
}

/// `code` with its imports sorted by Ruff (`sort`, its arguments), then
/// formatted (`format`). Code that doesn't parse isn't sorted, and is left
/// for the format to name. Both start at once: sorting mostly changes
/// nothing, and then the format of `code` as it was stands.
async fn sorted_and_formatted(
    program: &Path,
    sort: &[String],
    format: &[String],
    code: String,
    has_imports: bool,
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    if !has_imports {
        return pipe(program, format, code, cwd, path_env).await;
    }
    let (sorted, formatted) = tokio::join!(
        pipe(program, sort, code.clone(), cwd, path_env),
        pipe(program, format, code.clone(), cwd, path_env),
    );
    match sorted {
        Ok(sorted) if !same_code(&sorted, &code) => {
            pipe(program, format, sorted, cwd, path_env).await
        }
        _ => formatted,
    }
}

/// Whether Ruff's `out` is the code it was given, `code`: a notebook's
/// cells as they were, though Ruff lays its JSON out its own way.
fn same_code(out: &str, code: &str) -> bool {
    out == code || cells_of(out).is_some_and(|cells| cells_of(code) == Some(cells))
}

/// A Jupyter notebook of code cells `codes`, for Ruff.
fn notebook_of<'a>(codes: impl Iterator<Item = &'a str>) -> String {
    let cells: Vec<_> = codes
        .enumerate()
        .map(|(i, code)| {
            serde_json::json!({
                "cell_type": "code",
                "id": format!("cell{i}"),
                "metadata": {},
                "execution_count": null,
                "outputs": [],
                "source": code,
            })
        })
        .collect();
    serde_json::json!({
        "cells": cells,
        "metadata": {},
        "nbformat": 4,
        "nbformat_minor": 5,
    })
    .to_string()
}

/// The code of each cell of a Jupyter notebook.
fn cells_of(notebook: &str) -> Option<Vec<String>> {
    let v: serde_json::Value = serde_json::from_str(notebook).ok()?;
    let source = |cell: &serde_json::Value| match &cell["source"] {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(lines) => lines.iter().map(|l| l.as_str()).collect(),
        _ => None,
    };
    v["cells"].as_array()?.iter().map(source).collect()
}

/// Which of the notebook `stem`.ipynb's cells (from 1) Ruff's error `e` is
/// in, and `e` as said of that cell alone as a Python file:
/// `Failed to parse a.ipynb:3:2:5: …` → (3, `Failed to parse a.py:2:5: …`).
/// Ruff names the notebook from its folder, or whole.
pub(super) fn cell_failure(e: &str, stem: &str) -> Option<(usize, String)> {
    let name = format!("{stem}.ipynb:");
    let at = e.find(&name)?;
    let (n, rest) = e[at + name.len()..].split_once(':')?;
    Some((n.parse().ok()?, format!("{}{stem}.py:{rest}", &e[..at])))
}

/// Which file of a batch (`3.py`) each error in Ruff's `stderr` is in, worded
/// as the server words it of the file `named`; None if one is of no file.
fn file_errors(stderr: &str, named: &str) -> Option<HashMap<usize, String>> {
    stderr
        .lines()
        .filter_map(|line| line.strip_prefix("error: "))
        .map(|error| {
            let (file, why) = error.strip_prefix("Failed to parse ")?.split_once(".py:")?;
            let k = file.rsplit(['/', '\\']).next()?.parse().ok()?;
            Some((k, format!("Failed to parse {named}:{why}")))
        })
        .collect()
}

/// Python `cells` in the house style, each a file of one Ruff's (they are
/// formatted in parallel, and one that doesn't parse holds none back), or why
/// one doesn't parse; their imports sorted first if they have any (`sort`).
/// As in `cwd`, whose modules sort as its own. None if Ruff can't say.
async fn formatted_as_files(
    ruff: &Path,
    cells: Vec<String>,
    sort: bool,
    named: &str,
    cwd: &Path,
    path_env: &OsStr,
) -> Option<Vec<Result<String, String>>> {
    let count = cells.len();
    if count == 0 {
        return Some(Vec::new());
    }
    let dir = tokio::task::spawn_blocking(move || {
        let dir = private_tempdir()?;
        let written = on_threads(count, |k| {
            let code = &cells[k];
            let end = if code.ends_with('\n') { "" } else { "\n" };
            std::fs::write(dir.path().join(format!("{k}.py")), format!("{code}{end}"))
        });
        written.iter().all(Result::is_ok).then_some(dir)
    })
    .await
    .ok()??;

    let src = serde_json::json!([cwd, cwd.join("src")]);
    let run = async |command: &[&str]| {
        let args: Vec<String> = command
            .iter()
            .map(ToString::to_string)
            .chain(house_style_args())
            .chain([format!("--config=src={src}"), "--no-cache".into()])
            .chain((0..count).map(|k| format!("{k}.py")))
            .collect();
        run_stderr(ruff, &args, dir.path(), path_env).await.ok()
    };
    if sort {
        let (code, _) = run(&SORT).await?;
        (code == Some(0)).then_some(())?;
    }
    let (code, stderr) = run(&["format"]).await?;
    let errors = file_errors(&stderr, named)?;
    (code == Some(0) || code == Some(2) && !errors.is_empty()).then_some(())?;

    tokio::task::spawn_blocking(move || {
        on_threads(count, |k| {
            Some(match errors.get(&k) {
                Some(why) => Err(why.clone()),
                None => {
                    let out = std::fs::read_to_string(dir.path().join(format!("{k}.py")));
                    Ok(blank_lines::normalize("py", out.ok()?))
                }
            })
        })
        .into_iter()
        .collect()
    })
    .await
    .ok()?
}

impl Inner {
    /// A Python source file `named`, in `folder`, formatted: by `ruff
    /// server` in the house style, else from the command line.
    pub(super) async fn ruff_source(
        self: &Arc<Self>,
        code: &str,
        named: &str,
        folder: &Path,
        wait: bool,
        path_env: &OsStr,
    ) -> Result<String, String> {
        let (inner, at) = (self.clone(), folder.to_path_buf());
        let configured = tokio::task::spawn_blocking(move || inner.ruff_configured(&at))
            .await
            .unwrap_or(false);
        let ruff = self.python_tool("ruff", "ruff", path_env, wait).await?;
        let cwd = cwd_for(folder);
        let served = if configured {
            None
        } else {
            self.ruff_server_format(&ruff, code, named, path_env, &cwd)
                .await
                .ok()
        };
        let mut out = match served {
            Some(done) => done?,
            None => {
                sorted_and_formatted(
                    &ruff,
                    &ruff_sort_args(named, configured),
                    &ruff_format_args(named, configured),
                    code.to_string(),
                    has_python_import(code),
                    &cwd,
                    path_env,
                )
                .await?
            }
        };
        if !configured {
            out = blank_lines::normalize("py", out);
        }
        end_as(&mut out, code);
        Ok(out)
    }

    /// Python cells formatted by one Ruff, as one notebook's: one that
    /// doesn't parse (Ruff names it) is taken out, and the rest formatted
    /// again.
    pub(super) async fn ruff_cells(
        self: &Arc<Self>,
        codes: &[String],
        file: Option<&Path>,
        wait: bool,
        path_env: &OsStr,
    ) -> Vec<Result<Option<String>, String>> {
        let ruff = match self.python_tool("ruff", "ruff", path_env, wait).await {
            Ok(ruff) => ruff,
            Err(e) => return vec![Err(e); codes.len()],
        };
        let (folder, stem) = self.place(file);
        let (inner, at) = (self.clone(), folder.clone());
        let configured = tokio::task::spawn_blocking(move || inner.ruff_configured(&at))
            .await
            .unwrap_or(false);
        let cwd = cwd_for(&folder);
        let mut out: Vec<_> = codes.iter().map(|c| Ok(Some(c.clone()))).collect();
        let mut left: Vec<usize> = (0..codes.len())
            .filter(|&i| !codes[i].trim().is_empty())
            .collect();
        // Format Python `%%writefile` / `%%file` cells' bodies as Python and
        // reattach the magic header with one blank line below it.
        let writefiles: Vec<Option<(&str, &str, usize)>> =
            codes.iter().map(|c| split_python_writefile(c)).collect();
        let body_of = |i: usize| writefiles[i].map_or(codes[i].as_str(), |(_, body, _)| body);
        // `formatted`, its blank lines right, as the cell it was.
        let whole = |i: usize, formatted: String| {
            let body = formatted.trim_end_matches('\n');
            let mut result = if let Some((header, _, _)) = writefiles[i] {
                format!("{header}\n\n{body}")
            } else {
                body.to_string()
            };
            if codes[i].ends_with('\n') {
                result.push('\n');
            }
            result
        };
        let finish = |i: usize, formatted: String| {
            let formatted = if configured {
                formatted
            } else {
                blank_lines::normalize("py", formatted)
            };
            whole(i, formatted)
        };
        let finish_err = |i: usize, err: String| match writefiles[i] {
            Some((_, _, offset)) => shift_error_line(err, offset),
            None => err,
        };
        // Fast path: when using house style, format non-magic Python cells via
        // the persistent `ruff server` (~0.1 ms/cell vs spawning `ruff` CLI).
        if !configured && !left.is_empty() {
            let cell_name = format!("{stem}.py");
            let (mut remaining, mut plain): (Vec<_>, Vec<_>) = left
                .into_iter()
                .partition(|&i| has_ipython_magic(body_of(i)));
            // In a package, its modules' imports are told by where the file is.
            if plain.len() >= AS_FILES && !cwd.join("__init__.py").exists() {
                let groups: (Vec<_>, Vec<_>) =
                    plain.iter().partition(|&&i| has_python_import(body_of(i)));
                let (ruff, cell_name, cwd) = (&ruff, &cell_name, &cwd);
                let format = async |group: &[usize], sort| {
                    let cells = group.iter().map(|&i| body_of(i).to_string()).collect();
                    formatted_as_files(ruff, cells, sort, cell_name, cwd, path_env).await
                };
                let done = tokio::join!(format(&groups.0, true), format(&groups.1, false));
                for (group, done) in [(groups.0, done.0), (groups.1, done.1)] {
                    let Some(done) = done else { continue };
                    plain.retain(|i| group.binary_search(i).is_err());
                    for (i, cell) in group.into_iter().zip(done) {
                        out[i] = cell
                            .map(|c| Some(whole(i, c)))
                            .map_err(|why| finish_err(i, why));
                    }
                }
            }
            for i in plain {
                let code = body_of(i);
                match self
                    .ruff_server_format(&ruff, code, &cell_name, path_env, &cwd)
                    .await
                {
                    Ok(Ok(formatted)) => out[i] = Ok(Some(finish(i, formatted))),
                    Ok(Err(why)) => out[i] = Err(finish_err(i, why)),
                    Err(()) => remaining.push(i),
                }
            }
            remaining.sort_unstable();
            left = remaining;
            if left.is_empty() {
                return out;
            }
        }
        let named = folder.join(format!("{stem}.ipynb"));
        let named = named.to_string_lossy();
        let ruff = Arc::new(Ruff {
            sort: ruff_sort_args(&named, configured),
            args: ruff_format_args(&named, configured),
            program: ruff,
            cwd,
            path_env: path_env.to_os_string(),
            stem,
        });
        let mut done = |i: usize, cell: Result<String, String>| {
            out[i] = cell
                .map(|c| Some(finish(i, c)))
                .map_err(|e| finish_err(i, e));
        };
        while !left.is_empty() {
            let cells: Vec<&str> = left.iter().map(|&i| body_of(i)).collect();
            let e = match ruff.format(&cells).await {
                Ok(formatted) => {
                    left.iter()
                        .zip(formatted)
                        .for_each(|(&i, c)| done(i, Ok(c)));
                    break;
                }
                Err(e) => e,
            };
            if let [i] = left[..] {
                done(i, Err(ruff.failure(e)));
                break;
            }
            // Ruff reads the cells as one file, so a bracket left open in
            // one is blamed on one after it: only a cell that fails alone
            // is taken out, else each is formatted alone.
            let blamed = cell_failure(&e, &ruff.stem)
                .map(|(n, _)| n)
                .filter(|n| (1..=left.len()).contains(n));
            if let Some(n) = blamed
                && let Err(why) = ruff.format(&[cells[n - 1]]).await
            {
                done(left.remove(n - 1), Err(ruff.failure(why)));
                continue;
            }
            let jobs = left.iter().map(|&i| {
                let ruff = ruff.clone();
                let code = body_of(i).to_string();
                async move {
                    let cell = ruff.format(&[&code]).await;
                    (
                        i,
                        cell.map(|mut c| c.remove(0)).map_err(|e| ruff.failure(e)),
                    )
                }
            });
            run_cells(jobs, &mut done).await;
            break;
        }
        out
    }

    /// Format Python `code` using the persistent house-style `ruff server`.
    /// Returns `Err(())` only if the server could not be started or crashed
    /// (signaling the caller to fall back to the CLI), `Ok(Err(msg))` on syntax
    /// errors, and `Ok(Ok(formatted))` on success.
    async fn ruff_server_format(
        self: &Arc<Self>,
        program: &Path,
        code: &str,
        named: &str,
        path_env: &OsStr,
        cwd: &Path,
    ) -> Result<Result<String, String>, ()> {
        let has_imports = has_python_import(code);
        let mut guard = self.ruff.held.lock().await;
        if guard
            .as_ref()
            .is_some_and(|s| s.program != program || s.cwd != cwd)
        {
            *guard = None;
        }
        let mut again = false;
        let done = loop {
            let server = match &mut *guard {
                Some(s) => s,
                none => match RuffServer::start(program, path_env, cwd).await {
                    Ok(s) => none.insert(s),
                    Err(()) => return Err(()),
                },
            };
            match tokio::time::timeout(TIMEOUT, server.format(code, named, has_imports)).await {
                Ok(Ok(res)) => break res,
                Ok(Err(())) => {
                    *guard = None;
                    if again {
                        return Err(());
                    }
                    again = true;
                }
                Err(_) => {
                    *guard = None;
                    return Ok(Err(TOO_LONG.into()));
                }
            }
        };
        drop(guard);
        self.ruff.quit_later(RUFF_IDLE);
        Ok(done)
    }
}

#[test]
fn python_syntax_is_distinct_from_notebook_commands() {
    for code in ["# why?", "x = \"\"\"\nwhy?\n!ls\n\"\"\"", "x = 1 # why?"] {
        assert!(!has_ipython_magic(code), "{code}");
    }
    for code in ["files = !ls", "out = %pwd", "obj?", "?obj"] {
        assert!(has_ipython_magic(code), "{code}");
    }
    for code in ["from. import x", "from..pkg import y", "import\tos"] {
        assert!(has_python_import(code));
    }
}
