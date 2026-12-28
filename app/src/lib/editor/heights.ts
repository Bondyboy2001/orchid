// How tall a drawn block (a table, a diagram, maths, a video, HTML, a cell's
// output) is before CodeMirror has drawn it. With no guess it counts each as
// one line, so the scrollbar is wrong until the block scrolls into view and
// the note jumps as it does (six 15-row tables: 9,593 px, then 14,476 px
// once scrolled through). Each block's height is kept once drawn, by its
// source, for the next time it's drawn (scrolled back to, the note opened
// again); before that it's guessed from the source.
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { BoundedMap } from "../boundedMap";
import { FONT_SIZES } from "../fonts/fonts";
import { linksAsText } from "../noteText";
import { GUTTER, LINE_HEIGHT, TABLE } from "./noteLayout";

/** Drawn heights by the source that drew them (a string), or by the thing
 *  drawn (a notebook cell, which a run replaces). */
const bySource = new BoundedMap<string, number>(500);
const byThing = new WeakMap<object, number>();
type Key = string | object;

/** What each block's DOM shows now (a table's DOM is handed on as it changes). */
const shows = new WeakMap<Element, Key>();

let observer: ResizeObserver | null = null;

function keep(key: Key, height: number) {
  if (typeof key === "string") bySource.set(key, height);
  else byThing.set(key, height);
}

/** Keep `el`'s height under `key` as it's drawn and whenever it changes. */
export function measure(el: HTMLElement, key: Key) {
  shows.set(el, key);
  if (typeof ResizeObserver === "undefined") return; // jsdom, in unit tests
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const shown = shows.get(entry.target);
      // CodeMirror measures the border box, as its height map takes it.
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
      if (shown !== undefined && height > 0 && entry.target.isConnected) keep(shown, height);
    }
  });
  observer.observe(el, { box: "border-box" });
}

/** Stop keeping `el`'s height (its widget is gone). */
export function unmeasure(el: HTMLElement) {
  shows.delete(el);
  observer?.unobserve(el);
}

/** The height `key` was last drawn at, or undefined if not measured yet. */
export function knownHeight(key: Key): number | undefined {
  return typeof key === "string" ? bySource.get(key) : byThing.get(key);
}

/** The height `key` was last drawn at, else `guess()` (-1: one line). */
export function heightOf(key: Key, guess: () => number = () => -1): number {
  const known = knownHeight(key);
  return known ?? guess();
}

/** The last editor's sizes, in px: its line height, the width of a
 *  character, the text column's width and the pane's (a table can span it). */
export const metrics = { lineHeight: 26, charWidth: 8, text: 700, pane: 900 };

let ruler: CanvasRenderingContext2D | null = null;
const charWidthCache = new Map<string, number>();

/** Set `metrics` from the element an editor is about to be made in, from the
 *  CSS theme.ts draws notes with: a note's blocks are guessed as its view is
 *  made, before the editor has measured anything itself. */
export function primeMetrics(host: HTMLElement) {
  const style = getComputedStyle(host);
  const size = parseFloat(style.getPropertyValue("--text-size")) || FONT_SIZES.file.default;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const pane = host.clientWidth - 2 * GUTTER * rem;
  if (pane <= 0) return;
  const measure = style.getPropertyValue("--measure").trim() || "56rem";
  const text = measure.endsWith("rem") ? Math.min(pane, parseFloat(measure) * rem) : pane;
  const fontKey = `${size}px ${style.getPropertyValue("--font-text").trim() || "sans-serif"}`;
  let charWidth = charWidthCache.get(fontKey);
  if (charWidth === undefined) {
    ruler ??= document.createElement("canvas").getContext("2d");
    charWidth = size * 0.47;
    if (ruler) {
      ruler.font = fontKey;
      charWidth = ruler.measureText("abcdefghijklmnopqrstuvwxyz").width / 26;
    }
    charWidthCache.set(fontKey, charWidth);
  }
  Object.assign(metrics, { lineHeight: size * LINE_HEIGHT, charWidth, text, pane });
}

/** The text's font size, from its line height. */
export const fontPx = () => metrics.lineHeight / LINE_HEIGHT;

/** Keeps `metrics` up to date with the editor without re-measuring on height-only
 *  or text-only updates (scrolling, codeWindow, typing). */
export const editorMetrics = ViewPlugin.fromClass(
  class {
    #ro: ResizeObserver | null = null;
    #scrollWidth = -1;
    #contentWidth = -1;
    #lineHeight = 0;
    #charWidth = 0;
    #scaleX = 0;
    #scaleY = 0;
    constructor(readonly view: EditorView) {
      if (typeof ResizeObserver !== "undefined") {
        this.#ro = new ResizeObserver((entries) => {
          let widthChanged = false;
          for (const entry of entries) {
            const w = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
            if (entry.target === view.scrollDOM && w !== this.#scrollWidth) {
              this.#scrollWidth = w;
              widthChanged = true;
            } else if (entry.target === view.contentDOM && w !== this.#contentWidth) {
              this.#contentWidth = w;
              widthChanged = true;
            }
          }
          if (widthChanged) this.read(this.view);
        });
        this.#ro.observe(view.scrollDOM);
        this.#ro.observe(view.contentDOM);
      }
      this.read(view);
    }
    update(u: ViewUpdate) {
      if (!u.geometryChanged) return;
      const v = u.view;
      if (
        v.defaultLineHeight !== this.#lineHeight ||
        v.defaultCharacterWidth !== this.#charWidth ||
        v.scaleX !== this.#scaleX ||
        v.scaleY !== this.#scaleY ||
        (!this.#ro && !u.docChanged && !u.heightChanged)
      ) {
        this.read(v);
      }
    }
    read(view: EditorView) {
      view.requestMeasure({
        key: this,
        read: (v) => {
          this.#lineHeight = v.defaultLineHeight;
          this.#charWidth = v.defaultCharacterWidth;
          this.#scaleX = v.scaleX;
          this.#scaleY = v.scaleY;
          const inner = (el: HTMLElement) => {
            const style = getComputedStyle(el);
            return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          };
          // The pane as theme.ts's `--pane` has it: between the gutters.
          return { lineHeight: v.defaultLineHeight, charWidth: v.defaultCharacterWidth, text: inner(v.contentDOM), pane: inner(v.scrollDOM) };
        },
        write: (m) => {
          if (m.text > 0) Object.assign(metrics, m);
        },
      });
    }
    destroy() {
      this.#ro?.disconnect();
    }
  },
);

/** A cell's text as it shows: links by their text, without Markdown's marks. */
const shownText = (cell: string) =>
  linksAsText(cell)
    .replace(/[*_~`]|\\(?=\|)/g, "")
    .trim();

/** A table's height, drawn as tables.ts and theme.ts draw it: each row one
 *  line plus padding, unless its cells have to wrap.
 *  Columns shrink in proportion to their widest text when the table is
 *  wider than the pane (as a browser's table layout roughly does). */
export function tableGuess(header: readonly string[], rows: readonly (readonly string[])[]): number {
  const px = fontPx() * TABLE.font;
  const line = px * TABLE.line;
  const pad = 2 * TABLE.padX * px;
  const char = metrics.charWidth * TABLE.font;
  const all = [header, ...rows].map((r) => r.map((c) => shownText(c).length));
  const columns = Math.max(1, header.length);
  const widest = new Array<number>(columns);
  for (let i = 0; i < columns; i++) {
    let max = 1;
    for (let r = 0; r < all.length; r++) {
      const len = all[r][i] ?? 0;
      if (len > max) max = len;
    }
    widest[i] = max * char + pad;
  }
  const natural = widest.reduce((a, b) => a + b, 0);
  const room = Math.max(metrics.pane, metrics.text, 1);
  const width = (i: number) => (natural <= room ? widest[i] : (room * widest[i]) / natural);
  let height = fontPx() * 0.8; // the wrap's 0.4em above and below
  for (let r = 0; r < all.length; r++) {
    const row = all[r];
    let lines = 1;
    for (let i = 0; i < row.length; i++) {
      // (Less a hair: a column exactly as wide as its text is one line, not two.)
      const n = Math.ceil((row[i] * char) / Math.max(width(i) - pad, char) - 1e-6);
      if (n > lines) lines = n;
    }
    height += lines * line + 2 * TABLE.padY * px + 1;
  }
  return height + 1;
}

function countLines(text: string): number {
  const trimmed = text.replace(/^(?:[^\S\n]*\n)+/, "").replace(/(?:\n[^\S\n]*)+$/, "");
  if (!trimmed) return 0;
  let lines = 1;
  for (let i = 0; i < trimmed.length; i++) if (trimmed.charCodeAt(i) === 10) lines++;
  return lines;
}

/** A cell output's height before it has been drawn once (CellOutput.svelte):
 *  head + margin + estimated output body lines. */
export function outputGuess(cell: {
  error: string | null;
  asking: unknown;
  outputs: readonly { type: string; text?: string; traceback?: readonly string[] }[];
}): number {
  const margin = 8;
  const hasBody = !!cell.error || cell.outputs.length > 0 || !!cell.asking;
  if (!hasBody) return 38 + margin;
  const linePx = Math.max(20, (fontPx() - 1) * 1.45);
  let bodyHeight = 0;
  if (cell.error) bodyHeight += linePx + 12;
  for (const o of cell.outputs) {
    if (o.type === "stream" || o.type === "value") {
      const n = o.text ? countLines(o.text) : 0;
      if (n > 0) bodyHeight += n * linePx + 12;
    } else if (o.type === "error") {
      const n = o.traceback?.length || 1;
      bodyHeight += n * linePx + 12;
    } else if (o.type === "note" || o.type === "truncated") {
      bodyHeight += linePx + 12;
    } else if (o.type === "image" || o.type === "media") {
      bodyHeight += 240;
    } else if (o.type === "markup") {
      bodyHeight += 4 * linePx + 12;
    }
  }
  if (cell.asking) bodyHeight += 40;
  if (typeof document !== "undefined" && document.documentElement.classList.contains("capped-output")) {
    bodyHeight = Math.min(bodyHeight, 24 * linePx);
  }
  return Math.round(32 + bodyHeight + margin);
}
