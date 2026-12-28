use dom_query::{Document, NodeRef};

pub(super) fn opening(s: &str) -> bool {
    s.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("<table"))
        && s[6..].starts_with(|c: char| c == '>' || c.is_whitespace())
}

fn inline(node: &NodeRef<'_>, depth: usize) -> Option<String> {
    if depth > 64 {
        return None;
    }
    if node.is_text() {
        let raw = node.text();
        let parts: Vec<_> = raw.split('$').collect();
        let paired = parts.len() % 2 == 1 && !raw.contains(r"\$");
        return Some(
            parts
                .iter()
                .enumerate()
                .map(|(i, part)| {
                    if paired && i % 2 == 1 {
                        part.replace(r"\|", r"\Vert ")
                            .replace('|', r"\vert ")
                            .replace('<', r"\lt ")
                    } else {
                        part.replace('|', "&#124;").replace('<', "&lt;")
                    }
                })
                .collect::<Vec<_>>()
                .join("$"),
        );
    }
    let name = node.node_name().unwrap_or_default();
    if name.as_ref() == "code" {
        // Escapes are printed as they stand inside a code span; only a cell's bar needs one.
        return Some(format!("`{}`", node.text().replace('|', r"\|")));
    }
    let mut text = String::new();
    for child in node.children() {
        text.push_str(&inline(&child, depth + 1)?);
    }
    Some(match name.as_ref() {
        "br" => " ".into(),
        "strong" | "b" => format!("**{text}**"),
        "em" | "i" => format!("*{text}*"),
        "p" => format!("{text} "),
        "a" if node.attr("href").is_some() => format!("[{text}]({})", node.attr("href")?),
        "sup" | "sub" => format!("<{name}>{text}</{name}>"),
        "img" | "svg" | "table" | "math" => return None,
        _ => text,
    })
}

fn cell_text(node: &NodeRef<'_>) -> Option<String> {
    Some(
        inline(node, 0)?
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
    )
}

fn span(cell: &NodeRef<'_>, name: &str) -> Option<usize> {
    let n = cell.attr_or(name, "1").parse::<usize>().ok()?;
    (1..=1024).contains(&n).then_some(n)
}

fn render(html: &str) -> Option<(Vec<String>, bool)> {
    let doc = Document::fragment(html);
    if doc.select("table").nodes().len() != 1 {
        return None;
    }
    let mut output = Vec::new();
    if let Some(caption) = doc.select("caption").nodes().first() {
        output.push(cell_text(caption)?);
        output.push(String::new());
    }
    let mut rows = Vec::new();
    let mut pending: Vec<(usize, String)> = Vec::new();
    let mut headers = 0;
    let mut incomplete = false;
    let mut width = 0;
    for tr in doc.select("tr").nodes() {
        let cells: Vec<_> = tr
            .children()
            .into_iter()
            .filter(|n| matches!(n.node_name().as_deref(), Some("th" | "td")))
            .collect();
        if cells.is_empty() {
            continue;
        }
        let header = rows.len() == headers
            && (tr.parent()?.node_name().as_deref() == Some("thead")
                || cells.iter().all(|c| c.node_name().as_deref() == Some("th")));
        if header {
            headers += 1;
        }
        let mut row = Vec::new();
        for cell in cells {
            while let Some((remaining, value)) = pending.get_mut(row.len()) {
                if *remaining == 0 {
                    break;
                }
                row.push(value.clone());
                *remaining -= 1;
            }
            let cols = span(&cell, "colspan")?;
            let down = span(&cell, "rowspan")?;
            let label = cell.node_name().as_deref() == Some("th");
            let mut value = cell_text(&cell)?;
            if label && !header && !value.is_empty() {
                value = format!("**{value}**");
            }
            if row.len() + cols > 1024 {
                return None;
            }
            for i in 0..cols {
                let col = row.len();
                if col == pending.len() {
                    pending.push((0, String::new()));
                }
                if pending[col].0 > 0 {
                    return None;
                }
                let text = if i == 0 || header {
                    value.clone()
                } else {
                    String::new()
                };
                pending[col] = (
                    down - 1,
                    if label || header || (col == 0 && text.parse::<f64>().is_err()) {
                        text.clone()
                    } else {
                        String::new()
                    },
                );
                row.push(text);
            }
        }
        for (remaining, value) in pending.iter_mut().skip(row.len()) {
            if *remaining > 0 {
                row.push(value.clone());
                *remaining -= 1;
            } else {
                row.push(String::new());
                incomplete = true;
            }
        }
        if width > 0 && width != row.len() {
            incomplete = true;
        }
        width = width.max(row.len());
        rows.push(row);
    }
    if width == 0 || width.checked_mul(rows.len())? > 1_000_000 {
        return None;
    }
    incomplete |= pending.iter().any(|(n, _)| *n > 0);
    headers = headers.max(1);
    let mut titles = vec![String::new(); width];
    for row in &rows[..headers] {
        for (title, part) in titles.iter_mut().zip(row) {
            if part.is_empty() || title == part {
                continue;
            }
            if !title.is_empty() {
                title.push_str(" / ");
            }
            title.push_str(part);
        }
    }
    output.push(format!("| {} |", titles.join(" | ")));
    output.push(format!("| {} |", vec!["---"; width].join(" | ")));
    for mut row in rows.into_iter().skip(headers) {
        row.resize(width, String::new());
        output.push(format!("| {} |", row.join(" | ")));
    }
    Some((output, incomplete))
}

fn unquote(s: &str) -> (&str, &str) {
    let body = s.trim_start_matches(['>', ' ', '\t']);
    (&s[..s.len() - body.len()], body)
}

pub(super) fn convert(
    lines: &[String],
    truncated: &mut Vec<std::ops::Range<usize>>,
) -> (Vec<String>, usize, usize) {
    let mut out = Vec::with_capacity(lines.len());
    let (mut converted, mut incomplete) = (0, 0);
    let mut i = 0;
    // `FenceState` doesn't look inside quotes, where a table can stand too.
    let mut fence = None;
    while i < lines.len() {
        let raw = &lines[i];
        let (prefix, body) = unquote(raw);
        i += 1;
        if let Some((ch, n)) = fence {
            let run = body.chars().take_while(|&c| c == ch).count();
            if run >= n && body[run..].trim().is_empty() {
                fence = None;
            }
            out.push(raw.clone());
            continue;
        }
        if let Some(ch @ ('~' | '`')) = body.chars().next() {
            let n = body.chars().take_while(|&c| c == ch).count();
            if n >= 3 {
                fence = Some((ch, n));
            }
        }
        if !opening(body) || prefix.starts_with("    ") || prefix.starts_with('\t') {
            out.push(raw.clone());
            continue;
        }
        let mut html = body.to_owned();
        let mut scan_from = 0usize;
        let mut stop = i;
        let mut trailing = String::new();
        let closed = loop {
            if let Some(rel) = html[scan_from..].to_ascii_lowercase().find("</table>") {
                let end = scan_from + rel;
                trailing = html[end + 8..].trim().to_owned();
                html.truncate(end + 8);
                break true;
            }
            scan_from = html.len().saturating_sub(7);
            while scan_from > 0 && !html.is_char_boundary(scan_from) {
                scan_from -= 1;
            }
            let Some(next) = lines.get(stop) else {
                break false;
            };
            let (mark, row) = unquote(next);
            if prefix.matches('>').count() != mark.matches('>').count()
                || opening(row)
                || row.starts_with("```")
                || row.starts_with("~~~")
            {
                break false;
            }
            if row.trim().is_empty()
                || !row.starts_with('<')
                    && html.trim_end().ends_with('>')
                    && !["<br>", "<br/>", "<br />"]
                        .iter()
                        .any(|br| html.trim_end().ends_with(br))
                    && !html.trim_end().ends_with("<td>")
                    && !html.trim_end().ends_with("<th>")
            {
                break false;
            }
            html.push(' ');
            html.push_str(row);
            stop += 1;
        };
        if let Some((table, short)) = render(&html) {
            if !closed || short {
                truncated.push(out.len()..out.len() + table.len());
            }
            out.extend(table.into_iter().map(|line| format!("{prefix}{line}")));
            if !trailing.is_empty() {
                out.push(prefix.trim_end().into());
                out.push(format!("{prefix}{trailing}"));
            }
            converted += 1;
            incomplete += usize::from(!closed || short);
            i = stop;
        } else {
            out.push(raw.clone());
        }
    }
    (out, converted, incomplete)
}

pub(super) fn remaining(text: &str) -> Option<usize> {
    use pulldown_cmark::{Event, Options, Parser};
    for (event, range) in Parser::new_ext(text, Options::ENABLE_MATH).into_offset_iter() {
        if let Event::Html(raw) | Event::InlineHtml(raw) = event
            && let Some((off, _)) = raw.match_indices('<').find(|(i, _)| opening(&raw[*i..]))
        {
            return Some(
                1 + text[..range.start].matches('\n').count() + raw[..off].matches('\n').count(),
            );
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(s: &str) -> (String, usize, usize) {
        let (lines, n, bad) = convert(
            &s.lines().map(str::to_string).collect::<Vec<_>>(),
            &mut Vec::new(),
        );
        (lines.join("\n"), n, bad)
    }

    #[test]
    fn merged_labels_keep_their_columns() {
        let s = r#"<TABLE><thead><tr><th rowspan="2"></th><th colspan="2">True class</th></tr>
<tr><th>No</th><th>Yes</th></tr></thead>
<tbody><tr><th rowspan="2">Model<br>one</th><td>0.00</td><td>2</td></tr>
<tr><td>3</td><td>4</td></tr></tbody></TABLE> Tail."#;
        let (out, count, bad) = run(s);
        assert_eq!((count, bad), (1, 0));
        assert_eq!(
            out,
            "|  | True class / No | True class / Yes |\n| --- | --- | --- |\n| **Model one** | 0.00 | 2 |\n| **Model one** | 3 | 4 |\n\nTail."
        );
        assert_eq!(run(&out).0, out);
    }

    #[test]
    fn incomplete_table_stops_at_prose() {
        let (out, count, bad) =
            run("<table>\n<tr><th>A</th><th>B</th></tr>\n<tr>\n<td>7</td>\n\nFollowing paragraph.");
        assert_eq!((count, bad), (1, 1));
        assert_eq!(
            out,
            "| A | B |\n| --- | --- |\n| 7 |  |\n\nFollowing paragraph."
        );
    }

    #[test]
    fn html_table_with_multibyte_utf8_near_close() {
        let input = "<table>\n<tr><td>A</td></tr>\n<tr><td>✓</td></tr>\n</table>";
        let (out, n, bad) = run(input);
        assert_eq!((n, bad), (1, 0));
        assert!(out.contains('✓'));
    }

    #[test]
    fn quoted_tables_preserve_protected_examples() {
        let s = "> <table><tr><td>a</td><th>b</th></tr></table>\n\n```html\n<table>\n```\n\n`<table>`\n\n$$\\begin{array}{c}a\\end{array}$$";
        let (out, n, bad) = run(s);
        assert_eq!((n, bad), (1, 0));
        assert_eq!(
            out,
            s.replacen(
                "> <table><tr><td>a</td><th>b</th></tr></table>",
                "> | a | **b** |\n> | --- | --- |",
                1
            )
        );
        assert!(remaining(&out).is_none());
        assert!(remaining("Text\n\n<TABLE><tr><td>x</td></tr></TABLE>").is_some());
    }
}
