// Code blocks that don't wrap (Settings › Wrap lines in code blocks off: the
// note carries `unwrapped-code`): a block's long lines run on past its right
// edge, and the block scrolls sideways as one, by a sideways swipe or ⇧ and
// the wheel, its line numbers holding still. The cursor is kept in view.
//
// A scrolled block's code lines each wrap their text in one span, pulled left
// by the block's offset; the lines clip it, and
// their numbers cover the gutter it slides under (theme.ts). The span is
// moved by a transform held in an animation, not a style: a style would
// restyle every token under it each step, and CodeMirror would redraw what
// it sees changed in its DOM, where an animation changes nothing it watches.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, type Range, Prec, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { wheelUnit } from "../pageZoom";
import { fenceAt, fenceLineRange } from "./codeBlocks";
import { rawHorizontalDelta } from "./codeSmooth";
import { isNotebookState } from "./cellsShown";
import { lineElement } from "./codeGeometry";
import { codeWindows, shownCodeLines } from "./codeWindow";

/** The class on an ancestor of the editor that turns this on. */
const UNWRAPPED = "unwrapped-code";

const unwrapped = (view: EditorView) => !!view.dom.closest(`.${UNWRAPPED}`);

/** How far a block (by where it starts) is scrolled, in pixels. */
interface Offset {
  from: number;
  x: number;
}

const scrollTo = StateEffect.define<Offset>();

const offsets = StateField.define<readonly Offset[]>({
  create: () => [],
  update(value, tr) {
    let next = tr.docChanged && value.length ? value.map((o) => ({ from: tr.changes.mapPos(o.from, 1), x: o.x })) : value;
    for (const e of tr.effects) {
      if (!e.is(scrollTo)) continue;
      next = next.filter((o) => o.from !== e.value.from);
      if (e.value.x > 0) next = [...next, e.value];
    }
    return next;
  },
});

function shownLines(state: EditorState, block: SyntaxNode): [number, number] {
  return shownCodeLines(state, block.from, ...fenceLineRange(state.doc, block));
}

/** The block `pos` is on a line of code of, if any. */
function codeBlockAt(state: EditorState, pos: number): SyntaxNode | null {
  const block = fenceAt(state, pos, 1);
  if (!block) return null;
  const [first, last] = fenceLineRange(state.doc, block);
  const n = state.doc.lineAt(pos).number;
  return n >= first && n <= last ? block : null;
}

const run = Decoration.mark({ class: "cm-code-run" });

function decorate(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const { from } of state.field(offsets)) {
    const block = fenceAt(state, from, 1);
    if (!block || block.from !== from) continue;
    const [first, last] = shownLines(state, block);
    for (let n = first; n <= last; n++) {
      const line = state.doc.line(n);
      if (line.length) out.push(run.range(line.from, line.to));
    }
  }
  return Decoration.set(out, true);
}

/** A line's shown text: from after its gutter to before its right inset, in
 *  client coordinates. */
function textSpan(view: EditorView, pos: number): { left: number; right: number; fontSize: number; paddingRight: number; el: HTMLElement } | null {
  const el = lineElement(view, pos);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const paddingRight = parseFloat(style.paddingRight);
  const left = rect.left + (parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)) * view.scaleX;
  const right = rect.right - (parseFloat(style.borderRightWidth) + paddingRight) * view.scaleX;
  return { left, right, fontSize: parseFloat(style.fontSize), paddingRight, el };
}

/** How far `block` can scroll: its longest drawn line's end to its right inset. */
function maxScroll(view: EditorView, block: SyntaxNode, x: number): number {
  const { doc } = view.state;
  const [first, last] = shownLines(view.state, block);
  const { from: top, to: bottom } = view.viewport;
  const startLine = Math.max(first, doc.lineAt(top).number);
  const endLine = Math.min(last, doc.lineAt(bottom).number);
  let right: number | null = null;
  let most = 0;
  for (let n = startLine; n <= endLine; n++) {
    const line = doc.line(n);
    if (right === null) {
      const span = textSpan(view, line.from);
      if (!span) continue;
      right = span.right;
    }
    const end = view.coordsAtPos(line.to, -1);
    if (end) most = Math.max(most, end.right + x - right);
  }
  return most > 1 ? Math.ceil(most) : 0;
}

// No field in raw view, which a measurement asked for just before can reach.
const offsetOf = (state: EditorState, from: number) => state.field(offsets, false)?.find((o) => o.from === from)?.x ?? 0;

/** The blocks scrolled, by where they start: what the decorations depend on. */
const keyOf = (list: readonly Offset[]) => list.map((o) => o.from).join(",");

/** The shift each drawn span holds, and the offset it's at. */
const shifts = new WeakMap<HTMLElement, { anim: Animation | null; x: number }>();

/** Moves each scrolled block's drawn code to its offset. Run after the DOM
 *  is drawn, so spans CodeMirror has just made are moved too. */
function shiftDrawn(view: EditorView) {
  const { doc } = view.state;
  const { from: top, to: bottom } = view.viewport;
  const topLine = doc.lineAt(top).number;
  const bottomLine = doc.lineAt(bottom).number;
  for (const { from, x } of view.state.field(offsets)) {
    if (from > bottom) continue;
    const block = fenceAt(view.state, from, 1);
    if (!block || block.from !== from || block.to < top) continue;
    const [first, last] = shownLines(view.state, block);
    for (let n = Math.max(first, topLine); n <= Math.min(last, bottomLine); n++) {
      const line = doc.line(n);
      if (!line.length) continue;
      const el = lineElement(view, line.from);
      if (el) for (const span of el.querySelectorAll<HTMLElement>(":scope > .cm-code-run")) shift(span, x);
    }
  }
}

function shift(span: HTMLElement, x: number) {
  const held = shifts.get(span);
  if (held?.x === x) return;
  const frame = [{ transform: `translateX(${-x}px)` }];
  if (held?.anim) {
    (held.anim.effect as KeyframeEffect).setKeyframes(frame);
    held.x = x;
  } else if (typeof span.animate === "function") {
    shifts.set(span, { anim: span.animate(frame, { duration: 0, fill: "forwards" }), x });
  } else {
    // No animations (a test's DOM): a style, which is all it needs there.
    span.style.transform = frame[0].transform;
    shifts.set(span, { anim: null, x });
  }
}

/** Original `view.moveToLineBoundary`, stored per view so wrapping never stacks across `setState()`. */
const originalMoveToLineBoundary = new WeakMap<EditorView, EditorView["moveToLineBoundary"]>();

const follow = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    /** A swipe's limit, measured at its first step: the lines don't change
     *  length as they slide, and measuring every step costs a layout. */
    limit: { from: number; max: number; at: number } | null = null;
    /** Where a swipe is taking its block, and the frame that will draw it. */
    goal: { from: number; x: number } | null = null;
    frame = 0;
    listening = false;
    classObserver: MutationObserver | null = null;
    constructor(readonly view: EditorView) {
      this.decorations = decorate(view.state);
      // A line of code that doesn't wrap is one row, so ⌘← ⌘→, Home and End
      // go to its ends. CodeMirror looks for a row's end at the editor's
      // edge, where this line's text is clipped and slid.
      let own = originalMoveToLineBoundary.get(view);
      if (!own) {
        own = view.moveToLineBoundary;
        originalMoveToLineBoundary.set(view, own);
      }
      view.moveToLineBoundary = (start, forward, includeWrap = true) =>
        own.call(view, start, forward, includeWrap && !(this.listening && codeBlockAt(view.state, start.head)));
      this.syncWheel();
      const host = view.dom.closest(".note") ?? view.dom.parentElement;
      if (host && typeof MutationObserver !== "undefined") {
        this.classObserver = new MutationObserver(() => this.syncWheel());
        this.classObserver.observe(host, { attributes: true, attributeFilter: ["class"] });
      }
    }
    syncWheel() {
      const want = unwrapped(this.view);
      if (want === this.listening) return;
      this.listening = want;
      if (want) this.view.contentDOM.addEventListener("wheel", this.onWheel, { passive: false });
      else this.view.contentDOM.removeEventListener("wheel", this.onWheel);
    }
    onWheel = (e: WheelEvent) => {
      if (!this.listening) return;
      const dx = rawHorizontalDelta(e) * wheelUnit(e);
      if (!dx) return;
      // By the element under the pointer: asking for the position at a
      // point would lay out the code the last step moved.
      if (!(e.target instanceof Node) || !this.view.contentDOM.contains(e.target)) return;
      const notebook = isNotebookState(this.view.state);
      if (notebook) {
        const { selection } = this.view.state;
        if (!this.view.hasFocus || this.view.dom.classList.contains("cm-cells-selected") || selection.ranges.length !== 1) return;
      }
      const block = fenceAt(this.view.state, this.view.posAtDOM(e.target), 1);
      if (!block) return;
      if (notebook) {
        const { main } = this.view.state.selection;
        if (main.from < block.from || main.to > block.to) return;
      }
      if (!this.scrollBy(this.view, block, dx, e.timeStamp)) return;
      e.preventDefault();
    };
    update(u: ViewUpdate) {
      const list = u.state.field(offsets);
      const moved = list !== u.startState.field(offsets);
      const windowMoved = codeWindows(u.state) !== codeWindows(u.startState);
      if (u.docChanged || u.geometryChanged || windowMoved) this.limit = null;
      if (u.docChanged) this.goal = null;
      const keys = moved && keyOf(list) !== keyOf(u.startState.field(offsets));
      if (keys || windowMoved || u.docChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        if (list.length === 0) {
          if (this.decorations !== Decoration.none) this.decorations = Decoration.none;
        } else {
          this.decorations = decorate(u.state);
        }
      }
      if ((u.selectionSet || u.docChanged) && this.listening) {
        let newLine = false;
        if (u.docChanged) {
          const was = u.changes.mapPos(u.startState.selection.main.head);
          newLine = u.state.doc.lineAt(was).from !== u.state.doc.lineAt(u.state.selection.main.head).from;
        }
        this.keepCursorShown(u.view, newLine);
      }
      if ((moved || u.selectionSet || u.docChanged) && (list.length > 0 || u.view.scrollDOM.classList.contains("cm-cursor-away"))) {
        u.view.requestMeasure({ key: this, read: (view) => this.cursorAway(view), write: (away, view) => view.scrollDOM.classList.toggle("cm-cursor-away", away) });
      }
    }
    /** Scrolls `block` by a wheel step, if it can scroll. The steps add up,
     *  fractions of a pixel too (a slow swipe is made of them), and are drawn
     *  once a frame, however many arrive in it. */
    scrollBy(view: EditorView, block: SyntaxNode, dx: number, now: number): boolean {
      const shown = offsetOf(view.state, block.from);
      const goal = this.goal;
      const from = goal?.from === block.from && (this.frame || Math.round(goal.x) === shown) ? goal.x : shown;
      const max = this.maxFor(view, block, shown, now);
      if (!max && !shown) return false;
      this.goal = { from: block.from, x: Math.min(Math.max(0, from + dx), max) };
      this.frame ||= requestAnimationFrame(() => {
        this.frame = 0;
        const goal = this.goal;
        if (goal && Math.round(goal.x) !== offsetOf(view.state, goal.from)) view.dispatch({ effects: scrollTo.of({ from: goal.from, x: Math.round(goal.x) }) });
      });
      return true;
    }
    destroy() {
      if (this.listening) this.view.contentDOM.removeEventListener("wheel", this.onWheel);
      this.classObserver?.disconnect();
      cancelAnimationFrame(this.frame);
      const own = originalMoveToLineBoundary.get(this.view);
      if (own) this.view.moveToLineBoundary = own;
    }
    /** How far `block` can scroll, measured once a swipe. */
    maxFor(view: EditorView, block: SyntaxNode, x: number, now: number): number {
      const kept = this.limit;
      if (kept && kept.from === block.from && now - kept.at < 300) {
        kept.at = now;
        return kept.max;
      }
      const max = maxScroll(view, block, x);
      this.limit = { from: block.from, max, at: now };
      return max;
    }
    /** Scrolls the cursor's block to show it, after the update draws; back
     *  to its start when an edit (Enter) puts the cursor on a new line that
     *  shows there. */
    keepCursorShown(view: EditorView, newLine: boolean) {
      const { head, empty } = view.state.selection.main;
      const block = codeBlockAt(view.state, head);
      if (!block) return;
      view.requestMeasure({
        key: keepCursorShown,
        read: () => {
          const x = offsetOf(view.state, block.from);
          const [span, at] = [textSpan(view, head), view.coordsAtPos(head, empty ? 1 : -1)];
          if (!span || !at) return x;
          // A character's room past the cursor, so it isn't flush with the edge.
          const room = span.fontSize * 0.6 * view.scaleX;
          let next = x;
          if ((newLine || at.left < span.left) && at.right + x <= span.right - room) next = 0;
          else if (at.left < span.left) next = x - (span.left - at.left);
          else if (at.right > span.right - room) next = x + (at.right - (span.right - room));
          if (next <= x) return Math.max(0, next);
          return Math.min(next, Math.max(x, maxScroll(view, block, x) + room));
        },
        write: (next) => {
          if (Math.round(next) === offsetOf(view.state, block.from)) return;
          // Not mid-update: the measure runs inside one.
          queueMicrotask(() => view.dispatch({ effects: scrollTo.of({ from: block.from, x: Math.round(next) }) }));
        },
      });
    }
    /** Whether the cursor sits on code scrolled out of its block's view (it
     *  is hidden then, as it would be in any scrolled box). */
    cursorAway(view: EditorView): boolean {
      const { head } = view.state.selection.main;
      const block = fenceAt(view.state, head, 1);
      if (!block || !offsetOf(view.state, block.from)) return false;
      const [span, at] = [textSpan(view, head), view.coordsAtPos(head, 1)];
      return !!span && !!at && (at.left < span.left - 1 || at.left > span.right + span.paddingRight * view.scaleX);
    }
  },
  {
    decorations: (p) => p.decorations,
  },
);

const keepCursorShown = {};

/** Has the cursor and selection layers measure again: they don't see code
 *  slide under them. CodeMirror's private `docViewUpdate`, which only layers
 *  listen to; the e2e "cursor stays on its text" test guards it. */
function remeasureLayers(view: EditorView) {
  (view as unknown as { docViewUpdate?: () => void }).docViewUpdate?.();
}

// Lowest, so its span wraps the line's others (later sources are drawn outside).
// The shift is put on after each update has drawn.
export const codeScroll: Extension = [
  offsets,
  Prec.lowest(follow),
  EditorView.updateListener.of((u) => {
    const now = u.state.field(offsets);
    const prev = u.startState.field(offsets, false);
    if (now.length && (now !== prev || u.docChanged || u.viewportChanged || u.geometryChanged)) shiftDrawn(u.view);
    // No field before it: raw view, just left, doesn't have this extension.
    if (now !== prev) remeasureLayers(u.view);
  }),
];
