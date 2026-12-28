use super::*;
use std::collections::{HashMap, HashSet};

/// Starts each section in `body_text`; never part of a word.
const SECTION: char = '\x0c';
/// Words a section may lose to mechanical cleanup before the share is judged.
const SECTION_SLACK: usize = 12;
pub(super) const MINIMUM: f64 = 99.5;

pub(super) fn body_text(text: &str) -> String {
    let mut skip = None;
    let mut result = String::with_capacity(text.len());
    let mut fence = FenceState::default();
    let mut in_fence = false;
    for (i, raw) in text.lines().enumerate() {
        let line_no = i + 1;
        let was_fenced = in_fence;
        let now_fenced = fence.step(raw).is_fenced();
        let trimmed = raw.trim();
        // Any all-backtick or all-tilde line closes here, whatever opened the block.
        let is_closing = was_fenced
            && now_fenced
            && trimmed.len() >= 3
            && (trimmed.bytes().all(|b| b == b'`') || trimmed.bytes().all(|b| b == b'~'));
        in_fence = now_fenced && !is_closing;
        let is_unfenced = !now_fenced;
        if is_unfenced && let Some((level, title)) = parse_atx_heading(raw) {
            if skip.is_some_and(|s| level <= s || opens_prose(text.lines().skip(line_no))) {
                skip = None;
            }
            if skip.is_none() && is_contents_heading(title) {
                skip = Some(level);
            }
        }
        if skip.is_some() {
            continue;
        }
        if is_unfenced && parse_atx_heading(raw).is_some() {
            result.push(SECTION);
        }
        if now_fenced {
            // Fence opening/closing markers are Markdown syntax, not book words;
            // keep all code lines inside the fence intact.
            if was_fenced && !is_closing {
                result.push_str(raw);
                result.push('\n');
            }
            continue;
        }
        let normalized;
        let mut line = if is_numbered_caption(raw) {
            normalized = raw.replacen("Fig.", "Figure", 1);
            &normalized[..]
        } else {
            raw
        };
        if !line.contains(['<', '[', '&']) {
            result.push_str(line);
            result.push('\n');
            continue;
        }
        while !line.is_empty() {
            if line.starts_with('<')
                && let Some((tag, tail)) = line[1..].split_once('>')
                && matches!(
                    tag.trim_matches('/').split_whitespace().next(),
                    Some(
                        "td" | "th"
                            | "tr"
                            | "thead"
                            | "tbody"
                            | "table"
                            | "b"
                            | "i"
                            | "sup"
                            | "br"
                            | "strong"
                            | "em"
                            | "code"
                            | "sub"
                            | "p"
                            | "caption"
                    )
                )
            {
                line = tail;
                result.push(' ');
            } else if let Some(tail) = entity(line) {
                line = tail;
                result.push(' ');
            } else if (line.starts_with("[^") || line.starts_with("[!"))
                && let Some((_, tail)) = line.split_once(']')
            {
                line = tail;
            } else {
                let ch = line.chars().next().unwrap();
                result.push(ch);
                line = &line[ch.len_utf8()..];
            }
        }
        result.push('\n');
    }
    result
}

/// What follows an escaped symbol such as `&lt;`, whose name is not a word of the book.
fn entity(line: &str) -> Option<&str> {
    let (name, tail) = line.strip_prefix('&')?.split_once(';')?;
    let known = matches!(name, "amp" | "lt" | "gt" | "quot" | "apos" | "nbsp");
    let code = name.strip_prefix('#').is_some_and(|n| {
        n.len() <= 6 && !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric())
    });
    (known || code).then_some(tail)
}

fn word_slices(lower: &str) -> impl Iterator<Item = &str> {
    // A symbol's weight and TeX spacing are not wording, so those commands may come and go.
    lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty() && !w.bytes().all(|b| b.is_ascii_digit()))
        .filter(|w| !matches!(*w, "mathbf" | "boldsymbol" | "bm" | "quad" | "qquad"))
}

fn percent(kept: usize, total: usize) -> f64 {
    if total == 0 {
        return 100.0;
    }
    100.0 * kept as f64 / total as f64
}

/// The words of `original` that `fixed` has too few of, and how many words it had.
/// Both texts are lowercase.
fn lost_words<'a>(original: &'a str, fixed: &str) -> (Vec<&'a str>, usize) {
    let mut remaining: HashMap<&str, usize> = HashMap::new();
    for word in word_slices(fixed) {
        *remaining.entry(word).or_default() += 1;
    }
    let mut total = 0;
    let lost = word_slices(original)
        .inspect(|_| total += 1)
        .filter(|word| match remaining.get_mut(word) {
            Some(n) if *n > 0 => {
                *n -= 1;
                false
            }
            _ => true,
        })
        .collect();
    (lost, total)
}

pub(super) fn retention(original: &str, fixed: &str) -> f64 {
    let original = original.to_ascii_lowercase();
    let (lost, total) = lost_words(&original, &fixed.to_ascii_lowercase());
    percent(total - lost.len(), total)
}

/// Refuses a cleanup that drops a passage from one section, wherever the rest of that
/// section moved to. A word is kept while either neighbour still stands beside it.
fn check_sections(original: &str, fixed: &str) -> Result<(), String> {
    let kept: HashSet<(&str, &str)> = word_slices(fixed).zip(word_slices(fixed).skip(1)).collect();
    for section in original.split(SECTION) {
        let words: Vec<&str> = word_slices(section).collect();
        let beside = |i: usize| {
            words
                .get(i + 1)
                .is_some_and(|w| kept.contains(&(words[i], w)))
        };
        let lost: Vec<&str> = (0..words.len())
            .filter(|&i| !beside(i) && !(i > 0 && beside(i - 1)))
            .map(|i| words[i])
            .collect();
        let share = percent(words.len() - lost.len(), words.len());
        if lost.len() > SECTION_SLACK && share < MINIMUM {
            let title = section.lines().next().unwrap_or_default();
            return Err(format!(
                "Section “{}” keeps only {share:.1}% of its words. Lost: {}. No changes saved.",
                title.trim_start_matches('#').trim(),
                lost[..lost.len().min(20)].join(" ")
            ));
        }
    }
    Ok(())
}

pub(super) fn require_book(text: &str) -> Result<(), String> {
    let mut numbered = 0;
    let mut words = 0;
    let mut chapter = false;
    let mut captions = 0;
    let mut sections = 0;
    let mut numeric_opener = false;
    let mut subsections = 0;
    let mut display_math = 0;
    let mut fenced_blocks = 0;
    let mut fence = FenceState::default();
    let mut in_fence = false;
    for raw in text.lines() {
        let now_fenced = fence.step(raw).is_fenced();
        // Two blocks with no line between them count as one.
        if now_fenced && !in_fence {
            fenced_blocks += 1;
        }
        in_fence = now_fenced;
        if now_fenced {
            continue;
        }
        let line = raw.trim();
        if line.contains("$$") {
            display_math += line.matches("$$").count();
        }
        if let Some((level, title)) = parse_atx_heading(line) {
            let title = title.trim_start_matches('*').to_ascii_lowercase();
            if level <= 3 {
                sections += 1;
                let key = title.split_whitespace().next().unwrap_or_default();
                subsections += usize::from(key.split_once('.').is_some_and(|(a, b)| {
                    a.parse::<u32>().is_ok() && b.trim_end_matches('.').parse::<u32>().is_ok()
                }));
                numeric_opener |= level == 1 && key.trim_end_matches('.').parse::<u32>().is_ok();
            }
            if level <= 2 {
                chapter |= title.starts_with("chapter ") || title.starts_with("appendix ");
                numbered += usize::from(title.starts_with(|c: char| c.is_ascii_digit()));
            }
        } else if !line.starts_with(['!', '|', '-', '>']) {
            words += line
                .split_whitespace()
                .filter(|w| w.chars().any(char::is_alphabetic))
                .count();
        }
        captions += usize::from(
            is_numbered_caption(line)
                || line.starts_with("> [!figure]")
                || line.starts_with("> [!table]"),
        );
    }
    if (chapter && words >= 4)
        || (numbered >= 2 && words >= 30)
        || (words >= 200 && sections >= 2 && (display_math >= 4 || fenced_blocks >= 2))
        || (words >= 200
            && sections >= 3
            && (subsections >= 2
                || (numeric_opener
                    && text.contains("![")
                    && text
                        .as_bytes()
                        .windows("this chapter".len())
                        .any(|w| w.eq_ignore_ascii_case(b"this chapter")))))
        || (captions >= 2 && words >= 40 && text.contains("!["))
    {
        Ok(())
    } else {
        Err("No clear book structure found. Expected chapter or appendix headings, numbered sections with prose, or captioned illustrations. No changes made.".into())
    }
}

fn labels(text: &str) -> Vec<String> {
    static DISPLAY: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?s)\$\$(.*?)\$\$").unwrap());
    static TAG: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\\(?:tag|label)\{[^}]*\}|\(\d+\.\d+\)\s*$").unwrap()
    });
    let mut keys = Vec::new();
    let unfenced = iter_unfenced_lines(text);
    let mut visible = String::with_capacity(text.len());
    let mut quoted = false;
    for &(_, line) in &unfenced {
        let begins = line.starts_with("> $$");
        let body = if quoted || begins {
            line.strip_prefix("> ").unwrap_or(line)
        } else {
            line
        };
        if body.matches("$$").count() % 2 == 1 {
            quoted = begins && !quoted;
        }
        visible.push_str(body);
        visible.push('\n');
        if line.contains(r"\tag") || line.contains(r"\label") {
            for command in [r"\tag", r"\label"] {
                keys.extend(
                    find_latex_command_args(line, command)
                        .into_iter()
                        .map(|key| format!("{command} {key}")),
                );
            }
        }
        let title = line.trim_start_matches(['>', ' ']);
        if title.starts_with("[!figure]") || title.starts_with("[!table]") {
            keys.push(title.trim().to_owned());
        }
    }
    for formula in DISPLAY.captures_iter(&visible) {
        if formula[1].contains('=') {
            let mut body = formula[1].to_owned();
            if let Some((a, b, _)) = extract_unconverted_tag_number(&body) {
                body.replace_range(a..b, "");
            }
            let operators: String = TAG
                .replace_all(&body, "")
                .chars()
                .filter(|c| c.is_ascii_digit() || "=+-<>".contains(*c))
                .collect();
            keys.push(format!("display equation {operators}"));
        }
    }
    keys
}

fn caption_check(original: &str, candidate: &str) -> Result<usize, String> {
    let cand_lower = candidate.to_ascii_lowercase();
    let words: Vec<&str> = word_slices(&cand_lower).collect();
    let pairs: HashSet<(&str, &str)> = words.windows(2).map(|w| (w[0], w[1])).collect();
    let mut checked = 0;
    for (line, raw) in iter_unfenced_lines(original) {
        let Some((_, body)) = ["Figure", "Fig.", "Table"]
            .iter()
            .find_map(|kind| caption(raw.trim(), kind))
        else {
            continue;
        };
        let body_lower = body.to_ascii_lowercase();
        let caption: Vec<&str> = word_slices(&body_lower).collect();
        if caption.len() >= 2 {
            if !caption.windows(2).any(|w| pairs.contains(&(w[0], w[1]))) {
                return Err(format!(
                    "Cannot locate caption text from line {line}. No changes saved."
                ));
            }
            checked += 1;
        }
    }
    Ok(checked)
}

pub(super) fn update_chapter(chapter: &mut Option<u32>, line: &str) {
    if let Some((1 | 2, title)) = parse_atx_heading(line) {
        let lower = title.to_ascii_lowercase();
        if lower.starts_with("chapter ") {
            *chapter = footnotes::chapter(title);
        } else if lower.starts_with("part ")
            || lower.starts_with("appendix ")
            || matches!(
                lower.as_str(),
                "bibliography" | "references" | "footnotes" | "index"
            )
        {
            *chapter = None;
        }
    }
}

fn semantic_inventory(text: &str) -> HashMap<String, usize> {
    let mut keys = HashMap::new();
    let mut chapter = None;
    for (_, line) in iter_unfenced_lines(text) {
        update_chapter(&mut chapter, line);
        if let Some((1 | 2, title)) = parse_atx_heading(line)
            && title.to_ascii_lowercase().starts_with("chapter ")
            && let Some(n) = chapter
        {
            *keys.entry(format!("chapter {n}")).or_default() += 1;
        }
        for (i, _) in line.match_indices("<sup>") {
            if let Some((d, _)) = line[i + 5..].split_once("</sup>")
                && let Some(power) = footnotes::protected_power(&line[..i], d)
            {
                *keys.entry(format!("power {power}")).or_default() += 1;
            }
        }
        if line.contains(r"\tag") || line.contains(r"\quad") || line.contains(r"\qquad") {
            let mut tags = find_latex_command_args(line, r"\tag");
            if let Some((_, _, num)) =
                extract_unconverted_tag_number(line.trim_end().trim_end_matches("$$"))
            {
                tags.push(num);
            }
            for num in tags {
                *keys
                    .entry(format!("equation {num} in chapter {chapter:?}"))
                    .or_default() += 1;
            }
        }
    }
    keys
}

pub(super) fn check_semantics(original: &str, candidate: &str) -> Result<(), String> {
    let after = semantic_inventory(candidate);
    for (key, count) in semantic_inventory(original) {
        if after.get(&key).copied().unwrap_or(0) < count {
            return Err(format!("Missing or reassigned {key}. No changes saved."));
        }
    }
    let existing: HashSet<_> = iter_unfenced_lines(original)
        .into_iter()
        .flat_map(|(_, line)| find_latex_command_args(line, r"\label"))
        .collect();
    let mut chapter = None;
    for (i, line) in iter_unfenced_lines(candidate) {
        update_chapter(&mut chapter, line);
        if let Some(n) = chapter {
            for label in find_latex_command_args(line, r"\label") {
                if label.starts_with("eq:ch")
                    && !existing.contains(&label)
                    && !label.starts_with(&format!("eq:ch{n}-"))
                {
                    return Err(format!(
                        "Equation label {label} conflicts with chapter {n} at line {i}. No changes saved."
                    ));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn preserve(original: &str, candidate: &str) -> Result<Value, String> {
    check_preservation(original, original, candidate, &[], false)
}

/// `corrected` holds each formula the PDF's glyphs settled, before and after.
pub(super) fn preserve_with_raw(
    baseline: &str,
    raw_origin: &str,
    candidate: &str,
    corrected: &[(String, String)],
) -> Result<Value, String> {
    check_preservation(baseline, raw_origin, candidate, corrected, false)
}

pub(super) fn preserve_manual(original: &str, candidate: &str) -> Result<Value, String> {
    check_preservation(original, original, candidate, &[], true)
}

fn check_preservation(
    original: &str,
    raw_origin: &str,
    candidate: &str,
    corrected: &[(String, String)],
    manual: bool,
) -> Result<Value, String> {
    let key_of = |key: String| {
        if manual && key.starts_with("display equation ") {
            "display equation".to_string()
        } else {
            key
        }
    };
    let before = body_text(original).to_ascii_lowercase();
    let after = body_text(candidate).to_ascii_lowercase();
    let (lost, total) = lost_words(&before, &after);
    let kept = percent(total - lost.len(), total);
    let captions = caption_check(original, candidate)?;
    if !manual {
        check_semantics(original, candidate)?;
    }
    let mut available = HashMap::new();
    for key in labels(candidate) {
        *available.entry(key_of(key)).or_insert(0usize) += 1;
    }
    // An equation may change its signs and digits only into what the PDF was found to print.
    let equation = |source: &str| {
        labels(source)
            .pop()
            .filter(|k| k.starts_with("display equation "))
    };
    let mut expected: Vec<String> = labels(original);
    for (old, new) in corrected {
        let Some(at) = equation(old).and_then(|old| expected.iter().position(|k| *k == old)) else {
            continue;
        };
        match equation(new) {
            Some(new) => expected[at] = new,
            // Without its equals sign it is no longer listed.
            None => {
                expected.swap_remove(at);
            }
        }
    }
    for key in expected {
        let left = available.entry(key_of(key.clone())).or_default();
        if *left == 0 {
            return Err(format!(
                "Missing equation or callout label {key}. No changes saved."
            ));
        }
        *left -= 1;
    }
    if kept < MINIMUM {
        return Err(format!(
            "Only {kept:.3}% of normalized body words retained. Lost: {}. Review the proposed cleanup. No changes saved.",
            lost[..lost.len().min(30)].join(" ")
        ));
    }
    let mut standing = after;
    for (old, _) in corrected {
        standing.push('\n');
        standing.push_str(&old.to_ascii_lowercase());
    }
    check_sections(&before, &standing)?;
    Ok(
        json!({"bodyRetention":kept,"rawRetention":retention(raw_origin,candidate),"minimum":MINIMUM,
        "lostWords":{"total":lost.len(),"sample":&lost[..lost.len().min(20)]},
        "captionChecks":captions,"imageMarkupPreserved":true,"labelsPreserved":true}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_notes_and_code_exercises_before_processing() {
        for text in [
            "# Tasks\n\n- buy milk",
            "# Exercises\n\n~~~rust\n# Chapter 1\nfn main() {}\n~~~",
        ] {
            assert!(require_book(text).is_err());
        }
        assert!(require_book("# Chapter 2\n\nA chapter with explanatory prose.").is_ok());
        let unnumbered_math_chapter = format!(
            "# Linear Transformations\n\n{}\n\n$$T(u + v) = T(u) + T(v)$$\n\n## Kernel and Image\n\n{}\n\n$$\\ker(T) = \\{{v : T(v) = 0\\}}$$\n",
            "A linear map preserves vector addition and scalar multiplication across finite-dimensional spaces. ".repeat(15),
            "The rank-nullity theorem relates the dimensions of the kernel and image of any linear transformation. ".repeat(15),
        );
        assert!(require_book(&unnumbered_math_chapter).is_ok());
    }

    #[test]
    fn reject_lost_prose_labels_and_changed_equations() {
        let paragraph = "The coefficient of this model is positive.";
        assert!(caption_check("**Figure 1.1:** A unique caption.", "Unrelated text").is_err());
        assert!(preserve(paragraph, "The coefficient is positive.").is_err());
        for (input, output) in [
            ("$$x = y+1$$", "$$x = y-1$$"),
            ("$$x = y+2$$", "$$x = y+1$$"),
            (r"$$x=y\tag{2}$$", r"$$x=y\tag{3}$$"),
            ("> [!table] Table 4", "> [!table] Table 3"),
        ] {
            assert!(preserve(input, output).is_err(), "{input}");
        }
        assert!(preserve("$$x = y+1$$", "$$ x=y + 1 $$").is_ok());
        let proven = [("$$x = y+1$$".to_owned(), "$$x = y-1$$".to_owned())];
        let correct = |from: &str, to: &str| preserve_with_raw(from, from, to, &proven).is_ok();
        assert!(correct("$$x = y+1$$", "$$x = y-1$$"));
        assert!(!correct("$$x = y+1$$", "$$x = y-2$$"));
        assert!(!correct(
            "$$x = y+1$$\n\n$$x = y+1$$",
            "$$x = y-1$$\n\n$$x = y-1$$"
        ));
    }

    #[test]
    fn reject_a_passage_lost_from_one_section_of_a_long_book() {
        let filler: String = (0..6000).map(|i| format!("word{i} ")).collect();
        let passage = "Gradient descent follows the negative slope of a loss until every small step stops helping the model improve.";
        let book = format!(
            "# Chapter 1\n\n{filler}\n\n## Descent\n\n{passage}\n\n## Next\n\nClosing words."
        );
        let error = preserve(&book, &book.replace(passage, "")).unwrap_err();
        assert!(error.contains("Section “descent”"), "{error}");
        let moved = format!("{}\n\n# Figures\n\n{passage}", book.replace(passage, ""));
        assert_eq!(preserve(&book, &moved).unwrap()["lostWords"]["total"], 0);
    }

    #[test]
    fn chapter_review_groups_subsections_and_anchors_findings() {
        let audit = json!({"totalLines":12,"chapters":[
            {"line":1,"level":1,"title":"First","totalIssues":1},
            {"line":3,"level":2,"title":"6. Collinearity","totalIssues":2},
            {"line":8,"level":1,"title":"Second","totalIssues":0}]});
        let quality = json!({"issues":[[7,"syntax"]],"math":{"errors":[[8,"render"]]}});
        let chapters = audit::chapter_review(&audit, &quality);
        assert_eq!(chapters[0]["structural"], 3);
        assert_eq!(chapters[0]["endLine"], 7);
        assert_eq!(chapters[1]["findings"][0][0], 8);
    }
}
