use super::markdown::*;

fn compact(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).collect()
}

pub(super) fn footer_page(pages: &[&str], number: &str, body: &str) -> Option<usize> {
    let start = compact(
        &body
            .replace(r"\mathcal", "")
            .replace(r"\mathbb", "")
            .replace(r"\mathrm", ""),
    );
    let prose = body.split('$').next()?;
    let plain = compact(prose);
    let prefix: String = if plain.len() >= 12 {
        plain.chars().take(30).collect()
    } else {
        start.chars().take(24).collect()
    };
    if prefix.len() < 12 {
        return None;
    }
    let mut matches = pages.iter().enumerate().filter(|(_, page)| {
        let tail: Vec<_> = page.lines().rev().take(16).map(str::trim).collect();
        tail.windows(2)
            .any(|rows| rows[1] == number && compact(rows[0]).contains(&prefix))
    });
    let (i, _) = matches.next()?;
    matches.next().is_none().then_some(i)
}

pub(super) fn continuation(
    lines: &[String],
    at: usize,
    body: &str,
    pages: &[&str],
    page: usize,
) -> Option<usize> {
    let ending: Vec<char> = compact(body).chars().rev().take(24).collect();
    let page_compact = compact(pages[page]);
    let mut tail = page_compact.chars().rev();
    if !ending.iter().all(|&ch| tail.next() == Some(ch)) {
        return None;
    }
    let next = pages.get(page + 1)?;
    let footer: Vec<_> = next
        .lines()
        .rev()
        .take(12)
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let plain = unfenced(lines);
    let mut candidates = (at + 2..lines.len().min(at + 60)).filter(|&i| {
        let line = &lines[i];
        if !plain[i]
            || !is_plain_prose_line(line)
            || !line.starts_with(|c: char| c.is_lowercase() || c == '(')
            || line.contains("<sup>")
            || !line.ends_with(['.', '?', '!'])
            || line.len() < 24
        {
            return false;
        }
        footer.iter().enumerate().any(|(j, s)| {
            *s == line
                && (j == 0
                    || footer[j - 1].parse::<u16>().is_ok()
                    || footer[j - 1]
                        .split_whitespace()
                        .next()
                        .is_some_and(|x| x.parse::<u16>().is_ok()))
        })
    });
    let i = candidates.next()?;
    candidates.next().is_none().then_some(i)
}

pub(super) fn algorithm_title(raw: &str) -> Option<String> {
    let title = raw.strip_prefix("**Algorithm ")?;
    let (id, rest) = title.split_once("** ")?;
    if id.parse::<u32>().is_err() || rest.is_empty() {
        return None;
    }
    Some(format!("Algorithm {id} {rest}"))
}

fn after(lines: &[String], i: usize) -> Option<usize> {
    (i + 1..lines.len()).find(|&n| !lines[n].trim().is_empty())
}

// Require the actual end of a printed page, a matching float and a unique continuation.
pub(super) fn bridge_floats(lines: &mut Vec<String>, pdf: &str) -> usize {
    let pages: Vec<_> = pdf.split('\x0c').collect();
    let plain = unfenced(lines);
    let mut count = 0;
    let mut titles = Vec::new();
    for i in 0..lines.len() {
        if !plain[i] || !is_plain_prose_line(&lines[i]) || !lines[i].ends_with(char::is_lowercase) {
            continue;
        }
        let Some(j) = after(lines, i) else { break };
        let Some(k) = after(lines, j) else { break };
        let algorithm = lines[j] == "---" && algorithm_title(&lines[k]).is_some();
        let figure =
            parse_atx_heading(&lines[j]).is_some() && lines[k].starts_with("> [!figure] Figure ");
        if !algorithm && !figure {
            continue;
        }
        let left = compact(lines[i].rsplit('$').next().unwrap());
        if left.chars().count() < 14 {
            continue;
        }
        let suffix: String = left
            .chars()
            .rev()
            .take(28)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let mut hits = pages.iter().enumerate().filter(|(_, p)| {
            p.lines()
                .rev()
                .take(10)
                .any(|l| compact(l).ends_with(&suffix))
        });
        let Some((page, _)) = hits.next() else {
            continue;
        };
        if hits.next().is_some() {
            continue;
        }
        let Some(next) = pages.get(page + 1) else {
            continue;
        };
        let end = if algorithm {
            let title = algorithm_title(&lines[k]).unwrap();
            if !next.trim().lines().take(7).any(|l| l.trim() == title)
                || !lines[i].contains(
                    lines[k]
                        .split("** ")
                        .next()
                        .unwrap()
                        .trim_start_matches('*'),
                )
            {
                continue;
            }
            let Some(open) = after(lines, k) else {
                continue;
            };
            if lines[open] != "---" {
                continue;
            }
            let Some(end) =
                (open + 1..lines.len().min(open + 100)).find(|&n| plain[n] && lines[n] == "---")
            else {
                continue;
            };
            if lines[open + 1..end].iter().any(|l| l.starts_with('#')) {
                continue;
            }
            end
        } else {
            let title = parse_atx_heading(&lines[j]).unwrap().1;
            let caption = lines[k].trim_start_matches("> [!figure] ");
            if !next.trim().lines().take(7).any(|l| l.trim() == title)
                || !next.contains(&format!("{caption}:"))
            {
                continue;
            }
            let mut end = k;
            while lines.get(end + 1).is_some_and(|l| l.starts_with('>')) {
                end += 1;
            }
            end
        };
        let Some(tail) = after(lines, end) else {
            continue;
        };
        let right = &lines[tail];
        if !plain[tail] || !right.starts_with(char::is_lowercase) || !is_plain_prose_line(right) {
            continue;
        }
        let prefix: String = compact(right.split('$').next().unwrap())
            .chars()
            .take(24)
            .collect();
        if prefix.len() < 14 {
            continue;
        }
        let target = if algorithm {
            pages.get(page + 2).copied().unwrap_or("")
        } else {
            next
        };
        if target
            .lines()
            .filter(|s| compact(s).starts_with(&prefix))
            .count()
            != 1
        {
            continue;
        }
        if figure {
            let title = parse_atx_heading(&lines[j]).unwrap().1.to_owned();
            lines[j].clear();
            titles.push((k + 1, format!("> **{title}**")));
        }
        if algorithm {
            let right = std::mem::take(&mut lines[tail]);
            lines[i].push(' ');
            lines[i].push_str(&right);
        } else {
            let left = std::mem::take(&mut lines[i]);
            lines[tail] = format!("{left} {}", lines[tail]);
        }
        count += 1;
    }
    for (i, title) in titles.into_iter().rev() {
        lines.insert(i, title);
    }
    count
}

pub(super) fn pseudocode(body: &[&str]) -> bool {
    let rows: Vec<_> = body
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if rows.len() < 3
        || rows.iter().any(|l| l.matches('$').count() % 2 == 1)
        || rows.iter().filter(|l| l.contains('$')).count() < 2
    {
        return false;
    }
    let first = rows[0];
    if first.starts_with("Loop ") || first.starts_with("For each ") {
        return first.ends_with('{')
            && rows.contains(&"}")
            && rows
                .iter()
                .any(|l| l.starts_with("For ") || l.starts_with("for ") || l.starts_with("Set "));
    }
    let nums: Vec<_> = rows
        .iter()
        .filter_map(|l| l.split_once(": ")?.0.parse::<usize>().ok())
        .collect();
    nums.len() >= 3
        && nums.windows(2).all(|w| w[0].checked_add(1) == Some(w[1]))
        && rows
            .iter()
            .any(|l| l.contains(": procedure ") || l.contains(": for ") && l.ends_with(" do"))
}

pub(super) struct TableIndex {
    by_header: std::collections::HashMap<String, Vec<(usize, String)>>,
    page_has_table_caption: Vec<bool>,
}

fn table_row_key(s: &str) -> String {
    if !s.contains('<') && !s.contains('&') {
        return s
            .chars()
            .filter(|c| !c.is_whitespace() && !"|$_".contains(*c))
            .collect();
    }
    s.replace("<sup>", "")
        .replace("</sup>", "")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .chars()
        .filter(|c| !c.is_whitespace() && !"|$_".contains(*c))
        .collect()
}

impl TableIndex {
    pub(super) fn build(pdf: &str) -> Self {
        let mut by_header: std::collections::HashMap<String, Vec<(usize, String)>> =
            std::collections::HashMap::new();
        let mut page_has_table_caption = Vec::new();
        if pdf.is_empty() {
            return Self {
                by_header,
                page_has_table_caption,
            };
        }
        for (page_idx, page) in pdf.split('\x0c').enumerate() {
            let mut has_caption = false;
            let mut prev_header: Option<String> = None;
            for line in page.lines() {
                if !has_caption
                    && line
                        .trim_start()
                        .get(..6)
                        .is_some_and(|p| p.eq_ignore_ascii_case("table "))
                {
                    has_caption = true;
                }
                let k = table_row_key(line);
                if let Some(hdr) = prev_header.take()
                    && k.len() >= 5
                {
                    by_header
                        .entry(hdr)
                        .or_default()
                        .push((page_idx, k.clone()));
                }
                if k.len() >= 16 {
                    prev_header = Some(k);
                }
            }
            page_has_table_caption.push(has_caption);
        }
        Self {
            by_header,
            page_has_table_caption,
        }
    }

    pub(super) fn is_unnumbered_table(&self, lines: &[(usize, &str)], at: usize) -> bool {
        let Some(rows) = lines.get(at..at + 3) else {
            return false;
        };
        if self.page_has_table_caption.is_empty()
            || !rows[1].1.contains("---")
            || !rows[2].1.starts_with('|')
        {
            return false;
        }
        let header = table_row_key(rows[0].1);
        if header.len() < 16 {
            return false;
        }
        let values = table_row_key(rows[2].1);
        if values.len() < 5 {
            return false;
        }
        let Some(entries) = self.by_header.get(&header) else {
            return false;
        };
        let mut matched_page: Option<usize> = None;
        for (page_idx, next_val) in entries {
            if next_val == &values {
                match matched_page {
                    None => matched_page = Some(*page_idx),
                    Some(prev) if prev == *page_idx => {}
                    Some(_) => return false,
                }
            }
        }
        matched_page.is_some_and(|p| !self.page_has_table_caption[p])
    }
}

#[cfg(test)]
pub(super) fn unnumbered_table(lines: &[(usize, &str)], at: usize, pdf: &str) -> bool {
    TableIndex::build(pdf).is_unnumbered_table(lines, at)
}

// Keep the display in its original chapter and require the full end of the footer.
pub(super) fn display_note(lines: &[String], at: usize, page: &str) -> Option<(usize, usize)> {
    let eq = after(lines, at)?;
    let tail = after(lines, eq)?;
    let math = &lines[eq];
    let text = &lines[tail];
    if !math.starts_with("$$")
        || !math.ends_with("$$")
        || !math.contains(r"\label{")
        || !is_plain_prose_line(text)
        || !text.ends_with('.')
        || text.len() < 60
    {
        return None;
    }
    let tags = super::find_latex_command_args(math, r"\tag");
    let [tag] = tags.as_slice() else { return None };
    let (before, last) = page.rsplit_once(&format!("({tag})"))?;
    let opening = compact(lines[at].split_once("</sup>")?.1.split('$').next()?);
    if opening.len() < 20 || !compact(before).contains(&opening) {
        return None;
    }
    if !text
        .split('$')
        .step_by(2)
        .map(compact)
        .filter(|s| s.len() > 12)
        .all(|s| compact(last).contains(&s))
    {
        return None;
    }
    let start = compact(text.split('$').next()?);
    let printed = compact(last);
    if start.len() < 3 || !printed.starts_with(&start) {
        return None;
    }
    let mut normalized = text.to_owned();
    for name in super::find_latex_command_args(text, r"\eqref") {
        let (_, id) = name.rsplit_once('-')?;
        normalized = normalized.replace(&format!(r"\eqref{{{name}}}"), id);
    }
    let suffix = compact(&normalized);
    let suffix: String = suffix
        .chars()
        .rev()
        .take(16)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if !printed.ends_with(&suffix) {
        return None;
    }
    Some((eq, tail))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn captions_and_ambiguous_tables_remain_reviewable() {
        let lines = [
            (1, "| Botanical sample | Count |"),
            (2, "| --- | --- |"),
            (3, "| Clover | 15 |"),
        ];
        let page = "Botanical sample    Count\n Clover 15";
        assert!(unnumbered_table(&lines, 0, page));
        assert!(!unnumbered_table(
            &lines,
            0,
            &format!("Table 8: Plants\n{page}")
        ));
        assert!(!unnumbered_table(&lines, 0, &format!("{page}\x0c{page}")));
    }
    #[test]
    fn distinguish_printed_steps_from_runnable_code() {
        assert!(pseudocode(&[
            "3: for $i$ in order do",
            "4: Let $z$ be zero",
            "5: Return $z$"
        ]));
        assert!(!pseudocode(&[
            "for item in items:",
            "    print('$x$')",
            "    print('$y$')"
        ]));
        assert!(!pseudocode(&[
            "1: for $i$ in order do",
            "4: Let $z$ be zero",
            "5: Return $z$"
        ]));
    }
    #[test]
    fn connect_only_a_unique_matching_footer() {
        let body = "A detailed description of ocean circulation continues";
        let tail = "(with the seasonal observations).";
        let pages = [
            "3\nA detailed description of ocean circulation continues",
            "New chapter\n(with the seasonal observations).\n4\nOther note.",
        ];
        let lines = [body.into(), "New chapter".into(), tail.into()];
        assert_eq!(footer_page(&pages, "3", body), Some(0));
        assert_eq!(footer_page(&pages, "2", body), None);
        assert_eq!(continuation(&lines, 0, body, &pages, 0), Some(2));
        assert_eq!(
            continuation(&lines, 0, body, &[pages[0], "different text"], 0),
            None
        );
    }
    #[test]
    fn numbered_display_and_following_prose_must_both_match() {
        let end = "The final sentence belongs to the same note and closes this example.";
        let lines = [
            "<sup>7</sup>Under the alternative definition, we have".into(),
            r"$$a=b \tag{4.5}\label{eq:test}$$".into(),
            end.into(),
        ];
        let page = format!("7\nUnder the alternative definition, we have\na=b    (4.5)\n{end}");
        assert_eq!(display_note(&lines, 0, &page), Some((1, 2)));
        assert_eq!(display_note(&lines, 0, &page.replace("4.5", "3.1")), None);
        assert_eq!(
            display_note(&lines, 0, &page.replace("closes", "opens")),
            None
        );
    }
    #[test]
    fn a_float_needs_matching_pages_and_keeps_algorithm_order() {
        let raw = "Algorithm 9 below gives a method for calculating the\n---\n**Algorithm 9** Walking\n---\nChoose a direction\n---\ndistance travelled during the walk.";
        let pdf = "Algorithm 9 below gives a method for calculating the\x0cAlgorithm 9 Walking\nChoose a direction\x0cdistance travelled during the walk.";
        let mut lines = raw.lines().map(str::to_owned).collect();
        assert_eq!(
            bridge_floats(&mut lines, &pdf.replace("Walking", "Driving")),
            0
        );
        assert_eq!(bridge_floats(&mut lines, pdf), 1);
        assert!(lines[0].ends_with("the distance travelled during the walk."));
        assert_eq!(bridge_floats(&mut lines, pdf), 0);
    }
}
