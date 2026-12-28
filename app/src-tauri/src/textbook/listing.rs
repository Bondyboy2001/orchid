//! Character-by-character comparison of a converted book's code with the text its PDF sets
//! in a fixed-width typeface.
//!
//! All the note's code, fenced and inline, is lined up in reading order with all the PDF's
//! fixed-width characters. Spaces are left out of that comparison; indentation is compared
//! by the column each line is printed at. A line that cannot be lined up is listed as
//! unread rather than passed.

use super::pdf_native::Printed;
use super::symbols::gram;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::ops::Range;
use std::sync::LazyLock;

/// Lengths of the runs that pin the two texts together, longest first.
const RUNS: [usize; 5] = [32, 20, 12, 8, 6];
/// The largest stretch compared cell by cell.
const AREA: usize = 6_000_000;
/// A book with less code than this has nothing to line up reliably.
const LEAST: usize = 120;

static FILE_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*([A-Za-z0-9_][\w./-]*\.(rs|toml|py|js|ts|jsx|tsx|html|css|json|c|h|cpp|hpp|java|go|rb|sh|sql|yml|yaml|txt|lock|md))\s+(\S.*)$").unwrap()
});

/// A listing's file name on a line of its own.
pub(super) fn is_file_label(line: &str) -> bool {
    line.trim()
        .strip_prefix("**")
        .and_then(|l| l.strip_suffix("**"))
        .is_some_and(|name| FILE_NAME.is_match(&format!("{name} x")))
}

/// The numbered markers books place beside lines of code.
fn marker(c: char) -> bool {
    matches!(c, '①'..='⑳' | '❶'..='❿' | '➀'..='➓' | '⓫'..='⓴')
}

/// Draws a folder tree.
fn branch(c: char) -> bool {
    matches!(c, '\u{2500}'..='\u{257f}')
}

/// A character a code typeface may lack, so that another draws it in the middle of a line.
fn borrowed(c: char) -> bool {
    !c.is_ascii()
        && !c.is_whitespace()
        && !matches!(c, '\u{a0}'..='\u{ff}' | '\u{2010}'..='\u{2027}' | '\u{fb00}'..='\u{fb06}')
}

fn normal(c: char, mut emit: impl FnMut(char)) {
    match c {
        c if c.is_whitespace() || marker(c) || branch(c) || c == '\u{ad}' => {}
        '\u{200b}'..='\u{200d}' | '\u{fe00}'..='\u{fe0f}' | '\u{fffd}' => {}
        '‘' | '’' | '′' => emit('\''),
        '“' | '”' => emit('"'),
        '−' | '–' | '‐' | '‑' => emit('-'),
        '∗' => emit('*'),
        '∼' | '˜' => emit('~'),
        'ˆ' => emit('^'),
        '…' => "...".chars().for_each(emit),
        // The mark some listings print for a space.
        '␣' => {}
        'ﬀ' => "ff".chars().for_each(emit),
        'ﬁ' => "fi".chars().for_each(emit),
        'ﬂ' => "fl".chars().for_each(emit),
        'ﬃ' => "ffi".chars().for_each(emit),
        'ﬄ' => "ffl".chars().for_each(emit),
        c => emit(c),
    }
}

struct Row {
    /// How wide one of its characters is.
    width: f32,
    page: u32,
    /// As printed, spaces included.
    text: String,
    /// The column of its first character, from the left edge of the page's code.
    column: usize,
    y: f32,
    size: f32,
    /// Shares its line with ordinary text.
    inline: bool,
    /// The file name printed beside it in the margin.
    label: Option<String>,
}

struct Mono {
    c: char,
    row: u32,
    /// Numbers each unbroken run of fixed-width text within a paragraph.
    run: u32,
    x: f32,
}

/// The PDF's fixed-width text in drawing order.
#[derive(Default)]
pub(super) struct Code {
    glyphs: Vec<Mono>,
    rows: Vec<Row>,
    runs: Vec<String>,
    /// Every letter and digit of the book, and the part of it each run takes up.
    letters: Vec<char>,
    spans: Vec<Range<usize>>,
    /// The size most listings are set in.
    size: f32,
}

/// Browsers draw a page's blocks of code after its text. Puts such a page's lines back in
/// order from top to bottom; two columns, drawn one after the other, stay as they are.
fn in_reading_order(printed: &mut [Printed]) {
    let mut lines: Vec<Range<usize>> = Vec::new();
    for (i, p) in printed.iter().enumerate() {
        match lines.last_mut() {
            Some(line) if (printed[line.start].y - p.y).abs() < p.size * 0.9 => line.end = i + 1,
            _ => lines.push(i..i + 1),
        }
    }
    let Some(left) = printed.iter().map(|p| p.x).min_by(f32::total_cmp) else {
        return;
    };
    let right = printed.iter().map(|p| p.x).fold(left, f32::max);
    let width = right - left;
    let top = printed.iter().map(|p| p.y).fold(f32::MAX, f32::min);
    let height = printed.iter().map(|p| p.y).fold(top, f32::max) - top;
    // Each jump back up the page, and how far across the page it lands.
    let jumps: Vec<(f32, f32)> = lines
        .windows(2)
        .filter(|w| {
            let (above, here) = (&printed[w[0].start], &printed[w[1].start]);
            here.y < above.y - here.size * 2.0 && w[1].len() > 3
        })
        .map(|w| {
            let (above, here) = (&printed[w[0].start], &printed[w[1].start]);
            (
                (here.x - left) / width.max(1.0),
                (above.y - here.y) / height.max(1.0),
            )
        })
        .collect();
    // A second column starts at the top; a formula in the middle has only small jumps.
    let columns = jumps
        .iter()
        .any(|(x, rise)| (0.4..0.65).contains(x) && *rise > 0.4);
    let back = jumps.iter().any(|(x, _)| *x < 0.3);
    if columns {
        return;
    }
    if !back {
        return;
    }
    lines.sort_by(|a, b| printed[a.start].y.total_cmp(&printed[b.start].y));
    let sorted: Vec<Printed> = lines.into_iter().flatten().map(|i| printed[i]).collect();
    printed.copy_from_slice(&sorted);
}

impl Code {
    pub(super) fn build(pages: &[Vec<Printed>]) -> Self {
        let mut code = Self::default();
        // Where each row starts, and how wide its characters are.
        let mut starts: Vec<(f32, f32)> = Vec::new();
        // Headings are set in a face of their own, code or not, on neither side of this.
        let usual = |mono: bool| {
            let mut sizes: HashMap<i32, usize> = HashMap::new();
            for p in pages.iter().flatten().filter(|p| p.mono == mono) {
                *sizes.entry((p.size * 10.0).round() as i32).or_default() += 1;
            }
            let most = sizes.into_iter().max_by_key(|&(size, n)| (n, size));
            most.map_or(0.0, |(size, _)| size as f32 / 10.0)
        };
        let heading = usual(false).max(usual(true)) * 1.15;
        for (page, printed) in pages.iter().enumerate() {
            let mut printed = printed.clone();
            in_reading_order(&mut printed);
            for i in 1..printed.len() {
                let (before, p) = (printed[i - 1], printed[i]);
                let follows = before.mono && (before.y - p.y).abs() < p.size * 0.3;
                printed[i].mono |= branch(p.c) || follows && borrowed(p.c);
            }
            for p in &mut printed {
                p.mono &= p.size <= heading;
            }
            let mut broken = true;
            let mut row: Option<usize> = None;
            for (i, p) in printed.iter().enumerate() {
                if p.c.is_alphanumeric() {
                    code.letters.push(p.c);
                }
                if !p.mono {
                    broken |= !p.c.is_whitespace();
                    continue;
                }
                let fresh = row.is_none_or(|r| (code.rows[r].y - p.y).abs() > p.size * 0.3);
                if fresh {
                    if p.c.is_whitespace() {
                        // Leading spaces are read from the first character's position.
                        continue;
                    }
                    let beside = |q: &&Printed| {
                        !q.mono && !q.c.is_whitespace() && (q.y - p.y).abs() < p.size * 0.3
                    };
                    // A margin label may be drawn long before or after its line.
                    let left: String = printed
                        .iter()
                        .filter(|q| beside(q) && q.x < p.x)
                        .map(|q| q.c)
                        .collect();
                    // Listings may number their lines.
                    let left = if left.bytes().all(|b| b.is_ascii_digit()) {
                        String::new()
                    } else {
                        left
                    };
                    let is_name = |s: &str| FILE_NAME.is_match(&format!("{s} x"));
                    let mut label = left.clone();
                    if !left.is_empty() && !is_name(&left) {
                        label.extend(
                            printed
                                .iter()
                                .filter(|q| {
                                    !q.mono
                                        && !q.c.is_whitespace()
                                        && q.x < p.x
                                        && (0.3..2.0).contains(&((q.y - p.y) / p.size))
                                })
                                .map(|q| q.c),
                        );
                    }
                    let named = is_name(&label);
                    let right = printed.iter().any(|q| beside(&q) && q.x > p.x);
                    // Code within a sentence may run on over the end of its line.
                    let runs_on = !broken
                        && row.is_some_and(|r| {
                            let last = &code.rows[r];
                            last.inline
                                && last.page == page as u32 + 1
                                && (last.size - p.size).abs() < 0.1
                                && (0.0..p.size * 1.6).contains(&(p.y - last.y))
                        });
                    row = Some(code.rows.len());
                    code.rows.push(Row {
                        page: page as u32 + 1,
                        text: String::new(),
                        column: 0,
                        width: 0.0,
                        y: p.y,
                        size: p.size,
                        inline: right || runs_on || !left.is_empty() && !named,
                        label: named.then_some(label),
                    });
                    starts.push((f32::NAN, 0.0));
                }
                let r = row.unwrap();
                if broken {
                    code.runs.push(String::new());
                    let at = code.letters.len() - usize::from(p.c.is_alphanumeric());
                    code.spans.push(at..at);
                    broken = false;
                } else if fresh && let Some(run) = code.runs.last_mut() {
                    run.push(' ');
                }
                code.rows[r].text.push(p.c);
                code.runs.last_mut().unwrap().push(p.c);
                code.spans.last_mut().unwrap().end = code.letters.len();
                if p.c.is_whitespace() || marker(p.c) {
                    continue;
                }
                if starts[r].0.is_nan() {
                    starts[r].0 = p.x;
                }
                if starts[r].1 == 0.0
                    && let Some(q) = printed.get(i + 1)
                    && q.mono
                    && (q.y - p.y).abs() < 0.5
                    && q.x > p.x
                {
                    starts[r].1 = q.x - p.x;
                }
                let run = code.runs.len() as u32 - 1;
                normal(p.c, |c| {
                    code.glyphs.push(Mono {
                        c,
                        row: r as u32,
                        run,
                        x: p.x,
                    });
                });
            }
        }
        // Web addresses are often set like code without being any.
        let address: Vec<bool> = code
            .runs
            .iter()
            .map(|run| {
                let run = run.trim_start();
                run.starts_with("http") && run[4..].contains(':') || run.starts_with("www.")
            })
            .collect();
        code.glyphs.retain(|g| !address[g.run as usize]);
        code.columns(&starts);
        let mut sizes: HashMap<i32, usize> = HashMap::new();
        for row in code.rows.iter().filter(|r| !r.inline) {
            *sizes.entry((row.size * 10.0).round() as i32).or_default() += 1;
        }
        let usual = sizes.into_iter().max_by_key(|&(size, n)| (n, size));
        code.size = usual.map_or(0.0, |(size, _)| size as f32 / 10.0);
        code
    }

    fn columns(&mut self, starts: &[(f32, f32)]) {
        // Left and right pages may have different margins.
        let mut edges: [HashMap<i32, usize>; 2] = Default::default();
        let mut lefts: HashMap<u32, f32> = HashMap::new();
        for (row, &(x, _)) in self.rows.iter().zip(starts) {
            if !row.inline && !x.is_nan() {
                let left = lefts.entry(row.page).or_insert(x);
                *left = left.min(x);
            }
        }
        for (page, x) in &lefts {
            *edges[*page as usize % 2]
                .entry(x.round() as i32)
                .or_default() += 1;
        }
        let usual = edges.map(|e| {
            e.into_iter()
                .max_by_key(|&(x, n)| (n, std::cmp::Reverse(x)))
                .map(|(x, _)| x as f32)
        });
        // A line of one character has no width of its own to go by.
        let mut widths: HashMap<i32, HashMap<i32, usize>> = HashMap::new();
        for (row, &(_, width)) in self.rows.iter().zip(starts) {
            if width > 0.0 {
                let size = widths.entry((row.size * 10.0).round() as i32).or_default();
                *size.entry((width * 100.0).round() as i32).or_default() += 1;
            }
        }
        // Listings may spread their letters over wider columns than the typeface has; there
        // the lines' own starting points tell how wide a column is.
        let edge_of = |row: &Row| {
            let own = lefts.get(&row.page).copied()?;
            Some(usual[row.page as usize % 2].map_or(own, |edge| own.min(edge)))
        };
        let mut offsets: HashMap<i32, Vec<f32>> = HashMap::new();
        for (row, &(x, _)) in self.rows.iter().zip(starts) {
            if let Some(edge) = edge_of(row).filter(|_| !row.inline && !x.is_nan()) {
                let size = (row.size * 10.0).round() as i32;
                offsets.entry(size).or_default().push(x - edge);
            }
        }
        // How far a column is indented, and how wide a letter is.
        let widths: HashMap<i32, (f32, f32)> = widths
            .iter()
            .filter_map(|(size, w)| {
                let most = w.iter().max_by_key(|&(w, n)| (n, w))?;
                let measured = *most.0 as f32 / 100.0;
                let offsets = offsets.get(size)?;
                let far = |w: &f32| -> f32 {
                    offsets
                        .iter()
                        .filter(|x| (0.5..30.0).contains(&(*x / w)))
                        .map(|x| (x / w - (x / w).round()).abs())
                        .sum::<f32>()
                };
                // The `listings` package indents by three quarters of a letter unless told
                // otherwise, so that four spaces take the room of three letters.
                let narrow = measured * 0.75;
                let share = |test: &dyn Fn(f32) -> bool| {
                    let near = offsets.iter().filter(|x| **x > measured * 0.5);
                    let (n, hits) =
                        near.fold((0, 0), |(n, hits), x| (n + 1, hits + usize::from(test(*x))));
                    (n, hits as f32 / n.max(1) as f32)
                };
                let whole = |x: f32| (x - x.round()).abs() < 0.12;
                let (indented, fits) = share(&|x| whole(x / narrow));
                let (_, even) = share(&|x| whole(x / measured / 2.0));
                if indented >= 6 && fits > 0.9 && even < 0.7 {
                    return Some((*size, (narrow, measured)));
                }
                let best = (0..=40)
                    .map(|n| measured * (1.0 + n as f32 * 0.005))
                    .min_by(|a, b| far(a).total_cmp(&far(b)))?;
                let better = far(&best) < far(&measured) * 0.6;
                let width = if better { best } else { measured };
                Some((*size, (width, width)))
            })
            .collect();
        for (row, &(x, _)) in self.rows.iter_mut().zip(starts) {
            let mut left = lefts.get(&row.page).copied().unwrap_or(x);
            if let Some(edge) = usual[row.page as usize % 2] {
                left = left.min(edge);
            }
            let (width, letter) = widths
                .get(&((row.size * 10.0).round() as i32))
                .copied()
                .unwrap_or((row.size * 0.6, row.size * 0.6));
            row.width = letter;
            row.column = ((x - left) / width).round().max(0.0) as usize;
        }
    }
}

struct Atom {
    c: char,
    line: u32,
    /// Where it stands in the note.
    at: u32,
}

struct Block {
    /// The lines of its body, counted from zero.
    lines: Range<usize>,
    atoms: Range<usize>,
    quoted: bool,
    /// Neither quoted nor inside a list.
    plain: bool,
}

struct Note<'a> {
    lines: Vec<&'a str>,
    /// Where each line starts.
    starts: Vec<usize>,
    atoms: Vec<Atom>,
    blocks: Vec<Block>,
    /// The atoms of each piece of inline code.
    inline: Vec<Range<usize>>,
}

/// The inline code of a line: the ranges inside its backticks or code tags.
fn code_spans(line: &str) -> Vec<Range<usize>> {
    let mut spans = Vec::new();
    let mut at = 0;
    while at < line.len() {
        let rest = &line[at..];
        if rest.starts_with('`') {
            let ticks = rest.bytes().take_while(|&b| b == b'`').count();
            let from = at + ticks;
            let close = "`".repeat(ticks);
            let mut search = from;
            let end = loop {
                let Some(found) = line[search..].find(&close).map(|i| i + search) else {
                    break None;
                };
                let run = line[found..].bytes().take_while(|&b| b == b'`').count();
                if run == ticks {
                    break Some(found);
                }
                search = found + run;
            };
            if let Some(end) = end {
                spans.push(from..end);
                at = end + ticks;
            } else {
                at = from;
            }
        } else if rest.starts_with("<code>") {
            let from = at + "<code>".len();
            let end = line[from..]
                .find("</code>")
                .map_or(line.len(), |i| i + from);
            spans.push(from..end);
            at = end;
        } else {
            at += rest.chars().next().map_or(1, char::len_utf8);
        }
    }
    spans
}

impl<'a> Note<'a> {
    fn parse(text: &'a str) -> Self {
        let mut note = Self {
            lines: Vec::new(),
            starts: Vec::new(),
            atoms: Vec::new(),
            blocks: Vec::new(),
            inline: Vec::new(),
        };
        // Fences inside quotes too, which `FenceState` doesn't read.
        let mut fence: Option<(char, usize, usize, bool)> = None;
        // Only a fence inside a quote has quote marks to pass over; `>` is also a prompt.
        let mut quoted = false;
        let mut first = 0;
        let mut offset = 0;
        for raw in text.split('\n') {
            let i = note.lines.len();
            note.lines.push(raw);
            note.starts.push(offset);
            let body = raw.trim_start_matches(['>', ' ', '\t']);
            let ch = body.chars().next().filter(|c| matches!(c, '`' | '~'));
            let run = ch.map_or(0, |ch| body.chars().take_while(|&c| c == ch).count());
            if let Some((open, length, from, plain)) = fence {
                if ch == Some(open) && run >= length && body[run..].trim().is_empty() {
                    note.blocks.push(Block {
                        quoted,
                        lines: from..i,
                        atoms: first..note.atoms.len(),
                        plain,
                    });
                    fence = None;
                } else {
                    let skip = raw.len() - raw.trim_start_matches(['>', ' ']).len();
                    let skip = if quoted { skip } else { 0 };
                    note.take(i, offset + skip, &raw[skip..]);
                }
            } else if run >= 3 && !body[run..].contains('`') {
                fence = Some((ch.unwrap(), run, i + 1, raw.len() == body.len()));
                first = note.atoms.len();
                quoted = raw.starts_with('>');
            } else if !raw.starts_with('#') {
                for span in code_spans(raw) {
                    let from = note.atoms.len();
                    note.take(i, offset + span.start, &raw[span]);
                    note.inline.push(from..note.atoms.len());
                }
            }
            offset += raw.len() + 1;
        }
        note
    }

    fn take(&mut self, line: usize, base: usize, text: &str) {
        // Code in an HTML cell writes its symbols as entities.
        let mut skip = 0;
        for (at, c) in text.char_indices() {
            if at < skip {
                continue;
            }
            let c = match c {
                '&' => {
                    let known = [
                        ("&lt;", '<'),
                        ("&gt;", '>'),
                        ("&amp;", '&'),
                        ("&quot;", '"'),
                    ];
                    let found = known.iter().find(|(name, _)| text[at..].starts_with(name));
                    if let Some((name, c)) = found {
                        skip = at + name.len();
                        *c
                    } else {
                        c
                    }
                }
                c => c,
            };
            normal(c, |c| {
                self.atoms.push(Atom {
                    c,
                    line: line as u32,
                    at: (base + at) as u32,
                });
            });
        }
    }
}

/// Runs of `k` characters that occur once in each text, in an order both agree on.
fn anchors(a: &[char], b: &[char], k: usize) -> Vec<(usize, usize)> {
    if a.len() < k || b.len() < k {
        return Vec::new();
    }
    let once = |text: &[char]| {
        let mut seen: HashMap<u64, usize> = HashMap::with_capacity(text.len());
        for (i, run) in text.windows(k).enumerate() {
            seen.entry(gram(run.iter().copied()))
                .and_modify(|at| *at = usize::MAX)
                .or_insert(i);
        }
        seen
    };
    let (left, right) = (once(a), once(b));
    let mut pairs: Vec<(usize, usize)> = left
        .iter()
        .filter(|&(_, &i)| i != usize::MAX)
        .filter_map(|(key, &i)| {
            right
                .get(key)
                .filter(|&&j| j != usize::MAX)
                .map(|&j| (i, j))
        })
        .collect();
    pairs.sort_unstable();
    // The longest run of pairs that rises in both texts.
    let mut tails: Vec<usize> = Vec::new();
    let mut before = vec![usize::MAX; pairs.len()];
    for (n, &(_, j)) in pairs.iter().enumerate() {
        let at = tails.partition_point(|&t| pairs[t].1 < j);
        if at > 0 {
            before[n] = tails[at - 1];
        }
        if at == tails.len() {
            tails.push(n);
        } else {
            tails[at] = n;
        }
    }
    let mut chain = Vec::with_capacity(tails.len());
    let mut at = tails.last().copied().unwrap_or(usize::MAX);
    while at != usize::MAX {
        chain.push(pairs[at]);
        at = before[at];
    }
    chain.reverse();
    chain
}

/// Compares two short stretches cell by cell. Opening a gap costs more than lengthening
/// one, so that a missing word is one gap and not a letter found here and there.
fn table(a: &[char], b: &[char], set: &mut impl FnMut(usize, usize)) {
    const OPEN: i32 = 6;
    const LOW: i32 = i32::MIN / 2;
    let width = b.len() + 1;
    // The best score ending in a pair, in a skipped character of `a`, and in one of `b`.
    let mut row: Vec<[i32; 3]> = (0..width as i32)
        .map(|j| {
            if j == 0 {
                [0, LOW, LOW]
            } else {
                [LOW, LOW, -OPEN - j]
            }
        })
        .collect();
    // Which of the three each of them came from, two bits apiece.
    let mut from = vec![0b10_00_00_u8; (a.len() + 1) * width];
    from[1.min(width - 1)] = 0;
    let best = |s: [i32; 3]| {
        let mut at = 0;
        for k in 1..3 {
            if s[k] > s[at] {
                at = k;
            }
        }
        (s[at], at as u8)
    };
    for (i, x) in a.iter().enumerate() {
        let mut diagonal = row[0];
        let (up, step) = best([row[0][0] - OPEN, row[0][1], LOW]);
        row[0] = [LOW, up - 1, LOW];
        from[(i + 1) * width] = step << 2;
        for (j, y) in b.iter().enumerate() {
            let above = row[j + 1];
            let left = row[j];
            let (pair, p) = best(diagonal);
            let (skip_a, q) = best([above[0] - OPEN, above[1], above[2] - OPEN]);
            let (skip_b, r) = best([left[0] - OPEN, left[1] - OPEN, left[2]]);
            diagonal = above;
            row[j + 1] = [
                pair.max(LOW) + if x == y { 4 } else { -3 },
                skip_a.max(LOW) - 1,
                skip_b.max(LOW) - 1,
            ];
            from[(i + 1) * width + j + 1] = p | q << 2 | r << 4;
        }
    }
    let (mut i, mut j) = (a.len(), b.len());
    let mut state = best(row[b.len()]).1;
    while i > 0 && j > 0 {
        let cell = from[i * width + j];
        match state {
            0 => {
                i -= 1;
                j -= 1;
                set(i, j);
                state = cell & 3;
            }
            1 => {
                i -= 1;
                state = cell >> 2 & 3;
            }
            _ => {
                j -= 1;
                state = cell >> 4 & 3;
            }
        }
    }
}

/// Fills `pairs` with the PDF character each of the note's stands for.
fn solve(a: &[char], b: &[char], offset: (usize, usize), pairs: &mut [Option<u32>]) {
    let same = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    for i in 0..same {
        pairs[offset.0 + i] = Some((offset.1 + i) as u32);
    }
    let (a, b) = (&a[same..], &b[same..]);
    let offset = (offset.0 + same, offset.1 + same);
    let tail = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    for i in 1..=tail {
        pairs[offset.0 + a.len() - i] = Some((offset.1 + b.len() - i) as u32);
    }
    let (a, b) = (&a[..a.len() - tail], &b[..b.len() - tail]);
    if a.is_empty() || b.is_empty() {
        return;
    }
    for k in RUNS {
        // Short runs prove little across a long stretch.
        if k < 12 && a.len().max(b.len()) > 20_000 {
            break;
        }
        let chain = anchors(a, b, k);
        if chain.is_empty() {
            continue;
        }
        let (mut i, mut j) = (0, 0);
        for (x, y) in chain {
            if x < i || y < j {
                continue;
            }
            solve(&a[i..x], &b[j..y], (offset.0 + i, offset.1 + j), pairs);
            let run = a[x..]
                .iter()
                .zip(&b[y..])
                .take_while(|(p, q)| p == q)
                .count();
            for n in 0..run {
                pairs[offset.0 + x + n] = Some((offset.1 + y + n) as u32);
            }
            (i, j) = (x + run, y + run);
        }
        solve(&a[i..], &b[j..], (offset.0 + i, offset.1 + j), pairs);
        return;
    }
    if a.len() * b.len() <= AREA {
        table(a, b, &mut |i, j| {
            pairs[offset.0 + i] = Some((offset.1 + j) as u32);
        });
    }
}

/// What the note leaves out of `a b c` can often be cut in several places that read the
/// same. The cut belongs where a printed line or a run of code begins.
fn settle(pairs: &mut [Option<u32>], pdf: &Code) {
    let glyphs = &pdf.glyphs;
    let begins = |j: usize| {
        if j == 0 || j >= glyphs.len() || glyphs[j - 1].row != glyphs[j].row {
            2
        } else {
            u8::from(glyphs[j - 1].run != glyphs[j].run)
        }
    };
    let known: Vec<usize> = (0..pairs.len()).filter(|&i| pairs[i].is_some()).collect();
    for n in 1..known.len() {
        let (left, right) = (known[n - 1], known[n]);
        let from = pairs[left].unwrap_or_default() as usize + 1;
        let to = pairs[right].unwrap_or_default() as usize;
        if right != left + 1 || to <= from {
            continue;
        }
        let score = |s: usize, e: usize| begins(s).min(begins(e));
        // How far the cut can move each way with the same characters either side.
        let back = (1..=n.min(80))
            .take_while(|&k| {
                known[n - k] + k == right
                    && from >= k
                    && pairs[known[n - k]] == Some((from - k) as u32)
                    && glyphs[from - k].c == glyphs[to - k].c
            })
            .last()
            .unwrap_or(0);
        let ahead = (1..=(known.len() - n).min(80))
            .take_while(|&k| {
                known[n + k - 1] == right + k - 1
                    && pairs[known[n + k - 1]] == Some((to + k - 1) as u32)
                    && glyphs[from + k - 1].c == glyphs[to + k - 1].c
            })
            .last()
            .unwrap_or(0);
        let best = (-(back as isize)..=ahead as isize).max_by_key(|&k| {
            let at = |j: usize| j.saturating_add_signed(k);
            (score(at(from), at(to)), std::cmp::Reverse(k.unsigned_abs()))
        });
        let Some(k) = best.filter(|&k| k != 0) else {
            continue;
        };
        if k < 0 {
            for step in 1..=k.unsigned_abs() {
                pairs[known[n - step]] = Some((to - step) as u32);
            }
        } else {
            for step in 0..k.unsigned_abs() {
                pairs[known[n + step]] = Some((from + step) as u32);
            }
        }
    }
}

struct Reading<'a> {
    note: Note<'a>,
    pdf: &'a Code,
    pairs: Vec<Option<u32>>,
    /// The atoms of blocks found out of the book's order.
    moved: Vec<Range<usize>>,
}

impl<'a> Reading<'a> {
    fn new(text: &'a str, pdf: &'a Code) -> Option<Self> {
        if pdf.glyphs.len() < LEAST {
            return None;
        }
        let note = Note::parse(text);
        let a: Vec<char> = note.atoms.iter().map(|x| x.c).collect();
        let b: Vec<char> = pdf.glyphs.iter().map(|x| x.c).collect();
        let mut pairs = vec![None; a.len()];
        solve(&a, &b, (0, 0), &mut pairs);
        settle(&mut pairs, pdf);
        let mut reading = Self {
            note,
            pdf,
            pairs,
            moved: Vec::new(),
        };
        reading.find_moved(&a, &b);
        reading.drop_strays();
        // Code the PDF does not set in a fixed-width typeface cannot be checked this way.
        let (all, read) = reading
            .note
            .blocks
            .iter()
            .fold((0, 0), |(all, read), block| {
                (
                    all + block.atoms.len(),
                    read + reading.equal(block.atoms.clone()),
                )
            });
        (all >= LEAST && read * 2 > all).then_some(reading)
    }

    /// Inline code the PDF sets in another typeface has nothing here to stand for, so what it
    /// was lined up with is a coincidence.
    fn drop_strays(&mut self) {
        let mut covered: HashMap<u32, usize> = HashMap::new();
        for span in self.note.inline.clone() {
            let places = || self.pairs[span.clone()].iter().flatten();
            let spread = match (places().min(), places().max()) {
                (Some(a), Some(b)) => (b - a) as usize + 1,
                _ => 0,
            };
            if self.equal(span.clone()) * 10 < span.len() * 6 || spread > span.len() * 2 + 4 {
                self.pairs[span].fill(None);
                continue;
            }
            for i in span {
                if let Some(j) = self.pairs[i] {
                    *covered.entry(self.pdf.glyphs[j as usize].run).or_default() += 1;
                }
            }
        }
        let mut lengths: HashMap<u32, usize> = HashMap::new();
        for glyph in &self.pdf.glyphs {
            *lengths.entry(glyph.run).or_default() += 1;
        }
        for span in self.note.inline.clone() {
            for i in span {
                if let Some(j) = self.pairs[i] {
                    let run = self.pdf.glyphs[j as usize].run;
                    if covered[&run] * 10 < lengths[&run] * 3 {
                        self.pairs[i] = None;
                    }
                }
            }
        }
    }

    fn equal(&self, atoms: Range<usize>) -> usize {
        atoms
            .filter(|&i| {
                self.pairs[i].is_some_and(|j| self.pdf.glyphs[j as usize].c == self.note.atoms[i].c)
            })
            .count()
    }

    /// Looks everywhere for a block that is not where the order of the book puts it.
    fn find_moved(&mut self, a: &[char], b: &[char]) {
        const K: usize = 12;
        let lost: Vec<Range<usize>> = self
            .note
            .blocks
            .iter()
            .map(|block| block.atoms.clone())
            .filter(|atoms| atoms.len() >= K && self.equal(atoms.clone()) * 2 < atoms.len())
            .collect();
        if lost.is_empty() {
            return;
        }
        let mut places: HashMap<u64, Vec<u32>> = HashMap::with_capacity(b.len());
        for (j, run) in b.windows(K).enumerate() {
            places
                .entry(gram(run.iter().copied()))
                .or_default()
                .push(j as u32);
        }
        for atoms in lost {
            let mut votes: HashMap<isize, f32> = HashMap::new();
            for (i, run) in a[atoms.clone()].windows(K).enumerate() {
                let hits = places
                    .get(&gram(run.iter().copied()))
                    .map_or(&[][..], Vec::as_slice);
                for &j in hits.iter().take(24) {
                    let place = (j as isize - i as isize).div_euclid(64);
                    *votes.entry(place).or_default() += 1.0 / hits.len() as f32;
                }
            }
            let Some((place, _)) = votes
                .into_iter()
                .max_by(|x, y| x.1.total_cmp(&y.1).then(y.0.cmp(&x.0)))
            else {
                continue;
            };
            let from = (place * 64 - 64).clamp(0, b.len() as isize) as usize;
            let to = (from + atoms.len() + atoms.len() / 4 + 192).min(b.len());
            if atoms.len() * (to - from) > AREA {
                continue;
            }
            let mut found = vec![None; atoms.len()];
            table(&a[atoms.clone()], &b[from..to], &mut |i, j| {
                found[i] = Some((from + j) as u32);
            });
            let equal = found
                .iter()
                .enumerate()
                .filter(|(i, j)| j.is_some_and(|j| b[j as usize] == a[atoms.start + i]))
                .count();
            if equal * 10 >= atoms.len() * 7 {
                self.pairs[atoms.clone()].copy_from_slice(&found);
                self.moved.push(atoms);
            }
        }
    }

    fn row(&self, atom: usize) -> Option<&Row> {
        Some(&self.pdf.rows[self.row_of(atom)?])
    }

    fn row_of(&self, atom: usize) -> Option<usize> {
        Some(self.pdf.glyphs[self.pairs[atom]? as usize].row as usize)
    }

    /// The atoms of each line of a block that has any.
    fn block_lines(&self, block: &Block) -> Vec<(usize, Range<usize>)> {
        let mut out: Vec<(usize, Range<usize>)> = Vec::new();
        for i in block.atoms.clone() {
            let line = self.note.atoms[i].line as usize;
            match out.last_mut() {
                Some((last, range)) if *last == line => range.end = i + 1,
                _ => out.push((line, i..i + 1)),
            }
        }
        out
    }

    fn read(&self, atoms: &Range<usize>) -> bool {
        self.equal(atoms.clone()) * 10 >= atoms.len() * 6
    }

    /// The column each line of a block is printed at, where its first character was found
    /// at the start of a printed line.
    fn columns(&self, lines: &[(usize, Range<usize>)]) -> Vec<Option<usize>> {
        lines
            .iter()
            .map(|(_, atoms)| {
                if !self.read(atoms) {
                    return None;
                }
                let j = self.pairs[atoms.start]? as usize;
                let glyph = &self.pdf.glyphs[j];
                let starts = j == 0 || self.pdf.glyphs[j - 1].row != glyph.row;
                let row = &self.pdf.rows[glyph.row as usize];
                (starts && !row.inline && glyph.c == self.note.atoms[atoms.start].c)
                    .then_some(row.column)
            })
            .collect()
    }

    /// The file name stuck to a block's first line of code.
    fn file_name(&self, block: &Block) -> Option<FileName> {
        let first = block
            .lines
            .clone()
            .find(|&n| !self.note.lines[n].trim().is_empty())?;
        // A narrow margin breaks a long name over two lines.
        [first, first + 1].into_iter().find_map(|last| {
            let text = self.note.lines.get(first..=last)?.concat();
            let m = FILE_NAME.captures(&text)?;
            let (name, code) = (m.get(1)?.as_str(), m.get(3)?.as_str());
            let start = self.note.starts[last] + self.note.lines[last].len() - code.len();
            let atom = block
                .atoms
                .clone()
                .find(|&i| self.note.atoms[i].at as usize >= start)?;
            // The margin is not in the code's typeface, so the name has no counterpart.
            let label = self
                .row(atom)
                .or_else(|| self.row(atom + 1))?
                .label
                .as_deref();
            (label == Some(name)).then(|| FileName {
                name: name.to_owned(),
                code: code.to_owned(),
                line: last,
            })
        })
    }
}

struct FileName {
    name: String,
    /// The rest of the line it ends on.
    code: String,
    line: usize,
}

impl FileName {
    /// Leaves the name's own characters out of the block's lines.
    fn cut(&self, lines: &mut Vec<(usize, Range<usize>)>) {
        let mut left = self.name.chars().count();
        for (_, atoms) in lines.iter_mut() {
            let taken = left.min(atoms.len());
            atoms.start += taken;
            left -= taken;
        }
        lines.retain(|(_, atoms)| atoms.start < atoms.end);
    }
}

/// How many columns stand before a line's code, not counting a marker.
fn indent(line: &str) -> (usize, bool) {
    let mut marked = false;
    let mut columns = 0;
    for c in line.chars() {
        match c {
            '\t' => columns += 4,
            c if marker(c) => {
                marked = true;
                columns += 1;
            }
            c if c.is_whitespace() => columns += 1,
            _ => break,
        }
    }
    (columns, marked)
}

/// Only the length of a rule or an underline differs.
fn only_rules(changed: &[char], line: &str) -> bool {
    changed
        .iter()
        .all(|c| matches!(c, '^' | '-' | '=' | '_' | '~' | '|' | '+'))
        && ["^^", "--", "==", "__", "~~", "++"]
            .iter()
            .any(|r| line.contains(r))
        && !line.contains("->")
}

struct Finding {
    line: usize,
    page: Option<u32>,
    message: String,
    /// Only the backticks are missing.
    looks: bool,
}

impl Reading<'_> {
    fn differences(&self) -> (usize, usize, Vec<Finding>, Vec<usize>) {
        let mut taken = vec![false; self.pdf.glyphs.len()];
        for j in self.pairs.iter().flatten() {
            taken[*j as usize] = true;
        }
        let mut rows: Vec<Range<usize>> = vec![0..0; self.pdf.rows.len()];
        for (j, g) in self.pdf.glyphs.iter().enumerate() {
            let row = &mut rows[g.row as usize];
            if row.start == row.end {
                row.start = j;
            }
            row.end = j + 1;
        }
        let (mut compared, mut matching) = (0, 0);
        let mut found = Vec::new();
        let mut unread = Vec::new();
        for block in &self.note.blocks {
            let name = self.file_name(block);
            let mut lines = self.block_lines(block);
            if let Some(file) = &name {
                file.cut(&mut lines);
                found.push(Finding {
                    looks: false,
                    line: file.line,
                    page: None,
                    message: format!(
                        "Code: “{}” is the file name printed in the margin, not code",
                        file.name
                    ),
                });
            }
            let columns = self.columns(&lines);
            for (line, atoms) in &lines {
                compared += 1;
                if !self.read(atoms) {
                    unread.push(line + 1);
                    continue;
                }
                let mut changed: Vec<char> = atoms
                    .clone()
                    .filter(|&i| {
                        self.pairs[i]
                            .is_none_or(|j| self.pdf.glyphs[j as usize].c != self.note.atoms[i].c)
                    })
                    .map(|i| self.note.atoms[i].c)
                    .collect();
                let mut printed: Vec<usize> = Vec::new();
                for i in atoms.clone() {
                    if let Some(row) = self.row_of(i)
                        && !printed.contains(&row)
                    {
                        printed.push(row);
                    }
                }
                for i in atoms.clone() {
                    if let Some(j) = self.pairs[i]
                        && self.pdf.glyphs[j as usize].c != self.note.atoms[i].c
                    {
                        changed.push(self.pdf.glyphs[j as usize].c);
                    }
                }
                for &row in &printed {
                    if !self.pdf.rows[row].inline {
                        changed.extend(
                            rows[row]
                                .clone()
                                .filter(|&j| !taken[j])
                                .map(|j| self.pdf.glyphs[j].c),
                        );
                    }
                }
                let text = self.note.lines[*line];
                // Two equal lines may still have been paired a character off.
                let squeeze = |s: &str| {
                    let mut out = String::new();
                    s.chars().for_each(|c| normal(c, |c| out.push(c)));
                    out
                };
                let whole: String = printed
                    .iter()
                    .map(|&r| squeeze(&self.pdf.rows[r].text))
                    .collect();
                let bars = changed.iter().all(|&c| c == '|');
                if changed.is_empty()
                    || bars && text.trim_start().starts_with(['|', '=', '/'])
                    || whole
                        == atoms
                            .clone()
                            .map(|i| self.note.atoms[i].c)
                            .collect::<String>()
                    || only_rules(&changed, text)
                {
                    matching += 1;
                    if !self.gaps(*line, atoms).is_empty() {
                        found.push(Finding {
                            looks: true,
                            line: *line,
                            page: printed.first().map(|&r| self.pdf.rows[r].page),
                            message: format!(
                                "Code: PDF prints wider gaps within “{}”",
                                super::truncate_snippet(text.trim(), 120)
                            ),
                        });
                    }
                } else {
                    let want: Vec<&str> = printed
                        .iter()
                        .map(|&r| self.pdf.rows[r].text.trim())
                        .collect();
                    found.push(Finding {
                        looks: false,
                        line: *line,
                        page: printed.first().map(|&r| self.pdf.rows[r].page),
                        message: format!(
                            "Code: PDF prints “{}”, note has “{}”",
                            super::truncate_snippet(&want.join(" "), 200),
                            super::truncate_snippet(text.trim(), 200)
                        ),
                    });
                }
            }
            if let Some((line, spaces)) = self.first_shift(&lines, &columns, block.quoted) {
                found.push(Finding {
                    looks: false,
                    line,
                    page: lines
                        .iter()
                        .find(|l| l.0 == line)
                        .and_then(|l| self.row(l.1.start))
                        .map(|r| r.page),
                    message: format!(
                        "Code: PDF indents “{}” by {spaces} within its block, note differs",
                        super::truncate_snippet(self.note.lines[line].trim(), 80)
                    ),
                });
            }
        }
        found.extend(self.missing_rows(&rows, &taken));
        found.extend(self.inline_differences(&taken));
        for lost in self.plain_runs(&taken) {
            found.push(Finding {
                looks: true,
                line: lost.line,
                page: Some(lost.page),
                message: if lost.at.is_some() {
                    format!(
                        "Code: “{}” is code in the PDF, plain text in note",
                        lost.text
                    )
                } else {
                    format!(
                        "Code: PDF prints “{}” in its code typeface after this line, note does not",
                        lost.text
                    )
                },
            });
        }
        found.sort_by_key(|f| f.line);
        (compared, matching, found, unread)
    }

    /// Inline code whose characters are not the printed ones.
    fn inline_differences(&self, taken: &[bool]) -> Vec<Finding> {
        let mut spans: BTreeMap<u32, Vec<usize>> = BTreeMap::new();
        let mut wrong: std::collections::BTreeSet<u32> = std::collections::BTreeSet::new();
        for (n, span) in self.note.inline.iter().enumerate() {
            for i in span.clone() {
                let Some(j) = self.pairs[i] else {
                    continue;
                };
                let glyph = &self.pdf.glyphs[j as usize];
                let of = spans.entry(glyph.run).or_default();
                if of.last() != Some(&n) {
                    of.push(n);
                }
                if glyph.c != self.note.atoms[i].c {
                    wrong.insert(glyph.run);
                }
            }
        }
        // A character of the note without a counterpart belongs to the run around it.
        for (run, of) in &spans {
            if of
                .iter()
                .any(|&n| self.note.inline[n].clone().any(|i| self.pairs[i].is_none()))
            {
                wrong.insert(*run);
            }
        }
        for (j, glyph) in self.pdf.glyphs.iter().enumerate() {
            if !taken[j] && spans.contains_key(&glyph.run) {
                wrong.insert(glyph.run);
            }
        }
        wrong
            .into_iter()
            .filter_map(|run| {
                let of = &spans[&run];
                let first = self.note.inline[*of.first()?].start;
                let line = self.note.atoms[first].line as usize;
                let has: Vec<String> = of
                    .iter()
                    .map(|&n| {
                        let span = self.note.inline[n].clone();
                        let from = self.note.atoms[span.start].at as usize - self.note.starts[line];
                        let last = &self.note.atoms[span.end - 1];
                        let row = last.line as usize;
                        if row != line {
                            return self.note.atoms[span].iter().map(|a| a.c).collect();
                        }
                        let rest = &self.note.lines[line][from..];
                        let len = last.at as usize - self.note.starts[line] - from;
                        let end = len + rest[len..].chars().next().map_or(0, char::len_utf8);
                        rest[..end].to_owned()
                    })
                    .collect();
                let printed: String = self.pdf.runs[run as usize]
                    .chars()
                    .filter(|&c| !marker(c))
                    .collect();
                let has = has.join(" ");
                let squeeze = |s: &str| {
                    let mut out = String::new();
                    s.chars().for_each(|c| normal(c, |c| out.push(c)));
                    out
                };
                (squeeze(&printed) != squeeze(&has)).then(|| Finding {
                    looks: false,
                    line,
                    page: of
                        .iter()
                        .flat_map(|&n| self.note.inline[n].clone())
                        .find_map(|i| self.row(i))
                        .map(|r| r.page),
                    message: format!(
                        "Code: PDF prints “{}” within the text, note has “{}”",
                        super::truncate_snippet(printed.trim(), 120),
                        super::truncate_snippet(&has, 120)
                    ),
                })
            })
            .collect()
    }

    /// Printed lines of code that the note leaves out.
    fn missing_rows(&self, rows: &[Range<usize>], taken: &[bool]) -> Vec<Finding> {
        let mut line_of: BTreeMap<usize, usize> = BTreeMap::new();
        for i in 0..self.pairs.len() {
            if let Some(row) = self.row_of(i) {
                line_of.insert(row, self.note.atoms[i].line as usize);
            }
        }
        let absent = |r: usize| {
            // Labels in a diagram are set in another size.
            !self.pdf.rows[r].inline
                && (self.pdf.rows[r].size - self.pdf.size).abs() < 0.3
                && rows[r].start < rows[r].end
                && rows[r].clone().all(|j| !taken[j])
                && !rows[r]
                    .clone()
                    .all(|j| matches!(self.pdf.glyphs[j].c, '|' | '^' | '~' | '-' | '+'))
        };
        (0..rows.len())
            .filter(|&r| absent(r))
            .map(|r| {
                let before = line_of.range(..r).next_back().map(|(_, line)| *line);
                Finding {
                    looks: false,
                    line: before.unwrap_or(0),
                    page: Some(self.pdf.rows[r].page),
                    message: format!(
                        "Code: PDF prints the line “{}”, missing in note after this one",
                        super::truncate_snippet(self.pdf.rows[r].text.trim(), 200)
                    ),
                }
            })
            .collect()
    }

    /// The gaps within a line that the PDF prints wider: where each stands in the note, how
    /// many spaces it has and how many it should. Comments, tables and the carets under a
    /// compiler's message line up by them, and a string may hold them.
    fn gaps(&self, line: usize, atoms: &Range<usize>) -> Vec<(usize, usize, usize)> {
        let text = self.note.lines[line];
        let start = self.note.starts[line];
        let exact = |i: usize| {
            let j = self.pairs[i]? as usize;
            (self.pdf.glyphs[j].c == self.note.atoms[i].c).then_some(j)
        };
        let Some(all) = atoms.clone().map(exact).collect::<Option<Vec<usize>>>() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (n, pair) in all.windows(2).enumerate() {
            let (a, b) = (&self.pdf.glyphs[pair[0]], &self.pdf.glyphs[pair[1]]);
            let from = self.note.atoms[atoms.start + n].at as usize - start;
            let to = self.note.atoms[atoms.start + n + 1].at as usize - start;
            let Some(first) = text.get(from..to).and_then(|s| s.chars().next()) else {
                continue;
            };
            let from = from + first.len_utf8();
            let has = to.saturating_sub(from);
            if pair[1] != pair[0] + 1
                || a.row != b.row
                || has == 0
                || !text[from..to].bytes().all(|b| b == b' ')
            {
                continue;
            }
            let columns = (b.x - a.x) / self.pdf.rows[a.row as usize].width - 1.0;
            let wants = columns.round() as usize;
            // Two columns may be no more than a loosely set space.
            let aligned = a.c == '|' || b.c == '|' || text[to..].starts_with("//");
            if (columns - columns.round()).abs() < 0.15
                && wants > has
                && wants < 90
                && (wants > 2 || aligned)
            {
                out.push((from, has, wants));
            }
        }
        out
    }

    /// The first line whose indentation, against the rest of its block, is not the PDF's.
    fn first_shift(
        &self,
        lines: &[(usize, Range<usize>)],
        columns: &[Option<usize>],
        quoted: bool,
    ) -> Option<(usize, usize)> {
        let known: Vec<(usize, usize, usize, bool)> = lines
            .iter()
            .zip(columns)
            .filter_map(|((line, _), column)| {
                let (own, marked) = indent(self.note.lines[*line].trim_start_matches(if quoted {
                    &['>'][..]
                } else {
                    &[]
                }));
                Some((*line, own, (*column)?, marked))
            })
            .collect();
        let usable = || known.iter().filter(|k| !(k.3 && k.2 < 2));
        let own = usable().map(|k| k.1).min()?;
        let printed = usable().map(|k| k.2).min()?;
        usable()
            .find(|k| k.1 - own != k.2 - printed)
            .map(|k| (k.0, k.2 - printed))
    }

    /// Inline code the note writes as ordinary text.
    fn plain_runs(&self, taken: &[bool]) -> Vec<Plain> {
        let mut runs: Vec<Range<usize>> = Vec::new();
        for (j, g) in self.pdf.glyphs.iter().enumerate() {
            match runs.last_mut() {
                Some(r) if self.pdf.glyphs[r.start].run == g.run => r.end = j + 1,
                _ => runs.push(j..j + 1),
            }
        }
        let mut out = Vec::new();
        // Long stretches without any code to go by, such as an index.
        let mut far: BTreeMap<usize, (u32, usize)> = BTreeMap::new();
        // The note's code on either side of each printed character.
        let mut place: BTreeMap<usize, usize> = BTreeMap::new();
        for (i, j) in self.pairs.iter().enumerate() {
            let next = self.moved.partition_point(|m| m.end <= i);
            if let Some(j) = j
                && !self.moved.get(next).is_some_and(|m| m.contains(&i))
            {
                place.insert(*j as usize, i);
            }
        }
        let text_end = self.note.starts.last().copied().unwrap_or(0);
        let mut gaps: BTreeMap<(usize, usize), Vec<LostRun>> = BTreeMap::new();
        for run in runs {
            let row = &self.pdf.rows[self.pdf.glyphs[run.start].row as usize];
            let lost = run.clone().filter(|&j| !taken[j]).count();
            let text = self.pdf.runs[self.pdf.glyphs[run.start].run as usize]
                .split_whitespace()
                .filter(|w| !w.chars().all(marker))
                .collect::<Vec<_>>()
                .join(" ");
            if !row.inline || lost < run.len() || text.is_empty() || text.len() > 90 {
                continue;
            }
            let before = place.range(..run.start).next_back();
            let after = place.range(run.end..).next();
            let from = before.map_or(0, |(_, &i)| self.note.atoms[i].at as usize + 1);
            let to = after.map_or(text_end, |(_, &i)| self.note.atoms[i].at as usize);
            if from >= to || to - from >= 4000 {
                let at = before.map_or(0, |(_, &i)| self.note.atoms[i].line as usize);
                far.entry(at).or_insert((row.page, 0)).1 += 1;
            } else {
                let run = self.pdf.glyphs[run.start].run as usize;
                gaps.entry((from, to))
                    .or_default()
                    .push((text, row.page, run));
            }
        }
        for (line, (page, count)) in far {
            out.push(Plain {
                line,
                page,
                text: format!("{count} pieces of inline code"),
                at: None,
            });
        }
        for ((from, to), wanted) in gaps {
            let mut names = wanted.clone();
            // The longest first, so that `$ident` is not looked for inside `$ident:kind`.
            names.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.cmp(b)));
            names.dedup_by(|a, b| a.0 == b.0);
            let mut claimed: Vec<Range<usize>> = Vec::new();
            for (text, page, _) in names {
                let count = wanted.iter().filter(|w| w.0 == text).count();
                let mut plain = String::new();
                for c in text.chars() {
                    if c == ' ' {
                        plain.push(c);
                    } else {
                        normal(c, |c| plain.push(c));
                    }
                }
                let mut places = Vec::new();
                let escaped = text.replace('_', "\\_");
                for form in [&text, &plain, &escaped] {
                    places = self.plain_places(from, to, form);
                    places.retain(|p| !claimed.iter().any(|c| p.start < c.end && c.start < p.end));
                    if !places.is_empty() {
                        break;
                    }
                }
                // “a” and “is” are words of the sentence far more often than code.
                let short = text.len() < 3 && text.chars().all(char::is_alphabetic);
                if places.len() != count || short {
                    // The words around it tell which of them the PDF sets as code.
                    let meant: Vec<Range<usize>> = wanted
                        .iter()
                        .filter(|w| w.0 == text)
                        .filter_map(|w| self.meant(&places, w.2))
                        .collect();
                    let mut apart = meant.clone();
                    apart.sort_by_key(|p| p.start);
                    apart.dedup();
                    if meant.len() == count && apart.len() == count {
                        places = apart;
                    } else if short {
                        // Unless it is all there is, as in a list of keywords.
                        places.retain(|p| {
                            let n = self.note.starts.partition_point(|&s| s <= p.start) - 1;
                            self.note.lines[n].trim_start_matches(['-', '*', '>', ' ']) == text
                        });
                    }
                }
                claimed.extend(places.iter().cloned());
                // Fewer or more than the PDF sets as code: which of them is meant is unclear.
                if places.len() != count {
                    out.push(Plain {
                        line: self.note.starts.partition_point(|&s| s <= from) - 1,
                        page,
                        text,
                        at: None,
                    });
                    continue;
                }
                for at in places {
                    out.push(Plain {
                        line: self.note.starts.partition_point(|&s| s <= at.start) - 1,
                        page,
                        text: text.clone(),
                        at: Some(at),
                    });
                }
            }
        }
        out
    }

    /// The place whose surroundings read as they do around a run of the PDF's code.
    fn meant(&self, places: &[Range<usize>], run: usize) -> Option<Range<usize>> {
        const FAR: usize = 24;
        let letters = &self.pdf.letters;
        let span = self.pdf.spans.get(run)?;
        let mut scores: Vec<(usize, &Range<usize>)> = places
            .iter()
            .map(|place| {
                let n = self.note.starts.partition_point(|&s| s <= place.start) - 1;
                let (line, at) = (self.note.lines[n], place.start - self.note.starts[n]);
                let before = line[..at].chars().rev().filter(|c| c.is_alphanumeric());
                let after = line[at + place.len()..]
                    .chars()
                    .filter(|c| c.is_alphanumeric());
                let left = before
                    .zip(letters[..span.start].iter().rev())
                    .take(FAR)
                    .take_while(|(a, b)| a == *b)
                    .count();
                let right = after
                    .zip(&letters[span.end..])
                    .take(FAR)
                    .take_while(|(a, b)| a == *b)
                    .count();
                (left + right, place)
            })
            .collect();
        scores.sort_by_key(|s| std::cmp::Reverse(s.0));
        let best = scores.first().filter(|s| s.0 >= 12)?;
        (scores.get(1).is_none_or(|next| next.0 + 6 <= best.0)).then(|| best.1.clone())
    }

    /// Where `text` stands as whole words of prose within a stretch of the note.
    fn plain_places(&self, from: usize, to: usize, text: &str) -> Vec<Range<usize>> {
        let mut out = Vec::new();
        let first = self.note.starts.partition_point(|&s| s <= from) - 1;
        let mut in_block = self.note.blocks.partition_point(|b| b.lines.end < first);
        for (i, line) in self.note.lines.iter().enumerate().skip(first) {
            let start = self.note.starts[i];
            if start >= to {
                break;
            }
            while self
                .note
                .blocks
                .get(in_block)
                .is_some_and(|b| b.lines.end < i)
            {
                in_block += 1;
            }
            let fenced = self
                .note
                .blocks
                .get(in_block)
                .is_some_and(|b| i + 1 >= b.lines.start && i <= b.lines.end);
            let trimmed = line.trim_start();
            if fenced
                || trimmed.starts_with(['#', '<'])
                || trimmed.starts_with('|') && text.contains('|')
                || line.contains("![")
                || line.contains("](")
                || line.matches('$').count() != text.matches('$').count()
                || line.contains("://")
            {
                continue;
            }
            let spans = code_spans(line);
            for (at, _) in line.match_indices(text) {
                let end = at + text.len();
                let word = |c: Option<char>| {
                    c.is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '`'))
                };
                if start + at < from
                    || start + end > to
                    || word(line[..at].chars().next_back())
                    || word(line[end..].chars().next())
                    || text.contains('`')
                    || spans.iter().any(|s| at < s.end + 1 && end + 1 > s.start)
                {
                    continue;
                }
                out.push(start + at..start + end);
            }
        }
        out
    }
}

/// The text, page and run of printed code the note has no counterpart for.
type LostRun = (String, u32, usize);

struct Plain {
    line: usize,
    page: u32,
    text: String,
    /// Where it stands, when that is certain.
    at: Option<Range<usize>>,
}

/// Compares the note's code with the PDF.
pub(super) fn check(text: &str, pdf: &Code) -> Value {
    let Some(reading) = Reading::new(text, pdf) else {
        return Value::Null;
    };
    let (compared, matching, found, unread) = reading.differences();
    // Blocks read in full, each line as printed.
    let wrong: std::collections::BTreeSet<usize> = found
        .iter()
        .map(|f| f.line)
        .chain(unread.iter().map(|line| line - 1))
        .collect();
    let verified: Vec<[usize; 2]> = reading
        .note
        .blocks
        .iter()
        .filter(|b| b.atoms.start < b.atoms.end && wrong.range(b.lines.clone()).next().is_none())
        .map(|b| [b.lines.start + 1, b.lines.end])
        .collect();
    json!({
        "lines": compared,
        "matching": matching,
        "differences": found
            .iter()
            .map(|f| json!({"line": f.line + 1, "page": f.page, "message": f.message,
                "looks": f.looks}))
            .collect::<Vec<_>>(),
        "unread": unread,
        "verified": verified,
    })
}

#[derive(Default)]
pub(super) struct Repairs {
    pub file_names: usize,
    pub indented: usize,
    pub inline: usize,
    /// Lines whose inner gaps were widened.
    pub spaced: usize,
}

fn language(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default() {
        "rs" => "rust",
        "toml" | "lock" => "toml",
        "py" => "python",
        "js" | "jsx" => "javascript",
        "ts" | "tsx" => "typescript",
        "html" => "html",
        "css" => "css",
        "json" => "json",
        "c" | "h" => "c",
        "cpp" | "hpp" => "cpp",
        "java" => "java",
        "go" => "go",
        "rb" => "ruby",
        "sh" => "bash",
        "sql" => "sql",
        "yml" | "yaml" => "yaml",
        "md" => "markdown",
        _ => "text",
    }
}

/// Puts back what the PDF's layout proves and no character of the code depends on: file
/// names printed in the margin, indentation, and the backticks around inline code.
///
/// Each repair gives the next comparison more to go by, so it repeats until nothing changes.
pub(super) fn repair(text: &str, pdf: &Code) -> (String, Repairs) {
    let mut total = Repairs::default();
    let mut text = text.to_owned();
    for _ in 0..8 {
        let (next, done) = repair_once(&text, pdf);
        if next == text {
            break;
        }
        total.file_names += done.file_names;
        total.indented += done.indented;
        total.inline += done.inline;
        total.spaced += done.spaced;
        text = next;
    }
    (text, total)
}

fn repair_once(text: &str, pdf: &Code) -> (String, Repairs) {
    let mut done = Repairs::default();
    let Some(reading) = Reading::new(text, pdf) else {
        return (text.to_owned(), done);
    };
    let note = &reading.note;
    let mut lines: Vec<String> = note.lines.iter().map(|l| (*l).to_owned()).collect();
    let mut taken = vec![false; pdf.glyphs.len()];
    for j in reading.pairs.iter().flatten() {
        taken[*j as usize] = true;
    }
    let mut runs: Vec<(usize, Range<usize>)> = reading
        .plain_runs(&taken)
        .into_iter()
        .filter_map(|r| Some((r.line, r.at?)))
        .collect();
    runs.sort_by_key(|r| std::cmp::Reverse(r.1.start));
    for (line, span) in runs {
        let at = span.start - note.starts[line];
        let code = lines[line][at..at + span.len()].replace("\\_", "_");
        lines[line].replace_range(at..at + span.len(), &format!("`{code}`"));
        done.inline += 1;
    }
    for block in note.blocks.iter().filter(|b| b.plain) {
        for (line, atoms) in reading.block_lines(block) {
            let gaps = reading.gaps(line, &atoms);
            for &(at, has, wants) in gaps.iter().rev() {
                lines[line].insert_str(at, &" ".repeat(wants - has));
            }
            done.spaced += usize::from(!gaps.is_empty());
        }
    }
    let mut gone = std::collections::BTreeSet::new();
    for block in note.blocks.iter().filter(|b| b.plain) {
        let name = reading.file_name(block);
        let mut rows = reading.block_lines(block);
        if let Some(file) = &name {
            file.cut(&mut rows);
            file.code.clone_into(&mut lines[file.line]);
            gone.extend(block.lines.start..file.line);
            let fence = &mut lines[block.lines.start - 1];
            if fence.trim_matches(['`', '~']).trim().is_empty() {
                fence.push_str(language(&file.name));
            }
            fence.insert_str(0, &format!("**{}**\n\n", file.name));
            done.file_names += 1;
        }
        let columns = reading.columns(&rows);
        let known = columns.iter().flatten().count();
        if known * 10 < rows.len() * 8
            || name.is_none() && reading.first_shift(&rows, &columns, block.quoted).is_none()
        {
            continue;
        }
        let Some(edge) = columns.iter().flatten().min().copied() else {
            continue;
        };
        let mut shift = 0isize;
        for ((line, _), column) in rows.iter().zip(&columns) {
            let own = lines[*line].clone();
            let (columns_now, marked) = indent(&own);
            let code = own.trim_start_matches(|c: char| c.is_whitespace() || marker(c));
            let want = match column {
                Some(column) => {
                    shift = (column - edge) as isize - columns_now as isize;
                    column - edge
                }
                // Not found at the start of a printed line: it moves with the line above.
                None => (columns_now as isize + shift).max(0) as usize,
            };
            let mark: String = own[..own.len() - code.len()]
                .chars()
                .filter(|&c| marker(c))
                .collect();
            lines[*line] = if marked {
                format!(
                    "{}{mark} {}",
                    " ".repeat(want.saturating_sub(2)),
                    code.trim_end()
                )
            } else {
                format!("{}{}", " ".repeat(want), code.trim_end())
            };
        }
        done.indented += 1;
    }
    let mut row = 0;
    lines.retain(|_| {
        row += 1;
        !gone.contains(&(row - 1))
    });
    (lines.join("\n"), done)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Prints a page: ~x~ is fixed-width, everything else ordinary text. A line starting
    /// with a bar is a listing.
    fn page(text: &str) -> Vec<Printed> {
        let mut out = Vec::new();
        for (row, line) in text.lines().enumerate() {
            let y = 100.0 + 12.0 * row as f32;
            let (listing, line) = line.strip_prefix('|').map_or((false, line), |l| (true, l));
            let (mut mono, mut x) = (listing, 100.0);
            for c in line.chars() {
                if c == '~' {
                    mono = !mono;
                    continue;
                }
                out.push(Printed {
                    c,
                    x,
                    y,
                    size: 10.0,
                    bold: false,
                    mono,
                    alphabet: Default::default(),
                });
                x += if mono { 5.0 } else { 4.0 };
            }
        }
        out
    }

    const LISTING: &str = "|fn main() {
|    let mut total = 0;
|    for n in 1..=10 {
|        total += &n;
|    }
|    println!(\"The total is {total}\");
|}
|
|fn largest(list: &[i32]) -> i32 {
|    let mut best = list[0];
|    for &item in list {
|        if item > best {
|            best = item;
|        }
|    }
|    best
|}";

    fn book(extra: &str) -> Code {
        Code::build(&[page(&format!("{LISTING}\n{extra}"))])
    }

    fn fenced() -> String {
        format!("@@@rust\n{}\n@@@\n", LISTING.replace('|', "")).replace('@', "\u{60}")
    }

    fn messages(note: &str, pdf: &Code) -> Vec<String> {
        check(note, pdf)["differences"]
            .as_array()
            .expect("the code lines up")
            .iter()
            .map(|d| d["message"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn code_that_matches_the_page_has_no_findings() {
        let report = check(&fenced(), &book(""));
        assert_eq!(report["differences"], json!([]));
        assert_eq!(report["unread"], json!([]));
        assert_eq!(report["verified"], json!([[2, 18]]));
    }

    #[test]
    fn every_changed_character_is_found() {
        let pdf = book("");
        for (was, now) in [
            ("let mut total", "let total"),
            ("total += &n", "total += n"),
            ("-> i32", "> i32"),
            ("1..=10", "1..10"),
            ("list[0];", "list[0]"),
            ("{total}", "{totel}"),
        ] {
            let note = fenced().replacen(was, now, 1);
            let found = messages(&note, &pdf);
            assert_eq!(found.len(), 1, "{was} → {now}: {found:?}");
            assert!(found[0].contains("PDF prints"), "{found:?}");
        }
    }

    #[test]
    fn lost_lines_and_indentation_are_found() {
        let pdf = book("");
        let lost = fenced().replacen("            best = item;\n", "", 1);
        assert!(messages(&lost, &pdf)[0].contains("prints the line “best = item;”"));
        let flat = fenced().replacen("        total", "total", 1);
        assert!(messages(&flat, &pdf)[0].contains("indents “total += &n;” by 8"));
        assert_eq!(repair(&flat, &pdf).0, fenced());
    }

    #[test]
    fn numbered_markers_and_long_rules_are_not_code() {
        let pdf = book("");
        let note = fenced().replacen("    best\n", "  ❶ best\n", 1);
        assert_eq!(messages(&note, &pdf), Vec::<String>::new());
        assert_eq!(repair(&note, &pdf).0, note);
    }

    #[test]
    fn a_file_name_in_the_margin_leaves_the_code() {
        let mut printed = page(LISTING);
        for (i, c) in "src/main.rs".chars().enumerate() {
            printed.push(Printed {
                c,
                x: 40.0 + 4.0 * i as f32,
                y: 100.0,
                size: 7.0,
                bold: false,
                mono: false,
                alphabet: Default::default(),
            });
        }
        let pdf = Code::build(&[printed]);
        let bare = fenced().replacen("rust", "", 1);
        let note = bare.replacen("fn main", "src/main.rs fn main", 1);
        let (fixed, done) = repair(&note, &pdf);
        assert_eq!(fixed, format!("**src/main.rs**\n\n{}", fenced()));
        assert_eq!(done.file_names, 1);
        assert!(is_file_label("**src/main.rs**"));
        assert!(!is_file_label("**Chapter 1**"));
        // Without the margin's evidence the same words stay as they are.
        assert_eq!(repair(&note, &book("")).0, note);
    }

    #[test]
    fn a_name_after_a_blank_line_or_broken_in_two_leaves_too() {
        let mut printed = page(LISTING);
        for (row, part) in ["src/front_of", "_house/main.rs"].iter().enumerate() {
            for (i, c) in part.chars().enumerate() {
                printed.push(Printed {
                    c,
                    x: 30.0 + 4.0 * i as f32,
                    y: 100.0 + 8.0 * row as f32,
                    size: 7.0,
                    bold: false,
                    mono: false,
                    alphabet: Default::default(),
                });
            }
        }
        let pdf = Code::build(&[printed]);
        let bare = fenced().replacen("rust", "", 1);
        let note = bare.replacen("fn main", "\nsrc/front_of\n_house/main.rs fn main", 1);
        let want = format!("**src/front_of_house/main.rs**\n\n{}", fenced());
        assert_eq!(repair(&note, &pdf).0, want);
    }

    #[test]
    fn gaps_within_a_line_are_kept() {
        let pdf = book("|let gap = \"   \";\n|let s = 5;     // now in scope\n|3 |     let x = 1;");
        let want = format!(
            "{}\n@@@\nlet gap = \"   \";\nlet s = 5;     // now in scope\n3 |     let x = 1;\n@@@\n",
            fenced()
        )
        .replace('@', "\u{60}");
        let flat = want
            .replace("\"   \"", "\" \"")
            .replace("5;     //", "5; //")
            .replace("|     let", "| let");
        assert_eq!(messages(&flat, &pdf).len(), 3);
        assert_eq!(repair(&flat, &pdf).0, want);
        assert_eq!(messages(&want, &pdf), Vec::<String>::new());
    }

    #[test]
    fn a_prompt_is_not_a_quote_mark() {
        let pdf = book("|> echo %PATH%\n|> mkdir projects");
        let note = format!("{}\n@@@\n> echo %PATH%\n> mkdir projects\n@@@\n", fenced())
            .replace('@', "\u{60}");
        assert_eq!(messages(&note, &pdf), Vec::<String>::new());
    }

    #[test]
    fn plain_words_the_page_sets_as_code_get_their_backticks() {
        let pdf = book(
            "Place the ~another_function~ example in ~src/lib.rs~ and run it.\nThe loop runs until the ~loop~ keyword says so, not before.",
        );
        let note = format!(
            "{}\nPlace the another\\_function example in @src/lib.rs@ and run it.\n\nThe loop runs until the loop keyword says so, not before.\n",
            fenced()
        )
        .replace('@', "\u{60}");
        let want = note
            .replace("another\\_function", "@another_function@")
            .replace("the loop keyword", "the @loop@ keyword")
            .replace('@', "\u{60}");
        assert_eq!(repair(&note, &pdf).0, want);
        assert_eq!(repair(&want, &pdf).0, want);
    }

    #[test]
    fn an_article_is_not_taken_for_a_variable() {
        let pdf = book(
            "Two lists, ~b~ and ~c~, share ownership of another list, ~a~ by name.\nWe will now create it.",
        );
        let note = format!(
            "{}\nTwo lists, @b@ and @c@, share ownership of another list.\n\nWe will now create a third one.\n",
            fenced()
        )
        .replace('@', "\u{60}");
        assert_eq!(repair(&note, &pdf).0, note);
    }

    #[test]
    fn a_book_without_code_is_not_checked() {
        let pdf = Code::build(&[page("Only prose is printed here.")]);
        assert!(check(&fenced(), &pdf).is_null());
    }

    #[test]
    fn inline_code_is_compared_too() {
        let pdf = book("Call ~list.iter()~ here, as shown in src/main.rs before.");
        let note = |code: &str| {
            format!(
                "{}\nCall @{code}@ here, as shown in @src/main.rs@ before.\n",
                fenced()
            )
            .replace('@', "\u{60}")
        };
        assert_eq!(messages(&note("list.iter()"), &pdf), Vec::<String>::new());
        for wrong in ["list.itor()", "list.iter(", "list:iter()"] {
            let found = messages(&note(wrong), &pdf);
            assert_eq!(found.len(), 1, "{found:?}");
            assert!(
                found[0].contains("“list.iter()” within the text"),
                "{found:?}"
            );
        }
    }
}
