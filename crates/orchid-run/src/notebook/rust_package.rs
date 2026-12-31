//! `%%package name` cells: a whole Cargo package written in one Rust cell.
//! Its files are kept under Orchid's cache, its `Cargo.toml` is filled in,
//! its programs run under the cell, and other cells use its library.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use orchid_cells::syntax_tree;

use super::magic::{self, Magic};
use super::output::{Budget, CellOutput, CellStatus};
use super::packages::hyphenate_missing;
use super::rust_batch::{self, Program, RustcDiagnostic};
use super::{Out, session};
use crate::cargo_manifest::{CargoManifest, crate_manifest};
use crate::imports::{Need, imports, rust_modules};
use crate::languages::RUST_EDITION;
use crate::run::{OUTPUT_LIMIT, find_program};
use crate::tool_env::quoted;

/// The file whose age says when a note's packages were last built. No
/// package's name starts with a dot.
pub(super) const STAMP: &str = ".used";

/// The folder, beside a note's packages, with a copy of each library as it
/// built, tied to the copies of those it built with: what other cells use.
/// evcxr builds every crate it was ever told of for each cell, so none of
/// them may change.
const BUILT: &str = ".built";

/// One of a package's files, as its cell has it.
#[derive(Clone, Debug, PartialEq)]
struct Source {
    /// Within the package, with `/`s.
    path: String,
    text: String,
    /// The lines of the cell above its first.
    above: usize,
}

/// What one cell writes of a package.
#[derive(Clone, Debug)]
pub(super) struct PackageCell {
    name: String,
    code: String,
    files: Vec<Source>,
}

/// What code calls the crate of the package `name`.
fn ident(name: &str) -> String {
    name.replace('-', "_")
}

/// The path in a `-- src/lib.rs --` line, which starts that file.
pub(crate) fn file_line(line: &str) -> Option<&str> {
    let path = line.trim().strip_prefix("-- ")?.strip_suffix(" --")?.trim();
    (!path.is_empty() && !path.contains(char::is_whitespace)).then_some(path)
}

/// What is under the header of `code`, if it's a `%%package` cell.
pub(crate) fn package_body(code: &str) -> Option<&str> {
    match magic::parse(code, false)? {
        Magic::Package { body, .. } => Some(body),
        _ => None,
    }
}

fn valid_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Whether `code` has a `main` of its own (async ones too).
fn has_main(code: &str) -> bool {
    let Some(tree) = syntax_tree("rs", code) else {
        return false;
    };
    let root = tree.root_node();
    root.named_children(&mut root.walk()).any(|n| {
        n.kind() == "function_item"
            && n.child_by_field_name("name")
                .is_some_and(|n| &code[n.byte_range()] == "main")
    }) || root.has_error() && code.contains("fn main(")
}

/// Where a file written as `path` goes: `lib.rs` is `src/lib.rs`.
fn place(name: &str, path: &str) -> Result<String, String> {
    let path = path.strip_prefix("./").unwrap_or(path);
    let path = path
        .strip_prefix(name)
        .and_then(|p| p.strip_prefix('/'))
        .unwrap_or(path);
    let parts: Vec<&str> = path.split('/').collect();
    let inside = Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
        && parts.iter().all(|p| !p.is_empty() && !p.starts_with('.'));
    if !inside || parts[0] == "target" {
        return Err(format!("{path} isn't a file inside the package"));
    }
    let at_top = path == "build.rs"
        || !path.ends_with(".rs")
        || (parts.len() > 1 && matches!(parts[0], "src" | "tests" | "examples" | "benches"));
    Ok(if at_top {
        path.into()
    } else {
        format!("src/{path}")
    })
}

/// Whether the file at `path` is a program of its own.
fn is_program(path: &str) -> bool {
    path == "src/main.rs"
        || path.strip_prefix("src/bin/").is_some_and(|p| {
            !p.contains('/') || p.split_once('/').is_some_and(|(_, rest)| rest == "main.rs")
        })
}

/// The names of the packages `code`, a cell, writes to or none.
pub(super) fn name_of(code: &str) -> Option<&str> {
    match magic::parse(code, false)? {
        Magic::Package { args, .. } if valid_name(args) => Some(args),
        _ => None,
    }
}

impl PackageCell {
    /// Read `code`, a cell whose header has `args` and is followed by `body`.
    pub fn read(code: &str, args: &str, body: &str) -> Result<PackageCell, String> {
        if !valid_name(args) {
            return Err(
                "Name the package with letters, digits, - and _: %%package hello-package".into(),
            );
        }
        let above = code[..code.len() - body.len()].lines().count();
        let mut files: Vec<Source> = Vec::new();
        let mut path: Option<String> = None;
        let mut text = String::new();
        let mut start = above;
        let mut end = |path: Option<String>, text: String, above: usize| {
            let path = match path {
                Some(path) => path,
                // Only a remark above the first file.
                None if text
                    .lines()
                    .all(|l| l.trim().is_empty() || l.trim_start().starts_with("//")) =>
                {
                    return Ok(());
                }
                None if has_main(&text) => "src/main.rs".into(),
                None => "src/lib.rs".into(),
            };
            if files.iter().any(|f| f.path == path) {
                return Err(format!("{path} is in the cell twice"));
            }
            files.push(Source { path, text, above });
            Ok(())
        };
        for (i, line) in body.split_inclusive('\n').enumerate() {
            if let Some(next) = file_line(line) {
                end(path.take(), std::mem::take(&mut text), start)?;
                path = Some(place(args, next)?);
                start = above + i + 1;
            } else {
                text.push_str(line);
            }
        }
        end(path, text, start)?;
        if files.is_empty() {
            return Err("Write the package's code under its name".into());
        }
        Ok(PackageCell {
            name: args.into(),
            code: code.into(),
            files,
        })
    }

    /// The line (1-based) of the cell that line `line` of `path` is.
    fn line(&self, path: &str, line: usize) -> Option<usize> {
        let file = self.files.iter().find(|f| f.path == path)?;
        (line >= 1 && line <= file.text.lines().count().max(1)).then_some(file.above + line)
    }

    /// The same files of the same package: the cell as it was before an edit.
    fn same_files(&self, other: &PackageCell) -> bool {
        let paths = |c: &PackageCell| {
            c.files
                .iter()
                .map(|f| f.path.clone())
                .collect::<HashSet<_>>()
        };
        self.name == other.name && paths(self) == paths(other)
    }
}

/// A note's packages: the cells that wrote them, the latest last.
#[derive(Default)]
pub(super) struct Packages {
    cells: Vec<PackageCell>,
    /// The copy (in `BUILT`) of each library that builds as it is now.
    built: HashMap<String, String>,
}

/// A package as code may use it.
#[derive(Clone, Debug)]
pub(super) struct Used {
    pub name: String,
    built: Option<String>,
    library: bool,
}

/// A package to build: its files, and the others of the note it may use.
struct Package {
    name: String,
    files: BTreeMap<String, String>,
    others: Vec<String>,
}

impl Packages {
    /// `cell` runs: its files are the package's now.
    fn add(&mut self, cell: PackageCell) -> Package {
        // The same cell edited, or run again. One that has other files of the
        // package stays, so a later cell can add to it.
        self.cells
            .retain(|c| c.code != cell.code && !c.same_files(&cell));
        let name = cell.name.clone();
        self.built.remove(&name);
        self.cells.push(cell);
        let mut files = BTreeMap::new();
        for file in self
            .cells
            .iter()
            .filter(|c| c.name == name)
            .flat_map(|c| &c.files)
        {
            files.insert(file.path.clone(), file.text.clone());
        }
        let others = self
            .names()
            .filter(|n| *n != name)
            .map(String::from)
            .collect();
        Package {
            name,
            files,
            others,
        }
    }

    /// The cell that read `code` was deleted or changed, and `kept` are left.
    pub fn drop_cell(&mut self, code: &str, kept: &[String]) {
        if kept.iter().any(|k| k == code) {
            return;
        }
        if let Some(at) = self.cells.iter().position(|c| c.code == code) {
            self.cells.remove(at);
        } else if let Some(Magic::Package { args, body }) = magic::parse(code, false)
            && let Ok(cell) = PackageCell::read(code, args, body)
        {
            // Edited since it ran.
            self.cells
                .retain(|c| !c.same_files(&cell) || kept.contains(&c.code));
        }
    }

    fn names(&self) -> impl Iterator<Item = &str> {
        let mut seen = HashSet::new();
        self.cells
            .iter()
            .map(|c| c.name.as_str())
            .filter(move |n| seen.insert(*n))
    }

    /// What code calls each of the packages, and those `queued` cells write.
    pub fn idents(&self, queued: &[String]) -> Vec<String> {
        self.names()
            .chain(queued.iter().filter_map(|c| name_of(c)))
            .map(ident)
            .collect()
    }

    /// The packages `code` uses.
    pub fn used_by(&self, code: &str) -> Vec<Used> {
        self.names()
            .filter(|n| mentions(code, &ident(n)))
            .map(|n| Used {
                name: n.into(),
                built: self.built.get(n).cloned(),
                library: self
                    .cells
                    .iter()
                    .any(|c| c.name == n && c.files.iter().any(|f| f.path == "src/lib.rs")),
            })
            .collect()
    }
}

impl Used {
    /// Why other cells can't use it, if they can't.
    pub fn unusable(&self) -> Option<String> {
        let name = &self.name;
        if !self.library {
            Some(format!(
                "{name} is only a program. Give it a lib.rs for other cells to use."
            ))
        } else if self.built.is_none() {
            Some(format!(
                "{name} didn't build. Fix its cell and run it first."
            ))
        } else {
            None
        }
    }

    /// What tells evcxr where it is.
    pub fn dep(&self, root: &Path) -> String {
        format!(
            ":dep {} = {{ path = {} }}",
            self.name,
            quoted(
                &root
                    .join(BUILT)
                    .join(self.built.as_deref().unwrap_or(&self.name))
                    .to_string_lossy()
            )
        )
    }
}

/// Whether `code` names the crate `ident` in a path or a `use`.
pub(super) fn mentions(code: &str, ident: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    code.lines().any(|line| {
        let line = line.split("//").next().unwrap_or_default();
        line.match_indices(ident).any(|(at, _)| {
            let (before, after) = (&line[..at], &line[at + ident.len()..]);
            if before.ends_with(word) || after.starts_with(word) {
                return false;
            }
            // `a::hello::b` is another's module.
            let own = !before.trim_end().ends_with("::") || {
                let lead = before.trim_end().trim_end_matches("::").trim_end();
                !lead.ends_with(|c: char| word(c) || c == '>')
            };
            let before = before.trim_end().trim_end_matches("::").trim_end();
            own && (after.trim_start().starts_with("::")
                || before.ends_with("use")
                || before.ends_with("extern crate"))
        })
    })
}

/// The crates `files` import that aren't their own, and the lines of
/// `[dependencies]` for the note's `others` they use.
fn needs(package: &Package) -> (Vec<Need>, Vec<String>) {
    let code: Vec<&str> = package
        .files
        .iter()
        .filter(|(path, _)| path.ends_with(".rs"))
        .map(|(_, text)| text.as_str())
        .collect();
    let mut code = code.join("\n");
    code.push('\n');
    let own = ident(&package.name);
    let modules: HashSet<&str> = rust_modules(&code)
        .into_iter()
        .chain([own.as_str()])
        .collect();
    let local: Vec<&String> = package
        .others
        .iter()
        .filter(|o| mentions(&code, &ident(o)))
        .collect();
    let crates = imports("rust", &code)
        .into_iter()
        .filter(|n| !modules.contains(n.name.as_str()) && !local.iter().any(|o| ident(o) == n.name))
        .collect();
    let local = local
        .iter()
        .map(|o| format!("{o} = {{ path = {} }}", quoted(&format!("../{o}"))))
        .collect();
    (crates, local)
}

/// The package's `Cargo.toml`: made, or the cell's own with what it left out.
fn manifest(package: &Package, crates: &[Need], local: &[String]) -> String {
    let made = |deps: &[String]| {
        crate_manifest(
            &package.name,
            RUST_EDITION,
            "",
            deps.iter().map(String::as_str),
        )
    };
    let Some(own) = package.files.get("Cargo.toml") else {
        let deps: Vec<String> = crates
            .iter()
            .map(|n| format!("{} = {}", n.name, quoted(n.pin.as_deref().unwrap_or("*"))))
            .chain(local.iter().cloned())
            .collect();
        return made(&deps);
    };
    // At the end, so its lines stay where they are.
    let has = |table: &str| own.lines().any(|l| l.trim().starts_with(table));
    let mut text = format!("{}\n", own.trim_end());
    if !has("[package]") {
        text += &format!(
            "\n[package]\nname = {}\nversion = \"0.1.0\"\nedition = \"{RUST_EDITION}\"\n",
            quoted(&package.name)
        );
    }
    if !has("[workspace") {
        text += "\n[workspace]\n";
    }
    text
}

/// Make `dir` hold just `files`, leaving those that haven't changed alone
/// (cargo builds what is newer) and what cargo keeps there.
fn lay_out(dir: &Path, files: &BTreeMap<String, String>) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    clear(dir, dir, files)?;
    for (path, text) in files {
        let file = dir.join(path);
        if std::fs::read(&file).is_ok_and(|was| was == text.as_bytes()) {
            continue;
        }
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(file, text)?;
    }
    Ok(())
}

/// How a `Cargo.toml` names the note's package `other`.
fn beside(other: &str) -> [String; 2] {
    [format!("\"../{other}\""), format!("'../{other}'")]
}

/// Those of the note's packages `all` that the one called `name` uses.
fn uses<'a>(root: &Path, name: &str, all: &'a [String]) -> Vec<&'a String> {
    let manifest = std::fs::read_to_string(root.join(name).join("Cargo.toml")).unwrap_or_default();
    all.iter()
        .filter(|o| *o != name && beside(o).iter().any(|path| manifest.contains(path)))
        .collect()
}

/// The packages of `all` that use `name`, themselves or through another.
fn users(root: &Path, name: &str, all: &[String]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut look = vec![name.to_owned()];
    while let Some(used) = look.pop() {
        for user in all {
            if user != name
                && !found.contains(user)
                && uses(root, user, all).iter().any(|o| **o == used)
            {
                found.push(user.clone());
                look.push(user.clone());
            }
        }
    }
    found
}

/// Add `mark` to the package's version: cargo takes two of one name only if
/// their versions differ, and a session can hold two copies of a library.
fn mark_version(manifest: &mut String, mark: &str) {
    let Ok(mut table) = manifest.parse::<toml::Table>() else {
        return;
    };
    let Some(package) = table.get_mut("package").and_then(|p| p.as_table_mut()) else {
        return;
    };
    let version = package.entry("version").or_insert_with(|| "0.0.0".into());
    if let Some(was) = version.as_str() {
        let join = if was.contains('+') { '.' } else { '+' };
        *version = format!("{was}{join}{mark}").into();
        if let Ok(marked) = toml::to_string(&table) {
            *manifest = marked;
        }
    }
}

/// Copy the library `name`, which builds, and those of `all` it uses, for the
/// note's cells; the copy's name, which is of what is in it.
fn keep_built(root: &Path, name: &str, all: &[String]) -> std::io::Result<String> {
    let dir = root.join(name);
    let mut files = BTreeMap::new();
    read_files(&dir, &dir, &mut files)?;
    for other in uses(root, name, all) {
        let copy = quoted(&format!("../{}", keep_built(root, other, all)?));
        if let Some(manifest) = files.get_mut("Cargo.toml") {
            for path in beside(other) {
                *manifest = manifest.replace(&path, &copy);
            }
        }
    }
    let hash = orchid_api::hash::fnv1a_64_hex(format!("{files:?}").as_bytes());
    if let Some(manifest) = files.get_mut("Cargo.toml") {
        mark_version(manifest, &hash);
    }
    let copy = format!("{name}-{hash}");
    lay_out(&root.join(BUILT).join(&copy), &files)?;
    Ok(copy)
}

/// The files of the package at `root` under `dir`, less what cargo keeps there.
fn read_files(
    root: &Path,
    dir: &Path,
    files: &mut BTreeMap<String, String>,
) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let name = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if matches!(name.as_str(), "target" | "Cargo.lock") {
            continue;
        }
        if entry.file_type()?.is_dir() {
            read_files(root, &path, files)?;
        } else {
            files.insert(name, std::fs::read_to_string(path)?);
        }
    }
    Ok(())
}

fn clear(root: &Path, dir: &Path, files: &BTreeMap<String, String>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)?.flatten() {
        let path = entry.path();
        let name = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if matches!(name.as_str(), "target" | "Cargo.lock") {
            continue;
        }
        if entry.file_type()?.is_dir() {
            if files.keys().any(|f| f.starts_with(&format!("{name}/"))) {
                clear(root, &path, files)?;
            } else {
                std::fs::remove_dir_all(path)?;
            }
        } else if !files.contains_key(&name) {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

/// A line cargo prints about a build.
#[derive(serde::Deserialize)]
struct Message {
    reason: String,
    message: Option<RustcDiagnostic>,
    target: Option<Target>,
    executable: Option<PathBuf>,
}

#[derive(serde::Deserialize)]
struct Target {
    name: String,
    src_path: PathBuf,
}

/// How a package's cell runs.
pub(super) struct Build<'a> {
    /// Where the note's packages are.
    pub root: &'a Path,
    /// Where its programs run.
    pub work: &'a Path,
    pub path_env: &'a OsStr,
    pub kernel_env: Option<&'a HashMap<String, String>>,
    pub warnings: bool,
    pub count: u32,
    pub cancel: &'a AtomicBool,
}

fn fail(message: String, traceback: Vec<String>, out: &Out<'_>) -> CellStatus {
    out(CellOutput::Error {
        name: "Error".into(),
        message,
        traceback,
        parts: None,
    });
    CellStatus::Error
}

impl Build<'_> {
    /// Build the package `cell` writes, and run the programs that are in it.
    pub async fn run(
        &self,
        packages: &parking_lot::Mutex<super::rust_cells::RustNote>,
        cell: PackageCell,
        out: &Out<'_>,
    ) -> CellStatus {
        let package = packages.lock().packages.add(cell.clone());
        let library = package.files.contains_key("src/lib.rs");
        let mut all = package.others.clone();
        all.push(cell.name.clone());
        let programs = match self.build(&cell, package, out).await {
            Ok(programs) => programs,
            Err(status) => return status,
        };
        if let Err(status) = self.keep(packages, &cell.name, library, all, out).await {
            return status;
        }
        let titled = programs.len() > 1;
        let mut status = CellStatus::Ok;
        for (name, binary) in programs {
            if titled {
                out(CellOutput::Stream {
                    stderr: false,
                    text: format!("{name}:\n"),
                    lines: None,
                    tail: None,
                });
            }
            match self.execute(&cell, &binary, out).await {
                CellStatus::Ok => {}
                CellStatus::Error => status = CellStatus::Error,
                ended => return ended,
            }
        }
        status
    }

    /// Give the note's cells the package `name` as it has just built, and
    /// those that use it if they still build with it. One that doesn't has to
    /// be run again before a cell can use it.
    async fn keep(
        &self,
        packages: &parking_lot::Mutex<super::rust_cells::RustNote>,
        name: &str,
        library: bool,
        all: Vec<String>,
        out: &Out<'_>,
    ) -> Result<(), CellStatus> {
        let users = users(self.root, name, &all);
        {
            let built = &mut packages.lock().packages.built;
            built.retain(|n, _| !users.contains(n));
        }
        let own = library.then(|| name.to_owned());
        for name in own.into_iter().chain(users) {
            let dir = self.root.join(&name);
            if !dir.join("src/lib.rs").is_file() {
                continue;
            }
            if name != all[all.len() - 1] {
                let Some(cargo) = find_program("cargo", self.path_env) else {
                    continue;
                };
                let args = ["check", "--lib", "--quiet", "--target-dir=target"];
                let program = Program {
                    binary: &cargo,
                    args: &args.map(OsStr::new),
                    folder: &dir,
                    env: self.kernel_env,
                    path_env: Some(self.path_env),
                };
                match rust_batch::run_program(program, Duration::MAX, self.cancel).await {
                    Ok(Some(done)) if done.status.success() => {}
                    Ok(None) => return Err(CellStatus::Stopped),
                    _ => continue,
                }
            }
            let (root, of, among) = (self.root.to_owned(), name.clone(), all.clone());
            let kept = tokio::task::spawn_blocking(move || keep_built(&root, &of, &among)).await;
            match kept.map_err(std::io::Error::other).and_then(|r| r) {
                Ok(copy) => packages.lock().packages.built.insert(name, copy),
                Err(e) => return Err(fail(e.to_string(), vec![], out)),
            };
        }
        Ok(())
    }

    async fn build(
        &self,
        cell: &PackageCell,
        package: Package,
        out: &Out<'_>,
    ) -> Result<Vec<(String, PathBuf)>, CellStatus> {
        let Some(cargo) = find_program("cargo", self.path_env) else {
            return Err(fail(
                "Install Rust (cargo) to build a package".into(),
                vec![],
                out,
            ));
        };
        let dir = self.root.join(&package.name);
        let written = package.files.contains_key("Cargo.toml");
        let has_library = package.files.contains_key("src/lib.rs");
        let programs = cell.files.iter().any(|f| is_program(&f.path));
        if !has_library && !package.files.keys().any(|p| is_program(p)) {
            return Err(fail(
                format!("{} needs a lib.rs or a main.rs", package.name),
                vec![],
                out,
            ));
        }
        let (mut crates, local) = needs(&package);
        let before = CargoManifest::read(&dir.join("Cargo.toml"));
        let new: Vec<String> = crates
            .iter()
            .filter(|n| !written && !before.deps.iter().any(|d| d.ident() == n.name))
            .map(|n| n.name.clone())
            .collect();
        // A name crates.io spells with hyphens was found out last time.
        for need in &mut crates {
            if let Some(d) = before.deps.iter().find(|d| d.ident() == need.name) {
                need.name.clone_from(&d.name);
            }
        }
        if !new.is_empty() {
            out(CellOutput::Installing {
                packages: new.clone(),
            });
        }
        let installed = |failed: Vec<String>| {
            if !new.is_empty() {
                out(CellOutput::Installed {
                    failed,
                    log: String::new(),
                });
            }
        };
        // Only a library: checking it is enough, and quicker.
        let verb = if programs || !has_library {
            &["build"][..]
        } else {
            &["check", "--lib"]
        };
        loop {
            let mut files = package.files.clone();
            files.insert("Cargo.toml".into(), manifest(&package, &crates, &local));
            let laid = {
                let (root, dir) = (self.root.to_owned(), dir.clone());
                tokio::task::spawn_blocking(move || {
                    lay_out(&dir, &files)?;
                    std::fs::write(root.join(STAMP), "")
                })
                .await
            };
            if let Err(e) = laid.map_err(std::io::Error::other).and_then(|r| r) {
                installed(vec![]);
                return Err(fail(e.to_string(), vec![], out));
            }
            let mut args: Vec<&OsStr> = verb.iter().map(OsStr::new).collect();
            args.push("--message-format=json-diagnostic-rendered-ansi".as_ref());
            args.push("--target-dir=target".as_ref());
            let program = Program {
                binary: &cargo,
                args: &args,
                folder: &dir,
                env: self.kernel_env,
                path_env: Some(self.path_env),
            };
            let done = match rust_batch::run_program(program, Duration::MAX, self.cancel).await {
                Ok(Some(done)) => done,
                Ok(None) => {
                    installed(vec![]);
                    return Err(CellStatus::Stopped);
                }
                Err(e) => {
                    installed(vec![]);
                    return Err(fail(e.to_string(), vec![], out));
                }
            };
            let stderr = String::from_utf8_lossy(&done.stderr);
            if !done.status.success() && !written && hyphenate_missing(&mut crates, &stderr) {
                continue;
            }
            let stdout = String::from_utf8_lossy(&done.stdout);
            let messages: Vec<Message> = stdout
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            let compiled = messages.iter().any(|m| m.message.is_some());
            installed(if done.status.success() || compiled {
                vec![]
            } else {
                new.clone()
            });
            self.report(cell, &messages, out);
            if !done.status.success() {
                if !messages
                    .iter()
                    .filter_map(|m| m.message.as_ref())
                    .any(|d| d.level == "error")
                {
                    // Cargo's own: a crate it can't find, a slip in `Cargo.toml`.
                    let real = dir.canonicalize().unwrap_or_else(|_| dir.clone());
                    let said: Vec<String> = stderr
                        .lines()
                        .skip_while(|l| !l.starts_with("error"))
                        .map(|l| {
                            l.replace(&*real.to_string_lossy(), &cell.name)
                                .replace(&*dir.to_string_lossy(), &cell.name)
                        })
                        .collect();
                    let first = said.first().map_or("cargo failed", |l| {
                        l.trim_start_matches("error").trim_start_matches(':').trim()
                    });
                    fail(first.into(), said.clone(), out);
                }
                return Err(CellStatus::Error);
            }
            let mut found: Vec<(String, PathBuf)> = messages
                .into_iter()
                .filter(|m| m.reason == "compiler-artifact")
                .filter_map(|m| m.target.zip(m.executable))
                .filter(|(target, _)| {
                    cell.files
                        .iter()
                        .any(|f| is_program(&f.path) && target.src_path.ends_with(&f.path))
                })
                .map(|(target, binary)| (target.name, binary))
                .collect();
            // As the cell has them, not as cargo finished them.
            let order = |name: &str| {
                cell.files
                    .iter()
                    .filter(|f| is_program(&f.path))
                    .position(|f| match f.path.strip_prefix("src/bin/") {
                        Some(p) => p.split(['/', '.']).next() == Some(name),
                        None => name == cell.name,
                    })
            };
            found.sort_by_key(|(name, _)| order(name));
            return Ok(found);
        }
    }

    /// Show what rustc said, its places in the cell given as the cell's lines.
    fn report(&self, cell: &PackageCell, messages: &[Message], out: &Out<'_>) {
        let mut budget = Budget::new(OUTPUT_LIMIT);
        let mut shown = HashSet::new();
        for d in messages.iter().filter_map(|m| m.message.as_ref()) {
            let error = d.level == "error" && !d.message.starts_with("aborting due to ");
            // `5 warnings emitted` has no place.
            let warning = d.level == "warning" && self.warnings && !d.spans.is_empty();
            let rendered = d.rendered.as_deref().unwrap_or_default();
            // A library and a program can both have a module.
            if !(error || warning) || !shown.insert(rendered) {
                continue;
            }
            let text = cell_places(cell, rendered, self.count);
            let output = if error {
                rust_batch::error_output(d, &text)
            } else {
                CellOutput::Stream {
                    stderr: true,
                    text,
                    lines: None,
                    tail: None,
                }
            };
            for o in budget.admit(output) {
                out(o);
            }
        }
    }

    async fn execute(&self, cell: &PackageCell, binary: &Path, out: &Out<'_>) -> CellStatus {
        let program = Program {
            binary,
            args: &[],
            folder: self.work,
            env: None,
            path_env: None,
        };
        let done = match rust_batch::run_program(program, Duration::MAX, self.cancel).await {
            Ok(Some(done)) => done,
            Ok(None) => return CellStatus::Stopped,
            Err(e) => return fail(e.to_string(), vec![], out),
        };
        let mut budget = Budget::new(OUTPUT_LIMIT);
        let ok = done.status.success();
        for (stderr, bytes) in [(false, &done.stdout), (true, &done.stderr)] {
            if bytes.is_empty() {
                continue;
            }
            let text = String::from_utf8_lossy(bytes).into_owned();
            let panic = (stderr && !ok)
                .then(|| {
                    rust_batch::format_panic(&text, |first| {
                        let (file, line) = session::panic_place(first)?;
                        Some(match cell.line(file, line) {
                            Some(at) => format!("Cell In[{}], line {at} ({file})", self.count),
                            None => format!("{file}:{line}"),
                        })
                    })
                })
                .flatten();
            let output = panic.unwrap_or(CellOutput::Stream {
                stderr,
                text,
                lines: None,
                tail: None,
            });
            for o in budget.admit(output) {
                out(o);
            }
        }
        if ok {
            CellStatus::Ok
        } else {
            CellStatus::Error
        }
    }
}

/// `rendered` by rustc, with the first place it points at given as the cell's
/// line too, if it's in one of the cell's files.
fn cell_places(cell: &PackageCell, rendered: &str, count: u32) -> String {
    let mut found = false;
    let mut out = String::with_capacity(rendered.len() + 32);
    for line in rendered.split_inclusive('\n') {
        let place = (!found && line.contains("--> "))
            .then(|| {
                cell.files.iter().find_map(|f| {
                    let at = line.find(&format!("{}:", f.path))?;
                    let number = line[at + f.path.len() + 1..].split(':').next()?;
                    Some((at, cell.line(&f.path, number.parse().ok()?)?))
                })
            })
            .flatten();
        found |= line.contains("--> ");
        match place {
            Some((at, number)) => {
                let end = line.trim_end().len();
                out += &line[..at];
                out += &format!("Cell In[{count}], line {number} ({})", &line[at..end]);
                out += &line[end..];
            }
            None => out += line,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(code: &str) -> Result<PackageCell, String> {
        let Some(Magic::Package { args, body }) = magic::parse(code, false) else {
            panic!("no package in {code}");
        };
        PackageCell::read(code, args, body)
    }

    fn paths(cell: &PackageCell) -> Vec<(&str, usize)> {
        cell.files
            .iter()
            .map(|f| (f.path.as_str(), f.above))
            .collect()
    }

    #[test]
    fn plain_code_is_the_library_or_the_program() {
        let lib = read("%%package hello-package\npub fn a() {}").unwrap();
        assert_eq!(paths(&lib), [("src/lib.rs", 1)]);
        let main = read("// Ex 1\n%%package hello\nfn main() {}").unwrap();
        assert_eq!(paths(&main), [("src/main.rs", 2)]);
        let slow = read("%%package hello\n#[tokio::main]\nasync fn main() {}").unwrap();
        assert_eq!(paths(&slow), [("src/main.rs", 1)]);
    }

    #[test]
    fn files_go_where_cargo_looks() {
        let cell = read(
            "%%package p\n// two\n-- lib.rs --\npub mod a;\n-- src/a.rs --\n\n-- bin/x.rs --\nfn main() {}\n-- p/Cargo.toml --\n[dependencies]\n",
        )
        .unwrap();
        assert_eq!(
            paths(&cell),
            [
                ("src/lib.rs", 3),
                ("src/a.rs", 5),
                ("src/bin/x.rs", 7),
                ("Cargo.toml", 9)
            ]
        );
        assert_eq!(cell.line("src/bin/x.rs", 1), Some(8));
        assert_eq!(cell.line("src/bin/x.rs", 9), None);
        for bad in [
            "%%package\nfn a() {}",
            "%%package a b\nfn a() {}",
            "%%package ../a\nfn a() {}",
            "%%package a\n",
            "%%package a\n-- ../b.rs --\n",
            "%%package a\n-- /b.rs --\n",
            "%%package a\n-- target/b.rs --\n",
            "%%package a\n-- lib.rs --\n-- src/lib.rs --\n",
        ] {
            assert!(read(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_package_that_built_is_kept_with_those_it_uses() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let put = |name: &str, deps: &str, code: &str| {
            let files = [("Cargo.toml", deps), ("src/lib.rs", code)];
            let files = files.map(|(p, t)| (p.to_string(), t.to_string()));
            lay_out(&root.join(name), &files.into()).unwrap();
        };
        put("a", "b = { path = \"../b\" }", "a one");
        put("b", "", "b one");
        put("used", "", "used one");
        std::fs::write(root.join(STAMP), "").unwrap();
        std::fs::create_dir(root.join("a/target")).unwrap();
        let all = ["a", "b", "used"].map(String::from);
        assert_eq!(users(root, "b", &all), ["a"]);
        assert!(users(root, "a", &all).is_empty());
        let copy = keep_built(root, "a", &all).unwrap();
        let read = |copy: &str, file: &str| {
            std::fs::read_to_string(root.join(BUILT).join(copy).join(file)).unwrap()
        };
        let manifest = read(&copy, "Cargo.toml");
        let b = manifest.split(['/', '"']).find(|p| p.starts_with("b-"));
        // Neither copy changes with the packages.
        put("b", "", "b two");
        let next = keep_built(root, "a", &all).unwrap();
        assert_ne!(next, copy);
        assert_eq!(read(&copy, "src/lib.rs"), "a one");
        assert_eq!(read(b.unwrap(), "src/lib.rs"), "b one");
        assert_eq!(read(&copy, "Cargo.toml"), manifest);
        assert!(!root.join(BUILT).join(&copy).join("target").exists());
        assert_eq!(std::fs::read_dir(root.join(BUILT)).unwrap().count(), 4);
    }

    #[test]
    fn a_crate_is_named_in_a_path_or_a_use() {
        for code in [
            "use hello_package::a;",
            "use hello_package;",
            "hello_package::a();",
            "use {hello_package::a, std::fmt};",
            "let x = ::hello_package::a();",
        ] {
            assert!(mentions(code, "hello_package"), "{code}");
        }
        for code in [
            "// hello_package::a",
            "let hello_package = 1;",
            "use my_hello_package::a;",
            "use other::hello_package::a;",
        ] {
            assert!(!mentions(code, "hello_package"), "{code}");
        }
    }

    #[test]
    fn later_cells_add_to_a_package_and_edited_ones_replace_theirs() {
        let mut packages = Packages::default();
        let files = |p: Package| p.files.into_keys().collect::<Vec<_>>();
        let lib = "%%package p\npub fn a() {}";
        packages.add(read(lib).unwrap());
        let main = "%%package p\nfn main() { p::a() }";
        assert_eq!(
            files(packages.add(read(main).unwrap())),
            ["src/lib.rs", "src/main.rs"]
        );
        let edited = "%%package p\npub fn b() {}";
        let now = packages.add(read(edited).unwrap());
        assert_eq!(now.files["src/lib.rs"], "pub fn b() {}");
        assert_eq!(packages.cells.len(), 2);
        // Deleted after an edit that never ran.
        packages.drop_cell("%%package p\npub fn c() {}", &[main.into()]);
        assert!(packages.used_by("p::b()")[0].unusable().is_some());
        packages.drop_cell(main, &[main.into()]);
        assert_eq!(packages.idents(&[]), ["p"]);
        packages.drop_cell(main, &[]);
        assert!(packages.idents(&[]).is_empty());
        assert_eq!(packages.idents(&[lib.into()]), ["p"]);
    }

    #[test]
    fn a_package_asks_for_the_crates_that_arent_its_own() {
        let package = Package {
            name: "a-b".into(),
            files: [
                (
                    "src/lib.rs",
                    "pub mod inner;\nuse inner::x;\nuse rand::Rng; // @0.8\n",
                ),
                (
                    "src/main.rs",
                    "use a_b::x;\nuse other_one::y;\nfn main() {}",
                ),
                ("notes.txt", "use nothing::z;"),
            ]
            .map(|(p, t)| (p.to_string(), t.to_string()))
            .into(),
            others: vec!["other-one".into(), "unused".into()],
        };
        let (crates, local) = needs(&package);
        let text = manifest(&package, &crates, &local);
        assert!(text.contains("name = \"a-b\""), "{text}");
        assert!(
            text.ends_with(
                "[dependencies]\nrand = \"0.8\"\nother-one = { path = \"../other-one\" }\n"
            ),
            "{text}"
        );
    }

    #[test]
    fn a_written_manifest_keeps_its_lines_and_gets_what_it_lacks() {
        let with = |toml: &str| Package {
            name: "p".into(),
            files: [("Cargo.toml".to_string(), toml.to_string())].into(),
            others: vec![],
        };
        let text = manifest(&with("[dependencies]\nserde = \"1\"\n"), &[], &[]);
        assert!(text.starts_with("[dependencies]\nserde = \"1\"\n"));
        assert!(text.contains("[package]\nname = \"p\"") && text.contains("[workspace]"));
        let whole = manifest(&with("[package]\nname = \"p\"\n"), &[], &[]);
        assert_eq!(whole.matches("[package]").count(), 1);
    }

    #[test]
    fn laying_out_a_package_removes_what_left_it_and_leaves_the_rest_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let files = |names: &[&str]| -> BTreeMap<String, String> {
            names.iter().map(|n| (n.to_string(), "x".into())).collect()
        };
        lay_out(tmp.path(), &files(&["src/a/b.rs", "src/lib.rs"])).unwrap();
        std::fs::create_dir(tmp.path().join("target")).unwrap();
        let changed = || {
            std::fs::metadata(tmp.path().join("src/lib.rs"))
                .unwrap()
                .modified()
                .unwrap()
        };
        let before = changed();
        lay_out(tmp.path(), &files(&["src/lib.rs"])).unwrap();
        assert!(!tmp.path().join("src/a").exists());
        assert!(tmp.path().join("target").exists());
        assert_eq!(changed(), before);
    }
}
