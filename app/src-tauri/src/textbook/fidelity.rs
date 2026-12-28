use super::markdown::{caption, is_standalone_local_image, iter_unfenced_lines, read_fig_number};
use super::{find_latex_command_args, truncate_snippet};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn warning(line: usize, issue: &str, text: &str) -> Value {
    json!({"line":line, "issue":issue, "snippet":truncate_snippet(text,120)})
}

const GREEK_GLYPHS: &[(&str, &str)] = &[
    ("alpha", "α"),
    ("beta", "β"),
    ("gamma", "γ"),
    ("delta", "δ"),
    ("epsilon", "ϵε\u{000f}"),
    ("varepsilon", "εϵ\u{000f}"),
    ("zeta", "ζ"),
    ("eta", "η"),
    ("theta", "θϑ"),
    ("vartheta", "ϑθ"),
    ("iota", "ι"),
    ("kappa", "κ"),
    ("lambda", "λ"),
    ("mu", "μµ"),
    ("nu", "ν"),
    ("xi", "ξ"),
    ("pi", "πϖ"),
    ("varpi", "ϖπ"),
    ("rho", "ρϱ"),
    ("varrho", "ϱρ"),
    ("sigma", "σς"),
    ("varsigma", "ςσ"),
    ("tau", "τ"),
    ("upsilon", "υ"),
    ("phi", "ϕφ"),
    ("varphi", "φϕ"),
    ("chi", "χ"),
    ("psi", "ψ"),
    ("omega", "ω"),
    ("Gamma", "Γ"),
    ("Delta", "Δ∆"),
    ("Theta", "Θ"),
    ("Lambda", "Λ"),
    ("Xi", "Ξ"),
    ("Pi", "Π"),
    ("Sigma", "Σ∑"),
    ("Phi", "Φ"),
    ("Psi", "Ψ"),
    ("Omega", "ΩΩ"),
];

fn strip_brace_command(expr: &str, cmd: &str) -> String {
    let mut out = String::with_capacity(expr.len());
    let mut rest = expr;
    while let Some(pos) = rest.find(cmd) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + cmd.len()..];
        let mut depth = 1usize;
        let mut end = after.len();
        for (idx, ch) in after.char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = idx + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn greek_commands(expr: &str) -> Vec<(&'static str, &'static str)> {
    let mut clean = strip_brace_command(expr, "\\text{");
    clean = strip_brace_command(&clean, "\\mathrm{");
    clean = strip_brace_command(&clean, "\\tag{");
    clean = strip_brace_command(&clean, "\\label{");
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    let bytes = clean.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_alphabetic() {
                end += 1;
            }
            if end > start {
                let name = &clean[start..end];
                if let Some(&(cmd, glyphs)) = GREEK_GLYPHS.iter().find(|&&(k, _)| k == name)
                    && seen.insert(cmd)
                {
                    found.push((cmd, glyphs));
                }
            }
            i = end.max(i + 1);
        } else {
            i += 1;
        }
    }
    found
}

fn collect_display_blocks(text: &str) -> Vec<(usize, usize, String)> {
    let mut blocks = Vec::new();
    let mut in_display = false;
    let mut start_line = 0usize;
    let mut buf = String::new();
    for (line, raw) in iter_unfenced_lines(text) {
        let mut rest = raw;
        while let Some(pos) = rest.find("$$") {
            if !in_display {
                in_display = true;
                start_line = line;
                buf.clear();
                rest = &rest[pos + 2..];
            } else {
                buf.push_str(&rest[..pos]);
                blocks.push((start_line, line, std::mem::take(&mut buf)));
                in_display = false;
                rest = &rest[pos + 2..];
            }
        }
        if in_display {
            if !buf.is_empty() {
                buf.push('\n');
            }
            buf.push_str(rest);
        }
    }
    blocks
}

fn leading_lhs_head(body: &str) -> &str {
    let s = body.trim().trim_start_matches(r"\begin{aligned}").trim();
    let end = s.find(['(', '[', '=']).unwrap_or(0);
    s[..end].trim()
}

fn compact_math_for_subscripts(body: &str) -> String {
    let mut s = body
        .replace("\\mathbf{", "{")
        .replace("\\boldsymbol{", "{")
        .replace("\\mathrm{", "{")
        .replace('−', "-");
    s.retain(|c| !c.is_whitespace());
    // Unwrap single-letter font braces like {z}_{t-1} -> z_{t-1}
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{'
            && i + 2 < bytes.len()
            && bytes[i + 1].is_ascii_alphabetic()
            && bytes[i + 2] == b'}'
        {
            out.push(bytes[i + 1] as char);
            i += 3;
        } else {
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn pdf_compound_subscripts(window: &str) -> Vec<(char, char, char)> {
    let chars: Vec<char> = window.chars().collect();
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for i in 0..chars.len().saturating_sub(5) {
        let letter = chars[i];
        let idx1 = chars[i + 1];
        let comma = chars[i + 2];
        let idx2 = chars[i + 3];
        let minus = chars[i + 4];
        let digit = chars[i + 5];
        let prev_alpha = i > 0 && chars[i - 1].is_ascii_alphabetic();
        if !prev_alpha
            && letter.is_ascii_alphabetic()
            && idx1.is_ascii_lowercase()
            && comma == ','
            && idx2 == idx1
            && matches!(minus, '-' | '−')
            && digit.is_ascii_digit()
            && seen.insert((letter, idx1, digit))
        {
            out.push((letter, idx1, digit));
        }
    }
    out
}

fn pdf_window_around<'a>(page: &'a str, needle: &str) -> &'a str {
    let Some(pos) = page.find(needle) else {
        return page;
    };
    let mut lo = pos.saturating_sub(400);
    while lo > 0 && !page.is_char_boundary(lo) {
        lo -= 1;
    }
    let mut hi = (pos + needle.len() + 1400).min(page.len());
    while hi < page.len() && !page.is_char_boundary(hi) {
        hi += 1;
    }
    &page[lo..hi]
}

fn split_dotted_tag(tag: &str) -> Option<(String, u32)> {
    let (prefix, num_str) = tag.split_once('.')?;
    let valid_prefix = !prefix.is_empty()
        && (prefix.chars().all(|c| c.is_ascii_digit())
            || (prefix.len() == 1 && prefix.starts_with(|c: char| c.is_ascii_uppercase())));
    if !valid_prefix {
        return None;
    }
    let num = num_str.parse::<u32>().ok()?;
    Some((prefix.to_owned(), num))
}

fn check_equations_against_pdf(
    text: &str,
    inside: &impl Fn(usize) -> bool,
    source: Option<&super::notation::Source>,
    result: &mut Vec<Value>,
) {
    let raw_lines: Vec<&str> = text.lines().collect();
    let blocks = collect_display_blocks(text);
    let pages: Vec<&str> = source
        .map(|s| s.layout())
        .filter(|l| !l.is_empty())
        .map(|l| l.split('\x0c').collect())
        .unwrap_or_default();

    let mut by_prefix: BTreeMap<String, Vec<(u32, usize, String)>> = BTreeMap::new();
    let mut unconverted_nums: BTreeSet<String> = BTreeSet::new();
    let mut last_page = 0usize;

    let tags_by_block: Vec<Vec<String>> = blocks
        .iter()
        .map(|(_, _, body)| find_latex_command_args(body, "\\tag"))
        .collect();
    for idx in 0..blocks.len().saturating_sub(1) {
        let (_, end_a, body_a) = &blocks[idx];
        let (start_b, _, body_b) = &blocks[idx + 1];
        if !inside(*start_b) || *start_b <= *end_a {
            continue;
        }
        let only_blanks = raw_lines[*end_a..start_b.saturating_sub(1)]
            .iter()
            .all(|l| l.trim().is_empty());
        if !only_blanks {
            continue;
        }
        let Some(tag_a) = tags_by_block[idx].first() else {
            continue;
        };
        if !tags_by_block[idx + 1].is_empty()
            || super::extract_unconverted_tag_number(body_b).is_some()
        {
            continue;
        }
        let head_a = leading_lhs_head(body_a);
        let head_b = leading_lhs_head(body_b);
        let same_lhs = !head_a.is_empty() && head_a == head_b;
        if same_lhs || body_b.contains(r"\forall") {
            result.push(warning(
                *start_b,
                &format!("verify possible split display equation continuing ({tag_a})"),
                body_b,
            ));
        }
    }

    for ((line, _, body), tags) in blocks.iter().zip(tags_by_block.iter()) {
        let Some(tag) = tags.first() else {
            if let Some((_, _, raw_num)) = super::extract_unconverted_tag_number(body) {
                unconverted_nums.insert(raw_num);
            }
            continue;
        };
        if let Some((prefix, num)) = split_dotted_tag(tag) {
            by_prefix
                .entry(prefix)
                .or_default()
                .push((num, *line, body.clone()));
        }
        if pages.is_empty() || !inside(*line) {
            continue;
        }
        let needle = format!("({tag})");
        let page_idx = pages[last_page.saturating_sub(2)..]
            .iter()
            .position(|p| p.contains(&needle))
            .map(|rel| last_page.saturating_sub(2) + rel)
            .or_else(|| pages.iter().position(|p| p.contains(&needle)));
        let Some(p_idx) = page_idx else {
            continue;
        };
        last_page = p_idx;
        let lo = p_idx.saturating_sub(1);
        let hi = (p_idx + 1).min(pages.len() - 1);
        let missing: Vec<&str> = greek_commands(body)
            .into_iter()
            .filter(|&(cmd, glyphs)| {
                !(cmd == "Sigma" && body.contains("\\sum"))
                    && !(cmd == "Pi" && body.contains("\\prod"))
                    && !(lo..=hi).any(|k| glyphs.chars().any(|g| pages[k].contains(g)))
            })
            .map(|(cmd, _)| cmd)
            .collect();
        if !missing.is_empty() {
            let joined = missing.join(", ");
            result.push(json!({
                "line": line,
                "page": p_idx + 1,
                "issue": format!("verify Greek symbol(s) \\{joined} not found on PDF page {}", p_idx + 1),
                "snippet": truncate_snippet(body, 120),
            }));
        }
        let win = pdf_window_around(pages[p_idx], &needle);
        let compact_body = compact_math_for_subscripts(body);
        for (letter, idx_ch, digit) in pdf_compound_subscripts(win) {
            let full = format!("{idx_ch},{idx_ch}-{digit}");
            let truncated = format!("{letter}_{{{idx_ch}-{digit}}}");
            if compact_body.contains(&truncated) && !compact_body.contains(&full) {
                result.push(json!({
                    "line": line,
                    "page": p_idx + 1,
                    "issue": format!("verify subscript on PDF page {}: PDF has {letter}_{{{idx_ch},{idx_ch}-{digit}}} vs {truncated}", p_idx + 1),
                    "snippet": truncate_snippet(body, 120),
                }));
            }
        }
    }

    for (prefix, mut items) in by_prefix {
        if items.len() < 3 {
            continue;
        }
        items.sort_by_key(|(n, _, _)| *n);
        let present: BTreeSet<u32> = items.iter().map(|(n, _, _)| *n).collect();
        let max_num = *present.iter().next_back().unwrap_or(&0);
        for missing in 1..max_num {
            let key = format!("{prefix}.{missing}");
            if present.contains(&missing) || unconverted_nums.contains(&key) {
                continue;
            }
            let next_idx = items.partition_point(|(n, _, _)| *n <= missing);
            if let Some((next_num, next_line, body)) = items.get(next_idx)
                && inside(*next_line)
            {
                result.push(warning(
                    *next_line,
                    &format!("check missing equation number {key} before ({prefix}.{next_num})"),
                    body,
                ));
            }
        }
    }
}

pub(super) fn math(
    text: &str,
    inside: &impl Fn(usize) -> bool,
    source: Option<&super::notation::Source>,
) -> Vec<Value> {
    let mut result = Vec::new();
    let mut display = "";
    for (line, raw) in iter_unfenced_lines(text) {
        let s = raw.trim_start_matches('>').trim();
        if s.starts_with('#') {
            display = "";
        }
        if s.starts_with("$$") {
            display = s;
            continue;
        }
        if !inside(line) || s.is_empty() || s.starts_with("![") {
            continue;
        }
        let lower = s.to_ascii_lowercase();
        let issue = if lower.starts_with("diagram description:") && s.contains('$') {
            "verify diagram description and dimensions against source"
        } else if display.matches(r"\boxed{").count() > 1 && s.contains('$') && !s.contains(r"\to")
        {
            "verify mapping between boxed terms and labels"
        } else if !raw.starts_with('>')
            && !lower.contains(" in figure ")
            && lower
                .split(|c: char| !c.is_ascii_alphabetic())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .windows(2)
                .any(|pair| {
                    matches!(
                        pair,
                        [
                            "red" | "green" | "blue" | "orange" | "purple",
                            "term" | "part" | "factor" | "summand" | "matrix" | "arrow"
                        ]
                    )
                })
            && !display.contains("color{")
            && !s.contains("color{")
            && !s.contains("color:")
        {
            "verify color-dependent explanation against source"
        } else {
            ""
        };
        if !issue.is_empty() {
            result.push(warning(line, issue, s));
        }
        display = "";
    }
    check_equations_against_pdf(text, inside, source, &mut result);
    result
}

pub(super) fn captions(lines: &[(usize, &str)], inside: &impl Fn(usize) -> bool) -> Vec<Value> {
    let mut result = Vec::new();
    for (i, &(line, raw)) in lines.iter().enumerate() {
        if !raw.starts_with("> [!figure]") && !raw.starts_with("> [!table]") {
            if inside(line)
                && let Some((_, body)) = caption(raw.trim(), "Figure")
                && ["a)", "b)"].iter().all(|panel| {
                    body.split_whitespace()
                        .any(|word| word.trim_start_matches('(').eq_ignore_ascii_case(panel))
                })
            {
                let adjacent = [
                    lines[..i]
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, (_, s))| !s.trim().is_empty()),
                    lines
                        .iter()
                        .enumerate()
                        .skip(i + 1)
                        .find(|(_, (_, s))| !s.trim().is_empty()),
                ];
                let has_content = adjacent.into_iter().flatten().any(|(j, &(n, text))| {
                    let s = text.trim_start_matches('>').trim();
                    // A gap in the unfenced rows may contain a listing.
                    n.abs_diff(line) > i.abs_diff(j)
                        || ["![", "![[", "<img", "<table", "</table", "|", "[Paste "]
                            .iter()
                            .any(|prefix| s.starts_with(prefix))
                });
                if !has_content {
                    result.push(warning(
                        line,
                        "verify multi-panel caption without nearby graphic",
                        raw,
                    ));
                }
            }
            continue;
        }
        let mut found = false;
        let mut image_only = false;
        for &(n, body) in &lines[i + 1..] {
            if !body.starts_with('>') || body.starts_with("> [!") {
                break;
            }
            let s = body[1..].trim();
            if is_standalone_local_image(s) {
                image_only = raw.trim_end() == "> [!figure]";
                continue;
            }
            if s.is_empty()
                || s.starts_with('|')
                || s.starts_with("[Paste ")
                || s.starts_with("**Reproduced caption**")
            {
                continue;
            }
            found = true;
            if inside(n)
                && ["**Figure ", "**Table "].iter().any(|prefix| {
                    s.split_once(prefix).is_some_and(|(_, r)| {
                        read_fig_number(r).is_some_and(|num| r[num.len()..].starts_with(":**"))
                    })
                })
            {
                result.push(warning(n, "nested caption label in caption body", s));
            }
        }
        if !found && !image_only && inside(line) {
            result.push(warning(line, "missing caption body", raw));
        }
    }
    result
}
