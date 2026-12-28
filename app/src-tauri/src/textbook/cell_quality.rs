//! Textbook PDF alignment, Python cell repair, and formula extraction.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{LazyLock, OnceLock};

use regex::Regex;
use serde_json::{Value, json};
use similar::{DiffOp, TextDiff};
use unicode_normalization::UnicodeNormalization;

use super::continuations::{identifier_hints, layout_repairs, source_checks};
use super::evidence::align_passages;
use super::printed::PdfText;

pub(super) const FENCE: &str = "```";

static PROMPT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:In|Out)\s*\[\d+\]\s*:\s*").unwrap());
static MARGIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.+?\S) {6,}([a-zA-Z_]\w*(?:\(\))?)$").unwrap());
static OUTPUT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:Out\s*\[\d+\]\s*:|(?:\w+: )?torch\.Size\(\[)").unwrap());
static ALG_HEAD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:#+ |\*\*)Algorithm \d").unwrap());
static VISIBLE_CLEAN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`[^`]*`|!\[[^\]]*\]\(.*?\)|\\\$").unwrap());

/// `line` without the `>`s of the `quotes` block quotes it is in.
fn unquoted(mut line: &str, quotes: usize) -> &str {
    for _ in 0..quotes {
        line = line.trim_start().strip_prefix('>').unwrap_or(line);
    }
    line
}

fn find_formulas(visible: &str) -> Vec<(&str, bool)> {
    let mut out = Vec::new();
    let bytes = visible.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'$' {
            i += 1;
            continue;
        }
        let is_display = bytes.get(i + 1) == Some(&b'$');
        let delim = if is_display { "$$" } else { "$" };
        let start = i + delim.len();
        if let Some(rel) = visible[start..].find(delim)
            && rel > 0
        {
            out.push((&visible[start..start + rel], is_display));
            i = start + rel + delim.len();
        } else {
            i = start;
        }
    }
    out
}
static INDEX_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[(\w+)\]").unwrap());
static CALL_RENAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\w+=)(\w+)(\(\w+\))$").unwrap());
static IDENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\w+$").unwrap());
static IDENT_CALL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\w*\(").unwrap());
static WORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b\w+\b").unwrap());
static TABLE_HDR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\| *(\w+) *\| *([a-zA-Z]\w*) +(-?log\w*\(\w+\)) *\|$").unwrap());
static TABLE_VAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:(?:&lt;|&gt;|[<>]))?[\d.]+$").unwrap());
static TABLE_SEP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[ |:-]+$").unwrap());
static NUMERIC_CELL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^ *[-+.\deE]+ *$").unwrap());
static NUMERIC_VAL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[-+.\deE]+$").unwrap());
static QUOTED_TAIL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*'[^']+'[,)]$").unwrap());
static METHOD_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\.\w+_$").unwrap());
static CALL_ONLY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\w+\(\)$").unwrap());
static DOT_METHOD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\.\w+\(\)\s*$").unwrap());
static WORD_OR_CALL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\w.]+(?:\(\))?$").unwrap());
static DOTTED_CALL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\w.]+\(\)").unwrap());
static OP_LEAD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:[<>]=?|==|!=) ").unwrap());
static QUOTE_CLOSE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^["']\);?$"#).unwrap());
static BOLD_VAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*(\w+)").unwrap());
static PIPE_SEP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[| :\-]+$").unwrap());

/// A code line the PDF doesn't print.
pub(super) const LINE_UNMATCHED: &str = "PDF line unmatched";
/// A code line the PDF prints with what looks like a margin note at its end.
pub(super) const PROBABLE_MARGIN: &str = "probable margin";

pub(super) struct Request<'a> {
    pub text: &'a str,
    pub pdf: &'a PdfText,
    pub ranges: &'a [Value],
    pub unwrap: bool,
    pub structure: bool,
    pub code: bool,
}

pub(super) fn has_prompt(line: &str) -> bool {
    (line.starts_with("In") || line.starts_with("Out")) && PROMPT_RE.is_match(line)
}

pub(super) fn strip_prompt(line: &str) -> &str {
    if !(line.starts_with("In") || line.starts_with("Out")) {
        return line;
    }
    PROMPT_RE.find(line).map_or(line, |m| &line[m.end()..])
}

fn prompt_end(line: &str) -> usize {
    if !(line.starts_with("In") || line.starts_with("Out")) {
        return 0;
    }
    PROMPT_RE.find(line).map_or(0, |m| m.end())
}

fn has_code_punct(s: &str) -> bool {
    s.bytes()
        .any(|b| matches!(b, b'(' | b')' | b'[' | b']' | b'='))
}

fn is_output_line(s: &str) -> bool {
    (s.starts_with("Out") || s.contains("torch.Size([")) && OUTPUT_RE.is_match(s)
}

pub(super) fn letters(text: &str) -> String {
    if text.is_ascii() {
        let mut out = String::with_capacity(text.len());
        for b in text.bytes() {
            if b.is_ascii_alphanumeric() {
                out.push(b.to_ascii_lowercase() as char);
            }
        }
        return out;
    }
    text.nfkc()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}

pub(super) fn compact(line: &str) -> String {
    let mut s = line.trim();
    if s.starts_with("In") || s.starts_with("Out") {
        s = strip_prompt(s);
    }
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_whitespace() {
            continue;
        }
        match c {
            '−' => out.push('-'),
            '∼' => out.push('~'),
            _ => out.push(c),
        }
    }
    out
}

/// Fenced blocks as `FenceState` reads them, but indented by three spaces at most, and with
/// long, tilde and unclosed fences "protected".
pub(super) fn blocks(lines: &[String]) -> Vec<(usize, usize, String)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let raw = lines[i].as_bytes();
        let mut lead = 0;
        while lead < 3 && raw.get(lead) == Some(&b' ') {
            lead += 1;
        }
        let Some(&fence_byte) = raw.get(lead) else {
            i += 1;
            continue;
        };
        if fence_byte != b'`' && fence_byte != b'~' {
            i += 1;
            continue;
        }
        let mut fence_len = 0;
        while raw.get(lead + fence_len) == Some(&fence_byte) {
            fence_len += 1;
        }
        if fence_len < 3 {
            i += 1;
            continue;
        }
        let fence_char = fence_byte as char;
        let info = lines[i][lead + fence_len..].trim();
        let start = i;
        i += 1;
        while i < lines.len() {
            let stripped = lines[i].trim();
            if stripped.len() >= fence_len && stripped.bytes().all(|b| b == fence_byte) {
                break;
            }
            i += 1;
        }
        let lang = if fence_char == '`' && fence_len == 3 && i < lines.len() {
            info.to_owned()
        } else {
            "protected".to_owned()
        };
        out.push((start, i, lang));
        i += 1;
    }
    out
}

fn trim_slice(body: &[String]) -> &[String] {
    let mut start = 0;
    let mut end = body.len();
    while start < end && body[start].trim().is_empty() {
        start += 1;
    }
    while end > start && body[end - 1].trim().is_empty() {
        end -= 1;
    }
    &body[start..end]
}

fn delim_error(code: &str) -> Option<String> {
    let mut stack: Vec<u8> = Vec::new();
    let bytes = code.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'\'' || b == b'"' {
            let quote = b;
            let triple = bytes.get(i..i + 3) == Some(&[quote, quote, quote]);
            i += if triple { 3 } else { 1 };
            let mut closed = false;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if triple {
                    if bytes.get(i..i + 3) == Some(&[quote, quote, quote]) {
                        i += 3;
                        closed = true;
                        break;
                    }
                    i += 1;
                } else {
                    if bytes[i] == quote {
                        i += 1;
                        closed = true;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        return Some("unterminated string literal".to_owned());
                    }
                    i += 1;
                }
            }
            if !closed {
                return Some("unterminated string literal".to_owned());
            }
            continue;
        }
        match b {
            b'(' | b'[' | b'{' => stack.push(b),
            b')' | b']' | b'}' => {
                let expected = match b {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                match stack.pop() {
                    Some(open) if open == expected => {}
                    Some(open) => {
                        let name = |c: u8| match c {
                            b'(' | b')' => "parenthesis",
                            b'[' | b']' => "bracket",
                            _ => "brace",
                        };
                        return Some(format!(
                            "closing {} '{}' does not match opening parenthesis '{}'",
                            name(b),
                            b as char,
                            open as char
                        ));
                    }
                    None => return Some(format!("unmatched '{}'", b as char)),
                }
            }
            _ => {}
        }
        i += 1;
    }
    stack
        .last()
        .map(|&open| format!("'{}' was never closed", open as char))
}

/// Fast native Python syntax check matching the error categories used by `join`, `normalize`, and `analyze`.
pub(super) fn python_syntax(body: &[&str]) -> Option<String> {
    let mut start = 0;
    let mut end = body.len();
    while start < end && body[start].trim().is_empty() {
        start += 1;
    }
    while end > start && body[end - 1].trim().is_empty() {
        end -= 1;
    }
    if start == end {
        return None;
    }
    let trimmed = &body[start..end];
    let mut lines: Vec<&str> = Vec::with_capacity(trimmed.len());
    for (idx, &raw) in trimmed.iter().enumerate() {
        let l = if idx == 0 { strip_prompt(raw) } else { raw };
        if l.starts_with("%%capture") || l.starts_with("!pip ") {
            lines.push("");
        } else {
            lines.push(l);
        }
    }
    let code = lines.join("\n");
    if let Some(err) = delim_error(&code) {
        return Some(err);
    }
    if let Some((last_idx, last_line)) = lines
        .iter()
        .enumerate()
        .rev()
        .find(|(_, l)| !l.trim().is_empty())
        && let Some(kw) = last_line
            .trim()
            .strip_suffix(':')
            .and_then(|s| s.split_whitespace().next())
        && matches!(
            kw,
            "def"
                | "class"
                | "if"
                | "elif"
                | "else"
                | "for"
                | "while"
                | "try"
                | "except"
                | "finally"
                | "with"
                | "async"
                | "match"
                | "case"
        )
    {
        return Some(format!(
            "expected an indented block after '{kw}' statement on line {}",
            last_idx + 1
        ));
    }
    let tree = orchid_cells::syntax_tree("py", &code)?;
    let root = tree.root_node();
    if root.has_error() {
        let first_non_empty = lines
            .iter()
            .find(|l| !l.trim().is_empty())
            .copied()
            .unwrap_or("");
        if first_non_empty.starts_with(' ') || first_non_empty.starts_with('\t') {
            return Some("unexpected indent".to_owned());
        }
        return Some("invalid syntax".to_owned());
    }
    // Check semantic errors that CPython's `compile()` catches beyond grammar parsing.
    if !code.contains("return") && !code.contains("break") && !code.contains("continue") {
        return None;
    }
    let mut cursor = root.walk();
    let mut fn_depth = 0u32;
    let mut loop_depth = 0u32;
    let mut depth_stack: Vec<(bool, bool)> = Vec::new();
    loop {
        let kind = cursor.node().kind();
        if kind == "return_statement" && fn_depth == 0 {
            return Some("'return' outside function".to_owned());
        }
        if (kind == "break_statement" || kind == "continue_statement") && loop_depth == 0 {
            return Some(format!(
                "'{}' outside loop",
                kind.trim_end_matches("_statement")
            ));
        }
        let enter_fn = matches!(kind, "function_definition" | "lambda");
        let enter_loop = matches!(kind, "for_statement" | "while_statement");
        if cursor.goto_first_child() {
            depth_stack.push((enter_fn, enter_loop));
            fn_depth += u32::from(enter_fn);
            loop_depth += u32::from(enter_loop);
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return None;
            }
            if let Some((was_fn, was_loop)) = depth_stack.pop() {
                fn_depth -= u32::from(was_fn);
                loop_depth -= u32::from(was_loop);
            }
        }
    }
}

pub(super) fn difflib_ratio(a: &str, b: &str) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    TextDiff::from_chars(a, b).ratio() as f64
}

fn difflib_opcodes(a: &str, b: &str) -> (f64, Vec<(usize, usize, String)>) {
    let bc: Vec<char> = b.chars().collect();
    let diff = TextDiff::from_chars(a, b);
    let ratio = diff.ratio() as f64;
    let mut changes = Vec::new();
    for op in diff.ops() {
        match *op {
            DiffOp::Equal { .. } => {}
            DiffOp::Delete {
                old_index, old_len, ..
            } => changes.push((old_index, old_index + old_len, String::new())),
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => changes.push((
                old_index,
                old_index,
                bc[new_index..new_index + new_len].iter().collect(),
            )),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => changes.push((
                old_index,
                old_index + old_len,
                bc[new_index..new_index + new_len].iter().collect(),
            )),
        }
    }
    (ratio, changes)
}

fn is_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first == '_' || first.is_alphabetic()) && chars.all(|c| c == '_' || c.is_alphanumeric())
}

pub(super) struct PdfSource {
    lines: HashMap<String, usize>,
    wrapped: HashMap<String, usize>,
    margin_labels: HashMap<String, (usize, String)>,
    layout: HashMap<String, Vec<(usize, usize, usize)>>,
    pages: Vec<Vec<String>>,
    margin: Vec<String>,
    flat: String,
    statements: OnceLock<Statements>,
    index: HashMap<String, HashSet<String>>,
}

/// The PDF's lines without what a formatter changes, run together page by page.
#[derive(Default)]
struct Statements {
    text: String,
    /// Where each line begins, and where the last one ends.
    edges: Vec<usize>,
}

impl Statements {
    fn build(pages: &[Vec<String>]) -> Self {
        let mut all = Self::default();
        for page in pages {
            for line in page {
                all.edges.push(all.text.len());
                push_unformatted(&mut all.text, line.chars());
            }
            all.edges.push(all.text.len());
            all.text.push('\x0c');
        }
        all
    }

    /// Whether whole lines of one page print `statement`.
    fn print(&self, statement: &str) -> bool {
        let edge = |at: usize| self.edges.binary_search(&at).is_ok();
        self.text
            .match_indices(statement)
            .any(|(at, _)| edge(at) && edge(at + statement.len()))
    }
}

/// Appends code without spaces, quote style or trailing commas.
fn push_unformatted(out: &mut String, code: impl Iterator<Item = char>) {
    for c in code.filter(|c| !c.is_whitespace()) {
        if matches!(c, ')' | ']' | '}') && out.ends_with(',') {
            out.pop();
        }
        out.push(match c {
            '\'' | '‘' | '’' | '“' | '”' => '"',
            '−' => '-',
            '∼' => '~',
            _ => c,
        });
    }
}

/// The bracketed statement around `at`, which a formatter may have wrapped.
fn statement(body: &[String], at: usize) -> String {
    let depth = |line: &String| {
        line.chars().fold(0i32, |d, c| match c {
            '(' | '[' | '{' => d + 1,
            ')' | ']' | '}' => d - 1,
            _ => d,
        })
    };
    let (mut start, mut end) = (0, body.len());
    let mut open = 0;
    for (i, line) in body.iter().enumerate() {
        if open <= 0 {
            open = 0;
            start = i;
        }
        open += depth(line);
        if open <= 0 && i >= at {
            end = i + 1;
            break;
        }
    }
    let mut out = String::new();
    push_unformatted(&mut out, body[start..end].iter().flat_map(|l| l.chars()));
    out
}

impl PdfSource {
    pub(super) fn build(pdf: &str) -> Self {
        let mut lines: HashMap<String, usize> = HashMap::new();
        let mut wrapped: HashMap<String, usize> = HashMap::new();
        let mut margin_labels: HashMap<String, (usize, String)> = HashMap::new();
        let mut layout: HashMap<String, Vec<(usize, usize, usize)>> = HashMap::new();
        let mut pages: Vec<Vec<String>> = Vec::new();
        let mut margin: Vec<String> = Vec::new();
        let mut index: HashMap<String, HashSet<String>> = HashMap::new();
        let flat: String = pdf.chars().filter(|c| !c.is_whitespace()).collect();

        for (p_idx, text) in pdf.split('\x0c').enumerate() {
            let page = p_idx + 1;
            let mut keys: Vec<String> = Vec::new();
            let mut previous = String::new();
            let mut prior = String::new();
            let mut edge = String::new();

            for line in text.lines() {
                let rtrimmed = line.trim_end();
                if rtrimmed.chars().count() >= 70
                    && let Some(last) = rtrimmed.split_whitespace().last()
                {
                    edge.push_str(last);
                }
                let key = compact(line);
                let stripped = line.trim();
                let is_p = (stripped.starts_with("In") || stripped.starts_with("Out"))
                    && has_prompt(stripped);
                if !previous.is_empty()
                    && !key.is_empty()
                    && !is_p
                    && (previous.ends_with(['(', '[', ',', '=', '+', '-', '*', '/'])
                        || key.starts_with([')', ']', '=', '>', '<', '\'', '"']))
                {
                    wrapped.entry(format!("{previous}{key}")).or_insert(page);
                    if !prior.is_empty()
                        && previous.starts_with([')', ']'])
                        && key.starts_with([')', ']'])
                    {
                        wrapped
                            .entry(format!("{prior}{previous}{key}"))
                            .or_insert(page);
                    }
                }
                prior = previous;
                previous = key.clone();
                if line.chars().count() >= 70
                    && line.contains("      ")
                    && let Some(m) = MARGIN_RE.captures(rtrimmed)
                {
                    let g2 = m.get(2).unwrap();
                    if rtrimmed[..g2.start()].chars().count() >= 68 {
                        margin_labels
                            .entry(compact(&m[1]))
                            .or_insert_with(|| (page, g2.as_str().to_owned()));
                    }
                }
                if !key.is_empty() {
                    let indent_col = line.chars().count() - line.trim_start().chars().count();
                    layout
                        .entry(key.clone())
                        .or_default()
                        .push((page, keys.len(), indent_col));
                    keys.push(key.clone());
                }
                let klen = key.chars().count();
                if (5..=400).contains(&klen)
                    && (has_code_punct(&key) || line.contains(" import ") || is_p)
                {
                    lines.entry(key.clone()).or_insert(page);
                    let first6: String = key.chars().take(6).collect();
                    let last6: String = key.chars().skip(klen.saturating_sub(6)).collect();
                    index.entry(first6).or_default().insert(key.clone());
                    index.entry(last6).or_default().insert(key);
                }
            }
            margin.push(edge);
            pages.push(keys);
        }

        Self {
            lines,
            wrapped,
            margin_labels,
            layout,
            pages,
            margin,
            flat,
            statements: OnceLock::new(),
            index,
        }
    }

    fn layout_run(&self, rows: &[String]) -> Option<Vec<usize>> {
        let keys: Vec<String> = rows
            .iter()
            .filter(|x| !x.trim().is_empty())
            .map(|x| compact(x))
            .collect();
        if keys.is_empty() {
            return None;
        }
        let mut runs = Vec::new();
        for &(page, start, _) in self.layout.get(&keys[0])? {
            let page_rows = &self.pages[page - 1];
            if page_rows.len() >= start + keys.len() && page_rows[start..start + keys.len()] == keys
            {
                let cols: Vec<usize> = keys
                    .iter()
                    .enumerate()
                    .filter_map(|(j, key)| {
                        self.layout
                            .get(key)?
                            .iter()
                            .find(|&&(p, n, _)| p == page && n == start + j)
                            .map(|&(_, _, col)| col)
                    })
                    .collect();
                if cols.len() == keys.len() {
                    runs.push(cols);
                }
            }
        }
        (runs.len() == 1).then(|| runs.into_iter().next().unwrap())
    }

    fn continuation(&self, left: &[String], right: &[String]) -> Option<Vec<String>> {
        if right.is_empty()
            || has_prompt(&right[0])
            || !left.iter().any(|l| l.starts_with("for "))
            || left.len() < 2
        {
            return None;
        }
        let left_refs: Vec<&str> = left.iter().map(String::as_str).collect();
        let right_refs: Vec<&str> = right.iter().map(String::as_str).collect();
        if !left.last()?.starts_with("    ")
            || python_syntax(&left_refs).is_some()
            || python_syntax(&right_refs).is_some()
        {
            return None;
        }
        let l_last = left.last()?;
        let r_first = &right[0];
        let l_idx: HashSet<&str> = INDEX_TOKEN_RE
            .captures_iter(l_last)
            .map(|c| c.get(1).unwrap().as_str())
            .collect();
        let r_idx: HashSet<&str> = INDEX_TOKEN_RE
            .captures_iter(r_first)
            .map(|c| c.get(1).unwrap().as_str())
            .collect();
        if l_idx.is_empty() || r_idx.is_empty() {
            return None;
        }
        let prev = &left[left.len() - 2];
        if !l_idx
            .intersection(&r_idx)
            .any(|idx| prev.contains(&format!("for {idx} in ")))
        {
            return None;
        }
        let rows = self.layout_run(right)?;
        if rows.iter().copied().min() != Some(rows[0]) {
            return None;
        }
        let key = compact(l_last);
        let r_key = compact(r_first);
        for &(page, start, col) in self.layout.get(&key)? {
            if start + 1 == self.pages[page - 1].len()
                && page < self.pages.len()
                && self.pages[page].iter().take(3).any(|s| s == &r_key)
                && col.abs_diff(rows[0]) <= 1
            {
                let mut out = left.to_vec();
                out.extend(indent_lines(right, 4));
                return Some(out);
            }
        }
        None
    }

    fn correction(
        &self,
        line: &str,
        code_counts: &HashMap<&str, usize>,
    ) -> Option<(String, usize)> {
        let key = compact(line);
        let klen = key.chars().count();
        if !(12..=240).contains(&klen) || self.lines.contains_key(&key) || line.contains('#') {
            return None;
        }
        if line.contains(r"\%")
            && line
                .rsplit_once(r"\%")
                .is_some_and(|(_, r)| r.contains('%'))
        {
            let literal = line.replace(r"\%", "%");
            let lit_key = compact(&literal);
            if let Some(&page) = self.lines.get(&lit_key) {
                return Some((literal, page));
            }
        }
        if self.flat.contains(&key) && !key.ends_with([']', ')']) {
            return None;
        }
        let first6: String = key.chars().take(6).collect();
        let last6: String = key.chars().skip(klen.saturating_sub(6)).collect();
        let first_set = self.index.get(&first6);
        let last_set = (last6 != first6).then(|| self.index.get(&last6)).flatten();
        let kc: Vec<char> = key.chars().collect();
        let call_rename = CALL_RENAME_RE.captures(&key);
        let kc_bytes = key.as_bytes();
        let mut kc_hist: Option<[u16; 256]> = None;
        let mut matches: Vec<(String, usize)> = Vec::new();
        let cand_iter = first_set.into_iter().flat_map(|s| s.iter()).chain(
            last_set
                .into_iter()
                .flat_map(|s| s.iter())
                .filter(|o| first_set.is_none_or(|f| !f.contains(*o))),
        );
        for other in cand_iter {
            let other = other.as_str();
            if key.matches("[:,0]").count() >= 2 && key.replace("[:,0]", "[:]") == other {
                matches.push((line.replace("[:,0]", "[:]"), self.lines[other]));
                continue;
            }
            if key.is_ascii() && other.is_ascii() {
                let ob = other.as_bytes();
                if kc_bytes.len().abs_diff(ob.len()) > 2 {
                    continue;
                }
                if call_rename.is_none() {
                    let pre = kc_bytes
                        .iter()
                        .zip(ob.iter())
                        .take_while(|(x, y)| x == y)
                        .count();
                    let suf = kc_bytes[pre..]
                        .iter()
                        .rev()
                        .zip(ob[pre..].iter().rev())
                        .take_while(|(x, y)| x == y)
                        .count();
                    if pre + suf + 2 < kc_bytes.len().min(ob.len()) {
                        continue;
                    }
                }
                let kh = kc_hist.get_or_insert_with(|| {
                    let mut h = [0u16; 256];
                    for &b in kc_bytes {
                        h[b as usize] += 1;
                    }
                    h
                });
                let mut oc_hist = [0u16; 256];
                for &b in ob {
                    oc_hist[b as usize] += 1;
                }
                let mut common = 0usize;
                for i in 0..256 {
                    common += kh[i].min(oc_hist[i]) as usize;
                }
                if (2 * common) as f64 / ((kc_bytes.len() + ob.len()) as f64) < 0.93 {
                    continue;
                }
            }
            let oc: Vec<char> = other.chars().collect();
            if kc.len().abs_diff(oc.len()) > 2 {
                continue;
            }
            let (ratio, changes) = difflib_opcodes(&key, other);
            if ratio < 0.93 {
                continue;
            }
            if changes.len() > 1
                && let Some(call) = &call_rename
                && other.starts_with(&call[1])
                && other.ends_with(&call[3])
            {
                let old = &call[2];
                let name = &other[call[1].len()..other.len() - call[3].len()];
                if is_ident(name)
                    && code_counts.contains_key(name)
                    && line.matches(old).count() == 1
                {
                    matches.push((line.replace(old, name), self.lines[other]));
                }
            }
            if changes.len() != 1 {
                continue;
            }
            let (a, b, ref new_s) = changes[0];
            let old_slice: String = kc[a..b].iter().collect();
            if new_s.is_empty()
                && (b == kc.len() || old_slice.chars().any(|c| "<>=+-*/".contains(c)))
            {
                continue;
            }
            if new_s.chars().count().max(b - a) > 2
                || new_s
                    .chars()
                    .chain(old_slice.chars())
                    .any(|c| "'\"#;\n".contains(c))
            {
                continue;
            }
            let combined = format!("{old_slice}{new_s}");
            if !combined.is_empty() && combined.chars().all(|c| c.is_ascii_digit()) {
                let prev_ch = (a > 0).then(|| kc[a - 1]);
                let next_ch = kc.get(b).copied();
                if !(matches!(prev_ch, Some(':' | ','))
                    && matches!(next_ch, Some(':' | ']'))
                    && new_s.is_empty())
                {
                    continue;
                }
            }
            let has_alpha = combined.chars().any(char::is_alphabetic);
            if has_alpha {
                let tail_other: String = oc[a..].iter().collect();
                let tail_key: String = kc[b..].iter().collect();
                let cand_name = tail_other.split(',').next().unwrap_or("");
                let allowed = line.contains(" import ")
                    || (!old_slice.is_empty()
                        && !new_s.is_empty()
                        && code_counts.contains_key(cand_name))
                    || IDENT_CALL_RE.is_match(&tail_key)
                    || (!new_s.is_empty() && line.contains(&format!("for {new_s} in")));
                if !allowed {
                    continue;
                }
            }
            if let Some((lhs_part, _)) = key.split_once('=')
                && a < lhs_part.chars().count()
                && IDENT_RE.is_match(lhs_part)
            {
                continue;
            }
            let offset = prompt_end(line);
            let mut pos: Vec<usize> = line[offset..]
                .char_indices()
                .filter(|(_, c)| !c.is_whitespace())
                .map(|(idx, _)| offset + idx)
                .collect();
            pos.push(line.len());
            if pos.len() != kc.len() + 1 {
                continue;
            }
            let prefix = &line[..pos[a]];
            if prefix.matches('\'').count() % 2 == 1 || prefix.matches('"').count() % 2 == 1 {
                continue;
            }
            let proposal = format!("{}{new_s}{}", prefix, &line[pos[b]..]);
            if compact(&proposal) == other {
                matches.push((proposal, self.lines[other]));
            }
        }
        (matches.len() == 1).then(|| matches.into_iter().next().unwrap())
    }
}

fn indent_lines(body: &[String], n: usize) -> Vec<String> {
    let pad = " ".repeat(n);
    body.iter()
        .map(|x| {
            if x.is_empty() {
                String::new()
            } else {
                format!("{pad}{x}")
            }
        })
        .collect()
}

fn normalize_cell(body: &[String], known_err: Option<&str>) -> Vec<String> {
    if body.is_empty() || !has_prompt(&body[0]) {
        return body.to_vec();
    }
    let Some(err) = known_err else {
        return body.to_vec();
    };
    if !err.contains("indent") {
        return body.to_vec();
    }
    let mut indents: BTreeSet<usize> = BTreeSet::new();
    for x in &body[1..] {
        if !x.trim().is_empty() {
            indents.insert(x.len() - x.trim_start_matches(' ').len());
        }
    }
    for n in indents {
        if n == 0 || n > 12 {
            continue;
        }
        let pad = " ".repeat(n);
        let mut trial = Vec::with_capacity(body.len());
        trial.push(body[0].clone());
        for x in &body[1..] {
            trial.push(x.strip_prefix(&pad).unwrap_or(x).to_owned());
        }
        let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
        if python_syntax(&t_refs).is_none() {
            return trial;
        }
    }
    body.to_vec()
}

fn join_cells(left: &[String], right: &[String], source: &PdfSource) -> Option<Vec<String>> {
    if right.is_empty() || has_prompt(&right[0]) {
        return None;
    }
    let l_refs: Vec<&str> = left.iter().map(String::as_str).collect();
    let r_refs: Vec<&str> = right.iter().map(String::as_str).collect();
    let l_err = python_syntax(&l_refs);
    let r_err = python_syntax(&r_refs);
    if l_err.is_none() && r_err.is_none() {
        return None;
    }
    if left.last().is_some_and(|l| l.ends_with(':')) {
        if right.len() > 1 && is_ident(right.last().unwrap()) {
            let mut trial = left.to_vec();
            trial.extend(indent_lines(&right[..right.len() - 1], 4));
            trial.push(right.last().unwrap().clone());
            let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
            if python_syntax(&t_refs).is_none() {
                return Some(trial);
            }
        }
        for end in (1..=right.len()).rev() {
            let mut trial = left.to_vec();
            trial.extend(indent_lines(&right[..end], 4));
            trial.extend(right[end..].iter().cloned());
            let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
            if python_syntax(&t_refs).is_none() {
                return Some(trial);
            }
        }
    }
    if strip_prompt(&left[0]).starts_with("def ")
        && r_err
            .as_deref()
            .is_some_and(|e| e.contains("outside function"))
    {
        let mut trial = left.to_vec();
        trial.extend(indent_lines(right, 4));
        let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
        if python_syntax(&t_refs).is_none() {
            return Some(trial);
        }
    }
    if l_err
        .as_deref()
        .is_some_and(|e| e.contains("never closed") || e.contains("unexpected EOF"))
    {
        if left.last().is_some_and(|l| l.starts_with("    "))
            && left.iter().any(|x| x.starts_with("for "))
            && let Some(rows) = source.layout_run(right)
            && rows.len() == right.len()
        {
            let base = *rows.iter().min().unwrap();
            let mut trial = left.to_vec();
            for (line, &col) in right.iter().zip(rows.iter()) {
                if col == base + 4 && !line.starts_with(' ') {
                    trial.push(format!("    {line}"));
                } else {
                    trial.push(line.clone());
                }
            }
            let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
            if python_syntax(&t_refs).is_none() {
                return Some(trial);
            }
        }
        let mut trial = left.to_vec();
        trial.extend(right.iter().cloned());
        let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
        if python_syntax(&t_refs).is_none() {
            return Some(trial);
        }
        for (j, line) in right.iter().enumerate() {
            if line.ends_with("):") && j + 1 < right.len() {
                let stop = right[j + 2..]
                    .iter()
                    .position(String::is_empty)
                    .map_or(right.len(), |p| j + 2 + p);
                let mut t = left.to_vec();
                t.extend(right[..j + 1].iter().cloned());
                t.extend(indent_lines(&right[j + 1..stop], 4));
                t.extend(right[stop..].iter().cloned());
                let refs: Vec<&str> = t.iter().map(String::as_str).collect();
                if python_syntax(&refs).is_none() {
                    return Some(t);
                }
            }
        }
    }
    None
}

fn repair_table(lines: &[String], i: usize) -> Option<(usize, Vec<String>)> {
    if !lines[i].starts_with('|') || lines[i].contains(r"\|") {
        return None;
    }
    if let Some(m) = TABLE_HDR_RE.captures(&lines[i])
        && i + 1 < lines.len()
    {
        let values: Vec<&str> = lines[i + 1]
            .trim_matches(|c| c == '|' || c == ' ')
            .split_whitespace()
            .collect();
        if values.len() == 4
            && values[2] == "|"
            && [values[0], values[1], values[3]]
                .iter()
                .all(|v| TABLE_VAL_RE.is_match(v))
        {
            return Some((
                2,
                vec![
                    String::new(),
                    format!("| {} | {} | {} |", &m[1], &m[2], &m[3]),
                    "| --- | --- | --- |".to_owned(),
                    format!("| {} | {} | {} |", values[0], values[1], values[3]),
                ],
            ));
        }
    }
    if i >= 4
        && i + 1 < lines.len()
        && lines[i - 1].is_empty()
        && lines[i - 2].starts_with('|')
        && TABLE_SEP_RE.is_match(&lines[i + 1])
    {
        let is_numeric = |row: &str| {
            let vals: Vec<&str> = row.trim_matches('|').split('|').collect();
            vals.len() >= 3 && vals[1..].iter().all(|x| NUMERIC_CELL_RE.is_match(x))
        };
        if is_numeric(&lines[i - 2])
            && is_numeric(&lines[i])
            && lines[i - 2].matches('|').count() == lines[i].matches('|').count()
        {
            return Some((2, vec![lines[i].clone()]));
        }
    }
    None
}

fn token_stream(rows: &[String]) -> String {
    let mut out = String::new();
    for r in rows {
        out.push_str(&compact(r));
    }
    out
}

pub(super) fn analyze(req: &Request<'_>) -> Value {
    let mut lines: Vec<String> = req.text.split('\n').map(str::to_owned).collect();
    let regions = blocks(&lines);
    let mut protected = vec![false; lines.len()];
    for &(i, j, _) in &regions {
        for slot in &mut protected[i..=j.min(lines.len().saturating_sub(1))] {
            *slot = true;
        }
    }
    let mut stats: HashMap<String, i64> = HashMap::new();
    let mut issues: Vec<Value> = Vec::new();
    let mut edits: Vec<(usize, usize, Vec<String>)> = Vec::new();
    let mut evidence: Vec<Value> = Vec::new();
    let mut formulas: Vec<Value> = Vec::new();
    let mut decisions: Vec<Value> = Vec::new();
    let mut pdf_layout: Vec<Value> = Vec::new();

    let mut notebook_lines: HashSet<usize> = HashSet::new();
    for region in req.ranges {
        let start = region["start"].as_u64().unwrap_or(1) as usize;
        let end = region["end"].as_u64().unwrap_or(1) as usize;
        for i in start.saturating_sub(1)..end.saturating_sub(1) {
            notebook_lines.insert(i);
        }
    }
    let need_source = !notebook_lines.is_empty() || regions.iter().any(|(_, _, k)| k == "python");
    let source = need_source.then(|| req.pdf.cells());
    let all_python_code = if source.is_some() {
        regions
            .iter()
            .filter(|(_, _, k)| k == "python")
            .map(|&(i, j, _)| lines[i + 1..j.min(lines.len())].join("\n"))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    let mut code_counts: HashMap<&str, usize> = HashMap::new();
    let mut assigned_counts: HashMap<&str, usize> = HashMap::new();
    if source.is_some() {
        for m in WORD_RE.find_iter(&all_python_code) {
            *code_counts.entry(m.as_str()).or_default() += 1;
        }
        // Track names assigned with `=` (matching `\bname\s*=` in Python's correction check).
        for line in all_python_code.lines() {
            if let Some((lhs, _)) = line.split_once('=')
                && let Some(name) = lhs.split_whitespace().last()
                && !name.is_empty()
                && !lhs.ends_with(['!', '<', '>', '='])
            {
                let clean = name.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
                if !clean.is_empty() {
                    *assigned_counts.entry(clean).or_default() += 1;
                }
            }
        }
    }

    let mut consumed: HashSet<usize> = HashSet::new();
    for (index, &(i, j, ref lang)) in regions.iter().enumerate() {
        let session = notebook_lines.contains(&i);
        let j_clamped = j.min(lines.len());
        if j_clamped <= i + 1 {
            continue;
        }
        let body_raw = &lines[i + 1..j_clamped];
        if !matches!(lang.as_str(), "" | "python" | "text") {
            continue;
        }
        let body = trim_slice(body_raw);
        if body.is_empty() {
            continue;
        }
        let first = &body[0];
        let output = is_output_line(first);
        if session && output && lang != "text" {
            *stats.entry("outputTags".to_owned()).or_default() += 1;
            edits.push((i, i + 1, vec![format!("{FENCE}text")]));
        }
        if session
            && lang == "text"
            && first.starts_with("Out")
            && body.last().is_some_and(|l| l.ends_with(','))
            && index + 1 < regions.len()
        {
            let (a, b, ref kind) = regions[index + 1];
            let b_clamped = b.min(lines.len());
            if a == j + 2
                && j + 1 < lines.len()
                && lines[j + 1].is_empty()
                && kind == "python"
                && b_clamped > a + 1
            {
                let tail = trim_slice(&lines[a + 1..b_clamped]);
                if !tail.is_empty() && tail.iter().all(|t| QUOTED_TAIL_RE.is_match(t)) {
                    let mut combined: Vec<&str> = body.iter().map(String::as_str).collect();
                    combined.extend(tail.iter().map(String::as_str));
                    if python_syntax(&combined).is_none() {
                        edits.push((j, b, tail.to_vec()));
                        *stats.entry("mergedCells".to_owned()).or_default() += 1;
                        consumed.insert(a);
                    }
                }
            }
        }
        if lang == "text" || output {
            if session
                && body.len() == 1
                && j + 3 < lines.len()
                && lines[j + 1].is_empty()
                && lines[j + 2].starts_with("|  |")
                && PIPE_SEP_RE.is_match(&lines[j + 3])
                && let Some(src) = &source
            {
                let label = strip_prompt(first);
                let row = &lines[j + 2];
                let cells: String = row
                    .chars()
                    .filter(|c| *c != '|' && !c.is_whitespace())
                    .collect();
                if IDENT_RE.is_match(label) && src.flat.contains(&format!("{label}{cells}")) {
                    let mut replacement = Vec::new();
                    if has_prompt(first) {
                        let p_idx = first.find(label).unwrap_or(0);
                        replacement.push(lines[i].clone());
                        replacement.push(first[..p_idx].trim_end().to_owned());
                        replacement.push(FENCE.to_owned());
                        replacement.push(String::new());
                    }
                    replacement.push(format!("| {label}{}", &row[2..]));
                    edits.push((i, j + 3, replacement));
                    *stats.entry("tableRepairs".to_owned()).or_default() += 1;
                    continue;
                }
            }
            if session
                && body.len() == 1
                && i >= 2
                && lines[i - 2].starts_with('|')
                && lines[i - 1].is_empty()
            {
                let values: Vec<&str> = first.split_whitespace().collect();
                if values.len() >= 3
                    && values.len() == lines[i - 2].matches('|').count().saturating_sub(1)
                    && values.iter().all(|x| NUMERIC_VAL_RE.is_match(x))
                {
                    edits.push((i - 1, j + 1, vec![format!("| {} |", values.join(" | "))]));
                    *stats.entry("tableRepairs".to_owned()).or_default() += 1;
                }
            }
            continue;
        }
        if lang != "python" && !(lang.is_empty() && session && has_prompt(first)) {
            continue;
        }
        *stats.entry("python".to_owned()).or_default() += 1;
        let body_refs: Vec<&str> = body.iter().map(String::as_str).collect();
        let error = python_syntax(&body_refs);
        if let Some(ref err) = error {
            if body.len() == 1
                && (first.ends_with('?')
                    || first.starts_with("def ")
                    || first.starts_with("return "))
            {
                *stats.entry("fragments".to_owned()).or_default() += 1;
            } else {
                *stats.entry("syntaxErrors".to_owned()).or_default() += 1;
                issues.push(json!([i + 1, err]));
            }
        }
        let start_row = lines[i + 1..j_clamped]
            .iter()
            .position(|l| l == first)
            .map_or(i + 2, |p| i + 2 + p);
        if let Some(src) = &source {
            for (offset, line) in body.iter().enumerate() {
                let row = start_row + offset;
                let following = body.get(offset + 1).map(|s| s.trim()).unwrap_or("");
                let key = compact(line);
                if !src.lines.is_empty()
                    && key.chars().count() >= 10
                    && has_code_punct(&key)
                    && !key.starts_with('#')
                {
                    *stats.entry("compared".to_owned()).or_default() += 1;
                    if src.lines.contains_key(&key) {
                        *stats.entry("matched".to_owned()).or_default() += 1;
                        *stats.entry("exact".to_owned()).or_default() += 1;
                    } else if let Some(&page) = src.wrapped.get(&key).or_else(|| {
                        if !following.is_empty()
                            && (key.ends_with(',') || following.starts_with([')', ']']))
                            && !has_prompt(following)
                        {
                            src.wrapped.get(&format!("{key}{}", compact(following)))
                        } else {
                            None
                        }
                    }) {
                        *stats.entry("matched".to_owned()).or_default() += 1;
                        *stats.entry("wrapped".to_owned()).or_default() += 1;
                        pdf_layout.push(json!([row, page, "wrapped", line]));
                    } else if let Some((page, label)) = src.margin_labels.get(&key) {
                        *stats.entry("probableMargin".to_owned()).or_default() += 1;
                        pdf_layout.push(json!([row, page, PROBABLE_MARGIN, line, label]));
                    } else if src
                        .statements
                        .get_or_init(|| Statements::build(&src.pages))
                        .print(&statement(body, offset))
                    {
                        *stats.entry("matched".to_owned()).or_default() += 1;
                        *stats.entry("reformatted".to_owned()).or_default() += 1;
                    } else {
                        *stats.entry("unmatched".to_owned()).or_default() += 1;
                        issues.push(json!([row, LINE_UNMATCHED, line]));
                    }
                }
            }
        }
        if consumed.contains(&i) || !session || lang != "python" {
            continue;
        }
        let Some(src) = &source else {
            continue;
        };
        if body.len() >= 2
            && METHOD_PREFIX_RE.is_match(first)
            && CALL_ONLY_RE.is_match(&body[1])
            && body[2..]
                .iter()
                .all(|t| t.is_empty() || CALL_ONLY_RE.is_match(t))
        {
            let name = format!(
                "{}_{}()",
                &body[1][..body[1].len() - 2],
                &first[1..first.len() - 1]
            );
            if req.pdf.text().contains(&name) {
                let mut labels = vec![format!("`{name}`")];
                for t in &body[2..] {
                    if !t.is_empty() {
                        labels.push(format!("`{t}`"));
                    }
                }
                edits.push((i, j + 1, vec![labels.join(" ")]));
                *stats.entry("methodLabels".to_owned()).or_default() += 1;
                continue;
            }
        }
        if body.iter().all(|l| DOT_METHOD_RE.is_match(l)) {
            let labels: Vec<String> = body.iter().map(|l| format!("`{}`", l.trim())).collect();
            edits.push((i, j + 1, vec![labels.join(" ")]));
            *stats.entry("methodLabels".to_owned()).or_default() += 1;
            continue;
        }
        if (2..=8).contains(&body.len()) && body.iter().all(|l| WORD_OR_CALL_RE.is_match(l)) {
            let joined: String = body.iter().map(String::as_str).collect();
            let names: Vec<&str> = DOTTED_CALL_RE
                .find_iter(&joined)
                .map(|m| m.as_str())
                .collect();
            let joined_names: String = names.concat();
            if !names.is_empty()
                && joined_names == joined
                && src.margin.iter().any(|edge| edge.contains(&joined))
            {
                let labels = names
                    .iter()
                    .map(|n| format!("`{n}`"))
                    .collect::<Vec<_>>()
                    .join(" ");
                if names.len() == 1
                    && i >= 2
                    && j + 2 < lines.len()
                    && lines[i - 1].is_empty()
                    && lines[j + 1].is_empty()
                    && lines[i - 2].contains(&format!("`{}`", names[0]))
                    && lines[j + 2].chars().next().is_some_and(char::is_lowercase)
                    && lines[i - 2].chars().last().is_some_and(char::is_lowercase)
                {
                    edits.push((
                        i - 2,
                        j + 3,
                        vec![
                            format!("{} {}", lines[i - 2], lines[j + 2]),
                            String::new(),
                            labels,
                        ],
                    ));
                } else {
                    edits.push((i, j + 1, vec![labels]));
                }
                *stats.entry("methodLabels".to_owned()).or_default() += 1;
                continue;
            }
        }
        let mut candidate = normalize_cell(body, error.as_deref());
        if let Some(ref err) = error {
            for k in 1..body.len() {
                if OP_LEAD_RE.is_match(&body[k]) || QUOTE_CLOSE_RE.is_match(body[k].trim()) {
                    let b_trim = body[k].trim();
                    let sep = if b_trim
                        .as_bytes()
                        .first()
                        .is_some_and(|c| matches!(c, b'<' | b'>' | b'!' | b'='))
                    {
                        " "
                    } else {
                        ""
                    };
                    let combined = format!("{}{sep}{b_trim}", body[k - 1].trim_end());
                    let mut trial = Vec::with_capacity(body.len() - 1);
                    trial.extend(body[..k - 1].iter().cloned());
                    trial.push(combined.clone());
                    trial.extend(body[k + 1..].iter().cloned());
                    let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                    let ck = compact(&combined);
                    if python_syntax(&t_refs).is_none()
                        && (src.lines.contains_key(&ck)
                            || src.flat.contains(&ck)
                            || err.contains("unterminated string"))
                    {
                        candidate = trial;
                        break;
                    }
                }
            }
        }
        let mut proofs: Vec<(String, String, usize)> = Vec::new();
        let mut reordered = false;
        let mut end = j;
        let mut right_saved: Vec<String> = Vec::new();
        if index + 1 < regions.len() {
            let (a, b, ref kind) = regions[index + 1];
            let b_clamped = b.min(lines.len());
            if kind == "python"
                && a == j + 2
                && j + 1 < lines.len()
                && lines[j + 1].is_empty()
                && b_clamped > a + 1
            {
                let right = trim_slice(&lines[a + 1..b_clamped]);
                let mut merged = src
                    .continuation(&candidate, right)
                    .or_else(|| join_cells(&candidate, right, src));
                if merged.is_none()
                    && !right.is_empty()
                    && candidate.last().is_some_and(|l| l.ends_with(','))
                    && !has_prompt(&right[0])
                {
                    let mut both = candidate.clone();
                    both.extend(right.iter().cloned());
                    let both_refs: Vec<&str> = both.iter().map(String::as_str).collect();
                    let both_err = python_syntax(&both_refs);
                    let trial = normalize_cell(&both, both_err.as_deref());
                    let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                    if python_syntax(&t_refs).is_none() {
                        merged = Some(trial);
                    }
                }
                if merged.is_none()
                    && right.len() == 2
                    && candidate.last().is_some_and(|l| l.ends_with(','))
                    && !has_prompt(&right[0])
                    && let Some(corrected) = src.correction(&right[1], &assigned_counts)
                    && src.lines.contains_key(&compact(&right[0]))
                {
                    let mut trial = candidate.clone();
                    trial.push(corrected.0.clone());
                    trial.push(right[0].clone());
                    let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                    if python_syntax(&t_refs).is_none() {
                        reordered = true;
                        proofs.push((right[1].clone(), corrected.0, corrected.1));
                        merged = Some(trial);
                    }
                }
                if let Some(m) = merged {
                    *stats.entry("mergedCells".to_owned()).or_default() += 1;
                    end = b;
                    consumed.insert(a);
                    right_saved = right.to_vec();
                    candidate = m;
                }
            }
        }
        let mut k = 0;
        while k < candidate.len() {
            let line = candidate[k].clone();
            if line.contains('=') && !src.lines.contains_key(&compact(&line)) {
                let lhs = line.split('=').next().unwrap_or("").trim();
                if is_ident(lhs) && code_counts.get(lhs).copied() == Some(1) {
                    let rest = candidate[k + 1..].join("\n");
                    let names: BTreeSet<&str> = BOLD_VAR_RE
                        .captures_iter(&rest)
                        .map(|c| c.get(1).unwrap().as_str())
                        .collect();
                    let valid: Vec<&str> = names
                        .into_iter()
                        .filter(|name| {
                            src.lines
                                .contains_key(&compact(&line.replacen(lhs, name, 1)))
                        })
                        .collect();
                    if valid.len() == 1 {
                        let trial_line = line.replacen(lhs, valid[0], 1);
                        let page = src.lines[&compact(&trial_line)];
                        candidate[k] = trial_line.clone();
                        proofs.push((line, trial_line, page));
                        k += 1;
                        continue;
                    }
                }
            }
            if line.contains("],")
                && line.ends_with(')')
                && !src.lines.contains_key(&compact(&line))
            {
                let mut trial_line = line.replacen("],", "]),", 1);
                trial_line.pop();
                let tk = compact(&trial_line);
                if let Some(&page) = src.lines.get(&tk) {
                    let mut trial = candidate.clone();
                    trial[k] = trial_line.clone();
                    let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                    if python_syntax(&t_refs).is_none() {
                        proofs.push((line, trial_line.clone(), page));
                        candidate[k] = trial_line;
                        k += 1;
                        continue;
                    }
                }
            }
            if line.contains("]]") && !src.lines.contains_key(&compact(&line)) {
                let trial_line = line.replacen("]]", "]", 1);
                let tk = compact(&trial_line);
                if let Some(&page) = src.lines.get(&tk) {
                    let mut trial = candidate.clone();
                    trial[k] = trial_line.clone();
                    let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                    if python_syntax(&t_refs).is_none() {
                        proofs.push((line, trial_line.clone(), page));
                        candidate[k] = trial_line;
                        k += 1;
                        continue;
                    }
                }
            }
            if let Some((fixed_line, page)) = src.correction(&line, &assigned_counts) {
                let mut trial = candidate.clone();
                trial[k] = fixed_line.clone();
                let t_refs: Vec<&str> = trial.iter().map(String::as_str).collect();
                if python_syntax(&t_refs).is_none() {
                    candidate = trial;
                    proofs.push((line, fixed_line, page));
                }
            }
            k += 1;
        }
        let cand_refs: Vec<&str> = candidate.iter().map(String::as_str).collect();
        if candidate != body && python_syntax(&cand_refs).is_none() {
            let mut original = body.to_vec();
            if reordered {
                original.extend(right_saved.iter().rev().cloned());
            } else if end != j {
                original.extend(right_saved.iter().cloned());
            }
            let mut old = token_stream(&original);
            let new = token_stream(&candidate);
            for (before, after, page) in &proofs {
                if *page > 0 && src.lines.contains_key(&compact(after)) {
                    old = old.replacen(&compact(before), &compact(after), 1);
                }
            }
            if old != new {
                issues.push(json!([i + 1, "Unverified cell rewrite withheld"]));
                *stats.entry("withheld".to_owned()).or_default() += 1;
                continue;
            }
            decisions.push(json!([
                i + 1,
                if proofs.is_empty() { "layout" } else { "pdf" }
            ]));
            edits.push((i + 1, end, candidate));
            *stats.entry("repairedCells".to_owned()).or_default() += 1;
            for (b, a, p) in proofs {
                evidence.push(json!([b, a, p]));
            }
        }
    }
    stats.insert("pdfCorrections".to_owned(), evidence.len() as i64);

    let mut display: Option<(usize, usize, String)> = None;
    let pdf_flat: Option<&str> = source.map(|s| s.flat.as_str());
    let mut lazy_flat: Option<String> = None;

    for (i, line) in lines.iter().enumerate() {
        let session = notebook_lines.contains(&i);
        if protected[i] || line.is_empty() {
            continue;
        }
        if session
            && has_prompt(line)
            && (i == 0 || lines[i - 1].is_empty())
            && (i + 1 == lines.len() || lines[i + 1].is_empty())
            && !line.contains(FENCE)
            && !line.contains("![")
        {
            let lang = if line.starts_with("Out") {
                "text"
            } else {
                "python"
            };
            if lang == "text"
                || (!line.trim_end().ends_with(':') && python_syntax(&[line.as_str()]).is_none())
            {
                edits.push((
                    i,
                    i + 1,
                    vec![
                        format!("{FENCE}{lang}"),
                        line.replace(r"\_", "_"),
                        FENCE.to_owned(),
                    ],
                ));
                *stats.entry("barePrompts".to_owned()).or_default() += 1;
                continue;
            }
        }
        if session
            && line.starts_with('|')
            && let Some((count, replacement)) = repair_table(&lines, i)
        {
            let back = usize::from(replacement.len() == 1);
            edits.push((i - back, i + count, replacement));
            *stats.entry("tableRepairs".to_owned()).or_default() += 1;
        }
        if req.unwrap
            && line == "---"
            && i >= 2
            && i + 2 < lines.len()
            && ALG_HEAD_RE.is_match(&lines[i + 2])
        {
            let prev = &lines[i - 2];
            let rules: Vec<usize> = ((i + 3)..(i + 80).min(lines.len().saturating_sub(2)))
                .filter(|&k| lines[k] == "---")
                .collect();
            let ends_open = [
                " than", " we", " the", " of", " to", " and", " for", " with", " by",
            ]
            .iter()
            .any(|s| prev.ends_with(s));
            if rules.len() >= 2 && ends_open {
                let j = rules[1] + 2;
                if lines[j].chars().next().is_some_and(char::is_lowercase)
                    && !(i - 2..=j).any(|k| protected[k] || lines[k].contains("!["))
                    && lines[i - 1].is_empty()
                    && lines[i + 1].is_empty()
                    && lines[j - 1].is_empty()
                {
                    let left_full = compact(&prev.replace('$', ""));
                    let right_full = compact(&lines[j].replace('$', ""));
                    let l_count = left_full.chars().count();
                    let left: String = left_full.chars().skip(l_count.saturating_sub(24)).collect();
                    let right: String = right_full.chars().take(22).collect();
                    let doc: &str = if let Some(f) = pdf_flat {
                        f
                    } else {
                        lazy_flat.get_or_insert_with(|| {
                            req.pdf
                                .text()
                                .chars()
                                .filter(|c| !c.is_whitespace())
                                .collect()
                        })
                    };
                    if left.chars().count() >= 16
                        && right.chars().count() >= 16
                        && let Some(start) = doc.find(&left)
                        && let Some(window) = doc.get(start + left.len()..)
                    {
                        let slice_end = window
                            .char_indices()
                            .nth(5000)
                            .map_or(window.len(), |(idx, _)| idx);
                        if window[..slice_end].contains(&right) {
                            let mut repl = vec![format!("{prev} {}", lines[j])];
                            repl.extend(lines[i - 1..j - 1].iter().cloned());
                            edits.push((i - 2, j + 1, repl));
                            *stats.entry("algorithmJoins".to_owned()).or_default() += 1;
                        }
                    }
                }
            }
        }
        if display.is_none() && !line.contains('$') {
            continue;
        }
        let visible = VISIBLE_CLEAN_RE.replace_all(line, "");
        if let Some((d_line, quotes, mut d_body)) = display.take() {
            let visible = unquoted(&visible, quotes);
            if let Some((before, _)) = visible.split_once("$$") {
                d_body.push('\n');
                d_body.push_str(before);
                formulas.push(json!([d_line, d_body, true]));
            } else {
                d_body.push('\n');
                d_body.push_str(visible);
                display = Some((d_line, quotes, d_body));
            }
            continue;
        }
        if let Some((lead, after)) = visible.split_once("$$")
            && lead.trim_matches([' ', '\t', '>']).is_empty()
            && !after.contains("$$")
        {
            display = Some((i + 1, lead.matches('>').count(), after.to_owned()));
            continue;
        }
        for (tex, is_display) in find_formulas(&visible) {
            formulas.push(json!([i + 1, tex, is_display]));
        }
    }
    if let Some((d_line, ..)) = display {
        issues.push(json!([d_line, "unclosed display"]));
    }

    edits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut bound = lines.len();
    for (start, end, replacement) in edits {
        if end <= bound {
            lines.splice(start..end, replacement);
            bound = start;
        }
    }

    let mut repairs = align_passages(&mut lines, req.pdf, req.structure, req.code);
    layout_repairs(
        &mut lines,
        req.pdf,
        req.unwrap,
        req.code,
        &mut stats,
        &mut repairs,
    );
    if !req.pdf.is_empty() {
        let orig_lines: Vec<String> = req.text.split('\n').map(str::to_owned).collect();
        source_checks(&orig_lines, req.pdf, &regions, &mut repairs, &mut stats);
    }
    for name in [
        "python",
        "syntaxErrors",
        "fragments",
        "compared",
        "matched",
        "exact",
        "wrapped",
        "probableMargin",
        "unmatched",
        "mergedCells",
        "tableRepairs",
        "algorithmJoins",
        "barePrompts",
        "mathSpacing",
        "repairedCells",
        "methodLabels",
        "outputTags",
    ] {
        stats.entry(name.to_owned()).or_insert(0);
    }
    let stats_obj: serde_json::Map<String, Value> = stats
        .into_iter()
        .map(|(k, v)| (k, Value::from(v)))
        .collect();
    let hints = identifier_hints(&issues, req.pdf.pages());
    json!({
        "text": lines.join("\n"),
        "decisions": decisions,
        "repairs": repairs,
        "stats": stats_obj,
        "pdfLayout": pdf_layout,
        "identifierHints": hints,
        "issues": issues,
        "evidence": evidence,
        "formulas": formulas,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_json(input: &Value) -> Value {
        let empty = [];
        analyze(&Request {
            text: input["text"].as_str().unwrap_or(""),
            pdf: &PdfText::new(input["pdf"].as_str().unwrap_or("")),
            ranges: input["ranges"].as_array().map_or(&empty[..], Vec::as_slice),
            unwrap: input["unwrap"].as_bool().unwrap_or(false),
            structure: input["structure"].as_bool().unwrap_or(false),
            code: input["code"].as_bool().unwrap_or(false),
        })
    }

    #[test]
    fn formatter_changes_are_not_code_differences() {
        let pdf = "data = load(TensorSet(x,y), size=10, shuffle=True)\nprint(f'loss {loss:.3f}')\nnet = stack(first(D_i, D_k),\n  last(D_k, D_o))";
        for (code, matches) in [
            (
                "data = load(\n    TensorSet(x, y), size=10, shuffle=True\n)\nprint(f\"loss {loss:.3f}\")\nnet = stack(\n    first(D_i, D_k),\n    last(D_k, D_o),\n)",
                true,
            ),
            (
                "data = load(\n    TensorSet(x, y), size=20, shuffle=True\n)",
                false,
            ),
        ] {
            let report = run_json(&json!({"text": format!("```python\n{code}\n```"), "pdf": pdf}));
            assert_eq!(report["stats"]["unmatched"] == 0, matches, "{code}");
        }
    }

    #[test]
    fn line_layout_and_unmatched_variants() {
        let rep = run_json(&json!({
            "text": "```python\n\nanswer = sum(values)\nresult = fit(data, params)\nmodel = train(samples)\n```",
            "pdf": format!("answer = sum(values)\nresult = fit(data,\n  params)\n{:80}train()", "model = train(samples)"),
            "ranges": [], "unwrap": false, "structure": false, "code": false
        }));
        assert_eq!(rep["stats"]["exact"], 1);
        assert_eq!(rep["stats"]["wrapped"], 1);
        assert_eq!(rep["stats"]["probableMargin"], 1);
        assert_eq!(rep["stats"]["matched"], 2);
        let last = rep["pdfLayout"].as_array().unwrap().last().unwrap();
        assert_eq!(
            json!([last[0], last[1], last[2]]),
            json!([5, 1, "probable margin"])
        );

        let rep2 = run_json(&json!({
            "text": "```python\n\nresult = fit(data)\nmodel = train(samples)\nanswer = sum(values)\nx = myfunc(a, b)\n```",
            "pdf": "result = fit(data, params)\nmodels = train(samples)\nmy_answer = sum(values)\nx = myfunc(a,\x0cb)",
            "ranges": [], "unwrap": false, "structure": false, "code": false
        }));
        assert_eq!(rep2["stats"]["unmatched"], 4);
        let lines: Vec<u64> = rep2["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r[0].as_u64().unwrap())
            .collect();
        assert_eq!(lines, vec![3, 4, 5, 6]);
    }

    #[test]
    fn greek_hints_leave_operator_literal_and_index_errors_visible() {
        let source = "result = β**n + μ[2]";
        for term in [
            "beta**n + mu[2]",
            "beta*n + mu[2]",
            "beta**n + mu[3]",
            "beta**n - mu[2]",
            "beta**n + 'mu[2]'",
            "beta**n + m[2]",
        ] {
            let text = format!("```python\nresult = {term}\n```");
            let res = run_json(&json!({
                "text": text, "pdf": source, "ranges": [],
                "code": true, "unwrap": true, "structure": true
            }));
            assert_eq!(
                !res["identifierHints"].as_array().unwrap().is_empty(),
                term == "beta**n + mu[2]",
                "{term}"
            );
            assert_eq!(res["text"].as_str().unwrap(), text);
        }
    }

    #[test]
    fn prose_requires_unique_page_boundary() {
        let left = "A long passage of prose that describes how to choose the";
        let right = "next observation carefully in a series of measurements.";
        let text = format!("{left}\n\n---\n\n{right}");
        let src = format!("{left}\x0c{right}");
        let ok = run_json(
            &json!({"text": text, "pdf": src, "ranges": [], "code": true, "unwrap": true, "structure": true}),
        );
        assert_eq!(ok["text"].as_str().unwrap(), format!("{left} {right}"));
        for other in [
            String::new(),
            format!("{left}\n{right}"),
            format!("{src}\x0c{src}"),
            format!("{left}\x0cextra\x0c{right}"),
        ] {
            let r = run_json(
                &json!({"text": text, "pdf": other, "ranges": [], "code": true, "unwrap": true, "structure": true}),
            );
            assert_eq!(r["text"].as_str().unwrap(), text);
        }
    }

    #[test]
    fn filename_needs_margin_and_matching_body() {
        let raw = "```\napp.rs fn main() {\n    demo();\n}\n```";
        let pdf = "app.rs    fn main() {\n    demo();\n}";
        let ok = run_json(
            &json!({"text": raw, "pdf": pdf, "ranges": [], "code": true, "unwrap": true, "structure": true}),
        );
        assert!(
            ok["text"]
                .as_str()
                .unwrap()
                .contains("**app.rs**\n\n```rust\nfn main()")
        );
        for other in [
            pdf.replace("rs    ", "rs "),
            pdf.replace("demo", "other"),
            format!("{pdf}\x0c{pdf}"),
        ] {
            let r = run_json(
                &json!({"text": raw, "pdf": other, "ranges": [], "code": true, "unwrap": true, "structure": true}),
            );
            assert_eq!(r["text"].as_str().unwrap(), raw);
        }
    }

    #[test]
    fn split_function_needs_consistent_source_and_indent() {
        let a = "def score(x):\n    valid = x > 0\n    if valid:";
        let b = "    return x\nelse:\n    return 0";
        let raw = format!("```python\n{a}\n```\n\n```python\n{b}\n```");
        let pdf = format!("{a}\x0c        return x\n    else:\n        return 0");
        let ok = run_json(
            &json!({"text": raw, "pdf": pdf, "ranges": [], "code": true, "unwrap": true, "structure": true}),
        );
        assert_eq!(ok["stats"]["pythonContinuations"], 1);
        for other in [
            pdf.replace("return x", "return y"),
            pdf.replace('\x0c', "\n"),
            pdf.replace("    else:", "else:"),
            format!("{pdf}\x0c{pdf}"),
        ] {
            let r = run_json(
                &json!({"text": raw, "pdf": other, "ranges": [], "code": true, "unwrap": true, "structure": true}),
            );
            assert_eq!(r["text"].as_str().unwrap(), raw);
        }
    }
}
