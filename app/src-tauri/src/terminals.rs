//! The Terminal tab: the user's login shell, in one of the vault's folders,
//! one for each window. The UI draws the terminal (xterm.js); this keeps the
//! pseudo-terminal and the shell, which carries on while its tab is hidden.
//!
//! It looks as the user's own terminal does: Ghostty's colours and font, as
//! it resolves them.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Manager, Runtime, State, Window};

use crate::shell::Shell;
use orchid_api::{CmdError, CmdResult};
use orchid_run::run::Runs;

/// Variables the shell must not inherit: those that would tell Claude
/// Code it runs inside itself, and the terminal Orchid was started from.
const UNSET: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "GHOSTTY_RESOURCES_DIR",
    "GHOSTTY_BIN_DIR",
];

struct Session {
    /// Which start this is, so a program that ends after being restarted
    /// doesn't take its replacement with it.
    id: u64,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    /// What's typed, passed on to the program by a thread of its own: a
    /// program that's busy reads none of a long paste until it's done, and
    /// the app mustn't wait with it.
    input: mpsc::Sender<Vec<u8>>,
    /// Taken when it has ended and been waited for.
    child: Option<Box<dyn Child + Send + Sync>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        #[cfg(unix)]
        {
            // The shell leads a session of its own: hang up on all of it, as
            // closing a Terminal window does, then reap it (escalating to SIGKILL
            // if it ignores SIGHUP so neither process nor reaper thread leaks).
            let pid = child.process_id().map(|p| p as libc::pid_t);
            if let Some(pid) = pid {
                // SAFETY: a plain signal to a process group we started.
                unsafe { libc::killpg(pid, libc::SIGHUP) };
            }
            std::thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => return,
                        Ok(None) if Instant::now() >= deadline => break,
                        Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                    }
                }
                if let Some(pid) = pid {
                    // SAFETY: escalating to SIGKILL on a process group we started.
                    unsafe { libc::killpg(pid, libc::SIGKILL) };
                }
                let _ = child.wait();
            });
        }
        #[cfg(not(unix))]
        {
            let _ = child.kill();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
}

/// The running shells, by window label.
#[derive(Default)]
pub struct Terminals {
    sessions: Mutex<HashMap<String, Session>>,
    started: Mutex<u64>,
}

/// A terminal's size, in characters.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Size {
    cols: u16,
    rows: u16,
}

impl From<Size> for PtySize {
    fn from(s: Size) -> PtySize {
        PtySize {
            rows: s.rows.max(1),
            cols: s.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

/// Start a shell in the vault's folder `dir` (vault-relative; the vault's
/// own if it has gone) at `size`, ending the one already running there.
/// What it prints comes on `on_output`; when it ends, its exit code comes on
/// `on_exit`.
#[tauri::command]
pub async fn terminal_open<R: Runtime>(
    window: Window<R>,
    dir: String,
    size: Size,
    on_output: Channel<InvokeResponseBody>,
    on_exit: Channel<Option<u32>>,
) -> CmdResult<()> {
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    crate::commands::blocking(move || {
        let shell = app.state::<Shell>();
        let terminals = app.state::<Terminals>();
        let runs = app.state::<Runs>();
        let cwd = folder(shell.vault()?.root(), &dir);
        // The old one goes first, so it can't print over the new one.
        // Drop outside `sessions.lock()` so `Session::drop` (`killpg` + thread spawn) never holds the mutex.
        let old = terminals.sessions.lock().remove(&label);
        drop(old);
        let id = {
            let mut started = terminals.started.lock();
            *started += 1;
            *started
        };
        let (session, reader) = spawn(id, cwd, size, &runs.tool_env())?;
        terminals.sessions.lock().insert(label.clone(), session);
        let app_out = app.clone();
        std::thread::spawn(move || {
            pump(reader, |out| {
                let _ = on_output.send(InvokeResponseBody::Raw(out));
            });
            let terminals = app_out.state::<Terminals>();
            let mut sessions = terminals.sessions.lock();
            if sessions.get(&label).is_some_and(|s| s.id == id) {
                let mut child = sessions.remove(&label).and_then(|mut s| s.child.take());
                drop(sessions);
                let code = child
                    .as_mut()
                    .and_then(|c| c.wait().ok())
                    .map(|s| s.exit_code());
                let _ = on_exit.send(code);
            }
        });
        Ok(())
    })
    .await
}

/// How often a program's output is passed on while it keeps printing.
const BATCH: Duration = Duration::from_millis(4);
/// Cap each IPC batch so high-volume output applies backpressure instead of
/// stalling the WebView or growing memory unboundedly.
const MAX_BATCH_BYTES: usize = 256 * 1024;

/// Pass on what `reader` reads until it ends: straight away after a quiet
/// spell (a key's echo), else at most once a `BATCH`, all that came in the
/// meantime as one. Each pass is a message to the page, and a program
/// printing fast reads a kilobyte at a time.
fn pump(mut reader: Box<dyn Read + Send>, mut send: impl FnMut(Vec<u8>)) {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(32);
    std::thread::spawn(move || {
        let mut buf = vec![0; 64 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut last = Instant::now() - BATCH;
    while let Ok(mut out) = rx.recv() {
        let due = last + BATCH;
        while out.len() < MAX_BATCH_BYTES
            && let Some(wait) = due.checked_duration_since(Instant::now())
        {
            match rx.recv_timeout(wait) {
                Ok(more) => out.extend_from_slice(&more),
                Err(_) => break,
            }
        }
        while out.len() < MAX_BATCH_BYTES {
            match rx.try_recv() {
                Ok(more) => out.extend_from_slice(&more),
                Err(_) => break,
            }
        }
        send(out);
        last = Instant::now();
    }
}

/// The folder `dir` names in the vault at `root`, if it's still there and
/// in the vault; else the vault's own.
fn folder(root: &Path, dir: &str) -> PathBuf {
    root.join(dir)
        .canonicalize()
        .ok()
        .filter(|d| d.is_dir() && d.starts_with(root))
        .unwrap_or_else(|| root.to_path_buf())
}

fn spawn(
    id: u64,
    cwd: PathBuf,
    size: Size,
    env: &[(String, String)],
) -> CmdResult<(Session, Box<dyn Read + Send>)> {
    let fail = |e: &dyn std::fmt::Display| CmdError::CantRun(format!("shell: {e}"));
    let pair = native_pty_system()
        .openpty(size.into())
        .map_err(|e| fail(&e))?;
    let mut cmd = if cfg!(windows) {
        let shell = std::env::var_os("COMSPEC").unwrap_or_else(|| "powershell.exe".into());
        CommandBuilder::new(shell)
    } else {
        // The login shell, else one that's there: macOS always has zsh; a
        // minimal Linux may have bash or only a POSIX sh.
        let shell = std::env::var_os("SHELL").unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".into()
            } else if std::path::Path::new("/bin/bash").exists() {
                "/bin/bash".into()
            } else {
                "/bin/sh".into()
            }
        });
        let mut c = CommandBuilder::new(shell);
        c.arg("-l");
        c
    };
    cmd.cwd(cwd);
    for name in UNSET {
        cmd.env_remove(name);
    }
    for (name, value) in env {
        cmd.env(name, value);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // An app opened from the Dock gets no locale, and the programs draw
    // their boxes and spinners in UTF-8. C.UTF-8 is in every glibc; the
    // en_US one often isn't generated on Linux.
    if std::env::var_os("LANG").is_none() {
        let lang = if cfg!(target_os = "macos") {
            "en_US.UTF-8"
        } else {
            "C.UTF-8"
        };
        cmd.env("LANG", lang);
    }
    let child = pair.slave.spawn_command(cmd).map_err(|e| fail(&e))?;
    // The program holds the terminal's other end now.
    drop(pair.slave);
    let reader = pair.master.try_clone_reader().map_err(|e| fail(&e))?;
    let mut writer = pair.master.take_writer().map_err(|e| fail(&e))?;
    let (input, typed) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        for data in typed {
            if writer
                .write_all(&data)
                .and_then(|()| writer.flush())
                .is_err()
            {
                break;
            }
        }
    });
    Ok((
        Session {
            id,
            master: Arc::new(Mutex::new(pair.master)),
            input,
            child: Some(child),
        },
        reader,
    ))
}

/// Type `data` (keys, or a paste) into the window's terminal.
#[tauri::command]
pub fn terminal_write<R: Runtime>(
    window: Window<R>,
    terminals: State<'_, Terminals>,
    data: String,
) -> CmdResult<()> {
    let input = terminals
        .sessions
        .lock()
        .get(window.label())
        .map(|session| session.input.clone());
    if let Some(input) = input {
        // Gone only once its program has.
        let _ = input.send(data.into_bytes());
    }
    Ok(())
}

/// The window's terminal is now `size`.
#[tauri::command]
pub async fn terminal_resize<R: Runtime>(
    window: Window<R>,
    terminals: State<'_, Terminals>,
    size: Size,
) -> CmdResult<()> {
    let master = terminals
        .sessions
        .lock()
        .get(window.label())
        .map(|session| Arc::clone(&session.master));
    if let Some(master) = master {
        crate::commands::blocking(move || {
            master
                .lock()
                .resize(size.into())
                .map_err(|e| CmdError::Io(e.to_string()))
        })
        .await?;
    }
    Ok(())
}

/// The user's terminal's look, as far as it says: Ghostty's colours, as
/// `#rrggbb`, and its font.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TerminalTheme {
    pub background: Option<String>,
    pub foreground: Option<String>,
    pub cursor: Option<String>,
    pub cursor_text: Option<String>,
    pub selection_background: Option<String>,
    pub selection_foreground: Option<String>,
    /// The 16 ANSI colours, black to bright white (fewer if it gives fewer).
    pub palette: Vec<String>,
    pub font_family: Option<String>,
    /// In points.
    pub font_size: Option<f64>,
}

/// Ghostty's look, asked of it once (it resolves the theme the config
/// names, and its own defaults); the default look without Ghostty, and
/// always on Linux.
#[tauri::command]
pub async fn terminal_theme() -> TerminalTheme {
    tauri::async_runtime::spawn_blocking(|| {
        static THEME: OnceLock<TerminalTheme> = OnceLock::new();
        THEME
            .get_or_init(|| {
                if !cfg!(target_os = "macos") {
                    return TerminalTheme::default();
                }
                let ghostty = [
                    PathBuf::from("/Applications/Ghostty.app/Contents/MacOS/ghostty"),
                    std::env::home_dir()
                        .unwrap_or_default()
                        .join("Applications/Ghostty.app/Contents/MacOS/ghostty"),
                ]
                .into_iter()
                .find(|p| p.is_file());
                ghostty
                    .and_then(|g| {
                        std::process::Command::new(g)
                            .args(["+show-config", "--default"])
                            .stdin(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .output()
                            .ok()
                    })
                    .filter(|out| out.status.success())
                    .map(|out| ghostty_theme(&String::from_utf8_lossy(&out.stdout)))
                    .unwrap_or_default()
            })
            .clone()
    })
    .await
    .unwrap_or_default()
}

/// Read the look out of `ghostty +show-config` (`key = value` lines).
fn ghostty_theme(config: &str) -> TerminalTheme {
    let colour = |v: &str| {
        let hex = v.trim_start_matches('#');
        (hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit())).then(|| format!("#{hex}"))
    };
    let mut theme = TerminalTheme::default();
    let mut palette: Vec<(usize, String)> = Vec::new();
    for line in config.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "background" => theme.background = colour(value),
            "foreground" => theme.foreground = colour(value),
            "cursor-color" => theme.cursor = colour(value),
            "cursor-text" => theme.cursor_text = colour(value),
            "selection-background" => theme.selection_background = colour(value),
            "selection-foreground" => theme.selection_foreground = colour(value),
            "font-family" if theme.font_family.is_none() && !value.is_empty() => {
                theme.font_family = Some(value.trim_matches('"').to_owned());
            }
            "font-size" => theme.font_size = value.parse().ok(),
            "palette" => {
                if let Some((i, c)) = value.split_once('=')
                    && let (Ok(i), Some(c)) = (i.trim().parse::<usize>(), colour(c.trim()))
                    && i < 16
                {
                    palette.retain(|(j, _)| *j != i);
                    palette.push((i, c));
                }
            }
            _ => {}
        }
    }
    palette.sort();
    theme.palette = palette
        .into_iter()
        .enumerate()
        .take_while(|(n, (i, _))| n == i)
        .map(|(_, (_, c))| c)
        .collect();
    theme
}

impl Terminals {
    /// End every running terminal session across all windows (on app exit).
    pub fn close_all(&self) {
        let gone: Vec<Session> = self.sessions.lock().drain().map(|(_, s)| s).collect();
        drop(gone);
    }

    /// End window `label`'s shell (on window close or reload).
    pub fn forget_label(&self, label: &str) {
        let gone = self.sessions.lock().remove(label);
        drop(gone);
    }
}

/// `window` closed: end its shell too.
pub fn forget<R: Runtime>(window: &Window<R>) {
    if let Some(terminals) = window.try_state::<Terminals>() {
        terminals.forget_label(window.label());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_all_output_on_in_fewer_messages() {
        // A program printing fast: a kilobyte a read, as a terminal gives it.
        let text: Vec<u8> = (0..200_000u32).map(|i| b'a' + (i % 26) as u8).collect();
        struct Kilobytes(std::io::Cursor<Vec<u8>>);
        impl Read for Kilobytes {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = buf.len().min(1024);
                self.0.read(&mut buf[..n])
            }
        }
        let mut sent = Vec::new();
        pump(
            Box::new(Kilobytes(std::io::Cursor::new(text.clone()))),
            |out| sent.push(out),
        );
        assert!(sent.len() < 196, "{} messages", sent.len());
        assert_eq!(sent.concat(), text);
    }

    #[test]
    fn starts_in_a_folder_of_the_vault_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("notes")).unwrap();
        assert_eq!(folder(&root, "notes"), root.join("notes"));
        assert_eq!(folder(&root, ""), root);
        assert_eq!(folder(&root, "gone"), root);
        assert_eq!(folder(&root, ".."), root);
    }

    #[test]
    fn reads_ghosttys_look() {
        let theme = ghostty_theme(
            "font-family = \nfont-family = \"Iosevka Term\"\nfont-size = 13\n\
             background = #282c34\nforeground = ffffff\ncursor-color = \n\
             palette = 0=#1d1f21\npalette = 1=#cc6666\npalette = 16=#000000\n",
        );
        assert_eq!(theme.background.as_deref(), Some("#282c34"));
        assert_eq!(theme.foreground.as_deref(), Some("#ffffff"));
        assert_eq!(theme.cursor, None);
        assert_eq!(theme.palette, ["#1d1f21", "#cc6666"]);
        assert_eq!(theme.font_family.as_deref(), Some("Iosevka Term"));
        assert_eq!(theme.font_size, Some(13.0));
    }
}
