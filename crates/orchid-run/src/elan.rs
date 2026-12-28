//! Lean installed by elan: resolves the real toolchain prefix once per
//! settings/toolchain combination so Run file, the language server, export,
//! and In English bypass elan's shim overhead (and online "stable" checks).

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::SystemTime;

use parking_lot::Mutex;

/// Cache key: elan's `lean` shim, its settings file + mtime, and optional
/// explicit toolchain (from `$ELAN_TOOLCHAIN` or `lean-toolchain`).
#[derive(Hash, PartialEq, Eq)]
struct Key {
    lean_shim: PathBuf,
    settings: PathBuf,
    stamp: SystemTime,
    toolchain: Option<String>,
}

/// Cache key for `lake -d <root> env printenv`.
#[derive(Hash, PartialEq, Eq)]
struct LakeEnvKey {
    root: PathBuf,
    lake_bin: PathBuf,
    stamps: Vec<Option<(SystemTime, u64)>>,
}

type LakeEnvCache = HashMap<LakeEnvKey, Vec<(String, String)>>;

static KNOWN: LazyLock<Mutex<HashMap<Key, PathBuf>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static LAKE_ENVS: LazyLock<Mutex<LakeEnvCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Cached Lean/Lake environment variables from `lake -d <root> env printenv`,
/// invalidated whenever the project's lakefile, manifest, or toolchain changes.
/// Lets Run file, export, and `in-english` spawn `lean`/`leanc`/`in-english`
/// directly without paying `lake env` startup (~75–350 ms) every time.
pub(crate) fn lake_env(
    root: &Path,
    lake_bin: &Path,
    path: &OsStr,
) -> Option<Vec<(String, String)>> {
    let stamps: Vec<Option<(SystemTime, u64)>> = [
        "lakefile.toml",
        "lakefile.lean",
        "lake-manifest.json",
        "lean-toolchain",
    ]
    .iter()
    .map(|name| {
        let md = std::fs::metadata(root.join(name)).ok()?;
        Some((md.modified().ok()?, md.len()))
    })
    .collect();
    let key = LakeEnvKey {
        root: root.to_path_buf(),
        lake_bin: lake_bin.to_path_buf(),
        stamps,
    };
    if let Some(cached) = LAKE_ENVS.lock().get(&key).cloned() {
        return Some(cached);
    }
    let out = Command::new(lake_bin)
        .args(["-d", &root.to_string_lossy(), "env", "printenv"])
        .current_dir(root)
        .env("PATH", path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let env: Vec<(String, String)> = text
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(k, _)| {
            k.starts_with("LEAN")
                || k.starts_with("LAKE")
                || matches!(
                    *k,
                    "ELAN_TOOLCHAIN" | "DYLD_LIBRARY_PATH" | "LD_LIBRARY_PATH" | "PATH"
                )
        })
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    if !env.iter().any(|(k, _)| k == "LEAN_PATH") {
        return None;
    }
    let mut cache = LAKE_ENVS.lock();
    if cache.len() >= 32 {
        cache.clear();
    }
    cache.insert(key, env.clone());
    Some(env)
}

/// The nearest `lean-toolchain` file above `folder`, trimmed, if non-empty.
pub(crate) fn lean_toolchain(folder: &Path) -> Option<String> {
    crate::format::find_up(folder, &["lean-toolchain"])
        .and_then(|f| std::fs::read_to_string(f).ok())
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
}

/// The toolchain prefix (`$LEAN_SYSROOT`) that elan's `program` (`lean`,
/// `lake`, `leanc`…) would select in `folder`. Returns `None` if `program` is
/// not an elan shim or if an elan directory override applies.
pub(crate) fn direct_prefix(program: &Path, folder: &Path, path: &OsStr) -> Option<PathBuf> {
    if !program.with_file_name("elan").is_file() {
        return None;
    }
    let toolchain = std::env::var("ELAN_TOOLCHAIN")
        .ok()
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .or_else(|| lean_toolchain(folder));
    let settings = settings_file(
        program,
        std::env::var_os("ELAN_HOME").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    )?;
    let text = std::fs::read_to_string(&settings).ok()?;
    if toolchain.is_none() && has_overrides(&text) {
        return None;
    }
    let lean_shim = program.with_file_name("lean");
    if !lean_shim.is_file() {
        return None;
    }
    resolve_prefix(lean_shim, settings, toolchain, path)
}

/// The real toolchain binary (`lean`, `lake`, `leanc`…) that elan's `program`
/// shim would exec in `folder`.
pub(crate) fn direct_tool(program: &Path, folder: &Path, path: &OsStr) -> Option<PathBuf> {
    let name = program.file_name()?;
    let bin = direct_prefix(program, folder, path)?.join("bin").join(name);
    bin.is_file().then_some(bin)
}

/// The `lean` that elan's `program` would start in `folder`.
pub(crate) fn direct_lean(program: &Path, folder: &Path, path: &OsStr) -> Option<PathBuf> {
    direct_tool(program, folder, path)
}

/// Resolves and caches the toolchain prefix via `lean --print-prefix`.
/// elan checks online for "stable" on every start (≈0.5 s), so asking once
/// per `(settings mtime, toolchain)` avoids repeating that cost.
fn resolve_prefix(
    lean_shim: PathBuf,
    settings: PathBuf,
    toolchain: Option<String>,
    path: &OsStr,
) -> Option<PathBuf> {
    let stamp = settings.metadata().ok()?.modified().ok()?;
    let key = Key {
        lean_shim: lean_shim.clone(),
        settings: settings.clone(),
        stamp,
        toolchain: toolchain.clone(),
    };
    if let Some(prefix) = KNOWN.lock().get(&key).cloned()
        && prefix.join("bin/lean").is_file()
    {
        return Some(prefix);
    }
    let mut cmd = Command::new(&lean_shim);
    cmd.arg("--print-prefix")
        .current_dir(settings.parent()?)
        .env("PATH", path)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    if let Some(tc) = &toolchain {
        cmd.env("ELAN_TOOLCHAIN", tc);
    }
    let out = cmd.output().ok()?;
    let prefix = PathBuf::from(String::from_utf8(out.stdout).ok()?.trim());
    if !out.status.success() || !prefix.join("bin/lean").is_file() {
        return None;
    }
    let mut known = KNOWN.lock();
    if known.len() >= 32 {
        known.clear();
    }
    known.insert(key, prefix.clone());
    Some(prefix)
}

/// elan's settings: in `$ELAN_HOME`, else in the folder its own installer
/// puts `bin/lean` in, else (Homebrew's elan) in `~/.elan`.
fn settings_file(
    program: &Path,
    elan_home: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(dir) = elan_home {
        return Some(dir.join("settings.toml"));
    }
    let beside = program.parent()?.parent()?.join("settings.toml");
    if beside.is_file() {
        return Some(beside);
    }
    Some(home?.join(".elan/settings.toml"))
}

/// Whether elan's `settings` (its TOML) set a toolchain for some folder.
fn has_overrides(settings: &str) -> bool {
    let mut lines = settings.lines().map(str::trim);
    lines.any(|l| l == "[overrides]")
        && lines
            .take_while(|l| !l.starts_with('['))
            .any(|l| !l.is_empty() && !l.starts_with('#'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_are_found_for_either_install() {
        let dir = tempfile::tempdir().unwrap();
        let own = dir.path().join("own");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(own.join("settings.toml"), "").unwrap();
        let home = Some(dir.path().join("home"));
        let brew = dir.path().join("homebrew/bin/lean");
        let in_home = dir.path().join("home/.elan/settings.toml");

        let own_lean = own.join("bin/lean");
        assert_eq!(
            settings_file(&own_lean, None, home.clone()),
            Some(own.join("settings.toml"))
        );
        assert_eq!(settings_file(&brew, None, home.clone()), Some(in_home));
        assert_eq!(
            settings_file(&brew, Some("/e".into()), home),
            Some("/e/settings.toml".into())
        );
    }

    #[test]
    fn lean_toolchain_is_found_upwards_and_trimmed() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a/b");
        std::fs::create_dir_all(&nested).unwrap();
        assert_eq!(lean_toolchain(&nested), None);
        std::fs::write(
            dir.path().join("lean-toolchain"),
            "  leanprover/lean4:v4.37.1 \n",
        )
        .unwrap();
        assert_eq!(
            lean_toolchain(&nested).as_deref(),
            Some("leanprover/lean4:v4.37.1")
        );
        std::fs::write(nested.join("lean-toolchain"), "   \n").unwrap();
        assert_eq!(lean_toolchain(&nested), None);
    }

    #[test]
    fn overrides_are_found_in_settings() {
        assert!(!has_overrides(
            "default_toolchain = \"stable\"\n\n[overrides]\n"
        ));
        assert!(!has_overrides("[overrides]\n# none\n\n[other]\nx = 1\n"));
        assert!(has_overrides(
            "default_toolchain = \"stable\"\n[overrides]\n\"/p\" = \"leanprover/lean4:v4.9.0\"\n"
        ));
        assert!(!has_overrides("default_toolchain = \"stable\"\n"));
    }
}
