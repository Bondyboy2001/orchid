use super::*;
use regex::Regex;
use std::collections::{BTreeMap, HashMap};

/// The tags a listing may be given: each language's names, and the grammar that checks it.
const LISTING_TAGS: &[(&[&str], Option<&str>)] = &[
    (&["rs", "rust"], Some("rs")),
    (&["r", "R"], Some("R")),
    (&["py", "python"], Some("py")),
    (&["js", "javascript"], Some("js")),
    (&["ts", "typescript"], Some("ts")),
    (&["tsx"], Some("tsx")),
    (&["jsx"], Some("jsx")),
    (&["c"], Some("c")),
    (&["cpp", "c++"], Some("cpp")),
    (&["bash", "sh", "shell"], Some("bash")),
    (&["sql"], Some("sql")),
    (&["go"], Some("go")),
    (&["java"], Some("java")),
    (&["julia"], Some("jl")),
    (&["text", "txt"], None),
    (&["console", "output"], None),
    (&["json"], None),
    (&["yaml", "yml"], None),
    (&["toml"], None),
    (&["html"], None),
    (&["css"], None),
    (&["xml"], None),
    (&["diff"], None),
    (&["dockerfile"], None),
    (&["makefile"], None),
    (&["markdown", "md"], None),
    (&["wat"], None),
    (&["asm"], None),
    (&["ruby", "rb"], None),
    (&["kotlin", "kt"], None),
    (&["swift"], None),
    (&["csharp", "cs"], None),
    (&["haskell", "hs"], None),
    (&["ocaml", "ml"], None),
    (&["scala"], None),
    (&["zig"], None),
    (&["matlab"], None),
    (&["latex", "tex"], None),
    (&["pseudocode", "pseudo"], None),
];

pub(super) fn accepted_retag_tags() -> String {
    LISTING_TAGS
        .iter()
        .map(|(names, _)| names.join("/"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Whether `tag` is accepted without a grammar to check its listing.
fn unchecked_tag(tag: &str) -> bool {
    LISTING_TAGS
        .iter()
        .filter(|(_, grammar)| grammar.is_none())
        .any(|(names, _)| names.iter().any(|name| name.eq_ignore_ascii_case(tag)))
}

fn grammar(tag: &str) -> Option<&'static str> {
    LISTING_TAGS
        .iter()
        .find(|(names, _)| names.contains(&tag))
        .and_then(|(_, grammar)| *grammar)
}

fn parse(lang: &str, body: &str) -> Option<tree_sitter::Tree> {
    if lang == "cpp" && body.trim_start().starts_with("std::") && body.trim_end().ends_with(';') {
        // Stream expressions and other statement fragments need a function scope.
        return orchid_cells::syntax_tree(lang, &format!("void example() {{ {body}\n}}"));
    }
    let language = match lang {
        "java" => tree_sitter_java::LANGUAGE,
        "bash" => tree_sitter_bash::LANGUAGE,
        _ => return orchid_cells::syntax_tree(lang, body),
    };
    thread_local! {
        static PARSER: std::cell::RefCell<tree_sitter::Parser> =
            std::cell::RefCell::new(tree_sitter::Parser::new());
    }
    PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        parser.set_language(&language.into()).ok()?;
        parser.parse(body, None)
    })
}

pub(super) fn module_import(s: &str) -> bool {
    s.trim_start().strip_prefix("import ").is_some_and(|rest| {
        rest.trim_start().starts_with(['{', '*', '"', '\'']) || rest.contains(" from ")
    })
}

fn skip_block_comment(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 2;
    while i + 1 < bytes.len() {
        if bytes[i] == b'*' && bytes[i + 1] == b'/' {
            return Some(i + 2);
        }
        i += 1;
    }
    None
}

fn skip_quoted(bytes: &[u8], start: usize, quote: u8) -> Option<usize> {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == quote {
            if bytes.get(i + 1) == Some(&quote) {
                i += 2;
                continue;
            }
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn valid_sql(body: &str) -> bool {
    let bytes = body.as_bytes();
    let mut i = 0;
    let mut paren_has_token: Vec<bool> = Vec::new();
    let mut cleaned = String::with_capacity(body.len());

    while i < bytes.len() {
        match bytes[i] {
            b'-' if bytes.get(i + 1) == Some(&b'-') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                cleaned.push(' ');
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let Some(next) = skip_block_comment(bytes, i) else {
                    return false;
                };
                cleaned.push(' ');
                i = next;
            }
            q @ (b'\'' | b'"' | b'`') => {
                if let Some(has) = paren_has_token.last_mut() {
                    *has = true;
                }
                let Some(next) = skip_quoted(bytes, i, q) else {
                    return false;
                };
                cleaned.push_str(" _ ");
                i = next;
            }
            b'(' => {
                if let Some(has) = paren_has_token.last_mut() {
                    *has = true;
                }
                paren_has_token.push(false);
                cleaned.push('(');
                i += 1;
            }
            b')' => {
                if paren_has_token.pop() != Some(true) {
                    return false;
                }
                cleaned.push(')');
                i += 1;
            }
            b if b.is_ascii() => {
                if !b.is_ascii_whitespace()
                    && let Some(has) = paren_has_token.last_mut()
                {
                    *has = true;
                }
                cleaned.push(b as char);
                i += 1;
            }
            _ => {
                let ch = body[i..].chars().next().unwrap();
                if !ch.is_whitespace()
                    && let Some(has) = paren_has_token.last_mut()
                {
                    *has = true;
                }
                cleaned.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    if !paren_has_token.is_empty() {
        return false;
    }
    let mut saw_stmt = false;
    for stmt in cleaned.split(';') {
        let stmt = stmt.trim();
        if stmt.is_empty() {
            continue;
        }
        saw_stmt = true;
        let first = stmt
            .split(|c: char| c.is_whitespace() || c == '(')
            .find(|t| !t.is_empty())
            .unwrap_or("")
            .to_ascii_uppercase();
        let valid_head = matches!(
            first.as_str(),
            "SELECT"
                | "WITH"
                | "INSERT"
                | "UPDATE"
                | "DELETE"
                | "CREATE"
                | "ALTER"
                | "DROP"
                | "TRUNCATE"
                | "BEGIN"
                | "COMMIT"
                | "ROLLBACK"
                | "EXPLAIN"
                | "PRAGMA"
                | "SHOW"
                | "DESCRIBE"
                | "USE"
                | "SET"
                | "GRANT"
                | "REVOKE"
                | "MERGE"
                | "CALL"
                | "VALUES"
                | "COPY"
                | "ANALYZE"
                | "VACUUM"
                | "ATTACH"
                | "DETACH"
                | "REPLACE"
                | "DECLARE"
                | "COMMENT"
                | "LOCK"
                | "UNLOCK"
                | "REINDEX"
                | "SAVEPOINT"
                | "RELEASE"
                | "DO"
        );
        if !valid_head {
            return false;
        }
        if stmt.ends_with(['+', '-', '*', '/', '=', '<', '>', ',']) {
            return false;
        }
    }
    saw_stmt
}

pub(super) fn valid_listing(tag: &str, body: &str) -> bool {
    let Some(lang) = grammar(tag) else {
        return false;
    };
    if lang == "sql" {
        return valid_sql(body);
    }
    parse(lang, body).is_some_and(|tree| !tree.root_node().has_error())
}

fn strip_fragment_markers(body: &str) -> Option<String> {
    let mut changed = false;
    let mut kept = Vec::new();
    for line in body.lines() {
        let t = line.trim();
        if matches!(
            t,
            "..." | "// ..." | "# ..." | "/* ... */" | "--snip--" | "// --snip--" | "# --snip--"
        ) {
            changed = true;
            continue;
        }
        let cleaned = line.replace("--snip--", "");
        if cleaned.len() != line.len() {
            changed = true;
        }
        kept.push(cleaned);
    }
    let joined = kept.join("\n");
    (changed && !joined.trim().is_empty()).then_some(joined)
}

fn fragment_valid(lang: &str, body: &str) -> bool {
    if lang == "rs" && rust_fragment(body) {
        return true;
    }
    let wrappers: &[(&str, &str)] = match lang {
        "c" | "cpp" => &[("void example() {\n", "\n}")],
        "java" => &[
            ("class Example {\n", "\n}"),
            ("class Example { void f() {\n", "\n} }"),
        ],
        "js" | "ts" | "jsx" | "tsx" => &[("function example() {\n", "\n}")],
        "go" => &[("package main\nfunc example() {\n", "\n}")],
        _ => &[],
    };
    if wrappers.iter().any(|(pre, post)| {
        parse(lang, &format!("{pre}{body}{post}")).is_some_and(|t| !t.root_node().has_error())
    }) {
        return true;
    }
    strip_fragment_markers(body).is_some_and(|cleaned| {
        parse(lang, &cleaned).is_some_and(|t| !t.root_node().has_error())
            || wrappers.iter().any(|(pre, post)| {
                parse(lang, &format!("{pre}{cleaned}{post}"))
                    .is_some_and(|t| !t.root_node().has_error())
            })
    })
}

/// Validates a manual PDF-confirmed fence retag, allowing parsed languages (including
/// deliberate textbook fragments) and safe config/output/markup/pseudocode tags.
pub(super) fn valid_retag(tag: &str, body: &str) -> bool {
    if let Some(lang) = grammar(tag) {
        return valid_listing(tag, body) || fragment_valid(lang, body);
    }
    unchecked_tag(tag)
}

pub(super) fn infer(body: &str) -> Option<&'static str> {
    let s = body.trim_start();
    if s.starts_with("$ ") && s[2..].starts_with(|c: char| c.is_ascii_alphabetic())
        || s.starts_with("$./")
        || s.starts_with("> ")
            && (s.starts_with("> .")
                || s.contains("%")
                || s.contains("$env:")
                || s.contains("\\")
                || s.lines().filter(|l| l.starts_with("> ")).count() > 1)
    {
        return Some("console");
    }
    let first = s
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with(";;"))?;
    if first.to_ascii_lowercase().starts_with("<!doctype html>") && s.contains("</html>") {
        return Some("html");
    }
    if first.starts_with('(')
        && s.trim_end().ends_with(')')
        && [
            "(i32.",
            "(i64.",
            "(f32.",
            "(f64.",
            "(func $",
            "(local.get ",
            "(get_local ",
            "(memory $",
        ]
        .iter()
        .any(|op| s.contains(op))
        && s.matches('(').count() == s.matches(')').count()
    {
        return Some("wat");
    }
    let lang = if s.starts_with("#!/") && s.lines().next()?.ends_with("sh") {
        "bash"
    } else if s.lines().map(str::trim).any(|line| {
        line.starts_with("System.out.")
            || line.starts_with("System.err.")
            || line.starts_with("import java.")
            || line.starts_with("import javax.")
            || line.starts_with("public static void main(")
            || line.starts_with("public class ") && line.contains(" implements ")
            || line.starts_with("import ")
                && line.contains('.')
                && line.ends_with(';')
                && !module_import(line)
            || line.starts_with("public static final ")
            || line.starts_with("throw new ") && line.contains("Exception(")
    }) {
        "java"
    } else if first.starts_with("func ") && s.contains('{')
        || first.starts_with("package ") && s.contains("\nfunc ")
    {
        "go"
    } else if first.starts_with("std::") && s.trim_end().ends_with(';') {
        "cpp"
    } else if module_import(s)
        || s.starts_with("export default ")
        || s.starts_with("fetch(") && s.contains("=>") && s.contains(".then(")
        || s.starts_with("class ") && s.contains('{') && s.contains("constructor(")
    {
        "javascript"
    } else if [
        "fn ",
        "pub fn ",
        "pub struct ",
        "pub enum ",
        "impl ",
        "use std::",
        "use crate::",
        "println!(",
        "let mut ",
        "mod ",
        "pub mod ",
        "pub use ",
        "extern crate ",
        "pub trait ",
        "trait ",
        "enum ",
        "struct ",
    ]
    .iter()
    .any(|prefix| s.starts_with(prefix))
        || s.starts_with("#[") && s.contains("]") && (s.contains("fn ") || s.contains("struct "))
    {
        "rust"
    } else if s.lines().map(str::trim).any(|l| {
        (l.starts_with("for ")
            && l.contains(" in ")
            && l.ends_with(':')
            && !s.contains("<code block>"))
            || l.starts_with("while ") && l.ends_with(':')
            || l.starts_with("plt.") && l.contains('(')
            || l.contains(" = np.") && l.contains('(')
            || l.starts_with("np.")
                && l.contains('(')
                && !l.starts_with("np.float")
                && !l.starts_with("np.int")
                && !l.starts_with("np.str")
                && !l.starts_with("np.bool")
    }) {
        "python"
    } else if s.starts_with("#include") {
        if s.contains("std::") || s.contains("<iostream>") {
            "cpp"
        } else {
            "c"
        }
    } else if s.starts_with("interface ") || s.starts_with("type ") && s.contains(" = ") {
        "typescript"
    } else if s.starts_with("const ") && s.contains("=>") || s.starts_with("function ") {
        "javascript"
    } else if s.contains(" <- ")
        && (s.contains("function(") || s.contains("library(") || s.contains("c("))
    {
        "r"
    } else if s.len() >= 13
        && s.as_bytes()
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"SELECT "))
        && s.as_bytes()
            .windows(6)
            .any(|w| w.eq_ignore_ascii_case(b" FROM "))
    {
        "sql"
    } else {
        return None;
    };
    valid_listing(lang, body).then_some(lang)
}

/// What a compiler, a test run or a crash prints.
pub(super) fn tool_output(body: &str) -> bool {
    let Some(first) = body.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return false;
    };
    first.starts_with("error[E")
        || first.starts_with("error: ")
        || first.starts_with("fatal error: ")
        || first.starts_with("warning: ")
        || first.starts_with("--> ")
        || first.starts_with("Traceback (most recent call last):")
        || first.starts_with("panic: ")
        || first.starts_with("goroutine ") && first.contains(" [")
        || first.starts_with("Exception in thread \"")
        || first.contains("error TS")
            && first.split("error TS").nth(1).is_some_and(|rest| {
                rest.bytes().take(4).all(|b| b.is_ascii_digit()) && rest.len() >= 4
            })
        || first.starts_with("Compiling ") && first.contains(" v")
        || first.starts_with("Finished ") && first.contains(" target(s)")
        || first.starts_with("thread '") && first.contains("' panicked at")
        || first.starts_with("running ") && first.trim_end_matches('s').ends_with(" test")
}

/// Statements from the middle of a Rust function, as a Rust book prints them.
pub(super) fn rust_fragment(body: &str) -> bool {
    let code: String = body
        .chars()
        .filter(|c| !matches!(c, '①'..='⑳' | '❶'..='❿'))
        .collect::<String>()
        .replace("--snip--", "");
    if !["let ", "::", ";", "{", "=>", "//", "!("]
        .iter()
        .any(|s| code.contains(s))
    {
        return false;
    }
    // Close what the fragment opens, and open what it closes.
    let (mut depth, mut lowest) = (0i32, 0i32);
    for c in code.chars() {
        match c {
            '{' => depth += 1,
            '}' => depth -= 1,
            _ => {}
        }
        lowest = lowest.min(depth);
    }
    let code = format!(
        "{}{code}{}",
        "{".repeat(lowest.unsigned_abs() as usize),
        "}".repeat((depth - lowest) as usize)
    );
    [
        ("", ""),
        ("fn f() {\n", "\n}"),
        ("impl T {\n", "\n}"),
        ("fn f() { x\n", "\n}"),
    ]
    .iter()
    .any(|(before, after)| valid_listing("rust", &format!("{before}{code}{after}")))
}

pub(super) fn listing_continuations(text: &str, pdf: &str) -> (String, Vec<Value>) {
    use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag};
    let pages: Vec<Vec<_>> = pdf
        .split('\x0c')
        .map(|p| p.lines().map(str::trim).filter(|s| !s.is_empty()).collect())
        .collect();
    let fences: Vec<_> = Parser::new(text)
        .into_offset_iter()
        .filter_map(|(event, span)| {
            if let Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(tag))) = event {
                Some((tag, span))
            } else {
                None
            }
        })
        .collect();
    let mut changes = Vec::new();
    let mut output = text.to_owned();
    let mut limit = text.len();
    for pair in fences.windows(2).rev() {
        let (tag, first) = &pair[0];
        let (next, second) = &pair[1];
        if !matches!(
            tag.as_ref(),
            "rust" | "rs" | "javascript" | "js" | "typescript" | "ts" | "cpp" | "c" | "go"
        ) || !(next.is_empty() || next == tag)
            || second.end > limit
            || !text[first.end..second.start].trim().is_empty()
        {
            continue;
        }
        let open = format!("```{tag}\n");
        let Some(a) = text[first.clone()]
            .strip_prefix(&open)
            .and_then(|s| s.strip_suffix("\n```"))
        else {
            continue;
        };
        let Some(b) = text[second.clone()]
            .strip_prefix(&format!("```{next}\n"))
            .and_then(|s| s.strip_suffix("\n```"))
        else {
            continue;
        };
        if b.trim().is_empty()
            || valid_listing(tag, b)
            || !b.lines().take(6).any(|s| s.trim() == "}")
        {
            continue;
        }
        let balanced = valid_listing(tag, a);
        let left = if balanced {
            let Some((body, last)) = a.rsplit_once('\n') else {
                continue;
            };
            if last.trim() != "}" {
                continue;
            }
            body
        } else {
            a
        };
        let combined = format!("{left}\n{b}");
        if !valid_listing(tag, &combined) {
            continue;
        }
        let rows = |s: &str| {
            s.lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        let before = rows(left);
        let after = rows(b);
        if before.len() < 3
            || after.len() < 2
            || !before.iter().any(|s| s.contains('{'))
            || before.iter().map(String::len).sum::<usize>() < 32
        {
            continue;
        }
        let mut hits = pages.windows(2).enumerate().filter(|(_, p)| {
            let tail = &p[0][p[0].len().saturating_sub(before.len() + 3)..];
            let head = &p[1][..p[1].len().min(after.len() + 3)];
            tail.windows(before.len()).enumerate().any(|(j, w)| {
                w == before
                    && !tail[j + before.len()..]
                        .iter()
                        .any(|s| s.contains(['{', '}', ';']))
            }) && head
                .windows(after.len())
                .enumerate()
                .any(|(j, w)| w == after && !head[..j].iter().any(|s| s.contains(['{', '}', ';'])))
        });
        let Some((page, _)) = hits.next() else {
            continue;
        };
        if hits.next().is_some() {
            continue;
        }
        changes.push(json!({"line":text[..first.start].lines().count()+1,"page":page+1,"language":tag.as_ref(),"extraBrace":balanced}));
        output.replace_range(first.start..second.end, &format!("{open}{combined}\n```"));
        limit = first.start;
    }
    (output, changes)
}

fn profile(section: &str) -> Vec<&'static str> {
    let s = section.to_lowercase();
    let mut modes = vec![];
    for (name, terms) in [
        (
            "statistics",
            &[
                "regression",
                "variance",
                "probability",
                "machine learning",
                "neural network",
                "statistical",
            ][..],
        ),
        (
            "economics",
            &[
                "inflation",
                "interest rate",
                "cash flow",
                "economics",
                "monetary",
                "finance",
            ],
        ),
        (
            "computer science",
            &["algorithm ", "pseudocode", "complexity", "data structure"],
        ),
        (
            "mathematics",
            &[
                "theorem ",
                "lemma ",
                "proof.",
                "\\begin{matrix}",
                "\\sum",
                "\\frac",
            ],
        ),
        (
            "lecture notes",
            &["lecture ", "learning objectives", "lecture notes", "slides"],
        ),
        (
            "programming",
            &[
                "\x60\x60\x60python",
                "\x60\x60\x60rust",
                "in [1]:",
                "source code",
                "function(",
                "#include",
            ],
        ),
    ] {
        if terms.iter().any(|t| s.contains(t)) {
            modes.push(name)
        }
    }
    if modes.is_empty() {
        modes.push("nonfiction")
    }
    modes
}

fn equations(text: &str, pdf: &str, issues: &mut Vec<Value>) -> Value {
    use std::sync::LazyLock;
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:\\tag\{|\\quad\s*\(\\text\{)((?:[A-Z]\.)?(?:[A-Z]|\d+)(?:\.\d+)*)\}")
            .unwrap()
    });
    static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\s{3,}\(((?:[A-Z]\.)?(?:[A-Z]|\d+)(?:\.\d+)*)\)(?:\s|$)").unwrap()
    });
    static ROW_NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\q+uad\s*\(([A-Z0-9]+(?:\.\d+)*)\)\s*\\\\").unwrap());
    static DOTS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\(?:cdots|ldots|dots)\b").unwrap());
    static SCRIPTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"([a-zA-Z])_(?:\{([a-zA-Z0-9])\}|([a-zA-Z0-9]))\^(?:\{([a-zA-Z0-9])\}|([a-zA-Z0-9]))",
        )
        .unwrap()
    });
    static RAISED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\^(?:\{[^{}]*\}|[^\\{])|['′]").unwrap());
    static MATRIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)\\begin\{[pbvBV]?matrix\}(.*?)\\end\{[pbvBV]?matrix\}").unwrap()
    });
    let (tag, number, row_number, dots, scripts, matrix) =
        (&*TAG, &*NUMBER, &*ROW_NUMBER, &*DOTS, &*SCRIPTS, &*MATRIX);
    let mut printed = BTreeMap::<String, Vec<(usize, &str)>>::new();
    for (page, part) in pdf.split('\x0c').enumerate() {
        for line in part.lines() {
            if line.contains(')')
                && let Some(c) = number.captures(line)
            {
                let left = line[..c.get(0).unwrap().start()].trim();
                if left.contains(['=', '≤', '≥', '≈', '∝']) {
                    printed
                        .entry(c[1].to_owned())
                        .or_default()
                        .push((page + 1, left));
                }
            }
        }
    }
    let mut seen = HashMap::new();
    let mut aligned = 0;
    let mut compared = 0;
    let mut raised = Vec::new();
    let mut count = 0;
    let mut pages = BTreeMap::new();
    let norm = |x: &str| {
        x.trim_matches(['$', '.', ',', ' ', '>'])
            .replace('′', "'")
            .replace('µ', "μ")
            .replace('∗', "*")
            .replace('−', "-")
            .replace([' ', '_', '{', '}', '^'], "")
            .replace("...", "···")
            .replace('…', "···")
    };
    let mut matrix_count = 0;
    let mut formula = String::new();
    for (i, line) in iter_unfenced_lines(text) {
        if line.trim_start_matches([' ', '>']).starts_with("$$") {
            formula.clear();
        }
        if line.contains("matrix}") || !formula.is_empty() {
            let display = format!("{formula}{line}");
            for m in matrix.captures_iter(&display) {
                if !line.contains("\\end{") {
                    continue;
                }
                matrix_count += 1;
                let mut widths = m[1]
                    .split("\\\\")
                    .filter(|row| !row.trim().is_empty())
                    .map(|row| row.matches('&').count() + 1);
                if let Some(width) = widths.next()
                    && widths.any(|n| n != width)
                {
                    issues.push(
                        json!({"line":i,"message":"Matrix rows have different column counts"}),
                    );
                }
            }
        }
        let display = !formula.is_empty() || line.trim_start_matches([' ', '>']).starts_with("$$");
        if display {
            for row in row_number.captures_iter(line) {
                let id = &row[1];
                if let Some(first) = seen.insert(id.to_owned(), i) {
                    issues.push(json!({"line":i,"message":format!("Repeated equation {id}, also on line {first}")}));
                }
                if let Some([(page, _)]) = printed.get(id).map(Vec::as_slice) {
                    pages.insert(id.to_owned(), *page);
                    aligned += 1;
                }
                count += 1;
            }
        }
        let explicit = tag.captures(line);
        let trailing = display
            .then(|| extract_unconverted_tag_number(line.trim_end().trim_end_matches("$$")))
            .flatten()
            .filter(|(_, _, id)| seen.get(id) != Some(&i));
        if let Some((start, id)) = explicit
            .as_ref()
            .map(|c| (c.get(0).unwrap().start(), &c[1]))
            .or_else(|| {
                trailing
                    .as_ref()
                    .map(|(start, _, id)| (*start, id.as_str()))
            })
        {
            count += 1;
            if let Some(first) = seen.insert(id.to_string(), i) {
                issues.push(json!({"line":i,"message":format!("Repeated equation {id}, also on line {first}")}));
            }
            if let Some(rows) = printed.get(id)
                && let [(page, source)] = rows.as_slice()
            {
                aligned += 1;
                pages.insert(id.to_string(), *page);
                let left = format!("{}{}", formula, &line[..start]);
                let mut source_tex = dots.replace_all(&left, "···").into_owned();
                for (op, rendered) in [
                    (r"\times", "×"),
                    (r"\leq", "≤"),
                    (r"\geq", "≥"),
                    (r"\approx", "≈"),
                    (r"\cdot", "·"),
                    (r"\alpha", "α"),
                    (r"\beta", "β"),
                    (r"\mu", "μ"),
                    (r"\lambda", "λ"),
                    (r"\epsilon", "ϵ"),
                    (r"\sigma", "σ"),
                    (r"\pi", "π"),
                    (r"\left", ""),
                    (r"\right", ""),
                ] {
                    source_tex = source_tex.replace(op, rendered);
                }
                let a = norm(&source_tex);
                let b = norm(source);
                if a.contains('=')
                    && !a.contains('\\')
                    && b.contains('=')
                    && a.len().abs_diff(b.len()) <= 4
                {
                    compared += 1;
                    let matches =
                        a == b || norm(&scripts.replace_all(&source_tex, "$1$4$5$2$3")) == b;
                    if !matches && norm(&RAISED.replace_all(&source_tex, "")) == b {
                        // The text layer lost the exponents, so only the rendered page has them.
                        raised.push(json!({"line":i,"page":page,"number":id}));
                    } else if !matches {
                        issues.push(json!({"line":i,"page":page,"message":format!("Verify equation {id} against {source}")}));
                    }
                }
            }
        }
        if !formula.is_empty() && !line.contains("$$") {
            formula.push_str(line);
        }
        if line.contains("$$") {
            formula.clear();
        }
        if line.trim_start_matches([' ', '>']).starts_with("$$") && line.matches("$$").count() == 1
        {
            formula.push_str(line);
        }
    }
    let mut protected = Vec::new();
    let raw: Vec<_> = text.lines().collect();
    let mut fenced = BTreeMap::new();
    static TRAILING: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\((\d+(?:\.\d+)+)\)\s*$").unwrap());
    let trailing = &*TRAILING;
    let plain: std::collections::HashSet<_> = iter_unfenced_lines(text)
        .into_iter()
        .map(|(i, _)| i)
        .collect();
    for (i, line) in text.lines().enumerate() {
        if !plain.contains(&(i + 1))
            && line.contains('=')
            && line.matches('$').count() >= 2
            && let Some(c) = trailing.captures(line)
        {
            fenced.entry(c[1].to_owned()).or_insert(i + 1);
        }
    }
    for (id, rows) in printed.iter().filter(|(id, _)| !seen.contains_key(*id)) {
        if let Some(&line) = fenced.get(id) {
            let start = raw[..line - 1]
                .iter()
                .rposition(|l| l.trim() == "\x60\x60\x60");
            let end = raw[line..].iter().position(|l| l.trim() == "\x60\x60\x60");
            if let (Some(a), Some(b)) = (start, end)
                && rows.len() == 1
                && super::source_review::pseudocode(&raw[a + 1..line + b])
            {
                protected.push(json!({"line":line,"page":rows[0].0,"number":id}));
                continue;
            }
            issues.push(json!({"line":line,"page":rows[0].0,"message":format!("Verify equation {id} inside a protected listing; preserved without a display tag")}));
            continue;
        }
        issues.push(json!({"page":rows[0].0,"message":format!("Check for missing equation {id}")}));
    }
    json!({"protectedNumbers":protected,"tagged":count,"aligned":aligned,"simpleCompared":compared,"exponentsUnread":raised,"matrixChecks":matrix_count,"pages":pages})
}

#[derive(Clone)]
struct ChapterChecks {
    modes: Vec<&'static str>,
    issues: Vec<Value>,
    languages: BTreeMap<String, usize>,
    skipped: usize,
}

/// Ends the message of a listing that doesn't parse.
pub(super) const SYNTAX_DOUBT: &str = "syntax or incomplete example";

fn chapter_checks(lines: &[&str], has_session: bool) -> (ChapterChecks, bool) {
    use std::sync::{LazyLock, Mutex};
    type Cache = HashMap<(String, bool), ChapterChecks>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
    let key = (lines.join("\n"), has_session);
    if let Some(hit) = CACHE.lock().unwrap().get(&key).cloned() {
        return (hit, true);
    }
    let mut modes = profile(&key.0);
    if notebook::is_python_session(lines)
        || (has_session
            && modes.contains(&"statistics")
            && lines
                .iter()
                .filter(|l| l.trim_start().starts_with("In ["))
                .take(2)
                .count()
                == 2)
    {
        modes.push("notebook");
    }
    let mut issues = Vec::new();
    let mut languages = BTreeMap::<String, usize>::new();
    let mut skipped = 0;
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i].trim_start();
        if !l.starts_with("\x60\x60\x60") && !l.starts_with("~~~") {
            i += 1;
            continue;
        }
        let marker = &l[..l.bytes().take_while(|b| *b == l.as_bytes()[0]).count()];
        let tag = l[marker.len()..].split_whitespace().next().unwrap_or("");
        let start = i;
        i += 1;
        // Unlike `FenceState`, a line that only starts with the marker closes the block.
        while i < lines.len() && !lines[i].trim().starts_with(marker) {
            i += 1;
        }
        let body = lines[start + 1..i].join("\n");
        i += 1;
        let Some(lang) = grammar(tag) else {
            skipped += 1;
            continue;
        };
        if lang == "py" && modes.contains(&"notebook") {
            continue;
        }
        if ["$ ", ">>> ", "Out["]
            .iter()
            .any(|prefix| body.trim_start().starts_with(prefix))
        {
            skipped += 1;
            continue;
        }
        *languages.entry(lang.into()).or_default() += 1;
        if let Some(tree) = parse(lang, &body)
            && tree.root_node().has_error()
        {
            let mut node = tree.root_node();
            while let Some(child) = (0..node.child_count())
                .filter_map(|j| node.child(j))
                .find(|c| c.has_error())
            {
                node = child;
            }
            issues.push(json!({"line":start+2+node.start_position().row,"message":format!("Check {tag} {SYNTAX_DOUBT}")}));
        }
    }
    let checks = ChapterChecks {
        modes,
        issues,
        languages,
        skipped,
    };
    if key.0.len() <= 256 * 1024 {
        let mut cache = CACHE.lock().unwrap();
        if cache.len() >= 96 {
            cache.clear();
        }
        cache.insert(key, checks.clone());
    }
    (checks, false)
}

fn escaped_at(s: &str, idx: usize) -> bool {
    s[..idx].bytes().rev().take_while(|&b| b == b'\\').count() % 2 == 1
}

fn is_closing_quote_tail(after_quote: &str) -> bool {
    match after_quote.chars().next() {
        None => true,
        Some(c) => !c.is_alphanumeric(),
    }
}

fn is_straight_open_quote_context(before_quote: &str) -> bool {
    match before_quote.chars().next_back() {
        None => true,
        Some(c) => c.is_whitespace() || matches!(c, '(' | '[' | '{' | '—' | '–'),
    }
}

fn straight_close_follows(after_math: &str) -> bool {
    let trimmed = after_math.trim_start_matches(' ');
    if let Some(rest) = trimmed.strip_prefix('"') {
        return is_closing_quote_tail(rest);
    }
    let mut chars = after_math.chars();
    if let Some(punct) = chars.next()
        && matches!(punct, '.' | ',' | ';' | ':' | '!' | '?')
        && let Some(rest) = chars.as_str().strip_prefix('"')
    {
        return is_closing_quote_tail(rest);
    }
    false
}

fn has_math_suffix(after_ws: &str) -> bool {
    let bytes = after_ws.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'-' && bytes[1].is_ascii_alphabetic() {
        return true;
    }
    for ord in ["th", "st", "nd", "rd"] {
        if let Some(rest) = after_ws.strip_prefix(ord)
            && !rest.chars().next().is_some_and(char::is_alphanumeric)
            && !rest.starts_with('_')
        {
            return true;
        }
    }
    for poss in ["'s", "’s"] {
        if let Some(rest) = after_ws.strip_prefix(poss)
            && !rest.chars().next().is_some_and(char::is_alphanumeric)
            && !rest.starts_with('_')
        {
            return true;
        }
    }
    false
}

fn should_strip_after_math(s: &str, open: usize, after_trimmed: &str) -> bool {
    if has_math_suffix(after_trimmed) {
        return true;
    }
    match after_trimmed.chars().next() {
        Some('”' | '’') => true,
        Some('"') => {
            let open_quotes = s[..open].bytes().filter(|&b| b == b'"').count();
            open_quotes % 2 == 1 && is_closing_quote_tail(&after_trimmed[1..])
        }
        _ => false,
    }
}

fn normalize_inline_math_spacing(s: &str) -> (String, usize) {
    let mut out = String::with_capacity(s.len());
    let mut edits = 0usize;
    let mut cursor = 0usize;
    let mut search = 0usize;

    while let Some(rel_open) = s[search..].find('$') {
        let open = search + rel_open;
        if escaped_at(s, open) {
            search = open + 1;
            continue;
        }
        let inner_start = open + 1;
        let Some(first_inner) = s[inner_start..].chars().next() else {
            break;
        };
        if first_inner.is_whitespace() || first_inner == '$' || first_inner == '\n' {
            search = inner_start;
            continue;
        }
        let mut close = None;
        let mut probe = inner_start;
        while let Some(rel_close) = s[probe..].find('$') {
            let candidate = probe + rel_close;
            if escaped_at(s, candidate) {
                probe = candidate + 1;
                continue;
            }
            if s[inner_start..candidate].contains('\n') {
                break;
            }
            if s[..candidate]
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_whitespace())
            {
                close = Some(candidate);
            }
            break;
        }
        let Some(close) = close else {
            search = inner_start;
            continue;
        };
        let close_end = close + 1;

        // Check space between an opening quote and `$...$`.
        let before = &s[cursor..open];
        let before_trimmed = before.trim_end_matches(' ');
        let strip_leading_space = before_trimmed.len() < before.len() && {
            match before_trimmed.chars().next_back() {
                Some('“' | '‘') => true,
                Some('"') => {
                    let quote_pos = before_trimmed.len() - 1;
                    let prefix_before_quote = &s[..cursor + quote_pos];
                    is_straight_open_quote_context(prefix_before_quote)
                        && straight_close_follows(&s[close_end..])
                }
                _ => false,
            }
        };
        if strip_leading_space {
            out.push_str(before_trimmed);
            edits += 1;
        } else {
            out.push_str(before);
        }

        out.push_str(&s[open..close_end]);
        cursor = close_end;

        // Check space between `$...$` and a suffix or closing quote.
        let after = &s[close_end..];
        let after_trimmed = after.trim_start_matches(' ');
        let space_len = after.len() - after_trimmed.len();
        let strip_trailing_space = space_len > 0 && should_strip_after_math(s, open, after_trimmed);
        if strip_trailing_space {
            edits += 1;
            cursor = close_end + space_len;
        }
        search = cursor;
    }

    out.push_str(&s[cursor..]);
    (out, edits)
}

fn split_newline(line: &str) -> (&str, &str) {
    if let Some(s) = line.strip_suffix("\r\n") {
        (s, "\r\n")
    } else if let Some(s) = line.strip_suffix('\n') {
        (s, "\n")
    } else {
        (line, "")
    }
}

fn env_name_after<'a>(s: &'a str, marker: &str) -> Option<(&'a str, usize)> {
    let rest = s.strip_prefix(marker)?;
    let end = rest.find('}')?;
    let name = &rest[..end];
    if name.is_empty() {
        return None;
    }
    Some((name, marker.len() + end + 1))
}

fn split_top_level_rows(inner: &str) -> Vec<&str> {
    let mut rows = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    let bytes = inner.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\\' && depth == 0 {
                rows.push(inner[start..i].trim());
                i += 2;
                start = i;
                continue;
            }
            if let Some((_, len)) = env_name_after(&inner[i..], r"\begin{") {
                depth += 1;
                i += len;
                continue;
            }
            if let Some((_, len)) = env_name_after(&inner[i..], r"\end{") {
                depth = depth.saturating_sub(1);
                i += len;
                continue;
            }
        }
        i += 1;
    }
    let tail = inner[start..].trim();
    if !tail.is_empty() {
        rows.push(tail);
    }
    rows
}

fn format_aligned_display_math(line: &str) -> Option<String> {
    let (body, nl) = split_newline(line);
    let trimmed_start = body.trim_start_matches([' ', '\t', '>']);
    let prefix = &body[..body.len() - trimmed_start.len()];
    let trimmed = trimmed_start.trim_end_matches([' ', '\t']);
    if !trimmed.starts_with("$$") || !trimmed.ends_with("$$") || trimmed.len() <= 4 {
        return None;
    }
    let inner = trimmed[2..trimmed.len() - 2].trim();
    let (env, open_len) = env_name_after(inner, r"\begin{")?;
    let expandable = matches!(env, "aligned" | "align" | "align*" | "gather" | "gather*");
    if !expandable {
        return None;
    }
    let close_tag = format!(r"\end{{{env}}}");
    // Find the matching `\end{env}` accounting for nested same-name environments.
    let mut depth = 1usize;
    let mut i = open_len;
    let mut close_pos = None;
    let bytes = inner.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if let Some((n, len)) = env_name_after(&inner[i..], r"\begin{") {
                if n == env {
                    depth += 1;
                }
                i += len;
                continue;
            }
            if let Some((n, len)) = env_name_after(&inner[i..], r"\end{") {
                if n == env {
                    depth -= 1;
                    if depth == 0 {
                        close_pos = Some(i);
                        break;
                    }
                }
                i += len;
                continue;
            }
        }
        i += 1;
    }
    let close_pos = close_pos?;
    let env_body = inner[open_len..close_pos].trim();
    let suffix = inner[close_pos + close_tag.len()..].trim();
    // Only allow trailing `\tag{...}`/`\label{...}` after the environment.
    if !suffix.is_empty() {
        use std::sync::LazyLock;
        static ONLY_TAGS: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^(?:\\(?:tag|label)\{[^{}]*\}\s*)+$").unwrap());
        if !ONLY_TAGS.is_match(suffix) {
            return None;
        }
    }
    let rows = split_top_level_rows(env_body);
    if rows.len() < 2 {
        return None;
    }
    let sep_nl = if nl.is_empty() { "\n" } else { nl };
    let mut out = String::with_capacity(line.len() + rows.len() * 6 + 32);
    out.push_str(&format!(
        "{prefix}$${sep_nl}{prefix}\\begin{{{env}}}{sep_nl}"
    ));
    for (idx, row) in rows.iter().enumerate() {
        let sep = if idx + 1 < rows.len() { r" \\" } else { "" };
        out.push_str(&format!("{prefix}  {row}{sep}{sep_nl}"));
    }
    out.push_str(&format!("{prefix}{close_tag}{sep_nl}"));
    if !suffix.is_empty() {
        out.push_str(&format!("{prefix}{suffix}{sep_nl}"));
    }
    out.push_str(&format!("{prefix}$${nl}"));
    Some(out)
}

fn strip_quote_line(l: &str) -> &str {
    l.trim_end_matches(['\r', '\n'])
        .trim_start_matches([' ', '\t', '>'])
        .trim()
}

fn try_expand_partial_aligned(lines: &mut [String], start: usize, end: usize) -> bool {
    let first_s = strip_quote_line(&lines[start]);
    let last_s = strip_quote_line(&lines[end]);
    let partial = (first_s != "$$" && first_s.starts_with("$$"))
        || (last_s != "$$" && last_s.ends_with("$$"));
    if !partial {
        return false;
    }
    let prefix_len = lines[start].len() - lines[start].trim_start_matches([' ', '\t', '>']).len();
    let prefix = lines[start][..prefix_len].to_owned();
    let nl = split_newline(&lines[end]).1.to_owned();
    let combined = lines[start..=end]
        .iter()
        .map(|l| strip_quote_line(l))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let synthetic = format!("{prefix}{combined}{nl}");
    let Some(expanded) = format_aligned_display_math(&synthetic) else {
        return false;
    };
    lines[start] = expanded;
    for line in &mut lines[start + 1..=end] {
        line.clear();
    }
    true
}

fn expand_aligned_displays(lines: &mut [String], mask: &[bool]) -> usize {
    let mut edits = 0usize;
    let mut in_display = false;
    let mut open_idx: Option<usize> = None;
    let mut i = 0usize;
    while i < lines.len() {
        if !mask.get(i).copied().unwrap_or(false) {
            in_display = false;
            open_idx = None;
            i += 1;
            continue;
        }
        let body = lines[i].trim_end_matches(['\r', '\n']);
        let stripped = body.trim_start_matches([' ', '\t', '>']).trim();
        if !in_display {
            if stripped.starts_with("$$") && !stripped[2..].contains("$$") {
                in_display = true;
                open_idx = Some(i);
            } else {
                if let Some(expanded) = format_aligned_display_math(&lines[i]) {
                    lines[i] = expanded;
                    edits += 1;
                }
            }
            i += 1;
            continue;
        }
        if stripped.ends_with("$$") && stripped.len() >= 2 {
            if let Some(start) = open_idx
                && try_expand_partial_aligned(lines, start, i)
            {
                edits += 1;
            }
            in_display = false;
            open_idx = None;
        }
        i += 1;
    }
    edits
}

pub(super) fn analyze(text: &str, pdf: &str, spacing: bool) -> (String, Value) {
    let lines: Vec<_> = text.lines().collect();
    let mut sections = vec![];
    let mut starts = vec![1];
    let mut issues = vec![];
    let mut languages = BTreeMap::<String, usize>::new();
    let mut skipped = 0;
    let mut mask = vec![false; lines.len()];
    for (i, line) in iter_unfenced_lines(text) {
        mask[i - 1] = true;
        if i > 1 && line.starts_with("# ") {
            starts.push(i);
        }
    }
    starts.push(lines.len() + 1);
    let mut notebook_ranges = vec![];
    let has_session = notebook::is_python_session(&lines);
    let mut reused = 0;
    for pair in starts.windows(2) {
        let slice = &lines[pair[0] - 1..pair[1] - 1];
        if slice.is_empty() {
            continue;
        }
        let (checks, cached) = chapter_checks(slice, has_session);
        reused += usize::from(cached);
        if checks.modes.contains(&"notebook") {
            notebook_ranges.push(pair[0]..pair[1]);
        }
        skipped += checks.skipped;
        for (language, count) in checks.languages {
            *languages.entry(language).or_default() += count;
        }
        for mut issue in checks.issues {
            issue["line"] = json!(issue["line"].as_u64().unwrap() + (pair[0] - 1) as u64);
            issues.push(issue);
        }
        sections.push(json!({"line":pair[0],"title":slice[0].chars().take(100).collect::<String>(),"profiles":checks.modes}));
    }
    let math = equations(text, pdf, &mut issues);
    use std::sync::LazyLock;
    static SUP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(\x60)<sup>([2-9])</sup>").unwrap());
    static CURRENCY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\$\d[\d,.]*\s+(?:[a-zA-Z]+\s+)+\$\d").unwrap());
    let (sup, currency) = (&*SUP, &*CURRENCY);
    let mut edits = 0;
    let mut output = String::with_capacity(text.len());
    let mut out_lines: Vec<String> = Vec::with_capacity(lines.len());
    for (i, l) in text.split_inclusive('\n').enumerate() {
        if !spacing || !mask[i] {
            out_lines.push(l.to_owned());
            continue;
        }
        if (!l.contains('$') && !l.contains("<sup>"))
            || currency.is_match(l)
            || l.contains("![")
            || l.contains("$$")
        {
            out_lines.push(l.to_owned());
            continue;
        }
        let l = sup.replace_all(l, |c: &regex::Captures| {
            format!("{}$^{{{}}}$", &c[1], &c[2])
        });
        let mut rebuilt = String::with_capacity(l.len());
        for (j, s) in l.split('\x60').enumerate() {
            if j > 0 {
                rebuilt.push('\x60');
            }
            if j % 2 == 1 {
                rebuilt.push_str(s);
            } else {
                let (fixed, n) = normalize_inline_math_spacing(s);
                edits += n;
                rebuilt.push_str(&fixed);
            }
        }
        out_lines.push(rebuilt);
    }
    if spacing {
        edits += expand_aligned_displays(&mut out_lines, &mask);
    }
    for l in out_lines {
        output.push_str(&l);
    }
    (
        output,
        json!({"sections":sections,"reusedSections":reused,"languages":languages,"excludedBlocks":skipped,"review":issues,"equations":math,"spacing":edits,"notebookRanges":notebook_ranges}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fragments_of_a_rust_book_are_told_from_its_output() {
        for code in [
            "    println!(\"{x}\");\n}",
            "let mut guess = String::new();",
            "fn first_word(s: &str) -> &str {",
            ".expect(\"Failed to read line\");",
            "None => None,\n}",
        ] {
            let known = rust_fragment(code);
            assert!(known || code.starts_with("None"), "{code}");
            assert!(!tool_output(code), "{code}");
        }
        for output in [
            "Got: hi",
            "208\n151",
            "count after creating a = 1",
            "error[E0382]: borrow of moved value",
        ] {
            assert!(!rust_fragment(output), "{output}");
        }
        assert!(tool_output("error[E0382]: borrow of moved value: x"));
        assert!(tool_output("running 1 test\ntest it_works ... ok"));
        assert!(!tool_output("Finished reading the list."));
    }

    #[test]
    fn printed_number_inside_pseudocode_is_located_without_rewriting() {
        let mut issues = Vec::new();
        equations("```\n $a=b$ (9.4)\n```", "a = b    (9.4)", &mut issues);
        assert_eq!(issues[0]["line"], 2);
        assert!(
            issues[0]["message"]
                .as_str()
                .unwrap()
                .contains("protected listing")
        );
    }

    #[test]
    fn equation_layout_keeps_changed_exponents_indices_and_signs_visible() {
        for dots in [r"\cdots", r"\ldots", r"\dots"] {
            let note = format!(r"$$y = x_i^2 + {dots} + x_i^d \tag{{7.1}}$$");
            for (term, count) in [("x2i +", 0), ("x3i +", 1), ("x2j +", 1), ("x2i -", 1)] {
                let points = if dots == r"\ldots" {
                    ". . ."
                } else {
                    "· · ·"
                };
                let pdf = format!("y = {term} {points} + xdi    (7.1)");
                let mut issues = Vec::new();
                let report = equations(&note, &pdf, &mut issues);
                assert_eq!(report["simpleCompared"], 1);
                assert_eq!(issues.len(), count, "{pdf}");
            }
        }
    }

    #[test]
    fn exponents_the_text_layer_drops_are_listed_instead_of_flagged() {
        for (note, pdf, unread, count) in [
            (
                r"$$p = (1-q)^{1-y} \cdot q^y \tag{5.1}$$",
                "p = (1 − q)    · q .    (5.1)",
                1,
                0,
            ),
            (r"$$a' = a - c \tag{5.1}$$", "a = a − c.    (5.1)", 1, 0),
            (
                r"$$p = (1-r)^{1-y} \cdot q^y \tag{5.1}$$",
                "p = (1 − q)    · q .    (5.1)",
                0,
                1,
            ),
        ] {
            let mut issues = Vec::new();
            let report = equations(note, pdf, &mut issues);
            assert_eq!(
                report["exponentsUnread"].as_array().unwrap().len(),
                unread,
                "{note}"
            );
            assert_eq!(issues.len(), count, "{note}");
        }
    }

    #[test]
    fn syntax_checks_are_static() {
        for (tag, good, bad) in [
            ("rust", "fn f() {}", "fn f( {"),
            ("python", "x = 3", "def x("),
            ("js", "const i = 3;", "const = ;"),
            ("ts", "let x: number = 2;", "let : = ;"),
            ("cpp", "int f() {return 2;}", "int f( {"),
            ("c", "int n;", "int f( {"),
            ("R", "x <- 3", "x <- ("),
            ("bash", "echo hi", "if then fi"),
        ] {
            let lang = grammar(tag).unwrap();
            assert!(!parse(lang, good).unwrap().root_node().has_error(), "{tag}");
            assert!(parse(lang, bad).unwrap().root_node().has_error(), "{tag}");
        }
        assert!(valid_listing("sql", "SELECT a FROM t;"));
        assert!(!valid_listing("sql", "SELECT ( FROM ;"));
    }
    #[test]
    fn mixed_profiles_keep_notebook_rules_local() {
        let text = "# Regression\n\nIn [1]: import numpy as np\nIn [2]: x=3\n\n# Lecture notes\n\nOut[2]: example\n\n$$\\begin{pmatrix}1 & 2 \\\\ 3\\end{pmatrix}$$";
        let (out, r) = analyze(text, "", true);
        assert_eq!(out, text);
        assert_eq!(r["notebookRanges"].as_array().unwrap().len(), 1);
        assert_eq!(r["equations"]["matrixChecks"], 1);
        assert_eq!(r["review"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn code_powers_and_appendix_labels() {
        let input = "\x60mass\x60<sup>3</sup> costs \\$10 with $p$ -value\n$$x=1 \\quad (\\text{E.A.1})$$\n$$a=2 \\tag{E.3.1}$$";
        let (out, r) = analyze(input, "x=1     (E.A.1)\na=2    (E.3.1)", true);
        assert!(out.starts_with("\x60mass\x60$^{3}$ costs \\$10 with $p$-value"));
        assert_eq!(r["equations"]["aligned"], 2);
        assert_eq!(analyze(&out, "", true).0, out);
    }
    #[test]
    fn scope_and_evidence() {
        let input = "# Finance\nCash flow $10 and $20\n\n# Lecture notes\n$p$ -value\n\n$$x=2-1 \\tag{1.2}$$\n\n~~~text\n$x$ th\n~~~\n";
        let (out, report) = analyze(input, "x=2+1     (1.2)", true);
        assert_eq!(out, input.replace("$p$ -", "$p$-"));
        assert_eq!(report["sections"][0]["profiles"][0], "economics");
        assert_eq!(report["review"][0]["page"], 1);
        assert_eq!(report["equations"]["simpleCompared"], 1);
    }

    #[test]
    fn inline_math_possessive_and_quote_spacing() {
        let input = concat!(
            "Here, the $x$ 's and $\\theta_j$ ’s are features.\n",
            "Note that the superscript “ $(i)$ ” is an index.\n",
            "We write this as \" $\\epsilon^{(i)} \\sim \\mathcal{N}(0, \\sigma^2)$.\" I.e.\n",
            "The notation \" $p(y|x; \\theta)$ \" indicates a parameter (\" $p(y|x, \\theta)$ \").\n",
            "Keep \"foo\" $x$ \"bar\" and `$x$ 's` and \\$x 's and $a$ is Bob's $b$ 's.\n",
        );
        let expected = concat!(
            "Here, the $x$'s and $\\theta_j$’s are features.\n",
            "Note that the superscript “$(i)$” is an index.\n",
            "We write this as \"$\\epsilon^{(i)} \\sim \\mathcal{N}(0, \\sigma^2)$.\" I.e.\n",
            "The notation \"$p(y|x; \\theta)$\" indicates a parameter (\"$p(y|x, \\theta)$\").\n",
            "Keep \"foo\" $x$ \"bar\" and `$x$ 's` and \\$x 's and $a$ is Bob's $b$'s.\n",
        );
        let (out, report) = analyze(input, "", true);
        assert_eq!(out, expected);
        assert!(report["spacing"].as_u64().unwrap() >= 9);
        assert_eq!(analyze(&out, "", true).0, out);
        assert_eq!(analyze(&out, "", true).1["spacing"], 0);
    }

    #[test]
    fn a_sentence_in_parentheses_keeps_its_period() {
        let input = concat!(
            "Its number of bedrooms. (In general, see (1.1) for details. We take features as given.)\n",
            "See $x$. (Here, $y$ is fixed.)\n",
        );
        let (out, report) = analyze(input, "", true);
        assert_eq!(out, input);
        assert_eq!(report["spacing"], 0);
    }

    #[test]
    fn the_authors_punctuation_stays() {
        let input = concat!(
            "$$x_t = \\sqrt{a} x_0. \\tag{14.5}$$\n",
            "$$f(x) = g(x),$$\n",
            "$$\na = b + c.\n$$\n",
            "Use SGD, i.e., step along -g. I.e. update; e.g., $x$. E.g. this (i.e. that).\n",
        );
        let (out, report) = analyze(input, "", true);
        assert_eq!(out, input);
        assert_eq!(report["spacing"], 0);
    }

    #[test]
    fn display_math_formats_aligned_and_handles_em_dash() {
        let input = concat!(
            "- **underfitting**—in which the data shows structure. (Later we formalize this.)\n",
            "$$\\begin{aligned}\\frac{\\partial}{\\partial \\theta_j} J(\\theta) &= a \\\\ &= b \\\\ &= c.\\end{aligned} \\tag{1.2}\\label{eq:ch1-1.2}$$\n",
            "$$\\begin{aligned} A &= \\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\\\ B &= 3 \\end{aligned}$$\n",
        );
        let expected = concat!(
            "- **underfitting**—in which the data shows structure. (Later we formalize this.)\n",
            "$$\n\\begin{aligned}\n  \\frac{\\partial}{\\partial \\theta_j} J(\\theta) &= a \\\\\n  &= b \\\\\n  &= c.\n\\end{aligned}\n\\tag{1.2}\\label{eq:ch1-1.2}\n$$\n",
            "$$\n\\begin{aligned}\n  A &= \\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\\\\n  B &= 3\n\\end{aligned}\n$$\n",
        );
        let (out, report) = analyze(input, "", true);
        assert_eq!(out, expected);
        assert!(report["spacing"].as_u64().unwrap() >= 1);
        assert_eq!(analyze(&out, "", true).0, out);
        assert_eq!(analyze(&out, "", true).1["spacing"], 0);
    }

    #[test]
    fn partial_aligned_displays_expand() {
        let input = concat!(
            "$$\\begin{aligned}\n  a &= b \\\\\n  &= c.\n\\end{aligned} \\tag{1.1}$$\n",
            "Costs $10 (i.e., cheap) and see e.g., [x](y) and \\text{i.e.,} inside $a$.\n",
        );
        let expected = concat!(
            "$$\n\\begin{aligned}\n  a &= b \\\\\n  &= c.\n\\end{aligned}\n\\tag{1.1}\n$$\n",
            "Costs $10 (i.e., cheap) and see e.g., [x](y) and \\text{i.e.,} inside $a$.\n",
        );
        let (out, report) = analyze(input, "", true);
        assert_eq!(out, expected);
        assert!(report["spacing"].as_u64().unwrap() >= 1);
        assert_eq!(analyze(&out, "", true).0, out);
        assert_eq!(analyze(&out, "", true).1["spacing"], 0);
    }
}
