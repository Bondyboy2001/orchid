//! Share formatter startup across independent files, keeping syntax and
//! comments isolated between cells.
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{Formatter, Inner, Tool, blank_lines, c, end_as, go, process, rust};

pub(super) fn private_tempdir() -> Option<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir().ok()
}

/// `each` of 0..`count`, in order, a part of them on each of a few threads:
/// making and reading hundreds of small files is mostly waiting.
pub(super) fn on_threads<T: Send>(count: usize, each: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let part = count.div_ceil(4).max(16);
    if count <= part {
        return (0..count).map(each).collect();
    }
    let each = &each;
    std::thread::scope(|scope| {
        let parts: Vec<_> = (0..count)
            .step_by(part)
            .map(|from| {
                scope.spawn(move || (from..count.min(from + part)).map(each).collect::<Vec<T>>())
            })
            .collect();
        parts
            .into_iter()
            .flat_map(|part| part.join().expect("a file's thread panicked"))
            .collect()
    })
}

/// Whether Deno formats `ext` as JavaScript, which takes the house style.
pub(super) fn is_script(ext: &str) -> bool {
    matches!(ext, "js" | "jsx" | "ts" | "tsx")
}

fn finish_batched((tool, ext): Formatter, input: &str, mut out: String) -> Option<String> {
    if tool == Tool::ClangFormat {
        let (body, indent) = c::out_of_function(&blank_lines::normalize(ext, out))?;
        if indent != "  " {
            return None;
        }
        out = body;
    } else if tool == Tool::Gofmt {
        out = blank_lines::normalize(ext, go::out_of_file(input, out)?);
    } else if tool != Tool::Deno || is_script(ext) {
        out = blank_lines::normalize(ext, out);
    }
    end_as(&mut out, input);
    Some(out)
}

/// Which of a batch's files (`3.go`) gofmt or Air names in `stderr` as ones it
/// couldn't format.
pub(super) fn file_error_indices(stderr: &str, count: usize, ext: &str) -> HashSet<usize> {
    let marker = format!(".{ext}:");
    stderr
        .lines()
        .filter_map(|line| line.split_once(&marker))
        .filter_map(|(before, _)| {
            before
                .rsplit(|c: char| !c.is_ascii_digit())
                .next()?
                .parse()
                .ok()
        })
        .filter(|&i| i < count)
        .collect()
}

pub(super) fn deno_error_indices(stderr: &str, count: usize, ext: &str) -> HashSet<usize> {
    let suffix = format!(".{ext}");
    stderr
        .lines()
        .filter_map(|line| line.trim().strip_prefix("Error formatting:"))
        .filter_map(|rest| rest.trim().rsplit(['/', '\\']).next())
        .filter_map(|name| name.strip_suffix(&suffix)?.parse::<usize>().ok())
        .filter(|&i| i < count)
        .collect()
}

/// What rustfmt said is wrong with each file of a batch it failed on, worded
/// as for a cell on its own; None for one whose failure isn't its code's (its
/// line left too long, say). None if it said something of no file.
pub(super) fn rustfmt_errors(stderr: &str) -> Option<HashMap<usize, Option<String>>> {
    let stderr = process::uncoloured(stderr);
    if stderr.contains("panicked at") {
        return None;
    }
    let mut errors = HashMap::new();
    let mut lines = stderr.lines().peekable();
    while let Some(head) = lines.next() {
        let error = head.starts_with("error") || head.starts_with("Error");
        if !error && !head.starts_with("warning") {
            continue;
        }
        let mut place = None;
        while let Some(line) = lines.next_if(|l| {
            !["error", "Error", "warning"]
                .iter()
                .any(|h| l.starts_with(h))
        }) {
            if place.is_none() {
                place = line.trim_start().strip_prefix("--> ");
            }
        }
        let place = place
            .and_then(|p| p.rsplit_once(".rs:"))
            .and_then(|(path, at)| {
                let name = path.rsplit(['/', '\\']).next()?;
                Some((name.parse::<usize>().ok()?, at))
            });
        match place {
            Some((k, at)) => {
                errors.entry(k).or_insert_with(|| {
                    (head.starts_with("error: ") || head.starts_with("error[E")).then(|| {
                        let why = process::failure(&format!("{head}\n--> <stdin>:{at}"));
                        rust::above_the_function(&why)
                    })
                });
            }
            None if error => return None,
            None => {}
        }
    }
    Some(errors)
}

pub(super) fn deno_feature(extension: &str) -> Option<&'static str> {
    match extension {
        "sql" => Some("--unstable-sql"),
        "svelte" | "vue" | "astro" => Some("--unstable-component"),
        _ => None,
    }
}

/// The most cells one rustfmt formats. Starting one costs as much as
/// formatting a few hundred, so more at once only compete.
const RUST_CHUNK: usize = 128;

/// A chunk's cells formatted, each with its place in the batch; None for one
/// to format on its own.
type RustResults = Vec<(usize, Option<Result<Option<String>, String>>)>;

/// Format `cells` with one rustfmt, which leaves those that don't parse and
/// says why. Only a string or comment that never ends stops it: it is run
/// again for the cells after.
async fn run_rustfmt_chunk(
    inner: Arc<Inner>,
    cells: Vec<(usize, String)>,
    call: Arc<rust::Rustfmt>,
    path_env: std::ffi::OsString,
) -> RustResults {
    let alone = |cells: &[(usize, String)]| cells.iter().map(|(i, _)| (*i, None)).collect();
    let _permit = inner.processes.acquire().await.ok();
    let indent = call.indent.clone().unwrap_or_else(|| "    ".into());
    let cells = Arc::new(cells);
    let (codes, level) = (cells.clone(), indent.clone());
    let written = tokio::task::spawn_blocking(move || {
        let dir = private_tempdir()?;
        let held = on_threads(codes.len(), |k| {
            let (wrapped, lines) = rust::in_main(&codes[k].1, &level);
            std::fs::write(dir.path().join(format!("{k}.rs")), wrapped).ok()?;
            Some(lines.into_iter().map(str::to_owned).collect::<Vec<_>>())
        });
        Some((dir, held.into_iter().collect::<Option<Vec<_>>>()?))
    })
    .await;
    let Ok(Some((dir, held))) = written else {
        return alone(&cells);
    };

    let mut errors = HashMap::new();
    let mut from = 0;
    while from < cells.len() {
        let mut args = call.args.clone();
        args.extend((from..cells.len()).map(|k| format!("{k}.rs")));
        let Ok((code, stderr)) =
            process::run_stderr(&call.program, &args, dir.path(), &path_env).await
        else {
            return alone(&cells);
        };
        if code == Some(0) {
            break;
        }
        let Some(found) = rustfmt_errors(&stderr) else {
            return alone(&cells);
        };
        let Some(last) = found.keys().copied().max().filter(|&k| k >= from) else {
            return alone(&cells);
        };
        errors.extend(found);
        match code {
            Some(1) => break,
            Some(101) => from = last + 1,
            _ => return alone(&cells),
        }
    }

    let (codes, house) = (cells.clone(), !call.configured);
    tokio::task::spawn_blocking(move || {
        on_threads(codes.len(), |k| {
            let (i, code) = &codes[k];
            if let Some(error) = errors.get(&k) {
                return (*i, error.clone().map(Err));
            }
            let Ok(mut out) = std::fs::read_to_string(dir.path().join(format!("{k}.rs"))) else {
                return (*i, None);
            };
            if house {
                out = blank_lines::normalize("rs", out);
            }
            let held: Vec<&str> = held[k].iter().map(String::as_str).collect();
            let mut out = rust::unwrap_body(&out, &indent)
                .and_then(|body| rust::put_back(body, &held))
                .unwrap_or_else(|| code.clone());
            end_as(&mut out, code);
            (*i, Some(Ok(Some(out))))
        })
    })
    .await
    .unwrap_or_else(|_| alone(&cells))
}

/// Those of `cells` (each with its place in the batch) that one run of
/// `program` formats as files. None if it failed over none in particular.
async fn format_files(
    program: &Path,
    formatter: Formatter,
    cells: Vec<(usize, String)>,
    path_env: &OsStr,
) -> Option<Vec<(usize, String)>> {
    let (tool, ext) = formatter;
    let mut args: Vec<String> = match tool {
        Tool::ClangFormat => vec!["-i".into(), c::CELL_STYLE.into()],
        Tool::Gofmt => vec!["-w".into()],
        Tool::Air => vec!["format".into()],
        _ => {
            let mut args = vec![
                "fmt".into(),
                "--no-config".into(),
                "--no-editorconfig".into(),
            ];
            args.extend(deno_feature(ext).map(String::from));
            args
        }
    };
    args.extend((0..cells.len()).map(|k| format!("{k}.{ext}")));
    let (cells, dir) = tokio::task::spawn_blocking(move || {
        let dir = private_tempdir()?;
        let written = on_threads(cells.len(), |k| {
            let code = &cells[k].1;
            let path = dir.path().join(format!("{k}.{ext}"));
            match tool {
                Tool::ClangFormat => std::fs::write(path, c::in_function(code, "  ")),
                Tool::Gofmt => std::fs::write(path, go::as_file(code)),
                _ => std::fs::write(path, code),
            }
        });
        written.iter().all(Result::is_ok).then_some((cells, dir))
    })
    .await
    .ok()??;
    let (code, stderr) = process::run_stderr(program, &args, dir.path(), path_env)
        .await
        .ok()?;
    let bad = if code == Some(0) {
        HashSet::new()
    } else {
        let bad = match tool {
            Tool::Deno => deno_error_indices(&stderr, cells.len(), ext),
            Tool::Gofmt | Tool::Air => file_error_indices(&stderr, cells.len(), ext),
            _ => HashSet::new(),
        };
        if bad.is_empty() {
            return None;
        }
        bad
    };
    tokio::task::spawn_blocking(move || {
        on_threads(cells.len(), |k| {
            let (i, code) = &cells[k];
            if bad.contains(&k) {
                return None;
            }
            let out = std::fs::read_to_string(dir.path().join(format!("{k}.{ext}"))).ok()?;
            Some((*i, finish_batched(formatter, code, out)?))
        })
        .into_iter()
        .flatten()
        .collect()
    })
    .await
    .ok()
}

type Results = Vec<Option<Result<Option<String>, String>>>;

fn settled(results: Results) -> Vec<Result<Option<String>, String>> {
    results
        .into_iter()
        .map(|r| r.unwrap_or_else(|| Err("The formatter failed".into())))
        .collect()
}

impl Inner {
    pub(super) fn has_any_config(&self, folder: &Path, configs: &[&str]) -> bool {
        folder.ancestors().any(|dir| {
            self.dir_configs(dir).iter().any(|path| {
                path.file_name()
                    .and_then(OsStr::to_str)
                    .is_some_and(|name| configs.contains(&name))
            })
        })
    }

    /// Format a batch of cells in place via temp files, leaving empty, magic,
    /// and C/C++ kernel-command cells untouched. Those the tool can't format
    /// there (they don't parse, or don't come back out of what they were put
    /// in) are formatted on their own, holding none of the rest back. None
    /// for a project's config, or with no such tool.
    pub(super) async fn file_batch(
        self: &Arc<Self>,
        formatter: Formatter,
        codes: &[String],
        file: Option<&Path>,
        wait: bool,
        path_env: &OsStr,
    ) -> Option<Vec<Result<Option<String>, String>>> {
        let (tool, _) = formatter;
        let clang = tool == Tool::ClangFormat;

        let mut results: Results = (0..codes.len()).map(|_| None).collect();
        let mut pending: Vec<(usize, String)> = Vec::with_capacity(codes.len());
        for (i, code) in codes.iter().enumerate() {
            if code.trim().is_empty()
                || crate::notebook::has_magic(code)
                || clang && c::kernel_command(code)
            {
                results[i] = Some(Ok(Some(code.clone())));
            } else {
                pending.push((i, code.clone()));
            }
        }

        if !pending.is_empty() {
            let (folder, _) = self.place(file);
            let program = self.batch_program(tool, &folder, wait, path_env).await?;
            let mut jobs = tokio::task::JoinSet::new();
            // clang-format takes its files one by one; the rest share theirs
            // out over the cores themselves.
            let size = if clang { 64 } else { 1024 };
            for chunk in pending.chunks(size) {
                let (inner, program) = (self.clone(), program.clone());
                let (chunk, path_env) = (chunk.to_vec(), path_env.to_os_string());
                jobs.spawn(async move {
                    let _permit = inner.processes.acquire().await.ok()?;
                    format_files(&program, formatter, chunk, &path_env).await
                });
            }
            while let Some(done) = jobs.join_next().await {
                for (i, out) in done.ok().flatten().unwrap_or_default() {
                    results[i] = Some(Ok(Some(out)));
                }
            }
        }

        let alone: Vec<usize> = (0..codes.len()).filter(|&i| results[i].is_none()).collect();
        self.format_alone(formatter, codes, &alone, file, wait, path_env, &mut results)
            .await;
        Some(settled(results))
    }

    /// Format the cells at `alone` each on its own, a few at a time.
    #[allow(clippy::too_many_arguments)]
    async fn format_alone(
        self: &Arc<Self>,
        formatter: Formatter,
        codes: &[String],
        alone: &[usize],
        file: Option<&Path>,
        wait: bool,
        path_env: &OsStr,
        results: &mut Results,
    ) {
        if alone.is_empty() {
            return;
        }
        let blocks: Vec<_> = alone
            .iter()
            .map(|&i| (Some(formatter), codes[i].clone()))
            .collect();
        let done = self
            .format_each(
                blocks.into_iter(),
                file.map(Path::to_path_buf),
                wait,
                path_env.to_os_string(),
            )
            .await;
        for (&i, result) in alone.iter().zip(done) {
            results[i] = Some(result);
        }
    }

    async fn batch_program(
        self: &Arc<Self>,
        tool: Tool,
        folder: &Path,
        wait: bool,
        path_env: &OsStr,
    ) -> Option<PathBuf> {
        let mut configs = tool.configs().to_vec();
        if tool == Tool::Deno {
            // Deno reads this too, but not from the batch's own folder.
            configs.push(".editorconfig");
        }
        let (inner, folder) = (self.clone(), folder.to_path_buf());
        let configured =
            tokio::task::spawn_blocking(move || inner.has_any_config(&folder, &configs))
                .await
                .ok()?;
        if configured {
            return None;
        }
        let name = match tool {
            Tool::Air => {
                return self
                    .python_tool("air", "air-formatter", path_env, wait)
                    .await
                    .ok();
            }
            Tool::ClangFormat => "clang-format",
            Tool::Gofmt => "gofmt",
            _ => "deno",
        };
        self.find_cached(name, path_env)
    }

    /// Format a batch of Rust cells, dozens to a `rustfmt`
    /// (`run_rustfmt_chunk`), and on their own only packages and those it
    /// couldn't.
    pub(super) async fn rust_file_batch(
        self: &Arc<Self>,
        codes: &[String],
        file: Option<&Path>,
        wait: bool,
        path_env: &OsStr,
    ) -> Vec<Result<Option<String>, String>> {
        let (folder, _) = self.place(file);
        let call = match self.rustfmt(&folder, true, path_env).await {
            Ok(call) => Arc::new(call),
            Err(e) => return vec![Err(e); codes.len()],
        };

        let mut results: Results = (0..codes.len()).map(|_| None).collect();
        let mut cells: Vec<(usize, String)> = Vec::new();
        let mut fallback: Vec<usize> = Vec::new();
        for (i, code) in codes.iter().enumerate() {
            if crate::notebook::package_body(code).is_some() {
                fallback.push(i);
            } else if code.trim().is_empty() || crate::notebook::has_magic(code) {
                results[i] = Some(Ok(Some(code.clone())));
            } else {
                cells.push((i, code.clone()));
            }
        }

        let chunks = cells.len().div_ceil(RUST_CHUNK).max(1);
        let mut jobs = tokio::task::JoinSet::new();
        for chunk in cells.chunks(cells.len().div_ceil(chunks).max(1)) {
            jobs.spawn(run_rustfmt_chunk(
                self.clone(),
                chunk.to_vec(),
                call.clone(),
                path_env.to_os_string(),
            ));
        }
        while let Some(joined) = jobs.join_next().await {
            for (i, result) in joined.unwrap_or_default() {
                match result {
                    Some(result) => results[i] = Some(result),
                    None => fallback.push(i),
                }
            }
        }

        self.format_alone(
            (Tool::Rustfmt, "rs"),
            codes,
            &fallback,
            file,
            wait,
            path_env,
            &mut results,
        )
        .await;
        settled(results)
    }
}
