//! Where an excerpt of a note starts and ends, so that what it shows can be
//! read: formulas whole, words whole, a link in its sentence.

use std::ops::Range;

use crate::search::{HIT_END, HIT_START};

/// The most a formula at either end adds to an excerpt, in bytes.
const MOST_MATH: usize = 240;

/// Where the formula still open at the end of `s` (part of one line) starts.
fn open_math(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut open: Option<(usize, usize)> = None;
    let mut i = 0;
    while let Some(at) = memchr::memchr2(b'$', b'\\', &bytes[i..]) {
        i += at;
        if bytes[i] == b'\\' {
            i += 2;
        } else {
            let run = if bytes.get(i + 1) == Some(&b'$') {
                2
            } else {
                1
            };
            open = match open {
                Some((_, opened)) if opened <= run => None,
                Some(still) => Some(still),
                None => Some((i, run)),
            };
            i += run;
        }
        if i >= bytes.len() {
            break;
        }
    }
    open.map(|(at, _)| at)
}

/// The end of the formula that is open at `at`, if its line closes it.
fn math_end(text: &str, at: usize, line_end: usize) -> Option<usize> {
    let bytes = &text.as_bytes()[..line_end];
    let mut i = at;
    while let Some(found) = memchr::memchr2(b'$', b'\\', bytes.get(i..)?) {
        i += found;
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        return Some(
            i + if bytes.get(i + 1) == Some(&b'$') {
                2
            } else {
                1
            },
        );
    }
    None
}

pub(crate) fn line_end(text: &str, at: usize) -> usize {
    memchr::memchr(b'\n', &text.as_bytes()[at..]).map_or(text.len(), |i| at + i)
}

/// `span` of `text`, grown so that no formula is cut at either end, and with
/// its last word whole. The flag says whether more words follow on the line.
/// `keep`: the end isn't moved back past here.
pub(crate) fn readable(text: &str, span: Range<usize>, keep: usize) -> (Range<usize>, bool) {
    let Range { mut start, mut end } = span;
    let first_line = text[..start].rfind('\n').map_or(0, |i| i + 1);
    if let Some(open) = open_math(&text[first_line..start]) {
        let from = first_line + open;
        if start - from <= MOST_MATH && math_end(text, start, line_end(text, start)).is_some() {
            start = from;
        }
    }
    let last_line = text[start..end]
        .rfind('\n')
        .map_or(start, |i| start + i + 1);
    let stop = line_end(text, end);
    if open_math(&text[last_line..end]).is_some()
        && let Some(close) = math_end(text, end, stop)
        && close - end <= MOST_MATH
    {
        end = close;
    }
    let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
    if word(text[..end].chars().next_back())
        && word(text[end..].chars().next())
        && let Some(space) = text[keep.min(end)..end].rfind(char::is_whitespace)
    {
        end = keep.min(end) + space;
    }
    let more = text[end..stop].contains(char::is_alphanumeric);
    (start..if more { end } else { stop }, more)
}

/// The most of a sentence shown before the link, and from it on, in bytes.
const BEFORE: usize = 110;
const AFTER: usize = 170;

/// The sentence of `text` around the link that starts at byte `col` of line
/// `line`, the link marked as a search marks a match. None if there is no
/// such link there (the text has changed since it was indexed).
pub(crate) fn sentence(text: &str, line: usize, col: usize) -> Option<String> {
    let mut start = 0;
    for _ in 0..line {
        start = line_end(text, start) + 1;
        if start > text.len() {
            return None;
        }
    }
    let stop = line_end(text, start);
    let whole = &text[start..stop];
    let link = whole.get(col..)?;
    let len = if link.starts_with("[[") || link.starts_with("![[") {
        link.find("]]")? + 2
    } else {
        let close = link.find("](")?;
        close + link[close..].find(')')? + 1
    };
    let (from, to) = (col, col + len);
    let mut begin = 0;
    for (i, _) in whole[..from].match_indices(['.', '?', '!']) {
        if ends_sentence(whole, i) {
            begin = i + 1;
        }
    }
    let mut finish = whole[to..]
        .match_indices(['.', '?', '!'])
        .map(|(i, _)| to + i)
        .find(|&i| ends_sentence(whole, i))
        .map_or(whole.len(), |i| i + 1);
    let mut cut = false;
    if from - begin > BEFORE {
        let near = whole.ceil_char_boundary(from - BEFORE);
        begin = near + whole[near..from].find(' ').unwrap_or(0);
        cut = true;
    }
    let far = whole.floor_char_boundary((to.max(from + AFTER)).min(finish));
    let mut more = far < finish;
    if more {
        finish = far;
    }
    let (span, rest) = if more || cut {
        readable(whole, begin..finish, to)
    } else {
        (begin..finish, false)
    };
    more &= rest;
    let mut out = String::with_capacity(span.len() + 10);
    if cut {
        out.push('…');
    }
    out.push_str(whole[span.start..from].trim_start());
    out.push(HIT_START);
    out.push_str(&whole[from..to]);
    out.push(HIT_END);
    out.push_str(whole[to..span.end].trim_end());
    if more {
        out.push('…');
    }
    Some(out)
}

/// Whether the `.`, `?` or `!` at `i` ends a sentence: a space comes next,
/// then what can start another ("e.g. this" goes on), and it isn't in a
/// formula or the number of a list item.
fn ends_sentence(line: &str, i: usize) -> bool {
    let rest = &line[i + 1..];
    rest.starts_with(' ')
        && rest
            .trim_start()
            .starts_with(|c: char| c.is_uppercase() || matches!(c, '[' | '$' | '*' | '!'))
        && !line[..i]
            .trim_start_matches([' ', '\t', '>'])
            .bytes()
            .all(|b| b.is_ascii_digit())
        && open_math(&line[..i]).is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grown(text: &str, cut: &str) -> (String, bool) {
        let at = text.find(cut).unwrap();
        let (span, more) = readable(text, at..at + cut.len(), at);
        (text[span].to_string(), more)
    }

    #[test]
    fn formulas_are_kept_whole_at_either_end() {
        let text = r"With $f(x \mid \lambda) = e^{-x}$ the log is $n \log \$ x$, so on";
        assert_eq!(
            grown(text, "lambda) = e^{-x}$ the log is $n"),
            (text.replace("With ", "").replace(", so on", ""), true)
        );
        // Prices aren't formulas, and a `$` that never closes changes nothing.
        assert_eq!(grown("costs $5 a week", "a week").0, "a week");
        assert_eq!(grown("a b $x y", "b $x").0, "b $x");
        // Nor does one line's formula reach into the next.
        assert_eq!(grown("a $x\nb $y$ c", "b").0, "b");
    }

    #[test]
    fn a_word_cut_in_two_goes_and_a_last_full_stop_stays() {
        assert_eq!(grown("fixed and asks", "fixed an"), ("fixed".into(), true));
        assert_eq!(
            grown("the end.\nmore", "the end"),
            ("the end.".into(), false)
        );
        // The match itself is never cut.
        let (span, _) = readable("needles", 0..6, 6);
        assert_eq!(span, 0..6);
    }

    #[test]
    fn a_link_is_shown_in_its_sentence() {
        let s = |text: &str, line, col| {
            sentence(text, line, col).map(|s| s.replace([HIT_START, HIT_END], "|"))
        };
        let text = "# T\nFirst one. It follows, e.g. from [[Fisher|this]] and $a. B$ too. Last.";
        let col = text.lines().nth(1).unwrap().find("[[").unwrap();
        assert_eq!(
            s(text, 1, col).as_deref(),
            Some("It follows, e.g. from |[[Fisher|this]]| and $a. B$ too.")
        );
        assert_eq!(
            s("1. See [a](b.md)", 0, 7).as_deref(),
            Some("1. See |[a](b.md)|")
        );
        assert_eq!(s("é ![[x.png]]", 0, 3).as_deref(), Some("é |![[x.png]]|"));
        let long = format!("{}[[x]] {}", "word ".repeat(60), "tail ".repeat(60));
        let shown = s(&long, 0, 300).unwrap();
        assert!(
            shown.starts_with("…word") && shown.ends_with("tail…"),
            "{shown}"
        );
        assert!(shown.len() < 320);
        // Out of date: nothing, not a panic.
        assert_eq!(s("é", 0, 1), None);
        assert_eq!(s("short", 9, 2), None);
        assert_eq!(s("no link", 0, 3), None);
    }
}
