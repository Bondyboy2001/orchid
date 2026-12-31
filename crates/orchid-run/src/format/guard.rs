//! A last look at what a formatter made of some code: whatever it's for,
//! formatting never loses a word or makes one up. gofmt has turned
//! `//go:build a` into `a` and `package p`, and any of these tools could do
//! as much in its next version.
//!
//! Nearly always only spaces, quotes, brackets and separators have changed,
//! which one pass over the two shows. Only code with its imports sorted, or
//! words a formatter is known to add, has its words counted.

use std::collections::{HashMap, HashSet};

pub(super) const SPOILED: &str =
    "the formatter lost or changed part of the code, so it is as it was";

/// What a byte counts as: 0 for one a formatter may put in or take out, else
/// itself, in lower case (`0XAB`, `select`).
const INK: [u8; 256] = {
    let mut ink = [0; 256];
    let mut b = 0;
    while b < 256 {
        ink[b] = match b as u8 {
            0..=b' ' | b',' | b';' | b'(' | b')' | b'{' | b'}' | b'\'' | b'"' | b'`' | b'\\' => 0,
            b => b.to_ascii_lowercase(),
        };
        b += 1;
    }
    ink
};

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

/// Whether `out` can be `code` formatted, as far as its text tells.
pub(super) fn intact(ext: &str, code: &str, out: &str) -> bool {
    code == out || same_ink(code, out) || same_letters(ext, code, out)
}

fn same_ink(code: &str, out: &str) -> bool {
    let ink = |text| {
        str::bytes(text)
            .map(|b| INK[b as usize])
            .filter(|&b| b != 0)
    };
    ink(code).eq(ink(out))
}

/// The same letters and operators in some order, or the same words but for
/// those `ext`'s formatter is known to add or drop.
fn same_letters(ext: &str, code: &str, out: &str) -> bool {
    let mut counts = [0i64; 256];
    for b in code.bytes() {
        counts[INK[b as usize] as usize] += 1;
    }
    for b in out.bytes() {
        counts[INK[b as usize] as usize] -= 1;
    }
    // Ruff and Runic write `1.` and `.5` as `1.0` and `0.5`.
    if matches!(ext, "py" | "pyi" | "jl") {
        counts[b'0' as usize] = 0;
    }
    // The rest come and go: comment marks when a comment is wrapped, `=` for
    // `<-`, a type's first `|`, a list's `+` in a Go comment.
    let operators: &[u8] = if ext == "go" { b"%&^~@$" } else { b"+%&^~@$" };
    if operators.iter().any(|&b| counts[b as usize] != 0) {
        return false;
    }
    let changed = |b: u8| is_word(b) && counts[b as usize] != 0;
    !(1..=255).any(changed) || same_words(ext, code, out)
}

fn same_words(ext: &str, code: &str, out: &str) -> bool {
    let (code, out) = (code.to_ascii_lowercase(), out.to_ascii_lowercase());
    let mut words: HashMap<&[u8], (u32, u32)> = HashMap::new();
    for word in words_of(&code) {
        words.entry(word).or_default().0 += 1;
    }
    for word in words_of(&out) {
        words.entry(word).or_default().1 += 1;
    }
    let known: &[&str] = match ext {
        "jl" => &["return", "in", "∈"],
        "py" | "pyi" => &["import", "from", "rb", "br", "rf", "fr", "u"],
        "rs" => &["c", "in"],
        "cpp" => &["namespace"],
        _ => &[],
    };
    let repeated = repeatable(ext, &code);
    words.iter().all(|(word, &(before, after))| {
        before == after
            || known.iter().any(|k| k.as_bytes() == *word)
            || before > 0 && after > 0 && repeated.contains(word)
    })
}

/// The words in `code`'s statements that a formatter may merge, drop as
/// repeated (imports, Rust's derives) or name again (the namespace a `}`
/// ends).
fn repeatable<'a>(ext: &str, code: &'a str) -> HashSet<&'a [u8]> {
    let starts: &[&str] = match ext {
        "py" | "pyi" => &["import ", "from "],
        "rs" => &["use ", "pub use ", "#[derive"],
        "c" => &["#include"],
        "cpp" => &["#include", "using ", "namespace ", "inline namespace "],
        "go" => &["import "],
        _ => &[],
    };
    let mut words = HashSet::new();
    if starts.is_empty() {
        return words;
    }
    // How many brackets a statement over several lines has open.
    let mut open = 0;
    for line in code.lines() {
        let text = line.trim_start();
        if open > 0 || starts.iter().any(|start| text.starts_with(start)) {
            words.extend(words_of(text));
            for b in text.bytes() {
                match b {
                    b'(' | b'{' => open += 1,
                    b')' | b'}' => open -= 1,
                    _ => {}
                }
            }
            if starts.contains(&"namespace ") {
                open = 0;
            }
        }
    }
    words
}

/// The runs of letters and of digits in `text`, a number's zeros aside (`1e3`
/// and `1.0e3` are the same ones), and each letter or sign beyond ASCII.
fn words_of(text: &str) -> impl Iterator<Item = &[u8]> {
    text.as_bytes()
        .chunk_by(|&a, &b| {
            is_word(a)
                && is_word(b)
                && b < 0xC0
                && a.is_ascii() == b.is_ascii()
                && a.is_ascii_digit() == b.is_ascii_digit()
        })
        .filter(|run| is_word(run[0]) && run.iter().any(|&b| b != b'0'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_formatters_do_passes() {
        for (ext, code, out) in [
            ("py", "x = 'a\\'b'", "x = \"a'b\""),
            (
                "py",
                "import b\nimport a, c\nx=1.",
                "import a\nimport b\nimport c\n\nx = 1.0",
            ),
            (
                "py",
                "from a import b\nfrom a import c",
                "from a import b, c",
            ),
            ("py", "x=Rb'a'\ny=0XAB", "x = rb\"a\"\ny = 0xAB"),
            (
                "jl",
                "f(x)=begin\nx\nend\nfor i=1:3\nend",
                "f(x) = begin\n    return x\nend\nfor i in 1:3\nend",
            ),
            ("jl", "for i ∈ x\n1e-3\nend", "for i in x\n    1.0e-3\nend"),
            (
                "jl",
                "f(x)=begin\nx≈y\nend",
                "f(x) = begin\n    return x ≈ y\nend",
            ),
            ("R", "x=1", "x <- 1"),
            (
                "rs",
                "use b;\nuse a;\n#[derive(A)]\n#[derive(B)]\nstruct C{}",
                "use a;\nuse b;\n#[derive(A, B)]\nstruct C {}",
            ),
            ("rs", "extern fn f(){}", "extern \"C\" fn f() {}"),
            (
                "cpp",
                "namespace a{\nint x;\n}",
                "namespace a {\nint x;\n} // namespace a",
            ),
            ("c", "// a long one", "// a long\n// one"),
            ("sql", "select a from b", "SELECT a\nFROM b"),
            ("ts", "type A=\n|b|c", "type A = b | c"),
        ] {
            assert!(intact(ext, code, out), "{code}");
        }
    }

    #[test]
    fn lost_and_made_up_code_does_not() {
        for (ext, code, out) in [
            ("go", "//go:build a && b", "a && b\n\npackage p"),
            ("go", "x := 1\ny := 2", "x := 1"),
            ("py", "import a\nimport b", "import a"),
            ("py", "x = 1 + 2", "x = 1 2"),
            ("py", "x = 12", "x = 13"),
            ("jl", "f(x) = y", "f(x) = return"),
            ("rs", "let a = b;", "let a = c;"),
            ("js", "a() // b", "a()"),
            ("c", "int a = 0;\nreturn 0;", "int a = 0;"),
            ("cpp", "f(a);\nf(a);", "f(a);"),
            ("css", "a { b: c }", ""),
            ("yaml", "a: é", "a: e"),
        ] {
            assert!(!intact(ext, code, out), "{code}");
        }
    }
}
