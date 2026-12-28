//! Corrections the PDF's own glyphs prove: one is kept only when the whole formula then
//! matches what the PDF prints, symbol by symbol.

use super::*;

/// Names tried for a printed symbol. The spelling the note uses most goes first.
const COMMANDS: &[&str] = &[
    "alpha",
    "beta",
    "gamma",
    "delta",
    "epsilon",
    "varepsilon",
    "zeta",
    "eta",
    "theta",
    "iota",
    "kappa",
    "lambda",
    "mu",
    "nu",
    "xi",
    "pi",
    "rho",
    "sigma",
    "tau",
    "upsilon",
    "phi",
    "varphi",
    "chi",
    "psi",
    "omega",
    "Gamma",
    "Delta",
    "Theta",
    "Lambda",
    "Xi",
    "Pi",
    "Sigma",
    "Upsilon",
    "Phi",
    "Psi",
    "Omega",
    "ell",
    "partial",
    "nabla",
    "leq",
    "geq",
    "approx",
    "sim",
    "equiv",
    "in",
    "times",
    "cdot",
    "pm",
    "mp",
    "propto",
    "to",
    "leftarrow",
    "cup",
    "cap",
    "subset",
    "subseteq",
    "ll",
    "gg",
    "bullet",
];

fn relation(c: char) -> bool {
    "+-=<>≤≥≈∼≡∈×·±∓∝→←∪∩⊂⊆≪≫".contains(c)
}

fn letter(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '∂' | '∇')
}

/// How the note would write a symbol the PDF prints in place of `old`.
fn written(text: &str, old: char, printed: char) -> Option<String> {
    match printed {
        '≠' if relation(old) => return Some("\\neq".to_owned()),
        '∉' if relation(old) => return Some("\\notin".to_owned()),
        _ => {}
    }
    let bracket = |c: char| "()[]".contains(c);
    if !(letter(old) && (letter(printed) || printed == '•')
        || relation(old) && relation(printed)
        || bracket(old) && bracket(printed))
    {
        return None;
    }
    if printed.is_ascii() {
        return Some(printed.to_string());
    }
    let mut buffer = [0; 4];
    let shown = &*printed.encode_utf8(&mut buffer);
    COMMANDS
        .iter()
        .filter(|name| symbol(name) == Some(shown))
        .map(|name| format!("\\{name}"))
        .max_by_key(|command| (text.matches(command.as_str()).count(), command.len() < 5))
}

/// The range and replacement of each correction to one formula.
fn edits(text: &str, note: &Note, f: &Formula, reading: &Reading) -> Vec<Edit> {
    let mut edits = Vec::new();
    for fix in &reading.fixes {
        match *fix {
            Fix::Symbol(i, printed, bold) => {
                let atom = &note.atoms[i];
                // A digit for a letter on the line is a footnote's number, not a misread letter.
                let footnote = printed.is_numeric()
                    && atom.depth == 0
                    && !atom.c.is_numeric()
                    && !matches!((atom.c, printed), ('l', '1') | ('o' | 'O', '0'));
                if atom.at.1 > 0
                    && !footnote
                    && let Some(new) = written(text, atom.c, printed)
                {
                    let bold = bold && letter(printed);
                    if bold && !atom.bold {
                        edits.push((atom.at, heavy(&new)));
                    } else if let Some(range) = nucleus(atom).filter(|_| atom.bold && !bold) {
                        edits.push((range, spaced(text, range.1, new)));
                    } else {
                        edits.push((atom.at, spaced(text, atom.at.1, new)));
                    }
                }
            }
            Fix::Drop(i) => {
                // What stands at either end may only be printed apart from the rest.
                let at = note.atoms[i].at;
                let edge = i == f.from
                    || i + 1 == f.to
                    || text[f.at.0..at.0.max(f.at.0)].trim().is_empty();
                if !(edge && note.atoms[i].depth == 0 && !"()[],.".contains(note.atoms[i].c)) {
                    edits.extend(dropped(text, &note.atoms[i]));
                }
            }
            Fix::Insert(i, printed, bold, place) => {
                let plain = "()[],.|!".contains(printed);
                let Some((_, end)) = nucleus(&note.atoms[i]).filter(|_| place == 0 || !plain)
                else {
                    continue;
                };
                let new = if plain {
                    Some(printed.to_string())
                } else {
                    let like = match printed {
                        c if c.is_numeric() => '0',
                        c if letter(c) => 'x',
                        _ => '=',
                    };
                    written(text, like, printed)
                };
                let Some(new) = new else { continue };
                // A symbol takes one raised and one lowered part.
                let mark = if place > 0 { '^' } else { '_' };
                if place != 0
                    && (note.atoms[i].depth > 0 || text[end..].trim_start().starts_with(mark))
                {
                    continue;
                }
                let new = if bold && letter(printed) {
                    heavy(&new)
                } else {
                    new
                };
                let new = match place {
                    1 => format!("^{{{new}}}"),
                    -1 => format!("_{{{new}}}"),
                    _ => spaced(text, end, new),
                };
                edits.push(((end, end), new));
            }
            Fix::Script(i, have) => edits.extend(moved(text, note.atoms[i].at, have)),
            Fix::Accent(i, accent) => {
                let atom = &note.atoms[i];
                let command = match accent {
                    'ˆ' => "hat",
                    '˜' => "tilde",
                    '¯' => "bar",
                    '⃗' => "vec",
                    _ => "dot",
                };
                if let Some(range) = nucleus(atom) {
                    let inner = &text[range.0..range.1];
                    edits.push((
                        range,
                        if follows_command(&text[..range.0]) {
                            format!("{{\\{command}{{{inner}}}}}")
                        } else {
                            format!("\\{command}{{{inner}}}")
                        },
                    ));
                }
            }
            Fix::Prime(i) => {
                if let Some((_, end)) = nucleus(&note.atoms[i]) {
                    edits.push(((end, end), "'".to_owned()));
                }
            }
            Fix::Alphabet(i, alphabet) => {
                let cmd = match alphabet {
                    MathAlphabet::Blackboard => "mathbb",
                    MathAlphabet::Script => "mathcal",
                    MathAlphabet::Fraktur => "mathfrak",
                    MathAlphabet::Plain => continue,
                };
                if let Some(range) = nucleus(&note.atoms[i]) {
                    let inner = &text[range.0..range.1];
                    let in_script = text[..range.0].trim_end().ends_with(['_', '^']);
                    edits.push((
                        range,
                        if in_script {
                            format!("{{\\{cmd}{{{inner}}}}}")
                        } else {
                            format!("\\{cmd}{{{inner}}}")
                        },
                    ));
                }
            }
        }
    }
    // A word all of whose letters the PDF prints bold.
    if let Verdict::Differs(_, _, weights) = &reading.verdict {
        let mut words: Vec<(usize, usize)> = weights
            .iter()
            .filter(|(i, bold)| *bold && note.atoms[*i].word.1 > 0)
            .map(|(i, _)| note.atoms[*i].word)
            .collect();
        words.dedup();
        for word in words {
            let command = &text[word.0..word.1];
            let letters = weights
                .iter()
                .filter(|(i, bold)| *bold && note.atoms[*i].word == word)
                .count();
            if let Some((_, inner)) = command
                .trim_end()
                .strip_suffix('}')
                .and_then(|c| c.split_once('{'))
                && inner.len() == letters
            {
                edits.push((word, format!("\\mathbf{{{inner}}}")));
            }
        }
    }
    edits
}

fn heavy(symbol: &str) -> String {
    let command = if symbol.starts_with('\\') {
        "boldsymbol"
    } else {
        "mathbf"
    };
    format!("\\{command}{{{symbol}}}")
}

/// Keeps a command apart from a letter after it.
fn spaced(text: &str, end: usize, mut new: String) -> String {
    let next = text[end..].chars().next();
    if new.starts_with('\\') && !new.ends_with('}') && next.is_some_and(|c| c.is_ascii_alphabetic())
    {
        new.push(' ');
    }
    new
}

/// Takes one symbol out, with the marks of a raised or lowered part it leaves empty.
fn dropped(text: &str, atom: &Atom) -> Option<Edit> {
    let (mut from, mut to) = nucleus(atom)?;
    let script = |from: usize| text[..from].ends_with(['_', '^']);
    if !script(from) && follows_command(&text[..from]) {
        return None;
    }
    if text[..from].ends_with('{') && text[to..].starts_with('}') {
        if !script(from - 1) {
            return None;
        }
        (from, to) = (from - 2, to + 1);
    } else if script(from) {
        from -= 1;
    }
    if text[to..].starts_with("$$") {
        from = text[..from].trim_end_matches([' ', '\t']).len();
    }
    Some(((from, to), String::new()))
}

/// What an accent or a prime is put on: the symbol with a bold command of its own.
fn nucleus(atom: &Atom) -> Option<(usize, usize)> {
    match atom.wrap {
        Some(wrap) if atom.at.1 > 0 && wrap.inner == atom.at => Some(wrap.whole),
        _ => (atom.at.1 > 0).then_some(atom.at),
    }
}

/// Turns a raised part of one symbol into a lowered one or the other way round.
fn moved(text: &str, at: (usize, usize), have: i8) -> Option<Edit> {
    if at.1 == 0 {
        return None;
    }
    let braced = text[..at.0].ends_with('{') && text[at.1..].starts_with('}');
    let (from, to) = if braced { (at.0 - 1, at.1 + 1) } else { at };
    if have == 0 {
        // On the line: without its mark.
        return text[..from].ends_with(['_', '^']).then(|| {
            let symbol = text[at.0..at.1].to_owned();
            ((from - 1, to), spaced(text, to, symbol))
        });
    }
    let (old, new) = if have > 0 { ('_', '^') } else { ('^', '_') };
    if !text[..from].ends_with(old) {
        return None;
    }
    // A symbol takes one raised and one lowered part.
    let marker = from - 1;
    let before = text[..marker].trim_end();
    let earlier = match before.strip_suffix('}') {
        Some(inner) => inner.rfind('{').map(|open| &before[..open]),
        None => before.char_indices().next_back().map(|(k, _)| &before[..k]),
    };
    if earlier.is_some_and(|b| b.ends_with(new)) || text[to..].trim_start().starts_with(new) {
        return None;
    }
    Some(((marker, from), new.to_string()))
}

/// Whether a formula is still one formula once changed.
fn reads(text: &str, f: &Formula, edits: &[Edit]) -> bool {
    let (from, to) = f.at;
    if edits
        .iter()
        .any(|(range, _)| range.0 < from || range.1 > to)
    {
        return false;
    }
    let inner = edits
        .iter()
        .map(|((a, b), new)| ((a - from, b - from), new.clone()))
        .collect();
    let mark = if f.display { "$$" } else { "$" };
    let body = splice(&text[from..to], inner);
    let space = |s: &str| s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace);
    let note = Note::parse(&format!("{mark}{body}{mark}"));
    (!space(&body) || space(&text[from..to])) && note.formulas.len() == 1 && note.formulas[0].known
}

/// Corrects symbols, signs, scripts, accents and bold words wherever that makes the formula
/// match the PDF completely.
pub(in super::super) fn repair(
    text: &str,
    pdf: &Glyphs,
) -> (String, Vec<Value>, Vec<(String, String)>) {
    if pdf.glyphs.is_empty() || !text.contains('$') {
        return (text.to_owned(), Vec::new(), Vec::new());
    }
    let note = Note::parse(text);
    let readings = read(&note, pdf);
    if scattered(&readings) {
        return (text.to_owned(), Vec::new(), Vec::new());
    }
    // Across a page break, page numbers and headings mix with the formula.
    let one_page = |span: Option<(usize, usize)>| {
        span.is_some_and(|(from, to)| {
            let last = to.saturating_sub(1).max(from);
            pdf.glyphs[from].page == pdf.glyphs[last].page
        })
    };
    let proposed: Vec<(usize, Vec<Edit>)> = readings
        .iter()
        .enumerate()
        .filter(|(k, r)| {
            // Not a similar formula elsewhere: it stands between its neighbours.
            let bracketed = || {
                r.span
                    .zip(between(&readings, *k))
                    .is_some_and(|(span, room)| room.0 <= span.0 && span.1 <= room.1)
            };
            matches!(r.verdict, Verdict::Differs(..))
                && one_page(r.span)
                && (r.sure && r.wide || (r.sure || r.most) && bracketed())
        })
        .map(|(k, r)| (k, edits(text, &note, &note.formulas[k], r)))
        .filter(|(k, edits)| !edits.is_empty() && reads(text, &note.formulas[*k], edits))
        .collect();
    if proposed.is_empty() {
        return (text.to_owned(), Vec::new(), Vec::new());
    }
    let all = proposed
        .iter()
        .flat_map(|(_, e)| e.iter().cloned())
        .collect();
    let trial = splice(text, all);
    let after = Note::parse(&trial);
    if after.formulas.len() != note.formulas.len() {
        return (text.to_owned(), Vec::new(), Vec::new());
    }
    let indexes: Vec<usize> = proposed.iter().map(|p| p.0).collect();
    let checked = each(&indexes, |k| {
        let reading = compare(&after, &after.formulas[k], pdf);
        // The same place as before, not another that happens to match.
        matches!(reading.verdict, Verdict::Same)
            && one_page(reading.span)
            && reading
                .span
                .zip(readings[k].span)
                .is_some_and(|(a, b)| a.0 < b.1 && b.0 < a.1)
    });
    let mut kept = Vec::new();
    let mut evidence = Vec::new();
    let mut corrected = Vec::new();
    for ((k, edits), proven) in proposed.into_iter().zip(checked) {
        if !proven {
            continue;
        }
        let f = &note.formulas[k];
        let page = readings[k].span.map(|s| pdf.glyphs[s.0].page);
        for (range, replacement) in &edits {
            evidence.push(json!({
                "confidence": "source-confirmed",
                "reason": "The formula matches the PDF's glyphs once changed",
                "page": page, "line": f.line, "before": &text[range.0..range.1],
                "after": replacement, "symbol": &text[range.0..range.1],
                "formula": super::super::truncate_snippet(&f.source, 160),
            }));
        }
        let mark = if f.display { "$$" } else { "$" };
        let whole = |f: &Formula| format!("{mark}{}{mark}", f.source);
        corrected.push((whole(f), whole(&after.formulas[k])));
        kept.extend(edits);
    }
    (splice(text, kept), evidence, corrected)
}
