//! Share formatter startup across independent files, keeping syntax and
//! comments isolated between cells.
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{Formatter, Inner, Tool, blank_lines, c, end_as, process, rust};

fn private_tempdir() -> Option<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir().ok()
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
    } else if tool != Tool::Deno || is_script(ext) {
        out = blank_lines::normalize(ext, out);
    }
    end_as(&mut out, input);
    Some(out)
}

/// Parse the trailing numeric filename stem before `.{ext}:` (for `gofmt`/`rustfmt`)
/// or after `Error formatting:` (for `deno fmt`), keeping only indices in `valid`.
fn parse_ext_indices(stderr: &str, marker: &str, valid: impl Fn(usize) -> bool) -> HashSet<usize> {
    let mut bad = HashSet::new();
    for line in stderr.lines() {
        let Some(pos) = line.find(marker) else {
            continue;
        };
        let digits = line[..pos]
            .rsplit(|c: char| !c.is_ascii_digit())
            .next()
            .unwrap_or("");
        if let Ok(i) = digits.parse::<usize>()
            && valid(i)
        {
            bad.insert(i);
        }
    }
    bad
}

pub(super) fn gofmt_error_indices(stderr: &str, count: usize) -> HashSet<usize> {
    parse_ext_indices(stderr, ".go:", |i| i < count)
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

fn rustfmt_error_indices(stderr: &str, active: &[usize]) -> HashSet<usize> {
    let valid: HashSet<usize> = active.iter().copied().collect();
    parse_ext_indices(stderr, ".rs:", |k| valid.contains(&k))
}

pub(super) fn deno_feature(extension: &str) -> Option<&'static str> {
    match extension {
        "sql" => Some("--unstable-sql"),
        "svelte" | "vue" | "astro" => Some("--unstable-component"),
        _ => None,
    }
}

type RustChunk = Vec<(usize, String, Vec<String>)>;

async fn run_rustfmt_chunk(
    inner: Arc<Inner>,
    chunk: RustChunk,
    program: PathBuf,
    base_args: Vec<String>,
    path_env: std::ffi::OsString,
) -> (RustChunk, Vec<usize>, Option<Vec<(usize, String)>>) {
    let _permit = inner.processes.acquire().await.ok();
    let files: Vec<String> = chunk.iter().map(|(_, w, _)| w.clone()).collect();
    let dir = tokio::task::spawn_blocking(move || {
        let dir = private_tempdir()?;
        for (k, wrapped) in files.iter().enumerate() {
            std::fs::write(dir.path().join(format!("{k}.rs")), wrapped).ok()?;
        }
        Some(dir)
    })
    .await
    .ok()
    .flatten();
    let Some(dir) = dir else {
        return (chunk, Vec::new(), None);
    };

    let mut active: Vec<usize> = (0..chunk.len()).collect();
    let mut failed_local: Vec<usize> = Vec::new();
    let ok = loop {
        let mut args = base_args.clone();
        args.extend(active.iter().map(|k| format!("{k}.rs")));
        match process::run_stderr(&program, &args, dir.path(), &path_env).await {
            Ok((true, _)) => break true,
            Ok((false, stderr)) => {
                let bad = rustfmt_error_indices(&stderr, &active);
                if bad.is_empty() {
                    break false;
                }
                active.retain(|k| {
                    if bad.contains(k) {
                        failed_local.push(*k);
                        false
                    } else {
                        true
                    }
                });
                if active.is_empty() {
                    break true;
                }
            }
            Err(_) => break false,
        }
    };
    if !ok {
        return (chunk, Vec::new(), None);
    }

    let outputs = tokio::task::spawn_blocking(move || {
        active
            .into_iter()
            .map(|k| std::fs::read_to_string(dir.path().join(format!("{k}.rs"))).map(|s| (k, s)))
            .collect::<std::io::Result<Vec<_>>>()
    })
    .await
    .ok()
    .and_then(Result::ok);
    (chunk, failed_local, outputs)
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
    /// and C/C++ kernel-command cells untouched. Falls back to stdin for
    /// project configs or unexpected tool failures; for `deno fmt` and `gofmt`,
    /// per-file syntax errors keep every valid file formatted and retry only
    /// the broken cell(s).
    pub(super) async fn file_batch(
        self: &Arc<Self>,
        formatter: Formatter,
        codes: &[String],
        folder: PathBuf,
        wait: bool,
        path_env: &OsStr,
    ) -> Option<Vec<Result<Option<String>, String>>> {
        let (tool, ext) = formatter;
        let clang = tool == Tool::ClangFormat;

        let mut results: Vec<Option<Result<Option<String>, String>>> =
            (0..codes.len()).map(|_| None).collect();
        let mut pending: Vec<usize> = Vec::with_capacity(codes.len());
        for (i, code) in codes.iter().enumerate() {
            if code.trim().is_empty()
                || crate::notebook::has_magic(code)
                || clang && c::kernel_command(code)
            {
                results[i] = Some(Ok(Some(code.clone())));
            } else {
                pending.push(i);
            }
        }
        if pending.is_empty() {
            return Some(results.into_iter().map(Option::unwrap).collect());
        }

        let program = self.batch_program(tool, &folder, wait, path_env).await?;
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
        let options = args.len();

        for chunk in pending.chunks(128) {
            let _permit = self.processes.acquire().await.ok()?;
            args.truncate(options);
            args.extend((0..chunk.len()).map(|k| format!("{k}.{ext}")));
            let inputs: Vec<String> = chunk
                .iter()
                .map(|&i| {
                    if clang {
                        c::in_function(&codes[i], "  ")
                    } else {
                        codes[i].clone()
                    }
                })
                .collect();
            let dir = tokio::task::spawn_blocking(move || {
                let dir = private_tempdir()?;
                for (k, content) in inputs.iter().enumerate() {
                    std::fs::write(dir.path().join(format!("{k}.{ext}")), content).ok()?;
                }
                Some(dir)
            })
            .await
            .ok()??;
            let (ok, stderr) = process::run_stderr(&program, &args, dir.path(), path_env)
                .await
                .ok()?;
            let bad = if ok {
                HashSet::new()
            } else {
                let bad = match tool {
                    Tool::Deno => deno_error_indices(&stderr, chunk.len(), ext),
                    Tool::Gofmt => gofmt_error_indices(&stderr, chunk.len()),
                    _ => HashSet::new(),
                };
                if bad.is_empty() {
                    return None;
                }
                bad
            };
            let count = chunk.len();
            let bad_read = bad.clone();
            let outputs = tokio::task::spawn_blocking(move || {
                (0..count)
                    .map(|k| {
                        if bad_read.contains(&k) {
                            Ok(None)
                        } else {
                            std::fs::read_to_string(dir.path().join(format!("{k}.{ext}"))).map(Some)
                        }
                    })
                    .collect::<std::io::Result<Vec<_>>>()
            })
            .await
            .ok()?
            .ok()?;
            drop(_permit);
            for (k, (&i, out_opt)) in chunk.iter().zip(outputs).enumerate() {
                if bad.contains(&k) {
                    let file = folder.join(format!("cell.{ext}"));
                    results[i] = Some(
                        self.format(
                            Some(formatter),
                            &codes[i],
                            Some(&file),
                            true,
                            wait,
                            path_env,
                        )
                        .await,
                    );
                    continue;
                }
                let formatted = finish_batched(formatter, &codes[i], out_opt?)?;
                results[i] = Some(Ok(Some(formatted)));
            }
        }
        Some(
            results
                .into_iter()
                .map(|r| r.unwrap_or_else(|| Err("The formatter failed".into())))
                .collect(),
        )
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

    /// Format a batch of Rust cells by passing syntactically valid cells to
    /// `rustfmt` in multi-file chunks (sharing startup across dozens of cells),
    /// falling back to per-cell formatting only for cells that fail to parse.
    pub(super) async fn rust_file_batch(
        self: &Arc<Self>,
        codes: &[String],
        file: Option<&Path>,
        wait: bool,
        path_env: &OsStr,
    ) -> Vec<Result<Option<String>, String>> {
        let (folder, _) = self.place(file);
        let call = match self.rustfmt(&folder, true, path_env).await {
            Ok(call) => call,
            Err(e) => return vec![Err(e); codes.len()],
        };
        let indent = call.indent.unwrap_or_else(|| "    ".into());
        let house = !call.configured;

        let mut results: Vec<Option<Result<Option<String>, String>>> =
            (0..codes.len()).map(|_| None).collect();
        let mut clean: Vec<(usize, String, Vec<String>)> = Vec::new();
        let mut fallback: Vec<usize> = Vec::new();

        for (i, code) in codes.iter().enumerate() {
            if code.trim().is_empty() || crate::notebook::has_magic(code) {
                results[i] = Some(Ok(Some(code.clone())));
                continue;
            }
            let (wrapped, held) = rust::in_main(code, &indent);
            let ok_syntax = orchid_cells::syntax_tree("rs", &wrapped)
                .is_some_and(|tree| !tree.root_node().has_error());
            if ok_syntax {
                let held_owned = held.into_iter().map(str::to_owned).collect();
                clean.push((i, wrapped, held_owned));
            } else {
                fallback.push(i);
            }
        }

        if !clean.is_empty() {
            let max_chunks = clean.len().div_ceil(32);
            let n_chunks = super::at_once().min(max_chunks).max(1);
            let chunk_size = clean.len().div_ceil(n_chunks);
            let mut jobs = tokio::task::JoinSet::new();
            let mut rest = clean;
            while !rest.is_empty() {
                let take = chunk_size.min(rest.len());
                let chunk: RustChunk = rest.drain(..take).collect();
                jobs.spawn(run_rustfmt_chunk(
                    self.clone(),
                    chunk,
                    call.program.clone(),
                    call.args.clone(),
                    path_env.to_os_string(),
                ));
            }

            while let Some(joined) = jobs.join_next().await {
                let Ok((chunk, failed_local, outputs)) = joined else {
                    continue;
                };
                let Some(outputs) = outputs else {
                    fallback.extend(chunk.into_iter().map(|(i, _, _)| i));
                    continue;
                };
                for k in failed_local {
                    fallback.push(chunk[k].0);
                }
                for (k, raw_out) in outputs {
                    let (i, _, ref held) = chunk[k];
                    let finished = if house {
                        blank_lines::normalize("rs", raw_out)
                    } else {
                        raw_out
                    };
                    let held_refs: Vec<&str> = held.iter().map(String::as_str).collect();
                    let mut out = rust::unwrap_body(&finished, &indent)
                        .and_then(|body| rust::put_back(body, &held_refs))
                        .unwrap_or_else(|| codes[i].clone());
                    end_as(&mut out, &codes[i]);
                    results[i] = Some(Ok(Some(out)));
                }
            }
        }

        if !fallback.is_empty() {
            let blocks = fallback
                .iter()
                .map(|&i| (Some((Tool::Rustfmt, "rs")), codes[i].clone()))
                .collect::<Vec<_>>();
            let done = self
                .format_each(
                    blocks.into_iter(),
                    file.map(Path::to_path_buf),
                    wait,
                    path_env.to_os_string(),
                )
                .await;
            for (i, res) in fallback.into_iter().zip(done) {
                results[i] = Some(res);
            }
        }

        results
            .into_iter()
            .map(|r| r.unwrap_or_else(|| Err("The formatter failed".into())))
            .collect()
    }
}
