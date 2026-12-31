//! Running a formatter over stdin, and wording what it says when it fails.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Child;

use super::TIMEOUT;
use super::kept::Kept;

/// A spare formatter quits once unused this long.
const SPARE_IDLE: Duration = Duration::from_secs(300);

pub(super) const TOO_LONG: &str = "The formatter took too long";

/// Where a formatter runs: `folder`, if it's there.
pub(super) fn cwd_for(folder: &Path) -> PathBuf {
    if folder.is_dir() {
        folder.to_path_buf()
    } else {
        std::env::temp_dir()
    }
}

/// What `program` prints given `input`; its first error line if it fails.
pub(super) async fn pipe(
    program: &Path,
    args: &[String],
    input: String,
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    feed(start(program, args, cwd, path_env)?, input)
        .await
        .map_err(|e| e.to_string())?
}

/// `program` started, waiting for its input.
fn start(program: &Path, args: &[String], cwd: &Path, path_env: &OsStr) -> Result<Child, String> {
    tokio::process::Command::new(program)
        .args(args)
        .current_dir(cwd)
        .env("PATH", path_env)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("{}: {e}", program.display()))
}

/// What `child` prints given `input`; its first error line if it fails.
async fn feed(mut child: Child, input: String) -> std::io::Result<Result<String, String>> {
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("no stdin"))?;
    // Written alongside the reading, so a long input can't block on a full pipe.
    let write = async move { stdin.write_all(input.as_bytes()).await };
    let Ok((written, output)) = tokio::time::timeout(TIMEOUT, async {
        tokio::join!(write, child.wait_with_output())
    })
    .await
    else {
        return Ok(Err(TOO_LONG.into()));
    };
    let out = output?;
    if !out.status.success() {
        if out.status.code().is_none() {
            return Err(std::io::Error::other(out.status.to_string()));
        }
        return Ok(Err(failure(&String::from_utf8_lossy(&out.stderr))));
    }
    written?;
    Ok(String::from_utf8(out.stdout).map_err(|e| e.to_string()))
}

/// A formatter started ahead of its next use, so that use doesn't wait for
/// it to load (rustfmt and clang-format take 30-80 ms to, and 5 ms to
/// format). Only for one that reads its config after its input.
pub(super) struct Spare {
    child: Child,
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    path_env: OsString,
}

/// `pipe`, by the spare kept in `slot` if it was started this same way; then
/// another is started in the background so returning the result doesn't wait
/// for the next process to spawn.
pub(super) async fn pipe_spared(
    slot: &Arc<Kept<Spare>>,
    program: &Path,
    args: &[String],
    input: String,
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    let spare = slot.held.lock().await.take().filter(|s| {
        s.program == program && s.args == args && s.cwd == cwd && s.path_env == path_env
    });
    let mut done = None;
    if let Some(mut spare) = spare
        && matches!(spare.child.try_wait(), Ok(None))
    {
        done = feed(spare.child, input.clone()).await.ok();
    }
    let done = match done {
        Some(done) => done,
        None => pipe(program, args, input, cwd, path_env).await,
    };
    let slot = Arc::clone(slot);
    let program = program.to_path_buf();
    let args = args.to_vec();
    let cwd = cwd.to_path_buf();
    let path_env = path_env.to_os_string();
    tokio::spawn(async move {
        let mut held = slot.held.lock().await;
        if held.is_none()
            && let Ok(child) = start(&program, &args, &cwd, &path_env)
        {
            *held = Some(Spare {
                child,
                program,
                args,
                cwd,
                path_env,
            });
        }
        drop(held);
        slot.quit_later(SPARE_IDLE);
    });
    done
}

/// Run `program` with no stdin, returning `(exit code, stderr)` so batch
/// formatters like `deno fmt` can recover valid files after per-file errors.
pub(super) async fn run_stderr(
    program: &Path,
    args: &[String],
    cwd: &Path,
    path_env: &OsStr,
) -> std::io::Result<(Option<i32>, String)> {
    let out = tokio::time::timeout(
        TIMEOUT,
        tokio::process::Command::new(program)
            .args(args)
            .current_dir(cwd)
            .env("PATH", path_env)
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| std::io::Error::other(TOO_LONG))??;
    Ok((
        out.status.code(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// A formatter's stderr `err` as its first line; if it says where (rustfmt's
/// `--> <stdin>:2:11`, Deno's `at file:///…/_stdin.ts:2:11`), worded as
/// Ruff's, `Failed to parse cell:2:11: …`, so the note can name its line.
pub(super) fn failure(err: &str) -> String {
    let err = &uncoloured(err);
    if let Some(why) = yaml_failure(err) {
        return why;
    }
    let lines = || err.lines().map(str::trim);
    let first = lines()
        .find(|l| !l.is_empty())
        .unwrap_or("The formatter failed");
    let place = lines().find(|l| {
        l.starts_with("--> <stdin>:") || (l.starts_with("at file:") && l.contains("_stdin."))
    });
    let mut place = place.into_iter().flat_map(|p| p.rsplitn(3, ':'));
    let (column, line) = (place.next(), place.next());
    match (
        line.and_then(|l| l.parse::<u32>().ok()),
        column.and_then(|c| c.parse::<u32>().ok()),
    ) {
        (Some(line), Some(column)) => {
            let why = first.strip_prefix("error: ").unwrap_or(first);
            format!("Failed to parse cell:{line}:{column}: {why}")
        }
        _ => first.to_string(),
    }
}

/// Deno's YAML errors: "parse error at line 3, column 4", or for a single
/// line that line alone, and what was expected at the end.
fn yaml_failure(err: &str) -> Option<String> {
    let mut lines = err.lines();
    let first = lines.next()?.strip_prefix("error: ")?;
    let (line, column) = match first.strip_prefix("parse error at line ") {
        Some(place) => {
            let (line, column) = place.split_once(", column ")?;
            (line.parse::<usize>().ok()?, column.parse::<usize>().ok()?)
        }
        None => {
            let caret = lines.next()?;
            if caret.trim() != "^" {
                return None;
            }
            (1, caret.find('^')? + 1)
        }
    };
    let why = lines
        .find(|l| l.starts_with("expected ") && *l != "expected `...`")
        .unwrap_or("invalid YAML");
    Some(format!("Failed to parse cell:{line}:{column}: {why}"))
}

/// `text` without a terminal's colour codes: rustfmt colours its internal
/// errors even into a pipe.
pub(super) fn uncoloured(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
        } else if chars.next() == Some('[') {
            chars.by_ref().find(char::is_ascii_alphabetic);
        }
    }
    out
}

/// Air sometimes reports a parse failure without a location.
pub(super) fn locate_failure(ext: &str, code: &str, why: String) -> String {
    if ext != "R" || why != "ERROR Failed to format stdin: Failed to parse due to syntax errors." {
        return why;
    }
    let Some(tree) = orchid_cells::syntax_tree(ext, code) else {
        return why;
    };
    let mut node = tree.root_node();
    while node.has_error() {
        if node.is_error() || node.is_missing() {
            let at = node.start_position();
            return format!(
                "Failed to parse cell.R:{}:{}: R syntax error",
                at.row + 1,
                at.column + 1
            );
        }
        let mut cursor = node.walk();
        let Some(child) = node.children(&mut cursor).find(|n| n.has_error()) else {
            break;
        };
        node = child;
    }
    why
}
