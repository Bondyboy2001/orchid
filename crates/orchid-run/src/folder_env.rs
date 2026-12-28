//! A folder's own environments (Python, Julia, R, Rust, C, C++): where each
//! lives, what its files import, setting it up, and what a run uses of it.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::SystemTime;

use parking_lot::Mutex;
use serde::Serialize;

use crate::cargo_manifest::{CargoManifest, crate_manifest};
use crate::imports::{Need, c_libraries, imports, is_python_stdlib, pip_name, pip_spec, top_level};
use crate::languages::{self, C_STANDARD, CPP_STANDARD, PYTHON_VERSION, RUST_EDITION};
use crate::run::find_program;
use crate::tool_env::{command, make_venv, pip_install, python_version, quoted, venv_python};

const ENV_ROOT: &str = ".orchid/envs";
const LEGACY_ENV_ROOT: &str = ".orchid-env";

/// Keep existing environments in place. Python entry points embed absolute paths.
pub(crate) fn env_root(folder: &Path) -> PathBuf {
    let root = folder.join(ENV_ROOT);
    let legacy = folder.join(LEGACY_ENV_ROOT);
    if !root.exists() && legacy.is_dir() {
        legacy
    } else {
        root
    }
}

fn is_collection(name: &OsStr) -> bool {
    name.eq_ignore_ascii_case(OsStr::new("Books"))
        || name.eq_ignore_ascii_case(OsStr::new("Courses"))
}

/// The first folder below Books or Courses owns all its chapters' environments.
pub fn title_folder(folder: &Path, root: &Path) -> Option<PathBuf> {
    let mut parts = folder.strip_prefix(root).ok()?.components();
    let std::path::Component::Normal(collection) = parts.next()? else {
        return None;
    };
    if !is_collection(collection) {
        return None;
    }
    let std::path::Component::Normal(title) = parts.next()? else {
        return None;
    };
    Some(root.join(collection).join(title))
}

fn detect_code_deps(language: &str, code: &str, folder: &Path) -> Vec<String> {
    match language {
        "c" | "cpp" => c_libraries(code),
        "julia" | "rust" | "r" => imports(language, code)
            .into_iter()
            .filter(|n| {
                !["rs", "jl", "r"]
                    .iter()
                    .any(|ext| folder.join(format!("{}.{ext}", n.name)).is_file())
            })
            .map(|n| n.name)
            .collect(),
        _ => Vec::new(),
    }
}

/// The folder that owns `language`'s environment for `folder`: its book/course
/// title folder when inside one, else the nearest ancestor inside `root` that
/// already has an environment for `language`, else `folder` itself.
fn env_target_for(folder: &Path, root: &Path, language: &str) -> PathBuf {
    if let Some(title) = title_folder(folder, root) {
        return title;
    }
    for dir in folder.ancestors().take_while(|p| p.starts_with(root)) {
        if has_folder_env(dir, language) {
            return dir.to_path_buf();
        }
    }
    folder.to_path_buf()
}

pub async fn ensure_file_env(file: &Path, root: &Path, path_env: &OsStr) -> Result<(), String> {
    let Some(folder) = file.parent() else {
        return Ok(());
    };
    if folder.parent() == Some(root) && folder.file_name().is_some_and(is_collection) {
        return Ok(());
    }
    let ext = file
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    // Python's is `ensure_run_python`'s to make.
    let Some(language) = languages::LANGUAGES.iter().find(|l| {
        l.id != "python"
            && l.env
                .as_ref()
                .is_some_and(|env| env.sources.contains(&ext.as_str()))
    }) else {
        return Ok(());
    };
    let code = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    ensure_code_env(folder, root, language.id, &code, path_env).await
}

/// Ensure the environment for `language` when running `code` from `folder`.
/// Inside `Books/<Title>` or `Courses/<Title>` the shared title environment is
/// always created; elsewhere an environment is created or updated only when
/// `code` imports external dependencies, keeping simple folders clean.
pub(crate) async fn ensure_code_env(
    folder: &Path,
    root: &Path,
    language: &str,
    code: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    if folder.parent() == Some(root) && folder.file_name().is_some_and(is_collection) {
        return Ok(());
    }
    if let Some(title) = title_folder(folder, root) {
        return ensure_title_env(&title, language, code, folder, path_env).await;
    }
    if detect_code_deps(language, code, folder).is_empty() {
        return Ok(());
    }
    let target = env_target_for(folder, root, language);
    // Respect a user's own Cargo project rather than creating a shadow `.orchid/envs/rust`.
    if language == "rust" && target.join("Cargo.toml").is_file() {
        return Ok(());
    }
    ensure_title_env(&target, language, code, folder, path_env).await
}

pub(crate) async fn ensure_title_env(
    title: &Path,
    language: &str,
    code: &str,
    folder: &Path,
    path_env: &OsStr,
) -> Result<(), String> {
    let _setup = SETUP.lock().await;
    check_env_path(title, language)?;
    let ready = has_folder_env(title, language);
    if language == "python" {
        if ready {
            return Ok(());
        }
        let version = wanted_python(title).unwrap_or_else(|| PYTHON_VERSION.into());
        return setup_python_locked(
            title,
            &version,
            &folder_requirements(title),
            path_env,
            false,
        )
        .await;
    }
    let detected = detect_code_deps(language, code, folder);
    if !matches!(language, "c" | "cpp" | "julia" | "rust" | "r") {
        return Ok(());
    }
    let existing = installed_packages(title, language).join("\n");
    let all = merge_requirements(&existing, &detected);
    if ready && all.trim() == existing.trim() {
        return Ok(());
    }
    // What Julia and R have, their installers leave alone.
    let packages = match language {
        "julia" | "r" => detected.join("\n"),
        _ => all,
    };
    let version = match language {
        "rust" => CargoManifest::read(&rust_project(title).join("Cargo.toml")).edition,
        "c" | "cpp" => {
            std::fs::read_to_string(env_dir(title, language).join("std.txt")).unwrap_or_default()
        }
        _ => String::new(),
    };
    setup_locked(title, language, &version, &packages, path_env).await
}

/// Folder holding Orchid's managed environment for `language` inside `folder`.
pub(crate) fn env_dir(folder: &Path, language: &str) -> PathBuf {
    env_root(folder).join(language)
}

/// Stored Python version inside `.orchid/envs/python/`.
const PYTHON_VERSION_FILE: &str = "python-version";

/// The Python version recorded for `folder`, as its file has it.
fn wanted_python(folder: &Path) -> Option<String> {
    std::fs::read_to_string(env_dir(folder, "python").join(PYTHON_VERSION_FILE))
        .or_else(|_| std::fs::read_to_string(folder.join(".python-version")))
        .ok()
}

/// Held while a folder's Python environment is made or filled, so two
/// runs (or a setup beside a run) don't install into it at once.
static SETUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Find the nearest Python environment inside this vault.
pub(crate) fn folder_python(file: &Path, root: &Path) -> Result<Option<PathBuf>, String> {
    let title = file.parent().and_then(|dir| title_folder(dir, root));
    let start = title.as_deref().or(file.parent()).unwrap_or(root);
    let root = title.as_deref().unwrap_or(root);
    for folder in start.ancestors().take_while(|p| p.starts_with(root)) {
        let managed = env_dir(folder, "python");
        let managed_python = venv_python(&managed);
        if managed_python.is_file() {
            return Ok(Some(managed_python));
        }
        let legacy = folder.join(".venv");
        let python = venv_python(&legacy);
        if python.is_file() {
            return Ok(Some(python));
        }
        let recorded = managed.join(REQUIREMENTS).is_file()
            || legacy.join(REQUIREMENTS).is_file()
            || folder.join("requirements.txt").is_file();
        let has_version =
            managed.join(PYTHON_VERSION_FILE).is_file() || folder.join(".python-version").is_file();
        if has_version && recorded {
            return Err(format!(
                "Set up the Python environment for ‘{}’ on this machine first.",
                folder.display()
            ));
        }
    }
    Ok(None)
}

/// `3.13` or `3.13.2`: a version `uv venv --python` takes.
fn valid_version(version: &str) -> bool {
    let mut parts = version.split('.');
    parts.next() == Some("3")
        && parts.next().is_some_and(|p| {
            !p.is_empty()
                && p.bytes().all(|c| c.is_ascii_digit())
                && parts.next().is_none_or(|patch| {
                    !patch.is_empty()
                        && patch.bytes().all(|c| c.is_ascii_digit())
                        && parts.next().is_none()
                })
        })
}

/// The major.minor of `folder`'s managed or `.venv` Python, if it has one.
fn folder_python_version(folder: &Path) -> Option<String> {
    let version = python_version(&env_dir(folder, "python"))
        .or_else(|| python_version(&folder.join(".venv")))?;
    let minor: Vec<&str> = version.split('.').take(2).collect();
    let minor = minor.join(".");
    valid_version(&minor).then_some(minor)
}

/// Every file with one of `exts` under `dir`, hidden folders (`.venv`,
/// `.git`, `.julia-env`, …) aside.
fn files_under(dir: &Path, exts: &[&str], out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            if !entry.file_name().to_string_lossy().starts_with('.') {
                files_under(&path, exts, out);
            }
        } else if kind.is_file()
            && path
                .extension()
                .is_some_and(|e| exts.iter().any(|x| e.eq_ignore_ascii_case(x)))
        {
            out.push(path);
        }
    }
}

fn is_notebook(path: &Path) -> bool {
    path.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("notebook"))
}

fn sources<'a>(files: &'a [PathBuf], language: &'a str) -> impl Iterator<Item = String> + 'a {
    files.iter().flat_map(move |file| {
        let Ok(text) = std::fs::read_to_string(file) else {
            return Vec::new();
        };
        if is_notebook(file) {
            crate::notebook::convert::code_cells(&text, language).collect()
        } else {
            vec![text]
        }
    })
}

/// Module names the files themselves provide: a sibling `game.py`, a
/// package folder holding `__init__.py`. Importing one needs no package.
fn local_modules(files: &[PathBuf]) -> HashSet<String> {
    let mut local: HashSet<String> = files
        .iter()
        .filter(|file| !is_notebook(file))
        .filter_map(|f| f.file_stem()?.to_str())
        .map(str::to_owned)
        .collect();
    for file in files {
        if let Some(dir) = file.parent()
            && dir.join("__init__.py").is_file()
            && let Some(name) = dir.file_name().and_then(|n| n.to_str())
        {
            local.insert(name.to_owned());
        }
    }
    local
}

/// Max entries retained in the Python import and module-probe caches.
const PY_CACHE_MAX: usize = 512;

type FileImportsEntry = (SystemTime, u64, Vec<Need>);
type ModProbeKey = (PathBuf, PathBuf, String);

/// Parsed Python imports per file path, keyed by `(modified, byte_len)`.
static FILE_IMPORTS: LazyLock<Mutex<HashMap<PathBuf, FileImportsEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

enum ModOrigin {
    Builtin,
    Path(PathBuf),
}

/// Verified Python modules keyed by `(python_bin, cwd, module_name)`.
static FOUND_PYTHON_MODS: LazyLock<Mutex<HashMap<ModProbeKey, ModOrigin>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Cached `imports("python", ...)` for a `.py` file, invalidated when its
/// `(modified, len)` changes.
fn python_file_imports(file: &Path) -> Vec<Need> {
    let stamp = std::fs::metadata(file)
        .ok()
        .and_then(|m| Some((m.modified().ok()?, m.len())));
    if let Some((mtime, len)) = stamp {
        let cache = FILE_IMPORTS.lock();
        if let Some((c_mtime, c_len, needs)) = cache.get(file)
            && *c_mtime == mtime
            && *c_len == len
        {
            return needs.clone();
        }
    }
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let parsed = imports("python", &text);
    if let Some((mtime, len)) = stamp {
        let mut cache = FILE_IMPORTS.lock();
        if cache.len() >= PY_CACHE_MAX {
            cache.clear();
        }
        cache.insert(file.to_path_buf(), (mtime, len, parsed.clone()));
    }
    parsed
}

/// What `files` import that isn't the standard library or one of
/// `local`'s own modules, by module name (pins kept).
fn external_needs(language: &str, files: &[PathBuf], local: &HashSet<String>) -> Vec<Need> {
    let mut needs: Vec<Need> = Vec::new();
    let mut push = |need: Need| {
        let top = top_level(&need.name);
        if (language == "python" && is_python_stdlib(top)) || local.contains(top) {
            return;
        }
        match needs.iter_mut().find(|n| n.name == need.name) {
            Some(have) => have.pin = have.pin.take().or(need.pin),
            None => needs.push(need),
        }
    };
    for file in files {
        if language == "python" && !is_notebook(file) {
            for need in python_file_imports(file) {
                push(need);
            }
            continue;
        }
        let Ok(text) = std::fs::read_to_string(file) else {
            continue;
        };
        if is_notebook(file) {
            for code in crate::notebook::convert::code_cells(&text, language) {
                for need in imports(language, &code) {
                    push(need);
                }
            }
        } else {
            for need in imports(language, &text) {
                push(need);
            }
        }
    }
    needs
}

/// External libraries detected from `#include <...>` lines in C/C++ `files`.
fn detected_c_libraries(language: &str, files: &[PathBuf]) -> Vec<String> {
    let mut libs: Vec<String> = Vec::new();
    for code in sources(files, language) {
        for lib in c_libraries(&code) {
            if !libs.contains(&lib) {
                libs.push(lib);
            }
        }
    }
    libs
}

/// The packages the `language` files under `folder` import that aren't
/// the standard library or the folder's own modules, one per entry
/// (pip specs for Python): what setting up `folder`'s environment should
/// install without being asked (`pygame` for the Alien Invasion project,
/// `DataFrames` for a Julia folder, `rand` for a Rust folder).
fn detected_packages(folder: &Path, language: &str) -> Vec<String> {
    let Some(env) = languages::environment(language) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    let extensions = [env.sources, env.headers, &["notebook"]].concat();
    files_under(folder, &extensions, &mut files);
    files.sort();
    if matches!(language, "c" | "cpp") {
        return detected_c_libraries(language, &files);
    }
    let local = local_modules(&files);
    let needs = external_needs(language, &files, &local);
    let mut specs: Vec<String> = needs
        .iter()
        .map(|n| {
            if language == "python" {
                pip_spec(n)
            } else {
                n.name.clone()
            }
        })
        .collect();
    specs.dedup();
    specs
}

/// Where a folder environment keeps its package list: inside its hidden
/// environment folder, never as a loose file in the vault.
const REQUIREMENTS: &str = "orchid-requirements.txt";

/// `folder`'s Python requirements as recorded: in `.orchid/envs/python`,
/// `.venv`, or a legacy `requirements.txt` in the folder.
fn folder_requirements(folder: &Path) -> String {
    let managed =
        std::fs::read_to_string(env_dir(folder, "python").join(REQUIREMENTS)).unwrap_or_default();
    let hidden =
        std::fs::read_to_string(folder.join(".venv").join(REQUIREMENTS)).unwrap_or_default();
    let legacy = std::fs::read_to_string(folder.join("requirements.txt")).unwrap_or_default();
    format!("{managed}\n{hidden}\n{legacy}")
}

/// The packages a Julia `Project.toml` depends on (its `[deps]` keys).
fn toml_deps(text: &str) -> Vec<String> {
    let mut deps = Vec::new();
    let mut in_deps = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_deps = line.trim_matches(['[', ']']).trim() == "deps";
        } else if in_deps && let Some((name, _)) = line.split_once('=') {
            deps.push(name.trim().to_owned());
        }
    }
    deps.sort();
    deps
}

/// The project a folder's Julia environment lives in: the folder itself
/// when it already is a Julia project, else `.orchid/envs/julia` (or a
/// legacy `.julia-env` if one exists).
pub(crate) fn julia_project(folder: &Path) -> PathBuf {
    if folder.join("Project.toml").is_file() {
        folder.to_path_buf()
    } else if env_dir(folder, "julia").join("Project.toml").is_file() {
        env_dir(folder, "julia")
    } else if folder.join(".julia-env/Project.toml").is_file() {
        folder.join(".julia-env")
    } else {
        env_dir(folder, "julia")
    }
}

/// The library folder for R: `.orchid/envs/r`, or a legacy `.Rlib` if present.
pub(crate) fn r_lib_dir(folder: &Path) -> PathBuf {
    let managed = env_dir(folder, "r");
    if managed.is_dir() {
        managed
    } else if folder.join(".Rlib").is_dir() {
        folder.join(".Rlib")
    } else {
        managed
    }
}

/// The project a folder's Rust environment lives in: the folder itself
/// when it already has `Cargo.toml`, else `.orchid/envs/rust`.
pub(crate) fn rust_project(folder: &Path) -> PathBuf {
    if folder.join("Cargo.toml").is_file() {
        folder.to_path_buf()
    } else {
        env_dir(folder, "rust")
    }
}

/// Nearest ancestor holding a Rust environment manifest: `folder/Cargo.toml`
/// if present, else the nearest ancestor's `.orchid/envs/rust/Cargo.toml`.
pub(crate) fn rust_env_manifest(folder: &Path) -> Option<PathBuf> {
    let direct = folder.join("Cargo.toml");
    if direct.is_file() {
        return Some(direct);
    }
    folder
        .ancestors()
        .map(|dir| env_dir(dir, "rust").join("Cargo.toml"))
        .find(|m| m.is_file())
}

/// Nearest ancestor holding a C or C++ environment under `.orchid/envs/<lang>`.
pub(crate) fn c_env_flags(folder: &Path, language: &str) -> Option<(Option<String>, Vec<String>)> {
    let dir = folder
        .ancestors()
        .map(|d| env_dir(d, language))
        .find(|d| d.join("std.txt").is_file() || d.join("flags.txt").is_file())?;
    let std = std::fs::read_to_string(dir.join("std.txt"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let flags = std::fs::read_to_string(dir.join("flags.txt"))
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect();
    Some((std, flags))
}

/// Whether `folder` currently has a configured environment for `language`.
fn has_folder_env(folder: &Path, language: &str) -> bool {
    match language {
        "python" => {
            venv_python(&env_dir(folder, "python")).is_file()
                || venv_python(&folder.join(".venv")).is_file()
        }
        "julia" => {
            env_dir(folder, "julia").join("Project.toml").is_file()
                || folder.join(".julia-env/Project.toml").is_file()
                || folder.join("Project.toml").is_file()
        }
        "r" => env_dir(folder, "r").is_dir() || folder.join(".Rlib").is_dir(),
        "rust" => {
            env_dir(folder, "rust").join("Cargo.toml").is_file()
                || folder.join("Cargo.toml").is_file()
        }
        "c" | "cpp" => {
            let dir = env_dir(folder, language);
            dir.join("std.txt").is_file() || dir.join("flags.txt").is_file()
        }
        _ => false,
    }
}

/// What `folder`'s `language` environment already has, as package lines.
fn installed_packages(folder: &Path, language: &str) -> Vec<String> {
    match language {
        "julia" => {
            let toml = std::fs::read_to_string(julia_project(folder).join("Project.toml"))
                .unwrap_or_default();
            toml_deps(&toml)
        }
        "r" => {
            let mut names: Vec<String> = std::fs::read_dir(r_lib_dir(folder))
                .map(|entries| {
                    entries
                        .flatten()
                        .filter(|e| e.path().is_dir())
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default();
            names.sort();
            names
        }
        "rust" => {
            let manifest = CargoManifest::read(&rust_project(folder).join("Cargo.toml"));
            let packages = manifest.deps.into_iter();
            packages
                .map(|d| if d.any_version { d.name } else { d.line })
                .collect()
        }
        "c" | "cpp" => std::fs::read_to_string(env_dir(folder, language).join("packages.txt"))
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => folder_requirements(folder)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_owned)
            .collect(),
    }
}

/// A folder environment's settings, for the setup dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct FolderEnv {
    /// Its version, edition or standard; empty for a language without one.
    pub version: String,
    /// Its packages, one per line, the `detected` ones worked in.
    pub packages: String,
    /// The packages its files import.
    pub detected: Vec<String>,
    /// Whether there is an environment already.
    pub configured: bool,
}

pub fn env_settings(folder: &Path, language: &str) -> FolderEnv {
    let version = match language {
        "julia" | "r" => String::new(),
        "rust" => CargoManifest::read(&rust_project(folder).join("Cargo.toml")).edition,
        "c" | "cpp" => std::fs::read_to_string(env_dir(folder, language).join("std.txt"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| c_standard(language).into()),
        _ => match wanted_python(folder).unwrap_or_default().trim() {
            "" => folder_python_version(folder).unwrap_or_else(|| PYTHON_VERSION.into()),
            version => version.into(),
        },
    };
    let detected = detected_packages(folder, language);
    let existing = installed_packages(folder, language);
    let packages = merge_requirements(&existing.join("\n"), &detected);
    let configured = has_folder_env(folder, language);
    FolderEnv {
        version,
        packages: packages.trim().to_owned(),
        detected,
        configured,
    }
}

/// The package name a requirements line installs (`Pillow>=10` → `pillow`).
fn requirement_name(line: &str) -> String {
    let name: String = line
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
        .collect();
    name.to_lowercase().replace(['_', '.'], "-")
}

/// `existing` requirements with `specs` added, one per line, a package
/// already there (by name) left as it is.
fn merge_requirements(existing: &str, specs: &[String]) -> String {
    let key = |line: &str| {
        if line.starts_with('-') {
            line.to_owned()
        } else {
            requirement_name(line)
        }
    };
    let mut lines: Vec<String> = existing
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect();
    let mut have: HashSet<String> = lines.iter().map(|l| key(l)).collect();
    for spec in specs {
        if have.insert(key(spec)) {
            lines.push(spec.clone());
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    }
}

/// Run `program` capturing its stdout, in `cwd`.
async fn capture(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    let out = tokio::process::Command::new(program)
        .args(args)
        .current_dir(cwd)
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| format!("{}: {e}", program.display()))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Which of `needs` `python` can't find (in `cwd`, as a run there would
/// find them). A python that won't answer counts every uncached need as
/// missing: the install then says why, in its own words.
async fn missing_needs(python: &Path, needs: &[Need], cwd: &Path, path_env: &OsStr) -> Vec<Need> {
    let mut to_check: Vec<Need> = Vec::new();
    {
        let mut cache = FOUND_PYTHON_MODS.lock();
        for need in needs {
            let key = (python.to_path_buf(), cwd.to_path_buf(), need.name.clone());
            let still_found = match cache.get(&key) {
                Some(ModOrigin::Builtin) => true,
                Some(ModOrigin::Path(p)) => {
                    if p.exists() {
                        true
                    } else {
                        cache.remove(&key);
                        false
                    }
                }
                None => false,
            };
            if !still_found {
                to_check.push(need.clone());
            }
        }
    }
    if to_check.is_empty() {
        return Vec::new();
    }
    let names: Vec<&str> = to_check.iter().map(|n| n.name.as_str()).collect();
    let mut args = vec![
        "-c",
        "import importlib.util, os, sys\n\
         for m in sys.argv[1:]:\n\
         \x20   try:\n\
         \x20       spec = importlib.util.find_spec(m)\n\
         \x20   except Exception:\n\
         \x20       spec = None\n\
         \x20   if spec is None:\n\
         \x20       print(f'MISS\\t{m}')\n\
         \x20       continue\n\
         \x20   origin = getattr(spec, 'origin', None)\n\
         \x20   if origin in ('built-in', 'frozen'):\n\
         \x20       loc = '<builtin>'\n\
         \x20   elif origin and origin != 'namespace':\n\
         \x20       loc = origin\n\
         \x20   else:\n\
         \x20       locs = list(getattr(spec, 'submodule_search_locations', None) or ())\n\
         \x20       loc = next((p for p in locs if os.path.exists(p)), '')\n\
         \x20   print(f'HAVE\\t{m}\\t{loc}')",
    ];
    args.extend(names);
    let printed = match capture(python, &args, cwd, path_env).await {
        Ok(printed) => printed,
        Err(_) => return to_check,
    };
    let mut lacking: HashSet<&str> = HashSet::new();
    {
        let mut cache = FOUND_PYTHON_MODS.lock();
        for line in printed.lines() {
            let line = line.trim_end_matches('\r');
            if let Some(name) = line.strip_prefix("MISS\t") {
                lacking.insert(name);
            } else if let Some(rest) = line.strip_prefix("HAVE\t") {
                let (name, loc) = rest.split_once('\t').unwrap_or((rest, ""));
                let origin = if loc == "<builtin>" {
                    Some(ModOrigin::Builtin)
                } else if !loc.is_empty() && Path::new(loc).exists() {
                    Some(ModOrigin::Path(PathBuf::from(loc)))
                } else {
                    None
                };
                if let Some(origin) = origin {
                    if cache.len() >= PY_CACHE_MAX {
                        cache.clear();
                    }
                    cache.insert(
                        (python.to_path_buf(), cwd.to_path_buf(), name.to_owned()),
                        origin,
                    );
                }
            }
        }
    }
    to_check
        .into_iter()
        .filter(|n| lacking.contains(n.name.as_str()))
        .collect()
}

/// `3.13` from `python --version`-shaped output, else None.
async fn python_minor(python: &Path, cwd: &Path, path_env: &OsStr) -> Option<String> {
    let printed = capture(
        python,
        &[
            "-c",
            "import sys; print(sys.version_info.major, sys.version_info.minor)",
        ],
        cwd,
        path_env,
    )
    .await
    .ok()?;
    let mut parts = printed.split_whitespace();
    let version = format!("{}.{}", parts.next()?, parts.next()?);
    valid_version(&version).then_some(version)
}

/// The folder whose Python environment `file` runs in: the nearest ancestor
/// (inside `root`) that has one, else the nearest asking for one, else
/// `file`'s own folder.
fn run_env_root(file: &Path, root: &Path) -> PathBuf {
    if let Some(title) = file.parent().and_then(|dir| title_folder(dir, root)) {
        return title;
    }
    for folder in file.ancestors().skip(1).take_while(|p| p.starts_with(root)) {
        let managed = env_dir(folder, "python");
        if venv_python(&managed).is_file()
            || venv_python(&folder.join(".venv")).is_file()
            || managed.join(PYTHON_VERSION_FILE).is_file()
            || managed.join(REQUIREMENTS).is_file()
            || folder.join(".python-version").is_file()
            || folder.join(".venv").join(REQUIREMENTS).is_file()
            || folder.join("requirements.txt").is_file()
        {
            return folder.to_path_buf();
        }
    }
    file.parent().unwrap_or(root).to_path_buf()
}

/// Make `file` runnable: the packages it (and the `.py` files beside it)
/// import that its Python lacks are installed first — into the nearest
/// folder environment, making it in `file`'s folder when there is none
/// and the file needs packages its Python hasn't got. A file that needs
/// nothing new is left exactly as it was (the system Python, no `.venv`).
/// `notify` hears what is happening, for the run's output panel.
pub async fn ensure_run_python(
    file: &Path,
    root: &Path,
    path_env: &OsStr,
    stop: &(dyn Fn() -> bool + Send + Sync),
    notify: &(dyn Fn(String) + Send + Sync),
) -> Result<(), String> {
    if !file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("py"))
    {
        return Ok(());
    }
    // A manim scene renders through its own programs, not this.
    if std::fs::read_to_string(file).is_ok_and(|code| crate::run::is_manim(&code)) {
        return Ok(());
    }
    let Some(folder) = file.parent() else {
        return Ok(());
    };
    if folder.parent() == Some(root) && folder.file_name().is_some_and(is_collection) {
        return Ok(());
    }
    let title = title_folder(folder, root);
    let mut files = Vec::new();
    if let Some(dir) = &title {
        ensure_title_env(dir, "python", "", folder, path_env).await?;
    } else {
        files_under(folder, &["py"], &mut files);
    }
    if !files.contains(&file.to_path_buf()) {
        files.push(file.to_path_buf());
    }
    files.sort();
    let mut local = local_modules(&files);
    // A module the environment's folder (above this one) provides at its
    // top level is the user's too, as a run from here can't import it
    // either way — leave it to the run's own error, don't pip-install it.
    let env_root = run_env_root(file, root);
    for dir in [folder, env_root.as_path()] {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("py"))
                && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            {
                local.insert(stem.to_owned());
            }
        }
    }
    let needs = external_needs("python", &files, &local);
    if needs.is_empty() {
        return Ok(());
    }
    let _setup = SETUP.lock().await;
    let legacy_env = env_root.join(".venv");
    let env = if venv_python(&legacy_env).is_file() {
        legacy_env
    } else {
        env_dir(&env_root, "python")
    };
    let env_python = venv_python(&env);
    let uv = find_program("uv", path_env);
    let (python, creating) = if env_python.is_file() {
        (env_python.clone(), false)
    } else {
        let system = find_program("python3", path_env)
            .or_else(|| find_program("python", path_env))
            .ok_or("Install Python 3 to run this file.")?;
        (system, true)
    };
    let missing = missing_needs(&python, &needs, folder, path_env).await;
    if missing.is_empty() || stop() {
        return Ok(());
    }
    let specs: Vec<String> = missing.iter().map(pip_spec).collect();
    let names: Vec<String> = missing
        .iter()
        .map(|n| pip_name(&n.name).into_owned())
        .collect();
    let shown = names.join(", ");
    // The record lives inside `.orchid/envs/python`; a loose `requirements.txt`
    // an older setup left in the folder is folded into it and removed.
    let requirements_file = env.join(REQUIREMENTS);
    let legacy = env_root.join("requirements.txt");
    let existing = folder_requirements(&env_root);
    if creating {
        let wanted = std::fs::read_to_string(env.join(PYTHON_VERSION_FILE))
            .or_else(|_| std::fs::read_to_string(env_root.join(".python-version")))
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| valid_version(v));
        let base = match (&wanted, &uv) {
            (Some(v), Some(_)) => PathBuf::from(v),
            _ => python.clone(),
        };
        let version = match wanted {
            Some(version) => version,
            None => python_minor(&python, folder, path_env)
                .await
                .unwrap_or_else(|| PYTHON_VERSION.into()),
        };
        let folder_name = env_root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        notify(format!(
            "Setting up the Python environment for ‘{folder_name}’ and installing {shown}…"
        ));
        make_venv(&env, &base, uv.as_deref(), path_env).await?;
        let mut install_specs: Vec<&str> = specs.iter().map(String::as_str).collect();
        install_specs.push("ipykernel");
        if let Err(e) = pip_install(
            &env_python,
            &install_specs,
            uv.as_deref(),
            false,
            path_env,
            stop,
        )
        .await
        {
            let _ = std::fs::remove_dir_all(&env);
            return Err(format!("Couldn't install {shown}: {e}"));
        }
        orchid_api::fs::write_whole(&requirements_file, merge_requirements(&existing, &specs))
            .map_err(|e| e.to_string())?;
        let _ = orchid_api::fs::write_whole(&env.join(PYTHON_VERSION_FILE), format!("{version}\n"));
    } else {
        notify(format!("Installing {shown}…"));
        pip_install(
            &env_python,
            &specs.iter().map(String::as_str).collect::<Vec<_>>(),
            uv.as_deref(),
            false,
            path_env,
            stop,
        )
        .await
        .map_err(|e| format!("Couldn't install {shown}: {e}"))?;
        orchid_api::fs::write_whole(&requirements_file, merge_requirements(&existing, &specs))
            .map_err(|e| e.to_string())?;
    }
    if title.is_none() {
        let _ = std::fs::remove_file(&legacy);
    }
    Ok(())
}

async fn setup_python_locked(
    folder: &Path,
    version: &str,
    requirements: &str,
    path_env: &OsStr,
    migrate: bool,
) -> Result<(), String> {
    let version = version.trim();
    if !valid_version(version) {
        return Err("Enter a Python version such as 3.13.".into());
    }
    let uv = find_program("uv", path_env).ok_or("Install uv to set up a Python environment.")?;
    let env = env_dir(folder, "python");
    let python = venv_python(&env);
    let version_file = env.join(PYTHON_VERSION_FILE);
    let requirements_file = env.join(REQUIREMENTS);
    let legacy_req = folder.join("requirements.txt");
    let path_arg = folder.to_string_lossy();
    let env_arg = env.to_string_lossy();
    let python_arg = python.to_string_lossy();
    for path in [&env, &version_file, &requirements_file, &legacy_req] {
        refuse_link(path)?;
    }

    let needs_venv = if python.is_file() {
        let installed = python_version(&env).unwrap_or_default();
        installed != version && !installed.starts_with(&format!("{version}."))
    } else {
        true
    };
    if needs_venv {
        FOUND_PYTHON_MODS.lock().retain(|k, _| k.0 != python);
        if let Some(parent) = env.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        command(
            &uv,
            &[
                "--directory",
                &path_arg,
                "venv",
                "--quiet",
                "--clear",
                "--python",
                version,
                &env_arg,
            ],
            path_env,
            &|| false,
        )
        .await?;
    }

    let trimmed = requirements.trim();
    let recorded = if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}\n")
    };
    let mut pending = tempfile::Builder::new()
        .prefix(".orchid-requirements-")
        .suffix(".txt")
        .tempfile_in(&env)
        .map_err(|e| e.to_string())?;
    pending
        .write_all(recorded.as_bytes())
        .map_err(|e| e.to_string())?;
    let requirements_arg = pending.path().to_string_lossy();
    let mut install = vec![
        "--directory",
        &path_arg,
        "pip",
        "install",
        "--quiet",
        "--link-mode",
        "hardlink",
        "--python",
        &python_arg,
        "ipykernel",
    ];
    if !trimmed.is_empty() {
        install.extend(["--requirement", &requirements_arg]);
    }
    command(&uv, &install, path_env, &|| false).await?;
    orchid_api::fs::write_whole(&requirements_file, recorded).map_err(|e| e.to_string())?;
    if migrate {
        let _ = std::fs::remove_file(&legacy_req);
    }
    orchid_api::fs::write_whole(&version_file, format!("{version}\n")).map_err(|e| e.to_string())
}

/// Package names from lines of text, comments aside: a name starts with
/// a letter or `_` and continues with letters, digits, `_` or `.`.
fn package_names(packages: &str) -> Vec<String> {
    packages
        .lines()
        .map(|l| {
            let code = l.split('#').next().unwrap_or("");
            code.trim()
        })
        .filter(|l| !l.is_empty())
        .filter_map(|l| {
            let name: String = l
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || "._".contains(*c))
                .collect();
            let starts = name
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
            starts.then_some(name)
        })
        .collect()
}

fn r_quoted(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// Use the folder's Julia project or create one in `.orchid/envs/julia`.
async fn setup_folder_julia(folder: &Path, packages: &str, path_env: &OsStr) -> Result<(), String> {
    let julia =
        find_program("julia", path_env).ok_or("Install Julia to set up a Julia environment.")?;
    let project = julia_project(folder);
    let toml = project.join("Project.toml");
    refuse_link(&toml)?;
    std::fs::create_dir_all(&project).map_err(|e| e.to_string())?;
    let names = package_names(packages);
    // Instantiating an empty project can write only Manifest.toml. Orchid
    // locates the project by Project.toml when running files below it.
    if names.is_empty() && !toml.exists() {
        std::fs::File::create_new(&toml).map_err(|e| e.to_string())?;
    }
    let code = if names.is_empty() {
        "using Pkg; Pkg.instantiate()".to_owned()
    } else {
        let list: Vec<String> = names.iter().map(|n| quoted(n)).collect();
        format!(
            "using Pkg; Pkg.add([{}]); Pkg.instantiate()",
            list.join(", ")
        )
    };
    // `--project=<dir>` in one argument: `--project <dir>` would take
    // <dir> as the script to run, the value being optional.
    let project_arg = format!("--project={}", project.display());
    command(&julia, &[&project_arg, "-e", &code], path_env, &|| false)
        .await
        .map_err(|e| format!("Couldn't set up the Julia environment: {e}"))
}

/// Set up `folder`'s R environment: `.orchid/envs/r` library with `packages`
/// installed into it (the ones already there left alone). No `.Rprofile` is
/// left in the folder; Orchid passes `R_LIBS` when running R files.
async fn setup_folder_r(folder: &Path, packages: &str, path_env: &OsStr) -> Result<(), String> {
    let rscript =
        find_program("Rscript", path_env).ok_or("Install R to set up an R environment.")?;
    let lib = r_lib_dir(folder);
    refuse_link(&lib)?;
    std::fs::create_dir_all(&lib).map_err(|e| e.to_string())?;
    let names = package_names(packages);
    if names.is_empty() {
        return Ok(());
    }
    let pkgs: Vec<String> = names.iter().map(|n| r_quoted(n)).collect();
    let code = format!(
        "lib <- {}; have <- rownames(installed.packages(lib.loc = lib)); \
         missing <- setdiff(c({}), have); \
         if (length(missing)) install.packages(missing, lib = lib, \
         repos = \"https://cloud.r-project.org\")",
        r_quoted(&lib.to_string_lossy()),
        pkgs.join(", ")
    );
    command(&rscript, &["-e", &code], path_env, &|| false)
        .await
        .map_err(|e| format!("Couldn't set up the R environment: {e}"))
}

fn valid_rust_edition(edition: &str) -> bool {
    matches!(edition, "2015" | "2018" | "2021" | "2024")
}

fn strip_comment(line: &str) -> &str {
    let head = line.split('#').next().unwrap_or("");
    head.trim()
}

/// Normalize one crate line into a valid Cargo `[dependencies]` entry.
fn cargo_dep_line(raw: &str) -> Option<String> {
    let code = strip_comment(raw);
    if code.is_empty() {
        return None;
    }
    if code.contains('=') && !code.contains("==") {
        return Some(code.to_owned());
    }
    let (name, ver) = if let Some((n, v)) = code.split_once("==") {
        (n.trim(), Some(v.trim()))
    } else if let Some((n, v)) = code.split_once('@') {
        (n.trim(), Some(v.trim()))
    } else {
        let mut parts = code.split_whitespace();
        (parts.next()?, parts.next())
    };
    let valid_name = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !valid_name {
        return None;
    }
    let ver = ver.map(|v| v.trim_matches(['"', '\''])).unwrap_or("*");
    Some(format!("{name} = {}", quoted(ver)))
}

/// Set up `folder`'s Rust environment inside `.orchid/envs/rust`: writes
/// `Cargo.toml` with the chosen edition and crates, and fetches dependencies
/// via `cargo fetch` so no `target/` directory lands in the vault.
async fn setup_folder_rust(
    folder: &Path,
    edition: &str,
    crates: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    let edition = edition.trim();
    let edition = if edition.is_empty() {
        RUST_EDITION
    } else {
        edition
    };
    if !valid_rust_edition(edition) {
        return Err("Enter a Rust edition: 2015, 2018, 2021, or 2024.".into());
    }
    let cargo = find_program("cargo", path_env)
        .ok_or("Install Rust (cargo) to set up a Rust environment.")?;
    let project = env_dir(folder, "rust");
    let manifest = project.join("Cargo.toml");
    refuse_link(&manifest)?;
    std::fs::create_dir_all(&project).map_err(|e| e.to_string())?;
    let deps: Vec<String> = crates.lines().filter_map(cargo_dep_line).collect();
    let toml = crate_manifest(
        "orchid-env",
        edition,
        "[lib]\npath = \"lib.rs\"",
        deps.iter().map(String::as_str),
    );
    orchid_api::fs::write_whole(&project.join("lib.rs"), "").map_err(|e| e.to_string())?;
    orchid_api::fs::write_whole(&manifest, toml).map_err(|e| e.to_string())?;
    if !deps.is_empty() {
        let manifest_arg = manifest.to_string_lossy();
        command(
            &cargo,
            &["fetch", "--quiet", "--manifest-path", &manifest_arg],
            path_env,
            &|| false,
        )
        .await
        .map_err(|e| format!("Couldn't fetch Rust crates: {e}"))?;
    }
    Ok(())
}

/// The standard a new C or C++ environment gets.
fn c_standard(language: &str) -> &'static str {
    if language == "cpp" {
        CPP_STANDARD
    } else {
        C_STANDARD
    }
}

fn valid_c_std(language: &str, std: &str) -> bool {
    if std.is_empty() || !std.chars().all(|c| c.is_ascii_alphanumeric() || c == '+') {
        return false;
    }
    if language == "cpp" {
        std.starts_with("c++") || std.starts_with("gnu++")
    } else {
        (std.starts_with('c') && !std.starts_with("c++"))
            || (std.starts_with("gnu") && !std.starts_with("gnu++"))
    }
}

/// Set up `folder`'s C or C++ environment inside `.orchid/envs/c` or
/// `.orchid/envs/cpp`: validates the standard, resolves `pkg-config` libraries
/// once into `flags.txt`, and stores `std.txt` and `packages.txt`.
async fn setup_folder_c(
    folder: &Path,
    language: &str,
    std: &str,
    packages: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    let std = std.trim();
    let std = if std.is_empty() {
        c_standard(language)
    } else {
        std
    };
    if !valid_c_std(language, std) {
        return Err(if language == "cpp" {
            "Enter a C++ standard such as c++20 or c++23.".into()
        } else {
            "Enter a C standard such as c17 or c23.".into()
        });
    }
    let has_compiler = if language == "cpp" {
        find_program("clang++", path_env)
            .or_else(|| find_program("c++", path_env))
            .is_some()
    } else {
        find_program("clang", path_env)
            .or_else(|| find_program("cc", path_env))
            .is_some()
    };
    if !has_compiler {
        return Err(if language == "cpp" {
            "Install a C++ compiler (clang++ or c++) to set up a C++ environment.".into()
        } else {
            "Install a C compiler (clang or cc) to set up a C environment.".into()
        });
    }
    let dir = env_dir(folder, language);
    refuse_link(&dir)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let pkg_config = find_program("pkg-config", path_env);
    let mut raw_lines: Vec<String> = Vec::new();
    let mut resolved: Vec<String> = Vec::new();
    for line in packages.lines() {
        let entry = strip_comment(line);
        if entry.is_empty() {
            continue;
        }
        raw_lines.push(entry.to_owned());
        if entry.starts_with('-') {
            resolved.extend(entry.split_whitespace().map(str::to_owned));
        } else if let Some(pc) = &pkg_config
            && let Ok(out) = capture(pc, &["--cflags", "--libs", entry], folder, path_env).await
        {
            resolved.extend(out.split_whitespace().map(str::to_owned));
        } else {
            resolved.push(format!("-l{entry}"));
        }
    }
    orchid_api::fs::write_whole(&dir.join("std.txt"), format!("{std}\n"))
        .map_err(|e| e.to_string())?;
    let pkg_text = if raw_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", raw_lines.join("\n"))
    };
    orchid_api::fs::write_whole(&dir.join("packages.txt"), pkg_text).map_err(|e| e.to_string())?;
    let flag_text = if resolved.is_empty() {
        String::new()
    } else {
        format!("{}\n", resolved.join("\n"))
    };
    orchid_api::fs::write_whole(&dir.join("flags.txt"), flag_text).map_err(|e| e.to_string())
}

/// Set up `folder`'s environment for `language` (`python`, `julia`, `r`,
/// `rust`, `c`, or `cpp`) under `.orchid/envs/<language>`.
pub async fn setup_folder_env(
    folder: &Path,
    language: &str,
    version: &str,
    packages: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    let _setup = SETUP.lock().await;
    check_env_path(folder, language)?;
    setup_locked(folder, language, version, packages, path_env).await
}

/// `setup_folder_env`, with `SETUP` held and the path checked.
async fn setup_locked(
    folder: &Path,
    language: &str,
    version: &str,
    packages: &str,
    path_env: &OsStr,
) -> Result<(), String> {
    match language {
        "julia" => setup_folder_julia(folder, packages, path_env).await,
        "r" => setup_folder_r(folder, packages, path_env).await,
        "rust" => setup_folder_rust(folder, version, packages, path_env).await,
        "c" | "cpp" => setup_folder_c(folder, language, version, packages, path_env).await,
        _ => setup_python_locked(folder, version, packages, path_env, true).await,
    }
}

/// An environment is never written through a link: it could lead anywhere.
fn refuse_link(path: &Path) -> Result<(), String> {
    if path.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
        return Err(format!("‘{}’ is a symbolic link.", path.display()));
    }
    Ok(())
}

fn check_env_path(folder: &Path, language: &str) -> Result<(), String> {
    if languages::environment(language).is_none() {
        return Err(format!("Unknown environment language: {language}"));
    }
    for path in [
        folder.join(".orchid"),
        env_root(folder),
        env_dir(folder, language),
    ] {
        refuse_link(&path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `tmp/vault/<sub>`, made.
    fn vault_dir(tmp: &tempfile::TempDir, sub: &str) -> PathBuf {
        let dir = tmp.path().join("vault").join(sub);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A script `name` holding `code` in `folder`.
    fn script(folder: &Path, name: &str, code: &str) -> PathBuf {
        let source = folder.join(name);
        std::fs::write(&source, code).unwrap();
        source
    }

    /// A `.venv` in `folder` whose Python is an empty file: enough for
    /// `folder_python` to find.
    fn fake_venv(folder: &Path) -> PathBuf {
        let python = venv_python(&folder.join(".venv"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        python
    }

    #[test]
    fn title_scope_stops_at_the_first_folder_below_the_collection() {
        let tmp = tempfile::tempdir().unwrap();
        let root = vault_dir(&tmp, "");
        fake_venv(&root);
        for (index, name) in ["Books", "Courses", "books"].iter().enumerate() {
            let collection = root.join(name);
            assert_eq!(title_folder(&collection, &root), None);
            let title = collection.join(format!("Title {index}"));
            let chapter = title.join("Week 1/Exercises");
            let source = chapter.join("main.py");
            assert_eq!(run_env_root(&source, &root), title);
            assert_eq!(folder_python(&source, &root).unwrap(), None);
            let python = fake_venv(&title);
            assert_eq!(folder_python(&source, &root).unwrap(), Some(python));
            assert_eq!(
                folder_python(&collection.join("Other/main.py"), &root).unwrap(),
                None
            );
        }
        assert_eq!(title_folder(&root.join("Notes/Books/A"), &root), None);
    }

    #[tokio::test]
    async fn plain_folder_skips_env_when_no_deps_and_reuses_ancestor_env() {
        let tmp = tempfile::tempdir().unwrap();
        let root = vault_dir(&tmp, "");
        let daily = vault_dir(&tmp, "Daily notes");
        let simple = script(&daily, "hello.rs", "fn main() { println!(\"hi\"); }\n");
        let path = std::env::var_os("PATH").unwrap_or_default();
        ensure_file_env(&simple, &root, &path).await.unwrap();
        assert!(!daily.join(ENV_ROOT).exists());

        let nested = vault_dir(&tmp, "Projects/app/sub");
        let project = nested.parent().unwrap();
        std::fs::create_dir_all(env_dir(project, "rust")).unwrap();
        std::fs::write(env_dir(project, "rust").join("Cargo.toml"), "[package]\n").unwrap();
        assert_eq!(env_target_for(&nested, &root, "rust"), project);
        assert_eq!(env_target_for(&daily, &root, "rust"), daily);
    }

    #[tokio::test]
    #[ignore = "requires Julia, R, Rust, C and C++"]
    async fn title_scripts_create_only_the_language_being_run() {
        let tmp = tempfile::tempdir().unwrap();
        let root = vault_dir(&tmp, "");
        let folder = vault_dir(&tmp, "Courses/Example/Week 2");
        let title = folder.parent().unwrap();
        let path = std::env::var_os("PATH").unwrap();
        let runs = crate::run::Runs::new(&tmp.path().join("runs"), Some(path.clone()));
        for (i, (ext, language, code)) in [
            ("c", "c", "int main(void) { return 0; }"),
            ("cpp", "cpp", "int main() { return 0; }"),
            ("rs", "rust", "fn main() {}"),
            ("jl", "julia", "@assert endswith(Base.active_project(), \"Example/.orchid/envs/julia/Project.toml\")"),
            ("R", "r", "stopifnot(endsWith(.libPaths()[1], 'Example/.orchid/envs/r'))"),
        ].iter().enumerate() {
            let file = script(&folder, &format!("main.{ext}"), code);
            ensure_file_env(&file, &root, &path).await.unwrap();
            assert!(has_folder_env(title, language));
            assert_eq!(std::fs::read_dir(title.join(ENV_ROOT)).unwrap().count(), i+1);
            assert_eq!(runs.run_vault_file(i as u32, &file, &root, &|o| eprintln!("{o:?}")).unwrap().code, Some(0));
            assert!(!folder.join(ENV_ROOT).exists());
        }
    }

    #[test]
    fn folder_python_inherits_and_stops_at_the_closest_configuration() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = vault_dir(&tmp, "");
        let project = vault_dir(&tmp, "book/project");
        let book = project.parent().unwrap().to_path_buf();
        fake_venv(tmp.path());
        let note = project.join("example.md");
        assert_eq!(folder_python(&note, &vault).unwrap(), None);
        let python = fake_venv(&book);
        assert_eq!(folder_python(&note, &vault).unwrap(), Some(python));
        std::fs::write(project.join(".python-version"), "3.13\n").unwrap();
        std::fs::write(project.join("requirements.txt"), "").unwrap();
        assert!(folder_python(&note, &vault).is_err());
        let python = fake_venv(&project);
        assert_eq!(folder_python(&note, &vault).unwrap(), Some(python));
    }

    #[test]
    fn detected_packages_skip_the_standard_library_and_own_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let game = tmp.path().join("Alien invasion");
        std::fs::create_dir_all(&game).unwrap();
        std::fs::write(
            game.join("alien_invasion.py"),
            "import sys\nimport pygame\nfrom PIL import Image\nimport settings\n",
        )
        .unwrap();
        std::fs::write(game.join("settings.py"), "import math\n").unwrap();
        std::fs::write(
            game.join("ship.py"),
            "import pygame as pg\nimport numpy  # @1.26\n",
        )
        .unwrap();
        // In the throwaway .venv the setup made beside them: not a module.
        let venv_lib = game.join(".venv/lib/python3.13/site-packages");
        std::fs::create_dir_all(&venv_lib).unwrap();
        std::fs::write(venv_lib.join("hidden.py"), "import requests\n").unwrap();
        assert_eq!(
            detected_packages(&game, "python"),
            ["pygame", "pillow", "numpy==1.26.*"]
        );
    }

    #[test]
    fn managed_environments_share_metadata_without_moving_legacy_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path();
        let legacy = folder.join(".orchid-env/rust");
        std::fs::create_dir_all(&legacy).unwrap();
        assert_eq!(env_dir(folder, "rust"), legacy);
        std::fs::remove_dir_all(folder.join(".orchid-env")).unwrap();
        let current = folder.join(".orchid/envs/rust");
        assert_eq!(env_dir(folder, "rust"), current);
    }

    #[cfg(unix)]
    #[test]
    fn linked_metadata_cannot_redirect_an_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = vault_dir(&tmp, "Books/Example");
        let outside = tmp.path().join("envs/rust");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(tmp.path(), folder.join(".orchid")).unwrap();
        assert!(check_env_path(&folder, "rust").is_err());
        assert!(outside.is_dir());
    }

    #[test]
    fn setup_combines_chapter_cells_and_sources_by_language() {
        let tmp = tempfile::tempdir().unwrap();
        let title = vault_dir(&tmp, "Books/Stats");
        let chapter = title.join("Week 1");
        std::fs::create_dir_all(&chapter).unwrap();
        script(&chapter, "helpers.py", "import numpy\n");
        script(
            &chapter,
            "pandas.notebook",
            "import prose\n```py\nimport helpers, pandas, numpy\n```\n~~~cpp\n#include <fmt/core.h>\n~~~\n```rust\nuse rand::Rng;\n```\n",
        );
        assert_eq!(detected_packages(&title, "python"), ["numpy", "pandas"]);
        assert_eq!(detected_packages(&title, "cpp"), ["fmt"]);
        assert_eq!(detected_packages(&title, "rust"), ["rand"]);
        assert!(detected_packages(&title, "c").is_empty());
    }

    #[test]
    fn detected_julia_and_r_packages_skip_base_and_own_files() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = vault_dir(&tmp, "stats");
        script(
            &folder,
            "analysis.jl",
            "using DataFrames, CSV\nusing Base.Threads\nusing Helper\n",
        );
        script(&folder, "Helper.jl", "module Helper\nend\n");
        script(&folder, "plots.jl", "import Plots\n");
        script(
            &folder,
            "analysis.R",
            "library(ggplot2)\nlibrary(stats)\nx <- dplyr::filter(y)\n",
        );
        assert_eq!(
            detected_packages(&folder, "julia"),
            ["DataFrames", "CSV", "Plots"]
        );
        assert_eq!(detected_packages(&folder, "r"), ["ggplot2", "dplyr"]);
    }

    #[test]
    fn recorded_python_packages_live_in_the_venv() {
        let tmp = tempfile::tempdir().unwrap();
        let game = vault_dir(&tmp, "game");
        script(&game, "alien.py", "import pygame\n");
        let venv = env_dir(&game, "python");
        std::fs::create_dir_all(&venv).unwrap();
        std::fs::write(venv.join(REQUIREMENTS), "pygame\n").unwrap();
        let FolderEnv {
            version,
            packages,
            detected,
            configured,
        } = env_settings(&game, "python");
        assert_eq!(version, "3.13");
        assert_eq!(packages, "pygame");
        assert_eq!(detected, ["pygame"]);
        assert!(!configured);
    }

    #[test]
    fn detected_rust_c_and_cpp_packages_and_removal() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = vault_dir(&tmp, "native");
        script(
            &folder,
            "main.rs",
            "use std::io;\nuse rand::Rng;\nuse helper::foo;\n",
        );
        script(&folder, "helper.rs", "pub fn foo() {}\n");
        script(
            &folder,
            "prog.c",
            "#include <stdio.h>\n#include <sqlite3.h>\n#include <pthread.h>\n",
        );
        script(
            &folder,
            "app.cpp",
            "#include <iostream>\n#include <Eigen/Dense>\n#include <fmt/core.h>\n",
        );
        assert_eq!(detected_packages(&folder, "rust"), ["rand"]);
        assert_eq!(detected_packages(&folder, "c"), ["sqlite3", "-lpthread"]);
        assert_eq!(detected_packages(&folder, "cpp"), ["eigen3", "fmt"]);

        let rust = env_settings(&folder, "rust");
        assert_eq!(rust.version, "2024");
        assert_eq!(rust.packages, "rand");
        assert!(!rust.configured);

        let c_dir = env_dir(&folder, "c");
        std::fs::create_dir_all(&c_dir).unwrap();
        std::fs::write(c_dir.join("std.txt"), "c23\n").unwrap();
        std::fs::write(c_dir.join("packages.txt"), "-lm\n").unwrap();
        std::fs::write(c_dir.join("flags.txt"), "-lm\n").unwrap();
        let c = env_settings(&folder, "c");
        assert_eq!(c.version, "c23");
        assert!(c.packages.contains("-lm") && c.packages.contains("sqlite3"));
        assert!(c.configured);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_standard_library_script_gets_no_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = vault_dir(&tmp, "");
        let code = "import sys, json\nprint(sys.version_info.major)\n";
        let source = script(&vault, "plain.py", code);
        ensure_run_python(
            &source,
            &vault,
            &std::env::var_os("PATH").unwrap_or_default(),
            &|| false,
            &|_| {},
        )
        .await
        .unwrap();
        assert!(!vault.join(".venv").exists());
        assert!(!vault.join("requirements.txt").exists());
    }

    /// Needs the network (and uv or a Python with pip): a script importing
    /// a package its Python lacks gets an environment with it installed.
    /// Run with `cargo test --lib folder_env::tests::missing_packages_install --
    /// --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires uv and Python packages"]
    async fn missing_packages_install_into_the_scripts_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let game = vault_dir(&tmp, "game");
        let vault = game.parent().unwrap().to_path_buf();
        let code = "import pytest\nassert pytest.__version__ == '9.2.0'\n";
        let source = script(&game, "alien.py", code);
        script(&game, "requirements.txt", "pytest==9.2.0\n");
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        ensure_run_python(&source, &vault, &path_env, &|| false, &|_| {})
            .await
            .unwrap();
        let env = env_dir(&game, "python");
        assert!(venv_python(&env).is_file());
        assert!(!game.join(".venv").exists());
        assert!(!game.join("requirements.txt").exists());
        let recorded = env.join(REQUIREMENTS);
        let requirements = std::fs::read_to_string(recorded).unwrap();
        assert!(requirements.contains("pytest"), "{requirements}");
        // And now the run itself finds it there.
        let runs = crate::run::Runs::new(&tmp.path().join("runs"), Some(path_env));
        assert_eq!(
            runs.run_vault_file(1, &source, &vault, &|_| {})
                .unwrap()
                .code,
            Some(0)
        );
    }

    #[tokio::test]
    #[ignore = "requires Julia"]
    async fn empty_julia_environment_is_discoverable() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = vault_dir(&tmp, "books");
        let path = std::env::var_os("PATH").unwrap();
        setup_folder_env(&folder, "julia", "", "", &path)
            .await
            .unwrap();
        assert!(has_folder_env(&folder, "julia"));
        assert!(env_dir(&folder, "julia").join("Project.toml").is_file());
        assert!(!folder.join("Project.toml").exists());
    }

    /// Needs Julia, Rscript and the network: each language's environment
    /// lands in its hidden folder with the package installed there.
    /// Run with `cargo test --lib folder_env::tests::julia_and_r_environments
    /// -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires Julia, Rscript and package downloads"]
    async fn julia_and_r_environments_install_into_hidden_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let path_env = std::env::var_os("PATH").unwrap_or_default();

        let julia_folder = vault_dir(&tmp, "julia-proj");
        setup_folder_env(&julia_folder, "julia", "", "Crayons\n", &path_env)
            .await
            .unwrap();
        let project = env_dir(&julia_folder, "julia").join("Project.toml");
        let toml = std::fs::read_to_string(project).unwrap();
        assert!(toml.contains("Crayons"), "{toml}");
        assert!(!julia_folder.join("Project.toml").exists());

        let r_folder = vault_dir(&tmp, "r-proj");
        setup_folder_env(&r_folder, "r", "", "crayon\n", &path_env)
            .await
            .unwrap();
        assert!(env_dir(&r_folder, "r").join("crayon").is_dir());
        assert!(!r_folder.join(".Rprofile").exists());
        assert!(!r_folder.join("requirements.txt").exists());
    }

    #[test]
    fn python_file_imports_caches_and_invalidates_on_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let file = script(tmp.path(), "cached_mod.py", "import alpha\n");
        let first = python_file_imports(&file);
        assert_eq!(
            first.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["alpha"]
        );
        let second = python_file_imports(&file);
        assert_eq!(second, first);

        // Editing changes byte length (and usually mtime), invalidating the cache entry.
        std::fs::write(&file, "import beta_pkg\nimport gamma_pkg\n").unwrap();
        let third = python_file_imports(&file);
        assert_eq!(
            third.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["beta_pkg", "gamma_pkg"]
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn missing_needs_caches_and_invalidates_when_local_module_is_removed() {
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        let Some(python) =
            find_program("python3", &path_env).or_else(|| find_program("python", &path_env))
        else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path();
        let mod_name = "local_cache_probe";
        let mod_file = script(cwd, &format!("{mod_name}.py"), "VALUE = 1\n");
        let needs = vec![Need {
            name: mod_name.into(),
            pin: None,
        }];
        assert!(
            missing_needs(&python, &needs, cwd, &path_env)
                .await
                .is_empty()
        );
        let key = (python.clone(), cwd.to_path_buf(), mod_name.to_owned());
        assert!(FOUND_PYTHON_MODS.lock().contains_key(&key));

        // Second lookup hits cache with the local module still present.
        assert!(
            missing_needs(&python, &needs, cwd, &path_env)
                .await
                .is_empty()
        );

        // Removing the backing file invalidates the cached hit.
        std::fs::remove_file(&mod_file).unwrap();
        let missing = missing_needs(&python, &needs, cwd, &path_env).await;
        assert_eq!(missing, needs);
        assert!(!FOUND_PYTHON_MODS.lock().contains_key(&key));
    }
}
