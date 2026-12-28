//! Exact search: a scan of the notes' text with match case, whole word and
//! regex options, for what the word index can't answer (`Cell` but not
//! `cell`, `cell` but not `cells`, `TODO.*kernel`).

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::excerpt::readable;
use crate::parse::line_at;
use crate::search::{HIT_END, HIT_START, HitLine, MORE_HITS, SearchHit};

/// How a search's text is matched; every option off is the word index.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExactSearch {
    pub match_case: bool,
    pub whole_word: bool,
    pub regex: bool,
}

/// How much an exact search matches, in all the notes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct MatchCount {
    pub notes: u32,
    pub matches: u32,
}

/// Characters kept either side of the first match in a snippet.
const AROUND: usize = 70;

pub(crate) fn matcher(query: &str, opts: ExactSearch) -> Result<Regex> {
    let pattern = if opts.regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let pattern = if opts.whole_word {
        format!(r"\b(?:{pattern})\b")
    } else {
        pattern
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!opts.match_case)
        .multi_line(true)
        .size_limit(1 << 22)
        .build()
        .map_err(|_| Error::BadPattern("Invalid regex".into()))
}

/// Required literal substrings that any match of `(query, opts)` must contain
/// (every match must satisfy each group; within a group, any literal may match).
pub(crate) struct Prefilter {
    pub groups: Vec<Vec<String>>,
}

pub(crate) fn prefilter_literals(query: &str, opts: ExactSearch) -> Option<Prefilter> {
    if !opts.regex {
        return Some(Prefilter {
            groups: vec![vec![query.to_string()]],
        });
    }
    // Parse case-sensitively for literal extraction even when `!opts.match_case`:
    // Tantivy's index is already lowercased, and case-insensitive HIR expands
    // every ASCII letter into `[aA]`, blowing up the literal extractor budget
    // into 2^k short permutations.
    let hir = regex_syntax::ParserBuilder::new()
        .case_insensitive(false)
        .multi_line(true)
        .build()
        .parse(query)
        .ok()?;
    let mut groups = Vec::new();
    let mut prefix_ext = regex_syntax::hir::literal::Extractor::new();
    prefix_ext.limit_class(8).limit_total(8);
    if let Some(lits) = usable_seq(&prefix_ext.extract(&hir)) {
        groups.push(lits);
    }
    let mut suffix_ext = regex_syntax::hir::literal::Extractor::new();
    suffix_ext
        .kind(regex_syntax::hir::literal::ExtractKind::Suffix)
        .limit_class(8)
        .limit_total(8);
    if let Some(lits) = usable_seq(&suffix_ext.extract(&hir))
        && groups.first() != Some(&lits)
    {
        groups.push(lits);
    }
    if groups.is_empty() {
        None
    } else {
        Some(Prefilter { groups })
    }
}

fn usable_seq(seq: &regex_syntax::hir::literal::Seq) -> Option<Vec<String>> {
    let lits = seq.literals()?;
    if lits.is_empty() || lits.len() > 8 {
        return None;
    }
    let mut out = Vec::with_capacity(lits.len());
    for lit in lits {
        let s = std::str::from_utf8(lit.as_bytes()).ok()?;
        if s.len() < 2 {
            return None;
        }
        out.push(s.to_string());
    }
    Some(out)
}

pub(crate) fn rank(re: &Regex, text: &str, regex: bool) -> Option<(usize, std::ops::Range<usize>)> {
    if !regex {
        let mut matches = re.find_iter(text);
        let first = matches.next()?;
        return Some((1 + matches.count(), first.range()));
    }
    let mut found = re.find_iter(text).filter(|m| !m.is_empty());
    let first = found.next()?;
    Some((1 + found.count(), first.range()))
}

pub(crate) fn preview(
    re: &Regex,
    path: String,
    text: &str,
    first: std::ops::Range<usize>,
) -> SearchHit {
    let (snippet, mut start, mut end) = excerpt(re, text, first);
    let mut line = line_at(text, start);
    let first_line = line;
    // The lines after it: past the end of the last one each time, as a line
    // is one match however many it has.
    let mut more = Vec::new();
    while more.len() < MORE_HITS
        && let Some(next) = re
            .find_iter(text.get(end..).unwrap_or_default())
            .find(|m| !m.is_empty())
    {
        let at = end + next.start()..end + next.end();
        let (snippet, line_start, line_end) = excerpt(re, text, at);
        line += line_at(&text[start..], line_start - start);
        (start, end) = (line_start, line_end);
        more.push(HitLine {
            snippet,
            line,
            section: None,
        });
    }
    SearchHit {
        path,
        snippet,
        line: first_line,
        section: None,
        more,
    }
}

/// The line `found` is on, trimmed around it with its matches marked, and
/// where that line starts and ends.
fn excerpt(re: &Regex, text: &str, found: std::ops::Range<usize>) -> (String, usize, usize) {
    let line_start = text[..found.start].rfind('\n').map_or(0, |i| i + 1);
    let line_end = text[found.end..]
        .find('\n')
        .map_or(text.len(), |i| found.end + i);
    let line = &text[line_start..line_end];
    // At most AROUND characters before the match, and ~2×AROUND after.
    let rel = found.start - line_start;
    let from = line[..rel]
        .char_indices()
        .rev()
        .nth(AROUND - 1)
        .map_or(0, |(i, _)| i);
    let to = line[rel..]
        .char_indices()
        .nth(2 * AROUND)
        .map_or(line.len(), |(i, _)| rel + i);
    let keep = (found.end - line_start).min(to);
    let (span, cut) = readable(line, from..to, keep);
    let shown = &line[span];
    let mut snippet = String::with_capacity(shown.len() + 8);
    let mut at = 0;
    for m in re.find_iter(shown).filter(|m| !m.is_empty()) {
        snippet.push_str(&shown[at..m.start()]);
        snippet.push(HIT_START);
        snippet.push_str(m.as_str());
        snippet.push(HIT_END);
        at = m.end();
    }
    snippet.push_str(&shown[at..]);
    let mut snippet = snippet.trim().to_string();
    if cut {
        snippet.push('…');
    }
    (snippet, line_start, line_end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(match_case: bool, whole_word: bool, regex: bool) -> ExactSearch {
        ExactSearch {
            match_case,
            whole_word,
            regex,
        }
    }

    fn find(query: &str, o: ExactSearch, text: &str) -> Option<(String, u32, usize)> {
        let re = matcher(query, o).unwrap();
        rank(&re, text, o.regex).map(|(n, first)| {
            let h = preview(&re, "n.md".into(), text, first);
            (h.snippet, h.line, n)
        })
    }

    #[test]
    fn match_case_tells_cell_from_cell() {
        let text = "a cell\nthe Cell here";
        assert_eq!(
            find("Cell", opts(true, false, false), text),
            Some(("the \u{2}Cell\u{3} here".into(), 1, 1))
        );
        assert_eq!(find("Cell", opts(false, false, false), text).unwrap().2, 2);
    }

    #[test]
    fn whole_word_skips_longer_words() {
        let text = "cells everywhere\none cell";
        assert_eq!(
            find("cell", opts(false, true, false), text),
            Some(("one \u{2}cell\u{3}".into(), 1, 1))
        );
        assert_eq!(find("cell", opts(false, false, false), text).unwrap().1, 0);
    }

    #[test]
    fn plain_text_is_literal_and_regex_is_not() {
        let text = "x a.b y\nTODO fix the kernel";
        assert_eq!(
            find("a.b", opts(false, false, false), "acb").map(|h| h.2),
            None
        );
        assert_eq!(find("a.b", opts(false, false, false), text).unwrap().1, 0);
        let (snippet, line, _) = find("TODO.*kernel", opts(true, false, true), text).unwrap();
        assert_eq!(
            (snippet.as_str(), line),
            ("\u{2}TODO fix the kernel\u{3}", 1)
        );
        // `.` never crosses a line; `^` is a line start.
        assert_eq!(find("y.TODO", opts(false, false, true), text), None);
        assert_eq!(find("^TODO", opts(false, false, true), text).unwrap().1, 1);
    }

    #[test]
    fn whole_word_wraps_alternatives() {
        let text = "cats and dogs\ndog";
        assert_eq!(find("cat|dog", opts(false, true, true), text).unwrap().1, 1);
    }

    #[test]
    fn bad_regex_is_an_error_and_empty_matches_are_none() {
        assert!(matcher("(", opts(false, false, true)).is_err());
        assert_eq!(find("x*", opts(false, false, true), "abc"), None);
    }

    #[test]
    fn every_other_line_with_a_match_is_listed_once() {
        let re = matcher("cell", opts(false, false, false)).unwrap();
        let text = "a cell\ncell, cell\nnone\nlast Cell";
        let (_, first) = rank(&re, text, false).unwrap();
        let hit = preview(&re, "n.md".into(), text, first);
        let more: Vec<_> = hit
            .more
            .iter()
            .map(|m| (m.line, m.snippet.as_str()))
            .collect();
        assert_eq!(hit.line, 0);
        assert_eq!(
            more,
            [
                (1, "\u{2}cell\u{3}, \u{2}cell\u{3}"),
                (3, "last \u{2}Cell\u{3}")
            ]
        );
        // `^` stays a line's start from one match to the next.
        let re = matcher("^a", opts(true, false, true)).unwrap();
        let (_, first) = rank(&re, "a\nba\na", true).unwrap();
        assert_eq!(
            preview(&re, "n.md".into(), "a\nba\na", first).more[0].line,
            2
        );
    }

    #[test]
    fn long_lines_are_trimmed_around_the_match() {
        let text = format!("{}needle{}", "é".repeat(500), "b".repeat(500));
        let (snippet, _, _) = find("needle", opts(false, false, false), &text).unwrap();
        assert_eq!(snippet.chars().count(), AROUND + 2 * AROUND + 3); // the marks and the …
        assert!(snippet.starts_with(&"é".repeat(AROUND)));
    }
}
