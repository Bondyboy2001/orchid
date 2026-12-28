//! Making a Python environment, installing into one, and running the commands
//! that do: for notebook kernels, language servers and formatters alike.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;

use crate::run::find_program;

/// Marker file written when an environment or project finished installing.
pub(crate) const READY: &str = "orchid-ready";

/// A virtualenv's programs folder: `Scripts` on Windows, `bin` elsewhere.
pub(crate) fn venv_bin(venv: &Path) -> PathBuf {
    venv.join(if cfg!(windows) { "Scripts" } else { "bin" })
}

/// The venv's own python (`python.exe` on Windows).
pub(crate) fn venv_python(venv: &Path) -> PathBuf {
    venv_bin(venv).join(if cfg!(windows) {
        "python.exe"
    } else {
        "python"
    })
}

pub(crate) fn python_version(env: &Path) -> Option<String> {
    std::fs::read_to_string(env.join("pyvenv.cfg"))
        .ok()?
        .lines()
        .find_map(|line| {
            line.strip_prefix("version_info = ")
                .or_else(|| line.strip_prefix("version = "))
        })
        .map(str::to_owned)
}

/// Create a fresh venv at `dir` from `base` (uv's choice when empty), replacing
/// any half-made one.
pub(crate) async fn make_venv(
    dir: &Path,
    base: &Path,
    uv: Option<&Path>,
    path_env: &OsStr,
) -> Result<(), String> {
    let dir_c = dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&dir_c);
        if let Some(parent) = dir_c.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    let (dir, base_arg) = (
        dir.to_string_lossy().into_owned(),
        base.to_string_lossy().into_owned(),
    );
    match uv {
        Some(uv) => {
            let mut args = vec!["venv", "--quiet"];
            if !base_arg.is_empty() {
                args.extend(["--python", &base_arg]);
            }
            args.push(&dir);
            command(uv, &args, path_env, &|| false).await
        }
        None => command(base, &["-m", "venv", &dir], path_env, &|| false).await,
    }
}

/// Install `packages` into the venv of `python`, preferring `uv` with
/// hardlink mode when available.
pub(crate) async fn pip_install(
    python: &Path,
    packages: &[&str],
    uv: Option<&Path>,
    compile: bool,
    path_env: &OsStr,
    stop: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), String> {
    let python_arg = python.to_string_lossy();
    // Hard links to uv's cache, not clones: macOS checks each new library
    // file the first time it loads, and a clone is new in every note, so a
    // note's first `import pandas` took 4 s, against 1 s for files it knows.
    let mut args: Vec<&str> = match uv {
        Some(_) => vec![
            "pip",
            "install",
            "--quiet",
            "--link-mode",
            "hardlink",
            "--python",
            &python_arg,
        ],
        None => vec!["-m", "pip", "install", "--quiet"],
    };
    if compile && uv.is_some() {
        args.push("--compile-bytecode");
    }
    args.extend(packages);
    command(uv.unwrap_or(python), &args, path_env, stop).await
}

/// Run `program` to completion, capturing stdout+stderr on failure and killing
/// it if `stop()` becomes true.
pub(crate) async fn command(
    program: &Path,
    args: &[&str],
    path_env: &OsStr,
    stop: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), String> {
    let mut child = tokio::process::Command::new(program)
        .args(args)
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("{}: {e}", program.display()))?;
    let (stdout, stderr) = (read_all(child.stdout.take()), read_all(child.stderr.take()));
    let status = loop {
        tokio::select! {
            s = child.wait() => break s.map_err(|e| e.to_string())?,
            () = tokio::time::sleep(Duration::from_millis(100)) => {
                if stop() {
                    let _ = child.kill().await;
                    return Err("Stopped.".into());
                }
            }
        }
    };
    if status.success() {
        return Ok(());
    }
    let printed = format!(
        "{}{}",
        stdout.await.unwrap_or_default(),
        stderr.await.unwrap_or_default()
    );
    Err(printed.trim().to_string())
}

fn read_all<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    pipe: Option<R>,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes).await;
        }
        String::from_utf8_lossy(&bytes).into_owned()
    })
}

/// `s` as a string literal, alike in Python, Julia, R and TOML.
pub(crate) fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// uv, if it's there, and the Python to make a venv from: `base`, else uv's
/// choice (""), else the PATH's. None without any.
pub(crate) fn venv_maker(
    base: Option<PathBuf>,
    path_env: &OsStr,
) -> Option<(Option<PathBuf>, PathBuf)> {
    let uv = find_program("uv", path_env);
    let base = match (base, &uv) {
        (Some(base), _) => base,
        (None, Some(_)) => PathBuf::new(),
        (None, None) => find_program("python3", path_env)?,
    };
    Some((uv, base))
}

/// Install `package`, whose program is `program`, into the venv at `dir`,
/// made first if need be.
pub(crate) async fn install_tool(
    dir: &Path,
    program: &str,
    package: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    let path = path_env.to_os_string();
    let (uv, base) = tokio::task::spawn_blocking(move || venv_maker(None, &path))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Install Python to get {program}"))?;
    let python = venv_python(dir);
    if !python.is_file() {
        make_venv(dir, &base, uv.as_deref(), path_env).await?;
    }
    pip_install(&python, &[package], uv.as_deref(), false, path_env, &|| {
        false
    })
    .await
}

/// The Python of the environment at `dir`, made with uv for Python `version`
/// with `packages`: the first time, and again once those change.
pub async fn python_env(
    dir: &Path,
    version: &str,
    packages: &[&str],
    path_env: &OsStr,
) -> Result<PathBuf, String> {
    let python = venv_python(dir);
    let ready = dir.join(READY);
    let wanted = packages.join("\n");
    if tokio::fs::read_to_string(&ready)
        .await
        .is_ok_and(|had| had == wanted)
    {
        return Ok(python);
    }
    let uv = find_program("uv", path_env).ok_or("uv isn't installed")?;
    make_venv(dir, Path::new(version), Some(&uv), path_env).await?;
    pip_install(&python, packages, Some(&uv), true, path_env, &|| false).await?;
    tokio::fs::write(&ready, wanted)
        .await
        .map_err(|e| e.to_string())?;
    Ok(python)
}
