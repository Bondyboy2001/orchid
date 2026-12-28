//! Clipboard HTML-to-Markdown conversion for pasting from web pages and
//! documents (Google Docs, Wikipedia, GitHub, WebKit).
//!
//! Uses `crate::dom::Doc`'s arena HTML parser so pasting runs in Rust (via
//! `orchid-paste-wasm`) without browser `DOMParser` or `TreeWalker` overhead.

use crate::dom::{Doc, NodeKind, is_hidden_element};
use crate::math::{extract_math, is_math_tex_script, is_mathjax_v2_chrome};
use crate::md::{
    code_fence, collapse_blank_lines, collapse_ws, extract_code_lang, longest_ticks, table,
};

#[derive(Clone, Default, PartialEq, Eq)]
struct Marks {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
    href: Option<String>,
    /// Inside a heading, which is bold already.
    no_bold: bool,
}

impl Marks {
    fn same_style(&self, other: &Self) -> bool {
        self.href == other.href
            && self.bold == other.bold
            && self.italic == other.italic
            && self.strike == other.strike
            && self.code == other.code
    }
}

struct Run {
    text: String,
    marks: Marks,
    /// Markdown already (an image, maths, a line break): not to be escaped.
    raw: bool,
}

const DROPPED: &[&str] = &[
    "script", "style", "head", "meta", "link", "title", "noscript", "template", "svg", "button",
    "select", "textarea", "iframe", "object", "canvas", "audio", "video", "input",
];

const BLOCKS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "summary",
    "table",
    "ul",
];

fn is_block_tag(tag: &str) -> bool {
    BLOCKS.contains(&tag)
}

fn is_dropped(doc: &Doc, id: usize) -> bool {
    let Some(tag) = doc.tag_lower(id) else {
        return false;
    };
    DROPPED.contains(&tag) || is_hidden_element(doc, id)
}

fn with_marks(doc: &Doc, id: usize, marks: &Marks) -> Marks {
    let tag = doc.tag_lower(id).unwrap_or("");
    let mut next = marks.clone();
    match tag {
        "b" | "strong" => next.bold = true,
        "i" | "em" => next.italic = true,
        "del" | "s" | "strike" => next.strike = true,
        "code" | "kbd" | "tt" | "samp" => next.code = true,
        _ => {}
    }

    if let Some(css) = doc.attr(id, "style") {
        for decl in css.split(';') {
            let Some((prop, val)) = decl.split_once(':') else {
                continue;
            };
            let p = prop.trim().to_ascii_lowercase();
            let v = val.trim().to_ascii_lowercase();
            if p == "font-weight" {
                next.bold =
                    v == "bold" || v == "bolder" || v.parse::<f64>().is_ok_and(|n| n >= 600.0);
            } else if p == "font-style" {
                next.italic = v == "italic" || v.starts_with("oblique");
            } else if p.starts_with("text-decoration") && v.contains("line-through") {
                next.strike = true;
            }
        }
    }

    if tag == "a" {
        let href = doc.attr(id, "href").map(str::trim).unwrap_or("");
        let lower = href.to_ascii_lowercase();
        if lower.starts_with("http:") || lower.starts_with("https:") || lower.starts_with("mailto:")
        {
            next.href = Some(href.to_owned());
        } else {
            next.href = None;
        }
    }

    if next.no_bold {
        next.bold = false;
    }
    next
}

fn is_ascii_punct(c: char) -> bool {
    matches!(c, '!'..='/' | ':'..='@' | '['..='`' | '{'..='~')
}

/// Escape characters that Markdown would read as formatting.
fn escaped(text: &str, dollars: bool) -> String {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(text.len() + 8);
    let mut i = 0;

    let is_ws_at = |idx: isize| -> bool {
        if idx < 0 || (idx as usize) >= n {
            true
        } else {
            chars[idx as usize].is_whitespace()
        }
    };
    let is_word_at = |idx: isize| -> bool {
        if idx < 0 || (idx as usize) >= n {
            false
        } else {
            chars[idx as usize].is_alphanumeric()
        }
    };

    while i < n {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        match ch {
            '\\' if next.is_some_and(is_ascii_punct) => {
                out.push_str("\\\\");
            }
            '*' => {
                if is_ws_at(i as isize - 1) && is_ws_at(i as isize + 1) {
                    out.push('*');
                } else {
                    out.push_str("\\*");
                }
            }
            '_' => {
                let spaced = is_ws_at(i as isize - 1) && is_ws_at(i as isize + 1);
                let in_word = is_word_at(i as isize - 1) && is_word_at(i as isize + 1);
                if spaced || in_word {
                    out.push('_');
                } else {
                    out.push_str("\\_");
                }
            }
            '`' => out.push_str("\\`"),
            '~' if next == Some('~') => {
                out.push_str("\\~\\~");
                i += 2;
                continue;
            }
            '=' if next == Some('=') && chars.get(i + 2).is_some_and(|c| !c.is_whitespace()) => {
                out.push_str("\\==");
                i += 2;
                continue;
            }
            '[' if next == Some('[') => {
                out.push_str("\\[");
            }
            ']' if next == Some('(') => {
                out.push_str("\\](");
                i += 2;
                continue;
            }
            '<' if next
                .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?')) =>
            {
                out.push_str("\\<");
            }
            '#' if is_ws_at(i as isize - 1)
                && next.is_some_and(|c| c.is_alphanumeric() || c == '_') =>
            {
                out.push_str("\\#");
            }
            '$' if dollars => out.push_str("\\$"),
            _ => out.push(ch),
        }
        i += 1;
    }

    out
}

/// Keep a line that would start a heading, list, quote, table, or rule as a sentence.
fn sentence(line: &str) -> String {
    let bytes = line.as_bytes();
    if bytes.is_empty() {
        return String::new();
    }
    // `#{1,6}` followed by whitespace
    if bytes[0] == b'#' {
        let hashes = bytes.iter().take_while(|&&b| b == b'#').count();
        if (1..=6).contains(&hashes)
            && line[hashes..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace)
        {
            return format!("\\{line}");
        }
    }
    // `[-+*]` followed by whitespace
    if matches!(bytes[0], b'-' | b'+' | b'*')
        && line[1..].chars().next().is_some_and(char::is_whitespace)
    {
        return format!("\\{line}");
    }
    // `>` or `|`
    if matches!(bytes[0], b'>' | b'|') {
        return format!("\\{line}");
    }
    // `-{3,}\s*$`
    if bytes[0] == b'-' {
        let dashes = bytes.iter().take_while(|&&b| b == b'-').count();
        if dashes >= 3 && line[dashes..].trim().is_empty() {
            return format!("\\{line}");
        }
    }
    // `^\d+[.)](?=\s)`
    if bytes[0].is_ascii_digit() {
        let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
        if let Some(&punct) = bytes.get(digits)
            && matches!(punct, b'.' | b')')
            && line[digits + 1..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace)
        {
            return format!("{}\\{}", &line[..digits], &line[digits..]);
        }
    }
    line.to_owned()
}

fn code_span(text: &str) -> String {
    let ticks = "`".repeat(longest_ticks(text) + 1);
    let pad = if text.starts_with('`') || text.ends_with('`') {
        " "
    } else {
        ""
    };
    format!("{ticks}{pad}{text}{pad}{ticks}")
}

fn split_edges(s: &str) -> (&str, &str, &str) {
    let trimmed_start = s.trim_start();
    let lead_len = s.len() - trimmed_start.len();
    let inner = trimmed_start.trim_end();
    let trail_start = lead_len + inner.len();
    (&s[..lead_len], inner, &s[trail_start..])
}

fn indented(text: &str, width: usize) -> String {
    let pad = " ".repeat(width);
    text.split('\n')
        .map(|l| {
            if l.is_empty() {
                String::new()
            } else {
                format!("{pad}{l}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn starts_list_item(s: &str) -> bool {
    if s.starts_with("- ") {
        return true;
    }
    let bytes = s.as_bytes();
    let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
    digits > 0 && s[digits..].starts_with(". ")
}

fn compute_has_block_descendant(doc: &Doc) -> Vec<bool> {
    let mut has_block = vec![false; doc.nodes.len()];
    for node in &doc.nodes {
        if let NodeKind::Element { tag_lower, .. } = &node.kind
            && is_block_tag(tag_lower)
        {
            let mut cur = node.parent;
            while let Some(p) = cur {
                if has_block[p] {
                    break;
                }
                has_block[p] = true;
                cur = doc.nodes[p].parent;
            }
        }
    }
    has_block
}

fn pre_text(doc: &Doc, id: usize, out: &mut String) {
    match &doc.nodes[id].kind {
        NodeKind::Text(t) => out.push_str(t),
        NodeKind::Element { tag_lower, .. } if tag_lower == "br" => out.push('\n'),
        NodeKind::Element { .. } | NodeKind::Document => {
            for &c in &doc.nodes[id].children {
                pre_text(doc, c, out);
            }
        }
        NodeKind::Comment => {}
    }
}

fn checkbox_state(doc: &Doc, item: usize) -> Option<bool> {
    if let Some(aria) = doc.attr(item, "aria-checked") {
        return Some(aria == "true");
    }
    let input = doc.find_first(item, |d, c| {
        d.tag_lower(c) == Some("input")
            && d.attr(c, "type")
                .is_some_and(|t| t.eq_ignore_ascii_case("checkbox"))
    })?;
    // Ensure closest `<li>` ancestor of `input` is `item`.
    let mut cur = doc.nodes[input].parent;
    while let Some(p) = cur {
        if doc.tag_lower(p) == Some("li") {
            return if p == item {
                Some(doc.has_attr(input, "checked"))
            } else {
                None
            };
        }
        cur = doc.nodes[p].parent;
    }
    None
}

fn table_rows(doc: &Doc, table: usize) -> Vec<usize> {
    let mut head = Vec::new();
    let mut body = Vec::new();
    let mut foot = Vec::new();
    for &c in &doc.nodes[table].children {
        match doc.tag_lower(c) {
            Some("thead") => {
                for &r in &doc.nodes[c].children {
                    if doc.tag_lower(r) == Some("tr") {
                        head.push(r);
                    }
                }
            }
            Some("tbody") => {
                for &r in &doc.nodes[c].children {
                    if doc.tag_lower(r) == Some("tr") {
                        body.push(r);
                    }
                }
            }
            Some("tfoot") => {
                for &r in &doc.nodes[c].children {
                    if doc.tag_lower(r) == Some("tr") {
                        foot.push(r);
                    }
                }
            }
            Some("tr") => body.push(c),
            _ => {}
        }
    }
    head.extend(body);
    head.extend(foot);
    head
}

fn row_cells(doc: &Doc, row: usize) -> Vec<usize> {
    doc.nodes[row]
        .children
        .iter()
        .copied()
        .filter(|&c| matches!(doc.tag_lower(c), Some("td" | "th")))
        .collect()
}

fn contains_ascii_ci(haystack: &str, needle: &[u8]) -> bool {
    let h = haystack.as_bytes();
    if needle.len() > h.len() {
        return false;
    }
    h.windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn is_code_style(css: &str) -> bool {
    for decl in css.split(';') {
        let Some((prop, val)) = decl.split_once(':') else {
            continue;
        };
        let p = prop.trim();
        let v = val.trim();
        if p.eq_ignore_ascii_case("white-space")
            && v.len() >= 3
            && v.as_bytes()[..3].eq_ignore_ascii_case(b"pre")
        {
            return true;
        }
        if p.eq_ignore_ascii_case("font-family")
            && (contains_ascii_ci(v, b"mono")
                || contains_ascii_ci(v, b"menlo")
                || contains_ascii_ci(v, b"monaco")
                || contains_ascii_ci(v, b"courier")
                || contains_ascii_ci(v, b"consolas"))
        {
            return true;
        }
    }
    false
}

/// Whether every non-whitespace text node sits inside code styling (copied from a code editor).
fn from_code_editor(doc: &Doc, root: usize) -> bool {
    let mut seen = false;
    let mut stack = vec![(root, false)];
    while let Some((id, in_code)) = stack.pop() {
        match &doc.nodes[id].kind {
            NodeKind::Text(t) => {
                if t.trim().is_empty() {
                    continue;
                }
                if !in_code {
                    return false;
                }
                seen = true;
            }
            NodeKind::Document | NodeKind::Element { .. } => {
                let child_code = in_code
                    || (id != root
                        && (doc.tag_lower(id) == Some("pre")
                            || doc.attr(id, "style").is_some_and(is_code_style)));
                for &c in doc.nodes[id].children.iter().rev() {
                    stack.push((c, child_code));
                }
            }
            NodeKind::Comment => {}
        }
    }
    seen
}

struct Converter<'a> {
    doc: &'a Doc,
    has_block: Vec<bool>,
    formatted: bool,
}

impl<'a> Converter<'a> {
    fn new(doc: &'a Doc) -> Self {
        Self {
            doc,
            has_block: compute_has_block_descendant(doc),
            formatted: false,
        }
    }

    fn blocks(&mut self, parent: usize, marks: &Marks) -> Vec<String> {
        let mut out = Vec::new();
        let mut runs: Vec<Run> = Vec::new();
        let children = &self.doc.nodes[parent].children;

        for &node in children {
            match &self.doc.nodes[node].kind {
                NodeKind::Text(t) => {
                    runs.push(Run {
                        text: collapse_ws(t),
                        marks: marks.clone(),
                        raw: false,
                    });
                }
                NodeKind::Element { tag_lower, .. } => {
                    if is_hidden_element(self.doc, node) {
                        continue;
                    }
                    let target = if self.doc.has_class(node, "katex-display") {
                        self.doc
                            .find_first(node, |d, c| d.has_class(c, "katex"))
                            .unwrap_or(node)
                    } else {
                        node
                    };
                    let formula = extract_math(self.doc, target);
                    if let Some(f) = formula.as_ref().filter(|f| f.display) {
                        let text = self.paragraph(&runs, true);
                        runs.clear();
                        if !text.is_empty() {
                            out.push(text);
                        }
                        self.formatted = true;
                        out.push(format!("$$\n{}\n$$", f.tex));
                    } else if formula.is_none()
                        && (is_dropped(self.doc, node) || is_mathjax_v2_chrome(self.doc, node))
                    {
                        continue;
                    } else if formula.is_none() && (is_block_tag(tag_lower) || self.has_block[node])
                    {
                        let text = self.paragraph(&runs, true);
                        runs.clear();
                        if !text.is_empty() {
                            out.push(text);
                        }
                        out.extend(self.block(node, marks));
                    } else {
                        runs.extend(self.inline(node, marks));
                    }
                }
                NodeKind::Comment | NodeKind::Document => {}
            }
        }
        let text = self.paragraph(&runs, true);
        if !text.is_empty() {
            out.push(text);
        }
        out
    }

    fn block(&mut self, el: usize, marks: &Marks) -> Vec<String> {
        let tag = self.doc.tag_lower(el).unwrap_or("");
        if tag.len() == 2 && tag.starts_with('h') && matches!(tag.as_bytes()[1], b'1'..=b'6') {
            let level = (tag.as_bytes()[1] - b'0') as usize;
            let mut hmarks = marks.clone();
            hmarks.no_bold = true;
            let runs = self.inline(el, &hmarks);
            let raw_text = self.paragraph(&runs, false);
            let text = raw_text
                .split('\n')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if text.is_empty() {
                return Vec::new();
            }
            self.formatted = true;
            return vec![format!("{} {text}", "#".repeat(level))];
        }
        match tag {
            "hr" => {
                self.formatted = true;
                vec!["---".to_owned()]
            }
            "ul" | "ol" if self.doc.is_picture_list(el) => self
                .doc
                .element_children(el)
                .into_iter()
                .flat_map(|li| self.blocks(li, marks))
                .collect(),
            "ul" | "ol" => {
                let text = self.list(el, marks);
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![text]
                }
            }
            "pre" => self.code(el),
            "table" => self.table(el, marks),
            "blockquote" => {
                let text = self.blocks(el, marks).join("\n\n");
                if text.is_empty() {
                    return Vec::new();
                }
                self.formatted = true;
                let quoted = text
                    .split('\n')
                    .map(|l| {
                        if l.is_empty() {
                            ">".to_owned()
                        } else {
                            format!("> {l}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                vec![quoted]
            }
            _ => {
                let own = with_marks(self.doc, el, marks);
                self.blocks(el, &own)
            }
        }
    }

    fn inline(&mut self, el: usize, marks: &Marks) -> Vec<Run> {
        if let Some(f) = extract_math(self.doc, el) {
            self.formatted = true;
            return vec![Run {
                text: format!("${}$", f.tex),
                marks: Marks::default(),
                raw: true,
            }];
        }
        if is_mathjax_v2_chrome(self.doc, el) {
            return Vec::new();
        }
        let tag = self.doc.tag_lower(el).unwrap_or("");
        if tag == "br" {
            return vec![Run {
                text: "\n".to_owned(),
                marks: Marks::default(),
                raw: true,
            }];
        }
        if tag == "img" {
            let src = self.doc.attr(el, "src").unwrap_or("");
            let lower = src.to_ascii_lowercase();
            if !lower.starts_with("http:") && !lower.starts_with("https:") {
                return Vec::new();
            }
            self.formatted = true;
            let alt = self
                .doc
                .attr(el, "alt")
                .unwrap_or("")
                .chars()
                .map(|c| {
                    if matches!(c, '[' | ']' | '\n') {
                        ' '
                    } else {
                        c
                    }
                })
                .collect::<String>();
            return vec![Run {
                text: format!("![{}]({src})", alt.trim()),
                marks: Marks::default(),
                raw: true,
            }];
        }

        let own = with_marks(self.doc, el, marks);
        let mut runs = Vec::new();
        for &node in &self.doc.nodes[el].children {
            match &self.doc.nodes[node].kind {
                NodeKind::Text(t) => runs.push(Run {
                    text: collapse_ws(t),
                    marks: own.clone(),
                    raw: false,
                }),
                NodeKind::Element { .. }
                    if !is_hidden_element(self.doc, node)
                        && (!is_dropped(self.doc, node) || is_math_tex_script(self.doc, node)) =>
                {
                    runs.extend(self.inline(node, &own));
                }
                _ => {}
            }
        }
        runs
    }

    fn paragraph(&mut self, runs: &[Run], as_sentence: bool) -> String {
        let mut tidy: Vec<Run> = Vec::new();
        let mut after_space_or_nl = true; // no spaces at the start
        for run in runs {
            let text: &str = if run.raw {
                &run.text
            } else if after_space_or_nl {
                run.text.strip_prefix(' ').unwrap_or(&run.text)
            } else {
                &run.text
            };
            if text.is_empty() {
                continue;
            }
            if text == "\n"
                && let Some(prev) = tidy.last_mut()
                && !prev.raw
                && prev.text.ends_with(' ')
            {
                prev.text.pop();
            }
            if let Some(prev) = tidy.last_mut()
                && !prev.raw
                && !run.raw
                && prev.marks.same_style(&run.marks)
            {
                prev.text.push_str(text);
            } else {
                tidy.push(Run {
                    text: text.to_owned(),
                    marks: run.marks.clone(),
                    raw: run.raw,
                });
            }
            after_space_or_nl = text.ends_with(' ') || text.ends_with('\n');
        }

        let dollar_count: usize = tidy
            .iter()
            .filter(|r| !r.raw && !r.marks.code)
            .map(|r| r.text.bytes().filter(|&b| b == b'$').count())
            .sum();
        let dollars = dollar_count >= 2;

        let mut out = String::new();
        let mut i = 0;
        while i < tidy.len() {
            let href = tidy[i].marks.href.as_deref();
            let start = i;
            while i < tidy.len() && tidy[i].marks.href.as_deref() == href {
                i += 1;
            }
            out.push_str(&self.linked(&tidy[start..i], href, dollars));
        }

        let text = collapse_blank_lines(out.trim());
        if as_sentence {
            text.split('\n')
                .map(sentence)
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            text
        }
    }

    fn linked(&mut self, group: &[Run], href: Option<&str>, dollars: bool) -> String {
        let mut styled = String::new();
        for r in group {
            styled.push_str(&self.styled(r, dollars));
        }
        let Some(href) = href else {
            return styled;
        };
        let shown: String = group.iter().map(|r| r.text.as_str()).collect();
        let shown_trimmed = shown.trim();
        if shown_trimmed.is_empty() || shown_trimmed == href {
            return styled;
        }
        self.formatted = true;
        let (lead, inner, trail) = split_edges(&styled);
        let safe_href = href
            .replace(' ', "%20")
            .replace('(', "%28")
            .replace(')', "%29");
        format!("{lead}[{inner}]({safe_href}){trail}")
    }

    fn styled(&mut self, run: &Run, dollars: bool) -> String {
        if run.raw {
            return run.text.clone();
        }
        let (lead, inner, trail) = split_edges(&run.text);
        if inner.is_empty() {
            return run.text.clone();
        }
        if run.marks.code {
            self.formatted = true;
            return format!("{lead}{}{trail}", code_span(inner));
        }
        let mut text = escaped(inner, dollars);
        if run.marks.strike {
            text = format!("~~{text}~~");
        }
        if run.marks.italic {
            text = format!("*{text}*");
        }
        if run.marks.bold {
            text = format!("**{text}**");
        }
        if run.marks.strike || run.marks.italic || run.marks.bold {
            self.formatted = true;
        }
        format!("{lead}{text}{trail}")
    }

    fn list(&mut self, el: usize, marks: &Marks) -> String {
        let ordered = self.doc.tag_lower(el) == Some("ol");
        let mut n: i64 = self
            .doc
            .attr(el, "start")
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(1);
        let mut items: Vec<String> = Vec::new();
        let mut width = 2usize;

        for child in self.doc.element_children(el) {
            if is_dropped(self.doc, child) {
                continue;
            }
            match self.doc.tag_lower(child) {
                Some("ul" | "ol") => {
                    let nested = self.list(child, marks);
                    if nested.is_empty() {
                        continue;
                    }
                    if let Some(last) = items.last_mut() {
                        last.push('\n');
                        last.push_str(&indented(&nested, width));
                    } else {
                        items.push(nested);
                    }
                }
                Some("li") => {
                    let box_state = checkbox_state(self.doc, child);
                    let parts = self.blocks(child, marks);
                    if parts.is_empty() && box_state.is_none() {
                        continue;
                    }
                    let marker = if ordered {
                        let m = format!("{n}. ");
                        n += 1;
                        m
                    } else {
                        "- ".to_owned()
                    };
                    width = marker.len();
                    let task = match box_state {
                        None => "",
                        Some(true) => "[x] ",
                        Some(false) => "[ ] ",
                    };
                    let mut item = format!(
                        "{marker}{task}{}",
                        parts.first().map(String::as_str).unwrap_or("")
                    );
                    for part in parts.iter().skip(1) {
                        let sep = if starts_list_item(part) { "\n" } else { "\n\n" };
                        item.push_str(sep);
                        item.push_str(&indented(part, width));
                    }
                    items.push(item);
                }
                _ => {}
            }
        }
        if !items.is_empty() {
            self.formatted = true;
        }
        items.join("\n")
    }

    fn code(&mut self, pre: usize) -> Vec<String> {
        let mut text = String::new();
        pre_text(self.doc, pre, &mut text);
        if text.ends_with('\n') {
            text.pop();
        }
        if text.is_empty() {
            return Vec::new();
        }
        self.formatted = true;

        let code_child = self
            .doc
            .find_first(pre, |d, c| d.tag_lower(c) == Some("code"));
        let parent = self.doc.nodes[pre].parent;
        let candidates = [
            code_child.and_then(|c| self.doc.attr(c, "class")),
            self.doc.attr(pre, "class"),
            parent.and_then(|p| self.doc.attr(p, "class")),
            self.doc.attr(pre, "data-language"),
            self.doc.attr(pre, "data-lang"),
        ];
        let mut language = "";
        for cand in candidates.into_iter().flatten() {
            if let Some(lang) = extract_code_lang(cand) {
                language = lang;
                break;
            }
        }
        vec![code_fence(language, &text)]
    }

    fn table(&mut self, el: usize, marks: &Marks) -> Vec<String> {
        let rows = table_rows(self.doc, el);
        if rows.is_empty() {
            return Vec::new();
        }
        let has_nested_table = self
            .doc
            .find_first(el, |d, c| d.tag_lower(c) == Some("table"))
            .is_some();
        let first_row_cells = row_cells(self.doc, rows[0]);
        let layout = has_nested_table || (rows.len() < 2 && first_row_cells.len() < 2);
        if layout {
            let mut out = Vec::new();
            for r in rows {
                for c in row_cells(self.doc, r) {
                    out.extend(self.blocks(c, marks));
                }
            }
            return out;
        }

        let mut grid: Vec<Vec<String>> = Vec::with_capacity(rows.len());
        let mut width = 0usize;
        for r in rows {
            let mut row_out = Vec::new();
            for c in row_cells(self.doc, r) {
                let raw = self.blocks(c, marks).join(" ");
                let cell_text = raw
                    .split('\n')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
                    .replace('|', "\\|");
                row_out.push(cell_text);
                let colspan: usize = self
                    .doc
                    .attr(c, "colspan")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(1);
                for _ in 1..colspan {
                    row_out.push(String::new());
                }
            }
            width = width.max(row_out.len());
            grid.push(row_out);
        }
        if width == 0 {
            return Vec::new();
        }

        self.formatted = true;
        vec![table(&grid)]
    }
}

fn body_root(doc: &Doc) -> usize {
    doc.find_first(0, |d, id| d.tag_lower(id) == Some("body"))
        .unwrap_or(0)
}

/// Convert clipboard HTML to Markdown unconditionally.
pub fn html_to_markdown(html: &str) -> String {
    let doc = Doc::parse(html);
    let root = body_root(&doc);
    let mut conv = Converter::new(&doc);
    conv.blocks(root, &Marks::default()).join("\n\n")
}

/// Convert clipboard HTML to Markdown only if it carries meaningful formatting
/// and wasn't copied from a code editor; returns `None` to fall back to plain text.
pub fn rich_paste(html: &str) -> Option<String> {
    let doc = Doc::parse(html);
    let root = body_root(&doc);
    if from_code_editor(&doc, root) {
        return None;
    }
    let mut conv = Converter::new(&doc);
    let markdown = conv.blocks(root, &Marks::default()).join("\n\n");
    if conv.formatted && !markdown.is_empty() {
        Some(markdown)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::html_to_markdown;

    #[test]
    fn galleries_are_pictures_not_bullets() {
        let gallery = r#"<ul><li><div><img src="https://e.com/a.png" alt="A"></div><div>One</div></li><li><div><img src="https://e.com/b.png" alt="B"></div><div>Two</div></li></ul>"#;
        assert_eq!(
            html_to_markdown(gallery).trim(),
            "![A](https://e.com/a.png)\n\nOne\n\n![B](https://e.com/b.png)\n\nTwo"
        );
        let titled = gallery.replacen("<ul>", "<ul><li>Flowers</li>", 1);
        assert!(html_to_markdown(&titled).starts_with("Flowers\n\n![A]"));
        let icons = r#"<ul><li><img src="https://e.com/i.png" alt="i"> Icon item</li></ul>"#;
        assert!(html_to_markdown(icons).starts_with("- ![i]"));
    }

    #[test]
    fn pastes_mathjax_v2_and_pandoc_math() {
        let html = r#"<p>See <span class="MathJax_Preview">x</span><span class="MathJax">garbled</span><script type="math/tex">x^2 + 1</script> and <span class="math inline">\alpha</span>.</p><div class="MathJax_Display"><span>disp_garbled</span></div><script type="math/tex; mode=display">\int_0^1 x\,dx</script>"#;
        let md = html_to_markdown(html);
        assert!(md.contains("See $x^2 + 1$ and $\\alpha$."), "{md}");
        assert!(md.contains("$$\n\\int_0^1 x\\,dx\n$$"), "{md}");
        assert!(!md.contains("garbled"), "{md}");
    }
}
