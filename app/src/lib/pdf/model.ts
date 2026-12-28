// The PDF toolbar's zoom levels and page box, as Firefox's PDF viewer has
// them, and its highlighter colours.
import { errorMessage } from "../primitives/errorMessage";

/** Zoom levels the − and + buttons step through. */
const ZOOM_LEVELS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.33, 1.5, 1.7, 2, 2.4, 3, 4];

/** The next zoom level up (1) or down (-1) from `scale`. */
export function zoomStep(scale: number, dir: 1 | -1): number {
  const eps = 1e-3;
  if (dir > 0) return ZOOM_LEVELS.find((z) => z > scale + eps) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
  return [...ZOOM_LEVELS].reverse().find((z) => z < scale - eps) ?? ZOOM_LEVELS[0];
}

/** The page typed in the page box, kept within 1…`count`; `current` if it isn't a number. */
function pageFromInput(text: string, current: number, count: number): number {
  const n = Number.parseInt(text.trim(), 10);
  if (Number.isNaN(n)) return current;
  return Math.min(Math.max(n, 1), count);
}

/** A PDF's printed page labels (from its /PageLabels), or null when it has
 *  none worth showing: missing, the wrong length, or just 1, 2, 3… as the
 *  physical pages are. */
export function usableLabels(labels: readonly string[] | null | undefined, count: number): string[] | null {
  if (!labels || labels.length !== count || count === 0) return null;
  if (labels.every((l, i) => l === String(i + 1))) return null;
  return [...labels];
}

/** The label shown for physical page `n` (1-based): its printed one, else the number. */
export function pageLabelOf(labels: readonly string[] | null, n: number): string {
  return labels?.[n - 1]?.trim() || String(n);
}

/** The physical page a page box entry means: a printed label ("42", "iv")
 *  first, else the physical number as typed (see `pageFromInput`). A label
 *  on several pages goes to the nearest at or after `current`, else the first. */
export function pageFromLabelInput(text: string, current: number, count: number, labels: readonly string[] | null): number {
  const typed = text.trim().toLowerCase();
  if (labels && typed) {
    const hits = labels.flatMap((l, i) => (l.trim().toLowerCase() === typed ? [i + 1] : []));
    if (hits.length) return hits.find((n) => n >= current) ?? hits[0];
  }
  return pageFromInput(text, current, count);
}

/** The pen and highlighter share a palette. pdf.js draws highlights at 40% opacity, so
 *  these are a touch stronger than they look on the page. The names are
 *  the ones pdf.js has labels for in a highlight's own colour picker. */
export const ANNOTATION_COLORS: readonly { name: string; label: string; hex: string }[] = [
  { name: "yellow", label: "Yellow", hex: "#FFD43B" },
  { name: "green", label: "Green", hex: "#69DB7C" },
  { name: "blue", label: "Blue", hex: "#74C0FC" },
  { name: "pink", label: "Pink", hex: "#F783AC" },
  { name: "red", label: "Red", hex: "#FF6B6B" },
];

/** The colours as pdf.js's `annotationEditorHighlightColors` option takes them. */
export const highlightColorsOption = () => ANNOTATION_COLORS.map((c) => `${c.name}=${c.hex}`).join(",");

/** The thicknesses a freehand highlight can be drawn at (pdf.js's units;
 *  it starts at 12), closer together where thin, as a step shows more
 *  there; and the opacities any annotation can have. Every slider has ten
 *  stops. */
export const HIGHLIGHT_THICKNESSES: readonly number[] = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24];
export const OPACITIES: readonly number[] = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
/** The pen starts in blue, which reads on white paper. */
export const PEN_COLOR = ANNOTATION_COLORS[2].hex;
/** The thicknesses the pen draws at (pdf.js's units; it starts at 3). */
export const PEN_THICKNESSES: readonly number[] = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16];
export const PEN_THICKNESS = 3;

/** The level nearest `value` (a highlight saved elsewhere can be anything). */
export const nearestLevel = (levels: readonly number[], value: number) =>
  levels.reduce((best, level) => (Math.abs(level - value) < Math.abs(best - value) ? level : best));

/** Which of our colours `hex` is (pdf.js reports them in either case). */
export const annotationColorOf = (hex: string) =>
  ANNOTATION_COLORS.find((c) => c.hex.toLowerCase() === hex.toLowerCase()) ?? null;

/** A piece of a page's text, as pdf.js's `getTextContent` gives it. */
interface TextPiece {
  str?: string;
  hasEOL?: boolean;
}

/** One page's text: pdf.js's pieces joined, its line ends kept. */
export function pageText(pieces: readonly TextPiece[]): string {
  return pieces
    .map((p) => (p.str ?? "") + (p.hasEOL ? "\n" : ""))
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** A PDF's text for the copilot: each page under a `[Page N]` line, so the
 *  agent can say where things are, after its contents (its bookmarks with
 *  their pages) under a `[Contents]` line if it has any, so it can find its
 *  way round a book. Blank pages are left out. */
export function documentText(pages: readonly string[], outline: readonly Pick<PdfOutlineItem, "level" | "text" | "page">[] = []): string {
  const contents = outline
    .filter((item) => item.text)
    .map((item) => `${"  ".repeat(item.level - 1)}${item.text}${item.page ? ` — p. ${item.page}` : ""}`);
  const text = pages
    .map((text, i) => (text ? `[Page ${i + 1}]\n${text}` : ""))
    .filter(Boolean)
    .join("\n\n");
  return contents.length && text ? `${CONTENTS}\n${contents.join("\n")}\n\n${text}` : text;
}

const CONTENTS = "[Contents]";

/** One entry of a PDF's outline (its bookmarks), flattened: `level` is 1 at
 *  the top, `page` is 1-based or null when the destination can't be found. */
export interface PdfOutlineItem {
  level: number;
  text: string;
  page: number | null;
  /** pdf.js's destination (a name or an explicit array), to go to it. */
  dest: unknown;
  url: string | null;
}

/** A highlight, note or drawing on a PDF's page, as the Annotations panel
 *  lists it. `page` is 0-based; `rect` is in PDF units (y grows upwards). */
export interface PdfAnnotation {
  /** The annotation's id in the file, or its editor's id if it's new. */
  key: string;
  /** The editor holding it, when it was made or changed since the PDF opened. */
  editorId?: string;
  page: number;
  kind: string;
  colour: string;
  text: string;
  rect: number[];
  /** When it was last changed, else made, as the file says (a PDF date,
   *  "D:20261021143000Z"); none for one made since the PDF opened. */
  date?: string | null;
  /** Orchid can delete it (it's one of the highlights it makes). */
  deletable: boolean;
}

/** What each annotation type (pdf.js's `AnnotationType`) is called in the
 *  list; links, form fields, popups and the rest aren't listed. */
export const ANNOTATION_KINDS: Readonly<Record<number, string>> = {
  1: "Comment",
  3: "Text box",
  4: "Shape",
  5: "Shape",
  6: "Shape",
  7: "Shape",
  8: "Shape",
  9: "Text",
  10: "Underline",
  11: "Underline",
  12: "Strikethrough",
  13: "Image",
  14: "Comment",
  15: "Freehand",
};

/** Kinds whose entry shows the page text they mark. A highlight shows only
 *  its kind, "Text" or "Freehand". */
export const TEXT_KINDS = new Set(["Underline", "Strikethrough"]);

/** pdf.js's [r, g, b] (0–255) as CSS, or "" without one. */
export const colourCss = (c: ArrayLike<number> | null | undefined) => (c && c.length >= 3 ? `rgb(${c[0]}, ${c[1]}, ${c[2]})` : "");

type Rgb = readonly [number, number, number];
const RGB_CACHE = new Map<string, Rgb | null>();

/** [r, g, b] of "#rrggbb" or "rgb(r, g, b)", or null. */
function rgbOf(colour: string | null | undefined): Rgb | null {
  if (!colour) return null;
  const cached = RGB_CACHE.get(colour);
  if (cached !== undefined) return cached;
  let rgb: Rgb | null = null;
  if (colour.length === 7 && colour.charCodeAt(0) === 35) {
    const n = Number.parseInt(colour.slice(1), 16);
    if (!Number.isNaN(n) && /^#[0-9a-f]{6}$/i.test(colour)) rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } else {
    const parts = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(colour);
    if (parts) rgb = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  }
  if (RGB_CACHE.size >= 256) RGB_CACHE.clear();
  RGB_CACHE.set(colour, rgb);
  return rgb;
}

function closeRgb(x: Rgb, y: Rgb): boolean {
  return Math.abs(x[0] - y[0]) <= 3 && Math.abs(x[1] - y[1]) <= 3 && Math.abs(x[2] - y[2]) <= 3;
}

/** The same colour, give or take the step pdf.js's 0–255 bytes can put a
 *  saved one off the swatch it came from. */
export function sameColour(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = rgbOf(a);
  if (!x) return false;
  if (a === b) return true;
  const y = rgbOf(b);
  return !!y && closeRgb(x, y);
}

const NAMED_RGB = ANNOTATION_COLORS.map((c) => ({ rgb: rgbOf(c.hex)!, label: c.label }));

/** The tool colour `colour` is ("Green"), or "" if it's none of them. */
export function colourName(colour: string | null | undefined): string {
  const rgb = rgbOf(colour);
  return (rgb && NAMED_RGB.find((n) => closeRgb(n.rgb, rgb))?.label) || "";
}

/** The colours a list of annotations has, each once, for the Annotations
 *  panel's filter: named after the tool colour each matches ("Blue") and in
 *  the palette's order; one that matches none is "Other colour", last. */
export function annotationColours(list: readonly Pick<PdfAnnotation, "colour">[]): { colour: string; label: string }[] {
  const found: { colour: string; rgb: Rgb; label: string; order: number }[] = [];
  for (let i = 0; i < list.length; i++) {
    const colour = list[i].colour;
    const rgb = rgbOf(colour);
    if (!rgb) continue;
    let dup = false;
    for (let j = 0; j < found.length; j++) {
      if (closeRgb(found[j].rgb, rgb)) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    let order = -1;
    for (let j = 0; j < NAMED_RGB.length; j++) {
      if (closeRgb(NAMED_RGB[j].rgb, rgb)) {
        order = j;
        break;
      }
    }
    found.push({ colour, rgb, label: order < 0 ? "Other colour" : NAMED_RGB[order].label, order: order < 0 ? NAMED_RGB.length : order });
  }
  return found.sort((a, b) => a.order - b.order).map(({ colour, label }) => ({ colour, label }));
}

type Point = { x: number; y: number };

/** The boxes [x0, y0, x1, y1] a highlight covers: one per quad (pdf.js
 *  gives quads flat, 8 numbers each, or as points), else its `rect`. */
export function quadBoxes(quads: ArrayLike<unknown> | null | undefined, rect: number[] | null | undefined): number[][] {
  let flat: ArrayLike<number> | null = null;
  if (quads && quads.length > 0) {
    if (typeof quads[0] === "number") {
      flat = quads as ArrayLike<number>;
    } else {
      const nums: number[] = [];
      const add = (v: unknown): void => {
        if (typeof v === "number") nums.push(v);
        else if (v && typeof v === "object" && "x" in v) nums.push((v as Point).x, (v as Point).y);
        else if (v && typeof v === "object" && "length" in v) {
          const arr = v as ArrayLike<unknown>;
          for (let j = 0; j < arr.length; j++) add(arr[j]);
        }
      };
      add(quads);
      flat = nums;
    }
  }
  const boxes: number[][] = [];
  if (flat) {
    for (let i = 0; i + 7 < flat.length; i += 8) {
      const x0 = flat[i], y0 = flat[i + 1];
      const x1 = flat[i + 2], y1 = flat[i + 3];
      const x2 = flat[i + 4], y2 = flat[i + 5];
      const x3 = flat[i + 6], y3 = flat[i + 7];
      boxes.push([Math.min(x0, x1, x2, x3), Math.min(y0, y1, y2, y3), Math.max(x0, x1, x2, x3), Math.max(y0, y1, y2, y3)]);
    }
  }
  return boxes.length ? boxes : rect ? [rect] : [];
}

/** A box of selected text as pdf.js measures it: fractions of the page,
 *  from its top left. */
export type PageBox = { x: number; y: number; width: number; height: number };

/** What of `boxes` isn't under `covered` (boxes [x0, y0, x1, y1] in PDF
 *  units, on a page whose `view` is [x0, y0, x1, y1]), so a text highlight
 *  never goes over letters already highlighted. A covered box cuts its
 *  stretch out of one on its line (overlapping by half the lower's height);
 *  slivers under a PDF unit wide go. */
export function uncoveredBoxes(boxes: readonly PageBox[], covered: readonly number[][], view: readonly number[]): PageBox[] {
  const [vx, vy, vx1, vy1] = view;
  const w = vx1 - vx;
  const h = vy1 - vy;
  const out: PageBox[] = [];
  for (const box of boxes) {
    const top = vy + (1 - box.y) * h;
    const bottom = top - box.height * h;
    let pieces = [[vx + box.x * w, vx + (box.x + box.width) * w]];
    for (const [x0, y0, x1, y1] of covered) {
      const shared = Math.min(top, y1) - Math.max(bottom, y0);
      if (shared <= Math.min(top - bottom, y1 - y0) / 2) continue;
      pieces = pieces.flatMap(([a, b]) => [[a, Math.min(b, x0)], [Math.max(a, x1), b]].filter(([c, d]) => d - c >= 1));
    }
    for (const [a, b] of pieces) out.push({ x: (a - vx) / w, y: box.y, width: (b - a) / w, height: box.height });
  }
  return out;
}

/** A page's annotation as pdf.js's `getAnnotations` gives it, in PDF units. */
export interface PageAnnotation {
  id: string;
  annotationType: number;
  rect?: number[];
  quadPoints?: ArrayLike<unknown> | null;
  /** A freehand one's lines (x, y, x, y, …), drawn `borderStyle.width` wide. */
  inkLists?: ArrayLike<number>[] | null;
  borderStyle?: { width?: number } | null;
  /** "InkHighlight" for a freehand highlight. */
  it?: string;
}

/** What an annotation is called in the list: ink is a freehand highlight
 *  when marked as one, else a drawing. */
export const kindOf = (a: Pick<PageAnnotation, "annotationType" | "it">): string | undefined =>
  a.annotationType === 15 && a.it !== "InkHighlight" ? "Drawing" : ANNOTATION_KINDS[a.annotationType];
/** One of the annotations Orchid makes, and so selects, erases and deletes:
 *  a highlight (text, or freehand saved as ink) or a drawing (ink). */
export const isOrchidAnnotation = (a: Pick<PageAnnotation, "annotationType" | "it">) => {
  const kind = kindOf(a);
  return kind === "Text" || kind === "Freehand" || kind === "Drawing";
};

/** The annotation Orchid made, saved in the file, at (x, y) on its page in
 *  PDF units, by id: inside a text highlight's quads, or on a freehand one's
 *  or a drawing's line rather than just in its box. The one on top if they
 *  overlap, leaving out those `gone` (deleted since). */
export function annotationIdAt(annotations: readonly PageAnnotation[], x: number, y: number, gone: (id: string) => boolean = () => false): string | null {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const a = annotations[i];
    if (!isOrchidAnnotation(a) || gone(a.id)) continue;
    // The rect bounds the quads, and a freehand one's line with its width.
    const r = a.rect;
    if (r && (x < Math.min(r[0], r[2]) || x > Math.max(r[0], r[2]) || y < Math.min(r[1], r[3]) || y > Math.max(r[1], r[3]))) continue;
    if (a.inkLists) {
      const reach = (a.borderStyle?.width ?? 1) / 2;
      if (a.inkLists.some((line) => distanceToLine(line, x, y) <= reach)) return a.id;
    } else if (quadBoxes(a.quadPoints, a.rect).some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) return a.id;
  }
  return null;
}

/** How far (x, y) is from the polyline `line` (x, y, x, y, …). */
export function distanceToLine(line: ArrayLike<number>, x: number, y: number): number {
  let best2 = Infinity;
  if (line.length >= 2) {
    const dx0 = x - line[0];
    const dy0 = y - line[1];
    best2 = dx0 * dx0 + dy0 * dy0;
  }
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i];
    const ay = line[i + 1];
    const dx = line[i + 2] - ax;
    const dy = line[i + 3] - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    const ex = x - ax - t * dx;
    const ey = y - ay - t * dy;
    const d2 = ex * ex + ey * ey;
    if (d2 < best2) best2 = d2;
  }
  return Math.sqrt(best2);
}

/** A run of page text, as pdf.js's `getTextContent` gives it. */
interface PositionedText {
  str?: string;
  width?: number;
  height?: number;
  transform?: number[];
}

/** The page text under `boxes`: each run that sits in one, cut to the part
 *  it covers, joined, with words broken over lines put back together. */
export function textUnder(items: readonly PositionedText[], boxes: number[][]): string {
  if (!boxes.length) return "";
  // Long highlights usually follow the page from top to bottom (decreasing PDF y).
  let descending = boxes.length >= 8;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    if (descending && i > 0 && (b[1] > boxes[i - 1][1] || b[3] > boxes[i - 1][3])) descending = false;
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }
  const parts: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.str || !item.width || !item.transform) continue;
    const t = item.transform;
    const x = t[4];
    const y = t[5];
    const height = item.height || Math.abs(t[3]) || 1;
    if (x + item.width <= minX || x >= maxX || y + height <= minY || y >= maxY) continue;
    let startBox = 0;
    if (descending) {
      let endBox = boxes.length;
      while (startBox < endBox) {
        const mid = (startBox + endBox) >>> 1;
        if (boxes[mid][1] >= y + height) startBox = mid + 1;
        else endBox = mid;
      }
    }
    for (let j = startBox; j < boxes.length; j++) {
      const box = boxes[j];
      const y0 = box[1], y1 = box[3];
      if (descending && y1 <= y) break;
      const overlap = Math.min(y1, y + height) - Math.max(y0, y);
      if (overlap < height * 0.4) continue;
      const from = Math.max(box[0], x);
      const to = Math.min(box[2], x + item.width);
      if (to - from < 1) continue;
      const n = item.str.length;
      const start = Math.max(0, Math.floor(((from - x) / item.width) * n + 0.3));
      const end = Math.min(n, Math.ceil(((to - x) / item.width) * n - 0.3));
      if (end > start) parts.push(item.str.slice(start, end));
      break;
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").replace(/- (?=[a-z])/g, "").trim();
}

/** Page order, then top to bottom (PDF y grows upwards), then left to right. */
export const byPosition = (a: PdfAnnotation, b: PdfAnnotation) => a.page - b.page || b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0];

/** The green text highlight a PDF opens at: the last in page order. */
export function openingHighlight(list: readonly PdfAnnotation[]): PdfAnnotation | null {
  const green = ANNOTATION_COLORS.find((c) => c.name === "green")!.hex;
  let best: PdfAnnotation | null = null;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.kind !== "Text" || !sameColour(a.colour, green)) continue;
    if (!best || byPosition(a, best) >= 0) best = a;
  }
  return best;
}

/** What went wrong, as a message. */
export const errorText = (e: unknown) => errorMessage(typeof e === "object" && e && "message" in e ? e.message : e);
