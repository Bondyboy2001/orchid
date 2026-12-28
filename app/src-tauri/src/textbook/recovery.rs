use std::{
    ops::Range,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::SystemTime,
};

pub(super) type FileStamp = (PathBuf, u64, Option<SystemTime>);

pub(super) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let canon = path.canonicalize().ok()?;
    let meta = std::fs::metadata(&canon).ok()?;
    Some((canon, meta.len(), meta.modified().ok()))
}

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cells(row: &str) -> Vec<&str> {
    row.trim_matches('|').split('|').map(str::trim).collect()
}

fn paragraph(lines: &[&str]) -> String {
    let mut text = String::new();
    for line in lines {
        let line = line.trim();
        if text.ends_with('-') && line.starts_with(char::is_lowercase) {
            text.pop();
        } else if !text.is_empty() {
            text.push(' ')
        }
        text.push_str(&collapse(line));
    }
    text
}

// Recover a page-top numeric matrix only when the exported rows, both
// adjoining pages and a numbered section all independently match.
fn gap(lines: &[String], range: Range<usize>, pages: &[&str]) -> Option<(usize, Vec<String>)> {
    let table = &lines[range.clone()];
    if table.len() < 5 || !table[0].starts_with('|') {
        return None;
    }
    let width = cells(&table[0]).len();
    let left = lines[..range.start].iter().rev().find(|s| !s.is_empty())?;
    let right = lines[range.end..]
        .iter()
        .find(|s| !s.is_empty())?
        .strip_prefix("- ")?;
    if left.len() < 48 || !left.ends_with(char::is_lowercase) || right.len() < 40 {
        return None;
    }
    let suffix = left.get(left.len() - 48..)?;
    let prefix = right.get(..40)?;
    let mut matches = pages
        .windows(3)
        .enumerate()
        .filter(|(_, p)| collapse(p[0]).ends_with(suffix) && collapse(p[2]).contains(prefix));
    let (index, window) = matches.next()?;
    let page = window[1];
    if matches.next().is_some() {
        return None;
    }
    let (matrix, rest) = page.split_once("\nTABLE ")?;
    let (label, rest) = rest.split_once(". ")?;
    if !label.contains('.')
        || !label.split('.').all(|n| n.parse::<u32>().is_ok())
        || !lines[..range.start]
            .iter()
            .rev()
            .take(80)
            .any(|s| s.contains(&format!("Table {label} ")))
    {
        return None;
    }
    let (caption, body) = rest.split_once("\n\n")?;
    let (lead, body) = body.trim().split_once("\n\n")?;
    if !lead.starts_with(char::is_lowercase)
        || !lead.ends_with('.')
        || !body.trim_end().ends_with(':')
    {
        return None;
    }
    let (heading, body) = body.trim().split_once('\n')?;
    let heading = collapse(heading);
    let section = heading.split_once(' ')?.0;
    if !section.contains('.')
        || !section.split('.').all(|n| n.parse::<u32>().is_ok())
        || !lines[range.end..]
            .iter()
            .take(100)
            .any(|s| s.starts_with(&format!("### {section}.1 ")))
    {
        return None;
    }
    let first = cells(&table[2]);
    let base = first[0].strip_suffix(" 1")?;
    let mut rows = table[..2].to_vec();
    let mut dots = false;
    for line in matrix
        .lines()
        .skip_while(|s| !s.trim_start().starts_with(first[0]))
    {
        let values: Vec<_> = line.split_whitespace().collect();
        if values.len() == width && values.iter().all(|s| matches!(*s, ".." | ".")) {
            dots = true;
            continue;
        }
        let name = format!("{base} {}", rows.len() - 1);
        let values = line.trim().strip_prefix(&name)?;
        if !values.starts_with(char::is_whitespace) || dots {
            return None;
        }
        let mut row = vec![name.as_str()];
        row.extend(
            values
                .split_whitespace()
                .map(|v| if v == "···" { "..." } else { v }),
        );
        if row.len() != width
            || !row[1..]
                .iter()
                .all(|v| matches!(*v, "•" | "...") || v.parse::<i64>().is_ok())
        {
            return None;
        }
        if let Some(old) = table.get(rows.len()) {
            let existing = cells(old);
            // OCR can shift a rating across a missing-value dot. Accept only
            // the same ordered observations at most one column away.
            let ratings = |cells: &[&str]| {
                cells
                    .iter()
                    .enumerate()
                    .skip(1)
                    .filter(|(_, v)| !matches!(**v, "•" | "" | "..."))
                    .map(|(i, v)| (i, v.to_string()))
                    .collect::<Vec<_>>()
            };
            let a = ratings(&existing);
            let b = ratings(&row);
            if existing.len() != width
                || existing[0] != row[0]
                || a.is_empty()
                || a.len() != b.len()
                || a.iter()
                    .zip(&b)
                    .any(|((i, v), (j, w))| v != w || i.abs_diff(*j) > 1)
                || existing[1..].iter().any(|v| v.is_empty()) && rows.len() + 1 != table.len()
            {
                return None;
            }
        }
        rows.push(format!("| {} |", row.join(" | ")));
    }
    if rows.len() <= table.len() {
        return None;
    }
    if dots {
        rows.push(format!("| {} |", vec!["⋮"; width].join(" | ")))
    }
    rows.extend([
        String::new(),
        format!(
            "**TABLE {label}.** {}",
            paragraph(&caption.lines().collect::<Vec<_>>())
        ),
        String::new(),
        paragraph(&lead.lines().collect::<Vec<_>>()),
        String::new(),
        format!("## {heading}"),
        String::new(),
    ]);
    let mut para = Vec::new();
    let lower_body = body.to_lowercase();
    for line in body.lines() {
        if line.starts_with("                              ")
            && line.split_whitespace().count() == 1
            && lower_body.matches(&line.trim().to_lowercase()).count() > 1
        {
            continue;
        }
        if (line.trim().is_empty() || line.starts_with("   ")) && !para.is_empty() {
            rows.extend([paragraph(&para), String::new()]);
            para.clear();
        }
        if !line.trim().is_empty() {
            para.push(line)
        }
    }
    if !para.is_empty() {
        rows.push(paragraph(&para))
    }
    Some((index + 2, rows))
}

pub(super) struct StampCache<T> {
    entries: Mutex<Vec<(FileStamp, T)>>,
    limit: usize,
}

impl<T: Clone> StampCache<T> {
    pub(super) const fn new(limit: usize) -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
            limit,
        }
    }

    pub(super) fn get(&self, stamp: &FileStamp) -> Option<T> {
        self.entries
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k == stamp)
            .map(|(_, v)| v.clone())
    }

    /// Keeps `value`, unless another thread got there first, and returns the one kept.
    pub(super) fn insert(&self, stamp: FileStamp, value: T) -> T {
        let mut cache = self.entries.lock().unwrap();
        if let Some((_, kept)) = cache.iter().find(|(k, _)| k == &stamp) {
            return kept.clone();
        }
        if cache.len() >= self.limit {
            cache.remove(0);
        }
        cache.push((stamp, value.clone()));
        value
    }
}

/// What `run` makes of the first copy of a command-line tool that starts. An app opened from
/// Finder has no Homebrew folder on its PATH.
pub(super) fn find_tool<T>(name: &str, run: impl Fn(&mut Command) -> Option<T>) -> Option<T> {
    ["", "/opt/homebrew/bin/", "/usr/local/bin/"]
        .iter()
        .find_map(|dir| run(&mut Command::new(format!("{dir}{name}"))))
}

pub(super) fn pdf_outline_cached(path: &Path) -> Option<Arc<Vec<crate::pdf_kit::PdfOutlineEntry>>> {
    static CACHE: StampCache<Option<Arc<Vec<crate::pdf_kit::PdfOutlineEntry>>>> =
        StampCache::new(4);
    let stamp = file_stamp(path);
    if let Some(key) = &stamp
        && let Some(hit) = CACHE.get(key)
    {
        return hit;
    }
    let outline = crate::pdf_kit::pdf_outline(path).map(Arc::new);
    if let Some(key) = stamp {
        CACHE.insert(key, outline.clone());
    }
    outline
}

pub(super) fn recover(
    lines: &mut Vec<String>,
    ranges: &[Range<usize>],
    source: &super::notation::Source,
) -> Vec<usize> {
    let mut restored = Vec::new();
    if ranges.is_empty() {
        return restored;
    }
    let text = source.layout();
    let pages: Vec<_> = text.split('\x0c').collect();
    for r in ranges.iter().rev() {
        if let Some((page, rows)) = gap(lines, r.clone(), &pages) {
            restored.push(page);
            lines.splice(r.clone(), rows);
        }
    }
    restored
}

// A page can end mid-word with glossary labels printed in the outer margin.
// Keep these as standalone terms only when every token occurs on that page.
pub(super) fn margin_words(lines: &mut Vec<String>, layout: &str) -> usize {
    let pages = layout.split('\x0c').collect::<Vec<_>>();
    // Precompute qualifying page-boundary hyphenated stems once in O(pages)
    // instead of rescanning all page pairs for every `"- "` in prose.
    let mut by_left: std::collections::HashMap<&str, Vec<(&str, String)>> =
        std::collections::HashMap::new();
    for pair in pages.windows(2) {
        let Some(last) = pair[0]
            .lines()
            .rev()
            .find(|s| s.trim().len() > 24 && !s.starts_with("                    "))
        else {
            continue;
        };
        let Some(body) = last.trim_end().strip_suffix('-') else {
            continue;
        };
        let Some((_, left)) = body.rsplit_once(' ') else {
            continue;
        };
        if left.len() < 2
            || !left.bytes().all(|b| b.is_ascii_alphabetic())
            || !left.ends_with(char::is_lowercase)
        {
            continue;
        }
        let Some(first) = pair[1].lines().skip(1).find(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some((suffix, next)) = first.trim().split_once(' ') else {
            continue;
        };
        if suffix.len() < 2 || !suffix.chars().all(|c| c.is_ascii_lowercase()) {
            continue;
        }
        let Some(next) = next.split_whitespace().next() else {
            continue;
        };
        by_left
            .entry(left)
            .or_default()
            .push((pair[0], format!(" {suffix} {next}")));
    }
    if by_left.is_empty() {
        return 0;
    }
    let mask = super::footnotes::prose(&lines.join("\n"));
    let mut repairs = Vec::new();
    for (i, visible) in mask.lines().enumerate() {
        if !visible.contains("- ") || !super::markdown::is_plain_prose_line(&lines[i]) {
            continue;
        }
        for (at, _) in visible.match_indices("- ") {
            let left = visible[..at]
                .rsplit(|c: char| !c.is_ascii_alphabetic())
                .next()
                .unwrap();
            if left.len() < 2 || !left.ends_with(char::is_lowercase) {
                continue;
            }
            let Some(entries) = by_left.get(left) else {
                continue;
            };
            let mut candidates = Vec::new();
            for (page0, needle) in entries {
                let Some((terms, _)) = visible[at + 2..].split_once(needle.as_str()) else {
                    continue;
                };
                if terms.is_empty()
                    || terms.len() > 96
                    || terms.contains("  ")
                    || !terms.split_whitespace().all(|w| page0.contains(w))
                {
                    continue;
                }
                candidates.push(terms.to_owned());
            }
            if candidates.len() == 1 {
                repairs.push((i, at, candidates.pop().unwrap()));
                break;
            }
        }
    }
    let count = repairs.len();
    for (i, at, terms) in repairs.into_iter().rev() {
        lines[i].replace_range(at..at + 3 + terms.len(), "");
        lines.splice(i..i, [format!("*{terms}*"), String::new()]);
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_only_a_uniquely_matched_numeric_gap() {
        let left = "Table 4.2 shows the data. Although the observations in this study are";
        let right = "Here are the first several points that we will discuss";
        let md = format!(
            "{left}\n| | A | B |\n| --- | --- | --- |\n| Case 1 | • | 2 |\n| Case 2 | 1 | • |\n| Case 3 | 3 |  |\n- {right}\n### 4.3.1 More"
        );
        let lines = md.lines().map(str::to_owned).collect::<Vec<_>>();
        let pdf = "Case 1 • 2\nCase 2 1 •\nCase 3 3 •\nCase 4 • 1\nTABLE 4.2. Measurements.\n\nquite varied, we can analyze them.\n\n4.3 Concepts\nWe make two points:";
        let (_, rows) = gap(&lines, 1..6, &[left, pdf, right]).unwrap();
        assert!(rows.contains(&"| Case 4 | • | 1 |".to_owned()));
        assert!(gap(&lines, 1..6, &[left, &pdf.replace("1 • 2", "1 • 3"), right]).is_none());
        assert!(gap(&lines, 1..6, &[left, pdf, right, left, pdf, right]).is_none());
    }

    #[test]
    fn separate_interleaved_margin_labels() {
        let mut lines =
            vec!["The idea is to have at hand a fam- basis function ily of functions.".to_owned()];
        assert_eq!(
            margin_words(
                &mut lines,
                "The idea is to have at hand a fam-\n                          basis function\n\x0cPage 2\nily of functions."
            ),
            1
        );
        assert_eq!(lines[0], "*basis function*");
        assert!(lines[2].contains("family of functions"));
    }
}
