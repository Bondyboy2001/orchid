// One PDF page as an element of its own: drawn at a width, with its text
// layer over it, so its text can be selected and copied. For pages shown
// outside the viewer (Orchid's Typst/LaTeX preview): drawn by PDFKit where
// the app can (no pdf.js to load or PDF to parse in the page), else by
// pdf.js. Part of the PDF module.
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { drawnWidths, type FontWidths, printedStops, type TextItem } from "./letterWidths";
import { paintBitmap, type NativeHost, type TextRun } from "./native";
import { canvasPixels, loadPdfjs, wholePixelBox } from "./pdfjs";

interface PaintOptions {
  /** Return as soon as the page canvas is drawn; caller invokes `attachText` after commit. */
  deferText?: boolean;
}

/** A compile's pages, wherever they're drawn: page `n`'s (1-based) natural
 *  size, and drawing it into its place (from `placePage`). */
export interface PageDoc {
  size(n: number): Promise<{ width: number; height: number }>;
  paint(n: number, el: HTMLElement, opts?: PaintOptions): Promise<void>;
  /** Populate the selectable `.textLayer` for a page painted with `deferText: true`. */
  attachText?(n: number, el: HTMLElement): Promise<void>;
  destroy(): void;
}

/** `doc`'s pages, drawn by pdf.js. */
export function pdfjsPages(doc: PDFDocumentProxy): PageDoc {
  return {
    async size(n) {
      const page = await doc.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      page.cleanup();
      return { width, height };
    },
    paint: async (n, el) => paintPage(await doc.getPage(n), el),
    destroy: () => void doc.loadingTask.destroy(),
  };
}

/** A compile's pages (by their `keys`), drawn by PDFKit from the PDF Rust
 *  kept; null where they can't be (or one of them is no longer kept). */
export async function nativePages(backend: NativeHost, keys: string[]): Promise<PageDoc | null> {
  const { typesetPageSizes, typesetPageImage, typesetPageText } = backend;
  if (!typesetPageSizes || !typesetPageImage || !typesetPageText || !keys.length) return null;
  const sizes = await typesetPageSizes.call(backend, keys).catch(() => null);
  if (!sizes || sizes.some((s) => !s)) return null;
  return {
    size: async (n) => sizes[n - 1]!,
    async paint(n, el, opts) {
      const key = keys[n - 1];
      const pixels = canvasPixels(parseFloat(el.style.width), parseFloat(el.style.height));
      let png: Uint8Array | null;
      let runs: TextRun[] | null = null;
      if (opts?.deferText) {
        png = await typesetPageImage.call(backend, key, pixels.width);
      } else {
        [png, runs] = await Promise.all([
          typesetPageImage.call(backend, key, pixels.width),
          typesetPageText.call(backend, key).catch(() => null),
        ]);
      }
      if (!png) throw new Error(`page ${n} wasn't drawn`);
      const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = pixels.width;
      canvas.height = pixels.height;
      canvas.style.cssText = "position: absolute; inset: 0; width: 100%; height: 100%";
      paintBitmap(canvas, bitmap);
      el.append(canvas);
      if (runs?.length) el.append(textLayer(runs, Number(el.dataset.scale)));
    },
    async attachText(n, el) {
      if (!el.isConnected || el.querySelector(".textLayer")) return;
      const runs = await typesetPageText.call(backend, keys[n - 1]).catch(() => null);
      if (runs?.length && el.isConnected && !el.querySelector(".textLayer")) {
        el.append(textLayer(runs, Number(el.dataset.scale)));
      }
    },
    destroy() {},
  };
}

let measurer: CanvasRenderingContext2D | null = null;

/** The size text is measured at: a width at another is in proportion. */
const MEASURE_PX = 100;

/** Each font family's letters' widths in em. */
const letterEms = new Map<string, Map<string, number>>();

/** `letters`' widths in em in the font `family`, one after another (no kerning). */
function naturalWidth(letters: readonly string[], family: string): number {
  let known = letterEms.get(family);
  if (!known) letterEms.set(family, (known = new Map()));
  let sum = 0;
  for (const letter of letters) {
    let width = known.get(letter);
    if (width === undefined) {
      measurer ??= document.createElement("canvas").getContext("2d");
      if (!measurer) return 0;
      measurer.font = `${MEASURE_PX}px ${family}`;
      known.set(letter, (width = measurer.measureText(letter).width / MEASURE_PX));
    }
    sum += width;
  }
  return sum;
}

/** A piece of a line, and the width it's printed at in em. */
type Piece = { text: string; width: number };

/** `pieces` one after another in `line`, each spaced out to its width. */
function fillLine(line: HTMLElement, pieces: Piece[], family: string) {
  line.style.fontKerning = "none";
  line.replaceChildren(
    ...pieces.map(({ text, width }) => {
      const span = document.createElement("span");
      span.textContent = text;
      const letters = Array.from(text);
      span.style.cssText = `position: static; letter-spacing: ${(width - naturalWidth(letters, family)) / letters.length}em`;
      return span;
    }),
  );
}

/** How far a letter may be from where it's printed, in em (a third of a pixel). */
const LETTER_SLACK = 0.02;

/** `text` in the fewest pieces that put every letter in its place when each
 *  is spaced out evenly: `at` is where the letter at an offset starts, in em. */
function evenPieces(text: string, at: (offset: number) => number, family: string): Piece[] {
  const letters = Array.from(text);
  const starts = [0];
  for (const letter of letters) starts.push(starts[starts.length - 1] + letter.length);
  const stops = starts.map(at);
  const natural = [0];
  for (const letter of letters) natural.push(natural[natural.length - 1] + naturalWidth([letter], family));
  const even = (from: number, to: number) => {
    const spacing = (stops[to] - stops[from] - (natural[to] - natural[from])) / (to - from);
    for (let i = from + 1; i < to; i++)
      if (Math.abs(natural[i] - natural[from] + spacing * (i - from) - (stops[i] - stops[from])) > LETTER_SLACK) return false;
    return true;
  };
  const pieces: Piece[] = [];
  for (let from = 0; from < letters.length; ) {
    let to = letters.length;
    while (to > from + 1 && !even(from, to)) to--;
    pieces.push({ text: letters.slice(from, to).join(""), width: stops[to] - stops[from] });
    from = to;
  }
  return pieces;
}

/** `runs` (PDF units) as invisible text over a page drawn at `scale`, so it
 *  can be selected and copied (`.textLayer`, as pdf.js's, which
 *  `wordAtPoint` reads). Its font isn't the page's, so each word is spaced
 *  out to where it's printed; a run whose words aren't known is stretched to
 *  its box, which leaves the words inside it some pixels off. */
function textLayer(runs: readonly TextRun[], scale: number): HTMLElement {
  const layer = document.createElement("div");
  layer.className = "textLayer";
  layer.style.cssText = "position: absolute; inset: 0; overflow: hidden; line-height: 1";
  for (const run of runs) {
    const size = run.height * scale;
    const span = document.createElement("span");
    let stretch = 1;
    const words = placedWords(run);
    if (words) fillLine(span, words, "sans-serif");
    else {
      span.textContent = run.text;
      const width = naturalWidth(Array.from(run.text), "sans-serif") * size;
      if (width > 0) stretch = (run.width * scale) / width;
    }
    span.style.cssText = [
      "position: absolute",
      `left: ${(words ? run.words![0] : run.x) * scale}px`,
      `top: ${run.y * scale}px`,
      `font: ${size}px sans-serif`,
      "font-kerning: none",
      "white-space: pre",
      "color: transparent",
      "cursor: text",
      "transform-origin: 0 0",
      ...(words ? [] : [`transform: scaleX(${stretch})`]),
    ].join("; ");
    layer.append(span);
  }
  return layer;
}

/** Puts the letters of a text layer pdf.js made where they're printed, as
 *  `textLayer` does its words. `items` are the page's, in the layer's order. */
function placeLetters(layer: HTMLElement, items: readonly Partial<TextItem>[], styles: Record<string, { vertical?: boolean }>, widths: FontWidths) {
  const lines = layer.querySelectorAll<HTMLElement>('span[role="presentation"]');
  let next = 0;
  for (const item of items) {
    if (!item.str) continue; // pdf.js puts nothing in the page for it
    const line = lines[next++];
    if (line?.textContent !== item.str) return;
    const at = styles[item.fontName!]?.vertical ? null : printedStops(item as TextItem, widths);
    if (!at) continue;
    const em = item.width! / item.height!;
    const family = line.style.fontFamily || "sans-serif";
    let from = 0;
    const pieces = (item.str.match(/\s+|\S+/g) ?? []).flatMap((text) => {
      const start = from;
      from += text.length;
      return evenPieces(text, (offset) => at(start + offset) * em, family);
    });
    fillLine(line, pieces, family);
    line.style.setProperty("--scale-x", "1");
  }
}

/** `run`'s words and the spaces between them, each with its width; null when
 *  they aren't known, or don't follow each other from left to right. */
function placedWords(run: TextRun): Piece[] | null {
  const parts = run.text.match(/\s+|\S+/g) ?? [];
  const edges = run.words ?? [];
  if (/^\s/.test(run.text) || edges.length !== 2 * parts.filter((p) => p.trim()).length) return null;
  const end = Math.max(run.x + run.width, edges[edges.length - 1]);
  const placed = parts.map((text, i) => ({ text, width: ((edges[i + 1] ?? end) - edges[i]) / run.height }));
  return placed.every((p) => p.width >= 0) ? placed : null;
}

/** A blank `.pdf-page` element sized for a page of `natural` size at about
 *  `width` CSS pixels (whole device pixels, as the viewer's pages), for
 *  `PageDoc.paint` to draw into once it's wanted. */
export function placePage(natural: { width: number; height: number }, width: number): HTMLElement {
  const box = wholePixelBox(width, (width * natural.height) / natural.width);
  const scale = box.width / natural.width;
  const el = document.createElement("div");
  // `pdf-view` brings pdf.js's text-layer styles (scoped to it, pdfjs.ts),
  // and these the variables they size the text by.
  el.className = "pdf-view pdf-page";
  el.style.cssText = [
    "position: relative",
    `width: ${box.width}px`,
    `height: ${box.height}px`,
    `--scale-factor: ${scale}`,
    `--total-scale-factor: ${scale}`,
    "--user-unit: 1",
    "--scale-round-x: 1px",
    "--scale-round-y: 1px",
  ].join("; ");
  el.dataset.scale = String(scale);
  return el;
}

/** Draw `page` into `el` (from `placePage`), with its text layer. */
async function paintPage(page: PDFPageProxy, el: HTMLElement) {
  const { lib, viewer } = await loadPdfjs();
  const viewport = page.getViewport({ scale: Number(el.dataset.scale) });
  const canvas = document.createElement("canvas");
  // A pixel for each device pixel the page covers, as the viewer's.
  const pixels = canvasPixels(parseFloat(el.style.width), parseFloat(el.style.height));
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const scaleX = pixels.width / viewport.width;
  const scaleY = pixels.height / viewport.height;
  canvas.style.cssText = "position: absolute; inset: 0; width: 100%; height: 100%";
  el.append(canvas);
  const text = new viewer.TextLayerBuilder({ pdfPage: page, onAppend: (div: HTMLElement) => el.append(div) });
  try {
    const [content] = await Promise.all([
      page.getTextContent({ includeMarkedContent: true, disableNormalization: true }),
      page.render({ canvas, viewport, transform: [scaleX, 0, 0, scaleY, 0, 0] }).promise,
      // No images layer: pdf.js's types ask for one, its code doesn't.
      text.render({ viewport, images: null as never }),
    ]);
    const widths = drawnWidths(page, lib.OPS);
    if (widths) placeLetters(text.div, content.items as Partial<TextItem>[], content.styles, widths);
  } finally {
    page.cleanup();
  }
}

/** A page from `placePage` no longer shown: its bitmap (megabytes) goes now
 *  rather than whenever it's collected. */
export function releasePage(el: HTMLElement) {
  const canvas = el.querySelector("canvas");
  if (canvas) canvas.width = canvas.height = 0;
}
