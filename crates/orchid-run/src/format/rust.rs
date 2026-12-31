//! Rust: rustfmt, and a cell's statements wrapped in a function for it.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use orchid_cells::syntax_tree;

use super::{Inner, LINE_LENGTH};
use crate::languages::RUST_EDITION;
use crate::notebook::{evcxr_command, package_file_line};
use crate::run::find_program;

/// `failure`'s account of a Rust cell, wrapped in `fn main() {`, as of the
/// cell: a line less.
pub(super) fn above_the_function(e: &str) -> String {
    let lower = e
        .strip_prefix("Failed to parse cell:")
        .and_then(|rest| rest.split_once(':'))
        .and_then(|(line, rest)| Some((line.parse::<u32>().ok()?, rest)));
    match lower {
        Some((line, rest)) => format!(
            "Failed to parse cell:{}:{rest}",
            line.saturating_sub(1).max(1)
        ),
        None => e.to_string(),
    }
}

/// The body of `fn main() { … }` as rustfmt prints it, `indent` less indented.
pub(super) fn unwrap_body(out: &str, indent: &str) -> Option<String> {
    let body = out
        .trim_end()
        .strip_prefix("fn main()")?
        .trim_start()
        .strip_prefix('{')?
        .strip_suffix('}')?;
    let Some(body) = body
        .strip_prefix("\r\n")
        .or_else(|| body.strip_prefix('\n'))
    else {
        return (!body.trim().is_empty() && !body.contains('\n'))
            .then(|| format!("{}\n", body.trim()));
    };
    let lines: Vec<&str> = body
        .lines()
        .map(|l| l.strip_prefix(indent).unwrap_or(l))
        .collect();
    Some(lines.join("\n") + "\n")
}

/// What stands in a Rust cell for a line held back from rustfmt, then its number.
pub(super) const HELD: &str = "// orchid-held-line ";

fn inside_literal(tree: Option<&tree_sitter::Tree>, row: usize, column: usize) -> bool {
    let point = tree_sitter::Point::new(row, column);
    let mut node = tree.and_then(|t| t.root_node().descendant_for_point_range(point, point));
    while let Some(n) = node {
        if matches!(
            n.kind(),
            "string_literal" | "raw_string_literal" | "block_comment"
        ) {
            return true;
        }
        node = n.parent();
    }
    false
}

/// A Rust cell's `body` as rustfmt left it, each of the lines `held` from
/// it back as written; None if rustfmt lost one.
pub(super) fn put_back(body: String, held: &[&str]) -> Option<String> {
    if held.is_empty() {
        return Some(body);
    }
    let mut back = 0;
    let lines: Vec<&str> = body
        .lines()
        .map(
            |l| match l.trim().strip_prefix(HELD).map(str::parse::<usize>) {
                Some(Ok(n)) if n < held.len() => {
                    back += 1;
                    held[n]
                }
                _ => l,
            },
        )
        .collect();
    (back == held.len()).then(|| lines.join("\n") + "\n")
}

/// A `%%package` cell's parts: the lines that stay as they are (its header,
/// each `-- file --`), and the code under each, with whether it's Rust.
/// None for any other cell.
pub(super) fn package_parts(code: &str) -> Option<Vec<(String, String, bool)>> {
    let body = crate::notebook::package_body(code)?;
    let mut parts = vec![(
        code[..code.len() - body.len()].trim_end().to_string(),
        String::new(),
        true,
    )];
    for line in body.split_inclusive('\n') {
        if let Some(path) = package_file_line(line) {
            parts.push((
                line.trim().to_string(),
                String::new(),
                path.ends_with(".rs"),
            ));
        } else {
            parts.last_mut().expect("has the header").1.push_str(line);
        }
    }
    Some(parts)
}

/// `parts` (see `package_parts`) back as a cell, a blank line after each Rust
/// file. Another file's lines are its text up to the next file: all are kept.
pub(super) fn join_package(parts: &[(String, String, bool)]) -> String {
    let mut out = String::new();
    for (i, (line, code, rust)) in parts.iter().enumerate() {
        // The first file's line goes right under the header.
        if i > 0 && parts[i - 1].2 && (i > 1 || !parts[0].1.trim().is_empty()) {
            out.push('\n');
        }
        out.push_str(line);
        out.push('\n');
        if !rust {
            out.push_str(code);
            continue;
        }
        let code = code.trim_matches('\n');
        if !code.trim().is_empty() {
            out.push_str(code);
            out.push('\n');
        }
    }
    out
}

/// How rustfmt is run on some code.
pub(super) struct Rustfmt {
    pub(super) program: PathBuf,
    pub(super) args: Vec<String>,
    pub(super) configured: bool,
    /// For a cell, the indent rustfmt gives a function's body.
    pub(super) indent: Option<String>,
}

/// Rust cell `code` as the body of `fn main`, each line `indent` in, its
/// evcxr commands as numbered comments (`put_back`).
pub(super) fn in_main<'a>(code: &'a str, indent: &str) -> (String, Vec<&'a str>) {
    let mut held = Vec::new();
    let mut body = String::from("fn main() {\n");
    let mut tree = None;
    for (row, line) in code.lines().enumerate() {
        if !line.is_empty() {
            body.push_str(indent);
        }
        let command = evcxr_command(line)
            && !inside_literal(
                tree.get_or_insert_with(|| syntax_tree("rs", code)).as_ref(),
                row,
                line.len() - line.trim_start().len(),
            );
        if command {
            body.push_str(&format!("{HELD}{}", held.len()));
            held.push(line);
        } else {
            body.push_str(line);
        }
        body.push('\n');
    }
    body.push_str("}\n");
    (body, held)
}

impl Inner {
    /// rustfmt for code in `folder`: its config, and the edition that
    /// config or (a source file's) crate names.
    pub(super) async fn rustfmt(
        self: &Arc<Self>,
        folder: &Path,
        cell: bool,
        path_env: &OsStr,
    ) -> Result<Rustfmt, String> {
        let inner = self.clone();
        let folder = folder.to_path_buf();
        let path_env = path_env.to_os_string();
        tokio::task::spawn_blocking(move || {
            let program = find_program("rustfmt", &path_env)
                .ok_or_else(|| "Install rustfmt to format Rust".to_string())?;
            let config = folder.ancestors().find_map(|dir| {
                inner.dir_configs(dir).into_iter().find(|p| {
                    matches!(
                        p.file_name().and_then(OsStr::to_str),
                        Some("rustfmt.toml" | ".rustfmt.toml")
                    )
                })
            });
            let settings = config
                .as_deref()
                .map(|c| inner.rustfmt_settings(c))
                .unwrap_or_default();
            let edition = settings
                .get("edition")
                .and_then(toml::Value::as_str)
                .map(str::to_owned)
                .or_else(|| {
                    if cell {
                        None
                    } else {
                        inner.cargo_edition(&folder)
                    }
                })
                .unwrap_or_else(|| RUST_EDITION.into());
            let mut args = vec!["--edition".into(), edition];
            // rustfmt fails on a --config-path with no config.
            let configured = config.is_some();
            if let Some(config) = config {
                args.extend([
                    "--config-path".into(),
                    config.to_string_lossy().into_owned(),
                ]);
            }
            let mut indent = None;
            if cell {
                let tabs = settings
                    .get("hard_tabs")
                    .and_then(toml::Value::as_bool)
                    .unwrap_or(false);
                let spaces = settings
                    .get("tab_spaces")
                    .and_then(toml::Value::as_integer)
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| (1..=16).contains(n))
                    .unwrap_or(4);
                let width = settings
                    .get("max_width")
                    .and_then(toml::Value::as_integer)
                    // With no config, as wide as Python; with one, rustfmt's own.
                    .unwrap_or(if configured { 100 } else { LINE_LENGTH as i64 })
                    .saturating_add(spaces as i64);
                args.extend([
                    "--config".into(),
                    format!("tab_spaces={spaces},hard_tabs={tabs},max_width={width}"),
                ]);
                indent = Some(if tabs {
                    "\t".into()
                } else {
                    " ".repeat(spaces)
                });
            }
            Ok(Rustfmt {
                program,
                args,
                configured,
                indent,
            })
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
