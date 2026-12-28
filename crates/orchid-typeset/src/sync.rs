//! Between a Typst file and its pages: where a spot in the text shows on
//! them (forward), and which spot in the text a point on a page shows
//! (backward). Read from the laid-out frames: every glyph carries the span
//! of the syntax node it came from.

use std::collections::HashMap;
use std::ops::Range;

use typst::WorldExt;
use typst::layout::{Abs, Frame, FrameItem, Point, Transform};
use typst::syntax::{LinkedNode, Side, Source, Span};
use typst::text::TextItem;
use typst_layout::PagedDocument;

use super::{PageBox, PagePlace, SourcePlace};

/// A run of glyphs (or an image) on a page, from one span of the main file.
#[derive(Debug, Clone)]
struct Piece {
    page: usize,
    /// Its box, in points from the page's top-left corner.
    bounds: Bounds,
    /// What it shows in the file, in bytes.
    range: Range<usize>,
    /// For glyphs: where each starts and ends across the page (x), and the
    /// file's byte where each starts and ends.
    glyphs: Vec<(f64, f64, usize, usize)>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Bounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl Bounds {
    /// The box holding `points`.
    fn around(points: impl IntoIterator<Item = Point>) -> Bounds {
        let mut bounds = Bounds {
            left: f64::INFINITY,
            top: f64::INFINITY,
            right: f64::NEG_INFINITY,
            bottom: f64::NEG_INFINITY,
        };
        for point in points {
            let (x, y) = (point.x.to_pt(), point.y.to_pt());
            bounds.left = bounds.left.min(x);
            bounds.right = bounds.right.max(x);
            bounds.top = bounds.top.min(y);
            bounds.bottom = bounds.bottom.max(y);
        }
        bounds
    }

    /// The page box of the frame's rectangle from `min` to `max`, once the
    /// frame is placed by `at`.
    fn placed(min: Point, max: Point, at: Transform) -> Bounds {
        let corners = [min, Point::new(max.x, min.y), Point::new(min.x, max.y), max];
        Bounds::around(corners.map(|corner| corner.transform(at)))
    }

    fn union(self, other: Bounds) -> Bounds {
        Bounds {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }

    /// How far `(x, y)` is from the box: 0 inside it.
    fn distance(self, x: f64, y: f64) -> f64 {
        let dx = (self.left - x).max(x - self.right).max(0.0);
        let dy = (self.top - y).max(y - self.bottom).max(0.0);
        dx.hypot(dy)
    }
}

/// A point on a page further than this (in points) from any text shows nothing.
const NEAR: f64 = 36.0;

/// Owned span-to-range map for the main source file, cached across clicks
/// until the source text changes.
pub(super) struct SpanMap(HashMap<Span, Range<usize>>);

impl SpanMap {
    pub(super) fn new(source: &Source) -> SpanMap {
        let mut ranges = HashMap::new();
        let mut stack = vec![LinkedNode::new(source.root())];
        while let Some(node) = stack.pop() {
            if !node.span().is_detached() {
                ranges.insert(node.span(), node.range());
            }
            stack.extend(node.children());
        }
        SpanMap(ranges)
    }
}

/// Where each node of the main file is, by its span: looking one up in the
/// tree walks it, and a page has thousands of glyphs.
struct Spans<'a> {
    world: &'a dyn typst::World,
    source: &'a Source,
    ranges: &'a SpanMap,
}

impl<'a> Spans<'a> {
    fn new(world: &'a dyn typst::World, source: &'a Source, ranges: &'a SpanMap) -> Spans<'a> {
        Spans {
            world,
            source,
            ranges,
        }
    }

    /// What `span` covers in the main file; None for another file's.
    fn range(&self, span: Span) -> Option<Range<usize>> {
        if span.id() != Some(self.source.id()) {
            return None;
        }
        self.ranges
            .0
            .get(&span)
            .cloned()
            .or_else(|| self.world.range(span))
    }
}

/// Whether `range` falls inside any of the `allowed` outer ranges.
fn within(range: &Range<usize>, allowed: Option<&[Range<usize>]>) -> bool {
    match allowed {
        None => true,
        Some(list) => list
            .iter()
            .any(|a| range.start >= a.start && range.end <= a.end),
    }
}

/// The pieces of `document` that come from the main file (filtered to
/// `allowed` when given), page by page.
fn pieces(spans: &Spans, document: &PagedDocument, allowed: Option<&[Range<usize>]>) -> Vec<Piece> {
    let mut out = Vec::new();
    for (i, page) in document.pages().iter().enumerate() {
        // The PDF's page takes in the bleed around the frame.
        let origin = Transform::translate(page.bleed.left, page.bleed.top);
        walk(spans, &page.frame, origin, i + 1, allowed, &mut out);
    }
    out
}

fn walk(
    spans: &Spans,
    frame: &Frame,
    ts: Transform,
    page: usize,
    allowed: Option<&[Range<usize>]>,
    out: &mut Vec<Piece>,
) {
    for (pos, item) in frame.items() {
        let at = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                let inner = at.pre_concat(group.transform);
                walk(spans, &group.frame, inner, page, allowed, out);
            }
            FrameItem::Text(text) => walk_text(spans, text, at, page, allowed, out),
            FrameItem::Image(_, size, span) => {
                out.extend(image_piece(
                    spans,
                    size.to_point(),
                    *span,
                    at,
                    page,
                    allowed,
                ));
            }
            FrameItem::Shape(..) | FrameItem::Link(..) | FrameItem::Tag(_) => {}
        }
    }
}

/// The glyphs of `text`, placed by `at`: one piece per run of glyphs from
/// one span of the main file.
fn walk_text(
    spans: &Spans,
    text: &TextItem,
    at: Transform,
    page: usize,
    allowed: Option<&[Range<usize>]>,
    out: &mut Vec<Piece>,
) {
    let metrics = text.font.metrics();
    let top = -metrics.ascender.at(text.size);
    let bottom = -metrics.descender.at(text.size);
    let mut x = Abs::zero();
    let mut run: Option<Piece> = None;
    let mut last_span: Option<(Span, Option<Range<usize>>)> = None;

    for glyph in &text.glyphs {
        let (span, offset) = glyph.span;
        let advance = glyph.x_advance.at(text.size);
        let from = x + glyph.x_offset.at(text.size);
        x += advance;

        let resolved = match &last_span {
            Some((prev, cached)) if *prev == span => cached.clone(),
            _ => {
                let looked_up = spans.range(span).filter(|r| within(r, allowed));
                last_span = Some((span, looked_up.clone()));
                looked_up
            }
        };
        let Some(range) = resolved else {
            out.extend(run.take());
            continue;
        };
        let min = Point::new(from, top);
        let max = Point::new(from + advance, bottom);
        let bounds = Bounds::placed(min, max, at);
        let start = (range.start + offset as usize).min(range.end);
        let end = (start + glyph.range().len()).min(range.end).max(start);
        let glyph_at = (bounds.left, bounds.right, start, end);

        if let Some(piece) = run.as_mut().filter(|piece| piece.range == range) {
            piece.bounds = piece.bounds.union(bounds);
            piece.glyphs.push(glyph_at);
            continue;
        }
        out.extend(run.take());
        run = Some(Piece {
            page,
            bounds,
            range,
            glyphs: vec![glyph_at],
        });
    }
    out.extend(run);
}

/// An image of `size`, placed by `at`; None when it isn't from the main file.
fn image_piece(
    spans: &Spans,
    size: Point,
    span: Span,
    at: Transform,
    page: usize,
    allowed: Option<&[Range<usize>]>,
) -> Option<Piece> {
    let range = spans.range(span).filter(|r| within(r, allowed))?;
    Some(Piece {
        page,
        bounds: Bounds::placed(Point::zero(), size, at),
        range,
        glyphs: Vec::new(),
    })
}

/// Byte range of the outermost non-root ancestor of `node` (None if `node` is root).
fn outermost_range(mut node: LinkedNode) -> Option<Range<usize>> {
    node.parent()?;
    while let Some(parent) = node.parent() {
        if parent.parent().is_none() {
            break;
        }
        node = parent.clone();
    }
    Some(node.range())
}

/// Where the text at byte `cursor` of `source` shows in `document`: the
/// pieces made by the smallest syntax node around the cursor that made any,
/// on the first page they're on. None when only the whole file would do
/// (a blank line, code that shows nothing).
pub(super) fn forward(
    world: &dyn typst::World,
    document: &PagedDocument,
    source: &Source,
    span_map: &SpanMap,
    cursor: usize,
) -> Option<PagePlace> {
    let root = LinkedNode::new(source.root());
    let leaves = [
        root.leaf_at(cursor, Side::After),
        root.leaf_at(cursor, Side::Before),
    ];
    let mut allowed: Vec<Range<usize>> = Vec::with_capacity(2);
    for leaf in leaves.iter().flatten() {
        if let Some(r) = outermost_range(leaf.clone())
            && !allowed.contains(&r)
        {
            allowed.push(r);
        }
    }
    if allowed.is_empty() {
        return None;
    }
    let pieces = pieces(
        &Spans::new(world, source, span_map),
        document,
        Some(&allowed),
    );
    // The node the cursor is in, or the one it's just after; the deepest
    // that shows something wins.
    let mut best: Option<(usize, Vec<&Piece>)> = None;
    for leaf in leaves.into_iter().flatten() {
        let Some((size, shown)) = shown_from(leaf, &pieces) else {
            continue;
        };
        if best.as_ref().is_none_or(|(had, _)| size < *had) {
            best = Some((size, shown));
        }
    }
    let (_, shown) = best?;
    // Within a run of text, the word the cursor is in.
    let word = word_at(source.text(), cursor);
    let words: Vec<(usize, Bounds)> = shown
        .iter()
        .filter_map(|p| {
            let glyphs = p
                .glyphs
                .iter()
                .filter(|g| g.2 >= word.start && g.3 <= word.end && g.3 > g.2);
            let (left, right) = glyphs.fold((f64::INFINITY, f64::NEG_INFINITY), |(l, r), g| {
                (l.min(g.0), r.max(g.1))
            });
            (left < right).then_some((
                p.page,
                Bounds {
                    left,
                    right,
                    ..p.bounds
                },
            ))
        })
        .collect();
    let found = if words.is_empty() {
        shown.iter().map(|p| (p.page, p.bounds)).collect()
    } else {
        words
    };
    let page = found[0].0;
    let mut boxes: Vec<Bounds> = Vec::new();
    for (_, bounds) in found.into_iter().filter(|(p, _)| *p == page) {
        // Pieces on one line make one box.
        match boxes.iter_mut().find(|b| same_line(**b, bounds)) {
            Some(line) => *line = line.union(bounds),
            None => boxes.push(bounds),
        }
    }
    Some(PagePlace {
        page: page as u32,
        boxes: boxes
            .into_iter()
            .map(|b| PageBox {
                x: b.left,
                y: b.top,
                width: b.right - b.left,
                height: b.bottom - b.top,
            })
            .collect(),
    })
}

/// The pieces made by `node`, or by the nearest node above it that made any,
/// with that node's size in bytes. None when only the whole file made any.
fn shown_from<'p>(mut node: LinkedNode, pieces: &'p [Piece]) -> Option<(usize, Vec<&'p Piece>)> {
    // Up to the whole file, which isn't a place.
    while let Some(parent) = node.parent().cloned() {
        let range = node.range();
        let shown: Vec<&Piece> = pieces
            .iter()
            .filter(|piece| piece.range.start >= range.start && piece.range.end <= range.end)
            .collect();
        if !shown.is_empty() {
            return Some((range.len(), shown));
        }
        node = parent;
    }
    None
}

/// The word (letters and digits) at byte `cursor` of `text`, or just
/// before it; empty when the cursor is at neither.
fn word_at(text: &str, cursor: usize) -> Range<usize> {
    let cursor = cursor.min(text.len());
    let letter = |c: char| c.is_alphanumeric();
    let start = text[..cursor]
        .char_indices()
        .rev()
        .take_while(|&(_, c)| letter(c))
        .last()
        .map_or(cursor, |(i, _)| i);
    let end = text[cursor..]
        .char_indices()
        .find(|&(_, c)| !letter(c))
        .map_or(text.len(), |(i, _)| cursor + i);
    start..end
}

/// Whether two boxes sit on one line: they overlap by most of the shorter's height.
fn same_line(a: Bounds, b: Bounds) -> bool {
    let overlap = a.bottom.min(b.bottom) - a.top.max(b.top);
    overlap > 0.5 * (a.bottom - a.top).min(b.bottom - b.top)
}

struct Nearest {
    dist: f64,
    byte: usize,
}

impl Nearest {
    fn consider(&mut self, bounds: Bounds, x: f64, y: f64, byte: usize) {
        let dist = bounds.distance(x, y);
        if dist <= NEAR && dist.total_cmp(&self.dist).is_lt() {
            self.dist = dist;
            self.byte = byte;
        }
    }
}

fn walk_nearest(spans: &Spans, frame: &Frame, ts: Transform, x: f64, y: f64, best: &mut Nearest) {
    for (pos, item) in frame.items() {
        let at = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                let inner = at.pre_concat(group.transform);
                walk_nearest(spans, &group.frame, inner, x, y, best);
            }
            FrameItem::Text(text) => walk_text_nearest(spans, text, at, x, y, best),
            FrameItem::Image(_, size, span) => {
                if let Some(range) = spans.range(*span) {
                    let bounds = Bounds::placed(Point::zero(), size.to_point(), at);
                    best.consider(bounds, x, y, range.start);
                }
            }
            FrameItem::Shape(..) | FrameItem::Link(..) | FrameItem::Tag(_) => {}
        }
    }
}

fn walk_text_nearest(
    spans: &Spans,
    text: &TextItem,
    at: Transform,
    x: f64,
    y: f64,
    best: &mut Nearest,
) {
    let metrics = text.font.metrics();
    let top = -metrics.ascender.at(text.size);
    let bottom = -metrics.descender.at(text.size);
    let mut cursor_x = Abs::zero();
    // Active run for one span: (bounds, range, closest_glyph_dx, closest_glyph_byte)
    let mut run: Option<(Bounds, Range<usize>, f64, usize)> = None;
    let mut last_span: Option<(Span, Option<Range<usize>>)> = None;

    let flush = |run: &mut Option<(Bounds, Range<usize>, f64, usize)>, best: &mut Nearest| {
        if let Some((bounds, _, _, byte)) = run.take() {
            best.consider(bounds, x, y, byte);
        }
    };

    for glyph in &text.glyphs {
        let (span, offset) = glyph.span;
        let advance = glyph.x_advance.at(text.size);
        let from = cursor_x + glyph.x_offset.at(text.size);
        cursor_x += advance;

        let resolved = match &last_span {
            Some((prev, cached)) if *prev == span => cached.clone(),
            _ => {
                let looked_up = spans.range(span);
                last_span = Some((span, looked_up.clone()));
                looked_up
            }
        };
        let Some(range) = resolved else {
            flush(&mut run, best);
            continue;
        };
        let bounds = Bounds::placed(
            Point::new(from, top),
            Point::new(from + advance, bottom),
            at,
        );
        let start = (range.start + offset as usize).min(range.end);
        let end = (start + glyph.range().len()).min(range.end).max(start);
        let g_dx = (bounds.left - x).max(x - bounds.right).max(0.0);
        let g_byte = if x > (bounds.left + bounds.right) / 2.0 {
            end
        } else {
            start
        };

        if let Some((r_bounds, r_range, r_dx, r_byte)) = run.as_mut()
            && *r_range == range
        {
            *r_bounds = r_bounds.union(bounds);
            if g_dx.total_cmp(r_dx).is_lt() {
                *r_dx = g_dx;
                *r_byte = g_byte;
            }
            continue;
        }
        flush(&mut run, best);
        run = Some((bounds, range, g_dx, g_byte));
    }
    flush(&mut run, best);
}

/// The spot in `source` that page `page` (1-based) shows at `(x, y)`
/// (points from its top-left corner): the glyph there, or the nearest; the
/// caret goes on the side of it nearer the point. None when no text from
/// the file is near.
pub(super) fn backward(
    world: &dyn typst::World,
    document: &PagedDocument,
    source: &Source,
    span_map: &SpanMap,
    page: usize,
    x: f64,
    y: f64,
) -> Option<SourcePlace> {
    let doc_page = document.pages().get(page.checked_sub(1)?)?;
    let spans = Spans::new(world, source, span_map);
    let origin = Transform::translate(doc_page.bleed.left, doc_page.bleed.top);
    let mut best = Nearest {
        dist: f64::INFINITY,
        byte: 0,
    };
    walk_nearest(&spans, &doc_page.frame, origin, x, y, &mut best);
    if !best.dist.is_finite() {
        return None;
    }
    let byte = best.byte;
    let lines = source.lines();
    let line = lines.byte_to_line(byte)?;
    let column = lines.byte_to_utf16(byte)? - lines.byte_to_utf16(lines.line_to_byte(line)?)?;
    Some(SourcePlace {
        line: line as u32 + 1,
        column: Some(column as u32),
    })
}
