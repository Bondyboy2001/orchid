// Jumps between a Typst or LaTeX file's text and its preview's pages
// (TypesetPreview.svelte): the mark laid where a spot shows, where to scroll
// so it's in view, and the word a click on a page lands on.
import type { PageBox } from "../ipc/backend";
import { FLASH_MS } from "../editor/flash";

/** Room around a marked box (CSS px), so the mark doesn't clip the type. */
const PAD = 2;
/** A box this close to the scroller's edge (CSS px) is scrolled in further. */
const MARGIN = 48;

/** Lay a fading mark over each of `boxes` (points) on page `el`, drawn at
 *  `scale` CSS px a point. Each removes itself when it has faded. */
export function markBoxes(el: HTMLElement, boxes: PageBox[], scale: number): HTMLElement[] {
  return boxes.map((box) => {
    const mark = document.createElement("div");
    mark.className = "sync-mark";
    mark.style.cssText = [
      `left: ${box.x * scale - PAD}px`,
      `top: ${box.y * scale - PAD}px`,
      `width: ${box.width * scale + 2 * PAD}px`,
      `height: ${box.height * scale + 2 * PAD}px`,
      `--sync-mark-ms: ${FLASH_MS}ms`,
    ].join("; ");
    el.append(mark);
    setTimeout(() => mark.remove(), FLASH_MS);
    return mark;
  });
}

type ScrollView = { top: number; left: number; width: number; height: number };
type ScrollPos = { top: number; left: number };

/** The scroll position that brings `boxes` (CSS px, in the scroller's
 *  content) into `view`: centred on the first line, each axis only when
 *  it isn't comfortably in view already. Null when it all is. */
export function scrollTarget(view: ScrollView, boxes: PageBox[]): ScrollPos | null {
  if (!boxes.length) return null;
  const first = boxes[0];
  const top = Math.min(...boxes.map((b) => b.y));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  const left = Math.min(...boxes.map((b) => b.x));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const inY = top >= view.top + MARGIN && bottom <= view.top + view.height - MARGIN;
  const inX = left >= view.left && right <= view.left + view.width;
  if (inY && inX) return null;
  return {
    top: inY ? view.top : Math.max(0, first.y + first.height / 2 - view.height / 2),
    left: inX ? view.left : Math.max(0, left - MARGIN),
  };
}

/** The word of the text layer under `(x, y)` (client px), if any. */
export function wordAtPoint(x: number, y: number): string | null {
  const range = document.caretRangeFromPoint?.(x, y);
  const node = range?.startContainer;
  if (!range || node?.nodeType !== Node.TEXT_NODE) return null;
  if (!node.parentElement?.closest(".textLayer")) return null;
  return wordAt(node.textContent ?? "", range.startOffset);
}

const LETTER = /[\p{L}\p{N}]/u;

/** Where the word (letters and digits) of `text` at `at`, or just before
 *  it, starts and ends; empty when there's none. */
function wordRange(text: string, at: number) {
  let from = at;
  let to = at;
  while (from > 0 && LETTER.test(text[from - 1])) from--;
  while (to < text.length && LETTER.test(text[to])) to++;
  return { from, to };
}

/** The word of `text` at `at`, or just before it. */
export function wordAt(text: string, at: number): string | null {
  const { from, to } = wordRange(text, at);
  return to > from ? text.slice(from, to) : null;
}

type LineSpot = { from: number; to: number; caret: number };

/** Where in `line` (its text) a click on a page that showed `word` puts the
 *  caret, and what to flash there: the word where the line has it, else
 *  the line from its first letter. */
export function spotInLine(line: string, column: number | null, word: string | null): LineSpot {
  const indent = line.length - line.trimStart().length;
  if (column !== null) {
    const at = Math.min(column, line.length);
    const shown = wordAround(line, at);
    return { ...shown, caret: at };
  }
  const found = word ? wholeWord(line, word) : -1;
  if (found >= 0) return { from: found, to: found + word!.length, caret: found };
  return { from: indent, to: line.length, caret: indent };
}

/** The word of `line` around `at`; the line itself when there's none. */
function wordAround(line: string, at: number) {
  const word = wordRange(line, at);
  return word.to > word.from ? word : { from: line.length - line.trimStart().length, to: line.length };
}

/** Where `word` first stands as a whole word in `line`; -1 if it doesn't. */
function wholeWord(line: string, word: string) {
  for (let at = line.indexOf(word); at >= 0; at = line.indexOf(word, at + 1)) {
    const before = at > 0 && LETTER.test(line[at - 1]);
    const after = at + word.length < line.length && LETTER.test(line[at + word.length]);
    if (!before && !after) return at;
  }
  return -1;
}

/** Match repeated page keys in display order, using each old page at most once. */
export function planPages<T extends { key: string }>(drawn: readonly T[], keys: readonly string[]) {
  let prefix = 0;
  while (prefix < drawn.length && prefix < keys.length && drawn[prefix].key === keys[prefix]) prefix++;
  const spare = new Map<string, T[]>();
  for (let i = drawn.length - 1; i >= prefix; i--) {
    const page = drawn[i];
    const stack = spare.get(page.key);
    if (stack) stack.push(page);
    else spare.set(page.key, [page]);
  }
  const pages = keys.map((key, i) => i < prefix ? drawn[i] : spare.get(key)?.pop());
  const unused: T[] = [];
  for (const stack of spare.values()) for (const page of stack) unused.push(page);
  return { pages, unused };
}

/** How long (ms) to wait after an edit before starting the next compile.
 *  None before the first compile; then in step with how long the last took. */
export function compileDebounceMs(lastCompileMs: number, hasPages: boolean): number {
  if (!hasPages && lastCompileMs === 0) return 0;
  return Math.min(120, Math.max(16, Math.round(lastCompileMs * 0.4)));
}
