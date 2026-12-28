//! Pure-Rust layout-preserving PDF text and font-weight extraction powered by
//! `hayro-interpret` + `hayro-syntax`, replacing `pdftotext -layout` and
//! `pdftohtml -xml` with a single parallel in-process pass.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::Arc;

use hayro_interpret::font::{Glyph, GlyphRun};
use hayro_interpret::hayro_cmap::BfString;
use hayro_interpret::hayro_syntax::Pdf;
use hayro_interpret::hayro_syntax::content::TypedIter;
use hayro_interpret::hayro_syntax::content::ops::TypedInstruction;
use hayro_interpret::hayro_syntax::object::dict::keys;
use hayro_interpret::hayro_syntax::object::{Array, Dict, Name, Object};
use hayro_interpret::hayro_syntax::page::{Page, Resources};
use hayro_interpret::kurbo::{Affine, BezPath, Rect, Shape};
use hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, RectExt, SoftMask, TransformExt, interpret_page,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum MathAlphabet {
    #[default]
    Plain,
    Blackboard,
    Script,
    Fraktur,
}

impl MathAlphabet {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Plain => "plain",
            Self::Blackboard => "blackboard",
            Self::Script => "calligraphic",
            Self::Fraktur => "fraktur",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FontStyle {
    bold: bool,
    regular_matrix_font: bool,
    mono: bool,
    /// Draws digits as the numbered markers beside lines of code.
    marker: bool,
    alphabet: MathAlphabet,
}

#[derive(Default)]
pub(super) struct ExtractedFonts {
    pub text: String,
    pub bold: Vec<bool>,
    pub pages: Vec<usize>,
    pub regular: BTreeSet<usize>,
    /// Every printed character of each page.
    pub printed: Vec<Vec<Printed>>,
    /// Each page's width and height, in the units of the printed characters.
    pub sizes: Vec<(f32, f32)>,
    /// Pages, counted from 1, that are pictures with a machine reading laid under them. Their
    /// characters are not what the book prints, so `printed` has none.
    pub scanned: Vec<usize>,
}

/// One printed character in the order the PDF draws it, which TeX keeps close to the
/// order of the formula's source.
#[derive(Clone, Copy, Debug)]
pub(super) struct Printed {
    pub c: char,
    pub bold: bool,
    /// Set in a fixed-width typeface.
    pub mono: bool,
    pub alphabet: MathAlphabet,
    pub x: f32,
    pub y: f32,
    pub size: f32,
}

struct PageFonts {
    text: String,
    bold: Vec<bool>,
    regular: Vec<usize>,
    printed: Vec<Printed>,
    scanned: bool,
}
type PageOutput = (String, Option<PageFonts>);

pub(super) struct ExtractedPdf {
    pub layout: String,
    pub fonts: Option<ExtractedFonts>,
}

struct GlyphSpan {
    x: f64,
    x_end: f64,
    y: f64,
    size: f64,
    text_start: u32,
    text_len: u32,
}

fn compact_into(s: &str, out: &mut String) {
    for c in s.chars() {
        if c.is_whitespace() {
            continue;
        }
        match c {
            '−' => out.push('-'),
            '′' => out.push('\''),
            _ => out.push(c),
        }
    }
}

fn expand_ligature(c: char, out: &mut String) {
    match c {
        '\u{fb00}' => out.push_str("ff"),
        '\u{fb01}' => out.push_str("fi"),
        '\u{fb02}' => out.push_str("fl"),
        '\u{fb03}' => out.push_str("ffi"),
        '\u{fb04}' => out.push_str("ffl"),
        '\u{fb05}' | '\u{fb06}' => out.push_str("st"),
        other => out.push(other),
    }
}

fn classify_font(font_dict: &Dict<'_>) -> FontStyle {
    let base_name = font_dict
        .get::<Name<'_>>(keys::BASE_FONT)
        .map(|n| n.as_str().to_owned())
        .unwrap_or_default();
    let family = base_name
        .rsplit_once('+')
        .map_or(base_name.as_str(), |(_, rest)| rest);
    // A double-struck alphabet is no bold one.
    let lower = family
        .to_ascii_lowercase()
        .replace("blackboardbold", "blackboard");

    let mut weight: Option<i64> = None;
    let mut force_bold = false;
    let mut descriptor_flags = 0;
    let descriptor = font_dict.get::<Dict<'_>>(keys::FONT_DESC).or_else(|| {
        font_dict
            .get::<Array<'_>>(keys::DESCENDANT_FONTS)
            .and_then(|arr| arr.iter::<Dict<'_>>().next())
            .and_then(|desc| desc.get::<Dict<'_>>(keys::FONT_DESC))
    });
    if let Some(fd) = descriptor {
        weight = fd.get::<f64>(keys::FONT_WEIGHT).map(|v| v as i64);
        let flags = fd.get::<i64>(keys::FLAGS).unwrap_or(0);
        force_bold = (flags & (1 << 18)) != 0;
        descriptor_flags = flags;
    }

    let name_bold = lower.contains("bold")
        || lower.contains("semibold")
        || lower.contains("demi")
        || lower.contains("black")
        || lower.contains("heavy")
        || lower.contains("cmbx")
        || [
            "cmbsy", "cmmib", "lmmib", "lmbx", "sfbx", "sfbi", "ecbx", "ecbi", "eurb", "eufb",
            "eusb", "txbmi", "txbsy",
        ]
        .iter()
        .any(|name| lower.contains(name))
        // The heavier cut of the free Times.
        || lower.contains("-medi") && !lower.contains("-medium")
        || lower.ends_with("-b")
        || lower.ends_with("_b");
    let bold = match weight {
        Some(w) if w >= 600 => true,
        Some(w) if w > 0 && w < 600 && !lower.contains("cmbx") => force_bold,
        _ => force_bold || name_bold,
    };

    let bold = bold && !lower.contains("blackboard");

    let is_cmmi = family
        .strip_prefix("CMMI")
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
    let regular_matrix_font = !bold && (is_cmmi || family.ends_with("-Regular"));

    // A fixed-width typeface, as books set code in.
    // Many PDFs leave the flag out, but a typeface whose every letter is equally wide shows
    // in its widths. A dozen digits alone would not prove it.
    let equal = font_dict
        .get::<Array<'_>>(keys::WIDTHS)
        .is_some_and(|widths| {
            let widths: Vec<f64> = widths.iter::<f64>().filter(|w| *w > 0.0).collect();
            widths.len() >= 14 && widths.iter().all(|w| (w - widths[0]).abs() < 0.5)
        });
    let fixed = descriptor_flags & 1 != 0 || equal;
    let mono = fixed
        || [
            "mono",
            "courier",
            "typewriter",
            "cmtt",
            "sftt",
            "ectt",
            "cmsltt",
            "lmtt",
            "consol",
            "menlo",
            "monaco",
            "inconsolata",
            "sourcecode",
            "firacode",
            "nimbusmon",
            "txtt",
            "pcrr",
        ]
        .iter()
        .any(|name| lower.contains(name));

    let alphabet = if lower.contains("blackboard")
        || lower.contains("doublestruck")
        || ["msbm", "bbm", "dsrom", "bbold", "mathbb"]
            .iter()
            .any(|name| lower.contains(name))
    {
        MathAlphabet::Blackboard
    } else if ["eufm", "eufb", "fraktur", "frak"]
        .iter()
        .any(|name| lower.contains(name))
    {
        MathAlphabet::Fraktur
    } else if ["eusm", "eusb", "rsfs", "callig", "cmsy"]
        .iter()
        .any(|name| lower.contains(name))
    {
        MathAlphabet::Script
    } else {
        MathAlphabet::Plain
    };

    FontStyle {
        bold,
        regular_matrix_font,
        mono,
        marker: lower.contains("annotation"),
        alphabet,
    }
}

fn collect_font_runs<'a>(
    ops: TypedIter<'a>,
    resources: &Resources<'a>,
    out: &mut Vec<FontStyle>,
    font_cache: &mut HashMap<Vec<u8>, FontStyle>,
    depth: u8,
) {
    if depth > 16 {
        return;
    }
    let mut stack: Vec<(FontStyle, bool)> = Vec::new();
    let mut current = FontStyle::default();
    let mut fill_and_stroke = false;
    let mut iter = ops;
    while let Some(op) = iter.next() {
        match op {
            TypedInstruction::SaveState(_) => stack.push((current, fill_and_stroke)),
            TypedInstruction::RestoreState(_) => {
                if let Some((f, fs)) = stack.pop() {
                    current = f;
                    fill_and_stroke = fs;
                }
            }
            TypedInstruction::TextRenderingMode(r) => {
                fill_and_stroke = matches!(r.0.as_i64(), 2 | 6);
            }
            TypedInstruction::TextFont(tf) => {
                let raw_name = tf.0.as_str().as_bytes();
                let style = if depth == 0 {
                    if let Some(&cached) = font_cache.get(raw_name) {
                        cached
                    } else {
                        let resolved = resources
                            .get_font(tf.0)
                            .map(|d| classify_font(&d))
                            .unwrap_or_default();
                        font_cache.insert(raw_name.to_vec(), resolved);
                        resolved
                    }
                } else {
                    resources
                        .get_font(tf.0)
                        .map(|d| classify_font(&d))
                        .unwrap_or_default()
                };
                current = style;
            }
            TypedInstruction::ShowText(s) => {
                if !s.0.as_bytes().is_empty() {
                    out.push(current);
                    if fill_and_stroke {
                        out.push(current);
                    }
                }
            }
            TypedInstruction::NextLineAndShowText(s) => {
                if !s.0.as_bytes().is_empty() {
                    out.push(current);
                    if fill_and_stroke {
                        out.push(current);
                    }
                }
            }
            TypedInstruction::ShowTextWithParameters(s) => {
                if !s.2.as_bytes().is_empty() {
                    out.push(current);
                    if fill_and_stroke {
                        out.push(current);
                    }
                }
            }
            TypedInstruction::ShowTexts(arr) => {
                let has_bytes = arr
                    .0
                    .iter::<Object<'_>>()
                    .any(|obj| matches!(obj, Object::String(s) if !s.as_bytes().is_empty()));
                if has_bytes {
                    out.push(current);
                    if fill_and_stroke {
                        out.push(current);
                    }
                }
            }
            TypedInstruction::XObject(x) => {
                if let Some(stream) = resources.get_x_object(x.0)
                    && stream
                        .dict()
                        .get::<Name<'_>>(keys::SUBTYPE)
                        .is_some_and(|n| n.as_str() == "Form")
                    && let Ok(decoded) = stream.decoded()
                {
                    let child_res = stream
                        .dict()
                        .get::<Dict<'_>>(keys::RESOURCES)
                        .map(Resources::new);
                    let res_ref = child_res.as_ref().unwrap_or(resources);
                    let mut child_cache = HashMap::new();
                    collect_font_runs(
                        TypedIter::new(&decoded),
                        res_ref,
                        out,
                        &mut child_cache,
                        depth + 1,
                    );
                }
            }
            _ => {}
        }
    }
}

struct CombinedDevice<'f> {
    glyphs: Vec<GlyphSpan>,
    glyph_text: String,
    run_compact: String,
    last_text: String,
    last_pos: Option<(f64, f64)>,
    font_styles: Option<&'f [FontStyle]>,
    run_idx: usize,
    page_text: String,
    page_bold: Vec<bool>,
    page_regular: Vec<usize>,
    printed: Vec<Printed>,
    runs_aligned: bool,
    /// Whether each clip in force leaves no room for a letter to show.
    hidden: Vec<bool>,
    /// The page's width times its height.
    area: f64,
    /// How many characters show on the page, and how many do not.
    shown: usize,
    unseen: usize,
}

impl<'f> CombinedDevice<'f> {
    fn new(font_styles: Option<&'f [FontStyle]>, area: f64) -> Self {
        Self {
            glyphs: Vec::new(),
            glyph_text: String::new(),
            run_compact: String::new(),
            last_text: String::new(),
            last_pos: None,
            font_styles,
            run_idx: 0,
            page_text: String::new(),
            page_bold: Vec::new(),
            page_regular: Vec::new(),
            printed: Vec::new(),
            runs_aligned: font_styles.is_some(),
            hidden: Vec::new(),
            area,
            shown: 0,
            unseen: 0,
        }
    }

    fn push_piece(&mut self, piece: &str, x: f64, y: f64, size: f64, advance: f64) {
        if piece.is_empty() {
            return;
        }
        if let Some((lx, ly)) = self.last_pos
            && self.last_text == piece
            && (x - lx).abs() < size * 0.05
            && (y - ly).abs() < size * 0.05
        {
            return;
        }
        self.last_text.clear();
        self.last_text.push_str(piece);
        self.last_pos = Some((x, y));
        if piece.chars().all(char::is_whitespace) {
            return;
        }
        let start = self.glyph_text.len();
        if piece
            .chars()
            .any(|c| c == '\n' || c == '\r' || ('\u{fb00}'..='\u{fb06}').contains(&c))
        {
            for c in piece.chars() {
                if c != '\n' && c != '\r' {
                    expand_ligature(c, &mut self.glyph_text);
                }
            }
        } else {
            self.glyph_text.push_str(piece);
        }
        let len = self.glyph_text.len() - start;
        if len == 0 {
            return;
        }
        let (Ok(text_start), Ok(text_len)) = (u32::try_from(start), u32::try_from(len)) else {
            self.glyph_text.truncate(start);
            return;
        };
        self.glyphs.push(GlyphSpan {
            x,
            x_end: x + advance,
            y,
            size,
            text_start,
            text_len,
        });
    }

    fn finish_layout(mut self) -> PageOutput {
        let layout = if self.glyphs.is_empty() {
            String::new()
        } else {
            self.glyphs
                .sort_by(|a, b| a.y.total_cmp(&b.y).then_with(|| a.x.total_cmp(&b.x)));

            let glyph_text = &self.glyph_text;
            let span_str = |g: &GlyphSpan| {
                &glyph_text[g.text_start as usize..(g.text_start + g.text_len) as usize]
            };
            let mut widths: Vec<f64> = self
                .glyphs
                .iter()
                .filter_map(|g| {
                    let per = (g.x_end - g.x) / span_str(g).chars().count().max(1) as f64;
                    (per > 1.0 && per < g.size * 1.5).then_some(per)
                })
                .collect();
            let col_width = if widths.is_empty() {
                5.0
            } else {
                let mid = widths.len() / 2;
                widths.select_nth_unstable_by(mid, f64::total_cmp);
                widths[mid].max(2.0)
            };
            let min_x = self
                .glyphs
                .iter()
                .map(|g| g.x)
                .fold(f64::INFINITY, f64::min);

            let mut rows: Vec<(f64, f64, Vec<GlyphSpan>)> = Vec::new();
            for g in self.glyphs {
                if let Some(last) = rows.last_mut()
                    && (g.y - last.0).abs() <= (last.1 * 0.35).max(1.5)
                {
                    let count = last.2.len() as f64;
                    last.0 = (last.0 * count + g.y) / (count + 1.0);
                    last.1 = last.1.max(g.size);
                    last.2.push(g);
                } else {
                    rows.push((g.y, g.size, vec![g]));
                }
            }

            let mut out = String::with_capacity(self.glyph_text.len() + rows.len() * 8);
            let mut line = String::new();
            let mut prev_y: Option<(f64, f64)> = None;
            for (row_y, row_size, mut glyphs) in rows {
                if let Some((py, psize)) = prev_y
                    && row_y - py > psize.max(row_size) * 1.85
                {
                    out.push('\n');
                }
                glyphs.sort_by(|a, b| a.x.total_cmp(&b.x));
                line.clear();
                let first_x = glyphs[0].x;
                let lead_cols = ((first_x - min_x) / col_width).round().max(0.0) as usize;
                if lead_cols > 0 {
                    line.extend(std::iter::repeat_n(' ', lead_cols.min(120)));
                }
                let mut pen_x = first_x;
                let mut last_size = glyphs[0].size;
                for g in glyphs {
                    let dx = g.x - pen_x;
                    if dx > (last_size * 0.16).max(0.4) {
                        let spaces = if dx > last_size * 1.4 {
                            ((dx / col_width).round() as usize).clamp(2, 80)
                        } else {
                            1
                        };
                        line.extend(std::iter::repeat_n(' ', spaces));
                    }
                    line.push_str(span_str(&g));
                    pen_x = pen_x.max(g.x_end);
                    last_size = g.size;
                }
                out.push_str(line.trim_end());
                out.push('\n');
                prev_y = Some((row_y, row_size));
            }
            out
        };

        let fonts = if let Some(styles) = self.font_styles
            && self.runs_aligned
            && self.run_idx == styles.len()
        {
            Some(PageFonts {
                scanned: self.unseen > self.shown,
                text: self.page_text,
                bold: self.page_bold,
                regular: self.page_regular,
                printed: self.printed,
            })
        } else {
            None
        };
        (layout, fonts)
    }
}

impl<'a> Device<'a> for CombinedDevice<'_> {
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}
    fn push_clip_path(&mut self, clip: &ClipPath) {
        self.push_clip_rect(&clip.path.bounding_box());
    }
    fn push_clip_rect(&mut self, clip: &Rect) {
        // Web pages keep a copy of each formula for screen readers in a box of one pixel.
        self.hidden.push(clip.width() < 2.5 && clip.height() < 2.5);
    }
    fn push_transparency_group(&mut self, _: f32, _: Option<SoftMask<'a>>, _: BlendMode) {}
    fn draw_image(&mut self, image: Image<'a, '_>, props: ImageDrawProps<'a>) {
        // A picture of the whole page covers the text drawn before it.
        let whole = Rect::new(0.0, 0.0, image.width().into(), image.height().into());
        let covered = props.transform.transform_rect_bbox(whole).area();
        if matches!(image, Image::Raster(_)) && covered > self.area * 0.8 {
            self.unseen += std::mem::take(&mut self.shown);
        }
    }
    fn pop_clip(&mut self) {
        self.hidden.pop();
    }
    fn pop_transparency_group(&mut self) {}

    fn draw_glyph_run(&mut self, run: &GlyphRun<'_, 'a>, props: DrawProps<'a>, mode: &DrawMode) {
        let style = self.font_styles.and_then(|styles| {
            let s = styles.get(self.run_idx).copied();
            if s.is_none() {
                self.runs_aligned = false;
            }
            self.run_idx += 1;
            s
        });
        let mut buf = [0u8; 4];
        let track_compact = style.is_some();
        if track_compact {
            self.run_compact.clear();
        }
        if self.hidden.contains(&true) {
            return;
        }
        let count = match mode {
            DrawMode::Invisible => &mut self.unseen,
            _ => &mut self.shown,
        };
        *count += run.glyphs().len();
        for glyph in run.glyphs() {
            let t: Affine = props.transform * glyph.transform();
            let [a, b, c, d, x, y] = t.as_coeffs();
            let scale = (a * a + b * b).sqrt().max((c * c + d * d).sqrt());
            let size = (scale * 1000.0).max(1.0);
            let unicode = glyph.as_unicode();
            if let Some(st) = style {
                let mut print = |c: char| {
                    let c = match c.to_digit(10) {
                        Some(n @ 1..=9) if st.marker => {
                            char::from_u32('①' as u32 + n - 1).unwrap_or(c)
                        }
                        // Past nine the typeface has them under its letters.
                        None if st.marker && c.is_ascii_lowercase() => {
                            char::from_u32('⑩' as u32 + c as u32 - 'a' as u32).unwrap_or(c)
                        }
                        _ => c,
                    };
                    let alphabet = match st.alphabet {
                        MathAlphabet::Script if !c.is_ascii_uppercase() => MathAlphabet::Plain,
                        MathAlphabet::Blackboard | MathAlphabet::Fraktur
                            if !c.is_ascii_alphabetic() =>
                        {
                            MathAlphabet::Plain
                        }
                        other => other,
                    };
                    self.printed.push(Printed {
                        c,
                        bold: st.bold,
                        mono: st.mono,
                        alphabet,
                        x: x as f32,
                        y: y as f32,
                        size: size as f32,
                    });
                };
                match &unicode {
                    Some(BfString::Char(c)) => print(*c),
                    Some(BfString::String(s)) => s.chars().for_each(&mut print),
                    None => print(char::REPLACEMENT_CHARACTER),
                }
            }
            let Some(unicode) = unicode else {
                continue;
            };
            let piece: &str = match &unicode {
                BfString::Char(c) => c.encode_utf8(&mut buf),
                BfString::String(s) => s.as_str(),
            };
            if track_compact {
                compact_into(piece, &mut self.run_compact);
            }
            let width = match &**glyph {
                Glyph::Outline(g) => g.advance_width(),
                Glyph::Type3(g) => g.advance_width(),
            };
            let advance = width
                .map_or(size * 0.5, |w| (w as f64) * scale)
                .max(size * 0.1);
            self.push_piece(piece, x, y, size, advance);
        }
        if let Some(st) = style
            && !self.run_compact.is_empty()
        {
            if st.regular_matrix_font
                && self.run_compact.len() == 1
                && self.run_compact.as_bytes()[0].is_ascii_uppercase()
            {
                self.page_regular.push(self.page_text.len());
            }
            self.page_text.push_str(&self.run_compact);
            self.page_bold.resize(self.page_text.len(), st.bold);
        }
    }
}

fn extract_page<'a>(page: &Page<'a>, cache: &InterpreterCache<'a>, want_fonts: bool) -> PageOutput {
    let font_styles = want_fonts.then(|| {
        let mut styles = Vec::new();
        let mut fcache = HashMap::new();
        collect_font_runs(
            page.typed_operations(),
            page.resources(),
            &mut styles,
            &mut fcache,
            0,
        );
        styles
    });
    let mut context = Context::new(
        page.initial_transform(true).to_kurbo(),
        page.intersected_crop_box().to_kurbo(),
        cache,
        page.xref(),
        InterpreterSettings::default(),
    );
    let (width, height) = page.render_dimensions();
    let area = f64::from(width) * f64::from(height);
    let mut device = CombinedDevice::new(font_styles.as_deref(), area);
    interpret_page(page, &mut context, &mut device);
    device.finish_layout()
}

pub(super) fn extract_from_bytes(bytes: Vec<u8>, want_fonts: bool) -> Option<ExtractedPdf> {
    let pdf = Pdf::new(Arc::new(bytes)).ok()?;
    let pages = pdf.pages();
    let count = pages.len();
    if count == 0 {
        return Some(ExtractedPdf {
            layout: String::new(),
            fonts: want_fonts.then(ExtractedFonts::default),
        });
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(count)
        .min(8);
    let page_results: Vec<PageOutput> = if workers <= 1 || count < 8 {
        let cache = InterpreterCache::new();
        pages
            .iter()
            .map(|p| extract_page(p, &cache, want_fonts))
            .collect()
    } else {
        let mut results = Vec::with_capacity(workers);
        std::thread::scope(|s| {
            let handles: Vec<_> = pages
                .chunks(count.div_ceil(workers))
                .map(|chunk| {
                    s.spawn(move || {
                        let cache = InterpreterCache::new();
                        chunk
                            .iter()
                            .map(|page| extract_page(page, &cache, want_fonts))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            for h in handles {
                if let Ok(local) = h.join() {
                    results.push(local);
                }
            }
        });
        results.into_iter().flatten().collect()
    };

    let mut layout_parts = Vec::with_capacity(page_results.len());
    let mut fonts = want_fonts.then(ExtractedFonts::default);
    for (layout, page_font) in page_results {
        layout_parts.push(layout);
        if let Some(f) = fonts.as_mut() {
            if let Some(page) = page_font {
                let base = f.text.len();
                f.pages.push(base);
                if page.scanned {
                    f.scanned.push(f.pages.len());
                    f.printed.push(Vec::new());
                } else {
                    f.printed.push(page.printed);
                    f.text.push_str(&page.text);
                    f.bold.extend(page.bold);
                    f.regular.extend(page.regular.iter().map(|off| base + off));
                }
                f.text.push('\0');
                f.bold.push(false);
            } else {
                fonts = None;
            }
        }
    }
    if let Some(f) = fonts.as_mut() {
        f.sizes = pages.iter().map(|p| p.render_dimensions()).collect();
    }
    let total_len: usize =
        layout_parts.iter().map(String::len).sum::<usize>() + layout_parts.len().saturating_sub(1);
    let mut layout = String::with_capacity(total_len);
    for (i, part) in layout_parts.iter().enumerate() {
        if i > 0 {
            layout.push('\x0c');
        }
        layout.push_str(part);
    }
    Some(ExtractedPdf { layout, fonts })
}

pub(super) fn extract_layout(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    extract_from_bytes(bytes, false).map(|r| r.layout)
}

pub(super) fn extract_with_fonts(path: &Path) -> Option<ExtractedPdf> {
    let bytes = std::fs::read(path).ok()?;
    extract_from_bytes(bytes, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_two_page_pdf_with_form_feed() {
        let extracted = extract_from_bytes(crate::pdf_search::tests::two_page_pdf(), true).unwrap();
        let pages: Vec<&str> = extracted.layout.split('\x0c').collect();
        assert_eq!(
            pages.len(),
            2,
            "expected 2 pages separated by form feed: {:?}",
            extracted.layout
        );
        assert!(!pages[0].trim().is_empty());
        assert!(!pages[1].trim().is_empty());
    }
}
