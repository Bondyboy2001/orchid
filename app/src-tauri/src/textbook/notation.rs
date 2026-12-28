use super::printed::PdfText;
use pulldown_cmark::{Event, Options, Parser, Tag};
use std::{
    ops::Range,
    path::Path,
    sync::{Arc, OnceLock},
};

pub(super) struct TextIndex {
    offsets: Vec<u32>,
    positions: Vec<u32>,
}

impl TextIndex {
    const BUCKETS: usize = 1 << 16;

    #[inline]
    fn hash4(b: &[u8]) -> usize {
        let v = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        ((v.wrapping_mul(0x9E37_79B1)) >> 16) as usize
    }

    pub(super) fn build(bytes: &[u8]) -> Self {
        let n = bytes.len().saturating_sub(3);
        let mut counts = vec![0u32; Self::BUCKETS];
        for i in 0..n {
            counts[Self::hash4(&bytes[i..i + 4])] += 1;
        }
        let mut offsets = vec![0u32; Self::BUCKETS + 1];
        let mut sum = 0u32;
        for b in 0..Self::BUCKETS {
            offsets[b] = sum;
            sum += counts[b];
        }
        offsets[Self::BUCKETS] = sum;
        let mut cursor = offsets[..Self::BUCKETS].to_vec();
        let mut positions = vec![0u32; n];
        for i in 0..n {
            let h = Self::hash4(&bytes[i..i + 4]);
            let slot = cursor[h] as usize;
            positions[slot] = i as u32;
            cursor[h] += 1;
        }
        Self { offsets, positions }
    }

    /// Every place `needle` (four bytes or more) stands in `haystack`, the text indexed.
    pub(super) fn matches<'a>(
        &'a self,
        haystack: &'a [u8],
        needle: &'a [u8],
    ) -> impl Iterator<Item = usize> + 'a {
        let nlen = needle.len();
        // Looked up by whichever of its start, middle and end is rarest.
        let (mut best_rel, mut best): (usize, &[u32]) = (0, &[]);
        if nlen >= 4 && haystack.len() >= nlen {
            for (i, rel) in [0, (nlen - 4) / 2, nlen - 4].into_iter().enumerate() {
                let h = Self::hash4(&needle[rel..rel + 4]);
                let hits = &self.positions[self.offsets[h] as usize..self.offsets[h + 1] as usize];
                if i == 0 || hits.len() < best.len() {
                    (best_rel, best) = (rel, hits);
                }
            }
        }
        best.iter()
            .filter_map(move |&pos| (pos as usize).checked_sub(best_rel))
            .filter(move |&start| haystack.get(start..start + nlen) == Some(needle))
    }

    fn unique_match(&self, haystack: &[u8], needle: &[u8]) -> Option<usize> {
        let mut found = self.matches(haystack, needle);
        let first = found.next()?;
        found.next().is_none().then_some(first)
    }
}

#[derive(Default)]
pub(super) struct Source {
    path: std::path::PathBuf,
    printed: OnceLock<Arc<PdfText>>,
    index: OnceLock<TextIndex>,
    text: String,
    bold: Vec<bool>,
    pages: Vec<usize>,
    regular: std::collections::BTreeSet<usize>,
    glyphs: Option<Arc<super::symbols::Glyphs>>,
    code: Option<Arc<super::listing::Code>>,
    scanned: Vec<usize>,
}

fn compact(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '−' => '-',
            '′' => '\'',
            _ => c,
        })
        .collect()
}

impl Source {
    pub(super) fn for_audit(path: &Path, text: &str) -> Arc<Self> {
        if text.contains(r"\begin{bmatrix}")
            && let Some(source) = Self::with_fonts(path)
        {
            return source;
        }
        Arc::new(Self {
            path: path.to_owned(),
            ..Self::default()
        })
    }

    /// The PDF's glyphs, when its fonts could be read.
    pub(super) fn glyphs(path: &Path) -> Option<Arc<super::symbols::Glyphs>> {
        Self::with_fonts(path)?.glyphs.clone()
    }

    /// The PDF's fixed-width text, when its fonts could be read.
    pub(super) fn code(path: &Path) -> Option<Arc<super::listing::Code>> {
        Self::with_fonts(path)?.code.clone()
    }

    /// Pages that are pictures with a machine reading under them, counted from 1.
    pub(super) fn scanned(path: &Path) -> Vec<usize> {
        Self::with_fonts(path).map_or_else(Vec::new, |source| source.scanned.clone())
    }

    pub(super) fn own_code(&self) -> Option<&super::listing::Code> {
        self.code.as_deref()
    }

    pub(super) fn own_glyphs(&self) -> Option<&super::symbols::Glyphs> {
        self.glyphs.as_deref()
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn printed(&self) -> &PdfText {
        self.printed.get_or_init(|| PdfText::of(&self.path))
    }

    pub(super) fn layout(&self) -> &str {
        self.printed().text()
    }

    #[cfg(test)]
    pub(super) fn from_layout(layout: &str) -> Self {
        Self {
            printed: Arc::new(PdfText::new(layout)).into(),
            ..Self::default()
        }
    }

    pub(super) fn split_separator(&self, left: &str, right: &str) -> Option<&'static str> {
        // Font alignment strips whitespace and can turn adjacent words into false matches.
        let words = self.printed().words();
        let joined = format!("{left}{right}").to_ascii_lowercase();
        let compound = format!("{left}-{right}").to_ascii_lowercase();
        let present = |word: &str| words.contains_key(word);
        match (present(&joined), present(&compound)) {
            (true, false) => Some(""),
            (false, true) => Some("-"),
            (false, false)
                if joined.len() >= 9
                    && right.len() >= 4
                    && joined
                        .strip_suffix('s')
                        .is_some_and(|stem| words.get(stem).is_some_and(|&n| n >= 2))
                    && !present(&compound[..compound.len() - 1]) =>
            {
                Some("")
            }
            _ => None,
        }
    }

    #[cfg(test)]
    pub(super) fn load(path: &Path) -> Option<Arc<Self>> {
        Self::load_with_fonts(path, true)
    }

    pub(super) fn load_with_fonts(path: &Path, need_fonts: bool) -> Option<Arc<Self>> {
        (need_fonts.then(|| Self::with_fonts(path)).flatten()).or_else(|| {
            let source = Self {
                path: path.to_owned(),
                ..Self::default()
            };
            (!source.layout().is_empty()).then(|| Arc::new(source))
        })
    }

    pub(super) fn has_fonts(&self) -> bool {
        !self.pages.is_empty()
    }

    fn with_fonts(path: &Path) -> Option<Arc<Self>> {
        static CACHE: super::recovery::StampCache<Arc<Source>> =
            super::recovery::StampCache::new(4);
        let stamp = super::recovery::file_stamp(path);
        if let Some(key) = &stamp
            && let Some(hit) = CACHE.get(key)
        {
            return Some(hit);
        }
        // One reading at a time: an audit's checks ask for the same PDF at once.
        static READING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _reading = READING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(key) = &stamp
            && let Some(hit) = CACHE.get(key)
        {
            return Some(hit);
        }
        let native = super::pdf_native::extract_with_fonts(path);
        let source = if let Some(ext) = native
            && let Some(fonts) = ext.fonts
            && !fonts.pages.is_empty()
        {
            Self {
                path: path.to_owned(),
                printed: PdfText::cached(stamp.clone(), || Some(ext.layout)).into(),
                text: fonts.text,
                bold: fonts.bold,
                pages: fonts.pages,
                regular: fonts.regular,
                glyphs: Some(Arc::new(super::symbols::Glyphs::build(
                    &fonts.printed,
                    fonts.sizes,
                ))),
                code: Some(Arc::new(super::listing::Code::build(&fonts.printed))),
                scanned: fonts.scanned,
                ..Self::default()
            }
        } else {
            let output = super::recovery::find_tool("pdftohtml", |tool| {
                tool.args(["-xml", "-i", "-stdout", "-nomerge"])
                    .arg(path)
                    .output()
                    .ok()
            })?;
            if !output.status.success() {
                return None;
            }
            let mut parsed = Self::parse(std::str::from_utf8(&output.stdout).ok()?)?;
            parsed.path = path.to_owned();
            parsed
        };
        let source = Arc::new(source);
        if let Some(key) = stamp {
            CACHE.insert(key, Arc::clone(&source));
        }
        Some(source)
    }

    fn parse(xml: &str) -> Option<Self> {
        let doc = roxmltree::Document::parse(&xml[xml.find("<pdf2xml")?..]).ok()?;
        let mut source = Self {
            text: String::with_capacity(xml.len() / 6),
            bold: Vec::with_capacity(xml.len() / 6),
            ..Self::default()
        };
        let fonts: std::collections::HashSet<_> = doc
            .descendants()
            .filter(|n| n.has_tag_name("fontspec"))
            .filter(|n| {
                n.attribute("family").is_some_and(|family| {
                    let family = family.rsplit('+').next().unwrap();
                    family
                        .strip_prefix("CMMI")
                        .is_some_and(|s| s.parse::<u16>().is_ok())
                        || family.ends_with("-Regular")
                })
            })
            .filter_map(|n| n.attribute("id"))
            .collect();
        for page in doc
            .root_element()
            .children()
            .filter(|n| n.has_tag_name("page"))
        {
            source.pages.push(source.text.len());
            for run in page.children().filter(|n| n.has_tag_name("text")) {
                for node in run.descendants().filter(|n| n.is_text()) {
                    let text = compact(node.text()?);
                    let bold = node.ancestors().any(|n| n.has_tag_name("b"));
                    if !bold
                        && run.attribute("font").is_some_and(|id| fonts.contains(id))
                        && text.len() == 1
                        && text.starts_with(|c: char| c.is_ascii_uppercase())
                    {
                        source.regular.insert(source.text.len());
                    }
                    source.text.push_str(&text);
                    source.bold.resize(source.text.len(), bold);
                }
            }
            source.text.push('\0');
            source.bold.push(false);
        }
        (!source.pages.is_empty()).then_some(source)
    }

    pub(super) fn regular_matrices(&self, math: &str) -> bool {
        let mut found = false;
        for (at, _) in math.match_indices(r"\begin{bmatrix}") {
            let Some(left) = math[..at].trim_end().strip_suffix('=') else {
                return false;
            };
            let Some(name) = left
                .trim_end()
                .chars()
                .last()
                .filter(char::is_ascii_uppercase)
            else {
                return false;
            };
            let pattern = format!("{name}=");
            let Some((cells, _)) =
                math[at + r"\begin{bmatrix}".len()..].split_once(r"\end{bmatrix}")
            else {
                return false;
            };
            let first_row: String = cells
                .split(r"\\")
                .next()
                .unwrap()
                .chars()
                .filter(|c| c.is_alphanumeric())
                .collect();
            let literal: String = cells.chars().filter(|c| c.is_alphanumeric()).collect();
            let mut candidates = self
                .text
                .match_indices(&pattern)
                .filter(|(i, _)| {
                    let rest = &self.text[i + pattern.len()..];
                    rest.starts_with(['[', '⎡', '\u{f8ee}'])
                        || first_row.len() >= 4 && rest.starts_with(&first_row)
                        || literal.len() >= 4 && rest.starts_with(&literal)
                })
                .peekable();
            if candidates.peek().is_none() || !candidates.all(|(i, _)| self.regular.contains(&i)) {
                return false;
            }
            found = true;
        }
        found
    }

    fn locate(&self, key: &str, before: &str, after: &str) -> Option<usize> {
        let left = compact(before.rsplit(['$', '\n']).next()?);
        let right = compact(after.split(['$', '\n']).next()?);
        let left = &left[left.char_indices().rev().nth(11).map_or(0, |(i, _)| i)..];
        let right = &right[..right.char_indices().nth(12).map_or(right.len(), |(i, _)| i)];
        let context = format!("{left}{key}{right}");
        let idx = self
            .index
            .get_or_init(|| TextIndex::build(self.text.as_bytes()));
        let unique = |s: &str| {
            if s.len() >= 4 {
                idx.unique_match(self.text.as_bytes(), s.as_bytes())
            } else {
                let start = self.text.find(s)?;
                self.text[start + 1..].find(s).is_none().then_some(start)
            }
        };
        if context.chars().count() >= 14
            && left.len() >= 3
            && right.len() >= 3
            && let Some(i) = unique(&context)
        {
            return Some(i + left.len());
        }
        if key.chars().count() >= 10 && key.contains('=') {
            return unique(key);
        }
        None
    }
}

pub(super) fn spans(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut ranges = Vec::new();
    let mut blocked_until = 0;
    for (event, span) in Parser::new_ext(
        text,
        Options::ENABLE_MATH | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS,
    )
    .into_offset_iter()
    {
        if span.start < blocked_until {
            continue;
        }
        let width = match event {
            Event::Start(Tag::Image { .. } | Tag::Link { .. } | Tag::MetadataBlock(_)) => {
                blocked_until = span.end;
                continue;
            }
            Event::InlineMath(_) => 1,
            Event::DisplayMath(_) => 2,
            _ => continue,
        };
        let raw = &text[span.clone()];
        if raw.len() > 2 * width
            && raw.starts_with('$')
            && raw.ends_with('$')
            && !raw.contains("![")
        {
            ranges.push(span.start + width..span.end - width);
        }
    }
    // Unbalanced braces prevent Markdown from emitting a math event. Only accept
    // an isolated command between paired delimiters outside protected spans.
    let visible = super::footnotes::prose(text);
    for (start, _) in visible.match_indices("$\\") {
        if visible[..start].ends_with('\\') {
            continue;
        }
        let width = if visible[..start].ends_with('$') {
            2
        } else {
            1
        };
        let body = &visible[start + 1..];
        let Some((candidate, tail)) = body.split_once('$') else {
            continue;
        };
        if candidate.len() <= 14
            && !candidate.contains(char::is_whitespace)
            && candidate.matches(r"\").count() == 1
            && (width == 2) == tail.starts_with('$')
            && missing_brace(candidate)
        {
            ranges.push(start + 1..start + 1 + candidate.len());
        }
    }
    ranges.sort_by_key(|r| r.start);
    ranges.into_iter()
}

// Only close a truncated, single-symbol command at the very end of the formula.
pub(super) fn missing_brace(body: &str) -> bool {
    let Some((prefix, symbol)) = body.trim_end().rsplit_once('{') else {
        return false;
    };
    !prefix.contains(['{', '}'])
        && symbol.len() == 1
        && symbol.starts_with(|c: char| c.is_ascii_alphabetic())
        && [r"\mathbf", r"\boldsymbol", r"\bm"]
            .iter()
            .any(|cmd| prefix.strip_suffix(cmd).is_some_and(|s| !s.ends_with('\\')))
}

type FormulaKey = (String, Vec<(usize, Range<usize>)>);

// Map a small, lossless subset of TeX to PDF text. Unsupported commands abort the match.
fn formula(body: &str) -> Option<FormulaKey> {
    let mut key = String::new();
    let mut symbols = Vec::new();
    let mut depth = 0usize;
    let mut i = 0;
    while i < body.len() {
        let start = i;
        let c = body[i..].chars().next()?;
        i += c.len_utf8();
        if c.is_whitespace() {
            continue;
        }
        let glyph = match c {
            '{' => {
                depth += 1;
                continue;
            }
            '}' => {
                depth = depth.checked_sub(1)?;
                continue;
            }
            '^' | '_' => continue,
            '\\' => {
                i += body[i..]
                    .bytes()
                    .take_while(u8::is_ascii_alphabetic)
                    .count();
                match &body[start + 1..i] {
                    "mathbf" | "bm" | "boldsymbol" | "mathrm" | "text" | "operatorname"
                    | "boxed"
                        if body[i..].starts_with('{') =>
                    {
                        continue;
                    }
                    "Lambda" => 'Λ',
                    "sim" => '∼',
                    "cdot" => '·',
                    "times" => '×',
                    "bar" => '¯',
                    "quad" | "qquad" | "left" | "right" => continue,
                    _ => return None,
                }
            }
            '%' | '&' | '#' => return None,
            _ => c,
        };
        if depth == 0
            && glyph.is_ascii_uppercase()
            && body[i..].starts_with(|c: char| c.is_ascii_uppercase())
            && !body[..start].ends_with(|c: char| c.is_ascii_alphabetic() || matches!(c, '_' | '^'))
            && !body[i + 1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '(')
        {
            symbols.push((key.len(), start..i + 1));
            key.push_str(&body[start..i + 1]);
            i += 1;
            continue;
        }
        if depth == 0
            && (glyph.is_ascii_alphabetic() || glyph == 'Λ')
            && !body[..start].trim_end().ends_with(['_', '^'])
            && !body[..start].ends_with(|c: char| c.is_ascii_alphabetic())
            && !body[i..].starts_with(|c: char| c.is_ascii_alphabetic())
        {
            symbols.push((key.len(), start..i));
        }
        key.push(glyph);
    }
    (depth == 0 && !symbols.is_empty()).then_some((key, symbols))
}

// Require the complete numeric matrix, both delimiters and a unique bold
// left-hand symbol. A common matrix name alone is not alignment evidence.
fn matrix_symbol(body: &str, source: &Source) -> Option<(usize, usize)> {
    let (left, right) = body.split_once('=')?;
    let name = left.trim();
    if name.len() != 1 || !name.as_bytes()[0].is_ascii_uppercase() {
        return None;
    }
    let cells = right
        .trim()
        .strip_prefix(r"\begin{bmatrix}")?
        .strip_suffix(r"\end{bmatrix}")?;
    let mut columns = None;
    let mut digits = String::new();
    for row in cells.split(r"\\") {
        let fields: Vec<_> = row.split('&').map(str::trim).collect();
        if fields.len() < 2
            || columns
                .replace(fields.len())
                .is_some_and(|width| width != fields.len())
        {
            return None;
        }
        for cell in fields {
            if cell.len() != 1 || !cell.as_bytes()[0].is_ascii_digit() {
                return None;
            }
            digits.push_str(cell);
        }
    }
    if digits.len() < 6 {
        return None;
    }
    let prefix = format!("{name}=");
    let mut hits = source.text.match_indices(&prefix).filter_map(|(index, _)| {
        let tail = &source.text[index + prefix.len()..];
        let matrix =
            tail.trim_start_matches(['[', '⎡', '⎢', '⎣', '\u{f8ee}', '\u{f8ef}', '\u{f8f0}']);
        if matrix.len() == tail.len()
            || !matrix
                .strip_prefix(&digits)?
                .starts_with([']', '⎤', '⎥', '⎦', '\u{f8f9}', '\u{f8fa}', '\u{f8fb}'])
        {
            return None;
        }
        Some(index)
    });
    let index = hits.next()?;
    if hits.next().is_some() || !source.bold[index] {
        return None;
    }
    Some((
        body.find(name)?,
        source.pages.partition_point(|&start| start <= index),
    ))
}

fn strip_trailing_tag_and_label(body: &str) -> &str {
    let mut s = body.trim_end();
    loop {
        let mut trimmed = s;
        for cmd in ["\\label{", "\\tag{", "\\tag*{"] {
            if let Some(pos) = trimmed.rfind(cmd) {
                let after = &trimmed[pos + cmd.len()..];
                if let Some(close) = after.find('}')
                    && after[close + 1..].trim().is_empty()
                {
                    trimmed = trimmed[..pos].trim_end();
                }
            }
        }
        if trimmed.len() == s.len() {
            return s;
        }
        s = trimmed;
    }
}

pub(super) fn repair(
    text: &str,
    source: Option<&Source>,
) -> (String, usize, Vec<serde_json::Value>) {
    let mut edits = Vec::new();
    let mut closed = 0;
    let mut evidence = Vec::new();
    for span in spans(text) {
        let body = &text[span.clone()];
        if missing_brace(body) {
            let i = span.start + body.trim_end().len();
            edits.push((i..i, "}".to_owned()));
            closed += 1;
            continue;
        }
        let Some(pdf) = source else { continue };
        if let Some((pos, page)) = matrix_symbol(body, pdf) {
            let raw = &body[pos..pos + 1];
            let replacement = format!("\\mathbf{{{raw}}}");
            evidence.push(serde_json::json!({"confidence":"source-confirmed","reason":"Unique numeric matrix and PDF font weight","page":page,"symbol":raw,"formula":body,"before":raw,"after":replacement}));
            edits.push((span.start + pos..span.start + pos + 1, replacement));
            continue;
        }
        let formula_body = strip_trailing_tag_and_label(body);
        let Some((key, symbols)) = formula(formula_body) else {
            continue;
        };
        let Some(offset) = pdf.locate(
            &key,
            text[..span.start].trim_end_matches('$'),
            text[span.end..].trim_start_matches('$'),
        ) else {
            continue;
        };
        for (pos, range) in symbols {
            let raw = &formula_body[range.clone()];
            let len = if raw.starts_with('\\') {
                'Λ'.len_utf8()
            } else {
                raw.len()
            };
            if !pdf.bold[offset + pos..offset + pos + len]
                .iter()
                .all(|&b| b)
            {
                continue;
            }
            evidence.push(serde_json::json!({"confidence":"source-confirmed","reason":"Aligned PDF font weight","before":raw,"after":format!("\\mathbf{{{raw}}}"),"page":pdf.pages.partition_point(|&p|p<=offset),"symbol":raw,"formula":formula_body}));
            edits.push((
                span.start + range.start..span.start + range.end,
                format!("\\mathbf{{{raw}}}"),
            ));
        }
    }
    let mut out = text.to_owned();
    for (range, replacement) in edits.into_iter().rev() {
        out.replace_range(range, &replacement);
    }
    (out, closed, evidence)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_words_use_whole_tokens_and_preserve_ambiguous_forms() {
        let pdf = Source::from_layout(
            "some thing longerword long-term reentry re-entry Observation observation inference",
        );
        assert_eq!(pdf.split_separator("some", "thing"), None);
        assert_eq!(pdf.split_separator("long", "er"), None);
        assert_eq!(pdf.split_separator("long", "term"), Some("-"));
        assert_eq!(pdf.split_separator("re", "entry"), None);
        assert_eq!(pdf.split_separator("obser", "vations"), Some(""));
        assert_eq!(pdf.split_separator("infer", "ences"), None);
        assert_eq!(pdf.split_separator("infer", "ence"), Some(""));
    }

    #[test]
    fn regular_matrix_review_requires_consistent_font_evidence() {
        let xml = r#"<pdf2xml><page><fontspec id="1" family="Example-Regular"/><text font="1">Z</text><text>=[</text></page></pdf2xml>"#;
        let math = r"Z = \begin{bmatrix} u & v \\ w & x \end{bmatrix}";
        assert!(Source::parse(xml).unwrap().regular_matrices(math));
        assert!(
            !Source::parse(&xml.replace(">Z<", "><b>Z</b><"))
                .unwrap()
                .regular_matrices(math)
        );
        assert!(
            !Source::parse(&xml.replace("Regular", "Unknown"))
                .unwrap()
                .regular_matrices(math)
        );
        assert!(
            !Source::parse(xml)
                .unwrap()
                .regular_matrices(&math.replace("Z", "Y"))
        );
    }

    #[test]
    fn source_weight_requires_unique_alignment() {
        let pdf = Source::parse(r#"<pdf2xml><page number="1"><text>convolutional layer <b>H</b> = Conv1D(<b>X</b>) outputs a matrix <i>W</i> ∼ (t,c′) in our example</text></page></pdf2xml>"#).unwrap();
        let input = r"convolutional layer $H = \text{Conv1D}(X)$ outputs a matrix $W \sim (t,c')$ in our example";
        let (out, _, proof) = repair(input, Some(&pdf));
        assert_eq!(proof.len(), 2);
        assert!(out.contains(r"\mathbf{H} = \text{Conv1D}(\mathbf{X})"));
        assert!(out.contains(r"$W \sim (t,c')$"));
        assert_eq!(repair(&out, Some(&pdf)).0, out);
        assert_eq!(repair(input, None).0, input);
        let duplicate=Source::parse("<pdf2xml><page><text>convolutional layer <b>H</b>=Conv1D(X) outputs a matrix</text><text>convolutional layer H=Conv1D(X) outputs a matrix</text></page></pdf2xml>").unwrap();
        assert_eq!(repair(input, Some(&duplicate)).0, input);
    }

    #[test]
    fn only_repair_certain_syntax_errors_in_math() {
        let good = r"$\mathbf{XW}$ $\bm{xy}$ $\boldsymbol{\Lambda}$ and `$\mathbf{x$`

```tex
$\mathbf{x$
```
";
        assert_eq!(repair(good, None).0, good);
        assert_eq!(
            repair(r"$\mathbf{X$ and $\bm{y$", None).0,
            r"$\mathbf{X}$ and $\bm{y}$"
        );
        assert_eq!(repair(r"$\mathbf{XY$ and $\mathbf{X+Y$", None).1, 0);
    }
}

#[test]
fn numeric_matrix_font_requires_unique_source() {
    let row = "<text><b>Q</b> = [1 2 3 4 5 6]</text>";
    let body = r"Q = \begin{bmatrix}1 & 2 & 3 \\ 4 & 5 & 6\end{bmatrix}";
    for count in 1..=2 {
        let xml = format!("<pdf2xml><page>{}</page></pdf2xml>", row.repeat(count));
        let source = Source::parse(&xml).unwrap();
        assert_eq!(matrix_symbol(body, &source).is_some(), count == 1);
        assert!(matrix_symbol(&body.replace("6", "7"), &source).is_none());
    }
}
