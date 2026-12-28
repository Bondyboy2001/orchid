//! Source alignment for converted textbook passages.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, OnceLock};

use regex::Regex;
use serde_json::{Value, json};

use super::cell_quality::{blocks, compact, difflib_ratio, letters, python_syntax, strip_prompt};
use super::continuations::{first_chars, last_chars};
use super::printed::PdfText;

static NUMBERED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{1,3})[.)]\s+(?:(\d{1,3})[.)]\s+)?(.+)").unwrap());
static CONTRACTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\beinsum\(\s*(['"])([A-Za-z,]+->[A-Za-z]*)(['"])"#).unwrap());
static EDGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r" {5,}([^\d\s][\w -]{1,28})\s*$").unwrap());
static EDGE_TAIL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\w -]{2,24}$").unwrap());
static ARRAY_DIV_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\begin\{array\}\{[^}]*\|").unwrap());
static COLOR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:red|green|blue|colored) (?:part|term|matrix|factor|arrow)\b").unwrap()
});
static MARGIN_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z-]*(?: [a-z][a-z-]*){1,4}$").unwrap());
static VARIABLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z_]\w{3,})([.=].{8,})$").unwrap());

type NumberedItem = (String, String, usize);
type ContractionCall = (String, usize);

/// The confidence of a repair only suggested, for a person to judge.
pub(super) const FOR_REVIEW: &str = "review";

pub(super) struct IndexedSource {
    pages_text: Vec<String>,
    page_letters: Vec<OnceLock<String>>,
    items: HashMap<String, Vec<NumberedItem>>,
    calls: HashMap<String, Vec<ContractionCall>>,
    edges: HashMap<String, HashSet<usize>>,
    aliases: HashMap<String, HashSet<(String, usize)>>,
}

impl IndexedSource {
    pub(super) fn build(pdf: &str) -> Self {
        let mut items: HashMap<String, Vec<NumberedItem>> = HashMap::new();
        let mut calls: HashMap<String, Vec<ContractionCall>> = HashMap::new();
        let mut edges: HashMap<String, HashSet<usize>> = HashMap::new();
        let mut aliases: HashMap<String, HashSet<(String, usize)>> = HashMap::new();
        let pages_text: Vec<String> = pdf.split('\x0c').map(str::to_owned).collect();
        let page_letters: Vec<OnceLock<String>> =
            pages_text.iter().map(|_| OnceLock::new()).collect();

        for (p_idx, raw) in pages_text.iter().enumerate() {
            let page = p_idx + 1;
            let rows: Vec<&str> = raw.lines().collect();
            for (pos, &row) in rows.iter().enumerate() {
                let stripped = row.trim();
                if stripped.as_bytes().first().is_some_and(u8::is_ascii_digit)
                    && let Some(m) = NUMBERED_RE.captures(stripped)
                {
                    let body_raw = m.get(3).unwrap().as_str();
                    if letters(body_raw).chars().count() >= 16 {
                        let mut combined = String::from(body_raw.trim_end_matches('-'));
                        for next in rows.iter().skip(pos + 1).take(2) {
                            combined.push(' ');
                            combined.push_str(next);
                        }
                        let body = letters(&combined);
                        let key: String = body.chars().take(16).collect();
                        items
                            .entry(key)
                            .or_default()
                            .push((body, m[1].to_owned(), page));
                    }
                }
                if row.contains("einsum")
                    && let Some((key, expr)) = contraction_match(row)
                {
                    calls.entry(key).or_default().push((expr.to_owned(), page));
                }
                if row.len() > 65
                    && row.contains("     ")
                    && let Some(edge) = EDGE_RE.captures(row)
                {
                    let g1 = edge.get(1).unwrap();
                    let col = row[..g1.start()].chars().count();
                    if col >= 60 {
                        let word = letters(g1.as_str());
                        edges.entry(word.clone()).or_default().insert(page);
                        for next in rows.iter().skip(pos + 1).take(2) {
                            let tail = char_slice_from(next, col).trim();
                            if EDGE_TAIL_RE.is_match(tail) {
                                edges
                                    .entry(format!("{word}{}", letters(tail)))
                                    .or_default()
                                    .insert(page);
                                break;
                            }
                        }
                    }
                }
                if (row.contains('.') || row.contains('='))
                    && let Some(m) = VARIABLE_RE.captures(&compact(row))
                {
                    aliases
                        .entry(m[2].to_owned())
                        .or_default()
                        .insert((m[1].to_owned(), page));
                }
            }
        }
        Self {
            pages_text,
            page_letters,
            items,
            calls,
            edges,
            aliases,
        }
    }
}

fn char_slice_from(s: &str, col: usize) -> &str {
    s.char_indices().nth(col).map_or("", |(idx, _)| &s[idx..])
}

fn contraction_match(line: &str) -> Option<(String, &str)> {
    if !line.contains("einsum") {
        return None;
    }
    let m = CONTRACTION_RE
        .captures_iter(line)
        .find(|c| c.get(1).unwrap().as_str() == c.get(3).unwrap().as_str())?;
    let expr = m.get(2)?;
    let mut masked = String::with_capacity(line.len());
    masked.push_str(&line[..expr.start()]);
    masked.push('@');
    masked.push_str(&line[expr.end()..]);
    Some((compact(&masked), expr.as_str()))
}

fn count_contractions(line: &str) -> usize {
    CONTRACTION_RE
        .captures_iter(line)
        .filter(|c| c.get(1).unwrap().as_str() == c.get(3).unwrap().as_str())
        .count()
}

fn is_valid_einsum_call(code: &str, expected_expr: &str) -> bool {
    let Some(tree) = orchid_cells::syntax_tree("py", code) else {
        return false;
    };
    let root = tree.root_node();
    if root.has_error() {
        return false;
    }
    let bytes = code.as_bytes();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.kind() == "call"
            && let Some(func) = node.child_by_field_name("function")
            && let Some(args) = node.child_by_field_name("arguments")
        {
            let callee = match func.kind() {
                "attribute" => func.child_by_field_name("attribute"),
                "identifier" => Some(func),
                _ => None,
            }
            .and_then(|n| n.utf8_text(bytes).ok());
            if callee == Some("einsum") {
                let mut cursor = args.walk();
                if let Some(first_arg) = args.named_children(&mut cursor).next()
                    && first_arg.kind() == "string"
                    && let Ok(text) = first_arg.utf8_text(bytes)
                {
                    let unquoted = text
                        .strip_prefix('\'')
                        .and_then(|s| s.strip_suffix('\''))
                        .or_else(|| text.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
                        .unwrap_or("");
                    if unquoted == expected_expr {
                        return true;
                    }
                }
            }
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            stack.push(child);
        }
    }
    false
}

fn same_sorted_operands(a: &str, b: &str) -> bool {
    let (Some((al, ar)), Some((bl, br))) = (a.split_once("->"), b.split_once("->")) else {
        return false;
    };
    if ar != br {
        return false;
    }
    let operands = |side: &str| -> Vec<Vec<char>> {
        side.split(',')
            .map(|p| {
                let mut chars: Vec<_> = p.chars().collect();
                chars.sort();
                chars
            })
            .collect()
    };
    operands(al) == operands(bl)
}

fn maybe_has_color_phrase(line: &str) -> bool {
    let b = line.as_bytes();
    if b.len() < 8 {
        return false;
    }
    b.windows(3).any(|w| {
        w[2] == b' '
            && (w[..2].eq_ignore_ascii_case(b"ed")
                || w[..2].eq_ignore_ascii_case(b"en")
                || w[..2].eq_ignore_ascii_case(b"ue"))
    })
}

pub(super) fn align_passages(
    lines: &mut Vec<String>,
    pdf: &PdfText,
    structure: bool,
    code: bool,
) -> Vec<Value> {
    let source = pdf.passages();
    let mut log: Vec<Value> = Vec::new();
    let regions = blocks(lines);
    let mut protected = vec![false; lines.len()];
    for &(start, end, _) in &regions {
        for slot in &mut protected[start..=end.min(lines.len().saturating_sub(1))] {
            *slot = true;
        }
    }
    type ListMatch = (usize, String, Option<String>, String, usize, String, usize);
    let mut matches: Vec<ListMatch> = Vec::new();
    let mut display = false;

    let record = |lines: &mut [String],
                  log: &mut Vec<Value>,
                  i: usize,
                  reason: &str,
                  replacement: Option<String>,
                  page: Option<usize>| {
        let original = lines[i].clone();
        let tier = if replacement.is_none() {
            FOR_REVIEW
        } else if page.is_some() {
            "source-confirmed"
        } else {
            "deterministic"
        };
        log.push(json!({
            "line": i + 1,
            "before": original,
            "after": replacement,
            "reason": reason,
            "confidence": tier,
            "page": page,
        }));
        if let Some(after) = replacement {
            lines[i] = after;
        }
    };

    for i in 0..lines.len() {
        if protected[i] || lines[i].contains("![") {
            continue;
        }
        let inside = display;
        if lines[i].matches("$$").count() % 2 == 1 {
            display = !display;
        }
        if lines[i].contains(r"\partial") && ARRAY_DIV_RE.is_match(&lines[i]) {
            record(
                lines,
                &mut log,
                i,
                "Verify whether an array divider splits a derivative",
                None,
                None,
            );
        }
        if inside
            || display
            || lines[i].contains("$$")
            || lines[i].starts_with(['>', ' ', '\t', '|'])
        {
            continue;
        }
        if maybe_has_color_phrase(&lines[i]) && COLOR_RE.is_match(&lines[i]) {
            record(
                lines,
                &mut log,
                i,
                "Check color-dependent explanation against the PDF",
                None,
                None,
            );
        }
        if !structure {
            continue;
        }
        let line = lines[i].clone();
        if line.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && let Some(m) = NUMBERED_RE.captures(&line)
        {
            let m1 = m[1].to_owned();
            let m2 = m.get(2).map(|g| g.as_str().to_owned());
            let rest_end = m
                .get(2)
                .map_or_else(|| m.get(1).unwrap().end(), |g| g.end());
            let tail = line[rest_end..].to_owned();
            let body = letters(&m[3]);
            let body_len = body.chars().count();
            let key16: String = body.chars().take(16).collect();
            let candidates = source.items.get(&key16).map(Vec::as_slice).unwrap_or(&[]);
            let mut hits: Vec<(&str, usize)> = if body_len >= 25 {
                let p25 = first_chars(&body, 25);
                candidates
                    .iter()
                    .filter(|(k, _, _)| first_chars(k, 25) == p25)
                    .map(|(_, n, p)| (n.as_str(), *p))
                    .collect()
            } else {
                Vec::new()
            };
            if hits.len() > 1 && body_len >= 45 {
                let p45 = first_chars(&body, 45);
                hits = candidates
                    .iter()
                    .filter(|(k, _, _)| first_chars(k, 45) == p45)
                    .map(|(_, n, p)| (n.as_str(), *p))
                    .collect();
            }
            if hits.len() == 1 {
                matches.push((i, m1, m2, tail, rest_end, hits[0].0.to_owned(), hits[0].1));
            } else if m.get(2).is_some() {
                record(
                    lines,
                    &mut log,
                    i,
                    "Repeated list marker lacks unique PDF alignment",
                    None,
                    None,
                );
            }
        } else if line.chars().next().is_some_and(char::is_lowercase)
            && MARGIN_WORD_RE.is_match(&line)
            && let Some(pages) = source.edges.get(&letters(&line))
            && pages.len() == 1
            && i >= 2
            && lines[i - 1].is_empty()
            && i + 1 < lines.len()
            && lines[i + 1].is_empty()
        {
            let prev = &lines[i - 2];
            let page = *pages.iter().next().unwrap();
            if prev.chars().count() > 70 && prev.contains(&line) {
                let folded_prev = letters(prev);
                let tail35 = last_chars(&folded_prev, 35);
                let found = source.page_letters.get(page - 1).is_some_and(|slot| {
                    let pl = slot.get_or_init(|| letters(&source.pages_text[page - 1]));
                    pl.contains(tail35)
                });
                if found {
                    record(
                        lines,
                        &mut log,
                        i,
                        "Repeated prose term in PDF margin",
                        Some(String::new()),
                        Some(page),
                    );
                }
            }
        }
    }

    for (j, (i, m1, m2, tail, _, n, page)) in matches.iter().enumerate() {
        if m2.is_none() && m1 == n {
            continue;
        }
        let n_int: i64 = n.parse().unwrap_or(0);
        let adjacent = [-1isize, 1isize].iter().any(|&delta| {
            let idx = j as isize + delta;
            if idx < 0 || idx as usize >= matches.len() {
                return false;
            }
            let (other, _, _, _, _, neighbor, p) = &matches[idx as usize];
            let Ok(neigh_int) = neighbor.parse::<i64>() else {
                return false;
            };
            i.abs_diff(*other) <= 100 && page.abs_diff(*p) <= 2 && neigh_int - n_int == delta as i64
        });
        if m2.as_deref() == Some(n.as_str()) || (m2.is_none() && adjacent) {
            record(
                lines,
                &mut log,
                *i,
                "Unique PDF list item with corroborating number",
                Some(format!("{n}{tail}")),
                Some(*page),
            );
        } else {
            record(
                lines,
                &mut log,
                *i,
                "Number conflicts with PDF but sequence is uncertain",
                None,
                Some(*page),
            );
        }
    }

    if code {
        for (start, end, lang) in regions {
            if lang != "python" && lang != "py" {
                continue;
            }
            for i in (start + 1)..end.min(lines.len()) {
                if (lines[i].contains('.') || lines[i].contains('='))
                    && let Some(m) = VARIABLE_RE.captures(&compact(&lines[i]))
                    && let Some(cands) = source.aliases.get(&m[2])
                    && cands.len() == 1
                {
                    let (name, page) = cands.iter().next().unwrap();
                    if name != &m[1] && difflib_ratio(name, &m[1]) > 0.8 {
                        let got_name = m[1].to_owned();
                        record(
                            lines,
                            &mut log,
                            i,
                            &format!("Verify identifier {got_name} against {name} in source"),
                            None,
                            Some(*page),
                        );
                    }
                }
                if !lines[i].contains("einsum") {
                    continue;
                }
                let line = lines[i].clone();
                let Some((key, old_expr)) = contraction_match(&line) else {
                    continue;
                };
                let Some(hits) = source.calls.get(&key) else {
                    continue;
                };
                if hits.iter().any(|(expr, _)| expr == old_expr) {
                    continue;
                }
                let (expr, page) = &hits[0];
                let old_match = CONTRACTION_RE
                    .captures_iter(&line)
                    .find(|c| c.get(1).unwrap().as_str() == c.get(3).unwrap().as_str())
                    .unwrap()
                    .get(2)
                    .unwrap();
                let mut new_line = String::with_capacity(line.len() + expr.len());
                new_line.push_str(&line[..old_match.start()]);
                new_line.push_str(expr);
                new_line.push_str(&line[old_match.end()..]);

                let stripped = strip_prompt(line.trim());
                let literal =
                    count_contractions(&line) == 1 && is_valid_einsum_call(stripped, old_expr);
                let mut trial: Vec<&str> =
                    lines[start + 1..end].iter().map(String::as_str).collect();
                let rel = i - (start + 1);
                trial[rel] = &new_line;
                if literal
                    && hits.len() == 1
                    && same_sorted_operands(old_expr, expr)
                    && python_syntax(&trial).is_none()
                {
                    record(
                        lines,
                        &mut log,
                        i,
                        "Unique PDF contraction with identical arguments and permuted indices",
                        Some(new_line),
                        Some(*page),
                    );
                } else {
                    record(
                        lines,
                        &mut log,
                        i,
                        "Ambiguous tensor contraction",
                        None,
                        None,
                    );
                }
            }
        }
    }

    // Drop the extra separator along with deleted margin paragraphs (reverse line order).
    let mut to_remove: Vec<usize> = log
        .iter()
        .filter(|e| e["after"].as_str() == Some(""))
        .filter_map(|e| e["line"].as_u64().map(|n| n as usize))
        .collect();
    to_remove.sort_unstable_by(|a, b| b.cmp(a));
    for line_no in to_remove {
        let start = line_no - 1;
        let stop = (line_no + 1).min(lines.len());
        if start < stop {
            lines.drain(start..stop);
        }
    }
    log
}
