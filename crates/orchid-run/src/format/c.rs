//! C and C++: clang-format, and a cell's statements wrapped in a function for it.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::Path;

use parking_lot::Mutex;

use super::process::pipe_spared;

pub(super) fn kernel_command(code: &str) -> bool {
    let mut rest = code.trim_start();
    loop {
        if rest.starts_with("//") {
            rest = rest
                .split_once('\n')
                .map_or("", |(_, body)| body.trim_start());
        } else if let Some(comment) = rest.strip_prefix("/*") {
            rest = comment
                .split_once("*/")
                .map_or("", |(_, body)| body.trim_start());
        } else {
            return rest.starts_with(['%', '?', '!']);
        }
    }
}

/// The comments a C or C++ cell's lines stand between in `in_function`.
const CELL_START: &str = "/* orchid-cell-start */";

pub(super) const CELL_STYLE: &str = "--style={BasedOnStyle: LLVM, ColumnLimit: 82}";

pub(super) const CELL_END: &str = "/* orchid-cell-end */";

/// A C or C++ cell `code` as a function's body, each line `indent` in (so
/// a string over lines keeps its text when the indent comes off): as
/// statements, where at the top of a file `f(a * b);` reads as a
/// declaration and comes out `f(a *b);`.
pub(super) fn in_function(code: &str, indent: &str) -> String {
    let body: String = code
        .lines()
        .map(|l| {
            if l.is_empty() {
                "\n".into()
            } else {
                format!("{indent}{l}\n")
            }
        })
        .collect();
    format!("void orchid_cell() {{\n{CELL_START}\n{body}{CELL_END}\n}}\n")
}

/// The cell of `in_function` as clang-format printed it, and the indent it
/// gave the function's body, which comes off each line (aside from the later
/// lines of a `#define`, and of a comment that starts at the margin as one
/// between directives does: theirs is their own).
pub(super) fn out_of_function(out: &str) -> Option<(String, String)> {
    let lines: Vec<&str> = out.lines().collect();
    let only = |mark: &str| {
        let mut at = (0..lines.len()).filter(|&i| lines[i].trim() == mark);
        at.next().filter(|_| at.next().is_none())
    };
    let (start, end) = (only(CELL_START)?, only(CELL_END)?);
    let indent = &lines[start][..lines[start].len() - lines[start].trim_start().len()];
    let mut continued = false;
    let mut comment = false;
    let body: Vec<&str> = lines
        .get(start + 1..end)?
        .iter()
        .map(|&l| {
            let inside = continued;
            continued = (inside || l.trim_start().starts_with('#')) && l.ends_with('\\');
            if comment {
                comment = !l.contains("*/");
                l
            } else if inside {
                l
            } else {
                comment = !l.starts_with(indent) && opens_comment(l);
                l.strip_prefix(indent).unwrap_or(l)
            }
        })
        .collect();
    Some((body.join("\n") + "\n", indent.to_string()))
}

/// Whether a comment starts on `line` and goes on below it.
fn opens_comment(line: &str) -> bool {
    line.rfind("/*")
        .is_some_and(|at| !line[at + 2..].contains("*/") && !line[..at].contains("//"))
}

/// The indent last found for a function's body, by clang-format's arguments
/// (the file it's told it has): guessing it saves running clang-format twice.
pub(super) type Indents = Mutex<HashMap<Vec<String>, String>>;

/// A C or C++ cell `code` formatted as statements (`in_function`), at the
/// indent the style gives a function's body; as at the top of a file if it
/// doesn't come back out of the function.
pub(super) async fn clang_cell(
    inner: &super::Inner,
    finish: impl Fn(String) -> String,
    program: &Path,
    args: &[String],
    code: &str,
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    let spare = &inner.clang_spare;
    let indents = &inner.clang_indents;
    // The house style's is two spaces: one an odd cell came back with, at the
    // same time, isn't the others'.
    let house = args.iter().any(|a| a == CELL_STYLE);
    let last = (!house)
        .then(|| indents.lock().get(args).cloned())
        .flatten();
    let mut indent = last.unwrap_or_else(|| "  ".to_string());
    for _ in 0..2 {
        let wrapped = in_function(code, &indent);
        let out = pipe_spared(spare, program, args, wrapped, cwd, path_env).await?;
        match out_of_function(&finish(out)) {
            Some((body, used)) if used == indent => {
                let mut indents = indents.lock();
                if indents.len() >= 128 {
                    indents.clear();
                }
                indents.insert(args.to_vec(), indent);
                return Ok(body);
            }
            Some((_, used)) => indent = used,
            None => break,
        }
    }
    pipe_spared(spare, program, args, code.to_string(), cwd, path_env)
        .await
        .map(finish)
}
