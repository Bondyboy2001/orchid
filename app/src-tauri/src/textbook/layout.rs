use super::footnotes;
use super::markdown::*;
use std::collections::{BTreeMap, BTreeSet};

/// Quotes a picture written straight under a figure callout's title. Markdown already reads it
/// as part of the callout, but a pass that moves quoted lines would leave it behind.
pub(super) fn attach_pictures(lines: &mut [String]) {
    let plain = unfenced(lines);
    for i in 1..lines.len() {
        if plain[i]
            && plain[i - 1]
            && lines[i - 1].starts_with("> [!figure]")
            && lines[i].starts_with("![")
            && lines[i].trim_end().ends_with([')', ']'])
        {
            lines[i].insert_str(0, "> ");
        }
    }
}

pub(super) fn prepare(lines: &mut [String]) {
    let plain = unfenced(lines);
    for i in 0..lines.len() {
        if !plain[i] {
            continue;
        }
        if let Some((_, title)) = parse_atx_heading(&lines[i]) {
            if let Some(part) = title.strip_prefix("Part ")
                && !part.is_empty()
                && part.chars().all(|c| matches!(c, 'I' | 'V' | 'X'))
                && let j = next_content(lines, i + 1)
                && let Some((_, name)) = lines.get(j).and_then(|l| parse_atx_heading(l))
                && !name.starts_with(char::is_numeric)
                && !name.starts_with("Part ")
                && !name.to_ascii_lowercase().starts_with("chapter ")
            {
                lines[i] = format!("# {title} — {name}");
                lines[j].clear();
            } else if is_box_caption(title)
                || title.starts_with("**Figure ") && title.ends_with(":**")
            {
                lines[i] = title.into();
            }
        }
        if !lines[i].starts_with("**Figure ") || !lines[i].trim_end().ends_with(":**") {
            continue;
        }
        let first = next_content(lines, i + 1);
        let mut end = first;
        while end < lines.len()
            && end - first < 12
            && !lines[end].is_empty()
            && plain[end]
            && !lines[end].starts_with(['#', '>', '!', '|'])
        {
            end += 1;
        }
        if end == first {
            continue;
        }
        let mut body = lines[first..end]
            .iter()
            .map(|s| s.trim())
            .collect::<Vec<_>>()
            .join(" ");
        let mut image = next_content(lines, end);
        if lines
            .get(image)
            .is_some_and(|s| s.trim_matches('*').eq_ignore_ascii_case("Reproduced from"))
        {
            let source = next_content(lines, image + 1);
            if let Some(cite) = lines
                .get(source)
                .filter(|s| s.starts_with("*[") && s.ends_with('*'))
            {
                body.push_str(&format!(" *Reproduced from {}*", cite.trim_matches('*')));
                image = next_content(lines, source + 1);
                let below = next_content(lines, image + 1);
                if let Some(rest) = lines.get(below).and_then(|l| l.strip_prefix("Figure "))
                    && let Some((num, cap)) = rest.split_once(". ")
                    && num.parse::<u32>().is_ok()
                    && lines
                        .get(image)
                        .is_some_and(|l| is_standalone_local_image(l))
                {
                    body.push_str(&format!("\n\n**Reproduced caption** — Figure {num}. {cap}"));
                    lines[below].clear();
                }
            }
        }
        if lines
            .get(image)
            .is_some_and(|l| is_standalone_local_image(l))
        {
            lines[i] = format!("{} {body}", lines[i].trim_end());
            lines[first..image].fill(String::new());
        }
    }
}

pub(super) fn boxes(lines: &mut [String]) -> usize {
    let plain = unfenced(lines);
    let mut count = 0;
    for i in 0..lines.len() {
        if !plain[i] {
            continue;
        }
        let (title, inline) = if let Some((_, title)) = parse_atx_heading(&lines[i]) {
            (title.trim_matches('*'), "")
        } else if let Some(pair) = lines[i].strip_prefix("**").and_then(|s| s.split_once("**")) {
            pair
        } else {
            continue;
        };
        let Some((kind, rest)) = title.split_once(' ') else {
            continue;
        };
        let tag = kind.to_ascii_lowercase();
        if !matches!(
            tag.as_str(),
            "definition" | "theorem" | "lemma" | "proposition" | "corollary" | "example"
        ) || read_fig_number(rest).is_none()
        {
            continue;
        }
        let first = next_content(lines, i + 1);
        if first == lines.len() || !plain[first] || lines[first].starts_with(['#', '>', '|']) {
            continue;
        }
        let mut last = if lines[first].starts_with("$$") {
            let Some(end) = display_end(lines, first) else {
                continue;
            };
            if !plain[first..=end].iter().all(|v| *v) {
                continue;
            }
            end
        } else {
            first
        };
        loop {
            let j = next_content(lines, last + 1);
            let Some(l) = lines.get(j) else { break };
            if !plain[j] {
                break;
            }
            let display = lines[last].starts_with("$$") && lines[last].ends_with("$$");
            if l.starts_with("$$")
                && l.ends_with("$$")
                && (display || lines[last].trim_end_matches('*').ends_with(':'))
                || display
                    && l.trim_start_matches('*').starts_with(char::is_lowercase)
                    && !l.contains("<sup>")
                || is_standalone_local_image(l) && lines[last].ends_with(':')
            {
                last = j;
            } else {
                break;
            }
        }
        let header = format!("> [!{tag}] **{title}**");
        if !inline.trim().is_empty() {
            if first == i + 1 || !lines[first].starts_with("$$") {
                continue;
            }
            lines[i + 1] = inline.trim().to_owned();
        }
        lines[i] = header;
        for line in &mut lines[i + 1..=last] {
            *line = if line.is_empty() {
                ">".into()
            } else {
                format!("> {line}")
            };
        }
        count += 1;
    }
    count
}

fn prose(line: &str) -> bool {
    !line.is_empty()
        && !line.starts_with(['#', '>', '|', ' ', '\t'])
        && !line.starts_with("$$")
        && !line.starts_with("![")
        && !line.starts_with("[^")
        && !line.starts_with("<sup>")
        && !line.starts_with("---")
        && !is_box_caption(line)
}
pub(super) const MARGIN_LABELS: [&str; 2] = ["Important", "Do not miss"];

pub(super) fn margin_label(s: &str) -> bool {
    MARGIN_LABELS.contains(&s.trim_matches('*'))
}

fn display_end(lines: &[String], i: usize) -> Option<usize> {
    let first = lines.get(i)?.strip_prefix("$$")?;
    if first.trim_end().ends_with("$$") {
        return Some(i);
    }
    for (j, line) in lines.iter().enumerate().skip(i + 1) {
        if line.is_empty() || line.starts_with(['#', '>']) {
            break;
        }
        if line.trim_end().ends_with("$$") {
            return Some(j);
        }
    }
    None
}

fn after_callouts(lines: &[String], end: usize) -> usize {
    let mut i = next_content(lines, end + 1);
    while lines.get(i).is_some_and(|s| label(s).is_some()) {
        while i < lines.len() && lines[i].starts_with('>') {
            i += 1;
        }
        i = next_content(lines, i);
    }
    i
}

pub(super) fn short_label(left: &str, right: &str) -> bool {
    left.ends_with(" formula")
        && right.starts_with(char::is_lowercase)
        && right.split_whitespace().count() <= 3
        && right.split_whitespace().all(|s| left.contains(s))
}

fn starts_lower_prose(line: &str) -> bool {
    line.strip_prefix("- ")
        .unwrap_or(line)
        .starts_with(char::is_lowercase)
}

fn continuation_end(lines: &[String], plain: &[bool], mut end: usize) -> usize {
    loop {
        let mut at = after_callouts(lines, end);
        if lines.get(at).is_some_and(|s| short_label(&lines[end], s)) {
            at = next_content(lines, at + 1);
        }
        if lines.get(at).is_some_and(|s| {
            let s = s.strip_prefix("- ").unwrap_or(s);
            s.starts_with("Appendix ") && s.split_whitespace().count() <= 6
        }) {
            at = after_callouts(lines, at);
        }
        let Some(last) = display_end(lines, at) else {
            break;
        };
        end = last;
        let after = after_callouts(lines, end);
        if after < lines.len()
            && plain[after]
            && prose(&lines[after])
            && starts_lower_prose(&lines[after])
            && !lines[end].trim_end_matches('$').ends_with(['.', '!', '?'])
        {
            end = after;
        }
    }
    while lines[end]
        .trim_end()
        .trim_end_matches(['*', '_'])
        .ends_with(':')
    {
        let block = introduced_block(lines, plain, end);
        if block == end || !lines[block].ends_with("$$") {
            return block;
        }
        let after = after_callouts(lines, block);
        if after >= lines.len() || !plain[after] || !starts_lower_prose(&lines[after]) {
            return block;
        }
        end = after;
    }
    end
}

fn introduced_block(lines: &[String], plain: &[bool], end: usize) -> usize {
    let mut i = after_callouts(lines, end);
    if i == lines.len() {
        return end;
    }
    if !plain[i] {
        let Some(ch @ ('`' | '~')) = lines[i].chars().next() else {
            return end;
        };
        // An indented fence isn't one here, unlike in `FenceState`.
        let width = lines[i].chars().take_while(|&c| c == ch).count();
        for j in i + 1..lines.len() {
            let close = lines[j].trim();
            if close.len() >= width && close.chars().all(|c| c == ch) {
                let cap = next_content(lines, j + 1);
                return if lines.get(cap).is_some_and(|l| is_box_caption(l)) {
                    cap
                } else {
                    j
                };
            }
        }
        return end;
    }
    if let Some(mut last) = display_end(lines, i) {
        while let Some(j) = display_end(lines, next_content(lines, last + 1)) {
            last = j;
        }
        return last;
    }
    if is_table_row(&lines[i]) {
        let mut last = i;
        while last + 1 < lines.len() && plain[last + 1] && is_table_row(&lines[last + 1]) {
            last += 1;
        }
        return last;
    }
    if !list_item(&lines[i]) {
        return end;
    }
    loop {
        let j = next_content(lines, i + 1);
        if j >= lines.len()
            || !plain[j]
            || !(list_item(&lines[j]) || lines[j].starts_with([' ', '\t']))
        {
            return i;
        }
        i = j;
    }
}

pub(super) fn reconnect(lines: &mut [String]) -> usize {
    let mut plain = unfenced(lines);
    let mut count = 0;
    for i in (0..lines.len()).rev() {
        if !plain[i]
            || !prose(&lines[i])
            || (is_numbered_caption(&lines[i]) && !is_plain_prose_line(&lines[i]))
            || margin_label(&lines[i])
        {
            continue;
        }
        let left = lines[i].trim_end().trim_end_matches('*');
        if left.ends_with(['.', ':', ';', '!', '?', '”', '"', ']']) {
            continue;
        }
        let mut j = next_content(lines, i + 1);
        let start = j;
        while j < lines.len() {
            if lines[j].starts_with("> [!figure]") || lines[j].starts_with("> [!table]") {
                while j < lines.len() && lines[j].starts_with('>') {
                    j += 1;
                }
            } else if is_standalone_local_image(&lines[j]) {
                j = next_content(lines, j + 1);
                if lines.get(j).is_some_and(|s| margin_label(s)) {
                    j += 1;
                }
            } else if !plain[j] && lines[j].starts_with("```") {
                let fence = j;
                while j < lines.len() && !plain[j] {
                    j += 1;
                }
                j = next_content(lines, j);
                if !lines.get(j).is_some_and(|l| is_box_caption(l)) {
                    j = fence;
                    break;
                }
                j += 1;
            } else {
                break;
            }
            j = next_content(lines, j);
        }
        if j == start || j >= lines.len() || !plain[j] || !prose(&lines[j]) {
            continue;
        }
        let right = lines[j].trim_start_matches('*');
        let dimension = left
            .split_whitespace()
            .next_back()
            .is_some_and(|w| matches!(w, "a" | "an" | "the"))
            && right
                .strip_prefix('$')
                .and_then(|s| s.split_once('$'))
                .is_some_and(|(symbol, rest)| {
                    symbol.len() == 1
                        && symbol.starts_with(|c: char| c.is_ascii_alphabetic())
                        && (rest.starts_with(" dimensional ") || rest.starts_with("-dimensional "))
                });
        let citation = left
            .strip_suffix(',')
            .and_then(|s| s.rsplit_once('('))
            .is_some_and(|(_, authors)| {
                !authors.contains(')')
                    && authors.contains(char::is_uppercase)
                    && authors.ends_with(|c: char| c.is_alphabetic() || c == '.')
                    && right.split_once(')').is_some_and(|(year, _)| {
                        let year = year
                            .strip_suffix(|c: char| c.is_ascii_lowercase())
                            .unwrap_or(year);
                        year.len() == 4 && year.bytes().all(|b| b.is_ascii_digit())
                    })
            });
        if !(dimension
            || citation
            || right.starts_with(char::is_lowercase)
            || right.starts_with('(')
            || right.starts_with('$')
                && (left.ends_with([',', '=']) || left.ends_with(" and") || left.ends_with(" or"))
            || right.starts_with("Figure ") && (left.ends_with(" See") || left.ends_with(" in"))
            || left.ends_with(" in")
                && right
                    .split_whitespace()
                    .next()
                    .is_some_and(|w| w.len() <= 5 && w.chars().all(char::is_uppercase)))
        {
            continue;
        }
        // Keep a display attached to its introduction when bridging a floating code box.
        let display = next_content(lines, j + 1);
        let attached =
            !plain[start] && right.ends_with(':') && display_end(lines, display) == Some(display);
        let tail = std::mem::take(&mut lines[j]);
        lines[i] = format!("{} {}", lines[i].trim_end(), tail.trim_start());
        if attached {
            // Rotate the blank lines with the equation and preserve the fence mask.
            let width = display - j + 1;
            lines[i + 1..=display].rotate_right(width);
            plain[i + 1..=display].rotate_right(width);
        }
        count += 1;
    }
    count
}

#[derive(Default)]
pub(super) struct Placement {
    pub matched: usize,
    pub moved: usize,
    pub unmatched: Vec<String>,
}

fn label(raw: &str) -> Option<String> {
    for (prefix, kind) in [("> [!figure]", "Figure"), ("> [!table]", "Table")] {
        if let Some(title) = raw.strip_prefix(prefix) {
            let title = title.trim_start_matches([' ', '*', '+', '-']);
            let id = read_fig_number(title.strip_prefix(kind)?.trim_start())?;
            return Some(format!("{kind} {id}"));
        }
    }
    None
}

/// Moves each figure and table to the paragraph that cites it. Figures already `grouped` at
/// the end stay in the order they have, since those without a citation have no other record of it.
pub(super) fn place(lines: &mut Vec<String>, grouped: bool) -> Placement {
    let text = lines.join("\n");
    let visible = footnotes::prose(&text);
    let plain = unfenced(lines);
    let mut targets = BTreeMap::new();
    let mut duplicates = BTreeSet::new();
    let mut stats = Placement::default();
    for (i, line) in lines.iter().enumerate() {
        if plain[i]
            && let Some(key) = label(line)
        {
            let mut end = i + 1;
            while end < lines.len()
                && lines[end].starts_with('>')
                && !lines[end].starts_with("> [!")
            {
                end += 1;
            }
            if targets.insert(key.clone(), i..end).is_some() {
                duplicates.insert(key);
            }
        }
    }
    for key in duplicates {
        targets.remove(&key);
        stats.unmatched.push(key);
    }
    let mut insert = BTreeMap::<usize, Vec<std::ops::Range<usize>>>::new();
    let mut remove = BTreeSet::new();
    let labels: BTreeSet<_> = targets.keys().cloned().collect();
    for (i, line) in visible.lines().enumerate() {
        if !plain[i]
            || !prose(&lines[i])
            || line.starts_with("**Figure ")
            || line.starts_with("**Table ")
        {
            continue;
        }
        let mut mentions = Vec::new();
        for (prefix, kind) in [
            ("Figure ", "Figure"),
            ("Table ", "Table"),
            ("Fig. ", "Figure"),
            ("Figures ", "Figure"),
            ("Tables ", "Table"),
            ("figure ", "Figure"),
            ("table ", "Table"),
            ("fig. ", "Figure"),
            ("figures ", "Figure"),
            ("tables ", "Table"),
        ] {
            for (at, _) in line.match_indices(prefix) {
                if line[..at].ends_with(char::is_alphanumeric) {
                    continue;
                }
                let mut rest = line[at + prefix.len()..].trim_start();
                while let Some(number) = read_fig_number(rest) {
                    let key = format!("{kind} {number}");
                    let key = if !labels.contains(&key)
                        && number.ends_with(|c: char| c.is_ascii_lowercase())
                    {
                        format!("{kind} {}", &number[..number.len() - 1])
                    } else {
                        key
                    };
                    if kind == "Figure" && super::external_figure_reference(&rest[number.len()..]) {
                        break;
                    }
                    mentions.push((line.len() - rest.len(), key));
                    if !prefix.ends_with("s ") {
                        break;
                    }
                    let tail = &rest[number.len()..];
                    let Some(next) = tail
                        .strip_prefix(", ")
                        .or_else(|| tail.strip_prefix(" and "))
                    else {
                        break;
                    };
                    rest = next.trim_start_matches("and ");
                }
            }
        }
        if mentions.is_empty() {
            continue;
        }
        let mut end = i;
        while end + 1 < lines.len() && plain[end + 1] && prose(&lines[end + 1]) {
            end += 1;
        }
        let end = continuation_end(lines, &plain, end);
        mentions.sort();
        for (_, key) in mentions {
            if let Some(range) = targets.remove(&key) {
                stats.matched += 1;
                if grouped && key.starts_with("Figure ") {
                    continue;
                }
                remove.extend(range.clone());
                insert.entry(end).or_default().push(range);
            }
        }
    }
    // An uncited float stays local, but must not split a lead-in or display equation from its continuation.
    for (key, range) in targets {
        let settled = grouped && key.starts_with("Figure ");
        stats.unmatched.push(key);
        if settled {
            continue;
        }
        let Some(prev) = (0..range.start).rev().find(|&i| !lines[i].is_empty()) else {
            continue;
        };
        if !plain[prev] {
            continue;
        }
        let move_after = if prose(&lines[prev]) {
            let end = continuation_end(lines, &plain, prev);
            (end >= range.end).then_some(end)
        } else if lines[prev].trim_end().ends_with("$$") {
            let after = after_callouts(lines, prev);
            (after >= range.end
                && after < lines.len()
                && plain[after]
                && prose(&lines[after])
                && starts_lower_prose(&lines[after]))
            .then(|| continuation_end(lines, &plain, after))
        } else {
            None
        };
        if let Some(end) = move_after {
            remove.extend(range.clone());
            insert.entry(end).or_default().push(range);
        }
    }
    if insert.is_empty() {
        return stats;
    }
    let mut out = Vec::with_capacity(lines.len());
    for (i, line) in lines.iter().enumerate() {
        if !remove.contains(&i) {
            out.push(line.clone());
        }
        if let Some(group) = insert.get(&i) {
            let mut prev = i;
            for r in group {
                if next_content(lines, prev + 1) != r.start {
                    stats.moved += 1;
                }
                out.push(String::new());
                out.extend_from_slice(&lines[r.clone()]);
                prev = r.end - 1;
            }
            if lines.get(i + 1).is_some_and(|l| !l.is_empty()) {
                out.push(String::new());
            }
        }
    }
    *lines = out;
    stats
}

// Some OCR exports represent a figure as a table or a delimited facsimile.
// Keep the transcription with its original caption when no image was emitted.
pub(super) fn transcribed_figures(lines: &mut Vec<String>) -> usize {
    let plain = unfenced(lines);
    let mut count = 0;
    for i in (0..lines.len()).rev() {
        if !plain[i] {
            continue;
        }
        let Some((title, caption)) = lines[i]
            .strip_prefix("**Figure ")
            .and_then(|s| s.split_once(":**"))
        else {
            continue;
        };
        if read_fig_number(title) != Some(title) || caption.trim().is_empty() {
            continue;
        }
        let j = next_content(lines, i + 1);
        let (start, end, body) = if lines.get(j).is_some_and(|s| is_table_row(s))
            && lines
                .get(j + 1)
                .is_some_and(|s| is_table_row(s) && s.contains("---"))
        {
            let mut end = j + 2;
            while lines.get(end).is_some_and(|s| is_table_row(s)) {
                end += 1;
            }
            (i, end, j..end)
        } else if let Some(heading) = (i.saturating_sub(12)..i)
            .rev()
            .find(|&k| lines[k].starts_with("# **") && !lines[k].ends_with("**"))
            && let Some(second) = (0..heading).rev().find(|&k| !lines[k].is_empty())
            && lines[second] == "---"
            && let Some(first) = (second.saturating_sub(5)..second)
                .rev()
                .find(|&k| lines[k] == "---")
            && (first..i).all(|k| plain[k] && !lines[k].contains("!["))
            && lines[heading + 1..i].iter().any(|l| l.ends_with("**"))
        {
            (first, i + 1, first + 1..i)
        } else {
            continue;
        };
        let mut callout = vec![
            format!("> [!figure] Figure {title}"),
            format!("> [Paste Figure {title} here]"),
            ">".into(),
        ];
        for k in body {
            if lines[k] == "---" || lines[k].is_empty() {
                continue;
            }
            callout.push(format!("> {}", lines[k].trim_start_matches("# ")));
        }
        callout.push(">".into());
        callout.push(format!("> {}", caption.trim()));
        lines.splice(start..end, callout);
        count += 1;
    }
    count
}

// A chapter opener can be an image, with only the number or title transcribed.
// Require the PDF page and the first numbered subsection to agree.
pub(super) fn chapter_openers(
    lines: &mut Vec<String>,
    outline: &[crate::pdf_kit::PdfOutlineEntry],
) -> usize {
    let plain = unfenced(lines);
    let mut edits = Vec::new();
    'entry: for entry in outline.iter().filter(|e| e.level == 1) {
        let Some((id, title)) = entry.text.split_once(' ') else {
            continue;
        };
        let Some(page) = entry.page else { continue };
        if id.parse::<u32>().is_err() || title.is_empty() {
            continue;
        }
        let first = format!("{id}.1 ");
        let Some(section) = lines.iter().enumerate().find_map(|(i, l)| {
            (plain[i] && parse_atx_heading(l).is_some_and(|(_, t)| t.starts_with(&first)))
                .then_some(i)
        }) else {
            continue;
        };
        let Some(image) = (section.saturating_sub(80)..section)
            .find(|&i| plain[i] && super::parse_aster_image_page(&lines[i]) == Some(page))
        else {
            continue;
        };
        let range = image.saturating_sub(5)..section.min(image + 6);
        let mut parts = Vec::new();
        for i in range {
            if !plain[i] {
                continue;
            }
            if let Some((_, heading)) = parse_atx_heading(&lines[i]) {
                if heading == id || heading == title {
                    parts.push(i);
                } else if super::normalize_heading_key(heading)
                    == super::normalize_heading_key(title)
                {
                    continue 'entry;
                }
            }
        }
        let start = parts.first().copied().unwrap_or(image).min(image);
        let stop = parts.last().copied().unwrap_or(image).max(image);
        if (start..=stop).any(|i| i != image && !parts.contains(&i) && !lines[i].trim().is_empty())
        {
            continue;
        }
        edits.push((start, parts, format!("# {id}. {title}")));
    }
    let count = edits.len();
    edits.sort_by_key(|e| e.0);
    for (at, parts, heading) in edits.into_iter().rev() {
        for i in parts {
            lines[i].clear();
        }
        lines.splice(at..at, [heading, String::new()]);
    }
    count
}

pub(super) fn join_chapters(
    lines: &mut [String],
    outline: &[crate::pdf_kit::PdfOutlineEntry],
) -> usize {
    let plain = unfenced(lines);
    let mut count = 0;
    for i in 0..lines.len() {
        let Some((level @ 1..=2, number)) = parse_atx_heading(&lines[i]) else {
            continue;
        };
        let appendix = number
            .strip_prefix("Appendix ")
            .filter(|id| id.len() == 1 && id.starts_with(char::is_uppercase));
        let explicit = number.to_ascii_lowercase().starts_with("chapter ") || appendix.is_some();
        let id = appendix
            .unwrap_or_else(|| if explicit { number[8..].trim() } else { number })
            .trim_end_matches('.');
        if !plain[i] || appendix.is_none() && id.parse::<u16>().is_err() {
            continue;
        }
        let j = next_content(lines, i + 1);
        if j >= lines.len() || !plain[j] {
            continue;
        }
        let Some((title_level @ 1..=2, title)) = parse_atx_heading(&lines[j]) else {
            continue;
        };
        if !title
            .trim_start_matches(['*', '_'])
            .starts_with(char::is_uppercase)
            || title.starts_with("Chapter ")
        {
            continue;
        }
        if explicit {
            let key = super::normalize_heading_key(title);
            let matches = outline
                .iter()
                .filter(|e| e.level <= 2 && super::normalize_heading_key(&e.text) == key);
            // A chapter and an earlier subsection can share their title.
            let candidates: Vec<_> = matches.collect();
            let mut matches = candidates
                .iter()
                .copied()
                .filter(|e| candidates.len() == 1 || title_level == 1 && e.level == 1);
            let Some(entry) = matches.next() else {
                continue;
            };
            if matches.next().is_some() {
                continue;
            }
            let kind = if appendix.is_some() {
                "Appendix"
            } else {
                "Chapter"
            };
            lines[i] = format!(
                "{} {kind} {id} — {title}",
                "#".repeat(entry.level.clamp(1, 2))
            );
        } else if level == 1 {
            lines[i] = format!("# {id}. {title}");
        } else {
            continue;
        }
        lines[j].clear();
        count += 1;
    }
    count
}

pub(super) fn expand_groups(lines: &mut [String], preserve_figure_links: bool) -> usize {
    if !lines
        .iter()
        .any(|s| s.contains("Figures ") || s.contains("Tables "))
    {
        return 0;
    }
    let text = lines.join("\n");
    let mask = footnotes::prose(&text);
    let mut count = 0;
    for (line, visible) in lines.iter_mut().zip(mask.lines()) {
        let mut edits = Vec::new();
        for name in ["Figure", "Table"] {
            if preserve_figure_links && name == "Figure" {
                continue;
            }
            let prefix = format!("{name}s ");
            for (at, _) in visible.match_indices(&prefix) {
                if visible[..at].ends_with(char::is_alphanumeric) {
                    continue;
                }
                let mut tail = &visible[at + prefix.len()..];
                let Some(first) = read_fig_number(tail) else {
                    continue;
                };
                let numbered = |s: &str| s.split('.').all(|n| n.parse::<u32>().is_ok());
                if !numbered(first) {
                    continue;
                }
                let mut ids = Vec::new();
                tail = &tail[first.len()..];
                loop {
                    for panel in [" (left)", " (right)", " (center)", " (middle)"] {
                        if let Some(t) = tail.strip_prefix(panel) {
                            tail = t;
                            break;
                        }
                    }
                    let Some(rest) = [", and ", ", or ", ", ", " and ", " or "]
                        .iter()
                        .find_map(|s| tail.strip_prefix(s))
                    else {
                        break;
                    };
                    let Some(id) = read_fig_number(rest) else {
                        break;
                    };
                    if !numbered(id)
                        || id.matches('.').count() != first.matches('.').count()
                        || !first.contains('.') && id.len() >= 4
                    {
                        break;
                    }
                    ids.push(visible.len() - rest.len());
                    tail = &rest[id.len()..];
                }
                if !ids.is_empty() {
                    count += 1;
                    edits.push((at + name.len()..at + name.len() + 1, String::new()));
                    edits.extend(ids.into_iter().map(|i| (i..i, format!("{name} "))));
                }
            }
        }
        edits.sort_by_key(|e| e.0.start);
        for (span, value) in edits.into_iter().rev() {
            line.replace_range(span, &value)
        }
    }
    count
}

pub(super) fn split_across_figure(lines: &mut [String], pdf: &str) -> usize {
    let plain = unfenced(lines);
    let mut count = 0;
    for i in 0..lines.len() {
        if !plain[i] || !lines[i].ends_with('-') || !prose(&lines[i]) {
            continue;
        }
        let Some(fragment) = lines[i]
            .trim_end_matches('-')
            .split_whitespace()
            .next_back()
        else {
            continue;
        };
        if !fragment.chars().all(char::is_lowercase) {
            continue;
        }
        let j = next_content(lines, i + 1);
        let Some(term) = lines.get(j) else { continue };
        if term.len() > 60
            || !term.chars().all(|c| c.is_alphabetic() || c == ' ')
            || !lines[i].contains(term.as_str())
        {
            continue;
        }
        let after = after_callouts(lines, j);
        if after == next_content(lines, j + 1) || after >= lines.len() || !plain[after] {
            continue;
        }
        let Some(tail) = lines[after].get(..32) else {
            continue;
        };
        let Some(suffix) = tail.split_whitespace().next() else {
            continue;
        };
        if !suffix.chars().all(char::is_lowercase)
            || !pdf.split(&format!(" {fragment}-\n")).skip(1).any(|rest| {
                rest.lines()
                    .take(100)
                    .any(|s| s.trim_start().starts_with(tail))
            })
        {
            continue;
        }
        let margin = format!("*{term}*");
        let mut paragraph = std::mem::replace(&mut lines[i], margin);
        paragraph.pop();
        paragraph.push_str(&lines[after]);
        lines[after].clear();
        lines[j] = paragraph;
        count += 1;
    }
    count
}

pub(super) fn numbered_key(title: &str) -> Option<String> {
    let title = title.trim_start_matches(['*', '_', '`']);
    let (id, _) = title.split_once(char::is_whitespace)?;
    let id = id.trim_end_matches(['.', ':', '*', '_', '`']);
    if !id.split('.').all(|n| n.parse::<u32>().is_ok()) {
        return None;
    }
    Some(format!("{id} {}", super::normalize_heading_key(title)))
}

pub(super) fn outline_keys(title: &str) -> Vec<String> {
    let mut keys = vec![super::normalize_heading_key(title)];
    if title.contains('$') {
        static MATH: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new(r"\$[^$]+\$").unwrap());
        let plain = title
            .replace(r"\mathcal", "")
            .replace(r"\mathbf", "")
            .replace(r"\mathrm", "");
        keys.push(super::normalize_heading_key(&plain));
        let stem = super::normalize_heading_key(&MATH.replace_all(title, ""));
        if stem.split_whitespace().count() >= 3 {
            keys.push(stem);
        }
    }
    keys
}

pub(super) fn repair_hierarchy(
    lines: &mut [String],
    outline: &[crate::pdf_kit::PdfOutlineEntry],
) -> usize {
    let plain = unfenced(lines);
    let mut last = 0;
    let mut section = 0;
    let mut changes = 0;
    let mut question = None;
    let mut levels = BTreeMap::new();
    let mut titles = BTreeMap::<String, BTreeSet<usize>>::new();
    for item in outline {
        titles
            .entry(super::normalize_heading_key(&item.text))
            .or_default()
            .insert(item.level.clamp(1, 6));
        if let Some(key) = numbered_key(&item.text) {
            let depth = item.level.clamp(1, 6);
            levels
                .entry(key)
                .and_modify(|v| {
                    if *v != Some(depth) {
                        *v = None
                    }
                })
                .or_insert(Some(depth));
        }
    }
    let mut chapter = None;
    let mut parents = BTreeMap::<String, usize>::new();
    for (i, raw) in lines.iter_mut().enumerate() {
        if !plain[i] {
            continue;
        }
        let parsed = parse_atx_heading(raw);
        let title = parsed.map_or(raw.as_str(), |(_, t)| t);
        if let Some((num, body)) = title.split_once(". ")
            && let Ok(n) = num.parse::<usize>()
            && body.starts_with('*')
            && body.trim_end_matches('*').ends_with('?')
        {
            if parsed.is_some() && question == Some(n) {
                *raw = title.to_owned();
                changes += 1;
            }
            question = n.checked_add(1);
            continue;
        }
        let Some((level, title)) = parsed else {
            continue;
        };
        question = None;
        if title == "---" {
            *raw = "---".to_owned();
            changes += 1;
            continue;
        }
        let key = numbered_key(title);
        let name = title.trim_matches('*');
        let margin = name.split_once(' ').is_some_and(|(kind, id)| {
            matches!(kind, "Problem" | "Exercise" | "Notebook")
                && id.contains('.')
                && id.split('.').all(|n| n.parse::<u32>().is_ok())
        });
        let child = key
            .as_deref()
            .and_then(|k| k.split_once(' '))
            .and_then(|(id, _)| {
                let (prefix, _) = id.rsplit_once('.')?;
                parents.get(prefix).map(|depth| (depth + 1).min(6))
            });
        if level <= 2 && title.to_ascii_lowercase().starts_with("chapter ") {
            parents.clear();
            chapter = footnotes::chapter(title).map(|n| (n, level));
        } else if level == 1 && key.is_none() && !margin && !name.starts_with("Algorithm ") {
            parents.clear();
            chapter = None;
        }
        let matched = key
            .as_ref()
            .and_then(|k| levels.get(k))
            .copied()
            .flatten()
            .or_else(|| {
                let (n, base) = chapter?;
                let (id, _) = key.as_ref()?.split_once(' ')?;
                let (parent, _) = id.split_once('.')?;
                if parent.parse::<u32>().ok()? != n {
                    return None;
                }
                let expected = (base + id.matches('.').count()).min(6);
                outline_keys(title)
                    .iter()
                    .any(|k| titles.get(k).is_some_and(|v| v.contains(&expected)))
                    .then_some(expected)
            });
        let inferred = title
            .trim_matches('*')
            .split_once(char::is_whitespace)
            .and_then(|(id, _)| {
                let (letter, suffix) = id.split_once('.')?;
                if letter.len() != 1
                    || !letter.starts_with(char::is_uppercase)
                    || !suffix.split('.').all(|s| s.parse::<u32>().is_ok())
                {
                    return None;
                }
                let depth = (id.matches('.').count() + 1).min(6);
                titles
                    .get(&super::normalize_heading_key(title))
                    .filter(|v| v.contains(&depth))
                    .map(|_| depth)
            });
        let matched = matched.or(inferred).or(child);
        let mut depth = matched.unwrap_or(level);
        if matched.is_some() {
            if let Some((id, _)) = key.as_deref().and_then(|s| s.split_once(' ')) {
                parents.insert(id.to_owned(), depth);
            }
            section = depth;
        } else if (margin && section >= 2 && depth == 1)
            || (section > 0
                && (name.starts_with("Algorithm ")
                    || name.starts_with("The ") && name.ends_with(" Algorithm")))
            || (depth <= 2
                && section >= 2
                && key.is_none()
                && outline.iter().any(|e| {
                    e.level == 1
                        && numbered_key(&e.text).is_some()
                        && super::normalize_heading_key(&e.text)
                            == super::normalize_heading_key(title)
                }))
        {
            depth = (section + 1).min(6);
        } else if last > 0 && depth > last + 1 && key.is_none() {
            depth = last + 1;
        }
        if depth == 1 {
            section = 1
        }
        if depth != level {
            *raw = format!("{} {title}", "#".repeat(depth));
            changes += 1;
        }
        last = depth;
    }
    changes
}

// A spurious section component can turn a two-part table number into
// three parts. Require a unique nearby caption and corroborating prose.
pub(super) fn table_references(lines: &mut [String]) -> Vec<(String, String)> {
    let plain = unfenced(lines);
    let mut tables = BTreeMap::<String, Vec<usize>>::new();
    for (i, line) in lines.iter().enumerate() {
        if plain[i]
            && let Some(key) = label(line)
            && let Some(id) = key.strip_prefix("Table ")
        {
            tables.entry(id.to_owned()).or_default().push(i);
        }
    }
    if tables.is_empty() || tables.keys().any(|id| id.matches('.').count() != 1) {
        return Vec::new();
    }
    let mut edits = Vec::new();
    let mask = footnotes::prose(&lines.join("\n"));
    for (i, line) in mask.lines().enumerate() {
        if !plain[i] || !prose(&lines[i]) {
            continue;
        }
        for (at, _) in line.match_indices("Table ") {
            let pos = at + 6;
            let Some(id) = read_fig_number(&line[pos..]) else {
                continue;
            };
            let parts = id.split('.').collect::<Vec<_>>();
            if parts.len() != 3
                || !parts.iter().all(|s| s.parse::<u32>().is_ok())
                || line[..at].ends_with(char::is_alphanumeric)
            {
                continue;
            }
            let section = lines[..i]
                .iter()
                .rev()
                .find_map(|s| parse_atx_heading(s).and_then(|(_, t)| t.split_whitespace().next()));
            if section != Some(id) {
                continue;
            }
            let target = format!("{}.{}", parts[0], parts[2]);
            let Some([j]) = tables.get(&target).map(Vec::as_slice) else {
                continue;
            };
            if *j <= i
                || *j - i > 20
                || lines[i + 1..*j].iter().any(|s| {
                    s.starts_with('#')
                        || s.starts_with("> [!table]")
                        || (!s.trim().is_empty() && !s.starts_with('>'))
                })
            {
                continue;
            }
            let Some(caption) = lines.get(j + 1).and_then(|s| s.strip_prefix('>')) else {
                continue;
            };
            let terms = |s: &str| {
                s.split(|c: char| !c.is_alphabetic())
                    .map(|w| w.to_lowercase().trim_end_matches('s').to_owned())
                    .filter(|w| {
                        w.len() >= 5
                            && !matches!(
                                w.as_str(),
                                "table"
                                    | "figure"
                                    | "shown"
                                    | "given"
                                    | "these"
                                    | "other"
                                    | "result"
                                    | "displayed"
                            )
                    })
                    .collect::<BTreeSet<_>>()
            };
            let sentence = line[..at].rsplit(". ").next().unwrap_or("");
            let words = terms(caption);
            if words.is_disjoint(&terms(sentence)) || words.intersection(&terms(line)).count() < 2 {
                continue;
            }
            edits.push((i, pos, id.to_owned(), target));
        }
    }
    for (i, pos, id, target) in edits.iter().rev() {
        lines[*i].replace_range(*pos..*pos + id.len(), target);
    }
    edits.into_iter().map(|(_, _, a, b)| (a, b)).collect()
}

#[test]
fn multiline_caption_does_not_shift_fence_positions() {
    let rows = [
        "caption\n\nreproduced caption",
        "```python",
        "# literal",
        "```",
        "# Chapter",
    ]
    .map(String::from);
    assert_eq!(unfenced(&rows), [true, false, false, false, true]);
}
