// One PDF page as an element of its own: drawn at a width, with its text
// layer over it, so its text can be selected and copied. For pages shown
// outside the viewer (Orchid's Typst/LaTeX preview): drawn by PDFKit where
// the app can (no pdf.js to load or PDF to parse in the page), else by
// pdf.js. Part of the PDF module.
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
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

/** `runs` (PDF units) as invisible text over a page drawn at `scale`, each
 *  stretched to its box, so it can be selected and copied (`.textLayer`, as
 *  pdf.js's, which `wordAtPoint` reads). */
function textLayer(runs: readonly TextRun[], scale: number): HTMLElement {
  measurer ??= document.createElement("canvas").getContext("2d");
  const layer = document.createElement("div");
  layer.className = "textLayer";
  layer.style.cssText = "position: absolute; inset: 0; overflow: hidden; line-height: 1";
  let lastFont = "";
  for (const run of runs) {
    const size = run.height * scale;
    const span = document.createElement("span");
    span.textContent = run.text;
    let stretch = 1;
    if (measurer) {
      const font = `${Math.round(size * 10) / 10}px sans-serif`;
      if (font !== lastFont) {
        measurer.font = font;
        lastFont = font;
      }
      const natural = measurer.measureText(run.text).width;
      if (natural > 0) stretch = (run.width * scale) / natural;
    }
    span.style.cssText = [
      "position: absolute",
      `left: ${run.x * scale}px`,
      `top: ${run.y * scale}px`,
      `font: ${size}px sans-serif`,
      "white-space: pre",
      "color: transparent",
      "cursor: text",
      "transform-origin: 0 0",
      `transform: scaleX(${stretch})`,
    ].join("; ");
    layer.append(span);
  }
  return layer;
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
  const { viewer } = await loadPdfjs();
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
    await Promise.all([
      page.render({ canvas, viewport, transform: [scaleX, 0, 0, scaleY, 0, 0] }).promise,
      // No images layer: pdf.js's types ask for one, its code doesn't.
      text.render({ viewport, images: null as never }),
    ]);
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
