//! What Orchid reads and writes of a `Cargo.toml`: its edition and crates.

use std::path::Path;

use serde::Deserialize as _;
use toml::de::{DeTable, ValueDeserializer};

use crate::languages::RUST_EDITION;

pub(crate) struct CargoManifest {
    pub edition: String,
    /// `[dependencies]`, in the file's order.
    pub deps: Vec<Dependency>,
}

pub(crate) struct Dependency {
    pub name: String,
    /// The whole dependency, as a line of `[dependencies]`.
    pub line: String,
    /// Any version of it will do.
    pub any_version: bool,
    /// It's a folder on this machine, whose code can change under one version.
    pub local: bool,
}

impl Dependency {
    /// What code calls the crate.
    pub fn ident(&self) -> String {
        self.name.replace('-', "_")
    }
}

impl CargoManifest {
    /// The manifest at `path`; one with no crates if it can't be read.
    pub fn read(path: &Path) -> CargoManifest {
        Self::parse(&std::fs::read_to_string(path).unwrap_or_default())
    }

    fn parse(text: &str) -> CargoManifest {
        // Recoverable: a slip in one line of a hand-written manifest is
        // cargo's to report.
        let (manifest, _) = DeTable::parse_recoverable(text);
        let manifest = manifest.get_ref();
        let edition = manifest
            .get("package")
            .and_then(|p| p.get_ref().get("edition")?.get_ref().as_str())
            .unwrap_or(RUST_EDITION)
            .to_owned();
        let mut found: Vec<_> = manifest
            .get("dependencies")
            .and_then(|d| d.get_ref().as_table())
            .into_iter()
            .flatten()
            .collect();
        found.sort_by_key(|(name, _)| name.span().start);
        let deps = found.into_iter().filter_map(|(name, value)| {
            let is_table = value.get_ref().is_table();
            let written = text
                .get(value.span())
                .filter(|w| !w.contains('\n') && (!is_table || w.starts_with('{')));
            // `serde.version = "1"` and `[dependencies.serde]` go on one line.
            let value_text = match written {
                Some(written) => written.to_owned(),
                None => toml::Value::deserialize(ValueDeserializer::from(value.clone()))
                    .ok()?
                    .to_string(),
            };
            let name = name.get_ref().to_string();
            Some(Dependency {
                line: format!("{name} = {value_text}"),
                name,
                any_version: value.get_ref().as_str() == Some("*"),
                local: value.get_ref().get("path").is_some(),
            })
        });
        CargoManifest {
            edition,
            deps: deps.collect(),
        }
    }
}

/// The manifest of a crate of Orchid's own, outside any workspace, whose one
/// `target` (`[lib]` or `[[bin]]`) uses `deps`, lines of `[dependencies]`.
pub(crate) fn crate_manifest<'a>(
    name: &str,
    edition: &str,
    target: &str,
    deps: impl IntoIterator<Item = &'a str>,
) -> String {
    let mut text = format!(
        "[workspace]\n\n[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"{edition}\"\n\n{target}\n\n[dependencies]\n"
    );
    for dep in deps {
        text.push_str(dep);
        text.push('\n');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dependencies_are_read_however_they_are_written() {
        let manifest = CargoManifest::parse(
            r#"[package]
edition = '2021' # not the newest
[dependencies]
twox-hash = "*" # hashes
serde.version = "1"
helper = { path = '../helper' }
[dependencies.rand]
version = "0.9"
features = ["small_rng"]
[dev-dependencies]
tempfile = "3"
"#,
        );
        assert_eq!(manifest.edition, "2021");
        let lines: Vec<&str> = manifest.deps.iter().map(|d| d.line.as_str()).collect();
        assert_eq!(
            lines,
            [
                "twox-hash = \"*\"",
                "serde = { version = \"1\" }",
                "helper = { path = '../helper' }",
                "rand = { features = [\"small_rng\"], version = \"0.9\" }",
            ]
        );
        let idents: Vec<String> = manifest.deps.iter().map(Dependency::ident).collect();
        assert_eq!(idents, ["twox_hash", "serde", "helper", "rand"]);
        assert!(manifest.deps[0].any_version && !manifest.deps[1].any_version);
        assert!(manifest.deps[2].local && !manifest.deps[3].local);
    }

    #[test]
    fn a_missing_or_empty_manifest_has_the_default_edition() {
        let none = CargoManifest::read(Path::new("/nowhere/Cargo.toml"));
        assert_eq!(none.edition, RUST_EDITION);
        assert!(none.deps.is_empty());
        assert_eq!(CargoManifest::parse("[package]\n").edition, RUST_EDITION);
    }
}
