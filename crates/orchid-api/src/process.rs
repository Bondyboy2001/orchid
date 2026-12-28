//! Process discovery, process-group isolation, and TeX path lookup.

use std::ffi::OsStr;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(windows)]
use std::process::Stdio;

/// `program` as given if it is a path, else the first executable of that
/// name on `path`.
pub fn find_program(program: &str, path: &OsStr) -> Option<PathBuf> {
    #[cfg(unix)]
    let runnable = |p: &Path| {
        p.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    #[cfg(not(unix))]
    let runnable = |p: &Path| p.metadata().is_ok_and(|m| m.is_file());

    let has_sep = program.contains('/') || (cfg!(windows) && program.contains('\\'));
    if has_sep {
        let p = PathBuf::from(program);
        return runnable(&p).then_some(p);
    }

    #[cfg(windows)]
    let exts: Vec<String> = if Path::new(program).extension().is_some() {
        vec![String::new()]
    } else {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    };

    for dir in std::env::split_paths(path) {
        #[cfg(not(windows))]
        {
            let p = dir.join(program);
            if runnable(&p) {
                return Some(p);
            }
        }
        #[cfg(windows)]
        {
            for ext in &exts {
                let candidate = if ext.is_empty() {
                    dir.join(program)
                } else {
                    dir.join(format!("{program}{ext}"))
                };
                if runnable(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// Put `cmd` in its own process group (and hide console windows on Windows)
/// so stopping a run or agent also ends any child processes it spawned.
pub fn isolate_process_group(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW (0x0800_0000) | CREATE_NEW_PROCESS_GROUP (0x0000_0200).
        cmd.creation_flags(0x0800_0200);
    }
    cmd
}

/// Force-kill process group `pid` and all its descendants.
pub fn kill_group(pid: i32) {
    if pid <= 0 {
        return;
    }
    #[cfg(unix)]
    // SAFETY: killpg only sends a signal; a stale group id fails harmlessly.
    unsafe {
        libc::killpg(pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
}

/// Whether process `pid` exists (including processes owned by another user).
#[cfg(unix)]
pub fn process_alive(pid: i32) -> bool {
    // SAFETY: signal 0 sends nothing; it only queries existence of `pid`.
    pid > 0
        && (unsafe { libc::kill(pid, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

#[cfg(not(unix))]
pub fn process_alive(_pid: i32) -> bool {
    false
}

/// Where TeX Live puts its programs: MacTeX's link folder, and the newest
/// year of an upstream install on Linux (`/usr/local/texlive/2026/bin/x86_64-linux`).
pub fn tex_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from("/Library/TeX/texbin")];
    let newest_year = std::fs::read_dir("/usr/local/texlive")
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().parse::<u16>().is_ok())
        })
        .max();
    if let Some(year) = newest_year {
        let arches = std::fs::read_dir(year.join("bin"))
            .into_iter()
            .flatten()
            .flatten();
        dirs.extend(arches.map(|e| e.path()).filter(|p| p.is_dir()));
    }
    dirs
}
