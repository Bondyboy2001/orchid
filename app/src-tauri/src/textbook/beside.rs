//! Words the note drops beside a formula.
//!
//! The word check needs a run of prose on both sides of a difference, and a formula ends the
//! run. Here a whole line of the note is laid against its passage in the PDF, each formula
//! free to stand for the letters and figures the PDF prints in its place. A word of prose
//! among those is one the note lost.

use super::words::{GAP, Note, UNKNOWN, WordIndex, alike, each_word, radical};
use std::collections::{HashMap, HashSet};
use std::ops::Range;

/// Matched words needed among the `NEAR` on each side of a lost word, and in all.
const SIDE: usize = 2;
const BOTH: usize = 7;
const NEAR: usize = 6;
/// Words in a row the note lacks that are another passage, not a slip.
const PASSAGE: usize = 4;
/// Pairs of words found in more places than this say nothing about where a line stands.
const COMMON: usize = 40;

pub(super) struct Slip {
    /// The word of the note it stands before, or that stands in its place when `changed`.
    pub word: usize,
    pub changed: bool,
    pub printed: u32,
    pub at: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum Step {
    Pair,
    NoteOnly,
    PdfOnly,
}

/// The stretch of the PDF where most of the line's neighbouring words stand.
fn place(ids: &[u32], width: usize, index: &WordIndex) -> Option<Range<usize>> {
    let mut hits: Vec<(usize, usize)> = Vec::new();
    let mut pairs = 0;
    for (i, w) in ids.windows(2).enumerate() {
        if w[0] == GAP || w[1] == GAP {
            continue;
        }
        pairs += 1;
        let from = hits.len();
        hits.extend(index.positions(w[0], w[1]).take(COMMON + 1).map(|p| (p, i)));
        if hits.len() - from > COMMON {
            hits.truncate(from);
        }
    }
    hits.sort_unstable();
    let (mut best, mut found) = (0, None);
    let mut inside: HashMap<usize, usize> = HashMap::new();
    let mut from = 0;
    for to in 0..hits.len() {
        *inside.entry(hits[to].1).or_default() += 1;
        while hits[to].0 - hits[from].0 > width {
            let n = inside.get_mut(&hits[from].1)?;
            *n -= 1;
            if *n == 0 {
                inside.remove(&hits[from].1);
            }
            from += 1;
        }
        if inside.len() > best {
            best = inside.len();
            found = Some(hits[from].0..hits[to].0);
        }
    }
    let found = found.filter(|_| best >= 3 && best * 10 >= pairs * 3)?;
    let slack = (width / 2).min(60);
    Some(found.start.saturating_sub(slack)..(found.end + slack).min(index.words.len()))
}

/// Lays the line against the passage, free to start and end anywhere in it.
fn align(
    ids: &[u32],
    words: &[String],
    pdf: &[u32],
    prose: &[bool],
    index: &WordIndex,
) -> Vec<(Step, usize, usize)> {
    let width = pdf.len() + 1;
    let mut score = vec![0i32; width];
    let mut from = vec![Step::Pair; (ids.len() + 1) * width];
    for i in 1..=ids.len() {
        let gap = ids[i - 1] == GAP;
        let mut diagonal = score[0];
        let skip = if gap { 0 } else { -4 };
        score[0] += skip;
        from[i * width] = Step::NoteOnly;
        for j in 1..width {
            let same = ids[i - 1] == pdf[j - 1];
            let pair = diagonal
                + if gap {
                    -1000
                } else if same {
                    8
                } else if ids[i - 1] == UNKNOWN
                    && alike(&index.names[pdf[j - 1] as usize], &words[i - 1])
                {
                    3
                } else {
                    -6
                };
            diagonal = score[j];
            let note_only = score[j] + skip;
            // A formula stands for the letters printed there, less gladly for prose.
            let pdf_only = score[j - 1]
                - match (gap, prose[j - 1]) {
                    (true, false) => 0,
                    (true, true) => 3,
                    (false, _) => 4,
                };
            let (best, step) = if pair >= note_only && pair >= pdf_only {
                (pair, Step::Pair)
            } else if note_only >= pdf_only {
                (note_only, Step::NoteOnly)
            } else {
                (pdf_only, Step::PdfOnly)
            };
            score[j] = best;
            from[i * width + j] = step;
        }
    }
    let mut j = (0..width)
        .max_by_key(|&j| (score[j], std::cmp::Reverse(j)))
        .unwrap_or(0);
    let mut i = ids.len();
    let mut steps = Vec::with_capacity(ids.len() + 16);
    while i > 0 {
        let step = from[i * width + j];
        match step {
            Step::Pair if j > 0 => {
                i -= 1;
                j -= 1;
            }
            Step::PdfOnly if j > 0 => j -= 1,
            _ => {
                i -= 1;
                steps.push((Step::NoteOnly, i, j));
                continue;
            }
        }
        steps.push((step, i, j));
    }
    steps.reverse();
    steps
}

/// The words lost from or misspelt in one line, whose words stand at `line` in the note.
fn line_slips(
    note: &Note,
    line: Range<usize>,
    index: &WordIndex,
    known: &HashSet<u32>,
    out: &mut Vec<Slip>,
) {
    let ids = &note.ids[line.clone()];
    let words = &note.words[line.clone()];
    let formulas: String = line
        .clone()
        .filter_map(|i| note.formulas.get(&i))
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    let width = ids.len() + formulas.len() / 2 + 20;
    let Some(range) = place(ids, width, index) else {
        return;
    };
    let pdf = &index.words[range.clone()];
    let prose: Vec<bool> = pdf
        .iter()
        .map(|&id| {
            let name = index.names[id as usize].as_str();
            let written = name.len() > 1 && known.contains(&id);
            let long = name.len() > 3 && name.bytes().all(|b| b.is_ascii_alphabetic());
            (written || long) && !formulas.contains(name)
        })
        .collect();
    let steps = align(ids, words, pdf, &prose, index);
    let same = |s: &(Step, usize, usize)| s.0 == Step::Pair && ids[s.1] == pdf[s.2];
    let mut k = 0;
    while k < steps.len() {
        // Words of prose the PDF has here, with nothing of the note's matched among them.
        let run = steps[k..].iter().take_while(|s| !same(s)).count();
        if run == 0 {
            k += 1;
            continue;
        }
        let (from, to) = (k, k + run);
        k = to;
        let lost: Vec<usize> = (from..to)
            .filter(|&n| steps[n].0 == Step::PdfOnly && prose[steps[n].2])
            .collect();
        let mut written = steps[from..to]
            .iter()
            .filter(|s| s.0 != Step::PdfOnly && ids[s.1] != GAP);
        // One word misspelt, or some lost: anything more is another passage.
        let changed = match (written.next(), written.next()) {
            (None, _) => None,
            (Some(s), None) if s.0 == Step::Pair && lost.is_empty() => Some(*s),
            _ => continue,
        };
        let changed = changed.filter(|s| {
            words[s.1].chars().count() > 3 && !radical(&index.names[pdf[s.2] as usize], &words[s.1])
        });
        if lost.is_empty() && changed.is_none() || lost.len() > PASSAGE {
            continue;
        }
        let near = |steps: &mut dyn Iterator<Item = &(Step, usize, usize)>| {
            steps
                .filter(|s| s.0 != Step::PdfOnly && ids[s.1] != GAP)
                .take(NEAR)
                .filter(|s| same(s))
                .count()
        };
        let left = near(&mut steps[..from].iter().rev());
        let right = near(&mut steps[to..].iter());
        if left < SIDE || right < SIDE || left + right < BOTH {
            continue;
        }
        if let Some((_, i, j)) = changed {
            out.push(Slip {
                word: line.start + i,
                changed: true,
                printed: pdf[j],
                at: range.start + j,
            });
        }
        for n in lost {
            // Part of a word cut at a line's end, or run together with the one beside it.
            let printed = index.names[pdf[steps[n].2] as usize].as_str();
            let about = |s: &&(Step, usize, usize)| s.0 != Step::PdfOnly && ids[s.1] != GAP;
            let word = |s: &(Step, usize, usize)| words[s.1].as_str();
            let before = steps[..n].iter().rev().find(about).map_or("", word);
            let after: Vec<&str> = steps[n..].iter().filter(about).take(2).map(word).collect();
            let part = |w: &str| {
                w.len() > printed.len() && (w.starts_with(printed) || w.ends_with(printed))
                    || w.len() > 2
                        && printed.len() > w.len()
                        && (printed.starts_with(w) || printed.ends_with(w))
            };
            if part(before) || after.iter().any(|w| part(w)) {
                continue;
            }
            let next = steps[n..].iter().find(|s| s.0 != Step::PdfOnly);
            out.push(Slip {
                changed: false,
                word: line.start + next.map_or(ids.len() - 1, |s| s.1),
                printed: pdf[steps[n].2],
                at: range.start + steps[n].2,
            });
        }
    }
}

/// The words the PDF prints beside a formula, or between two, that the note lacks or misspells.
pub(super) fn slips(note: &Note, index: &WordIndex) -> Vec<Slip> {
    // Words the note's own prose uses: the letters of a formula are not among them.
    let known: HashSet<u32> = note
        .ids
        .iter()
        .copied()
        .filter(|&id| id < UNKNOWN)
        .filter(|&id| {
            index.names[id as usize]
                .bytes()
                .all(|b| b.is_ascii_alphabetic())
        })
        .collect();
    let mut out = Vec::new();
    let mut from = 0;
    while from < note.lines.len() {
        let to = from + note.lines[from..].partition_point(|&n| n == note.lines[from]);
        if (from..to).any(|i| note.formulas.contains_key(&i)) && to - from < 1200 {
            line_slips(note, from..to, index, &known, &mut out);
        }
        from = to;
    }
    out
}

/// The letters a formula prints, run together: `\\text{in}` prints “in”, `\\theta` none.
pub(super) fn letters(formula: &str) -> String {
    let mut printed = String::with_capacity(formula.len());
    let mut rest = formula;
    while let Some(at) = rest.find('\\') {
        printed.push_str(&rest[..at]);
        let name = &rest[at + 1..];
        let len = name.bytes().take_while(u8::is_ascii_alphabetic).count();
        if matches!(
            &name[..len],
            "sin"
                | "cos"
                | "tan"
                | "log"
                | "ln"
                | "exp"
                | "min"
                | "max"
                | "sup"
                | "inf"
                | "lim"
                | "det"
                | "dim"
                | "ker"
                | "deg"
                | "gcd"
                | "arg"
                | "Pr"
                | "sinh"
                | "cosh"
                | "tanh"
        ) {
            printed.push_str(&name[..len]);
        } else if &name[..len] == "ell" {
            printed.push('l');
        }
        rest = &name[len..];
    }
    printed.push_str(rest);
    let mut out = String::new();
    each_word(&printed, |word| out.push_str(word));
    out
}

#[cfg(test)]
mod tests {
    use super::super::words::check;
    use super::*;

    const PDF: &str = "Suppose that the matrix A of size m by n is not singular and that x in R is a solution of the system. Then the value of f at x does not depend on the choice of t and only if every row holds is the family S closed under addition.";
    const NOTE: &str = "Suppose that the matrix $A$ of size $m$ by $n$ is not singular and that $x \\in R$ is a solution of the system. Then the value of $f$ at $x$ does not depend on the choice of $t$ and only if every row holds is the family $S$ closed under addition.";

    fn messages(note: &str) -> Vec<String> {
        check(note, &WordIndex::of_layout(PDF))["differences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["message"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn a_word_lost_beside_or_between_formulas_is_noticed() {
        assert_eq!(messages(NOTE), [] as [&str; 0]);
        for (from, to, message) in [
            (
                "is not singular",
                "is singular",
                "PDF prints “not” before “singular”, missing in note",
            ),
            (
                "does not depend",
                "does depend",
                "PDF prints “not” before “depend”, missing in note",
            ),
            (
                "solution of the system",
                "solution of system",
                "PDF prints “the” before “system”, missing in note",
            ),
            (
                "$t$ and only",
                "$t$ only",
                "PDF prints “and” beside the formula before “only”, missing in note",
            ),
            (
                "the family $S$",
                "the $S$",
                "PDF prints “family” beside the formula before “closed”, missing in note",
            ),
        ] {
            assert_eq!(messages(&NOTE.replacen(from, to, 1)), [message], "{to}");
        }
    }
}
