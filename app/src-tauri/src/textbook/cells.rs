//! Cell-by-cell comparison of a converted book's tables with the PDF.
//!
//! A table's page is the one that prints most of its words. Each row is then found among the
//! page's lines as laid out, and each cell is looked for there with its spaces taken out, since
//! a PDF spaces code and figures as it likes. What cannot be placed is listed as unread.

use super::markdown::iter_unfenced_lines;
use super::words::alike;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::ops::Range;

/// Words a page is judged by, the longest of the table.
const SAMPLE: usize = 60;
/// Lines a row's wrapped cells may take on each side of its own.
const WRAP: usize = 6;

struct Cell {
    /// The readings that agree with the note: with its raised parts and without.
    texts: Vec<String>,
    words: Vec<String>,
    shown: String,
    /// Maths is compared by its glyphs elsewhere.
    maths: bool,
}

struct Row {
    line: usize,
    cells: Vec<Cell>,
}

struct Line {
    page: usize,
    text: String,
    words: Vec<String>,
}

fn letter(c: char) -> Option<char> {
    Some(match c {
        '−' | '–' | '—' | '‐' | '‑' => '-',
        '’' | '‘' | '`' => '\'',
        '“' | '”' => '"',
        '×' | '∗' => '*',
        c if c.is_whitespace() || matches!(c, '\u{ad}' | '\u{200b}') => return None,
        c => c,
    })
}

fn squeeze(text: &str) -> String {
    text.chars()
        .filter_map(letter)
        .flat_map(char::to_lowercase)
        .collect()
}

fn split(text: &str) -> Vec<String> {
    let edge = |c: char| !c.is_alphanumeric();
    text.split_whitespace()
        .map(|w| squeeze(w.trim_matches(edge)))
        .filter(|w| !w.is_empty())
        .collect()
}

/// The text without its tags, and without what `<sup>` and `<sub>` hold when `flat`.
fn untag(text: &str, flat: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        let named = tail[1..].starts_with(|c: char| c == '/' || c.is_ascii_alphabetic());
        let Some(end) = tail.find('>').filter(|_| named) else {
            out.push('<');
            rest = &tail[1..];
            continue;
        };
        let raised = ["<sup>", "<sub>"].iter().any(|t| tail.starts_with(t));
        let close = tail.find("</su").filter(|_| raised && flat);
        if tail.starts_with("<br") {
            out.push(' ');
        }
        rest = &tail[close.unwrap_or(end + 1)..];
    }
    out.push_str(rest);
    out.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#124;", "|")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

/// A cell's own characters, without the marks that style them.
fn plain(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut code = false;
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '`' => code = !code,
            '\\' if !code => out.extend(chars.next()),
            '\\' if chars.peek() == Some(&'|') => {}
            '*' if !code && (chars.peek() == Some(&'*') || !out.ends_with(' ')) => {}
            _ => out.push(c),
        }
    }
    // A link shows its name alone.
    while let Some(mid) = out.find("](") {
        let Some(end) = out[mid..].find(')') else {
            break;
        };
        let open = out[..mid].rfind('[').unwrap_or(mid);
        let name = out[(open + 1).min(mid)..mid].to_owned();
        out.replace_range(open..mid + end + 1, &name);
    }
    out
}

fn cell(raw: &str) -> Cell {
    let raw = raw.trim();
    let stars = raw.trim_matches('*');
    let maths = raw.contains('$') && raw.matches('$').count().is_multiple_of(2);
    let shown = plain(stars);
    let full = untag(&shown, false);
    if maths {
        // Its glyphs are compared elsewhere; the words around them are compared here.
        let prose: Vec<&str> = raw.split('$').step_by(2).collect();
        let words = split(&untag(&plain(&prose.join(" ")), false));
        return Cell {
            texts: vec![words.concat()],
            words,
            shown: full.trim().to_owned(),
            maths,
        };
    }
    let mut texts = vec![squeeze(&full), squeeze(&untag(&shown, true))];
    texts.dedup();
    Cell {
        texts,
        words: split(&full),
        shown: full.trim().to_owned(),
        maths,
    }
}

fn split_row(line: &str) -> Vec<Cell> {
    let body = line.trim().trim_start_matches('|');
    let mut cells = Vec::new();
    let (mut from, mut code, mut escaped) = (0, false, false);
    for (at, c) in body.char_indices() {
        match c {
            _ if escaped => {
                escaped = false;
                continue;
            }
            '\\' => escaped = true,
            '`' => code = !code,
            '|' => {
                cells.push(cell(&body[from..at]));
                from = at + 1;
            }
            _ => {}
        }
    }
    if !body[from..].trim().is_empty() {
        cells.push(cell(&body[from..]));
    }
    cells
}

fn is_rule(line: &str) -> bool {
    line.contains('-') && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

fn tables(text: &str) -> Vec<Vec<Row>> {
    let mut out: Vec<Vec<Row>> = Vec::new();
    let mut last = 0;
    for (line, raw) in iter_unfenced_lines(text) {
        let raw = raw.trim_start_matches(['>', ' ']);
        if !raw.starts_with('|') {
            continue;
        }
        if out.is_empty() || line != last + 1 {
            out.push(Vec::new());
        }
        last = line;
        if !is_rule(raw)
            && let Some(table) = out.last_mut()
        {
            table.push(Row {
                line,
                cells: split_row(raw),
            });
        }
    }
    out.retain(|t| t.len() > 1);
    out
}

/// The page that prints most of the table's words, by their length.
fn page_of(table: &[Row], pages: &[String]) -> Option<usize> {
    let mut words: Vec<&str> = table
        .iter()
        .flat_map(|r| &r.cells)
        .flat_map(|c| &c.words)
        .map(String::as_str)
        .filter(|w| w.len() > 2)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    words.sort_unstable_by_key(|w| (std::cmp::Reverse(w.len()), *w));
    words.truncate(SAMPLE);
    let all: usize = words.iter().map(|w| w.len()).sum();
    let score = |page: &String| -> usize {
        words
            .iter()
            .filter(|w| page.contains(**w))
            .map(|w| w.len())
            .sum()
    };
    let (at, best) = pages
        .iter()
        .map(score)
        .enumerate()
        .max_by_key(|&(at, n)| (n, std::cmp::Reverse(at)))?;
    (words.len() > 1 && best * 2 >= all).then_some(at)
}

/// Whether two short figures or codes differ by one or two characters.
fn misread(a: &str, b: &str) -> bool {
    let digits = |s: &str| s.bytes().any(|b| b.is_ascii_digit());
    if !digits(a) || !digits(b) || a.chars().count() != b.chars().count() {
        return false;
    }
    let differ = a.chars().zip(b.chars()).filter(|(x, y)| x != y).count();
    differ > 0 && differ * 2 <= a.chars().count().max(2) && differ <= 2
}

/// The part of `line` that is `cell` but for a slip or two, with its place.
fn near(cell: &str, line: &str) -> Option<String> {
    let (a, b): (Vec<char>, Vec<char>) = (cell.chars().collect(), line.chars().collect());
    let limit = (a.len() / 5).clamp(1, 3);
    if a.len() < 4 || b.is_empty() {
        return None;
    }
    // Each column's best ending, with where in the line it began.
    let mut row: Vec<(usize, usize)> = (0..=b.len()).map(|j| (0, j)).collect();
    for (i, x) in a.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = (i + 1, 0);
        for (j, y) in b.iter().enumerate() {
            let paired = (diagonal.0 + usize::from(x != y), diagonal.1);
            diagonal = row[j + 1];
            let above = (diagonal.0 + 1, diagonal.1);
            let left = (row[j].0 + 1, row[j].1);
            row[j + 1] = paired.min(above).min(left);
        }
    }
    let (end, &(cost, start)) = row.iter().enumerate().min_by_key(|(_, r)| r.0)?;
    (cost > 0 && cost <= limit).then(|| b[start..end].iter().collect())
}

#[derive(Default)]
struct Report {
    cells: usize,
    matching: usize,
    found: Vec<Value>,
    unread: Vec<usize>,
}

impl Report {
    fn say(&mut self, line: usize, page: usize, message: String) {
        let message = format!("Table: {message}");
        self.found
            .push(json!({"line": line, "page": page, "message": message}));
    }
}

impl Cell {
    fn length(&self) -> usize {
        self.texts[0].len()
    }
}

/// How much of the row the line prints, in characters.
fn shared(row: &Row, line: &Line) -> usize {
    row.cells
        .iter()
        .map(|c| {
            if !c.maths
                && c.texts
                    .iter()
                    .any(|t| !t.is_empty() && line.text.contains(t.as_str()))
            {
                return 2 * c.texts[0].len();
            }
            c.words
                .iter()
                .filter(|w| line.words.contains(w))
                .map(String::len)
                .sum()
        })
        .sum()
}

/// The line each row is printed on, both in the page's order.
fn rows_at(table: &[Row], lines: &[Line]) -> Vec<Option<usize>> {
    let width = lines.len() + 1;
    let mut score = vec![0usize; (table.len() + 1) * width];
    for (r, row) in table.iter().enumerate() {
        for (j, line) in lines.iter().enumerate() {
            let here = score[r * width + j] + shared(row, line);
            let skip = score[r * width + j + 1].max(score[(r + 1) * width + j]);
            score[(r + 1) * width + j + 1] = here.max(skip);
        }
    }
    let mut out = vec![None; table.len()];
    let (mut r, mut j) = (table.len(), lines.len());
    while r > 0 && j > 0 {
        let here = score[r * width + j];
        if here == score[r * width + j - 1] {
            j -= 1;
        } else if here == score[(r - 1) * width + j] {
            r -= 1;
        } else {
            r -= 1;
            j -= 1;
            let own = here - score[r * width + j];
            let all: usize = table[r].cells.iter().map(Cell::length).sum();
            out[r] = (own * 5 >= all * 2).then_some(j);
        }
    }
    out
}

fn row(row: &Row, own: &Line, around: &[Line], out: &mut Report) {
    let mut places: Vec<(Range<usize>, &Cell)> = Vec::new();
    let mut whole = true;
    let printed: Vec<&String> = around.iter().flat_map(|l| &l.words).collect();
    let note: HashSet<&String> = row.cells.iter().flat_map(|c| &c.words).collect();
    let prints = |w: &str| {
        printed.iter().any(|v| *v == w)
            || w.len() > 3 && around.iter().any(|l| l.text.contains(w))
            // Cut at the end of a cell's line.
            || printed.iter().any(|v| {
                v.len() > 1
                    && w.len() > v.len()
                    && w.strip_prefix(v.as_str())
                    .is_some_and(|rest| printed.iter().any(|v| *v == rest.trim_start_matches('-')))
            })
    };
    for cell in &row.cells {
        if cell.length() == 0 {
            whole &= !cell.maths;
            continue;
        }
        out.cells += 1;
        let exact = cell.texts.iter().find_map(|t| {
            let mut at = own.text.match_indices(t.as_str()).map(|(at, _)| at);
            let first = at.next()?;
            Some((first..first + t.len(), at.next().is_none()))
        });
        if let Some((place, once)) = exact {
            out.matching += 1;
            if once && cell.length() > 1 {
                places.push((place, cell));
            } else {
                whole = false;
            }
            continue;
        }
        whole = false;
        let missing: Vec<&String> = cell.words.iter().filter(|w| !prints(w)).collect();
        if around
            .iter()
            .any(|l| cell.texts.iter().any(|t| l.text.contains(t.as_str())))
            || missing.is_empty() && !cell.words.is_empty()
        {
            out.matching += 1;
            continue;
        }
        let mut said = false;
        for word in &missing {
            let like = printed
                .iter()
                .find(|v| !note.contains(**v) && (misread(v, word) || alike(v, word)));
            if let Some(like) = like {
                said = true;
                out.say(
                    row.line,
                    own.page,
                    format!("PDF prints “{like}”, note has “{word}”"),
                );
            }
        }
        if said {
            continue;
        }
        match cell.texts.iter().find_map(|t| near(t, &own.text)) {
            Some(part) => out.say(
                row.line,
                own.page,
                format!("PDF prints “{part}”, note has “{}”", cell.shown),
            ),
            None => out.unread.push(row.line),
        }
    }
    for pair in places.windows(2) {
        let ((a, first), (b, second)) = (&pair[0], &pair[1]);
        if b.end <= a.start {
            whole = false;
            out.say(
                row.line,
                own.page,
                format!(
                    "PDF prints “{}” before “{}” in this row",
                    second.shown, first.shown
                ),
            );
        } else if b.start < a.end {
            whole = false;
        } else if whole || !row.cells.iter().any(|c| c.maths) {
            let between = &own.text[a.end..b.start];
            let count = between.chars().filter(|c| c.is_alphanumeric()).count();
            // Nothing of the note's stands there: a cell or a part of one was left out.
            let ours = row
                .cells
                .iter()
                .skip_while(|c| !std::ptr::eq(*c, *first))
                .skip(1)
                .take_while(|c| !std::ptr::eq(*c, *second))
                .any(|c| c.length() > 0)
                || places
                    .iter()
                    .any(|(p, _)| p.start >= a.end && p.end <= b.start);
            if (2..=24).contains(&count) && !ours {
                out.say(
                    row.line,
                    own.page,
                    format!("PDF prints “{between}” in this row, missing in note"),
                );
            }
        }
    }
}

/// Compares every table in the note with the page that prints it.
pub(super) fn check(text: &str, layout: &str) -> Value {
    let tables = tables(text);
    if tables.is_empty() || layout.trim().is_empty() {
        return Value::Null;
    }
    let pages: Vec<&str> = layout.split('\u{c}').collect();
    let squeezed: Vec<String> = pages.iter().map(|p| squeeze(p)).collect();
    let mut out = Report::default();
    let mut unplaced = Vec::new();
    for table in &tables {
        let Some(page) = page_of(table, &squeezed) else {
            unplaced.push(table[0].line);
            continue;
        };
        // A long table goes on over the page.
        let lines: Vec<Line> = (page.saturating_sub(1)..(page + 2).min(pages.len()))
            .flat_map(|p| pages[p].lines().map(move |l| (p + 1, l)))
            .filter(|(_, l)| !l.trim().is_empty())
            .map(|(page, l)| Line {
                page,
                text: squeeze(l),
                words: split(l),
            })
            .collect();
        let at = rows_at(table, &lines);
        for (r, line) in table.iter().enumerate() {
            let Some(own) = at[r] else {
                if line.cells.iter().any(|c| c.length() > 0) {
                    out.unread.push(line.line);
                }
                continue;
            };
            let before = at[..r].iter().rev().flatten().next().map_or(0, |j| j + 1);
            let after = at[r + 1..].iter().flatten().next().copied();
            let from = before.max(own.saturating_sub(WRAP));
            let to = after.unwrap_or(lines.len()).min(own + WRAP + 1);
            row(line, &lines[own], &lines[from..to], &mut out);
        }
    }
    out.unread.dedup();
    json!({
        "total": tables.len(),
        "cells": out.cells,
        "matching": out.matching,
        "differences": out.found,
        "unread": out.unread,
        "unplaced": unplaced,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PDF: &str = "The base units of the system are listed here.\n\
        Quantity          Symbol   Definition\n\
        kilogram          kg       6.957e8 * m\n\
        elementary        eV       1.602e-19\n\
        charge of one\n\
        candela           cd       1361 W/m2\n\
        Table 2: Base units.\u{c}Another page about something else entirely.";
    const NOTE: &str = "| Quantity | Symbol | Definition |\n| --- | --- | --- |\n\
        | kilogram | kg | `6.957e8*m` |\n\
        | elementary charge of one | eV | 1.602e-19 |\n\
        | **candela** | cd | 1361 W/m<sup>2</sup> |\n";

    fn messages(note: &str) -> Vec<(u64, String)> {
        check(note, PDF)["differences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| {
                (
                    d["line"].as_u64().unwrap(),
                    d["message"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn a_faithful_table_is_quiet_across_wrapped_cells_code_and_raised_figures() {
        let report = check(NOTE, PDF);
        assert_eq!(report["differences"], json!([]));
        assert_eq!(report["unread"], json!([]));
        assert_eq!(report["matching"], report["cells"]);
    }

    #[test]
    fn misread_moved_and_lost_cells_are_located() {
        for (from, to, line, message) in [
            (
                "kilogram",
                "kilogran",
                3,
                "PDF prints “kilogram”, note has “kilogran”",
            ),
            (
                "6.957e8",
                "6.951e8",
                3,
                "PDF prints “6.957e8*m”, note has “6.951e8*m”",
            ),
            (
                "charge",
                "change",
                4,
                "PDF prints “charge”, note has “change”",
            ),
            ("1361", "1367", 5, "PDF prints “1361”, note has “1367”"),
            (
                "| kg | `6.957e8*m` |",
                "| `6.957e8*m` | kg |",
                3,
                "PDF prints “kg” before “6.957e8*m” in this row",
            ),
            (
                "| cd |",
                "| |",
                5,
                "PDF prints “cd” in this row, missing in note",
            ),
        ] {
            assert_eq!(
                messages(&NOTE.replace(from, to)),
                [(line, format!("Table: {message}"))],
                "{to}"
            );
        }
    }

    #[test]
    fn a_table_the_pdf_does_not_print_is_left_to_the_reader() {
        let other = "| Ocean | Depth |\n| --- | --- |\n| Pacific | 4280 |\n";
        let report = check(other, PDF);
        assert_eq!(report["differences"], json!([]));
        assert_eq!(report["unplaced"], json!([1]));
        assert!(check("No table here.", PDF).is_null());
    }
}
