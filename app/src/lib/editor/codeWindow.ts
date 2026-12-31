// A long code block its button made scrollable shows SHOWN lines at a time and
// scrolls up and down inside itself: by the wheel over it, or by the cursor
// (arrow keys, typing, find), which the block follows. A thumb at its right
// edge shows where it is. Every other block shows all its lines.
//
// The block isn't a scrolling box: CodeMirror lays every line out in its one
// scroller and works out where things are from the heights it measured, so
// a box that scrolled inside it would leave clicks, the cursor and what it
// draws in the wrong place. The lines outside the block's window are hidden
// instead (a block replacement each side), and scrolling moves the window a
// line at a time.
import { foldedRanges, syntaxTree } from "@codemirror/language";
import { type ChangeDesc, EditorSelection, type EditorState, type Extension, MapMode, Prec, type Range, StateEffect, StateField, type Text, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, layer, RectangleMarker, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { wheelUnit } from "../pageZoom";
import { codeBlocks, codeLineRange, fenceAt, fenceLineRange, findByFrom } from "./codeBlocks";
import { base, codeSide, type CodeWindow, firstShown, lastShown, lineElement, maxTop, SHOWN, windowOnLine, windowsShowing } from "./codeGeometry";
import { isVerticalWheel, rawHorizontalDelta, SmoothCodeScroll, smoothTheme } from "./codeSmooth";
import { breaksLines, changesFenceMarks, editedCode, editOutsideFences, editStaysInline } from "./inlineEdit";

/** Scrolls the block starting at `from` to show from line `top` of its code. */
export const scrollWindow = StateEffect.define<{ from: number; top: number }>();

/** Makes the block starting at `from` scrollable, or shows all its lines again. */
export const setScrollable = StateEffect.define<{ from: number; on: boolean }>();

interface Windows {
  /** Where the blocks made scrollable start (a short one has no window). */
  readonly scrollable: readonly number[];
  readonly windows: readonly CodeWindow[];
  readonly hidden: DecorationSet;
}

class Gap extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = "cm-code-window-gap";
    return el;
  }
  get estimatedHeight() {
    return 0;
  }
}

const gap = Decoration.replace({ block: true, widget: new Gap() });

const withTop = (w: CodeWindow, top: number): CodeWindow => {
  const clamped = Math.max(0, Math.min(top, maxTop(w)));
  return clamped === w.top ? w : { ...w, top: clamped };
};

function isFolded(state: EditorState, from: number, to: number): boolean {
  let hit = false;
  foldedRanges(state).between(from, to, () => {
    hit = true;
    return false;
  });
  return hit;
}

/** The scrollable blocks' windows, from `state`'s tree as parsed so far, each
 *  keeping the scroll it had in `before` (mapped to `state`). A folded block
 *  is left to its fold. */
function windowsOf(state: EditorState, scrollable: readonly number[], before: readonly CodeWindow[]): CodeWindow[] {
  if (!scrollable.length) return [];
  const tops = before.length ? new Map(before.map((w) => [w.from, w.top])) : null;
  const out: CodeWindow[] = [];
  for (const block of codeBlocks(state, syntaxTree(state))) {
    if (!scrollable.includes(block.from)) continue;
    // Too few characters for SHOWN lines: no need to count them.
    if (block.to - block.from <= SHOWN) continue;
    const [first, last] = codeLineRange(state.doc, block);
    if (last - first + 1 <= SHOWN || isFolded(state, block.from, block.to)) continue;
    out.push(withTop({ from: block.from, first, last, top: 0 }, tops?.get(block.from) ?? 0));
  }
  return out;
}

const GAP_CHUNK = 512;

function pushGaps(doc: EditorState["doc"], out: Range<Decoration>[], base: number, a: number, b: number) {
  let cur = a;
  while (cur <= b) {
    const end = Math.min(b, base + (Math.floor((cur - base) / GAP_CHUNK) + 1) * GAP_CHUNK - 1);
    out.push(gap.range(doc.line(cur).from, doc.line(end).to));
    cur = end + 1;
  }
}

/** The gaps over the lines `w` hides. */
function gapsOf(doc: EditorState["doc"], w: CodeWindow): Range<Decoration>[] {
  const out: Range<Decoration>[] = [];
  if (w.top > 0) pushGaps(doc, out, w.first, w.first, firstShown(w) - 1);
  if (lastShown(w) < w.last) pushGaps(doc, out, w.first, lastShown(w) + 1, w.last);
  return out;
}

const hiddenOf = (state: EditorState, windows: readonly CodeWindow[]) => Decoration.set(windows.flatMap((w) => gapsOf(state.doc, w)));

/** `hidden` with the gaps of `w`'s block as `w` has them. */
const regap = (doc: EditorState["doc"], hidden: DecorationSet, w: CodeWindow) =>
  hidden.update({ filterFrom: doc.line(w.first).from, filterTo: doc.line(w.last).to, filter: () => false, add: gapsOf(doc, w), sort: true });

/** The window of the long block holding `pos` (including its fences). */
function windowAtPos(state: EditorState, windows: readonly CodeWindow[], pos: number): CodeWindow | null {
  const onLine = windowOnLine(windows, state.doc.lineAt(pos).number);
  if (onLine) return onLine;
  const fence = fenceAt(state, pos) ?? fenceAt(state, state.doc.lineAt(pos).to);
  return fence ? findByFrom(windows, fence.from) : null;
}

/** `w` scrolled just enough to show line `n`. */
function showing(w: CodeWindow, n: number): CodeWindow {
  if (n < firstShown(w)) return withTop(w, n - w.first);
  if (n > lastShown(w)) return withTop(w, n - w.first - SHOWN + 1);
  return w;
}

const sameWindowLines = (a: readonly CodeWindow[], b: readonly CodeWindow[], changes: ChangeDesc | null) =>
  a.length === b.length &&
  a.every((w, i) => {
    const prev = b[i];
    return w.first === prev.first && w.last === prev.last && w.top === prev.top && w.from === (changes ? changes.mapPos(prev.from, 1) : prev.from);
  });

function treeCoversChanges(state: EditorState, tr: Transaction): boolean {
  let maxToB = 0;
  tr.changes.iterChangedRanges((_fromA, _toA, _fromB, toB) => {
    if (toB > maxToB) maxToB = toB;
  });
  return syntaxTree(state).length >= state.doc.lineAt(Math.min(state.doc.length, maxToB)).to;
}

/** Whether every edit is inside a block that has no window, before or after it. */
function editInsideUnwindowed(tr: Transaction, scrollable: readonly number[]): boolean {
  let safe = true;
  tr.changes.iterChangedRanges((...range) => {
    if (!safe) return;
    const edited = editedCode(tr, ...range);
    safe = !!edited && !(Math.max(edited.lines, edited.linesNow) > SHOWN && scrollable.includes(edited.block.from));
  });
  return safe;
}

/** Update `windows` incrementally when every change stays strictly inside the
 *  code body of a single existing windowed block without fence characters and
 *  keeps it longer than `SHOWN` lines. Returns `null` if a full scan is needed. */
function editInsideSingleWindow(tr: Transaction, windows: readonly CodeWindow[]): readonly CodeWindow[] | null {
  if (!windows.length) return null;
  const { startState, state, changes } = tr;
  let targetIdx = -1;
  let safe = true;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    if (changesFenceMarks(tr, fromA, toA, fromB, toB)) {
      safe = false;
      return;
    }
    const wFrom = windowOnLine(windows, startState.doc.lineAt(fromA).number);
    if (!wFrom) {
      safe = false;
      return;
    }
    const endPos = startState.doc.line(wFrom.last).to;
    if (fromA < startState.doc.line(wFrom.first).from || toA > endPos) {
      safe = false;
      return;
    }
    const idx = windows.indexOf(wFrom);
    if (targetIdx === -1) targetIdx = idx;
    else if (targetIdx !== idx) safe = false;
  });
  if (!safe || targetIdx < 0) return null;

  const w = windows[targetIdx];
  const lineDelta = state.doc.lines - startState.doc.lines;
  const newLast = w.last + lineDelta;
  if (newLast - w.first + 1 <= SHOWN) return null;

  const out = windows.slice();
  out[targetIdx] = withTop({ from: w.from, first: w.first, last: newLast, top: w.top }, w.top);
  for (let i = targetIdx + 1; i < out.length; i++) {
    const cur = out[i];
    const from = changes.mapPos(cur.from, 1);
    out[i] = { ...cur, from, first: cur.first + lineDelta, last: cur.last + lineDelta };
  }
  return out;
}

function nextWindows(value: Windows, scrollable: readonly number[], tr: Transaction): readonly CodeWindow[] {
  const { state } = tr;
  if (!scrollable.length) return value.windows.length ? [] : value.windows;
  const toggled = tr.effects.some((e) => e.is(setScrollable));
  const blocksMoved = toggled || tr.docChanged || syntaxTree(state) !== syntaxTree(tr.startState) || foldedRanges(state) !== foldedRanges(tr.startState);
  let windows = value.windows;
  if (blocksMoved) {
    const canIncremental =
      tr.docChanged &&
      !toggled &&
      !tr.reconfigured &&
      foldedRanges(state) === foldedRanges(tr.startState);
    const fullStart = canIncremental && syntaxTree(tr.startState).length >= tr.startState.doc.length;
    if (canIncremental && (windows.length > 0 || fullStart) && !breaksLines(tr) && editStaysInline(tr)) {
      if (windows.length) {
        let changed = false;
        const mapped = windows.map((w) => {
          const from = tr.changes.mapPos(w.from, 1);
          if (from === w.from) return w;
          changed = true;
          return { ...w, from };
        });
        if (changed) windows = mapped;
      }
    } else if (fullStart && (editOutsideFences(tr) || editInsideUnwindowed(tr, value.scrollable)) && treeCoversChanges(state, tr)) {
      if (windows.length) {
        let changed = false;
        const mapped = windows.map((w) => {
          const from = tr.changes.mapPos(w.from, 1);
          const delta = state.doc.lineAt(from).number - tr.startState.doc.lineAt(w.from).number;
          if (from === w.from && delta === 0) return w;
          changed = true;
          return { ...w, from, first: w.first + delta, last: w.last + delta };
        });
        if (changed) windows = mapped;
      }
    } else {
      const updated = fullStart && treeCoversChanges(state, tr) ? editInsideSingleWindow(tr, windows) : null;
      const mapped = () => (tr.docChanged ? windows.map((w) => ({ ...w, from: tr.changes.mapPos(w.from, 1) })) : windows);
      windows = updated ?? windowsOf(state, scrollable, mapped());
    }
  }
  if (!windows.length) return windows;
  for (const e of tr.effects) {
    if (e.is(scrollWindow)) windows = windows.map((w) => (w.from === e.value.from ? withTop(w, e.value.top) : w));
  }
  if (tr.selection || tr.docChanged) {
    const head = state.selection.main.head;
    const w = windowOnLine(windows, state.doc.lineAt(head).number);
    if (w) {
      const shown = showing(w, state.doc.lineAt(head).number);
      if (shown !== w) windows = windows.map((x) => (x === w ? shown : x));
    }
  }
  return windows;
}

function updateHiddenForScroll(
  state: EditorState,
  prevHidden: DecorationSet,
  prevWindows: readonly CodeWindow[],
  nextWindows: readonly CodeWindow[],
): DecorationSet | null {
  if (prevWindows.length !== nextWindows.length) return null;
  for (let i = 0; i < nextWindows.length; i++) {
    const a = prevWindows[i];
    const b = nextWindows[i];
    if (a.from !== b.from || a.first !== b.first || a.last !== b.last) return null;
  }
  const { doc } = state;
  let hidden = prevHidden;
  for (let i = 0; i < nextWindows.length; i++) {
    const prev = prevWindows[i];
    const next = nextWindows[i];
    if (prev.top !== next.top) hidden = regap(doc, hidden, next);
  }
  return hidden;
}

function nextScrollable(value: readonly number[], tr: Transaction): readonly number[] {
  let next = value;
  if (tr.docChanged && value.length) {
    const mapped = value.flatMap((from) => tr.changes.mapPos(from, 1, MapMode.TrackAfter) ?? []);
    if (mapped.length !== value.length || mapped.some((from, i) => from !== value[i])) next = mapped;
  }
  for (const e of tr.effects) {
    if (!e.is(setScrollable)) continue;
    next = next.filter((from) => from !== e.value.from);
    if (e.value.on) next = [...next, e.value.from];
  }
  return next;
}

const windowField = StateField.define<Windows>({
  create: () => ({ scrollable: [], windows: [], hidden: Decoration.none }),
  update(value, tr) {
    const scrollable = nextScrollable(value.scrollable, tr);
    const windows = nextWindows(value, scrollable, tr);
    if (windows === value.windows || (!windows.length && !value.windows.length)) {
      return scrollable === value.scrollable ? value : { ...value, scrollable };
    }
    // The same lines hidden: only where they are moves.
    if (sameWindowLines(windows, value.windows, tr.docChanged ? tr.changes : null)) {
      return tr.docChanged || scrollable !== value.scrollable ? { scrollable, windows, hidden: value.hidden.map(tr.changes) } : value;
    }
    if (!tr.docChanged) {
      const updated = updateHiddenForScroll(tr.state, value.hidden, value.windows, windows);
      if (updated) return { scrollable, windows, hidden: updated };
    } else if (windows.length === value.windows.length) {
      let changedIdx = -1;
      let ok = true;
      for (let i = 0; i < windows.length; i++) {
        const prev = value.windows[i];
        const next = windows[i];
        const prevFrom = tr.changes.mapPos(prev.from, 1);
        if (prevFrom !== next.from) {
          ok = false;
          break;
        }
        const prevLen = prev.last - prev.first;
        const nextLen = next.last - next.first;
        if (prevLen !== nextLen || prev.top !== next.top) {
          if (changedIdx === -1) changedIdx = i;
          else {
            ok = false;
            break;
          }
        }
      }
      if (ok && changedIdx >= 0) {
        return { scrollable, windows, hidden: regap(tr.state.doc, value.hidden.map(tr.changes), windows[changedIdx]) };
      }
    }
    return { scrollable, windows, hidden: hiddenOf(tr.state, windows) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.hidden),
});

/** Whether the block starting at `from` was made scrollable. */
export const isScrollable = (state: EditorState, from: number): boolean => !!state.field(windowField, false)?.scrollable.includes(from);

/** The scrollable blocks' windows in `state`. */
export const codeWindows = (state: EditorState): readonly CodeWindow[] => state.field(windowField, false)?.windows ?? [];

export interface ScrolledWindow {
  readonly prev: CodeWindow;
  readonly next: CodeWindow;
}

/** Windows whose `top` changed between two states with the same blocks
 *  (identical `from`/`first`/`last`), or null if windows were added, removed,
 *  or resized. */
export function windowScrollDelta(startState: EditorState, state: EditorState): readonly ScrolledWindow[] | null {
  const prev = codeWindows(startState);
  const next = codeWindows(state);
  if (prev === next) return [];
  if (prev.length !== next.length) return null;
  const moved: ScrolledWindow[] = [];
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a.from !== b.from || a.first !== b.first || a.last !== b.last) return null;
    if (a.top !== b.top) moved.push({ prev: a, next: b });
  }
  return moved;
}

/** Windows whose `top` changed in a pure `scrollWindow` update (no doc,
 *  selection, syntax tree, fold, or reconfiguration changes), or null if
 *  anything else changed. */
export function pureWindowScroll(u: ViewUpdate): readonly ScrolledWindow[] | null {
  if (
    u.docChanged ||
    u.selectionSet ||
    !u.transactions.length ||
    syntaxTree(u.state) !== syntaxTree(u.startState) ||
    foldedRanges(u.state) !== foldedRanges(u.startState)
  ) {
    return null;
  }
  for (const tr of u.transactions) {
    if (tr.reconfigured || !tr.effects.length) return null;
    for (const e of tr.effects) if (!e.is(scrollWindow)) return null;
  }
  return windowScrollDelta(u.startState, u.state);
}

/** Whether `a` and `b` represent the same outer viewport except for endpoints
 *  shifting strictly within the interior code lines of a scrolled window. */
export function sameOuterViewport(
  state: EditorState,
  a: { from: number; to: number },
  b: { from: number; to: number },
  moved: readonly ScrolledWindow[],
): boolean {
  if (a.from === b.from && a.to === b.to) return true;
  if (!moved.length) return false;
  const { doc } = state;
  const sameEdge = (p1: number, p2: number) => {
    if (p1 === p2) return true;
    for (const { next } of moved) {
      const wFrom = doc.line(next.first).from;
      const wTo = doc.line(next.last).to;
      if (p1 >= wFrom && p1 <= wTo && p2 >= wFrom && p2 <= wTo) return true;
    }
    return false;
  };
  return sameEdge(a.from, b.from) && sameEdge(a.to, b.to);
}

/** The first and last of a run of lines. */
export type LineSpan = readonly [number, number];

/** The lines of `a` that aren't in `b`. */
function without(a: LineSpan, b: LineSpan): LineSpan[] {
  if (a[0] > a[1]) return [];
  if (b[0] > a[1] || b[1] < a[0]) return [a];
  const out: LineSpan[] = [];
  if (a[0] < b[0]) out.push([a[0], b[0] - 1]);
  if (a[1] > b[1]) out.push([b[1] + 1, a[1]]);
  return out;
}

/** What scrolling the `moved` windows changes of the lines drawn, the viewport
 *  going from `oldVp` to `newVp`: for each window, those `gone` and those newly `shown`. */
export function* scrolledLines(doc: Text, oldVp: { from: number; to: number }, newVp: { from: number; to: number }, moved: readonly ScrolledWindow[]) {
  const drawn = (vp: { from: number; to: number }) => {
    const [first, last] = [doc.lineAt(vp.from).number, doc.lineAt(vp.to).number];
    return (w: CodeWindow): LineSpan => [Math.max(first, firstShown(w)), Math.min(last, lastShown(w))];
  };
  const [before, after] = [drawn(oldVp), drawn(newVp)];
  for (const { prev, next } of moved) {
    const [was, now] = [before(prev), after(next)];
    if (was[0] !== now[0] || was[1] !== now[1]) yield { window: next, gone: without(was, now), shown: without(now, was) };
  }
}

/** `deco` with all that's on the lines `gone` taken out and `add` put in. */
export function replaceLines(deco: DecorationSet, doc: Text, gone: readonly LineSpan[], add: readonly Range<Decoration>[]): DecorationSet {
  const cut = ([first, last]: LineSpan) => {
    const [filterFrom, filterTo] = [doc.line(first).from, doc.line(last).to];
    return { filterFrom, filterTo, filter: (from: number, to: number) => to < filterFrom || from > filterTo };
  };
  if (gone.length === 1) return deco.update({ ...cut(gone[0]), add, sort: true });
  for (const span of gone) deco = deco.update(cut(span));
  return add.length ? deco.update({ add, sort: true }) : deco;
}

export function shownCodeLines(state: EditorState, from: number, first: number, last: number): [number, number] {
  const w = findByFrom(codeWindows(state), from);
  return w ? [firstShown(w), lastShown(w)] : [first, last];
}

/** ⌘↑ / ⌘↓ inside a fenced code block jump to the first / last line of code
 *  first; when already there, fall through to the note's start / end. */
function jumpBlockEnd(forward: boolean, extend: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    if (state.selection.ranges.length > 1) return false;
    const range = state.selection.main;
    const fence = fenceAt(state, range.head);
    if (!fence) return false;
    const { doc } = state;
    const [first, last] = fenceLineRange(doc, fence);
    if (first > last) return false;
    const line = doc.lineAt(range.head).number;
    if (line < first || line > last) return false;
    const target = forward ? doc.line(last).to : doc.line(first).from;
    if (range.head === target && (extend || range.empty)) return false;
    view.dispatch({
      selection: extend ? EditorSelection.range(range.anchor, target) : EditorSelection.cursor(target),
      scrollIntoView: true,
      userEvent: "select",
    });
    return true;
  };
}
/** ↑ / ↓ off the window's edge line go to the next line of code, scrolling
 *  the block (CodeMirror's own move would step over the hidden lines). */
function stepLine(forward: boolean, extend: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    if (state.selection.ranges.length > 1) return false;
    const range = state.selection.main;
    const w = windowOnLine(codeWindows(state), state.doc.lineAt(range.head).number);
    if (!w) return false;
    const line = state.doc.lineAt(range.head);
    const next = line.number + (forward ? 1 : -1);
    if (line.number !== (forward ? lastShown(w) : firstShown(w)) || next < w.first || next > w.last) return false;
    // A wrapped line's other rows first.
    if (state.doc.lineAt(view.moveVertically(range, forward).head).number === line.number) return false;
    const target = state.doc.line(next);
    const pos = target.from + Math.min(range.head - line.from, target.length);
    view.dispatch({ selection: extend ? EditorSelection.range(range.anchor, pos) : EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

/** A wheel gesture the page took keeps going to the page, over a block too,
 *  as in any scrolling box inside another. */
const LATCH_MS = 250;

/** Document position under a wheel event's target, or null outside editable code/prose. */
function wheelPos(view: EditorView, e: WheelEvent): number | null {
  if (e.target instanceof HTMLElement && e.target.closest(".cm-code-window-thumb, .cm-cell-button")) {
    return view.lineBlockAtHeight(e.clientY - view.documentTop).from;
  }
  if (!(e.target instanceof Node) || !view.contentDOM.contains(e.target)) return null;
  // By the element under the pointer: asking for the position at a
  // point would lay out what the last step moved.
  return view.posAtDOM(e.target);
}

/** Single-row height of code lines in `w` from CodeMirror's cached heightMap
 *  (zero DOM layout), avoiding prose's taller `defaultLineHeight`. */
function codeLineHeight(view: EditorView, w: CodeWindow): number {
  const fallback = view.defaultLineHeight;
  const { doc } = view.state;
  const start = firstShown(w) + 1;
  const end = Math.min(lastShown(w) - 1, start + 3);
  let best = Infinity;
  for (let n = start; n <= end; n++) {
    const h = view.lineBlockAt(doc.line(n).from).height;
    if (h > 0 && h < best) best = h;
  }
  return Number.isFinite(best) && best >= 10 && best <= fallback ? best : fallback;
}

const visibleWindows = (view: EditorView) => windowsShowing(codeWindows(view.state), view.state.doc, view.viewport);

const wheel = ViewPlugin.fromClass(
  class {
    /** Wheel movement not yet a whole line. */
    rest = 0;
    /** When the page last took a wheel step. */
    passedAt = -Infinity;
    /** When the block last took a wheel step, and which block it was. */
    capturedAt = -Infinity;
    capturedFrom = -1;
    /** Where the wheel is taking a block, and the frame that will draw it. */
    goal: { from: number; top: number } | null = null;
    frame = 0;
    drag: { pointer: number; from: number; y: number; top: number; linesPerPixel: number } | null = null;
    events = new AbortController();
    listening = false;
    smooth: SmoothCodeScroll;
    /** Inside `update`, when nothing may be dispatched. */
    updating = false;
    destroyed = false;

    constructor(readonly view: EditorView) {
      this.smooth = new SmoothCodeScroll(
        view,
        (from, top) => {
          const commit = () => {
            const w = this.destroyed ? null : findByFrom(codeWindows(this.view.state), from);
            if (w && w.top !== top) this.view.dispatch({ effects: scrollWindow.of({ from: w.from, top }) });
          };
          if (this.updating) queueMicrotask(commit);
          else commit();
        },
        (from, top, lineNum, col, extend) => {
          const line = this.view.state.doc.line(Math.max(1, Math.min(this.view.state.doc.lines, lineNum)));
          const anchor = line.from + Math.min(col, line.length);
          this.view.dispatch({
            effects: scrollWindow.of({ from, top }),
            selection: extend ? EditorSelection.range(this.view.state.selection.main.anchor, anchor) : EditorSelection.cursor(anchor),
            userEvent: "select.pointer",
          });
          this.view.focus();
        },
        (from, progress) => this.moveThumb(from, progress),
      );
      const { signal } = this.events;
      view.scrollDOM.addEventListener("pointerdown", this.startDrag, { signal });
      view.scrollDOM.addEventListener("pointermove", this.moveDrag, { signal });
      view.scrollDOM.addEventListener("lostpointercapture", this.endDrag, { signal });
      this.syncWheel();
    }

    update(u: ViewUpdate) {
      this.updating = true;
      try {
        this.follow(u);
      } finally {
        this.updating = false;
      }
    }

    follow(u: ViewUpdate) {
      if (this.smooth.isActive) {
        const activeFrom = this.smooth.activeFrom;
        const win = activeFrom !== null ? findByFrom(codeWindows(u.state), activeFrom) : null;
        const hasOverlap = !!win && u.selectionSet && u.state.selection.ranges.some(
          (r) => !r.empty && r.from <= u.state.doc.line(win.last).to && r.to >= u.state.doc.line(win.first).from,
        );
        const resized = u.geometryChanged && !u.heightChanged && !u.docChanged;
        if (hasOverlap || resized || !this.smooth.keep(u, codeWindows(u.state))) {
          // An edit that moved the caret has shown it already.
          this.smooth.dismiss(hasOverlap || !u.docChanged);
        }
      }
      if (u.viewportChanged || u.docChanged || codeWindows(u.state) !== codeWindows(u.startState)) this.syncWheel();
    }

    /** The thumb element moved along with the overlay. */
    movedThumb: HTMLElement | null = null;

    /** Keeps the block's thumb where the overlay is scrolled to. */
    moveThumb(from: number, progress: number | null) {
      if (this.movedThumb) this.movedThumb.style.transform = "";
      this.movedThumb = null;
      if (progress === null) return;
      const shown = visibleWindows(this.view);
      const at = shown.findIndex((w) => w.from === from);
      const thumb = at < 0 ? null : this.view.scrollDOM.querySelectorAll<HTMLElement>(".cm-code-window-thumb")[at];
      if (!thumb) return;
      const { height, size } = thumbGeometry(this.view, shown[at]);
      thumb.style.transform = `translateY(${(height - size) * (progress - shown[at].top / maxTop(shown[at]))}px)`;
      this.movedThumb = thumb;
    }

    /** Only attach the non-passive wheel listener while a scrollable block is
     *  in the viewport: otherwise WebKit keeps fast compositor scrolling. */
    syncWheel() {
      const want = visibleWindows(this.view).length > 0;
      if (want === this.listening) return;
      this.listening = want;
      if (want) this.view.scrollDOM.addEventListener("wheel", this.onWheel, { passive: false });
      else this.view.scrollDOM.removeEventListener("wheel", this.onWheel);
    }

    onWheel = (e: WheelEvent) => {
      const { view } = this;
      if (e.ctrlKey) return;
      // The smooth overlay scrolls itself.
      if (this.smooth.owns(e.target)) return;
      // Leave scrollable cell outputs alone.
      if (e.target instanceof Element && e.target.closest(".cm-cell-output")) return;

      const vertical = isVerticalWheel(e);
      const pass = () => {
        this.passedAt = e.timeStamp;
        this.rest = 0;
        this.capturedFrom = -1;
      };
      if (vertical && e.timeStamp - this.passedAt < LATCH_MS) {
        pass();
        return;
      }

      const pos = wheelPos(view, e);
      const w = pos === null ? null : windowAtPos(view.state, codeWindows(view.state), pos);
      if (!vertical) {
        if (e.defaultPrevented) return;
        const dx = w ? rawHorizontalDelta(e) * wheelUnit(e) : 0;
        if (w && dx && view.dom.closest(".unwrapped-code") && this.smooth.start(w, 0, dx)) e.preventDefault();
        return;
      }
      if (!w || !this.scrollBlock(w, e)) pass();
    };

    scrollBlock(w: CodeWindow, e: WheelEvent): boolean {
      const { view } = this;
      const goal = this.goal?.from === w.from ? this.goal.top : w.top;
      const dy = e.deltaY * wheelUnit(e);
      const atEdge = dy < 0 ? goal <= 0 : goal >= maxTop(w);
      const captured = this.capturedFrom === w.from && e.timeStamp - this.capturedAt < LATCH_MS;
      if (atEdge && !captured) return false;
      e.preventDefault();
      if (atEdge || this.capturedFrom !== w.from || Math.sign(dy) !== Math.sign(this.rest)) this.rest = 0;
      this.capturedFrom = w.from;
      this.capturedAt = e.timeStamp;
      if (atEdge) return true;
      if (this.smooth.start(w, dy)) return true;
      const lineHeight = codeLineHeight(view, w);
      this.rest += dy;
      const lines = Math.trunc(this.rest / lineHeight);
      if (!lines) return true;
      this.rest -= lines * lineHeight;
      this.schedule(w, goal + lines);
      return true;
    }

    startDrag = (e: PointerEvent) => {
      if (this.drag || e.button !== 0 || !(e.target instanceof HTMLElement) ||
          !e.target.classList.contains("cm-code-window-thumb")) return;
      const { view } = this;
      this.smooth.dismiss(true);
      const line = view.lineBlockAtHeight(e.clientY - view.documentTop);
      const w = windowOnLine(codeWindows(view.state), view.state.doc.lineAt(line.from).number);
      if (!w) return;
      const { height, size } = thumbGeometry(view, w);
      if (height <= size) return;
      e.preventDefault();
      view.scrollDOM.setPointerCapture(e.pointerId);
      this.drag = { pointer: e.pointerId, from: w.from, y: e.clientY, top: w.top, linesPerPixel: maxTop(w) / (height - size) };
    };

    moveDrag = (e: PointerEvent) => {
      const drag = this.drag;
      if (drag?.pointer !== e.pointerId) return;
      const w = findByFrom(codeWindows(this.view.state), drag.from);
      if (!w) return;
      const top = Math.round(drag.top + (e.clientY - drag.y) * drag.linesPerPixel);
      this.schedule(w, top);
    };

    endDrag = (e: PointerEvent) => {
      if (this.drag?.pointer === e.pointerId) this.drag = null;
    };

    schedule(w: CodeWindow, top: number) {
      const next = withTop(w, top).top;
      const current = this.goal?.from === w.from ? this.goal.top : w.top;
      if (next === current) return;
      // Leading-edge dispatch runs in the input phase so CodeMirror's
      // requestMeasure completes before the same frame paints (zero frame lag),
      // while coalescing any additional events in the same frame into `goal`.
      if (!this.frame) {
        this.goal = null;
        this.view.dispatch({ effects: scrollWindow.of({ from: w.from, top: next }) });
        this.frame = requestAnimationFrame(this.flush);
      } else {
        this.goal = { from: w.from, top: next };
      }
    }

    flush = () => {
      this.frame = 0;
      const goal = this.goal;
      this.goal = null;
      if (goal) {
        this.view.dispatch({ effects: scrollWindow.of(goal) });
        this.frame = requestAnimationFrame(this.flush);
      }
    };

    destroy() {
      this.destroyed = true;
      this.smooth.destroy();
      if (this.listening) this.view.scrollDOM.removeEventListener("wheel", this.onWheel);
      this.events.abort();
      if (this.drag && this.view.scrollDOM.hasPointerCapture(this.drag.pointer)) {
        this.view.scrollDOM.releasePointerCapture(this.drag.pointer);
      }
      cancelAnimationFrame(this.frame);
    }
  },
);

function thumbGeometry(view: EditorView, w: CodeWindow) {
  const { doc } = view.state;
  const top = view.lineBlockAt(doc.line(firstShown(w)).from).top;
  const height = view.lineBlockAt(doc.line(lastShown(w)).from).bottom - top;
  const size = Math.min(height, Math.max(24, (height * SHOWN) / (w.last - w.first + 1)));
  return { top, height, size };
}

const thumbPadCache = new WeakMap<EditorView, { width: number; scaleX: number; padRight: number }>();

function contentRightEdge(view: EditorView): number {
  const rect = view.contentDOM.getBoundingClientRect();
  const width = view.contentDOM.clientWidth;
  let cached = thumbPadCache.get(view);
  if (!cached || cached.width !== width || cached.scaleX !== view.scaleX) {
    const padRight = parseFloat(getComputedStyle(view.contentDOM).paddingRight) || 0;
    cached = { width, scaleX: view.scaleX, padRight };
    thumbPadCache.set(view, cached);
  }
  return rect.right - cached.padRight * view.scaleX;
}

/** The thumb on each scrolled block's right edge, over its shown lines. */
const thumbs = layer({
  above: true,
  class: "cm-code-window-layer",
  markers(view) {
    const shown = visibleWindows(view);
    if (!shown.length) return [];
    const origin = base(view);
    const edge = contentRightEdge(view) - origin.left;
    const docTop = view.documentTop - origin.top;
    return shown.map((w) => {
      const { top, height, size } = thumbGeometry(view, w);
      const y = top + ((height - size) * w.top) / maxTop(w);
      const line = lineElement(view, view.state.doc.line(firstShown(w)).from);
      const right = edge - (line ? codeSide(line) * view.scaleX : 0);
      return new RectangleMarker("cm-code-window-thumb", right - 7, docTop + y, 4, size);
    });
  },
  update: (u) =>
    (codeWindows(u.state).length > 0 || codeWindows(u.startState).length > 0) &&
    (u.viewportChanged || u.geometryChanged || u.state.field(windowField, false) !== u.startState.field(windowField, false)),
});

/** Pins CodeMirror's scroll anchor to the block's top (`w.from`) as it's scrolled
 *  or made scrollable (or not), so changing hidden gaps never shifts `scrollTop`. */
const keepPageStill = EditorView.updateListener.of((u) => {
  if (u.docChanged || u.transactions.some((tr) => tr.scrollIntoView)) return;
  let scrolled: { from: number } | null = null;
  for (const tr of u.transactions) {
    for (const e of tr.effects) {
      if (e.is(scrollWindow) || e.is(setScrollable)) scrolled = e.value;
    }
  }
  if (!scrolled) return;
  const vs = (u.view as unknown as { viewState?: { scrollAnchorPos: number; scrollAnchorHeight: number } }).viewState;
  if (!vs) return;
  vs.scrollAnchorPos = scrolled.from;
  vs.scrollAnchorHeight = u.view.lineBlockAt(scrolled.from).top;
});

export const codeWindow: Extension = [
  windowField,
  keepPageStill,
  wheel,
  thumbs,
  smoothTheme,
  Prec.high(
    keymap.of([
      { key: "ArrowDown", run: stepLine(true, false), shift: stepLine(true, true) },
      { key: "ArrowUp", run: stepLine(false, false), shift: stepLine(false, true) },
      { key: "Mod-ArrowDown", run: jumpBlockEnd(true, false), shift: jumpBlockEnd(true, true) },
      { key: "Mod-ArrowUp", run: jumpBlockEnd(false, false), shift: jumpBlockEnd(false, true) },
    ]),
  ),
  EditorView.baseTheme({
    ".cm-code-window-layer": { pointerEvents: "none" },
    ".cm-code-window-thumb": {
      borderRadius: "2px",
      backgroundColor: "var(--fg-faint)",
      opacity: "0.45",
      pointerEvents: "auto",
      cursor: "ns-resize",
      touchAction: "none",
      "&::before": { content: '""', position: "absolute", inset: "0 -3px" },
    },
  }),
];
