//! The formatters Orchid installs for itself the first time they're wanted.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::Inner;
use super::process::pipe;
use crate::run::find_program;
use crate::tool_env::{READY, command, install_tool, venv_bin};

/// An install that hangs (a stalled download) is given up on.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);

/// What a formatter's first use installs.
#[derive(Clone, Copy)]
enum Install {
    Python {
        program: &'static str,
        package: &'static str,
    },
    Runic,
}

impl Install {
    fn name(self) -> &'static str {
        match self {
            Install::Python { program, .. } => program,
            Install::Runic => "Runic",
        }
    }
}

impl Inner {
    /// A formatter Python's packaging has (`package` on PyPI): the login
    /// PATH's, else Orchid's venv's, installed into it if need be.
    pub(super) async fn python_tool(
        self: &Arc<Self>,
        program: &'static str,
        package: &'static str,
        path_env: &OsStr,
        wait: bool,
    ) -> Result<PathBuf, String> {
        let bin = venv_bin(&self.dir.join("python")).join(program);
        let path_env_c = path_env.to_os_string();
        let bin_c = bin.clone();
        let (found, bin_exists) = tokio::task::spawn_blocking(move || {
            (find_program(program, &path_env_c), bin_c.is_file())
        })
        .await
        .unwrap_or((None, false));
        if let Some(found) = found
            && (program != "air" || self.posit_air(&found, path_env).await)
        {
            return Ok(found);
        }
        if !bin_exists {
            self.installed(Install::Python { program, package }, path_env, wait)
                .await?;
        }
        Ok(bin)
    }

    /// Whether `air` is Posit's R formatter: `air 0.12.0`.
    pub(super) async fn posit_air(&self, air: &Path, path_env: &OsStr) -> bool {
        if let Some(&known) = self.airs.lock().get(air) {
            return known;
        }
        let (args, cwd) = (["--version".to_string()], std::env::temp_dir());
        let version = pipe(air, &args, String::new(), &cwd, path_env);
        let posit = tokio::time::timeout(Duration::from_secs(5), version)
            .await
            .is_ok_and(|v| {
                v.is_ok_and(|v| {
                    v.strip_prefix("air ")
                        .is_some_and(|n| n.starts_with(|c: char| c.is_ascii_digit()))
                })
            });
        self.airs.lock().insert(air.to_path_buf(), posit);
        posit
    }

    /// Julia, and Orchid's project with Runic (added the first time).
    pub(super) async fn runic(
        self: &Arc<Self>,
        path_env: &OsStr,
        wait: bool,
    ) -> Result<(PathBuf, PathBuf), String> {
        let project = self.dir.join("julia");
        let ready_file = project.join(READY);
        let path_env_c = path_env.to_os_string();
        let (julia, ready) = tokio::task::spawn_blocking(move || {
            (find_program("julia", &path_env_c), ready_file.is_file())
        })
        .await
        .unwrap_or((None, false));
        let julia = julia.ok_or("Install Julia to format Julia")?;
        if !ready {
            self.installed(Install::Runic, path_env, wait).await?;
        }
        Ok((julia, project))
    }

    /// Share the most recent failure among queued calls. Explicit lint can
    /// retry immediately, automatic formatting waits a minute.
    fn install_failure(&self, name: &str, requested: Instant, wait: bool) -> Option<String> {
        let failed = self.failed.lock();
        let (at, why) = failed.get(name)?;
        (*at >= requested || (!wait && at.elapsed() < Duration::from_secs(60))).then(|| why.clone())
    }

    async fn installed(
        self: &Arc<Self>,
        what: Install,
        path_env: &OsStr,
        wait: bool,
    ) -> Result<(), String> {
        let name = what.name();
        let requested = Instant::now();
        if let Some(why) = self.install_failure(name, requested, wait) {
            return Err(why);
        }
        let (inner, path_env) = (self.clone(), path_env.to_os_string());
        let job = async move {
            let _one = inner.install.lock().await;
            if let Some(why) = inner.install_failure(name, requested, wait) {
                return Err(why);
            }
            let done = tokio::time::timeout(INSTALL_TIMEOUT, inner.install(what, &path_env))
                .await
                .unwrap_or_else(|_| Err(format!("Installing {name} took too long")));
            if let Err(why) = &done {
                inner
                    .failed
                    .lock()
                    .insert(name, (Instant::now(), why.clone()));
            } else {
                inner.failed.lock().remove(name);
            }
            done
        };
        if wait {
            job.await
        } else {
            tokio::spawn(job);
            Err(format!("Installing {name}"))
        }
    }

    async fn install(&self, what: Install, path_env: &OsString) -> Result<(), String> {
        let path_env = path_env.as_os_str();
        match what {
            Install::Python { program, package } => {
                let venv = self.dir.join("python");
                let bin = venv_bin(&venv).join(program);
                let is_there = async || {
                    let bin = bin.clone();
                    tokio::task::spawn_blocking(move || bin.is_file())
                        .await
                        .unwrap_or(false)
                };
                if is_there().await {
                    return Ok(());
                }
                install_tool(&venv, program, package, path_env).await?;
                if is_there().await {
                    Ok(())
                } else {
                    Err(format!("Couldn't install {program}"))
                }
            }
            Install::Runic => {
                let project = self.dir.join("julia");
                let ready = project.join(READY);
                let path_env_c = path_env.to_os_string();
                let (project_c, ready_c) = (project.clone(), ready.clone());
                let (julia, already_ready) = tokio::task::spawn_blocking(move || {
                    let julia = find_program("julia", &path_env_c)
                        .ok_or_else(|| "Install Julia to format Julia".to_string())?;
                    if ready_c.is_file() {
                        return Ok::<_, String>((julia, true));
                    }
                    std::fs::create_dir_all(&project_c).map_err(|e| e.to_string())?;
                    Ok((julia, false))
                })
                .await
                .map_err(|e| e.to_string())??;
                if already_ready {
                    return Ok(());
                }
                let project_arg = format!("--project={}", project.display());
                let args = [
                    "--startup-file=no",
                    &project_arg,
                    "-e",
                    "using Pkg; Pkg.add(\"Runic\"; io=devnull)",
                ];
                command(&julia, &args, path_env, &|| false).await?;
                tokio::task::spawn_blocking(move || std::fs::write(&ready, ""))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())
            }
        }
    }
}
