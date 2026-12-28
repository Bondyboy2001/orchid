//! Where a formatter's style is written: the config files from a folder up.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use parking_lot::Mutex;

use super::Inner;

/// The files a formatter takes its style from, in a folder or one above it.
const CONFIGS: &[&str] = &[
    "ruff.toml",
    ".ruff.toml",
    "pyproject.toml",
    "air.toml",
    ".air.toml",
    ".clang-format",
    "_clang-format",
    "rustfmt.toml",
    ".rustfmt.toml",
    "Cargo.toml",
    "deno.json",
    "deno.jsonc",
    ".editorconfig",
];

/// What was read from each path, kept until the path changes.
pub(super) type ByMtime<T> = Mutex<HashMap<PathBuf, (SystemTime, T)>>;

/// `read`'s answer for `path`, from `cache` while the path is unchanged.
/// A cache grown to `cap` paths starts over.
fn by_mtime<T: Clone>(
    cache: &ByMtime<T>,
    cap: usize,
    path: &Path,
    read: impl FnOnce() -> Option<T>,
) -> Option<T> {
    let mtime = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    if let Some(mtime) = mtime
        && let Some((cached, value)) = cache.lock().get(path)
        && *cached == mtime
    {
        return Some(value.clone());
    }
    let value = read()?;
    if let Some(mtime) = mtime {
        let mut cache = cache.lock();
        if cache.len() >= cap {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), (mtime, value.clone()));
    }
    Some(value)
}

#[derive(Clone)]
pub(super) struct CargoManifest {
    is_package: bool,
    is_workspace: bool,
    pkg_edition: Option<String>,
    pkg_edition_workspace: bool,
    ws_edition: Option<String>,
}

/// The first of `names` in `folder` or a folder above it.
pub(crate) fn find_up(folder: &Path, names: &[&str]) -> Option<PathBuf> {
    folder
        .ancestors()
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
}

fn read_table(path: &Path) -> Option<toml::Table> {
    std::fs::read_to_string(path).ok()?.parse().ok()
}

fn parse_cargo_manifest(table: toml::Table) -> CargoManifest {
    let package = table.get("package");
    let workspace = table.get("workspace");
    let edition = package.and_then(|p| p.get("edition"));
    CargoManifest {
        is_package: package.is_some(),
        is_workspace: workspace.is_some(),
        pkg_edition: edition.and_then(toml::Value::as_str).map(str::to_owned),
        pkg_edition_workspace: edition
            .and_then(|e| e.get("workspace"))
            .and_then(toml::Value::as_bool)
            == Some(true),
        ws_edition: workspace
            .and_then(|w| w.get("package")?.get("edition")?.as_str())
            .map(str::to_owned),
    }
}

/// The [`CONFIGS`] there are in `dir`.
fn find_configs(dir: &Path) -> Vec<PathBuf> {
    CONFIGS
        .iter()
        .map(|name| dir.join(name))
        .filter(|p| std::fs::metadata(p).is_ok())
        .collect()
}

impl Inner {
    pub(super) fn dir_configs(&self, dir: &Path) -> Vec<PathBuf> {
        by_mtime(&self.config_dirs, 256, dir, || Some(find_configs(dir))).unwrap_or_default()
    }

    fn pyproject_has_ruff(&self, path: &Path) -> bool {
        by_mtime(&self.pyproject_ruff, 128, path, || {
            Some(
                read_table(path)
                    .is_some_and(|t| t.get("tool").and_then(|v| v.get("ruff")).is_some()),
            )
        })
        .unwrap_or(false)
    }

    /// Cached check for whether `folder` or any ancestor has a Ruff config.
    pub(super) fn ruff_configured(&self, folder: &Path) -> bool {
        for dir in folder.ancestors() {
            for path in self.dir_configs(dir) {
                match path.file_name().and_then(OsStr::to_str) {
                    Some("ruff.toml" | ".ruff.toml") => return true,
                    Some("pyproject.toml") if self.pyproject_has_ruff(&path) => return true,
                    _ => {}
                }
            }
        }
        false
    }

    fn cargo_manifest(&self, path: &Path) -> Option<CargoManifest> {
        by_mtime(&self.cargo_manifests, 128, path, || {
            read_table(path).map(parse_cargo_manifest)
        })
    }

    /// Cached crate edition lookup for `folder`, reusing `config_dirs` and
    /// `cargo_manifests`.
    pub(super) fn cargo_edition(&self, folder: &Path) -> Option<String> {
        let manifest = folder.ancestors().find_map(|dir| {
            self.dir_configs(dir)
                .into_iter()
                .find(|p| p.file_name() == Some(OsStr::new("Cargo.toml")))
        })?;
        let info = self.cargo_manifest(&manifest)?;
        let workspace = |from: &Path| {
            from.ancestors().find_map(|dir| {
                let p = self
                    .dir_configs(dir)
                    .into_iter()
                    .find(|p| p.file_name() == Some(OsStr::new("Cargo.toml")))?;
                let ws = self.cargo_manifest(&p)?;
                ws.is_workspace.then_some(ws.ws_edition)?
            })
        };
        if !info.is_package {
            return info.ws_edition;
        }
        match info.pkg_edition {
            Some(e) => Some(e),
            None if info.pkg_edition_workspace => workspace(manifest.parent()?),
            None => Some("2015".into()),
        }
    }

    /// The settings of a `rustfmt.toml` / `.rustfmt.toml`.
    pub(super) fn rustfmt_settings(&self, path: &Path) -> toml::Table {
        by_mtime(&self.rustfmt_configs, 128, path, || read_table(path)).unwrap_or_default()
    }
}
