//! Conservative PDF-backed layout repairs.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

use super::cell_quality::{
    FENCE, LINE_UNMATCHED, blocks, compact, difflib_ratio, has_prompt, letters, python_syntax,
};
use super::evidence::FOR_REVIEW;
use super::printed::PdfText;

/// What Sphinx prints where a listing runs over a page break.
pub(super) const CONTINUES: &str = "(continues on next page)";
const CONTINUED: &str = "(continued from previous page)";

/// Both notices, as a converted book has them between the two halves.
pub(super) fn page_break_notices() -> String {
    format!("{CONTINUES}\n\n{CONTINUED}")
}

/// The counters of the layout repairs, by the kind of repair.
pub(super) const REPAIR_KINDS: [&str; 3] =
    [MARGIN_FILENAMES, PROSE_CONTINUATIONS, PYTHON_CONTINUATIONS];
const MARGIN_FILENAMES: &str = "marginFilenames";
const PROSE_CONTINUATIONS: &str = "proseContinuations";
const PYTHON_CONTINUATIONS: &str = "pythonContinuations";

/// Starts the message of a listing that nearly matches a printed line.
pub(super) const LISTING_DIFFERS: &str = "Verify listing against PDF line";

static GREEK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[α-ωϵ]").unwrap());
static MARGIN_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([\w./-]+\.(rs|toml|py)) +(.+)$").unwrap());
static LINK_ITEM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{1,3}\. (?:\[[^\]]+\]\(https?://[^)]+\)\.? *)+").unwrap());
static IMAGE_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^!\[[^\]]*\]\([^)]+\)$").unwrap());
static PRINT_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s{3,}\(([A-Z0-9]+(?:\.\d+)+)\)\s*$").unwrap());
static LISTING_PUNCT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[(){};=]").unwrap());
static LINENO_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\d+:\s+").unwrap());
static INLINE_DOLLAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$([^$]+)\$").unwrap());
static LATEX_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\tag\{([A-Z0-9]+(?:\.\d+)+)\}").unwrap());
static EXPECT_BAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\|[a-zA-Z]\(").unwrap());
static EXPECT_PLAIN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[a-zA-Z]\(").unwrap());
static MULTI_HASH_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r" +#").unwrap());
static IDENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\w+$").unwrap());
static LATIN_GREEK_RES: LazyLock<[(&str, &str, Regex); 3]> = LazyLock::new(|| {
    [
        ("v", "ν", Regex::new(r"([a-z])v").unwrap()),
        ("p", "ρ", Regex::new(r"([a-z])p").unwrap()),
        ("u", "μ", Regex::new(r"([a-z])u").unwrap()),
    ]
});

fn is_listing_lang(lang: &str) -> bool {
    matches!(
        lang,
        "" | "rust"
            | "rs"
            | "java"
            | "javascript"
            | "js"
            | "ts"
            | "typescript"
            | "cpp"
            | "c"
            | "go"
            | "julia"
            | "r"
            | "R"
    )
}

fn greek_alias(ch: char) -> Option<&'static str> {
    Some(match ch {
        'α' => "alpha",
        'β' => "beta",
        'γ' => "gamma",
        'δ' => "delta",
        'ε' | 'ϵ' => "epsilon",
        'ζ' => "zeta",
        'η' => "eta",
        'θ' => "theta",
        'ι' => "iota",
        'κ' => "kappa",
        'λ' => "lamda",
        'μ' => "mu",
        'ν' => "nu",
        'ξ' => "xi",
        'ο' => "omicron",
        'π' => "pi",
        'ρ' => "rho",
        'ς' => "final sigma",
        'σ' => "sigma",
        'τ' => "tau",
        'υ' => "upsilon",
        'φ' => "phi",
        'χ' => "chi",
        'ψ' => "psi",
        'ω' => "omega",
        _ => return None,
    })
}

fn alias_ident(ident: &str) -> String {
    ident
        .split('_')
        .map(|part| {
            let mut chars = part.chars();
            if let Some(ch) = chars.next()
                && chars.next().is_none()
                && let Some(name) = greek_alias(ch)
            {
                return name.to_owned();
            }
            part.to_owned()
        })
        .collect::<Vec<_>>()
        .join("_")
}

fn greek_tokens(text: &str) -> Option<Vec<(String, String)>> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let tree = orchid_cells::syntax_tree("py", trimmed)?;
    if tree.root_node().has_error() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut out = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.child_count() == 0 {
            let kind = node.kind();
            if kind == "comment" {
                continue;
            }
            let raw = node.utf8_text(bytes).ok()?;
            if raw.trim().is_empty() {
                continue;
            }
            let val = if kind == "identifier" {
                alias_ident(raw)
            } else {
                raw.to_owned()
            };
            out.push((kind.to_owned(), val));
            continue;
        }
        if node.kind() == "string" {
            let raw = node.utf8_text(bytes).ok()?;
            out.push(("string".to_owned(), raw.to_owned()));
            continue;
        }
        let mut cursor = node.walk();
        let children: Vec<_> = node.children(&mut cursor).collect();
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    (!out.is_empty()).then_some(out)
}

pub(super) fn identifier_hints(issues: &[Value], pages: &[Vec<String>]) -> Vec<Value> {
    let mut candidates: HashMap<Vec<(String, String)>, Vec<u64>> = HashMap::new();
    for issue in issues {
        let Some(arr) = issue.as_array() else {
            continue;
        };
        if arr.len() >= 3
            && arr[1].as_str() == Some(LINE_UNMATCHED)
            && let Some(line) = arr[0].as_u64()
            && let Some(detail) = arr[2].as_str()
            && let Some(key) = greek_tokens(detail)
        {
            candidates.entry(key).or_default().push(line);
        }
    }
    if candidates.is_empty() {
        return Vec::new();
    }
    let mut hints: HashMap<u64, BTreeSet<usize>> = HashMap::new();
    let mut families: HashMap<u64, BTreeSet<String>> = HashMap::new();
    for (p_idx, rows) in pages.iter().enumerate() {
        let page = p_idx + 1;
        for row in rows {
            let greek: Vec<&str> = GREEK_RE.find_iter(row).map(|m| m.as_str()).collect();
            if greek.is_empty() {
                continue;
            }
            let Some(key) = greek_tokens(row) else {
                continue;
            };
            if let Some(lines) = candidates.get(&key) {
                for &n in lines {
                    hints.entry(n).or_default().insert(page);
                    let fam = families.entry(n).or_default();
                    for &g in &greek {
                        fam.insert(g.to_owned());
                    }
                }
            }
        }
    }
    let mut out: Vec<Value> = hints
        .into_iter()
        .map(|(line, matches)| {
            let pages_vec: Vec<usize> = matches.into_iter().collect();
            let fam = families
                .remove(&line)
                .map(|s| s.into_iter().collect::<Vec<_>>().join(","))
                .unwrap_or_default();
            json!([line, pages_vec, fam])
        })
        .collect();
    out.sort_by_key(|v| v[0].as_u64().unwrap_or(0));
    out
}

fn leading_spaces(s: &str) -> usize {
    s.len() - s.trim_start_matches(' ').len()
}

fn has_only_single_func_and_return(code: &str, left_len: usize) -> bool {
    let Some(tree) = orchid_cells::syntax_tree("py", code) else {
        return false;
    };
    let root = tree.root_node();
    if root.has_error() {
        return false;
    }
    let mut cursor = root.walk();
    let top: Vec<_> = root.named_children(&mut cursor).collect();
    if top.len() != 1 || top[0].kind() != "function_definition" {
        return false;
    }
    let func_node = top[0];
    let mut has_return = false;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "function_definition" | "class_definition" if node.id() != func_node.id() => {
                return false;
            }
            "string" => {
                let start_row = node.start_position().row + 1;
                let end_row = node.end_position().row + 1;
                if start_row <= left_len && left_len < end_row {
                    return false;
                }
            }
            "return_statement" if node.start_position().row + 1 > left_len => {
                has_return = true;
            }
            _ => {}
        }
        let mut c = node.walk();
        for child in node.children(&mut c) {
            stack.push(child);
        }
    }
    has_return
}

fn aligned_rows(rows: &[String], code: &[String]) -> bool {
    let expected: Vec<&str> = code
        .iter()
        .map(String::as_str)
        .filter(|x| !x.trim().is_empty())
        .collect();
    if expected.len() < 3 || rows.len() < expected.len() {
        return false;
    }
    for i in 0..=(rows.len() - expected.len()) {
        let actual = &rows[i..i + expected.len()];
        let diff = leading_spaces(&actual[0]) as isize - leading_spaces(expected[0]) as isize;
        if diff < 0 {
            continue;
        }
        let base = diff as usize;
        let ok = actual.iter().zip(expected.iter()).all(|(a, b)| {
            leading_spaces(a) == base + leading_spaces(b)
                && MULTI_HASH_RE.replace_all(a.trim(), " #")
                    == MULTI_HASH_RE.replace_all(b.trim(), " #")
        });
        if ok {
            return true;
        }
    }
    false
}

fn source_join(
    left: &[String],
    right: &[String],
    gap: &str,
    pages: &[Vec<String>],
) -> Option<(usize, Vec<String>)> {
    let right_refs: Vec<&str> = right.iter().map(String::as_str).collect();
    if left.is_empty()
        || right.is_empty()
        || !left[0].starts_with("def ")
        || python_syntax(&right_refs).is_none()
    {
        return None;
    }
    let printed = gap == page_break_notices();
    if !gap.is_empty() && !printed {
        return None;
    }
    if !printed && !left.last().unwrap().trim_end().ends_with(':') {
        return None;
    }
    if left
        .iter()
        .chain(right.iter())
        .any(|x| x.contains('\t') || has_prompt(x))
    {
        return None;
    }
    let mut joined: Vec<String> = Vec::with_capacity(left.len() + right.len());
    joined.extend(left.iter().cloned());
    for x in right {
        if x.is_empty() {
            joined.push(String::new());
        } else {
            joined.push(format!("    {x}"));
        }
    }
    let joined_refs: Vec<&str> = joined.iter().map(String::as_str).collect();
    if python_syntax(&joined_refs).is_some() {
        return None;
    }
    let joined_text = joined.join("\n");
    if !has_only_single_func_and_return(&joined_text, left.len()) {
        return None;
    }
    let mut hits = Vec::new();
    for (idx, pair) in pages.windows(2).enumerate() {
        let (a, b) = (&pair[0], &pair[1]);
        if printed {
            let has_prev = a.iter().rev().take(4).any(|s| s.trim() == CONTINUES);
            let has_next = b.iter().take(4).any(|s| s.trim() == CONTINUED);
            if !has_prev || !has_next {
                continue;
            }
        }
        let a_start = a.len().saturating_sub(left.len() + 4);
        let b_end = b.len().min(right.len() + 4);
        if aligned_rows(&a[a_start..], left) && aligned_rows(&b[..b_end], &joined[left.len()..]) {
            hits.push(idx + 1);
        }
    }
    (hits.len() == 1).then(|| (hits[0], joined))
}

pub(super) fn first_chars(s: &str, n: usize) -> &str {
    s.char_indices().nth(n).map_or(s, |(i, _)| &s[..i])
}

pub(super) fn last_chars(s: &str, n: usize) -> &str {
    let total = s.chars().count();
    if total <= n {
        return s;
    }
    s.char_indices().nth(total - n).map_or(s, |(i, _)| &s[i..])
}

type PendingChange = (usize, usize, Vec<String>, usize, &'static str);

fn interrupted_prose(
    lines: &[String],
    occupied: &HashSet<usize>,
    pages: &[Vec<String>],
) -> Vec<PendingChange> {
    let mut out = Vec::new();
    let mut edges: Option<Vec<(String, Vec<String>)>> = None;
    for (i, a) in lines.iter().enumerate() {
        if occupied.contains(&i)
            || a.len() < 45
            || !a.chars().next().is_some_and(char::is_alphabetic)
            || (!a.chars().last().is_some_and(char::is_alphanumeric) && !a.ends_with(','))
        {
            continue;
        }
        if lines
            .get(i + 1..i + 4)
            .map(|s| s.len() == 3 && s[0].is_empty() && s[1] == "---" && s[2].is_empty())
            != Some(true)
        {
            continue;
        }
        let mut notes: Vec<String> = Vec::new();
        let mut image: Option<&str> = None;
        let upper = (i + 24).min(lines.len());
        for (j, raw) in lines.iter().enumerate().take(upper).skip(i + 4) {
            if occupied.contains(&j) {
                break;
            }
            let mut row = raw.as_str();
            if image.is_none() && notes.iter().any(|n| !n.is_empty()) && IMAGE_LINE_RE.is_match(row)
            {
                image = Some(row);
                continue;
            }
            if row.is_empty() {
                notes.push(String::new());
                continue;
            }
            if let Some(m) = LINK_ITEM_RE.find(row) {
                if image.is_some() {
                    break;
                }
                notes.push(m.as_str().trim_end().to_owned());
                if m.end() == row.len() {
                    continue;
                }
                row = &row[m.end()..];
            }
            if !notes.iter().any(|n| !n.is_empty())
                || !row.chars().next().is_some_and(char::is_lowercase)
            {
                break;
            }
            let right_key = letters(row);
            if right_key.chars().count() < 24 {
                break;
            }
            let left_key = letters(a);
            if left_key.chars().count() < 24 {
                break;
            }
            let left = last_chars(&left_key, 24);
            let right = first_chars(&right_key, 24);
            let edge_list = edges.get_or_insert_with(|| {
                pages
                    .windows(2)
                    .map(|pair| {
                        let a_start = pair[0].len().saturating_sub(16);
                        let end = letters(&pair[0][a_start..].join(" "));
                        let starts = pair[1].iter().take(4).map(|x| letters(x)).collect();
                        (end, starts)
                    })
                    .collect()
            });
            let note_keys: Vec<String> = notes
                .iter()
                .filter(|n| !n.is_empty())
                .filter_map(|n| {
                    n.split_once("](")
                        .and_then(|(l, _)| l.split_once('['))
                        .map(|(_, t)| letters(t))
                })
                .collect();
            let hits: Vec<usize> = edge_list
                .iter()
                .enumerate()
                .filter(|(_, (end, starts))| {
                    end.contains(left)
                        && starts.iter().any(|x| x.starts_with(right))
                        && note_keys.iter().all(|nk| end.contains(nk.as_str()))
                })
                .map(|(n, _)| n + 1)
                .collect();
            if hits.len() == 1 {
                let joined = format!("{a} {row}");
                let mut footer = vec!["---".to_owned(), String::new()];
                footer.extend(notes);
                while footer.last().is_some_and(String::is_empty) {
                    footer.pop();
                }
                let mut new_rows = if joined.ends_with(':') {
                    let mut v = footer;
                    v.push(String::new());
                    v.push(joined);
                    v
                } else {
                    let mut v = vec![joined, String::new()];
                    v.extend(footer);
                    v
                };
                if let Some(img) = image {
                    if new_rows.first().is_some_and(|s| s == "---") {
                        break;
                    }
                    new_rows.push(String::new());
                    new_rows.push(img.to_owned());
                }
                out.push((i, j + 1, new_rows, hits[0], PROSE_CONTINUATIONS));
            }
            break;
        }
    }
    out
}

fn check_key(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| if c == '−' { '-' } else { c })
        .collect()
}

/// The long rows a PDF prints, without their spaces, and the page of each printed once.
pub(super) struct PrintedRows {
    rows: HashMap<String, Option<usize>>,
    ends: HashMap<String, HashSet<String>>,
}

impl PrintedRows {
    pub(super) fn build(pages: &[Vec<String>]) -> Self {
        let mut rows: HashMap<String, Option<usize>> = HashMap::new();
        let mut ends: HashMap<String, HashSet<String>> = HashMap::new();
        for (p_idx, page) in pages.iter().enumerate() {
            for row in page {
                let token = check_key(row);
                if token.chars().count() >= 20 {
                    rows.entry(token.clone())
                        .and_modify(|v| *v = None)
                        .or_insert(Some(p_idx + 1));
                    let tail = last_chars(&token, 14).to_owned();
                    ends.entry(tail).or_default().insert(token);
                }
            }
        }
        Self { rows, ends }
    }
}

/// Each printed equation number's pages, with the rows around it.
pub(super) struct EquationLabels(HashMap<String, Vec<(usize, String)>>);

impl EquationLabels {
    pub(super) fn build(pages: &[Vec<String>]) -> Self {
        let mut labels: HashMap<String, Vec<(usize, String)>> = HashMap::new();
        for (p_idx, page) in pages.iter().enumerate() {
            for (pos, row) in page.iter().enumerate() {
                if row.contains(')')
                    && row.contains("   ")
                    && let Some(tag) = PRINT_TAG_RE.captures(row)
                {
                    let lo = pos.saturating_sub(1);
                    let hi = (pos + 2).min(page.len());
                    labels
                        .entry(tag[1].to_owned())
                        .or_default()
                        .push((p_idx + 1, check_key(&page[lo..hi].join(" "))));
                }
            }
        }
        Self(labels)
    }
}

fn matches_latin_greek_word(
    line: &str,
    latin: &str,
    greek: &str,
    pat: &Regex,
    printed: &str,
) -> bool {
    let bytes = line.as_bytes();
    for m in pat.find_iter(line) {
        let before_alpha = m.start() > 0 && bytes[m.start() - 1].is_ascii_alphabetic();
        let after_alpha = m.end() < bytes.len() && bytes[m.end()].is_ascii_alphabetic();
        if before_alpha || after_alpha {
            continue;
        }
        let prefix = &m.as_str()[..m.as_str().len() - latin.len()];
        if printed.contains(&format!("{prefix}{greek}")) {
            return true;
        }
    }
    false
}

pub(super) fn source_checks(
    lines: &[String],
    pdf: &PdfText,
    spans: &[(usize, usize, String)],
    repairs: &mut Vec<Value>,
    stats: &mut HashMap<String, i64>,
) {
    let mut protected = vec![false; lines.len()];

    for &(start, end, ref lang) in spans {
        for slot in &mut protected[start..=end.min(lines.len().saturating_sub(1))] {
            *slot = true;
        }
        if !is_listing_lang(lang) {
            continue;
        }
        let printed = pdf.rows();
        for (i, line) in lines
            .iter()
            .enumerate()
            .take(end.min(lines.len()))
            .skip(start + 1)
        {
            let token = check_key(line);
            let tlen = token.chars().count();
            if !(20..=1024).contains(&tlen) || !LISTING_PUNCT_RE.is_match(&token) {
                continue;
            }
            *stats.entry("listingCompared".to_owned()).or_default() += 1;
            if printed.rows.contains_key(&token) {
                *stats.entry("listingExact".to_owned()).or_default() += 1;
                continue;
            }
            if lang.is_empty() && LINENO_PREFIX_RE.is_match(line) && INLINE_DOLLAR_RE.is_match(line)
            {
                let stripped = INLINE_DOLLAR_RE.replace_all(line, "$1");
                if printed
                    .rows
                    .get(&check_key(&stripped))
                    .copied()
                    .flatten()
                    .is_some()
                {
                    *stats.entry("listingMathDelimiters".to_owned()).or_default() += 1;
                    continue;
                }
            }
            let tail = last_chars(&token, 14);
            let Some(bucket) = printed.ends.get(tail) else {
                continue;
            };
            if bucket.len() > 24 {
                continue;
            }
            let mut matches: Vec<&str> = Vec::new();
            for v in bucket {
                if v.chars().count().abs_diff(tlen) > 6 {
                    continue;
                }
                if difflib_ratio(v, &token) >= 0.88 {
                    matches.push(v.as_str());
                }
            }
            if matches.len() == 1
                && let Some(Some(page)) = printed.rows.get(matches[0]).copied()
            {
                let snippet: String = matches[0].chars().take(110).collect();
                repairs.push(json!({
                    "line": i + 1,
                    "page": page,
                    "reason": format!("{LISTING_DIFFERS} {snippet}"),
                    "confidence": FOR_REVIEW,
                }));
                *stats.entry("listingDifferences".to_owned()).or_default() += 1;
            }
        }
        if matches!(lang.as_str(), "" | "rust" | "rs")
            && end + 1 < lines.len()
            && end > start
            && lines[end - 1].trim() == "}"
            && lines[start + 1..end].iter().any(|s| s.contains("fn "))
        {
            let mut k = end + 1;
            while k < lines.len() && lines[k].trim().is_empty() {
                k += 1;
            }
            if k + 2 < lines.len() && matches!(lines[k].trim(), "```" | "```rust") {
                let tail: Vec<&str> = lines[k + 1..(k + 5).min(lines.len())]
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect();
                if tail.len() >= 2 && tail[1] == "}" && IDENT_RE.is_match(tail[0]) {
                    repairs.push(json!({
                        "line": start + 1,
                        "page": null,
                        "reason": "Check split return expression and closing brace across listings",
                        "confidence": FOR_REVIEW,
                    }));
                }
            }
        }
    }

    let EquationLabels(labels) = pdf.equation_labels();
    if labels.is_empty() {
        return;
    }
    for (i, line) in lines.iter().enumerate() {
        if protected[i] || !line.contains("\\tag{") {
            continue;
        }
        let Some(tag) = LATEX_TAG_RE.captures(line) else {
            continue;
        };
        let Some(hits) = labels.get(&tag[1]) else {
            continue;
        };
        if hits.len() != 1 {
            continue;
        }
        let (page, printed) = &hits[0];
        for (latin, greek, pat) in LATIN_GREEK_RES.iter() {
            if printed.contains(greek) && matches_latin_greek_word(line, latin, greek, pat, printed)
            {
                repairs.push(json!({
                    "line": i + 1,
                    "page": page,
                    "reason": format!(
                        "Check Latin {latin} versus Greek {greek} in the equation and its surrounding definitions"
                    ),
                    "confidence": FOR_REVIEW,
                }));
            }
        }
        if line.contains("[|")
            && EXPECT_BAR_RE.is_match(line)
            && EXPECT_PLAIN_RE.is_match(printed)
            && !printed.contains("[|")
        {
            repairs.push(json!({
                "line": i + 1,
                "page": page,
                "reason": "Verify absolute-value bars in expectation against the printed equation",
                "confidence": FOR_REVIEW,
            }));
        }
    }
}

pub(super) fn printed_pages(pdf: &str) -> Vec<Vec<String>> {
    pdf.split('\x0c')
        .map(|p| {
            p.lines()
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim_end().to_owned())
                .collect()
        })
        .collect()
}

pub(super) fn layout_repairs(
    lines: &mut Vec<String>,
    pdf: &PdfText,
    unwrap: bool,
    code: bool,
    stats: &mut HashMap<String, i64>,
    repairs: &mut Vec<Value>,
) {
    if pdf.is_empty() {
        return;
    }
    let pages = pdf.pages();
    let spans = blocks(lines);
    let mut occupied = HashSet::new();
    for &(i, j, _) in &spans {
        occupied.extend(i..=j);
    }
    let mut changes: Vec<PendingChange> = Vec::new();
    if unwrap {
        changes.extend(interrupted_prose(lines, &occupied, pages));
    }
    if code {
        for (pos, &(i, j, ref lang)) in spans.iter().enumerate() {
            if lang == "python" && pos + 1 < spans.len() {
                let (k, end, ref kind) = spans[pos + 1];
                if kind == "python"
                    && k.saturating_sub(j) <= 7
                    && j < lines.len()
                    && k < lines.len()
                    && end <= lines.len()
                    && lines[j] == FENCE
                    && lines[k] == "```python"
                {
                    let gap = lines[j + 1..k].join("\n").trim().to_owned();
                    if let Some((page, joined)) =
                        source_join(&lines[i + 1..j], &lines[k + 1..end], &gap, pages)
                    {
                        changes.push((i + 1, end, joined, page, PYTHON_CONTINUATIONS));
                    }
                }
            }
            if !lang.is_empty()
                || j < i + 3
                || j >= lines.len()
                || lines[i] != FENCE
                || lines[j] != FENCE
            {
                continue;
            }
            let Some(m) = MARGIN_FILE_RE.captures(&lines[i + 1]) else {
                continue;
            };
            let name = &m[1];
            let ext = &m[2];
            let first = &m[3];
            if name.contains("..") || name.starts_with('/') {
                continue;
            }
            let mut body: Vec<&str> = Vec::with_capacity(j - i - 1);
            body.push(first);
            body.extend(lines[i + 2..j].iter().map(String::as_str));
            if ext == "rs"
                && !(first.starts_with("fn ")
                    || first.starts_with("pub fn ")
                    || first.starts_with("use "))
            {
                continue;
            }
            if ext == "rs" && body.last().map(|s| s.trim()) != Some("}") {
                continue;
            }
            if ext == "py"
                && (!(first.starts_with("def ")
                    || first.starts_with("class ")
                    || first.starts_with("import ")
                    || first.starts_with("from "))
                    || python_syntax(&body).is_some())
            {
                continue;
            }
            if ext == "toml"
                && (!first.starts_with('[')
                    || toml::from_str::<toml::Table>(&body.join("\n"))
                        .map(|t| t.is_empty())
                        .unwrap_or(true))
            {
                continue;
            }
            let tail: Vec<&str> = body[1..]
                .iter()
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .collect();
            if tail.is_empty() {
                continue;
            }
            let matches_row = |row: &str| {
                row.trim()
                    .strip_prefix(name)
                    .and_then(|s| s.strip_suffix(first))
                    .is_some_and(|mid| mid.len() >= 3 && mid.bytes().all(|b| b == b' '))
            };
            let mut hits = Vec::new();
            for (p_idx, rows) in pages.iter().enumerate() {
                for (n, row) in rows.iter().enumerate() {
                    if matches_row(row) {
                        let end = (n + 1 + tail.len()).min(rows.len());
                        let actual: Vec<&str> = rows[n + 1..end].iter().map(|x| x.trim()).collect();
                        if actual == tail {
                            hits.push(p_idx + 1);
                        }
                    }
                }
            }
            if hits.len() == 1 {
                let target_lang = match ext {
                    "rs" => "rust",
                    "py" => "python",
                    _ => "toml",
                };
                changes.push((
                    i,
                    i + 2,
                    vec![
                        format!("**{name}**"),
                        String::new(),
                        format!("{FENCE}{target_lang}"),
                        first.to_owned(),
                    ],
                    hits[0],
                    MARGIN_FILENAMES,
                ));
            }
        }
    }
    if unwrap && lines.len() >= 5 {
        let page_edges: Vec<(String, Vec<String>)> = pages
            .windows(2)
            .map(|pair| {
                let end = pair[0].last().map(|s| compact(s)).unwrap_or_default();
                let starts = pair[1].iter().take(2).map(|s| compact(s)).collect();
                (end, starts)
            })
            .collect();
        for i in 2..(lines.len() - 2) {
            if !lines[i - 1].is_empty()
                || lines[i] != "---"
                || !lines[i + 1].is_empty()
                || (i - 2..=i + 2).any(|n| occupied.contains(&n))
            {
                continue;
            }
            let (a, b) = (&lines[i - 2], &lines[i + 2]);
            let a_ok = a.len() > 40
                && b.len() > 40
                && a.chars().next().is_some_and(char::is_alphabetic)
                && b.chars().next().is_some_and(char::is_lowercase)
                && (a.ends_with(',')
                    || a.split_whitespace().last().is_some_and(|w| {
                        matches!(
                            w.to_ascii_lowercase().as_str(),
                            "a" | "the" | "of" | "to" | "and" | "in" | "for" | "with"
                        )
                    }));
            if !a_ok {
                continue;
            }
            let left_full = compact(a);
            let right_full = compact(b);
            let left = last_chars(&left_full, 32);
            let right = first_chars(&right_full, 32);
            let hits: Vec<usize> = page_edges
                .iter()
                .enumerate()
                .filter(|(_, (end, starts))| {
                    end.ends_with(left) && starts.iter().any(|s| s.starts_with(right))
                })
                .map(|(p, _)| p + 1)
                .collect();
            if hits.len() == 1 {
                changes.push((
                    i - 2,
                    i + 3,
                    vec![format!("{a} {b}")],
                    hits[0],
                    PROSE_CONTINUATIONS,
                ));
            }
        }
    }
    changes.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut bound = lines.len();
    for (i, j, new_rows, page, reason) in changes {
        if j > bound {
            continue;
        }
        repairs.push(json!({
            "line": i + 1,
            "page": page,
            "reason": reason,
            "confidence": "source-confirmed",
            "before": lines[i..j].join("\n"),
            "after": new_rows.join("\n"),
        }));
        if reason == PYTHON_CONTINUATIONS && lines[i..j].iter().any(|s| s.trim() == CONTINUES) {
            *stats
                .entry("printedContinuationPairs".to_owned())
                .or_default() += 1;
        }
        *stats.entry(reason.to_owned()).or_default() += 1;
        lines.splice(i..j, new_rows);
        bound = i;
    }
}
