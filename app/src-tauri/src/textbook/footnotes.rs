use std::collections::BTreeMap;
use std::ops::Range;

use pulldown_cmark::{Event, Options, Parser, Tag};

use super::markdown::parse_atx_heading;

#[derive(Default)]
pub(super) struct Note {
    pub references: Vec<usize>,
    pub definitions: Vec<usize>,
}

pub(super) struct Marker {
    pub line: usize,
    pub span: Range<usize>,
    pub definition: bool,
}

#[derive(Default)]
pub(super) struct Index {
    pub markdown: BTreeMap<String, Note>,
    pub superscripts: BTreeMap<String, Vec<Marker>>,
}

// Keep byte offsets and newlines stable so edits always use the original source.
pub(super) fn prose(text: &str) -> String {
    let mut bytes = text.as_bytes().to_vec();
    let options = Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    for (event, range) in Parser::new_ext(text, options).into_offset_iter() {
        if matches!(
            event,
            Event::Code(_)
                | Event::InlineMath(_)
                | Event::DisplayMath(_)
                | Event::Html(_)
                | Event::Start(
                    Tag::CodeBlock(_)
                        | Tag::Image { .. }
                        | Tag::Link { .. }
                        | Tag::MetadataBlock(_)
                )
        ) {
            for b in &mut bytes[range] {
                if *b != b'\n' {
                    *b = b' ';
                }
            }
        }
    }
    String::from_utf8(bytes).expect("Markdown spans are UTF-8 aligned")
}

pub(super) fn chapter(title: &str) -> Option<u32> {
    let lower = title.to_ascii_lowercase();
    let title = lower.strip_prefix("chapter ").unwrap_or(&lower);
    let number = title
        .split_whitespace()
        .next()?
        .trim_end_matches(['.', ':', ')']);
    number.parse().ok()
}

#[derive(Default)]
pub(super) struct ChapterScope {
    in_part: bool,
    explicit_nested: bool,
}

impl ChapterScope {
    pub(super) fn starts(&mut self, level: usize, title: &str) -> bool {
        let lower = title.to_ascii_lowercase();
        if level == 1 {
            self.in_part = lower.starts_with("part ");
            self.explicit_nested = false;
            return true;
        }
        if level != 2 || chapter(title).is_none() {
            return false;
        }
        if lower.starts_with("chapter ") {
            self.explicit_nested = true;
            return true;
        }
        self.in_part && !self.explicit_nested
    }
}

pub(super) fn index(text: &str) -> Index {
    let mut result = Index::default();
    if !text.contains("[^") && !text.contains("<sup>") {
        return result;
    }
    let visible = prose(text);
    let mut powers = BTreeMap::<&str, std::collections::BTreeSet<&str>>::new();
    for (raw, source) in visible.lines().zip(text.lines()) {
        for (i, _) in raw.match_indices("<sup>") {
            if let Some((d, _)) = raw[i + 5..].split_once("</sup>") {
                let base = power_base(&source[..i]);
                if !base.is_empty() && matches!(d, "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9") {
                    powers.entry(base).or_default().insert(d);
                }
            }
        }
    }
    // Spacing cleanup converts powers after inline code to TeX. Keep that
    // evidence when checking superscripts in tables and figure captions.
    if text.contains("<sup>") && text.contains("$^{") {
        static EXPONENT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"\x60(\p{L}+)\x60\$\^\{([2-9])\}\$").unwrap()
        });
        for (_, source) in super::markdown::iter_unfenced_lines(text) {
            for cap in EXPONENT.captures_iter(source) {
                let base = cap.get(1).unwrap().as_str();
                if let Some(series) = powers.get_mut(base) {
                    series.insert(cap.get(2).unwrap().as_str());
                }
            }
        }
    }
    let mut bibliography = false;
    let mut scope = None;
    let mut chapters = ChapterScope::default();
    for (idx, (raw, source)) in visible.lines().zip(text.lines()).enumerate() {
        let line = raw.trim_end();
        let number = idx + 1;
        if let Some((level, title)) = parse_atx_heading(line) {
            if level <= 2 {
                bibliography = matches!(
                    title.to_ascii_lowercase().as_str(),
                    "bibliography" | "references"
                );
            }
            let boundary = chapters.starts(level, title);
            if let Some(n) = chapter(title)
                && level <= 2
                && (boundary || !chapters.explicit_nested && !chapters.in_part)
            {
                scope = Some(format!("ch{n}"));
            } else if level <= 2
                && let Some((letter, _)) = title.split_once(" | ")
                && letter.len() == 1
                && letter.starts_with(|c: char| c.is_ascii_uppercase())
            {
                scope = Some(format!("app{letter}"));
            } else if title.starts_with("Part ")
                || matches!(
                    title.to_ascii_lowercase().as_str(),
                    "footnotes" | "bibliography" | "references" | "index"
                )
            {
                scope = None;
            }
        }
        for (i, _) in line.match_indices("[^") {
            if line[..i].ends_with('\\') {
                continue;
            }
            let Some((label, tail)) = line[i + 2..].split_once(']') else {
                continue;
            };
            if label.is_empty() || label.contains(char::is_whitespace) || label.contains('[') {
                continue;
            }
            let note = result.markdown.entry(label.to_owned()).or_default();
            if i == 0 && tail.starts_with(':') {
                note.definitions.push(number);
            } else {
                note.references.push(number);
            }
        }
        for (i, _) in line.match_indices("<sup>") {
            let Some((digits, _)) = line[i + 5..].split_once("</sup>") else {
                continue;
            };
            if digits.is_empty()
                || digits.len() > 3
                || !(digits.bytes().all(|b| b.is_ascii_digit())
                    || digits.len() == 1 && digits.starts_with(|c: char| c.is_ascii_lowercase()))
            {
                continue;
            }
            let before = &source[..i];
            let end = i + 11 + digits.len();
            let definition = i == 0;
            if !definition {
                if bibliography
                    && matches!(digits, "2" | "3")
                    && power_base(before).starts_with(char::is_uppercase)
                    && source.contains("arXiv:")
                    && line[end..].starts_with(' ')
                {
                    continue;
                }
                if protected_power(before, digits).is_some()
                    || powers
                        .get(power_base(before))
                        .is_some_and(|ds| ds.len() >= 3 && ds.contains(digits))
                {
                    continue;
                }
                if before.rfind('[') > before.rfind(']')
                    || before.ends_with('\\')
                    || before.ends_with(char::is_whitespace) && !before.trim_end().ends_with('$')
                    || line[end..].starts_with(char::is_alphanumeric)
                {
                    continue;
                }
                let word = before.split_whitespace().next_back().unwrap_or("");
                let year = word.len() == 4
                    && word.bytes().all(|b| b.is_ascii_digit())
                    && (word.starts_with("19") || word.starts_with("20"));
                if word.chars().count() <= 1 || (word.ends_with(char::is_numeric) && !year) {
                    continue;
                }
            }
            let key = scope
                .as_ref()
                .map_or_else(|| format!("unscoped-{digits}"), |n| format!("{n}-{digits}"));
            result.superscripts.entry(key).or_default().push(Marker {
                line: number,
                span: i..end,
                definition,
            });
        }
    }
    result
}

pub(super) fn complete_body(body: &str) -> bool {
    let body = body.trim_end_matches([' ', '*', '_', '”', '’', '"']);
    body.ends_with(['.', '!', '?', '…', '>', ')', ']', '$', '`'])
        || (body.starts_with("https://") && !body.contains(char::is_whitespace))
}

// A page-bottom note may resume after the next page's body, just after a
// separator or immediately above the next numbered note.
pub(super) fn continuation(lines: &[String], at: usize, body: &str) -> Option<usize> {
    let next = (at + 1..lines.len()).find(|&i| !lines[i].trim().is_empty())?;
    if body.ends_with(':') && lines[next].starts_with("<http") && complete_body(&lines[next]) {
        return Some(next);
    }
    let mut candidates = Vec::new();
    let mut previous = at;
    for (i, line) in lines.iter().enumerate().skip(next).take(32) {
        if line.is_empty() {
            continue;
        }
        if parse_atx_heading(line).is_some_and(|(level, _)| level <= 2)
            || line.starts_with("<sup>")
            || line.starts_with("```")
            || line.starts_with("~~~")
        {
            break;
        }
        if i != next
            && line.starts_with(char::is_lowercase)
            && complete_body(line)
            && !line.contains("<sup>")
            && !line.contains("![")
            && (lines[previous] == "---"
                || lines[i + 1..]
                    .iter()
                    .find(|l| !l.is_empty())
                    .is_some_and(|l| l.starts_with("<sup>")))
        {
            candidates.push(i);
        }
        previous = i;
    }
    if candidates.len() == 1 {
        Some(candidates[0])
    } else {
        None
    }
}

// A series of powers on the same variable is evidence of an exponent, even
// when a chapter also contains a footnote with the same number.
pub(super) fn protected_power(before: &str, digits: &str) -> Option<String> {
    if !digits.bytes().all(|b| b.is_ascii_digit()) || digits.is_empty() {
        return None;
    }
    let base = power_base(before);
    let unit = matches!(
        base.to_ascii_lowercase().as_str(),
        "meter"
            | "meters"
            | "metre"
            | "metres"
            | "foot"
            | "feet"
            | "inch"
            | "inches"
            | "yard"
            | "yards"
            | "mile"
            | "miles"
            | "ft"
            | "yd"
            | "mi"
            | "cm"
            | "mm"
            | "km"
            | "dm"
            | "nm"
            | "µm"
            | "μm"
            | "um"
            | "kg"
            | "sec"
            | "seconds"
    );
    if unit || base.chars().count() == 1 || before.ends_with("10") {
        Some(format!("{base}^{digits}"))
    } else {
        None
    }
}

fn power_base(before: &str) -> &str {
    before
        .trim_end_matches(['`', '*'])
        .rsplit(|c: char| !c.is_alphabetic())
        .next()
        .unwrap_or("")
}

pub(super) fn separate_pairs(lines: &mut [String]) -> Index {
    let idx = index(&lines.join("\n"));
    let mut changed = false;
    for (key, refs) in &idx.superscripts {
        let Some((scope, digits)) = key.rsplit_once('-') else {
            continue;
        };
        if digits.len() != 2
            || !digits.bytes().all(|b| b.is_ascii_digit())
            || digits.as_bytes()[0] + 1 != digits.as_bytes()[1]
            || scope == "unscoped"
            || refs.len() != 1
            || refs[0].definition
            || idx.markdown.contains_key(key)
        {
            continue;
        }
        let m = &refs[0];
        let line = &lines[m.line - 1];
        if !line[..m.span.start].ends_with(['.', '?', '!', ')']) {
            continue;
        }
        let mut last = m.line;
        let valid = digits.chars().all(|digit| {
            let id = format!("{scope}-{digit}");
            let Some([d]) = idx.superscripts.get(&id).map(Vec::as_slice) else {
                return false;
            };
            if idx.markdown.contains_key(&id)
                || !d.definition
                || d.line <= last
                || d.line > m.line + 32
            {
                return false;
            }
            last = d.line;
            complete_body(lines[d.line - 1][d.span.len()..].trim())
        });
        if valid {
            lines[m.line - 1].insert_str(m.span.start + 6, "</sup><sup>");
            changed = true;
        }
    }
    if changed {
        index(&lines.join("\n"))
    } else {
        idx
    }
}
