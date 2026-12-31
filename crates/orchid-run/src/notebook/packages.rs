//! Packages a cell imports are installed before it runs, as Pluto does:
//! the cell's imports are read, the kernel is asked which it can't find,
//! and those are installed into the note's own environment for the
//! language (see `envs`; never in the vault), then the cell runs.
//!
//! Python runs in a venv of the note's (Homebrew's Python refuses installs)
//! that sees the shared kernel's packages after its own; Julia's kernel
//! gets the note's project; R's the note's library, ahead of the user's.

use std::borrow::Cow;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use jupyter_protocol::JupyterKernelspec;

use super::kernels::Kernel;
use super::output::{CellOutput, CellStatus};
use super::session::Session;
use crate::imports::{Need, imports, is_python_stdlib, pip_name, pip_spec, python_specifier};
use crate::run::find_program;
use crate::tool_env::{
    READY, make_venv, pip_install, python_version, quoted, venv_bin, venv_maker, venv_python,
};

/// Languages whose packages are installed as cells import them.
pub fn installs(language: &str) -> bool {
    matches!(language, "python" | "julia" | "r" | "rust")
}

/// Code that prints, one per line, each of `needs` the kernel lacks (not
/// found, or not the pinned version), followed by ` loaded` if an old one
/// is already loaded (it takes a restart to load the new one).
pub fn missing_query(language: &str, needs: &[Need]) -> String {
    let pin = |n: &Need| n.pin.clone().unwrap_or_default();
    match language {
        "python" => {
            let items: Vec<String> = needs
                .iter()
                .map(|n| {
                    let spec = n.pin.as_deref().map(python_specifier).unwrap_or_default();
                    format!(
                        "({}, {}, {})",
                        quoted(&n.name),
                        quoted(&pip_name(&n.name)),
                        quoted(&spec)
                    )
                })
                .collect();
            format!(
                r#"def _orchid_lacks(m, dist, spec):
    import importlib.util, importlib.metadata
    try:
        if importlib.util.find_spec(m) is None:
            return True
    except ImportError:
        return True
    if not spec:
        return False
    from packaging.specifiers import SpecifierSet
    try:
        return importlib.metadata.version(dist) not in SpecifierSet(spec)
    except Exception:
        return True
for _m, _d, _s in [{}]:
    if _orchid_lacks(_m, _d, _s):
        print(_m + (" loaded" if _m in __import__("sys").modules else ""))
del _orchid_lacks"#,
                items.join(", ")
            )
        }
        "julia" => {
            let items: Vec<String> = needs
                .iter()
                .map(|n| format!("({}, {})", quoted(&n.name), quoted(&pin(n))))
                .collect();
            format!(
                r#"let pkg = Base.PkgId(Base.UUID("44cfe95a-1eb2-52ea-b672-e2afdf69b78f"), "Pkg")
    for (m, spec) in [{}]
        lacks = Base.find_package(m) === nothing
        if !lacks && !isempty(spec)
            P = Base.require(pkg)
            v = [d.version for d in values(P.dependencies()) if d.name == m]
            lacks = isempty(v) || v[1] === nothing || !(v[1] in P.Versions.semver_spec(spec))
        end
        lacks && println(m, any(k -> k.name == m, keys(Base.loaded_modules)) ? " loaded" : "")
    end
end"#,
                items.join(", ")
            )
        }
        "r" => {
            let items: Vec<String> = needs
                .iter()
                .map(|n| format!("c({}, {})", quoted(&n.name), quoted(&pin(n))))
                .collect();
            format!(
                r#"for (.p in list({})) local({{
  m <- .p[1]; v <- .p[2]
  lacks <- !nzchar(system.file(package = m))
  if (!lacks && nzchar(v)) lacks <- !startsWith(paste0(as.character(packageVersion(m)), "."), paste0(v, "."))
  if (lacks) cat(m, if (m %in% loadedNamespaces()) " loaded" else "", "\n", sep = "")
}})"#,
                items.join(", ")
            )
        }
        _ => String::new(),
    }
}

/// Code that installs `needs` from inside the kernel (Julia, R and Rust).
fn install_code(language: &str, needs: &[Need], env: &Path, r_store: &Path) -> String {
    match language {
        // Offline first: a package another note has is added without asking
        // the registry (a third faster); online only if that fails.
        "julia" => {
            let specs: Vec<String> = needs
                .iter()
                .map(|n| match &n.pin {
                    Some(v) => format!(
                        "Pkg.PackageSpec(name={}, version={})",
                        quoted(&n.name),
                        quoted(v)
                    ),
                    None => format!("Pkg.PackageSpec(name={})", quoted(&n.name)),
                })
                .collect();
            format!(
                "import Pkg; let ps = [{}]; Pkg.offline(true); try Pkg.add(ps) catch; Pkg.offline(false); Pkg.add(ps) finally Pkg.offline(false) end end",
                specs.join(", ")
            )
        }
        // The newest versions go into the shared store once (again only when
        // CRAN has newer), then are cloned with what they need into the
        // note's library: 0.2 s instead of 7 s, sharing disk until changed,
        // and no note sees another's. A pinned version is built from its
        // source on CRAN (the current one, or the archive's) in the note's
        // library, after its dependencies.
        "r" => {
            let lib = quoted(&env.to_string_lossy());
            let store = quoted(&r_store.to_string_lossy());
            let latest: Vec<String> = needs
                .iter()
                .filter(|n| n.pin.is_none())
                .map(|n| quoted(&n.name))
                .collect();
            let pinned: Vec<String> = needs
                .iter()
                .filter_map(|n| {
                    Some(format!(
                        "c({}, {})",
                        quoted(&n.name),
                        quoted(n.pin.as_ref()?)
                    ))
                })
                .collect();
            format!(
                r#"local({{
  lib <- {lib}; store <- {store}; repos <- "https://cloud.r-project.org"
  latest <- c({})
  if (length(latest)) {{
    dir.create(store, showWarnings = FALSE, recursive = TRUE)
    have <- installed.packages(lib.loc = store)
    missing <- latest[!latest %in% rownames(have)]
    if (length(missing)) {{
      db <- tryCatch(available.packages(repos = repos), error = function(e) NULL)
      stale <- if (!is.null(db)) {{
        latest[!latest %in% rownames(have) | (latest %in% rownames(db) &
          package_version(have[match(latest, rownames(have)), "Version"]) < package_version(db[match(latest, rownames(db)), "Version"]))]
      }} else {{
        missing
      }}
      if (length(stale)) install.packages(stale, lib = store, repos = repos, quiet = TRUE)
      have <- installed.packages(lib.loc = store)
    }}
    want <- unique(c(latest, unlist(tools::package_dependencies(latest, db = have, recursive = TRUE, which = c("Depends", "Imports", "LinkingTo")))))
    for (p in intersect(want, rownames(have))) if (!dir.exists(file.path(lib, p))) system2("cp", c("-c", "-R", shQuote(file.path(store, p)), shQuote(lib)))
  }}
  for (p in list({})) {{
    m <- p[1]; v <- p[2]
    deps <- tools::package_dependencies(m, db = available.packages(repos = repos), which = c("Depends", "Imports", "LinkingTo"))[[1]]
    deps <- deps[!vapply(deps, function(d) nzchar(system.file(package = d)), TRUE)]
    if (length(deps)) install.packages(deps, lib = lib, repos = repos, quiet = TRUE)
    f <- tempfile(fileext = ".tar.gz")
    got <- tryCatch(download.file(sprintf("%s/src/contrib/%s_%s.tar.gz", repos, m, v), f, quiet = TRUE) == 0, error = function(e) FALSE, warning = function(w) FALSE)
    if (!got) download.file(sprintf("%s/src/contrib/Archive/%s/%s_%s.tar.gz", repos, m, m, v), f, quiet = TRUE)
    install.packages(f, lib = lib, repos = NULL, type = "source", quiet = TRUE)
    unlink(f)
  }}
}})"#,
                latest.join(", "),
                pinned.join(", ")
            )
        }
        // evcxr fetches and builds crates itself; `"*"` is the newest.
        "rust" => needs
            .iter()
            .map(|n| {
                format!(
                    ":dep {} = {}",
                    n.name,
                    quoted(n.pin.as_deref().unwrap_or("*"))
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// `use twox_hash` is the crate `twox-hash`: Rust writes a hyphen as `_`.
/// Renames the one cargo `printed` that crates.io lacks, to be asked for
/// again; false if there is none.
pub(super) fn hyphenate_missing(needs: &mut [Need], printed: &str) -> bool {
    let missing = needs.iter_mut().find(|n| {
        n.name.contains('_')
            && [
                format!("searched package name: `{}`", n.name),
                format!("no matching package named `{}` found", n.name),
            ]
            .iter()
            .any(|said| printed.contains(said))
    });
    let Some(n) = missing else {
        return false;
    };
    n.name = n.name.replace('_', "-");
    true
}

/// `kernel`, set to find and install packages in the note's environment
/// (in `note_envs`, the note's folder of them).
pub fn with_env(mut kernel: Kernel, note_envs: &Path) -> Kernel {
    let (key, dir) = match kernel.language.as_str() {
        "julia" => ("JULIA_PROJECT", note_envs.join("julia")),
        // R_LIBS goes ahead of the user's own library, which stays.
        "r" => ("R_LIBS", note_envs.join("r")),
        _ => return kernel,
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return kernel;
    }
    if kernel.language == "julia" {
        // IJulia's default project search takes precedence over JULIA_PROJECT.
        kernel.spec.argv.retain(|arg| arg != "--project=@.");
    }
    kernel
        .spec
        .env
        .get_or_insert_with(HashMap::new)
        .insert(key.into(), dir.to_string_lossy().into_owned());
    kernel
}

/// In a note's venv: puts the shared kernel's packages after the note's own.
const KERNEL_PTH: &str = "_orchid_kernel.pth";
/// ipykernel_launcher, without the debugger Orchid never asks for: its
/// debugpy import was most of a kernel's start. A cell can still import it.
// Cache only the modules imported to start a managed kernel. Restore the
// session policy before IPython reads user configuration or runs any cells.
// A folder's own environment is filled by uv, which writes no byte code, so
// its packages' is kept as they are imported: else every session compiles
// them again. Modules beside the note still leave none (`_cache_bytecode` is
// importlib's own step for saving it).
const LAUNCH: &str = r#"import sys
del sys.path[0]
no_bytecode = sys.dont_write_bytecode
if cache_kernel:
    sys.dont_write_bytecode = False
else:
    import os
    from importlib.machinery import SourceFileLoader
    save = getattr(SourceFileLoader, "_cache_bytecode", None)
    if save:
        env = os.path.join(sys.prefix, "")
        def save_packages(self, source, cache, data):
            if source.startswith(env):
                save(self, source, cache, data)
        SourceFileLoader._cache_bytecode = save_packages
        no_bytecode = sys.dont_write_bytecode = False
sys.modules["debugpy"] = None
import ipykernel_launcher
sys.argv[0] = ipykernel_launcher.__file__
from ipykernel.kernelapp import IPKernelApp
sys.dont_write_bytecode = no_bytecode
app = IPKernelApp.instance()
app.initialize()
del sys.modules["debugpy"]
app.start()"#;

/// The note's Python kernel: the note's venv (in `note_envs`) over the
/// shared kernel's (`kernel`), each made first if need be, with uv when
/// it's there, else `venv` and pip. `base` is the Python to make them from:
/// the user's own kernel's, so the version stays theirs.
///
/// Layered, a new note's environment is a 0.2 s, 130 KB venv instead of a
/// 1.6 s, 50 MB one of its own ipykernel, and the kernel starts as fast.
pub async fn python_kernel(
    kernel: &Path,
    note_envs: &Path,
    path_env: &OsStr,
    base: Option<&str>,
) -> Result<Kernel, String> {
    let (kernel_c, base_c, path_env_c) = (
        kernel.to_path_buf(),
        base.map(PathBuf::from),
        path_env.to_os_string(),
    );
    let (maker, kernel_ready) = tokio::task::spawn_blocking(move || {
        let maker = venv_maker(base_c, &path_env_c);
        let kernel_ready = ready(&kernel_c);
        (maker, kernel_ready)
    })
    .await
    .map_err(|e| e.to_string())?;
    let (uv, base) = maker.ok_or("No Python to make an environment from.")?;
    if !kernel_ready {
        make_venv(kernel, &base, uv.as_deref(), path_env).await?;
        let python = venv_python(kernel);
        pip_install(
            &python,
            &["ipykernel"],
            uv.as_deref(),
            false,
            path_env,
            &|| false,
        )
        .await?;
        let marker = kernel.join(READY);
        tokio::task::spawn_blocking(move || std::fs::write(marker, ""))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    }
    let env = note_envs.join("python");
    let (env_c, kernel_c) = (env.clone(), kernel.to_path_buf());
    let (env_ready, env_base) = tokio::task::spawn_blocking(move || {
        let env_ready = ready(&env_c);
        let env_base = if !env_ready {
            let kernel_python = venv_python(&kernel_c);
            std::fs::read_link(&kernel_python)
                .map(|to| venv_bin(&kernel_c).join(to))
                .unwrap_or(kernel_python)
        } else {
            PathBuf::new()
        };
        (env_ready, env_base)
    })
    .await
    .map_err(|e| e.to_string())?;
    if !env_ready {
        // Made from the kernel's Python, so the two share a version: from
        // what its venv links to, as uv would otherwise follow the venv to
        // Homebrew's versioned Cellar path, gone at the next upgrade.
        make_venv(&env, &env_base, uv.as_deref(), path_env).await?;
        let (kernel_c, env_c) = (kernel.to_path_buf(), env.clone());
        tokio::task::spawn_blocking(move || {
            let shared =
                site_packages(&kernel_c).ok_or("The kernel's environment has no site-packages.")?;
            let own =
                site_packages(&env_c).ok_or("The note's environment has no site-packages.")?;
            std::fs::write(own.join(KERNEL_PTH), format!("{}\n", shared.display()))
                .map_err(|e| e.to_string())?;
            std::fs::write(env_c.join(READY), "").map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    python_spec(&venv_python(&env), "orchid-python").await
}

pub(crate) async fn folder_python_kernel(python: &Path) -> Result<Kernel, String> {
    python_spec(python, "orchid-folder-python").await
}

async fn python_spec(python: &Path, name: &str) -> Result<Kernel, String> {
    let env = python
        .parent()
        .and_then(Path::parent)
        .ok_or("Invalid Python environment.")?;
    let env_c = env.to_path_buf();
    let version = tokio::task::spawn_blocking(move || python_version(&env_c))
        .await
        .unwrap_or(None);
    let display = version.map_or_else(
        || "Python".into(),
        |v| {
            format!(
                "Python {}",
                v.split('.').take(2).collect::<Vec<_>>().join(".")
            )
        },
    );
    let cache = if name == "orchid-python" {
        "True"
    } else {
        "False"
    };
    let launch = format!("cache_kernel = {cache}\n{LAUNCH}");
    let spec: JupyterKernelspec = serde_json::from_value(serde_json::json!({
        "argv": [python, "-c", launch, "-f", "{connection_file}"],
        "display_name": display,
        "language": "python",
        "interrupt_mode": "signal",
    }))
    .map_err(|e| e.to_string())?;
    Ok(Kernel {
        name: name.into(),
        dir: env.to_path_buf(),
        spec,
        language: "python".into(),
    })
}

/// A finished environment whose Python is still there (an upgrade can
/// remove the one it was made from).
fn ready(env: &Path) -> bool {
    env.join(READY).exists() && venv_python(env).exists()
}

fn site_packages(env: &Path) -> Option<PathBuf> {
    std::fs::read_dir(env.join("lib"))
        .ok()?
        .flatten()
        .map(|e| e.path().join("site-packages"))
        .find(|p| p.is_dir())
}

/// Install what `code` (the cell about to run) imports and its session
/// lacks, and with it what `ahead` (the cells queued behind it) imports: a
/// head start, so their runs don't each wait on an installer. Only the
/// cell's own imports are told about or failed for: one of `ahead`'s may be
/// a module an earlier cell makes (`%%writefile pizza`, a cloned repo), so
/// one that won't install is left quietly to be looked for at its own run.
/// False if the cell was stopped meanwhile.
#[allow(clippy::too_many_arguments)]
pub async fn ensure(
    session: &Session,
    language: &str,
    code: &str,
    ahead: &str,
    run: u32,
    note_envs: &Path,
    r_store: &Path,
    path_env: &OsStr,
    out: &(dyn Fn(CellOutput) -> bool + Send + Sync),
) -> bool {
    if !installs(language) {
        return true;
    }
    // Without Orchid's environment the kernel is the user's own Python:
    // nothing is installed into that.
    if language == "python" && !session.python().starts_with(note_envs.join("python")) {
        return true;
    }
    let skip_stdlib =
        |n: &Need| language == "python" && n.pin.is_none() && is_python_stdlib(&n.name);
    let (own, needs): (Vec<Need>, Vec<Need>) = {
        let checked = session.checked.lock();
        let own: Vec<Need> = imports(language, code)
            .into_iter()
            .filter(|n| !skip_stdlib(n) && !checked.contains(&n.key()))
            .collect();
        let mut needs = own.clone();
        if !ahead.is_empty() {
            // Read with `code` before it: a module the cell writes
            // (`%%writefile pizza`) is no package a queued cell needs.
            for n in imports(language, &format!("{code}\n{ahead}")) {
                if !skip_stdlib(&n)
                    && !checked.contains(&n.key())
                    && !needs.iter().any(|m| m.name == n.name)
                {
                    needs.push(n);
                }
            }
        }
        (own, needs)
    };
    if needs.is_empty() {
        return true;
    }
    let is_own = |n: &Need| own.iter().any(|m| m.name == n.name);
    // Which of `needs` the kernel lacks, and of those which are loaded.
    let lacking = |printed: &str| -> Vec<(Need, bool)> {
        printed
            .lines()
            .filter_map(|l| {
                let mut words = l.split_whitespace();
                let name = words.next()?;
                let need = needs.iter().find(|n| n.name == name)?;
                Some((need.clone(), words.next() == Some("loaded")))
            })
            .collect()
    };
    // evcxr can't be asked what it has: each crate is added once a session.
    let lacks = if language == "rust" {
        needs.iter().map(|n| (n.clone(), false)).collect()
    } else {
        let (status, printed) = session.query(run, &missing_query(language, &needs)).await;
        if status != CellStatus::Ok {
            // The cell itself will say what's wrong.
            return status != CellStatus::Stopped;
        }
        lacking(&printed)
    };
    // Found now, or the cell's own (told about below): not asked again.
    // A queued cell's that's missing is asked about at its own run.
    session.checked.lock().extend(
        needs
            .iter()
            .filter(|n| is_own(n) || !lacks.iter().any(|(m, _)| m == *n))
            .map(Need::key),
    );
    if lacks.is_empty() {
        return true;
    }
    let to_install: Vec<Need> = lacks.iter().map(|(n, _)| n.clone()).collect();
    let label = |n: &Need| {
        let name = if language == "python" {
            pip_name(&n.name)
        } else {
            Cow::from(&n.name)
        };
        match &n.pin {
            Some(pin) => format!("{name} @{pin}"),
            None => name.to_string(),
        }
    };
    // Stopped before it could tell: the next run looks for these again.
    let stopped = || {
        session
            .checked
            .lock()
            .retain(|k| !to_install.iter().any(|n| &n.key() == k));
        false
    };
    out(CellOutput::Installing {
        packages: to_install.iter().map(label).collect(),
    });
    let env = note_envs.join(language);
    let install = async |these: &[Need]| -> (Option<String>, bool) {
        if language == "python" {
            let python = session.python();
            let specs: Vec<String> = these.iter().map(pip_spec).collect();
            let specs: Vec<&str> = specs.iter().map(String::as_str).collect();
            let uv = find_program("uv", path_env);
            // With bytecode (pip writes it, uv doesn't), as kernels never write
            // it: a session importing matplotlib starts and runs its first cell
            // in 1.06 s, not 1.69 s, and installing takes as long.
            let stop = || session.is_interrupted(run);
            let failed = pip_install(&python, &specs, uv.as_deref(), true, path_env, &stop)
                .await
                .err();
            (failed, false)
        } else {
            // A query's end forgets the cell's stop, so its status tells.
            let mut these = these.to_vec();
            let (status, printed) = loop {
                let (status, printed) = session
                    .query(run, &install_code(language, &these, &env, r_store))
                    .await;
                if language != "rust" || status == CellStatus::Ok || status == CellStatus::Stopped {
                    break (status, printed);
                }
                if !hyphenate_missing(&mut these, &printed) {
                    break (status, printed);
                }
            };
            let failed = (status != CellStatus::Ok).then_some(printed.trim().to_string());
            (failed, status == CellStatus::Stopped)
        }
    };
    let (mut failed, mut cut) = install(&to_install).await;
    // One name that won't install fails the whole lot (uv resolves them
    // together): a queued cell's guess mustn't sink the cell's own. Its own
    // go again, then the queued ones together; failing again, each is
    // looked for at its own cell's run.
    let (mine, theirs): (Vec<Need>, Vec<Need>) = to_install.iter().cloned().partition(is_own);
    let mut theirs_failed = failed.is_some();
    if failed.is_some() && !cut && !theirs.is_empty() {
        if mine.is_empty() {
            // `to_install` was already `theirs`, so retrying it would repeat
            // the same failing install.
            failed = None;
        } else {
            (failed, cut) = install(&mine).await;
            // If `mine` succeeded and `theirs` has only one item, that single
            // item is already known to have caused the combined failure.
            if !cut && !session.is_interrupted(run) && !(failed.is_none() && theirs.len() == 1) {
                let again = install(&theirs).await;
                (theirs_failed, cut) = (again.0.is_some(), again.1);
            }
        }
    }
    if cut || session.is_interrupted(run) {
        return stopped();
    }
    // Whatever the installer said, the kernel says what it has now (evcxr's
    // `:dep` failing is all there is to go on).
    let still: Vec<Need> = if language == "rust" {
        let failing = |n: &Need| {
            if is_own(n) {
                failed.is_some()
            } else {
                theirs_failed
            }
        };
        to_install.iter().filter(|n| failing(n)).cloned().collect()
    } else {
        let (status, printed) = session
            .query(run, &missing_query(language, &to_install))
            .await;
        if status == CellStatus::Stopped {
            return stopped();
        }
        lacking(&printed).into_iter().map(|(n, _)| n).collect()
    };
    // The queued cells' that installed aren't looked for again at their runs.
    session
        .checked
        .lock()
        .extend(theirs.iter().filter(|n| !still.contains(n)).map(Need::key));
    let names: Vec<String> = still.iter().filter(|n| is_own(n)).map(label).collect();
    out(CellOutput::Installed {
        failed: names.clone(),
        log: if names.is_empty() {
            String::new()
        } else {
            failed.clone().unwrap_or_default()
        },
    });
    if !names.is_empty() {
        out(CellOutput::Note {
            text: format!("Couldn't install {}.", names.join(", ")),
        });
        if let Some(why) = failed.filter(|w| !w.is_empty()) {
            out(CellOutput::Stream {
                stderr: true,
                text: format!("{why}\n"),
                lines: None,
                tail: None,
            });
        }
    }
    let reload: Vec<String> = lacks
        .iter()
        .filter(|(n, loaded)| *loaded && !still.contains(n))
        .map(|(n, _)| label(n))
        .collect();
    if !reload.is_empty() {
        out(CellOutput::Note {
            text: format!("Restart sessions to load {}.", reload.join(", ")),
        });
    }
    !session.is_interrupted(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_crate_cargo_lacks_is_asked_for_with_hyphens() {
        let mut needs = imports("rust", "use utf8_slice;\nuse twox_hash::XxHash64;");
        let printed = "error: no matching package found\nsearched package name: `twox_hash`";
        assert!(hyphenate_missing(&mut needs, printed));
        let names: Vec<&str> = needs.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["utf8_slice", "twox-hash"]);
        assert!(!hyphenate_missing(&mut needs, printed));
    }

    #[test]
    fn evcxr_is_told_each_crate_and_its_pin() {
        let needs = imports(
            "rust",
            "use rand::Rng; // @0.8\nuse itertools::Itertools;\n",
        );
        assert_eq!(
            install_code("rust", &needs, Path::new("/x"), Path::new("/r-store")),
            ":dep rand = \"0.8\"\n:dep itertools = \"*\""
        );
    }

    #[test]
    fn an_environment_whose_python_was_upgraded_away_is_not_ready() {
        let env = tempfile::tempdir().unwrap();
        std::fs::create_dir(env.path().join("bin")).unwrap();
        std::fs::write(env.path().join(READY), "").unwrap();
        let python = env.path().join("bin/python");
        std::os::unix::fs::symlink(env.path().join("gone"), &python).unwrap();
        assert!(!ready(env.path()));
        std::fs::remove_file(&python).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &python).unwrap();
        assert!(ready(env.path()));
    }

    #[test]
    fn julia_and_r_kernels_get_orchids_environment() {
        let envs = tempfile::tempdir().unwrap();
        let kernel = |language: &str| Kernel {
            name: language.into(),
            dir: envs.path().into(),
            spec: serde_json::from_value(serde_json::json!({
                "argv": ["/bin/sh"], "display_name": language, "language": language,
                "env": {"KEEP": "1"},
            }))
            .unwrap(),
            language: language.into(),
        };
        let mut julia = kernel("julia");
        julia.spec.argv = vec![
            "julia".into(),
            "--project=@.".into(),
            "{connection_file}".into(),
        ];
        let julia = with_env(julia, envs.path());
        assert_eq!(julia.spec.argv, ["julia", "{connection_file}"]);
        let env = julia.spec.env.unwrap();
        assert_eq!(
            env["JULIA_PROJECT"],
            envs.path().join("julia").to_string_lossy()
        );
        assert_eq!(env["KEEP"], "1");
        assert!(envs.path().join("julia").is_dir());
        let r = with_env(kernel("r"), envs.path());
        assert!(r.spec.env.unwrap().contains_key("R_LIBS"));
        assert!(
            with_env(kernel("rust"), envs.path())
                .spec
                .env
                .unwrap()
                .len()
                == 1
        );
    }
}
