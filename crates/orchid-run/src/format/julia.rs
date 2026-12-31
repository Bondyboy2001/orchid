//! Julia: Runic, in a Julia kept running for it.

use std::ffi::OsStr;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use super::process::TOO_LONG;
use super::{Inner, TIMEOUT};

/// What Orchid's Runic script says when Runic won't load.
pub(super) const NO_RUNIC: &str = "Runic didn't load";

/// The Julia kept for Runic quits once unused this long: it holds
/// hundreds of MB.
const JULIA_IDLE: Duration = Duration::from_secs(300);

/// A Julia with Runic loaded, formatting the code it's sent. Its stdin
/// closing (Orchid quitting) ends it.
pub(super) struct Runic {
    program: std::path::PathBuf,
    _julia: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<tokio::process::ChildStdout>,
}

/// Each request is the code's length in bytes on a line, then the code;
/// each answer `ok` or `error`, the length, then the formatted code or
/// the error. Runic's loading errors (a failed precompile's) are kept
/// quiet, and "ready" said once it's loaded.
const RUNIC_SERVER: &str = r#"try
    redirect_stderr(devnull) do
        @eval using Runic
    end
catch
    println("NO_RUNIC"); exit(1)
end
println("ready"); flush(stdout)
while !eof(stdin)
    code = String(read(stdin, parse(Int, readline(stdin))))
    out, ok = try
        Runic.format_string(code), true
    catch e
        sprint(showerror, e), false
    end
    print(ok ? "ok " : "error ", sizeof(out), "\n", out); flush(stdout)
end"#;

impl Runic {
    /// Julia started with Runic loaded; Err(NO_RUNIC) if it won't load.
    async fn start(
        julia: &Path,
        project: &Path,
        path_env: &OsStr,
        cwd: &Path,
    ) -> Result<Runic, String> {
        let mut child = tokio::process::Command::new(julia)
            .arg("--startup-file=no")
            .arg(format!("--project={}", project.display()))
            .args(["-e", &RUNIC_SERVER.replace("NO_RUNIC", NO_RUNIC)])
            .current_dir(cwd)
            .env("PATH", path_env)
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("{}: {e}", julia.display()))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let mut stdout = BufReader::new(child.stdout.take().ok_or("no stdout")?);
        // Julia or its launcher (juliaup) may say something first.
        let ready = async {
            let mut line = String::new();
            loop {
                line.clear();
                if stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| e.to_string())?
                    == 0
                {
                    return Err("Julia quit before Runic loaded".to_string());
                }
                match line.trim() {
                    "ready" => return Ok(()),
                    l if l == NO_RUNIC => return Err(NO_RUNIC.to_string()),
                    _ => {}
                }
            }
        };
        tokio::time::timeout(TIMEOUT, ready)
            .await
            .map_err(|_| TOO_LONG.to_string())??;
        Ok(Runic {
            program: julia.to_path_buf(),
            _julia: child,
            stdin,
            stdout,
        })
    }

    /// `code` formatted, or Runic's error; an I/O error if Julia's gone.
    async fn format(&mut self, code: &str) -> std::io::Result<Result<String, String>> {
        self.stdin
            .write_all(format!("{}\n{code}", code.len()).as_bytes())
            .await?;
        self.stdin.flush().await?;
        let mut head = String::new();
        if self.stdout.read_line(&mut head).await? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        let garbled = || std::io::Error::other("Runic's answer was garbled");
        let (verdict, len) = head.trim().split_once(' ').ok_or_else(garbled)?;
        let mut out = vec![0; len.parse().map_err(|_| garbled())?];
        self.stdout.read_exact(&mut out).await?;
        let out = String::from_utf8(out).map_err(|_| garbled())?;
        Ok(if verdict == "ok" { Ok(out) } else { Err(out) })
    }
}

/// Runic's parse error (`ParseError:\n# Error @ string:1:6\n…\n#    └ ──
/// Expected …`) worded as Ruff's, `Failed to parse cell.jl:1:6: Expected
/// …`, so the note can name its line; any other, its first line.
pub(super) fn runic_failure(e: &str) -> String {
    let at = e.lines().find_map(|l| l.trim().strip_prefix("# Error @ "));
    let why = e
        .lines()
        .find_map(|l| l.split_once("── ").map(|(_, why)| why.trim()));
    let mut place = at.into_iter().flat_map(|a| a.rsplitn(3, ':'));
    let (column, line) = (place.next(), place.next());
    match (line, column, why) {
        (Some(line), Some(column), Some(why))
            if line.parse::<u32>().is_ok() && column.parse::<u32>().is_ok() =>
        {
            format!("Failed to parse cell.jl:{line}:{column}: {why}")
        }
        _ => e
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("The formatter failed")
            .to_string(),
    }
}

/// Whether a cell is a command of the kernel's (`?sin`, `]add X`, `;ls`), not
/// Julia.
pub(super) fn repl_command(code: &str) -> bool {
    code.trim_start().starts_with(['?', ']', ';'])
}

impl Inner {
    /// `code` formatted by Runic, in the Julia kept for it: started (and
    /// Runic installed) the first time, and again if it quit.
    pub(super) async fn runic_format(
        self: &Arc<Self>,
        code: &str,
        path_env: &OsStr,
        wait: bool,
        cwd: &Path,
    ) -> Result<String, String> {
        let mut julia = self.julia.held.lock().await;
        if julia.is_some() {
            let (program, _) = self.runic(path_env, wait).await?;
            if julia.as_ref().is_some_and(|r| r.program != program) {
                *julia = None;
            }
        }
        let mut again = false;
        let done = loop {
            let runic = match &mut *julia {
                Some(runic) => runic,
                none => none.insert(self.start_runic(path_env, wait, cwd).await?),
            };
            match tokio::time::timeout(TIMEOUT, runic.format(code)).await {
                Ok(Ok(done)) => break done,
                Ok(Err(e)) => {
                    *julia = None;
                    if again {
                        return Err(e.to_string());
                    }
                    again = true;
                }
                Err(_) => {
                    *julia = None;
                    return Err(TOO_LONG.into());
                }
            }
        };
        drop(julia);
        self.julia.quit_later(JULIA_IDLE);
        done.map_err(|e| runic_failure(&e))
    }

    /// Format a note's Julia cells under one lock hold and one `runic()` lookup.
    pub(super) async fn runic_cells(
        self: &Arc<Self>,
        codes: &[String],
        path_env: &OsStr,
        wait: bool,
        cwd: &Path,
    ) -> Vec<Result<Option<String>, String>> {
        let mut results = Vec::with_capacity(codes.len());
        let mut julia = self.julia.held.lock().await;
        let resolved = match self.runic(path_env, wait).await {
            Ok(pair) => pair,
            Err(e) => return vec![Err(e); codes.len()],
        };
        if julia.as_ref().is_some_and(|r| r.program != resolved.0) {
            *julia = None;
        }
        for code in codes {
            if code.trim().is_empty() || crate::notebook::has_magic(code) || repl_command(code) {
                results.push(Ok(Some(code.clone())));
                continue;
            }
            let mut again = false;
            let done = loop {
                let runic = match &mut *julia {
                    Some(runic) => runic,
                    none => match self.start_runic(path_env, wait, cwd).await {
                        Ok(started) => none.insert(started),
                        Err(e) => break Err(e),
                    },
                };
                match tokio::time::timeout(TIMEOUT, runic.format(code)).await {
                    Ok(Ok(done)) => break done.map_err(|e| runic_failure(&e)),
                    Ok(Err(e)) => {
                        *julia = None;
                        if again {
                            break Err(e.to_string());
                        }
                        again = true;
                    }
                    Err(_) => {
                        *julia = None;
                        break Err(TOO_LONG.into());
                    }
                }
            };
            results.push(done.map(|out| {
                let mut out = super::blank_lines::normalize("jl", out);
                super::end_as(&mut out, code);
                Some(out)
            }));
        }
        drop(julia);
        self.julia.quit_later(JULIA_IDLE);
        results
    }

    /// A Julia with Runic loaded. If Runic won't (Julia upgraded, its
    /// depot cleaned, a failed precompile), it's installed afresh, once.
    async fn start_runic(
        self: &Arc<Self>,
        path_env: &OsStr,
        wait: bool,
        cwd: &Path,
    ) -> Result<Runic, String> {
        let (julia, project) = self.runic(path_env, wait).await?;
        match Runic::start(&julia, &project, path_env, cwd).await {
            Err(e) if e == NO_RUNIC => {}
            started => return started,
        }
        let rm_project = project.clone();
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&rm_project)).await;
        if !self.reinstalled.swap(true, Ordering::Relaxed) {
            self.runic(path_env, wait).await?;
            match Runic::start(&julia, &project, path_env, cwd).await {
                Err(e) if e == NO_RUNIC => {}
                started => return started,
            }
            let rm_project = project.clone();
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&rm_project)).await;
        }
        self.failed.lock().insert(
            "Runic",
            (std::time::Instant::now(), "Couldn't load Runic".into()),
        );
        Err("Couldn't load Runic".into())
    }
}
