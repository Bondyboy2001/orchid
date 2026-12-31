//! Go: a cell with no package clause goes to gofmt as a file of its own.
//!
//! gofmt takes such code on its stdin by putting `package p;` on its first
//! line, which costs a doc comment there its empty `//` lines and mangles a
//! `//go:build` line. A clause on a line of its own does neither.

use std::ffi::OsStr;
use std::path::Path;

use super::{blank_lines, process::pipe};

const CLAUSE: &str = "package p\n\n";

/// Build constraints, which gofmt would move above the package clause, and
/// what they're called meanwhile.
const HELD: [(&str, &str); 3] = [
    ("//go:build", "//go:orchidbuild"),
    ("// +build", "// +orchidbuild"),
    ("//+build", "//+orchidbuild"),
];

fn hold(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    for line in code.split_inclusive('\n') {
        let text = line.trim_start();
        out.push_str(&line[..line.len() - text.len()]);
        match HELD
            .iter()
            .find_map(|(from, to)| Some((to, text.strip_prefix(from)?)))
        {
            Some((to, rest)) => {
                out.push_str(to);
                out.push_str(rest);
            }
            None => out.push_str(text),
        }
    }
    out
}

fn release(code: &str) -> String {
    HELD.iter()
        .fold(code.to_string(), |code, (from, to)| code.replace(to, from))
}

/// Whether `code` starts with a package clause, comments aside.
pub(super) fn has_package(code: &str) -> bool {
    let mut rest = code.trim_start();
    loop {
        let after = if rest.starts_with("//") {
            rest.split_once('\n')
        } else if let Some(comment) = rest.strip_prefix("/*") {
            comment.split_once("*/")
        } else {
            return rest
                .strip_prefix("package")
                .is_some_and(|name| name.starts_with(char::is_whitespace));
        };
        rest = after.map_or("", |(_, body)| body.trim_start());
    }
}

/// Go cell `code` as gofmt's file. The house blank lines go in first too:
/// gofmt lines up what touches (one-line functions, comments after code), so
/// put in afterwards they'd change what it does the next time.
pub(super) fn as_file(code: &str) -> String {
    let spaced = blank_lines::normalize("go", code.trim().to_string());
    if has_package(code) {
        spaced + "\n"
    } else {
        format!("{CLAUSE}{}\n", hold(&spaced))
    }
}

/// `code`, given to gofmt by `as_file`, as it printed it.
pub(super) fn out_of_file(code: &str, out: String) -> Option<String> {
    if has_package(code) {
        return Some(out);
    }
    let body = out.strip_prefix(CLAUSE.trim_end())?.trim();
    Some(release(body) + "\n")
}

/// `why`, gofmt's, with the line it names `by` lines on.
fn moved(why: &str, by: isize) -> String {
    let place = || {
        let (name, rest) = why.split_once("<standard input>:")?;
        let (line, rest) = rest.split_once(':')?;
        let line = line.parse::<isize>().ok()?.checked_add(by)?.max(1);
        Some(format!("{name}<standard input>:{line}:{rest}"))
    };
    place().unwrap_or_else(|| why.to_string())
}

/// `code` formatted: a file or declarations as a file, statements as gofmt
/// takes them.
pub(super) async fn gofmt(
    program: &Path,
    code: &str,
    cwd: &Path,
    path_env: &OsStr,
) -> Result<String, String> {
    let run = |input: String| pipe(program, &[], input, cwd, path_env);
    let why = match run(as_file(code)).await {
        Ok(out) => return Ok(out_of_file(code, out).unwrap_or_else(|| code.to_string())),
        Err(why) => why,
    };
    // Again as written, so an error names the line it is on.
    if has_package(code) {
        return run(code.to_string()).await;
    }
    let body = code.trim();
    if why.contains("expected declaration") {
        let start = &code[..code.len() - code.trim_start().len()];
        let above = start.matches('\n').count();
        let spaced = blank_lines::normalize("go", body.to_string());
        if let Ok(out) = run(hold(&spaced) + "\n").await {
            return Ok(release(&out));
        }
        return run(hold(body) + "\n")
            .await
            .map(|out| release(&out))
            .map_err(|why| moved(&why, above.cast_signed()));
    }
    let clause = CLAUSE.matches('\n').count();
    run(format!("{CLAUSE}{}\n", hold(code)))
        .await
        .map(|_| code.to_string())
        .map_err(|why| moved(&why, -clause.cast_signed()))
}
