//! A Rust cell's panic, as evcxr prints it on stderr, made the cell's error:
//! its place is given as the cell's own line (`Cell In[3], line 2`, as
//! IPython names one, so the line is marked and can be clicked), and the
//! backtrace keeps only frames that aren't evcxr's or the standard library's.

use super::output::CellOutput;
use super::session::{RustPanic, panic_place};

/// Frames named so are evcxr's wrapping or the panic machinery, never the
/// cell's own code; `<unknown>` ones have no name to go on. (Without the `<`
/// of `<evcxr::runtime::Runtime>::run_loop`.)
const NOISE: [&str; 13] = [
    "__rustc::",
    "core::",
    "std::",
    "alloc::",
    "__rust_try",
    "___rust_try",
    "catch_unwind",
    "unknown>",
    "evcxr",
    "run_user_code_",
    "ctx::run_user_code_",
    "{closure#",
    "rust_begin_unwind",
];

pub(super) fn panic_output(panic: &RustPanic, code: &str, count: Option<u32>) -> CellOutput {
    let source = panic.source.as_deref();
    let place = |file: &str, line: usize| match (
        count,
        source.and_then(|s| cell_line(s, file, line, code)),
    ) {
        (Some(count), Some(line)) => Some(format!("Cell In[{count}], line {line}")),
        _ => None,
    };
    let mut lines = panic.text.lines();
    let header = lines.next().unwrap_or_default();
    let mut traceback = vec![
        match panic_place(header).and_then(|(file, line)| place(file, line)) {
            Some(at) => format!("panicked at {at}:"),
            None => "panicked:".to_string(),
        },
    ];
    let mut message = Vec::new();
    let mut frames: Vec<String> = Vec::new();
    let mut in_backtrace = false;
    let mut keep_frame = false;
    for line in lines {
        if line == "stack backtrace:" {
            in_backtrace = true;
        } else if line.starts_with("note: ") {
            // \"Some details are omitted, run with RUST_BACKTRACE=full\".
        } else if !in_backtrace {
            message.push(line);
        } else if let Some(name) = frame_name(line) {
            let path = name.trim_start_matches('<');
            // (A trait of the cell's own, for a type of the library's.)
            keep_frame = name.contains(" as ctx::") || !NOISE.iter().any(|n| path.starts_with(n));
            if keep_frame {
                frames.push(format!("{:>4}: {name}", frames.len()));
            }
        } else if keep_frame && let Some(at) = line.trim().strip_prefix("at ") {
            let shown = compiled_place(at)
                .and_then(|(file, line)| place(file, line))
                .unwrap_or_else(|| at.to_string());
            frames.push(format!("             at {shown}"));
        }
    }
    traceback.extend(message.iter().map(|s| s.to_string()));
    if !frames.is_empty() {
        traceback.push("stack backtrace:".into());
        traceback.extend(frames);
    }
    CellOutput::Error {
        name: "panic".into(),
        message: message.join("\n"),
        traceback,
        parts: None,
    }
}

/// `   4: name` → `name`.
fn frame_name(line: &str) -> Option<&str> {
    let (number, name) = line.trim_start().split_once(": ")?;
    number
        .chars()
        .all(|c| c.is_ascii_digit())
        .then_some(name.trim())
}

/// A frame's `at /…/T/.tmpf7BGDC/src/lib.rs:97:1` in evcxr's compiled
/// crate, as the file within it and the line.
fn compiled_place(at: &str) -> Option<(&str, usize)> {
    let (path, _column) = at.rsplit_once(':')?;
    let (path, line) = path.rsplit_once(':')?;
    let file = &path[path.rfind("/src/")? + 1..];
    Some((file, line.parse().ok()?))
}

/// The line (1-based) of the cell's `code` that line `line` of evcxr's
/// compiled `source` came from: the one with the same text, or of several,
/// the one whose neighbours match best. None if it can't tell.
fn cell_line(source: &str, file: &str, line: usize, code: &str) -> Option<usize> {
    if file != "src/lib.rs" {
        return None;
    }
    let source: Vec<&str> = source.lines().map(str::trim).collect();
    let cell: Vec<&str> = code.lines().map(str::trim).collect();
    let at = line.checked_sub(1)?;
    let text = *source.get(at)?;
    if text.is_empty() {
        return None;
    }
    let score = |i: usize| {
        (1..=3)
            .filter(|d| {
                let before = at.checked_sub(*d).zip(i.checked_sub(*d));
                let after = Some((at + d, i + d));
                [before, after]
                    .into_iter()
                    .flatten()
                    .any(|(s, c)| same(&source, s, &cell, c))
            })
            .count()
    };
    let mut best: Option<(usize, usize)> = None;
    let mut tied = false;
    for (i, _) in cell.iter().enumerate().filter(|(_, l)| **l == text) {
        let s = score(i);
        match best {
            Some((_, b)) if s == b => tied = true,
            Some((_, b)) if s < b => {}
            _ => {
                best = Some((i, s));
                tied = false;
            }
        }
    }
    best.filter(|_| !tied).map(|(i, _)| i + 1)
}

/// Whether line `s` of `source` and line `c` of `cell` are the same, not blank.
fn same(source: &[&str], s: usize, cell: &[&str], c: usize) -> bool {
    match (source.get(s), cell.get(c)) {
        (Some(a), Some(b)) => !a.is_empty() && a == b,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASSERT: &str = "thread '<unnamed>' (3661387) panicked at src/lib.rs:97:1:\nassertion `left == right` failed\n  left: 1\n right: 2\nstack backtrace:\n   0: __rustc::rust_begin_unwind\n   1: core::panicking::panic_fmt\n   2: core::panicking::assert_failed_inner\n   3: core::panicking::assert_failed::<i32, i32>\n   4: {closure#0}\n             at /private/var/folders/x/T/.tmpf7BGDC/src/lib.rs:97:1\n   5: ___rust_try\n   6: catch_unwind<(), core::panic::unwind_safe::AssertUnwindSafe<ctx::run_user_code_1::{closure_env#0}>>\n             at /Users/me/.rustup/toolchains/x/lib/rustlib/src/rust/library/std/src/panicking.rs:544:19\n   8: run_user_code_1\n             at /private/var/folders/x/T/.tmpf7BGDC/src/lib.rs:93:7\n   9: evcxr::runtime::Runtime::run_loop\n  10: evcxr::runtime::runtime_hook\n  11: evcxr_jupyter::main\nnote: Some details are omitted, run with `RUST_BACKTRACE=full` for a verbose backtrace.\n";

    fn source_with(at: usize, lines: &[&str]) -> String {
        let mut s = vec!["// evcxr"; at - 1];
        s.extend(lines);
        s.join("\n")
    }

    #[test]
    fn a_panic_names_the_cells_line_and_drops_evcxrs_frames() {
        let code = "let a = 1;\nlet b = 2;\nassert_eq!(a, b);";
        let panic = RustPanic {
            text: ASSERT.into(),
            source: Some(source_with(
                95,
                &["let a = 1;", "let b = 2;", "assert_eq!(a, b);"],
            )),
        };
        let CellOutput::Error {
            name,
            message,
            traceback,
            ..
        } = panic_output(&panic, code, Some(4))
        else {
            panic!("not an error")
        };
        assert_eq!(name, "panic");
        assert_eq!(
            message,
            "assertion `left == right` failed\n  left: 1\n right: 2"
        );
        assert_eq!(
            traceback,
            [
                "panicked at Cell In[4], line 3:",
                "assertion `left == right` failed",
                "  left: 1",
                " right: 2"
            ]
        );
    }

    #[test]
    fn without_the_source_or_a_count_it_still_reads_as_a_panic() {
        let panic = RustPanic {
            text: ASSERT.into(),
            source: None,
        };
        let CellOutput::Error { traceback, .. } =
            panic_output(&panic, "assert_eq!(1, 2);", Some(1))
        else {
            panic!("not an error")
        };
        assert_eq!(traceback[0], "panicked:");
        let panic = RustPanic {
            text: ASSERT.into(),
            source: Some(source_with(97, &["assert_eq!(1, 2);"])),
        };
        let CellOutput::Error { traceback, .. } = panic_output(&panic, "assert_eq!(1, 2);", None)
        else {
            panic!("not an error")
        };
        assert_eq!(traceback[0], "panicked:");
    }

    #[test]
    fn the_cells_own_frames_stay_with_their_lines() {
        let text = "thread 'main' panicked at src/lib.rs:2:10:\nin f\nstack backtrace:\n   0: core::panicking::panic_fmt\n   1: ctx::f\n             at /private/var/T/.tmpA/src/lib.rs:2:10\n   2: evcxr::runtime::Runtime::run_loop\n   3: ctx::run_user_code_2::{closure#0}\n   4: __rust_try\n   5: <evcxr::runtime::Runtime>::run_loop\n";
        let code = "fn f() {\n    panic!(\"in f\")\n}\nf();";
        let panic = RustPanic {
            text: text.into(),
            source: Some("fn f() {\n    panic!(\"in f\")\n}".into()),
        };
        let CellOutput::Error { traceback, .. } = panic_output(&panic, code, Some(2)) else {
            panic!("not an error")
        };
        assert_eq!(
            traceback,
            [
                "panicked at Cell In[2], line 2:",
                "in f",
                "stack backtrace:",
                "   0: ctx::f",
                "             at Cell In[2], line 2"
            ]
        );
    }

    #[test]
    fn a_line_found_twice_goes_by_its_neighbours_or_not_at_all() {
        let code = "x += 1;\ncheck(x);\nx += 1;\ndone(x);";
        let source = "y();\nx += 1;\ndone(x);";
        assert_eq!(cell_line(source, "src/lib.rs", 2, code), Some(3));
        assert_eq!(cell_line("x += 1;", "src/lib.rs", 1, code), None);
        assert_eq!(cell_line(source, "src/main.rs", 2, code), None);
    }
}
