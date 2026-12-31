import {
  clientRectToLogical,
  getPageFrameBounds,
  normalizeCardinalRotation,
  type CardinalRotation,
  type FrameBounds,
} from "./geometry.ts";
import { hangingGlyph, mayHang, placeHangingGlyphs, type HangingGlyph } from "./hangingGlyphs.ts";
import { buildPageLayout, type RawPositionedRun } from "./layout.ts";
import { letterStops, letterWidth, loadedFont } from "./letters.ts";
import { graphemeOffsets } from "./text.ts";
import type {
  LayoutRun,
  LetterWidths,
  NormalizedRect,
  PageDomIndex,
  PageLayout,
  PdfTextItemLike,
  PdfTextStyles,
} from "./types.ts";

/** Where PDF.js puts the baseline inside a span: its fallback fonts all have an ascent near 0.8. */
const SPAN_BASELINE = 0.8;

/** Hebrew and Arabic: their letters are joined and reordered, so single widths don't add up. */
const RTL_LETTER_RE = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;

/**
 * Collect direct PDF.js text-layer spans without picking up nested highlight wrappers
 * (e.g. PDF.js TextHighlighter `<span class="highlight">`).
 */
function collectDirectTextSpans(textLayer: HTMLElement): HTMLElement[] {
  const spans: HTMLElement[] = [];
  // Without recursion: a PDF may nest marked content as deep as it likes
  let child = textLayer.firstElementChild;
  while (child) {
    const marked = child.classList.contains("markedContent");
    if (!marked && child.tagName === "SPAN") spans.push(child as HTMLElement);
    let next: Element | null = (marked && child.firstElementChild) || child.nextElementSibling;
    while (!next && child.parentElement && child.parentElement !== textLayer) {
      child = child.parentElement;
      next = child.nextElementSibling;
    }
    child = next;
  }
  return spans;
}

/**
 * Scrape a rendered PDF.js text layer into an immutable, DOM-free PageLayout PLUS a
 * separate PageDomIndex (discarded cleanly when the page unmounts).
 *
 * Handles:
 * - Multi-node spans split by PDF.js search highlighting (`TreeWalker(SHOW_TEXT)`).
 * - Optional 1:1 `textDivs` array for exact item-index alignment even with empty EOL items.
 * - Marked-content entries in `items` (maps textDiv ordinal -> real text item index).
 */
export function measurePageFromDom(
  page: number,
  textLayer: HTMLElement,
  pageElement: HTMLElement,
  options: {
    items?: readonly PdfTextItemLike[];
    styles?: PdfTextStyles;
    textDivs?: readonly HTMLElement[];
    letterWidths?: LetterWidths;
  } = {},
): { layout: PageLayout; dom: PageDomIndex } {
  const bounds = getPageFrameBounds(textLayer, pageElement);
  if (!(bounds.width > 0 && bounds.height > 0)) {
    return { layout: buildPageLayout(page, [], options.items), dom: { nodesByRun: new Map() } };
  }

  const mainRotation = normalizeCardinalRotation(Number(textLayer.dataset.mainRotation ?? 0));
  const doc = textLayer.ownerDocument;
  const measureRange = doc.createRange();

  // Map textDiv ordinal -> source item index, skipping marked-content entries without `str`.
  // PDF.js has a textDiv for an item without letters too, but leaves it out of the page
  const textItemIndices: number[] | null = options.items
    ? options.items.reduce<number[]>((acc, item, idx) => {
        if (options.textDivs ? typeof item?.str === "string" : item?.str) acc.push(idx);
        return acc;
      }, [])
    : null;

  const spanList: ReadonlyArray<{ element: HTMLElement; itemIndex: number }> = options.textDivs
    ? options.textDivs.map((element, ordinal) => ({
        element,
        itemIndex: textItemIndices?.[ordinal] ?? ordinal,
      }))
    : collectDirectTextSpans(textLayer).map((element, ordinal) => {
        const attr = element.dataset.itemIndex !== undefined ? Number(element.dataset.itemIndex) : NaN;
        const itemIndex = Number.isSafeInteger(attr) ? attr : (textItemIndices?.[ordinal] ?? ordinal);
        return { element, itemIndex };
      });

  const rawRuns: RawPositionedRun[] = [];
  const nodesByIdentity = new Map<string, Text>();
  const hanging = new Map<RawPositionedRun, HangingGlyph & { em: number }>();
  const logicalAspect = mainRotation % 180 === 0 ? bounds.height / bounds.width : bounds.width / bounds.height;

  for (const { element, itemIndex } of spanList) {
    if (!element.isConnected) continue;
    const ownRotate = parseFloat(element.style.getPropertyValue("--rotate")) || 0;
    const verticalSpan = Math.round(ownRotate / 90) % 2 !== 0;
    const rtl = element.dir === "rtl";
    const hasEOL = Boolean(options.items?.[itemIndex]?.hasEOL);
    let spanBox: DOMRect | null = null;
    let spanLogical: NormalizedRect | null | undefined;
    const getSpanBox = () => (spanBox ??= element.getBoundingClientRect());
    const getSpanLogical = () =>
      spanLogical !== undefined
        ? spanLogical
        : (spanLogical = clientRectToLogical(getSpanBox(), bounds, mainRotation));

    // Enumerate EVERY Text node descendant inside the span (preserves suffix text under search highlights!)
    const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let textNode = walker.nextNode() as Text | null;
    let sourceOffset = 0;

    while (textNode) {
      const data = textNode.data;
      const len = data.length;
      if (len > 0 && data.trim()) {
        measureRange.setStart(textNode, 0);
        measureRange.setEnd(textNode, len);
        const rangeBox = measureRange.getBoundingClientRect();
        const box = rangeBox.width > 0 && rangeBox.height > 0 ? rangeBox : getSpanBox();
        const logicalRect = clientRectToLogical(box, bounds, mainRotation);
        if (logicalRect) {
          const span = getSpanLogical();
          const raw: RawPositionedRun = {
            itemIndex,
            sourceOffset,
            text: data,
            hasEOL,
            rect: logicalRect,
            angle: ownRotate,
            rtl,
            ...(span ? { em: verticalSpan ? span.width : span.height } : {}),
          };
          rawRuns.push(raw);

          const item = options.items?.[itemIndex];
          const widthEm = item?.width && item.height ? item.width / item.height : 0;
          if (item?.str && item.fontName && widthEm > 0 && widthEm < Infinity && !rtl && ownRotate % 90 === 0 && !RTL_LETTER_RE.test(item.str)) {
            const font = { name: item.fontName, widthEm, widths: options.letterWidths };
            if (data === item.str) raw.font = font;
            else if (span) {
              // A search highlight has split the item up: this is the part of the line it's printed on
              const part = itemPart(item.str, font, sourceOffset, sourceOffset + len);
              if (part) {
                raw.rect = runPart({ rect: span, vertical: verticalSpan, angle: ownRotate, rtl }, part[0], part[1]);
                raw.font = { ...font, widthEm: widthEm * (part[1] - part[0]) };
              }
            }
          }
          const style = item?.fontName ? options.styles?.[item.fontName] : undefined;
          // The span box is one font size tall; a Range box adds the fallback font's own line gap.
          // PDF.js stretches a span to its true width only when it holds several characters,
          // so the width of a lone bracket comes from the item or stays unknown.
          const glyph =
            mayHang(data, style) && span
              ? hangingGlyph(data, item?.width && item.height ? item.width / item.height : undefined, style)
              : null;
          if (span && glyph) {
            hanging.set(raw, { ...glyph, em: verticalSpan ? span.width : span.height });
          }
          nodesByIdentity.set(`${itemIndex}:${sourceOffset}`, textNode);
        }
      }
      sourceOffset += len;
      textNode = walker.nextNode() as Text | null;
    }
  }

  if (hanging.size) placeHangingGlyphs(rawRuns, hanging, SPAN_BASELINE, logicalAspect);

  const layout = buildPageLayout(page, rawRuns, options.items, {
    mainRotation,
    viewportSize: { width: bounds.width, height: bounds.height },
  });

  const nodesByRun = new Map<number, Text>();
  for (const run of layout.runs) {
    const node = nodesByIdentity.get(`${run.itemIndex}:${run.sourceOffset}`);
    if (node) nodesByRun.set(run.runIndex, node);
  }

  return { layout, dom: { nodesByRun } };
}

/** Whether a run starts at its right end, or at its bottom when it is vertical. */
export const runsBackwards = (run: Pick<LayoutRun, "vertical" | "angle" | "rtl">): boolean => run.rtl !== (Math.round(run.angle / 90) % 4 === (run.vertical ? 3 : 2));

/** Widths of `letters` where the host knows them, null for one it doesn't. */
function knownWidths(font: NonNullable<LayoutRun["font"]>, letters: readonly string[]): (number | null)[] | null {
  const widths = font.widths?.()?.get(font.name);
  if (!widths) return null;
  return letters.map((letter) => {
    if (!letter.trim()) return 0;
    let sum = 0;
    // A letter and its accents
    for (const char of letter) {
      const width = widths.get(char);
      if (width === undefined) return null;
      sum += width;
    }
    return sum;
  });
}

/** Where the text between two offsets is on its line, from 0 to 1; null when some width isn't known. */
function itemPart(text: string, font: NonNullable<LayoutRun["font"]>, from: number, to: number): [number, number] | null {
  const letters = Array.from(text);
  const widths = knownWidths(font, letters);
  if (!widths || widths.includes(null)) return null;
  const stops = letterStops(letters, widths as number[], font.widthEm);
  const at = (offset: number) => stops[Array.from(text.slice(0, offset)).length];
  return at(to) > at(from) ? [at(from), at(to)] : null;
}

/** The part of a run between two points along its reading direction, each from 0 to 1. */
function runPart(run: Pick<LayoutRun, "rect" | "vertical" | "angle" | "rtl">, from: number, to: number): NormalizedRect {
  const { x, y, width, height } = run.rect;
  const start = runsBackwards(run) ? 1 - to : from;
  return run.vertical
    ? { x, y: y + height * start, width, height: height * (to - from) }
    : { x: x + width * start, y, width: width * (to - from), height };
}

/**
 * Box of every grapheme interval [offsets[i], offsets[i+1]]: placed by the PDF's own letter widths
 * when they are known, otherwise measured in the live text layer, otherwise spread evenly.
 * Caches `run.graphemeRects` only when every grapheme measured cleanly (or headless), so a partial
 * 0×0 transient measurement never becomes permanent.
 */
export function ensureGraphemeRects(
  run: LayoutRun,
  node?: Text | null,
  frameBounds?: FrameBounds,
  mainRotation: CardinalRotation = 0,
): { offsets: number[]; rects: NormalizedRect[] } {
  const offsets = (run.graphemeOffsets ??= graphemeOffsets(run.text));
  const count = Math.max(0, offsets.length - 1);
  // The live span of a hanging glyph sits above the ink that `run.rect` already covers.
  // One that the host has cut up in place no longer holds the run.
  const live = node?.isConnected && !run.hanging && node.length >= run.text.length ? node : null;
  const cached = run.graphemeRects?.length === count ? run.graphemeRects : null;
  if (cached && !(run.awaitsFont && live)) return { offsets, rects: cached };

  const letters = offsets.slice(0, count).map((offset, i) => run.text.slice(offset, offsets[i + 1]));
  const known = run.font && !run.hanging ? knownWidths(run.font, letters) : null;
  const face = !known && run.font && live ? loadedFont(live.ownerDocument, run.font.name) : null;
  if (cached && !known && !face) return { offsets, rects: cached };

  const frame = frameBounds && frameBounds.width > 0 && frameBounds.height > 0 ? frameBounds : null;
  const range = live && frame ? live.ownerDocument.createRange() : null;
  let allMeasured = true;
  const measure = (i: number): NormalizedRect | null => {
    if (!range) return null;
    range.setStart(live!, offsets[i]);
    range.setEnd(live!, offsets[i + 1]);
    const box = range.getBoundingClientRect();
    const logical = box.width > 0 || box.height > 0 ? clientRectToLogical(box, frame!, mainRotation) : null;
    if (!logical) allMeasured = false;
    return logical;
  };

  let rects: NormalizedRect[];
  if (known || face) {
    const { name, widthEm } = run.font!;
    const widths = letters.map((letter, i) => {
      const width = known ? known[i] : letterWidth(live!.ownerDocument, face!, name, letter);
      if (width !== null || !letter.trim()) return width ?? 0;
      // Not in the font under this character: the stand-in's width is the best guess
      const box = measure(i);
      const share = box ? (run.vertical ? box.height / run.rect.height : box.width / run.rect.width) : 1 / count;
      return share * widthEm;
    });
    const stops = letterStops(letters, widths, widthEm);
    rects = letters.map((_, i) => runPart(run, stops[i], stops[i + 1]));
  } else {
    rects = Array.from({ length: count }, (_, i) => measure(i) ?? runPart(run, i / count, (i + 1) / count));
  }

  if (allMeasured && (range || known || face || !live)) {
    run.graphemeRects = rects;
    run.awaitsFont = Boolean(run.font && !known && !face);
  }
  return { offsets, rects };
}

/** Compatibility alias matching earlier API. */
export function buildPageLayoutFromDom(
  page: number,
  textLayer: HTMLElement,
  pageElement: HTMLElement,
  items?: readonly PdfTextItemLike[],
): PageLayout {
  return measurePageFromDom(page, textLayer, pageElement, { items }).layout;
}
