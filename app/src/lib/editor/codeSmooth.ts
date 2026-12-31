// Native compositor-driven smooth scrolling for long code blocks.
// While a user scrolls a windowed code block with a trackpad or mouse wheel,
// an opaque `overflow-y: auto` overlay holding the block's highlighted lines
// takes over the gesture so WKWebView scrolls pixel-by-pixel at 120Hz with
// zero CodeMirror measure() churn, zero wrapped-line height jumps, and zero
// settle snap when momentum stops. It hands control back to the live editable
// CodeMirror lines on click, keydown, edit, resize, or scrolling offscreen.
import { type HighlightStyle, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { type Highlighter, highlightTree } from "@lezer/highlight";
import { namedMarks } from "./builtins";
import { fenceAt, fenceStrips } from "./codeBlocks";
import { codeSide, type CodeWindow, firstShown, lastShown, lineElement, maxTop, SHOWN } from "./codeGeometry";
import { extraCodeHighlights, noteHighlights } from "./theme";

/** Larger blocks stay on `codeWindow`'s virtualized Gap. */
const MAX_SMOOTH_LINES = 20_000;
/** Blocks longer than this fill in only the chunks near what shows: drawing
 *  every line is most of what starting a scroll costs. */
const FILL_ALL = 500;
const CHUNK_LINES = 50;

/** CHUNK_LINES lines (fewer in the last). */
interface Chunk {
  readonly el: HTMLDivElement;
  /** Its first line, from 0, and how many it has. */
  readonly start: number;
  readonly count: number;
  /** Its longest line in characters, Infinity if their widths can't be told by counting. */
  readonly cols: number;
  /** Every line is one row, so where each is follows without drawing it. */
  uniform: boolean;
}

interface CachedInner {
  readonly inner: HTMLDivElement;
  readonly chunks: readonly Chunk[];
  /** Puts a chunk's lines in it, once. */
  readonly fill: (chunk: Chunk) => void;
}

interface ActiveOverlay {
  win: CodeWindow;
  readonly el: HTMLDivElement;
  readonly inner: HTMLDivElement;
  readonly chunks: readonly Chunk[];
  readonly fill: (chunk: Chunk) => void;
  readonly lineCount: number;
  readonly maxTop: number;
  boxTop: number;
  boxBottom: number;
  abort: AbortController;
  /** The block's selected text, drawn over the lines near what shows. */
  selection: { readonly el: HTMLDivElement; readonly ranges: readonly { from: number; to: number }[]; first: number; last: number } | null;
}

/** Cache rendered DOM nodes per `(syntaxTree, first:last)` so re-mounting is instant. */
const innerCache = new WeakMap<ReturnType<typeof syntaxTree>, Map<string, CachedInner>>();
const MAX_CACHED_BLOCKS = 8;

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => HTML_ESCAPES[c]);
}

const INNER = "inner:";

/** `style`'s classes, marked to go on a span of their own inside the others'. */
const nested = (style: HighlightStyle): Highlighter => ({
  scope: style.scope,
  style: (tags) => style.style(tags)?.split(" ").map((c) => INNER + c).join(" ") ?? null,
});

function openSpans(cls: string): [open: string, close: string] {
  if (!cls.includes(INNER)) return [`<span class="${cls}">`, "</span>"];
  const classes = cls.split(" ");
  const outside = classes.filter((c) => !c.startsWith(INNER)).join(" ");
  const inside = classes.filter((c) => c.startsWith(INNER)).map((c) => c.slice(INNER.length)).join(" ");
  return [`<span class="${outside}"><span class="${inside}">`, "</span></span>"];
}

function appendTextLines(lines: string[], text: string, cls: string | null) {
  const [open, close] = cls ? openSpans(cls) : ["", ""];
  let start = 0;
  while (true) {
    const nl = text.indexOf("\n", start);
    const chunk = nl < 0 ? text.slice(start) : text.slice(start, nl);
    if (chunk) {
      const escaped = escapeHtml(chunk);
      lines[lines.length - 1] += open + escaped + close;
    }
    if (nl < 0) break;
    lines.push("");
    start = nl + 1;
  }
}

/** Hides a drawn line's first `length` characters (a callout's `> `), which
 *  stay in it so its columns are still the note's. */
function hidePrefix(line: Element, length: number) {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let left = length;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.length < left) {
      left -= node.length;
      continue;
    }
    const range = document.createRange();
    range.setStart(line, 0);
    range.setEnd(node, left);
    const prefix = document.createElement("span");
    prefix.hidden = true;
    prefix.append(range.extractContents());
    line.prepend(prefix);
    // A blank line of code keeps its row.
    if (line.textContent!.length === length) line.append(document.createElement("br"));
    return;
  }
}

function getBlockInner(state: EditorState, { from: blockFrom, first, last }: CodeWindow): CachedInner {
  const tree = syntaxTree(state);
  const key = `${first}:${last}`;
  let byKey = innerCache.get(tree);
  const cached = byKey?.get(key);
  if (cached && !cached.inner.isConnected) return cached;

  const { doc } = state;
  const inner = document.createElement("div");
  inner.className = "cm-code-smooth-inner";
  const chunks: Chunk[] = [];
  const block = fenceAt(state, blockFrom, 1);
  // Where each line's code starts, in a block in a quote, callout or list.
  const strips = block && block.from > doc.lineAt(block.from).from ? fenceStrips(doc, block) : null;
  // As the editor nests them: a language's own colour inside the note's.
  const highlighters = [...noteHighlights, ...extraCodeHighlights().map(nested)];
  for (let n = first; n <= last; n += CHUNK_LINES) {
    const count = Math.min(CHUNK_LINES, last - n + 1);
    let cols = 0;
    for (let i = n; i < n + count; i++) {
      const { text } = doc.line(i);
      cols = Math.max(cols, /^[ -~]*$/.test(text) ? text.length : Infinity);
    }
    const el = document.createElement("div");
    el.className = "cm-code-smooth-chunk";
    inner.appendChild(el);
    chunks.push({ el, start: n - first, count, cols, uniform: false });
  }
  const fill = ({ el, start, count }: Chunk) => {
    if (el.firstChild) return;
    const from = doc.line(first + start).from;
    const to = doc.line(first + start + count - 1).to;
    const lines: string[] = [""];
    let pos = from;
    const marks = block ? [...namedMarks(state, block, from, to)].sort((a, b) => a.from - b.from) : [];
    let next = 0;
    const append = (end: number, cls: string | null) => {
      while (pos < end) {
        while (next < marks.length && marks[next].to <= pos) next++;
        const mark = marks[next];
        const marked = !!mark && mark.from <= pos;
        const stop = mark ? Math.min(end, marked ? mark.to : mark.from) : end;
        const named = marked ? (mark.value.spec as { class: string }).class : null;
        appendTextLines(lines, doc.sliceString(pos, stop), cls && named ? `${cls} ${named}` : cls ?? named);
        pos = stop;
      }
    };
    highlightTree(tree, highlighters, (f, t, cls) => {
      // A token across chunks (a long string) is cut to this one.
      const [a, b] = [Math.max(f, from), Math.min(t, to)];
      if (a >= b) return;
      append(a, null);
      append(b, cls);
    }, from, to);
    append(to, null);
    el.innerHTML = lines
      .map((body, i) => `<div class="cm-code-smooth-line" data-ln="${start + i + 1}">${body || "<br>"}</div>`)
      .join("");
    if (!strips) return;
    for (let i = 0; i < count; i++) {
      const n = first + start + i;
      const length = (strips.get(n) ?? 0) - doc.line(n).from;
      if (length > 0) hidePrefix(el.children[i], length);
    }
  };
  if (last - first < FILL_ALL) chunks.forEach(fill);
  const entry: CachedInner = { inner, chunks, fill };

  if (!cached) {
    if (!byKey) {
      byKey = new Map();
      innerCache.set(tree, byKey);
    }
    if (byKey.size >= MAX_CACHED_BLOCKS) {
      const oldest = byKey.keys().next().value;
      if (oldest !== undefined) byKey.delete(oldest);
    }
    byKey.set(key, entry);
  }
  return entry;
}

type Lines = Pick<ActiveOverlay, "chunks" | "fill">;

function lineElAt({ chunks, fill }: Lines, i: number): HTMLElement {
  const chunk = chunks[Math.floor(i / CHUNK_LINES)];
  fill(chunk);
  return chunk.el.children[i - chunk.start] as HTMLElement;
}

/** Where line `i` (from 0) starts, and its height. */
function lineBox(lines: Lines, i: number): { top: number; height: number } {
  const { el, uniform, start, count } = lines.chunks[Math.floor(i / CHUNK_LINES)];
  if (!uniform) {
    const line = lineElAt(lines, i);
    return { top: el.offsetTop + line.offsetTop, height: line.offsetHeight };
  }
  const height = el.getBoundingClientRect().height / count;
  return { top: el.offsetTop + (i - start) * height, height };
}

/** Find the 0-based line index whose midpoint is first below `scrollTop`. */
function lineIndexAtScroll(lines: Lines & { readonly lineCount: number }, scrollTop: number): number {
  let lo = 0;
  let hi = lines.lineCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const { top, height } = lineBox(lines, mid);
    if (top + height * 0.5 <= scrollTop) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Resolve character offset inside a `.cm-code-smooth-line` from a client point. */
function offsetInLine(lineEl: HTMLElement, clientX: number, clientY: number): number {
  const doc = lineEl.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if (doc.caretPositionFromPoint) {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  }
  if (!node || !lineEl.contains(node)) return 0;
  const walker = doc.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
    if (cur === node) return total + offset;
    total += cur.textContent?.length ?? 0;
  }
  return 0;
}

/** Gives each chunk whose lines are one row each its height, so it can stay
 *  empty until it's near what shows; fills the others, to be laid out. */
function sizeChunks({ chunks, inner, fill }: CachedInner, el: HTMLElement, textWidth: number, unwrapped: boolean) {
  // Before `inner` is in the page: measuring lays out what is.
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
  probe.textContent = "0".repeat(100);
  el.appendChild(probe);
  const charWidth = probe.getBoundingClientRect().width / 100;
  probe.remove();
  const fits = unwrapped ? Number.MAX_SAFE_INTEGER : charWidth > 0 ? Math.floor(textWidth / charWidth) - 1 : 0;
  let widest = 0;
  for (const chunk of chunks) {
    chunk.uniform = chunk.cols <= fits;
    if (chunk.uniform) widest = Math.max(widest, chunk.cols);
    chunk.el.style.height = chunk.uniform ? `calc(${chunk.count} * 1lh)` : "";
    if (!chunk.uniform) fill(chunk);
  }
  // An empty chunk has no width of its own to scroll sideways to.
  inner.style.minWidth = unwrapped ? `max(100%, calc(${Math.ceil(widest * charWidth)}px + var(--smooth-pad-left) + var(--smooth-pad-right)))` : "";
}

/** The edges of the character at `col` of a line. */
function charRect(lineEl: HTMLElement, col: number): DOMRect | null {
  const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
  let at = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (col < at + length) {
      const range = document.createRange();
      range.setStart(node, col - at);
      range.setEnd(node, col - at + 1);
      return range.getBoundingClientRect();
    }
    at += length;
  }
  return null;
}

export const isVerticalWheel = (e: WheelEvent) =>
  e.deltaY !== 0 && !e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY);

/** Raw horizontal wheel delta (⇧ turns a plain wheel sideways). */
export const rawHorizontalDelta = (e: WheelEvent) =>
  Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;

export class SmoothCodeScroll {
  private active: ActiveOverlay | null = null;
  private drag: AbortController | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly commitTop: (from: number, top: number) => void,
    private readonly commitClick: (from: number, top: number, lineNum: number, col: number, extend: boolean) => void,
    /** Told how far through the block it is, 0 to 1, as it scrolls; null once it's done. */
    private readonly onProgress: (from: number, progress: number | null) => void = () => {},
  ) {}

  get isActive(): boolean {
    return this.active !== null;
  }

  get activeFrom(): number | null {
    return this.active?.win.from ?? null;
  }

  /** Whether `target` is inside the active smooth-scroll overlay. */
  owns(target: EventTarget | null): boolean {
    return !!this.active && target instanceof Node && this.active.el.contains(target);
  }

  /** Start native smooth scrolling for `win` and apply the triggering `(dy, dx)`.
   *  Returns `false` if unavailable (e.g., too many lines or unmeasured DOM). */
  start(win: CodeWindow, dy: number, dx = 0): boolean {
    const lineCount = win.last - win.first + 1;
    if (lineCount > MAX_SMOOTH_LINES || lineCount <= SHOWN) return false;
    const { view } = this;
    const { doc, selection } = view.state;
    const winFrom = doc.line(win.first).from;
    const winTo = doc.line(win.last).to;
    // Selected text in the block is drawn on the overlay (drawSelection). A
    // selection that reaches out of it is drawn over the page too, by
    // `.cm-code-selection-layer`, which would freeze over the overlay.
    const selected = selection.ranges.filter((r) => !r.empty);
    const overlaps = selected.some((r) => r.from <= winTo && r.to >= winFrom);
    if (overlaps && selected.some((r) => r.from < winFrom || r.to > winTo + 1)) return false;
    if (this.active) {
      if (this.active.win.from === win.from) {
        const { el } = this.active;
        if (dy === 0 && dx !== 0 && el.scrollWidth <= el.clientWidth + 1) return false;
        if (dy !== 0) el.scrollTop += dy;
        if (dx !== 0) el.scrollLeft += dx;
        return true;
      }
      this.dismiss(true);
    }

    const firstEl = lineElement(view, doc.line(firstShown(win)).from);
    const lastEl = lineElement(view, doc.line(lastShown(win)).from);
    if (!firstEl || !lastEl) return false;

    const scroller = view.scrollDOM;
    const sRect = scroller.getBoundingClientRect();
    const fRect = firstEl.getBoundingClientRect();
    const lRect = lastEl.getBoundingClientRect();
    if (fRect.height <= 0 || lRect.bottom <= fRect.top) return false;

    const fStyle = getComputedStyle(firstEl);
    const lStyle = getComputedStyle(lastEl);
    const topPad = parseFloat(fStyle.paddingTop) || 0;
    const bottomPad = parseFloat(lStyle.paddingBottom) || 0;
    const boxTop = fRect.top - sRect.top + scroller.scrollTop + topPad;
    const boxBottom = lRect.bottom - sRect.top + scroller.scrollTop - bottomPad;
    const boxHeight = Math.round(boxBottom - boxTop);
    if (boxHeight < 20) return false;

    const unwrapped = !!view.dom.closest(".unwrapped-code");
    const el = document.createElement("div");
    el.className = unwrapped ? "cm-code-smooth cm-code-smooth-unwrapped" : "cm-code-smooth";
    el.setAttribute("aria-hidden", "true");
    el.style.top = `${boxTop}px`;
    // In a callout the code's box stands in from its line's edges (theme.ts).
    const side = codeSide(firstEl);
    const width = fRect.width - 2 * side;
    el.style.left = `${fRect.left - sRect.left + scroller.scrollLeft + side}px`;
    el.style.width = `${width}px`;
    el.style.height = `${boxHeight}px`;
    // Match exact computed line padding / gutter / font size from the live cell.
    el.style.fontFamily = fStyle.fontFamily;
    el.style.fontSize = fStyle.fontSize;
    el.style.lineHeight = fStyle.lineHeight;
    el.style.whiteSpace = fStyle.whiteSpace;
    el.style.overflowWrap = fStyle.overflowWrap;
    el.style.wordBreak = fStyle.wordBreak;
    el.style.tabSize = fStyle.tabSize;
    if (side) el.style.setProperty("--code-block-bg", fStyle.getPropertyValue("--code-block-bg"));
    else el.style.backgroundColor = fStyle.backgroundColor;
    el.style.setProperty("--smooth-pad-left", fStyle.paddingLeft);
    el.style.setProperty("--smooth-pad-right", fStyle.paddingRight);
    el.style.setProperty("--smooth-inset", fStyle.getPropertyValue("--code-block-inset") || "12px");
    el.style.setProperty("--smooth-gutter", fStyle.getPropertyValue("--code-gutter") || "3.5ch");

    const cached = getBlockInner(view.state, win);
    const { inner, chunks, fill } = cached;
    scroller.appendChild(el);
    if (lineCount > FILL_ALL) {
      sizeChunks(cached, el, width - parseFloat(fStyle.paddingLeft) - parseFloat(fStyle.paddingRight), unwrapped);
    }
    el.appendChild(inner);
    if (dy === 0 && dx !== 0 && el.scrollWidth <= el.clientWidth + 1) {
      inner.remove();
      el.remove();
      return false;
    }
    const abort = new AbortController();
    const { signal } = abort;
    el.addEventListener("pointerdown", this.onPointerDown, { signal });
    scroller.addEventListener("scroll", this.onOuterScroll, { passive: true, signal });
    view.dom.addEventListener("keydown", this.onKeyDown, { capture: true, signal });
    scroller.classList.add("cm-code-smooth-active");

    const initialTop = lineBox(cached, Math.min(win.top, lineCount - 1)).top;
    el.scrollTop = initialTop + dy;
    if (dx !== 0) el.scrollLeft = dx;

    this.active = {
      win,
      el,
      inner,
      chunks,
      fill,
      lineCount,
      maxTop: maxTop(win),
      boxTop,
      boxBottom,
      abort,
      selection: null,
    };
    this.showProgress();
    el.addEventListener("scroll", this.showProgress, { passive: true, signal });
    if (lineCount > FILL_ALL) {
      this.fillNear();
      el.addEventListener("scroll", this.fillNear, { passive: true, signal });
    }
    if (overlaps) {
      const drawn = document.createElement("div");
      drawn.className = "cm-code-smooth-selection";
      el.appendChild(drawn);
      this.active.selection = { el: drawn, ranges: selected, first: 0, last: -1 };
      scroller.classList.add("cm-code-smooth-selected");
      this.drawSelection();
      el.addEventListener("scroll", this.drawSelection, { passive: true, signal });
    }
    return true;
  }

  /** Carries the overlay through an update that left its block's code alone (an
   *  edit or an output elsewhere, more of the note parsed), so a swipe over it
   *  goes on. False if the block changed: the overlay is out of date. */
  keep(u: ViewUpdate, windows: readonly CodeWindow[]): boolean {
    const a = this.active;
    if (!a) return true;
    const { win } = a;
    const { doc } = u.startState;
    const end = doc.line(win.last).to;
    if (syntaxTree(u.state) !== syntaxTree(u.startState) && syntaxTree(u.startState).length < end) return false;
    if (u.docChanged) {
      // Its fences too: they say what language it's in.
      const fenceEnd = win.last < doc.lines ? doc.line(win.last + 1).to : end;
      if (a.selection || u.changes.touchesRange(win.from, fenceEnd)) return false;
    }
    const from = u.changes.mapPos(win.from, 1);
    const next = windows.find((w) => w.from === from);
    if (!next || next.last - next.first !== win.last - win.first || next.top !== win.top) return false;
    a.win = next;
    if (u.geometryChanged) this.view.requestMeasure(this.place);
    return true;
  }

  /** Puts the overlay back over its lines, once what's above changed height. */
  private place = {
    key: this,
    read: () => {
      const a = this.active;
      const line = a && lineElement(this.view, this.view.state.doc.line(firstShown(a.win)).from);
      if (!line) return null;
      const { scrollDOM } = this.view;
      const pad = parseFloat(getComputedStyle(line).paddingTop) || 0;
      return line.getBoundingClientRect().top - scrollDOM.getBoundingClientRect().top + scrollDOM.scrollTop + pad;
    },
    write: (top: number | null) => {
      const a = this.active;
      if (!a || top === null) return;
      a.boxBottom += top - a.boxTop;
      a.boxTop = top;
      a.el.style.top = `${top}px`;
      this.showProgress();
    },
  };

  /** Dismiss the active overlay, optionally committing the settled `top` line. */
  dismiss(commit: boolean) {
    const a = this.active;
    if (!a) return;
    this.active = null;
    a.abort.abort();
    const nextTop = commit ? this.currentTop(a) : a.win.top;
    // Detach `inner` first so its cached node stays immediately reusable.
    a.inner.remove();
    a.el.remove();
    this.view.scrollDOM.classList.remove("cm-code-smooth-active", "cm-code-smooth-selected");
    this.onProgress(a.win.from, null);
    if (commit && nextTop !== a.win.top) {
      this.commitTop(a.win.from, nextTop);
    }
  }

  destroy() {
    this.drag?.abort();
    this.dismiss(false);
  }

  private currentTop(a: ActiveOverlay): number {
    const maxScroll = Math.max(0, a.el.scrollHeight - a.el.clientHeight);
    if (maxScroll > 0 && a.el.scrollTop >= maxScroll - 1) return a.maxTop;
    if (a.el.scrollTop <= 1) return 0;
    return Math.max(0, Math.min(a.maxTop, lineIndexAtScroll(a, a.el.scrollTop)));
  }

  private showProgress = () => {
    const a = this.active;
    if (!a) return;
    const room = a.el.scrollHeight - a.el.clientHeight;
    this.onProgress(a.win.from, room > 0 ? Math.max(0, Math.min(1, a.el.scrollTop / room)) : 0);
  };

  /** Fills the chunks showing, and enough either side that a fast scroll
   *  doesn't reach an empty one first. */
  private fillNear = () => {
    const a = this.active;
    if (!a) return;
    const at = Math.floor(lineIndexAtScroll(a, a.el.scrollTop) / CHUNK_LINES);
    for (let i = Math.max(0, at - 3); i <= Math.min(a.chunks.length - 1, at + 4); i++) a.fill(a.chunks[i]);
  };

  /** Draws the selected text's highlight as codeLayers.ts does on the live
   *  lines, on those showing and some either side. */
  private drawSelection = () => {
    const a = this.active;
    const s = a?.selection;
    if (!a || !s) return;
    const count = a.lineCount;
    const top = lineIndexAtScroll(a, a.el.scrollTop);
    const need = [Math.max(0, top - 2), Math.min(count - 1, top + SHOWN + 2)];
    if (need[0] >= s.first && need[1] <= s.last) return;
    s.first = Math.max(0, top - CHUNK_LINES);
    s.last = Math.min(count - 1, top + SHOWN + CHUNK_LINES);

    const { doc } = this.view.state;
    const style = getComputedStyle(a.el);
    const rowHeight = parseFloat(style.lineHeight);
    const breakWidth = parseFloat(style.fontSize) * 0.6;
    const padLeft = parseFloat(style.getPropertyValue("--smooth-pad-left")) || 0;
    const padRight = parseFloat(style.getPropertyValue("--smooth-pad-right")) || 0;
    const { top: innerTop, width: innerWidth } = a.inner.getBoundingClientRect();
    const textRight = innerWidth - padRight;
    const boxes: string[] = [];
    for (const r of s.ranges) {
      const lines: { blank: boolean; rows: { left: number; top: number; right: number; height: number }[] }[] = [];
      for (let i = s.first; i <= s.last; i++) {
        const line = doc.line(a.win.first + i);
        const from = Math.max(r.from, line.from) - line.from;
        const to = Math.min(r.to, line.to) - line.from;
        const newline = r.to > line.to;
        if (from > to || (from === to && !newline)) continue;
        const el = lineElAt(a, i);
        const box = el.getBoundingClientRect();
        // Fractions of a pixel kept: rounded, the lines' boxes would leave gaps.
        const lineTop = box.top - innerTop;
        const { height } = box;
        const count = Math.max(1, Math.round(height / rowHeight));
        const rowOf = (c: DOMRect) => Math.max(0, Math.min(count - 1, Math.floor(((c.top + c.bottom) / 2 - box.top) / rowHeight)));
        const start = from > 0 ? charRect(el, from) : null;
        const before = to > 0 ? charRect(el, to - 1) : null;
        const startRow = start ? rowOf(start) : from > 0 && before ? rowOf(before) : 0;
        const startLeft = start ? start.left - box.left : from > 0 && before ? before.right - box.left : padLeft;
        const endRow = before ? rowOf(before) : 0;
        const right = (before ? before.right - box.left : padLeft) + (newline ? breakWidth : 0);
        const rows = [];
        for (let row = startRow; row <= endRow; row++) {
          rows.push({
            left: row === startRow ? startLeft : padLeft,
            top: lineTop + (row * height) / count,
            right: row === endRow ? right : textRight,
            height: height / count,
          });
        }
        lines.push({ blank: line.length === 0, rows });
      }
      lines.forEach(({ blank, rows }, i) => {
        const [prev, next] = [lines[i - 1]?.rows.at(-1), lines[i + 1]?.rows[0]];
        if (blank && prev && next && rows[0]) rows[0].right = Math.max(rows[0].right, Math.min(prev.right, next.right));
        for (const b of rows) {
          boxes.push(`<div class="cm-code-selection" style="left:${b.left}px;top:${b.top}px;width:${Math.max(0, b.right - b.left)}px;height:${b.height}px"></div>`);
        }
      });
    }
    s.el.innerHTML = boxes.join("");
  };

  private onOuterScroll = () => {
    const a = this.active;
    if (!a) return;
    const { scrollTop, clientHeight } = this.view.scrollDOM;
    if (a.boxBottom < scrollTop - 40 || a.boxTop > scrollTop + clientHeight + 40) {
      this.dismiss(true);
    }
  };

  private onPointerDown = (e: PointerEvent) => {
    const a = this.active;
    if (!a) return;
    // The menu a right-click opens is for what's selected.
    if (e.button !== 0) {
      this.dismiss(true);
      return;
    }
    const lineEl = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>(".cm-code-smooth-line");
    const rel = lineEl ? Number(lineEl.dataset.ln) - 1 : a.win.top;
    const lineNum = Math.max(a.win.first, Math.min(a.win.last, a.win.first + rel));
    const col = lineEl ? offsetInLine(lineEl, e.clientX, e.clientY) : 0;
    const top = this.currentTop(a);
    e.preventDefault();
    this.dismiss(false);
    this.commitClick(a.win.from, top, lineNum, col, e.shiftKey);
    this.dragFrom(e);
  };

  /** The press was the overlay's, so the editor doesn't see it: a drag from
   *  there selects here. */
  private dragFrom(press: PointerEvent) {
    const { view } = this;
    const { anchor } = view.state.selection.main;
    this.drag?.abort();
    this.drag = new AbortController();
    const { signal } = this.drag;
    const end = () => this.drag?.abort();
    let moved = false;
    window.addEventListener("pointermove", (e) => {
      if (!(e.buttons & 1)) return end();
      moved ||= Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 3;
      if (!moved) return;
      const head = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
      if (head !== view.state.selection.main.head) view.dispatch({ selection: { anchor, head }, userEvent: "select.pointer" });
    }, { signal });
    window.addEventListener("pointerup", end, { signal });
    window.addEventListener("pointercancel", end, { signal });
  }

  private onKeyDown = () => {
    this.dismiss(true);
  };
}

export const smoothTheme = EditorView.baseTheme({
  ".cm-code-smooth": {
    position: "absolute",
    zIndex: "1",
    overflowY: "auto",
    overflowX: "hidden",
    overscrollBehavior: "auto",
    fontVariantLigatures: "none",
    backgroundColor: "var(--code-block-bg)",
    boxShadow: "inset 1px 0 var(--code-block-border), inset -1px 0 var(--code-block-border)",
    boxSizing: "border-box",
    // The block's own thumb shows where it is.
    scrollbarWidth: "none",
    cursor: "text",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  // Its selected text is drawn on the overlay instead.
  ".cm-code-smooth-selected .cm-code-selection-layer": { visibility: "hidden" },
  ".cm-code-smooth-selection": { position: "absolute", left: "0", top: "0", pointerEvents: "none" },
  ".cm-code-smooth-chunk": { position: "relative" },
  ".cm-code-smooth::-webkit-scrollbar": { display: "none" },
  ".cm-code-smooth-unwrapped": {
    overflowX: "auto",
    borderLeft: "1px solid var(--code-block-border)",
    borderRight: "1px solid var(--code-block-border)",
    boxShadow: "none",
  },
  ".cm-code-smooth-line": {
    position: "relative",
    paddingLeft: "var(--smooth-pad-left)",
    paddingRight: "var(--smooth-pad-right)",
  },
  ".cm-code-smooth-line::before": {
    content: "attr(data-ln)",
    position: "absolute",
    left: "var(--smooth-inset)",
    width: "calc(var(--smooth-gutter) - 1ch)",
    textAlign: "right",
    color: "var(--fg-faint)",
    fontStyle: "normal",
    fontWeight: "normal",
    userSelect: "none",
    pointerEvents: "none",
  },
  ".cm-code-smooth-unwrapped .cm-code-smooth-line": {
    width: "max-content",
    minWidth: "100%",
    boxSizing: "border-box",
  },
  ".cm-code-smooth-unwrapped .cm-code-smooth-inner": { width: "max-content", minWidth: "100%" },
  ".cm-code-smooth-unwrapped .cm-code-smooth-line::before": {
    zIndex: "1",
    left: "0",
    top: "0",
    bottom: "0",
    width: "var(--smooth-pad-left)",
    paddingRight: "1ch",
    boxSizing: "border-box",
    backgroundColor: "var(--code-block-bg)",
    position: "sticky",
    display: "inline-block",
    marginLeft: "calc(-1 * var(--smooth-pad-left))",
  },
});
