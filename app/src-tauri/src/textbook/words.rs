//! Word-by-word comparison of a converted book's prose with its PDF text layer.
//!
//! A word is reported only when the words around it line up with one passage of the
//! PDF, so figures, margin notes and maths the text layer scrambles stay quiet. The PDF
//! is read in reading order: the layout text the other checks use interleaves columns.

use super::markdown::iter_unfenced_lines;
use super::printed::PdfText;
use super::recovery::{StampCache, file_stamp};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path, sync::Arc};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// Matching words needed around a difference unless the two words look alike.
const OTHER_CONTEXT: usize = 9;
const MAX_CONTEXT: usize = 8;
/// Matching words needed before a changed number: “… et al. (2019)” ends many captions.
const NUMBER_LEAD: usize = 4;

/// Letters in a row that show the note has a stretch of the PDF: about five words.
const SEEN: usize = 24;
/// Words in a row the note lacks before they count as a lost passage.
const LOST: usize = 20;
/// Letters in a “word” that is several run together.
const GLUED: usize = 18;
/// Letters of the note searched on each side of the place a passage belongs.
const AROUND: usize = 60;
/// The words a book uses most, which prose is full of and figures and listings are not.
const FREQUENT: usize = 60;

/// Ids outside the PDF's vocabulary: a gap in the prose, and a word the PDF never prints.
pub(super) const GAP: u32 = u32::MAX;
pub(super) const UNKNOWN: u32 = u32::MAX - 1;

/// Calls `emit` with each lowercase, accent-free word or number of `text`.
pub(super) fn each_word(text: &str, mut emit: impl FnMut(&str)) {
    let mut word = String::new();
    // Spacing accents (ˆ ˜ ´) stand beside their letter in some PDFs.
    let accent = |c: char| is_combining_mark(c) || matches!(c, '\u{2b0}'..='\u{2ff}');
    for c in text.nfkd().filter(|c| !accent(*c)) {
        if c.is_alphanumeric() {
            match c {
                'œ' | 'Œ' => word.push_str("oe"),
                'æ' | 'Æ' => word.push_str("ae"),
                'ł' | 'Ł' => word.push('l'),
                'ø' | 'Ø' => word.push('o'),
                _ => word.extend(c.to_lowercase()),
            }
        } else if !word.is_empty() {
            emit(&word);
            word.clear();
        }
    }
    if !word.is_empty() {
        emit(&word);
    }
}

#[derive(Default)]
pub(super) struct WordIndex {
    ids: HashMap<String, u32>,
    pub(super) names: Vec<String>,
    counts: Vec<u32>,
    pub(super) words: Vec<u32>,
    page_starts: Vec<usize>,
    /// Every pair of neighbouring words with its position, sorted for lookup.
    pairs: Vec<(u64, u32)>,
}

fn pair(a: u32, b: u32) -> u64 {
    (u64::from(a) << 32) | u64::from(b)
}

impl WordIndex {
    /// The index of a PDF, kept for as long as the file stays the same.
    pub(super) fn cached(path: &Path) -> Arc<Self> {
        static CACHE: StampCache<Arc<WordIndex>> = StampCache::new(2);
        let stamp = file_stamp(path);
        if let Some(hit) = stamp.as_ref().and_then(|key| CACHE.get(key)) {
            return hit;
        }
        let pages = crate::pdf_search::pdf_pages(path).unwrap_or_default();
        let index = Arc::new(Self::build(&pages));
        if let Some(key) = stamp {
            CACHE.insert(key, Arc::clone(&index));
        }
        index
    }

    /// The index of a PDF's layout text, kept like `cached`; none when it has no such text.
    pub(super) fn cached_layout(path: &Path) -> Option<Arc<Self>> {
        static CACHE: StampCache<Arc<WordIndex>> = StampCache::new(2);
        let stamp = file_stamp(path);
        if let Some(hit) = stamp.as_ref().and_then(|key| CACHE.get(key)) {
            return Some(hit);
        }
        let layout = PdfText::of(path);
        if layout.is_empty() {
            return None;
        }
        let index = Arc::new(Self::of_layout(layout.text()));
        if let Some(key) = stamp {
            CACHE.insert(key, Arc::clone(&index));
        }
        Some(index)
    }

    /// The index of text whose pages end in form feeds.
    pub(super) fn of_layout(layout: &str) -> Self {
        let pages: Vec<String> = layout.split('\u{c}').map(str::to_owned).collect();
        Self::build(&pages)
    }

    fn build(pages: &[String]) -> Self {
        let mut index = Self::default();
        for page in pages {
            index.page_starts.push(index.words.len());
            let mut joined = String::with_capacity(page.len());
            let mut lines = page.lines().map(str::trim).peekable();
            while let Some(line) = lines.next() {
                let split = line
                    .strip_suffix(['-', '\u{ad}'])
                    .filter(|head| head.ends_with(char::is_alphabetic));
                match (split, lines.peek()) {
                    (Some(head), Some(next)) if next.starts_with(char::is_lowercase) => {
                        joined.push_str(head);
                    }
                    // A word cut by the page's end is no word.
                    (Some(head), None) => {
                        joined.push_str(head.trim_end_matches(char::is_alphabetic));
                    }
                    _ => {
                        joined.push_str(line);
                        joined.push(' ');
                    }
                }
            }
            each_word(&joined, |word| index.push(word));
        }
        index.pairs = index
            .words
            .windows(2)
            .enumerate()
            .map(|(at, w)| (pair(w[0], w[1]), at as u32))
            .collect();
        index.pairs.sort_unstable();
        index
    }

    fn push(&mut self, word: &str) {
        let id = match self.ids.get(word) {
            Some(&id) => id,
            None => {
                let id = self.names.len() as u32;
                self.ids.insert(word.to_owned(), id);
                self.names.push(word.to_owned());
                self.counts.push(0);
                id
            }
        };
        self.counts[id as usize] += 1;
        self.words.push(id);
    }

    pub(super) fn positions(&self, a: u32, b: u32) -> impl Iterator<Item = usize> + '_ {
        let key = pair(a, b);
        let start = self.pairs.partition_point(|p| p.0 < key);
        self.pairs[start..]
            .iter()
            .take_while(move |p| p.0 == key)
            .map(|p| p.1 as usize)
    }

    fn prints(&self, phrase: &[u32]) -> bool {
        self.positions(phrase[0], phrase[1])
            .any(|at| self.words.get(at + 2) == Some(&phrase[2]))
    }

    /// Whether the PDF prints these words one after the other.
    fn contains(&self, words: &[String]) -> bool {
        let ids: Option<Vec<u32>> = words.iter().map(|w| self.ids.get(w).copied()).collect();
        ids.is_some_and(|ids| {
            self.positions(ids[0], ids[1])
                .any(|at| self.words[at..].starts_with(&ids))
        })
    }

    fn page(&self, at: usize) -> usize {
        self.page_starts.partition_point(|&s| s <= at)
    }

    fn count(&self, word: &str) -> u32 {
        self.ids.get(word).map_or(0, |&id| self.counts[id as usize])
    }
}

pub(super) struct Note {
    pub ids: Vec<u32>,
    pub words: Vec<String>,
    pub lines: Vec<usize>,
    /// The letters of the formula at each gap that stands for one within a line.
    pub formulas: HashMap<usize, String>,
}

impl Note {
    fn gap(&mut self, line: usize) {
        if self.ids.last() != Some(&GAP) {
            self.ids.push(GAP);
            self.words.push(String::new());
            self.lines.push(line);
        }
    }

    fn text(&mut self, text: &str, line: usize, index: &WordIndex) {
        each_word(text, |word| {
            self.ids
                .push(index.ids.get(word).copied().unwrap_or(UNKNOWN));
            self.words.push(word.to_owned());
            self.lines.push(line);
        });
    }

    /// The prose of a Markdown note, with a gap wherever maths, a listing, a table cell or
    /// an image stands between words.
    fn parse(text: &str, index: &WordIndex) -> Self {
        let mut note = Self {
            ids: Vec::new(),
            words: Vec::new(),
            lines: Vec::new(),
            formulas: HashMap::new(),
        };
        let front_matter = text
            .strip_prefix("---\n")
            .and_then(|rest| rest.split_once("\n---\n"))
            .map_or(0, |(head, _)| head.lines().count() + 2);
        let mut display = false;
        let mut previous = 0;
        for (line, raw) in iter_unfenced_lines(text) {
            if line <= front_matter {
                continue;
            }
            if line != previous + 1 {
                note.gap(line);
            }
            previous = line;
            for (i, part) in raw.split("$$").enumerate() {
                if i > 0 {
                    display = !display;
                    note.gap(line);
                }
                if !display {
                    note.inline(part, line, index);
                }
            }
        }
        note
    }

    fn inline(&mut self, mut rest: &str, line: usize, index: &WordIndex) {
        let mut prose = String::with_capacity(rest.len());
        // The cells of a table are compared one by one elsewhere.
        let table = rest.trim_start_matches(['>', ' ']).starts_with('|');
        while let Some(at) = rest.find(['$', '`', '|', '<', '[', ']', '\\']) {
            prose.push_str(&rest[..at]);
            let tail = &rest[at..];
            let mark = tail.as_bytes()[0];
            let after = &tail[1..];
            // The end of a construct whose content is not prose, and whether it parts words.
            let (skip, gap) = match mark {
                b'\\' => (1 + after.chars().next().map_or(0, char::len_utf8), false),
                b'$' => (after.find('$').map_or(1, |end| end + 2), true),
                // The PDF prints code within a sentence like any other words of it.
                b'`' => {
                    let ticks = tail.bytes().take_while(|&b| b == b'`').count();
                    let code = &tail[ticks..];
                    let end = code.find(&tail[..ticks]);
                    prose.push(' ');
                    prose.push_str(&code[..end.unwrap_or(0)]);
                    (end.map_or(ticks, |end| end + 2 * ticks), false)
                }
                b'|' => (1, true),
                b'<' if after.starts_with(|c: char| c == '/' || c.is_ascii_alphabetic()) => {
                    (after.find('>').map_or(1, |end| end + 2), false)
                }
                b'[' if after.starts_with(['^', '!']) => {
                    (after.find(']').map_or(1, |end| end + 2), false)
                }
                b']' if after.starts_with('(') => (after.find(')').map_or(1, |end| end + 2), false),
                _ => (1, false),
            };
            if gap {
                self.text(&prose, line, index);
                prose.clear();
                self.gap(line);
                if mark == b'$' && !table {
                    let body = &tail[1..skip.max(2) - 1];
                    let letters = super::beside::letters(body);
                    self.formulas
                        .entry(self.ids.len() - 1)
                        .or_default()
                        .push_str(&letters);
                }
            } else {
                prose.push(' ');
            }
            rest = &tail[skip..];
        }
        prose.push_str(rest);
        self.text(&prose, line, index);
    }
}

/// Whether two words differ by no more than a misreading: one edit in three letters.
pub(super) fn alike(a: &str, b: &str) -> bool {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let longest = a.len().max(b.len());
    let limit = longest / 3;
    if a.len().abs_diff(b.len()) > limit || a.iter().chain(&b).any(char::is_ascii_digit) {
        return false;
    }
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, y) in b.iter().enumerate() {
            let substituted = diagonal + usize::from(x != y);
            diagonal = row[j + 1];
            row[j + 1] = substituted.min(diagonal + 1).min(row[j] + 1);
        }
    }
    row[b.len()] <= limit
}

/// The text layer prints a radical sign as a stray “p” on the next word.
pub(super) fn radical(printed: &str, word: &str) -> bool {
    printed.strip_suffix('p') == Some(word) || printed.strip_prefix('p') == Some(word)
}

fn run(a: impl Iterator<Item = u32>, b: impl Iterator<Item = u32>) -> usize {
    a.zip(b)
        .take(MAX_CONTEXT)
        .take_while(|(x, y)| x == y && *x < UNKNOWN)
        .count()
}

/// How one place in the note departs from the PDF.
struct Difference {
    context: usize,
    /// How much of `context` comes before the difference.
    lead: usize,
    at: usize,
    printed: Option<u32>,
    written: bool,
}

/// The best-supported difference at note word `i`, or `None` when the PDF agrees or no
/// passage lines up.
fn difference(note: &Note, i: usize, index: &WordIndex) -> Option<Difference> {
    let (n, p) = (&note.ids, &index.words);
    let mut best: Option<Difference> = None;
    // The note's own passage in the PDF is the one with the most words before it in common.
    let (mut longest, mut own) = (0, 0);
    for start in index.positions(n[i - 2], n[i - 1]) {
        let at = start + 2;
        let get = |k: usize| p.get(k).copied().unwrap_or(GAP);
        if get(at) == n[i] && (get(at + 1) == n[i + 1] || n[i + 1] == GAP) {
            return None;
        }
        let before = p[..at]
            .iter()
            .rev()
            .zip(n[..i].iter().rev())
            .take(4 * MAX_CONTEXT)
            .take_while(|(x, y)| x == y && **x < UNKNOWN)
            .count();
        longest = longest.max(before);
        // Where the PDF and the note resume after one changed, missing or added word.
        for (pdf_next, note_next) in [(at + 1, i + 1), (at + 1, i), (at, i + 1)] {
            if get(pdf_next) != n[note_next] {
                continue;
            }
            let right = run(
                p[pdf_next..].iter().copied(),
                n[note_next..].iter().copied(),
            );
            if right < 2 {
                continue;
            }
            let left = run(p[..at].iter().rev().copied(), n[..i].iter().rev().copied());
            if best.as_ref().is_none_or(|b| left + right > b.context) {
                own = before;
                best = Some(Difference {
                    context: left + right,
                    lead: left,
                    at,
                    printed: (pdf_next > at).then(|| p[at]),
                    written: note_next > i,
                });
            }
        }
    }
    best.filter(|_| own >= longest)
}

/// Whether a difference is worth a reader's time.
fn supported(note: &Note, i: usize, d: &Difference, index: &WordIndex) -> bool {
    let word = note.words[i].as_str();
    // Labels such as “Notebook 4.2” sit in the margin, so they land anywhere in the prose.
    let prose = |w: &str| {
        w.len() > 1
            && w.bytes().all(|b| b.is_ascii_alphabetic())
            && !matches!(
                w.trim_end_matches('s'),
                "appendix" | "figure" | "notebook" | "problem" | "table"
            )
    };
    let number = |w: &str| w.starts_with(|c: char| c.is_ascii_digit());
    match d.printed.map(|id| index.names[id as usize].as_str()) {
        Some(printed) if d.written => {
            if radical(printed, word) {
                false
            } else if d.context >= OTHER_CONTEXT {
                (prose(printed) && prose(word))
                    || (d.lead >= NUMBER_LEAD && number(printed) && number(word))
            } else {
                // A phrase the PDF prints elsewhere is a different passage, not a misreading.
                alike(printed, word) && !index.prints(&note.ids[i - 1..=i + 1])
            }
        }
        // Footnote marks, list numbers and stray maths letters are not lost words.
        Some(printed) => d.context >= OTHER_CONTEXT && prose(printed),
        None => d.context >= OTHER_CONTEXT && prose(word),
    }
}

/// A word the PDF never prints, matched to a lookalike beside the same neighbours.
fn misspelling(note: &Note, i: usize, index: &WordIndex) -> Option<usize> {
    let word = &note.words[i];
    if note.ids[i] != UNKNOWN || word.chars().count() < 4 {
        return None;
    }
    let near = |a: usize, b: usize, offset: isize| {
        let (a, b) = (*note.ids.get(a)?, *note.ids.get(b)?);
        if a >= UNKNOWN || b >= UNKNOWN {
            return None;
        }
        index
            .positions(a, b)
            .filter_map(|p| p.checked_add_signed(offset))
            .find(|&p| {
                index.words.get(p).is_some_and(|&id| {
                    let printed = &index.names[id as usize];
                    alike(printed, word) && !radical(printed, word)
                })
            })
    };
    (i >= 2)
        .then(|| near(i - 2, i - 1, 2))
        .flatten()
        .or_else(|| near(i + 1, i + 2, -1))
}

/// Passages of the PDF's prose that are nowhere in the note, each at the note line it should
/// follow. Letters are compared without their spaces, so words run together do no harm.
fn lost(text: &str, index: &WordIndex, least: usize) -> Vec<Value> {
    let hash = |letters: &[u8]| {
        letters.iter().fold(0xcbf2_9ce4_8422_2325_u64, |h, &b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        })
    };
    let mut printed = Vec::new();
    let mut starts = Vec::with_capacity(index.words.len());
    for &id in &index.words {
        starts.push(printed.len());
        printed.extend_from_slice(index.names[id as usize].as_bytes());
    }
    let mut windows: HashMap<u64, Vec<u32>> = HashMap::with_capacity(starts.len());
    for (word, &start) in starts.iter().enumerate() {
        if let Some(letters) = printed.get(start..start + SEEN) {
            windows.entry(hash(letters)).or_default().push(word as u32);
        }
    }
    let mut written = Vec::with_capacity(text.len());
    let mut lines = Vec::new();
    for line in text.lines() {
        lines.push(written.len());
        // A link's address stands between words the PDF prints side by side.
        let mut parts = line.split("](");
        each_word(parts.next().unwrap_or_default(), |w| {
            written.extend_from_slice(w.as_bytes());
        });
        for part in parts {
            let shown = part.split_once(')').map_or(part, |(_, shown)| shown);
            each_word(shown, |w| written.extend_from_slice(w.as_bytes()));
        }
    }
    // Running heads and feet, which converters leave out.
    let repeated = |words: &[u32]| {
        words.len() >= 4 && index.page(words[0] as usize) != index.page(words[3] as usize)
    };
    // Which words are in the note, and where those that start a passage found once are.
    let mut seen = vec![false; starts.len()];
    let mut place = vec![None; starts.len()];
    for words in windows.values().filter(|words| repeated(words)) {
        for &word in words {
            let end = starts[word as usize] + SEEN;
            let past = starts.partition_point(|&s| s < end);
            seen[word as usize..past].fill(true);
        }
    }
    for (at, letters) in written.windows(SEEN).enumerate() {
        let Some(words) = windows.get(&hash(letters)) else {
            continue;
        };
        for &word in words {
            let word = word as usize;
            let end = starts[word] + SEEN;
            let past = starts.partition_point(|&s| s < end);
            seen[word..past].fill(true);
            if words.len() == 1 {
                place[word] = Some(at);
            }
        }
    }
    let mut frequent: Vec<usize> = (0..index.names.len())
        .filter(|&id| index.names[id].len() > 1 && index.names[id].chars().all(char::is_alphabetic))
        .collect();
    frequent.sort_by_key(|&id| (std::cmp::Reverse(index.counts[id]), id));
    frequent.truncate(FREQUENT);
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(start) = (from..seen.len()).find(|&k| !seen[k]) {
        // A few words the note prints elsewhere do not end the passage.
        let mut end = start + 1;
        while let Some(next) = (end..seen.len().min(end + 7)).find(|&k| !seen[k]) {
            end = next + 1;
        }
        from = end;
        let words = &index.words[start..end];
        let names = || words.iter().map(|&id| index.names[id as usize].as_str());
        let letters = |test: &dyn Fn(&str) -> bool| -> usize {
            names().filter(|w| test(w)).map(str::len).sum()
        };
        let all = letters(&|_| true);
        let common = words
            .iter()
            .filter(|&&id| frequent.contains(&(id as usize)))
            .count();
        // A reading that runs words together still has them, in longer ones than any word.
        let numbers = names()
            .filter(|w| w.starts_with(|c: char| c.is_ascii_digit()))
            .count();
        let glued = letters(&|w| w.chars().count() > GLUED) * 2 > all;
        if words.len().max(all / 6) < least
            || !glued && common * 5 < words.len()
            || numbers * 11 > words.len() * 3
        {
            continue;
        }
        // Maths comes out of the PDF in another order than it is written, which hides the
        // words between formulas from the search above. They are still at that place.
        let middle = |mut at: Vec<usize>| {
            at.sort_unstable();
            at.get(at.len() / 2).copied()
        };
        let before = middle(
            (0..start)
                .rev()
                .take(400)
                .filter_map(|k| place[k])
                .take(7)
                .collect(),
        );
        let after = middle(
            (end..seen.len())
                .take(400)
                .filter_map(|k| place[k])
                .take(7)
                .collect(),
        );
        let near = match (before, after) {
            (Some(b), Some(a)) if b <= a && a - b < 40 * words.len() + 4 * AROUND => (b, a),
            (Some(b), _) => (b, b + 8 * words.len()),
            (None, Some(a)) => (a.saturating_sub(8 * words.len()), a),
            (None, None) => (0, 0),
        };
        let near =
            &written[near.0.saturating_sub(AROUND)..(near.1 + SEEN + AROUND).min(written.len())];
        let mut long: HashMap<&[u8], usize> = HashMap::new();
        for name in names() {
            if name.chars().count() > 3 && name.chars().all(char::is_alphabetic) {
                *long.entry(name.as_bytes()).or_default() += 1;
            }
        }
        let absent: usize = long
            .iter()
            .map(|(w, &printed)| {
                let here = near.windows(w.len()).filter(|at| at == w).count();
                printed.saturating_sub(here)
            })
            .sum();
        if absent < if glued { 2 } else { least / 4 } || absent * 2 < long.values().sum() {
            continue;
        }
        // What stands before the note's first words is a cover or a contents list.
        let Some(line) = before.map(|at| lines.partition_point(|&l| l <= at)) else {
            continue;
        };
        let first: Vec<&str> = names().take(9).collect();
        found.push(
            json!({"line": line, "page": index.page(start), "lost": words.len(),
            "message": format!("PDF prints {} words after this line that the note lacks: “{} …”",
                words.len(), first.join(" "))}),
        );
    }
    found
}

#[cfg(test)]
pub(super) fn check(text: &str, index: &WordIndex) -> Value {
    check_twice(text, index, || None)
}

/// The words around note word `i`, up to the nearest gap on each side.
fn phrase(note: &Note, i: usize) -> &[String] {
    const BESIDE: usize = 4;
    let known = |k: &usize| note.ids[*k] != GAP;
    let from = (i.saturating_sub(BESIDE)..i).rev().take_while(known).last();
    let to = (i..note.ids.len())
        .take(BESIDE + 1)
        .take_while(known)
        .last();
    &note.words[from.unwrap_or(i)..to.map_or(i, |to| to + 1)]
}

/// Compares the note's prose with the PDF and lists each word that differs. A second reading
/// of the PDF's text settles what the first one misread, such as words run together.
pub(super) fn check_twice(
    text: &str,
    index: &WordIndex,
    second: impl FnOnce() -> Option<Arc<WordIndex>>,
) -> Value {
    if index.words.is_empty() {
        return Value::Null;
    }
    std::thread::scope(|s| {
        let lost = s.spawn(|| lost(text, index, LOST));
        compare(text, index, || lost.join().unwrap(), second)
    })
}

fn compare(
    text: &str,
    index: &WordIndex,
    lost: impl FnOnce() -> Vec<Value>,
    second: impl FnOnce() -> Option<Arc<WordIndex>>,
) -> Value {
    let note = Note::parse(text, index);
    let mut compared = 0usize;
    let mut found = Vec::new();
    for i in 0..note.ids.len() {
        if note.ids[i] == GAP {
            continue;
        }
        compared += 1;
        let known = |k: usize| note.ids.get(k).is_some_and(|&id| id < UNKNOWN);
        let hit = (i >= 2 && known(i - 2) && known(i - 1) && i + 1 < note.ids.len())
            .then(|| difference(&note, i, index))
            .flatten()
            .filter(|d| supported(&note, i, d, index))
            .map(|d| {
                (
                    d.at,
                    d.printed.map(|id| index.names[id as usize].as_str()),
                    d.written.then_some(note.words[i].as_str()),
                )
            })
            .or_else(|| {
                misspelling(&note, i, index).map(|at| {
                    let id = index.words[at] as usize;
                    (
                        at,
                        Some(index.names[id].as_str()),
                        Some(note.words[i].as_str()),
                    )
                })
            });
        let Some((at, printed, written)) = hit else {
            continue;
        };
        // Some text layers join a word to the symbol or the word beside it.
        if let (Some(p), Some(w)) = (printed, written)
            && p.len() > w.len()
        {
            let beside = |k: Option<usize>| k.and_then(|k| note.words.get(k)).map(String::as_str);
            let (before, after) = (beside(i.checked_sub(1)), beside(Some(i + 1)));
            let joined = |rest: &str, word: Option<&str>| {
                word == Some(rest) || word == Some("") && rest.chars().count() <= 3
            };
            if p.strip_suffix(w).is_some_and(|rest| joined(rest, before))
                || p.strip_prefix(w).is_some_and(|rest| joined(rest, after))
            {
                continue;
            }
        }
        // A one-off spelling in the PDF of a word it otherwise prints as the note does.
        let typo = matches!((printed, written), (Some(p), Some(w))
            if index.count(p) == 1 && index.count(w) >= 3 && alike(p, w));
        let message = match (printed, written) {
            (Some(p), Some(w)) if typo => {
                format!("PDF prints “{p}”, note has “{w}” (probable printed typo)")
            }
            (Some(p), Some(w)) => format!("PDF prints “{p}”, note has “{w}”"),
            (Some(p), None) => {
                format!(
                    "PDF prints “{p}” before “{}”, missing in note",
                    note.words[i]
                )
            }
            (None, w) => format!("Note adds “{}”, not in PDF", w.unwrap_or_default()),
        };
        let finding = json!({"line": note.lines[i], "page": index.page(at),
            "printed": printed, "written": written, "typo": typo, "message": message});
        found.push((i, finding));
    }
    for slip in super::beside::slips(&note, index) {
        let line = note.lines[slip.word];
        let printed = index.names[slip.printed as usize].as_str();
        if found
            .iter()
            .any(|(_, f)| f["line"] == line && f["printed"] == printed)
        {
            continue;
        }
        let word = note.words[slip.word].as_str();
        let message = if slip.changed {
            format!("PDF prints “{printed}”, note has “{word}”")
        } else if word.is_empty() {
            format!("PDF prints “{printed}” before a formula, missing in note")
        } else if slip.word > 0 && note.ids[slip.word - 1] == GAP {
            format!("PDF prints “{printed}” beside the formula before “{word}”, missing in note")
        } else {
            format!("PDF prints “{printed}” before “{word}”, missing in note")
        };
        found.push((
            slip.word,
            json!({"line": line, "page": index.page(slip.at), "printed": printed,
                "written": slip.changed.then_some(word), "typo": false, "at": slip.at,
                "message": message}),
        ));
    }
    found.sort_by_key(|(i, _)| *i);
    let mut lost = lost();
    if !(found.is_empty() && lost.is_empty())
        && let Some(second) = second()
    {
        found.retain_mut(|(i, finding)| {
            // Beside a formula the two readings have to agree on a neighbour of the word.
            if let Some(at) = finding.as_object_mut().and_then(|f| f.remove("at")) {
                let at = at.as_u64().unwrap_or_default() as usize;
                let name = |k: usize| Some(index.names[*index.words.get(k)? as usize].clone());
                return [at.checked_sub(1), Some(at)]
                    .into_iter()
                    .flatten()
                    .filter_map(|k| Some([name(k)?, name(k + 1)?]))
                    .any(|pair| second.contains(&pair));
            }
            let words = phrase(&note, *i);
            words.len() < 5 || !second.contains(words)
        });
        if !lost.is_empty() {
            let again = self::lost(text, &second, LOST / 2);
            lost.retain(|row| again.iter().any(|other| other["page"] == row["page"]));
        }
    }
    let mut found: Vec<Value> = found.into_iter().map(|(_, finding)| finding).collect();
    for finding in &mut found {
        finding.as_object_mut().map(|f| f.remove("at"));
    }
    found.extend(lost);
    json!({"compared": compared, "differences": found})
}

#[cfg(test)]
mod tests {
    use super::*;

    const PDF: &str = "Header\nWe follow the method of Shoeybi et al. (2019) and train\nthe net-\nwork until the loss does not improve on held out data.\u{c}The matrix is not singular when the determinant of the system is positive.";

    fn index(pdf: &str) -> WordIndex {
        WordIndex::build(&pdf.split('\u{c}').map(str::to_owned).collect::<Vec<_>>())
    }

    fn messages(note: &str) -> Vec<(u64, u64, String)> {
        check(note, &index(PDF))["differences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| {
                (
                    d["line"].as_u64().unwrap(),
                    d["page"].as_u64().unwrap(),
                    d["message"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn faithful_prose_is_quiet_across_markup_and_line_breaks() {
        let note = "# Chapter 1\n\n- We follow the **method** of [Shoeybi](#x) et al. (2019) and train the network\n- until the loss does not improve on held out data.\n\nThe matrix $A$ is not singular when the determinant of the system is positive.\n";
        assert_eq!(messages(note), []);
    }

    #[test]
    fn misspelled_missing_added_and_changed_words_are_located() {
        for (note, page, message) in [
            (
                "We follow the method of Shoybi et al. (2019) and train",
                1,
                "PDF prints “shoeybi”, note has “shoybi”",
            ),
            (
                "The matrix is singular when the determinant of the system is positive.",
                2,
                "PDF prints “not” before “singular”, missing in note",
            ),
            (
                "The matrix is not singular when the determinant of the whole system is positive.",
                2,
                "Note adds “whole”, not in PDF",
            ),
            (
                "The matrix is not singular when the trace of the system is positive.",
                2,
                "PDF prints “determinant”, note has “trace”",
            ),
        ] {
            assert_eq!(messages(note), [(1, page, message.to_owned())], "{note}");
        }
    }

    #[test]
    fn code_maths_and_unrelated_prose_are_not_compared() {
        for note in [
            "```text\nWe follow the method of Shoybi et al. (2019) and train\n```",
            "$$\nWe follow the method of Shoybi et al. and train\n$$",
            "An unrelated sentence about oceans and their tides.",
        ] {
            assert_eq!(messages(note), [], "{note}");
        }
        assert!(check("text", &index("")).is_null());
    }

    #[test]
    fn a_passage_the_note_lacks_is_reported_once_at_its_place() {
        let paragraph = |n: usize| {
            format!(
                "Paragraph number {n} says that the value of the {}th thing is what the reader of the book wants to know, and that is why the author of the text wrote it with the greatest care.",
                ["four", "seven", "nine", "eleven", "twelf"][n],
            )
        };
        let pdf: Vec<String> = (0..5).map(paragraph).collect();
        let kept = [0, 1, 3, 4].map(paragraph).join("\n\n");
        let lost = "We cannot change the messenger to keep track of the messages, because the method takes an immutable reference to itself. We also cannot take the suggestion from the error, since the signature would then no longer match the definition of the trait.";
        let mut printed = pdf.clone();
        printed[2] = lost.to_owned();
        let report = check(&kept, &index(&printed.join("\n")));
        let found = report["differences"].as_array().unwrap();
        assert_eq!(found.len(), 1, "{report}");
        assert_eq!(found[0]["line"], 3);
        assert!((40..=43).contains(&found[0]["lost"].as_u64().unwrap()));
        let whole = printed.join("\n\n");
        let report = check(&whole, &index(&printed.join("\n")));
        assert_eq!(report["differences"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn a_second_reading_settles_words_run_together() {
        let note = "The first kernel passes the results through the function to produce hidden units.\n\nThe second kernel passes the results through the function to create hidden units.";
        let glued = index(
            "The first kernel passes the results through the function to produce hidden units. The second kernel passes the resultsthrough the functionto create hidden units.",
        );
        let count = |report: Value| report["differences"].as_array().unwrap().len();
        assert!(count(check(note, &glued)) > 0);
        assert_eq!(
            count(check_twice(note, &glued, || Some(Arc::new(index(note))))),
            0
        );
        let wrong = note.replace("create", "craete");
        assert!(
            count(check_twice(&wrong, &index(note), || Some(Arc::new(index(
                note
            )))))
                > 0
        );
    }

    #[test]
    fn a_changed_year_needs_its_own_citation() {
        let after = "Residual networks allow much deeper networks to be trained.";
        let pdf = index(&format!("Adapted from Falk et al. (2019). {after}"));
        for (name, found) in [("Newell", 0), ("Falk", 1)] {
            let note = format!("Adapted from {name} et al. (2016). {after}");
            let report = check(&note, &pdf);
            assert_eq!(
                report["differences"].as_array().unwrap().len(),
                found,
                "{name}"
            );
        }
    }

    #[test]
    fn one_off_spellings_in_the_pdf_are_marked_as_printed_typos() {
        let pdf = "These patterns repeat. Other patterns differ. Few patterns last. Fitting these spurious patters results in error.";
        let report = check(
            "Fitting these spurious patterns results in error.",
            &index(pdf),
        );
        assert_eq!(report["differences"][0]["typo"], true);
    }
}
