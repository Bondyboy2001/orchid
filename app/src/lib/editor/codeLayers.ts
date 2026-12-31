// A code block's selection, as Obsidian shows it: each selected line
// highlighted as far as its text goes (plus a character for the line break),
// the line's full height. CodeMirror's own selection is drawn beneath the
// text, where the block's background (on its lines, so it never drifts from
// them) hides it; this one is drawn over the text with a translucent tint.
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { holdsBlocks } from "./codeBlocks";
import { base, firstShown, lastShown, lineElement, windowOnLine } from "./codeGeometry";
import { codeWindows } from "./codeWindow";
import { type EditorState, type Extension, Facet, Prec } from "@codemirror/state";
import { EditorView, layer, type LayerMarker, type ViewUpdate } from "@codemirror/view";

/** Other spans whose selection is drawn here, not by the editor (a notebook's
 *  prose: its own selection is hidden there). */
export const drawnSelections = Facet.define<(state: EditorState) => readonly { from: number; to: number }[]>();

/** The fenced code blocks on screen, and the spans drawnSelections gives,
 *  each cut to what of it shows. */
function visibleBlocks(view: EditorView): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const providers = view.state.facet(drawnSelections);
  const spans = providers.length ? providers.flatMap((f) => f(view.state)) : [];
  const tree = syntaxTree(view.state);
  for (const range of view.visibleRanges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        if (node.name !== "FencedCode") return holdsBlocks(node.name);
        out.push({ from: Math.max(node.from, range.from), to: Math.min(node.to, range.to) });
        return false;
      },
    });
    for (const s of spans) if (s.from <= range.to && s.to >= range.from) out.push({ from: Math.max(s.from, range.from), to: Math.min(s.to, range.to) });
  }
  return out;
}

/** The text's left and right edges (the lines span the content's width). */
function contentEdges(view: EditorView) {
  const rect = view.contentDOM.getBoundingClientRect();
  const style = getComputedStyle(view.contentDOM);
  return { left: rect.left + parseFloat(style.paddingLeft), right: rect.right - parseFloat(style.paddingRight) };
}

/** Where `pos` is drawn, from the character there when it starts one: the
 *  block's controls sit at its first position, and WebKit can measure them
 *  (an empty box at the baseline) instead of the text. */
function textCoords(view: EditorView, pos: number, side: -1 | 1) {
  const char = side > 0 && pos < view.state.doc.lineAt(pos).to ? view.coordsForChar(pos) : null;
  return char ? { left: char.left, right: char.left, top: char.top, bottom: char.bottom } : view.coordsAtPos(pos, side);
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface LineStyle {
  lineHeight: number;
  fontSize: number;
  whiteSpace: string;
  paddingTop: number;
  paddingBottom: number;
  paddingLeft: number;
  /** A list line's first row starts this far left of its others (negative). */
  textIndent: number;
  paddingRight: number;
  borderLeft: number;
  borderRight: number;
}

function readLineStyle(view: EditorView, el: HTMLElement, cache: Map<string, LineStyle>): LineStyle {
  // A list line's hang is on the line itself (`--hang`).
  const key = el.className + el.style.cssText;
  let style = cache.get(key);
  if (!style) {
    const cs = getComputedStyle(el);
    style = {
      lineHeight: parseFloat(cs.lineHeight) || view.defaultLineHeight,
      fontSize: parseFloat(cs.fontSize),
      whiteSpace: cs.whiteSpace,
      paddingTop: parseFloat(cs.paddingTop),
      paddingBottom: parseFloat(cs.paddingBottom),
      paddingLeft: parseFloat(cs.paddingLeft),
      textIndent: Math.min(0, parseFloat(cs.textIndent) || 0),
      paddingRight: parseFloat(cs.paddingRight),
      borderLeft: parseFloat(cs.borderLeftWidth),
      borderRight: parseFloat(cs.borderRightWidth),
    };
    cache.set(key, style);
  }
  return style;
}

export interface KeyedRect {
  readonly key: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface RectNode {
  el: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
}

const groupNodes = new WeakMap<HTMLElement, Map<string, RectNode>>();

function applyRect(node: RectNode, item: KeyedRect) {
  const { style } = node.el;
  if (node.left !== item.left) {
    style.left = `${item.left}px`;
    node.left = item.left;
  }
  if (node.top !== item.top) {
    style.top = `${item.top}px`;
    node.top = item.top;
  }
  if (node.width !== item.width) {
    style.width = `${item.width}px`;
    node.width = item.width;
  }
  if (node.height !== item.height) {
    style.height = `${item.height}px`;
    node.height = item.height;
  }
}

function createRect(item: KeyedRect): RectNode {
  const el = document.createElement("div");
  el.className = "cm-code-selection";
  el.style.left = `${item.left}px`;
  el.style.top = `${item.top}px`;
  el.style.width = `${item.width}px`;
  el.style.height = `${item.height}px`;
  return { el, left: item.left, top: item.top, width: item.width, height: item.height };
}

/** A single layer marker that reconciles its `.cm-code-selection` children by
 *  stable `(range, line.from, piece)` key instead of array index. When the
 *  viewport scrolls up or down while dragging, lines that stay visible keep
 *  their exact DOM node with zero style writes, and lines that scroll off are
 *  recycled for newly-visible lines. */
export class SelectionGroup implements LayerMarker {
  constructor(readonly items: readonly KeyedRect[]) {}

  draw(): HTMLElement {
    const group = document.createElement("div");
    group.className = "cm-code-selection-group";
    const map = new Map<string, RectNode>();
    for (const item of this.items) {
      const node = createRect(item);
      map.set(item.key, node);
      group.appendChild(node.el);
    }
    groupNodes.set(group, map);
    return group;
  }

  update(dom: HTMLElement, old: LayerMarker): boolean {
    if (!(old instanceof SelectionGroup)) return false;
    if (this.eq(old)) return true;
    const prevMap = groupNodes.get(dom);
    if (!prevMap) return false;
    const nextMap = new Map<string, RectNode>();
    const added: KeyedRect[] = [];
    for (const item of this.items) {
      const existing = prevMap.get(item.key);
      if (existing) {
        prevMap.delete(item.key);
        applyRect(existing, item);
        nextMap.set(item.key, existing);
      } else {
        added.push(item);
      }
    }
    // Recycle DOM nodes from lines that left the selection or viewport.
    const leftover = prevMap.values();
    for (const item of added) {
      const reused = leftover.next();
      if (!reused.done) {
        applyRect(reused.value, item);
        nextMap.set(item.key, reused.value);
      } else {
        const node = createRect(item);
        nextMap.set(item.key, node);
        dom.appendChild(node.el);
      }
    }
    for (const unused of leftover) unused.el.remove();
    groupNodes.set(dom, nextMap);
    return true;
  }

  eq(other: LayerMarker): boolean {
    if (!(other instanceof SelectionGroup) || this.items.length !== other.items.length) return false;
    for (let i = 0; i < this.items.length; i++) {
      const a = this.items[i];
      const b = other.items[i];
      if (a.key !== b.key || a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height) return false;
    }
    return true;
  }
}

/** Severity of updates accumulated since the last `markers()` pass:
 *  - 0 ("none"): pure selection change — keep edges, blocks, styles, fullLines, lineWidths
 *  - 1 ("viewport"): viewport scrolled without geometry/doc/syntax change — refresh blocks, keep edges, styles, fullLines, lineWidths
 *  - 2 ("height"): heightChanged without doc/syntax/width/scale change — refresh blocks & fullLines, keep styles, edges, lineWidths
 *  - 3 ("full"): doc/syntax/width/scale or direct docViewUpdate — rebuild everything */
const enum Dirty {
  None = 0,
  Viewport = 1,
  Height = 2,
  Full = 3,
}

interface MeasureCache {
  /** Accumulated update severity since last `markers()` call, or `null` when
   *  `markers()` is triggered directly by `docViewUpdate` (e.g. `codeScroll.ts`). */
  pending: Dirty | null;
  scaleX: number;
  scaleY: number;
  contentWidth: number;
  edges: { left: number; right: number };
  blocks: { from: number; to: number }[];
  styles: Map<string, LineStyle>;
  /** Layer-relative boxes for full lines (`a === line.from && b === line.to`),
   *  keyed by `line.from * 2 + (newline ? 1 : 0)`. Invariant to pure scroll. */
  fullLines: Map<number, readonly Box[]>;
  /** Horizontal text width (`end.right - shownLeft`) for single-row wrapped
   *  full lines, keyed by `line.from`. Invariant to scroll and `heightChanged`,
   *  avoiding `coordsAtPos` DOM Range layouts when blocks above change height. */
  lineWidths: Map<number, number>;
}

const caches = new WeakMap<EditorView, MeasureCache>();

/** The highlight over `from`–`to` of one line (and its line break, if
 *  `newline`): a box per row it covers, the rows' full height, in the
 *  window's coordinates. */
function linePieces(
  view: EditorView,
  from: number,
  to: number,
  newline: boolean,
  edges: { left: number; right: number },
  styleCache: Map<string, LineStyle>,
  widthCache: Map<number, number>,
): Box[] {
  const line = view.state.doc.lineAt(from);
  const el = lineElement(view, line.from);
  if (!el) return [];
  const style = readLineStyle(view, el, styleCache);
  // A line break shows as about a character's width (monospace runs 0.6em).
  const breakWidth = newline ? style.fontSize * 0.6 : 0;
  // The text's rows, not the block's padding above its first line and below its last.
  const box = el.getBoundingClientRect();
  const lineTop = box.top + style.paddingTop * view.scaleY;
  const lineBottom = box.bottom - style.paddingBottom * view.scaleY;
  const rect = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, right: Math.max(left, right), bottom });
  const shownLeft = box.left + (style.borderLeft + style.paddingLeft + style.textIndent) * view.scaleX;
  const fullLine = from === line.from && to === line.to;
  if (fullLine && line.length === 0) {
    if (style.whiteSpace === "pre") {
      const shownRight = box.right - style.borderRight * view.scaleX;
      const right = Math.min(shownLeft + breakWidth, shownRight);
      return right > shownLeft ? [rect(shownLeft, lineTop, right, lineBottom)] : [];
    }
    return [rect(shownLeft, lineTop, shownLeft + breakWidth, lineBottom)];
  }
  if (fullLine) {
    const isPre = style.whiteSpace === "pre";
    const singleRow = isPre || lineBottom - lineTop <= style.lineHeight * 1.5 * view.scaleY;
    if (singleRow) {
      const cachedWidth = widthCache.get(line.from);
      if (cachedWidth !== undefined) {
        const right = isPre
          ? Math.min(shownLeft + cachedWidth + breakWidth, box.right - style.borderRight * view.scaleX)
          : shownLeft + cachedWidth + breakWidth;
        return right > shownLeft ? [rect(shownLeft, lineTop, right, lineBottom)] : [];
      }
    }
    const end = view.coordsAtPos(to, -1);
    if (!end) return [];
    if (singleRow) {
      widthCache.set(line.from, isPre ? end.right - shownLeft : Math.max(0, end.right - shownLeft));
    }
    if (isPre) {
      const shownRight = box.right - style.borderRight * view.scaleX;
      const right = Math.min(end.right + breakWidth, shownRight);
      return right > shownLeft ? [rect(shownLeft, lineTop, right, lineBottom)] : [];
    }
    // Single-row line: no wrapping, so skip measuring the start character.
    if (singleRow) return [rect(shownLeft, lineTop, end.right + breakWidth, lineBottom)];
  }
  const [start, end] = [textCoords(view, from, 1), view.coordsAtPos(to, -1)];
  if (!start || !end) return [];
  // From a line's start, where its text starts: WebKit measures one
  // character on whole pixels but the line's text on fractions of one.
  const startLeft = from === line.from ? shownLeft : start.left;
  // Code that doesn't wrap (codeScroll.ts) is one row, highlighted only where it shows.
  if (style.whiteSpace === "pre") {
    const shownRight = box.right - style.borderRight * view.scaleX;
    const [left, right] = [Math.max(startLeft, shownLeft), Math.min(end.right + breakWidth, shownRight)];
    return right > left ? [rect(left, lineTop, right, lineBottom)] : [];
  }
  const first = from === line.from ? start : textCoords(view, line.from, 1);
  const last = to === line.to ? end : view.coordsAtPos(line.to, -1);
  if (!first || !last) return [];
  const sameRow = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) => Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) < (a.bottom - a.top) / 2;
  const lead = (c: { top: number; bottom: number }) => Math.max(0, (style.lineHeight - (c.bottom - c.top)) / 2);
  const rowTop = (c: { top: number; bottom: number }) => (sameRow(c, first) ? lineTop : c.top - lead(c));
  const rowBottom = (c: { top: number; bottom: number }) => (sameRow(c, last) ? lineBottom : c.bottom + lead(c));
  if (sameRow(start, end)) {
    return [rect(startLeft, rowTop(start), end.right + breakWidth, rowBottom(start))];
  }
  // A wrapped line: the first row from the start on, whole rows between, the last up to the end.
  const textLeft = edges.left + style.borderLeft + style.paddingLeft;
  const textRight = edges.right - style.borderRight - style.paddingRight;
  const out = [rect(startLeft, rowTop(start), textRight, rowBottom(start))];
  if (rowTop(end) > rowBottom(start)) out.push(rect(textLeft, rowBottom(start), textRight, rowTop(end)));
  out.push(rect(textLeft, rowTop(end), end.right + breakWidth, rowBottom(end)));
  return out;
}

const selection = layer({
  above: true,
  class: "cm-code-selection-layer",
  markers(view) {
    const prev = caches.get(view);
    const kind = prev?.pending ?? Dirty.Full;
    if (prev) prev.pending = null;
    const ranges = view.state.selection.ranges.filter((r) => !r.empty);
    if (!ranges.length) {
      // What moved since was never measured: the next selection starts afresh.
      if (kind !== Dirty.None) caches.delete(view);
      return [];
    }
    const contentWidth = view.contentDOM.clientWidth;
    const sameLayout = !!prev && prev.scaleX === view.scaleX && prev.scaleY === view.scaleY && prev.contentWidth === contentWidth;
    let cache: MeasureCache;
    if (sameLayout && kind === Dirty.None) {
      cache = prev;
    } else if (sameLayout && kind === Dirty.Viewport) {
      prev.blocks = visibleBlocks(view);
      cache = prev;
    } else if (sameLayout && kind === Dirty.Height) {
      prev.blocks = visibleBlocks(view);
      prev.fullLines.clear();
      cache = prev;
    } else {
      cache = {
        pending: null,
        scaleX: view.scaleX,
        scaleY: view.scaleY,
        contentWidth,
        edges: contentEdges(view),
        blocks: visibleBlocks(view),
        styles: new Map(),
        fullLines: new Map(),
        lineWidths: new Map(),
      };
      caches.set(view, cache);
    }
    if (!cache.blocks.length) return [];
    const { doc } = view.state;
    const windows = codeWindows(view.state);
    const at = base(view);
    const toLayer = (b: Box): Box => ({ left: b.left - at.left, top: b.top - at.top, right: b.right - at.left, bottom: b.bottom - at.top });
    const items: KeyedRect[] = [];
    for (let ri = 0; ri < ranges.length; ri++) {
      const r = ranges[ri];
      for (let bi = 0; bi < cache.blocks.length; bi++) {
        const block = cache.blocks[bi];
        const [from, to] = [Math.max(r.from, block.from), Math.min(r.to, block.to)];
        if (from > to || (from === to && r.to <= to)) continue;
        // Each selected line's layer-relative boxes, and whether it's a blank line.
        const lines: { from: number; boxes: readonly Box[]; blank: boolean }[] = [];
        const lastLine = doc.lineAt(to).number;
        for (let n = doc.lineAt(from).number; n <= lastLine; n++) {
          // Skip lines hidden inside a scrolled codeWindow gap so large blocks stay fast
          // and never cache empty rects for hidden lines.
          const w = windowOnLine(windows, n);
          if (w) {
            if (n < firstShown(w)) {
              n = firstShown(w) - 1;
              continue;
            }
            if (n > lastShown(w)) {
              n = w.last;
              continue;
            }
          }
          const line = doc.line(n);
          const [a, b] = [Math.max(from, line.from), Math.min(to, line.to)];
          const newline = r.to > line.to;
          if (a >= b && !newline) continue;
          const full = a === line.from && b === line.to;
          const key = line.from * 2 + (newline ? 1 : 0);
          let boxes = full ? cache.fullLines.get(key) : undefined;
          if (!boxes) {
            boxes = linePieces(view, a, b, newline, cache.edges, cache.styles, cache.lineWidths).map(toLayer);
            if (full && boxes.length) cache.fullLines.set(key, boxes);
          }
          if (boxes.length) lines.push({ from: line.from, boxes, blank: line.length === 0 });
        }
        // A blank line between two selected ones reaches as far as the shorter
        // of them, so the selection's left side stays one unbroken band.
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const [prevBox, nextBox] = [lines[i - 1]?.boxes.at(-1), lines[i + 1]?.boxes[0]];
          const clamp = l.blank && l.boxes.length === 1 && prevBox && nextBox ? Math.min(prevBox.right, nextBox.right) : -Infinity;
          for (let pi = 0; pi < l.boxes.length; pi++) {
            const b = l.boxes[pi];
            const right = Math.max(b.right, clamp);
            items.push({
              key: `${ri}:${l.from}:${pi}`,
              left: b.left,
              top: b.top,
              width: right - b.left,
              height: b.bottom - b.top,
            });
          }
        }
      }
    }
    return items.length ? [new SelectionGroup(items)] : [];
  },
  update(u: ViewUpdate) {
    const windowMoved = codeWindows(u.state) !== codeWindows(u.startState);
    const changed = u.docChanged || u.selectionSet || u.viewportChanged || u.geometryChanged || windowMoved;
    if (!changed) return false;
    const cache = caches.get(u.view);
    if (u.docChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) {
      caches.delete(u.view);
    } else if (cache) {
      const next = u.geometryChanged || windowMoved ? Dirty.Height : u.viewportChanged ? Dirty.Viewport : Dirty.None;
      cache.pending = cache.pending === null ? next : Math.max(cache.pending, next);
      if (cache.pending === Dirty.None && !cache.blocks.length) return false;
    }
    if (!u.state.selection.ranges.some((r) => !r.empty) && !u.startState.selection.ranges.some((r) => !r.empty)) return false;
    return true;
  },
});

/** Whether all that is selected is code, each range in one fenced block. */
function onlyCode(state: EditorState): boolean {
  let any = false;
  for (const { from, to, empty } of state.selection.ranges) {
    if (empty) continue;
    any = true;
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1);
    while (node && node.name !== "FencedCode") node = node.parent;
    if (!node || node.to < to) return false;
  }
  return any;
}

/** The editor's own selection goes the note's full width: beside a block set in
 *  from a callout's edges it would show, so with only code selected it is hidden. */
const hideBehind: Extension = [
  EditorView.editorAttributes.of((view) => (onlyCode(view.state) ? { class: "cm-only-code-selected" } : null)),
  EditorView.baseTheme({ "&.cm-only-code-selected .cm-selectionLayer": { display: "none" } }),
];

/** Below the cursor (later layers are drawn lower). */
export const codeLayers: Extension = [Prec.lowest(selection), hideBehind];
