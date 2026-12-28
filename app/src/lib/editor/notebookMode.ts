// What a notebook's editor has beyond a note's: its language kept in its
// Notebook (for the pane's language button) and its frontmatter hidden, cells
// drawn as Pluto draws them (each just its code: the fence lines hidden, the
// caret kept out of them and no edit able to break them), the Markdown around
// the cells edited as a note's is (a cell is deleted only when selected, with
// ⌘⌫: cellSelection.ts), and `#| slider:` lines drawn as sliders that re-run
// their cell as they move. Undo and redo are the pane's buttons, not keys.
import { syntaxTree } from "@codemirror/language";
import { type ChangeDesc, ChangeSet, EditorState, type Extension, Prec, type Range, RangeSet, StateField, Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { canonicalLanguage, fencedCell, isPython, notebookLanguage } from "../notebook/notebook";
import { parseSlider, type Slider } from "../notebook/sliders";
import type { Notebook } from "../state/notebooks.svelte";
import { lazy } from "../lazy";
import { blockAt, cellIdAt, cellIdsByStart, languageOfBlocks, seeds } from "./cells";
import { cellFences, cellHooks, type CellHooks, isNotebookState, notebookShown } from "./cellsShown";
import { codeBlocks, codeLineRange, findByFrom } from "./codeBlocks";
import { cellMagic } from "../notebook/cellMagic";
import { drawnSelections } from "./codeLayers";
import { type CodeWindow, firstShown, lastShown } from "./codeGeometry";
import { codeWindows, windowScrollDelta } from "./codeWindow";
import { appEdit, CODE_LINE_ADDED, isCellEdit } from "./editOrigins";
import { breaksLines, changesFenceMarks, editStaysInline, FENCE_MARK } from "./inlineEdit";
import { mountIn, unmountIn } from "./mounted";
import { frontmatterClosed } from "./livePreview";
import { runReactive } from "./reactiveRun";

const sliderControl = lazy(() => import("../ui/SliderControl.svelte").then((m) => m.default));
const destroyedSliders = new WeakSet<HTMLElement>();

/** Older files can declare a language before their first runnable cell. */
export function notebookLanguageOf(state: EditorState): string | null {
  const cells = drawnNotebookCells(state);
  return cells?.length ? languageOfBlocks(state, cells, () => true) : notebookLanguage(state.doc.toString());
}

const language = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      this.publish(view.state);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) this.publish(u.state);
    }
    publish(state: EditorState) {
      const hooks = state.facet(cellHooks);
      if (!hooks || !isNotebookState(state)) return;
      const book = hooks.notebook();
      const now = notebookLanguageOf(state);
      if (book.language !== now) book.language = now;
    }
  },
);

/** How long an in-flight run may run before a pending slider drag interrupts it. */
const SLIDER_INTERRUPT_MS = 500;

/** Pending slider block positions coalesced while cells are busy. */
const pendingSliders = new WeakMap<Notebook, { positions: Set<number>; timer: ReturnType<typeof setTimeout> | null; unlisten: () => void }>();
const busy = (book: Notebook) => Object.values(book.cells).some((c) => c.status === "running" || c.status === "queued");

/** The slider in the block at `pos` moved to `value`: run its cell, or, if
 *  cells are still running, coalesce pending positions and re-run once the
 *  in-flight run finishes (only interrupting if it has been running > 500 ms). */
function slide(view: EditorView, pos: number, name: string, value: number) {
  const hooks = view.state.facet(cellHooks);
  if (!hooks) return;
  const book = hooks.notebook();
  book.sliders[name] = value;
  const currentBlock = blockAt(view.state, Math.min(pos, view.state.doc.length));
  if (!busy(book)) {
    if (currentBlock) void runReactive(view, [currentBlock.from]);
    return;
  }
  const slideLang = currentBlock ? canonicalLanguage(currentBlock.language) : null;
  const interruptSlow = () => {
    const now = Date.now();
    for (const cell of Object.values(book.cells)) {
      if (slideLang && canonicalLanguage(cell.language) !== slideLang) continue;
      if (cell.status === "running" && cell.started > 0 && now - cell.started > SLIDER_INTERRUPT_MS) {
        hooks.stop(cell.id);
      }
    }
  };
  let state = pendingSliders.get(book);
  const flush = () => {
    if (!view.dom.isConnected) {
      const entry = pendingSliders.get(book);
      if (entry) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.unlisten();
        pendingSliders.delete(book);
      }
      return;
    }
    if (busy(book)) return;
    const entry = pendingSliders.get(book);
    if (!entry) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.unlisten();
    pendingSliders.delete(book);
    const targets = new Set<number>();
    for (const p of entry.positions) {
      const b = blockAt(view.state, Math.min(p, view.state.doc.length));
      if (b) targets.add(b.from);
    }
    if (targets.size) void runReactive(view, [...targets]);
  };
  if (!state) {
    const positions = new Set<number>();
    const unlisten = book.listen(flush);
    const oldest = Object.values(book.cells).reduce((min, c) => (c.status === "running" && c.started > 0 ? Math.min(min, c.started) : min), Infinity);
    const delay = Number.isFinite(oldest) ? Math.max(0, SLIDER_INTERRUPT_MS - (Date.now() - oldest)) : SLIDER_INTERRUPT_MS;
    const timer = delay > 0 ? setTimeout(() => {
      const entry = pendingSliders.get(book);
      if (entry) entry.timer = null;
      interruptSlow();
      flush();
    }, delay) : null;
    state = { positions, timer, unlisten };
    pendingSliders.set(book, state);
  }
  state.positions.add(currentBlock?.from ?? pos);
  interruptSlow();
  // Guard in case all cells finished synchronously during `hooks.stop`.
  flush();
}

class SliderWidget extends WidgetType {
  constructor(readonly slider: Slider) {
    super();
  }
  eq(other: SliderWidget) {
    const [a, b] = [this.slider, other.slider];
    return a.name === b.name && a.min === b.min && a.max === b.max && a.step === b.step && a.value === b.value;
  }
  toDOM(view: EditorView) {
    const host = document.createElement("span");
    host.className = "cm-slider";
    const book = () => view.state.facet(cellHooks)?.notebook();
    const { slider } = this;
    const props = {
      slider,
      value: () => book()?.sliders[slider.name] ?? slider.value,
      onInput: (v: number) => slide(view, view.posAtDOM(host), slider.name, v),
    };
    if (sliderControl.value) mountIn(host, sliderControl.value, props);
    else {
      void sliderControl.load().then((control) => {
        if (!destroyedSliders.has(host)) mountIn(host, control, props);
      }, () => {});
    }
    return host;
  }
  destroy(dom: HTMLElement) {
    destroyedSliders.add(dom);
    unmountIn(dom);
  }
  ignoreEvent() {
    return true;
  }
}

const hiddenFence = Decoration.replace({ block: true });
/** A cell's first line of code, which opens its box with a bar for its
 *  controls (the hidden fence held them). */
const codeFirst = Decoration.line({ class: "cm-codeblock-first cm-cell-bar" });
const codeLast = Decoration.line({ class: "cm-codeblock-last" });
const codeLastOutput = Decoration.line({ class: "cm-codeblock-last cm-cell-has-output" });
const atomic = Decoration.mark({});

interface Span {
  from: number;
  to: number;
}

/** A cell's block, and its code: first line's start to last line's end. */
export interface NotebookCell extends Span {
  code: Span;
  language: string;
  languageAsWritten: string;
}

interface Drawn {
  deco: DecorationSet;
  /** The prose: everything but the frontmatter and the cells' blocks. */
  prose: Span[];
  /** Each hidden fence line with the line breaks on either side, and the
   *  frontmatter: the caret steps over them, from the line before to the
   *  cell's code. */
  fences: RangeSet<Decoration>;
  cells: NotebookCell[];
  /** Where the (hidden) frontmatter ends, with its line break; 0 if none. */
  front: number;
}

const none: Drawn = { deco: Decoration.none, prose: [], fences: RangeSet.empty, cells: [], front: 0 };

/** `drawn` moved through an edit inside one line of a block. */
function mapDrawn(drawn: Drawn, changes: ChangeDesc): Drawn {
  const map = (pos: number, assoc: -1 | 1) => changes.mapPos(pos, assoc);
  return {
    deco: drawn.deco.map(changes),
    fences: drawn.fences.map(changes),
    // Text put at a cell's ends goes outside it; at its code's ends, into it.
    cells: drawn.cells.map((c) => ({ ...c, from: map(c.from, 1), to: map(c.to, -1), code: { from: map(c.code.from, -1), to: map(c.code.to, 1) } })),
    prose: drawn.prose.map((t) => ({ from: map(t.from, -1), to: map(t.to, 1) })),
    front: map(drawn.front, -1),
  };
}

/** Where the frontmatter ends, with its line break; 0 if there's none. */
function frontEnd(state: EditorState): number {
  const top = syntaxTree(state).topNode.firstChild;
  if (top?.name !== "Frontmatter" || top.from !== 0 || !frontmatterClosed(top)) return 0;
  return Math.min(state.doc.length, state.doc.lineAt(top.to).to + 1);
}

/** The prose: from the frontmatter to the first cell's block, between the
 *  blocks (without the line breaks at their ends), and after the last. */
function proseSpans(state: EditorState, cells: readonly Span[], front: number): Span[] {
  const out: Span[] = [];
  let from = front;
  for (const c of cells) {
    if (from <= c.from - 1) out.push({ from, to: c.from - 1 });
    from = c.to + 1;
  }
  if (from <= state.doc.length) out.push({ from, to: state.doc.length });
  return out;
}

/** How many lines open or close a fenced block in `text`. */
const countFenceMarks = (text: string) => text.match(/^ {0,3}(`{3,}|~{3,})/gm)?.length ?? 0;

function decorations(state: EditorState): Drawn {
  if (!notebookShown(state)) return none;
  const hooks = state.facet(cellHooks)!;
  const editable = !state.readOnly;
  const cursorLines = new Set(state.selection.ranges.map((r) => state.doc.lineAt(r.head).number));
  const out: Range<Decoration>[] = [];
  const fences: Range<Decoration>[] = [];
  const cells: NotebookCell[] = [];
  const front = frontEnd(state);
  if (front) fences.push(atomic.range(0, front));
  for (const block of codeBlocks(state, syntaxTree(state))) {
    if (!hooks.runs(block.language)) continue;
    const cell = cellFences(state, block);
    if (cell) {
      cells.push({
        from: block.from,
        to: block.to,
        code: { from: cell.open.to + 1, to: cell.close.from - 1 },
        language: block.language,
        languageAsWritten: block.languageAsWritten,
      });
      for (const line of [cell.open, cell.close]) {
        out.push(hiddenFence.range(line.from, line.to));
        fences.push(atomic.range(Math.max(0, line.from - 1), Math.min(state.doc.length, line.to + 1)));
      }
      // The box's ends are its first and last lines of code.
      out.push(codeFirst.range(state.doc.line(cell.open.number + 1).from));
      out.push(codeLast.range(state.doc.line(cell.close.number - 1).from));
    }
    const [first, last] = codeLineRange(state.doc, block);
    if (first <= last) {
      const codeFrom = state.doc.line(first).from;
      const codeTo = state.doc.line(last).to;
      if (state.doc.sliceString(codeFrom, codeTo).includes("slider:")) {
        const writes = cellMagic(block.code, isPython(block.language))?.writesFile;
        if (!writes) {
          for (let n = first; n <= last; n++) {
            const line = state.doc.line(n);
            if (!line.text.includes("slider:")) continue;
            const slider = parseSlider(line.text);
            // Raw on the cursor's line, to edit it.
            if (!slider || (editable && cursorLines.has(n))) continue;
            const indent = /^\s*/.exec(line.text)![0].length;
            out.push(Decoration.replace({ widget: new SliderWidget(slider) }).range(line.from + indent, line.to));
          }
        }
      }
    }
  }
  const prose = proseSpans(state, cells, front);
  return { deco: Decoration.set(out, true), prose, fences: RangeSet.of(fences, true), cells, front };
}

/** Whether `tr` only edits prose outside every cell and frontmatter (without
 *  introducing/removing fences), or strictly inside a cell's interior code
 *  lines (not changing its first or last code line, which carry `codeFirst` /
 *  `codeLast`). Such edits—including pressing Enter—can simply `mapDrawn`. */
function mapsCleanly(drawn: Drawn, tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  let safe = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    if (fromA <= drawn.front) {
      safe = false;
      return;
    }
    const del = tr.startState.sliceDoc(fromA, toA);
    const ins = tr.state.sliceDoc(fromB, toB);
    const a = placeOf(drawn, fromA);
    const b = placeOf(drawn, toA);
    if (a === "outside" && b === "outside") {
      // Ensure no fence lines are created/modified and edit stays strictly between cells.
      if (changesFenceMarks(tr, fromA, toA, fromB, toB)) {
        safe = false;
        return;
      }
      const lStart = tr.startState.doc.lineAt(fromA).from;
      const lEnd = tr.startState.doc.lineAt(toA).to;
      if (hasCellInRange(drawn.cells, lStart, lEnd)) {
        safe = false;
        return;
      }
      // Also verify after-edit line doesn't accidentally form a fence or frontmatter.
      const afterStart = tr.state.doc.lineAt(fromB).from;
      const afterEnd = tr.state.doc.lineAt(toB).to;
      if (FENCE_MARK.test(tr.state.sliceDoc(afterStart, afterEnd))) safe = false;
      return;
    }
    if (typeof a === "number" && a === b) {
      const cell = drawn.cells[a];
      const hasNewline = del.includes("\n") || ins.includes("\n");
      if (changesFenceMarks(tr, fromA, toA, fromB, toB)) {
        safe = false;
        return;
      }
      if (!hasNewline) return;
      // A newline strictly inside the interior (after first code line's start and
      // before last code line's start, or splitting an interior line) preserves
      // which lines are first and last.
      const firstEnd = tr.startState.doc.lineAt(cell.code.from).to;
      const lastStart = tr.startState.doc.lineAt(cell.code.to).from;
      if (fromA <= firstEnd || toA >= lastStart) safe = false;
      return;
    }
    safe = false;
  });
  return safe;
}

/** Whether `tr` changes a line holding a slider, or moves the cursor onto
 *  or off one (drawn off the cursor's line, raw on it). */
function sliderRedraws(tr: Transaction): boolean {
  const slider = (state: EditorState, pos: number) => state.doc.lineAt(pos).text.includes("slider:");
  const hasSliderIn = (state: EditorState, from: number, to: number) => {
    const start = state.doc.lineAt(from).from;
    const end = state.doc.lineAt(to).to;
    return state.doc.sliceString(start, end).includes("slider:");
  };
  let hit = false;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    hit ||= hasSliderIn(tr.startState, fromA, toA) || hasSliderIn(tr.state, fromB, toB);
  });
  if (hit || !tr.selection) return hit;
  return tr.startState.selection.ranges.some((r) => slider(tr.startState, r.head)) || tr.state.selection.ranges.some((r) => slider(tr.state, r.head));
}

/** Fast incremental update when `tr` changes lines strictly inside a single
 *  cell (e.g. pressing Enter on its first or last code line) without touching
 *  fences, cell magics, or sliders. Returns `null` to fall back. */
function updateSingleCell(drawn: Drawn, tr: Transaction): Drawn | null {
  if (!tr.docChanged) return null;
  let cellIdx: number | null = null;
  let safe = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    const a = placeOf(drawn, fromA);
    const b = placeOf(drawn, toA);
    if (typeof a !== "number" || a !== b) {
      safe = false;
      return;
    }
    if (cellIdx !== null && cellIdx !== a) {
      safe = false;
      return;
    }
    cellIdx = a;
    if (changesFenceMarks(tr, fromA, toA, fromB, toB) || (tr.startState.sliceDoc(fromA, toA) + "\n" + tr.state.sliceDoc(fromB, toB)).includes("%%")) {
      safe = false;
    }
  });
  if (!safe || cellIdx === null) return null;
  const mapped = mapDrawn(drawn, tr.changes);
  const c = mapped.cells[cellIdx];
  const newFirst = tr.state.doc.lineAt(c.code.from).from;
  const newLast = tr.state.doc.lineAt(c.code.to).from;
  const deco = mapped.deco.update({
    filter: (_from, _to, value) => value !== codeFirst && value !== codeLast,
    filterFrom: c.code.from,
    filterTo: c.code.to,
    add: [codeFirst.range(newFirst), codeLast.range(newLast)],
    sort: true,
  });
  return { ...mapped, deco };
}

const notebookDecorations = StateField.define<Drawn>({
  create: decorations,
  // Typing or pressing Enter in prose or a cell's interior moves what's drawn
  // rather than walking the whole notebook again; single-cell boundary edits
  // only refresh that cell's box ends. Anything else redraws it.
  update: (drawn, tr) => {
    if (tr.reconfigured || seeds(tr) || sliderRedraws(tr)) return decorations(tr.state);
    // A line break in a cell's code can move the box's ends: mapsCleanly
    // judges those, not editStaysInline.
    if (tr.docChanged) {
      if (mapsCleanly(drawn, tr) || (!breaksLines(tr) && editStaysInline(tr))) return mapDrawn(drawn, tr.changes);
      return updateSingleCell(drawn, tr) ?? decorations(tr.state);
    }
    return syntaxTree(tr.state) !== syntaxTree(tr.startState) ? decorations(tr.state) : drawn;
  },
  provide: (f) => [EditorView.decorations.from(f, (d) => d.deco), EditorView.atomicRanges.of((view) => view.state.field(f).fences)],
});

function pushScrolledBar(
  state: EditorState,
  w: CodeWindow,
  cells: readonly NotebookCell[],
  hooks: CellHooks | null,
  book: Notebook | undefined,
  cellIdOf: (from: number) => number | undefined,
  out: Range<Decoration>[],
) {
  const cell = findByFrom(cells, w.from);
  if (!cell) return;
  if (w.top > 0) out.push(codeFirst.range(state.doc.line(firstShown(w)).from));
  if (lastShown(w) < w.last) {
    const cellId = cellIdOf(w.from);
    const hasOutput = cellId !== undefined && (hooks?.runs(cell.language) || !!book?.cells[cellId]?.restored);
    out.push((hasOutput ? codeLastOutput : codeLast).range(state.doc.line(lastShown(w)).from));
  }
}

/** A cell scrolled inside itself (codeWindow.ts) hides its first / last lines,
 *  which held its top bar and bottom corners/padding: its shown boundary lines
 *  hold them instead. */
function buildScrolledBars(state: EditorState): DecorationSet {
  const cells = state.field(notebookDecorations, false)?.cells;
  if (!cells?.length) return Decoration.none;
  const windows = codeWindows(state);
  if (!windows.length) return Decoration.none;
  const hooks = state.facet(cellHooks);
  const book = hooks?.notebook();
  const byStart = cellIdsByStart(state);
  const cellIdOf = (from: number) => byStart.get(from);
  const out: Range<Decoration>[] = [];
  for (const w of windows) pushScrolledBar(state, w, cells, hooks, book, cellIdOf, out);
  return Decoration.set(out, true);
}

const scrolledBars = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildScrolledBars(view.state);
    }
    update(u: ViewUpdate) {
      const windowsChanged = codeWindows(u.state) !== codeWindows(u.startState);
      const cellsChanged = u.state.field(notebookDecorations, false) !== u.startState.field(notebookDecorations, false);
      const reset = cellsChanged || u.transactions.some((tr) => seeds(tr) || tr.reconfigured);
      if (!windowsChanged && !reset) return;
      if (!reset && !u.docChanged) {
        const moved = windowScrollDelta(u.startState, u.state);
        if (moved) {
          if (!moved.length) return;
          const cells = u.state.field(notebookDecorations, false)?.cells;
          if (!cells?.length) {
            this.decorations = Decoration.none;
            return;
          }
          const hooks = u.state.facet(cellHooks);
          const book = hooks?.notebook();
          const cellIdOf = (from: number) => cellIdAt(u.state, from);
          const { doc } = u.state;
          let deco = this.decorations;
          for (const { next } of moved) {
            const add: Range<Decoration>[] = [];
            pushScrolledBar(u.state, next, cells, hooks, book, cellIdOf, add);
            deco = deco.update({
              filterFrom: doc.line(next.first).from,
              filterTo: doc.line(next.last).to,
              filter: () => false,
              add,
              sort: true,
            });
          }
          this.decorations = deco;
          return;
        }
      }
      this.decorations = buildScrolledBars(u.state);
    }
  },
  { decorations: (v) => v.decorations },
);

export const drawnNotebookCells = (state: EditorState): readonly NotebookCell[] | null => state.field(notebookDecorations, false)?.cells ?? null;

export const drawnNotebookProse = (state: EditorState): { prose: readonly Span[]; front: number } | null => {
  if (!notebookShown(state)) return null;
  const drawn = state.field(notebookDecorations, false);
  return drawn ? { prose: drawn.prose, front: drawn.front } : null;
};

/** Where `pos` is: in a cell's code (its index), in a cell's hidden fences,
 *  in the hidden frontmatter, or outside every cell (the prose). */
function placeOf(drawn: Drawn, pos: number): number | "fence" | "front" | "outside" {
  if (pos < drawn.front) return "front";
  // A cell's very start and end are outside it: from there its fences go whole.
  const cs = drawn.cells;
  let lo = 0;
  let hi = cs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = cs[mid];
    if (pos <= c.from) hi = mid - 1;
    else if (pos >= c.to) lo = mid + 1;
    else return c.code.from <= pos && pos <= c.code.to ? mid : "fence";
  }
  return "outside";
}

/** First cell index whose `to >= target`, via binary search on `drawn.cells`. */
function lowerBoundCell(cells: readonly NotebookCell[], target: number): number {
  let lo = 0;
  let hi = cells.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cells[mid].to < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hasCellInRange(cells: readonly NotebookCell[], from: number, to: number): boolean {
  const i = lowerBoundCell(cells, from);
  return i < cells.length && cells[i].from <= to;
}

/** Whether putting `insert` from `from` to `to` in the prose would break a
 *  cell's fences: leave a fence line, not taken whole with its block, with
 *  anything else on its line. */
function breaksFence(state: EditorState, drawn: Drawn, from: number, to: number, insert: string): boolean {
  const near: NotebookCell[] = [];
  for (let i = lowerBoundCell(drawn.cells, from - 1); i < drawn.cells.length; i++) {
    const c = drawn.cells[i];
    if (c.from > to + 1) break;
    if (!(from <= c.from && c.to <= to)) near.push(c);
  }
  if (!near.length) return false;
  const change = state.changes({ from, to, insert });
  const doc = change.apply(state.doc);
  return near.some((c) =>
    [state.doc.lineAt(c.from), state.doc.lineAt(c.to)].some((line) => {
      if (from < line.to && to > line.from) return true;
      const [start, end] = [change.mapPos(line.from, 1), change.mapPos(line.to, -1)];
      return doc.lineAt(start).from !== start || doc.lineAt(end).to !== end;
    }),
  );
}

/** Edits keep the cells whole: in a cell's code anything goes, and in the
 *  prose, as in a note, anything that leaves the hidden fences as they are: a
 *  Backspace at a cell's start, or Delete at its end, does nothing, as in
 *  Pluto. The prose takes no lone fence (a ``` typed would turn what follows
 *  into code), but whole blocks pasted in, which become cells. What's typed
 *  with the caret on the hidden frontmatter (where a notebook opens) goes just
 *  after it. A selection from one cell's code to another's merges them; one
 *  from the prose to the prose takes the cells in it, keeping the frontmatter
 *  and, if none would be left, one empty cell. Edits made by the app, undo,
 *  and a cell added or deleted pass. */
const editsInCode = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(appEdit) || isCellEdit(tr) || tr.isUserEvent(CODE_LINE_ADDED)) return tr;
  if (!(tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move")) || !isNotebookState(tr.startState)) return tr;
  const drawn = tr.startState.field(notebookDecorations, false);
  if (!drawn) return tr;
  if (!drawn.cells.length) return tr;
  const edits: { from: number; to: number; insert: string; fromB: number }[] = [];
  tr.changes.iterChanges((from, to, fromB, _toB, inserted) => void edits.push({ from, to, insert: inserted.toString(), fromB }));
  const [first] = edits;
  if (edits.length === 1 && first.from === first.to && first.from < drawn.front) {
    const { doc } = tr.startState;
    const at = drawn.front;
    // On a line of its own, if a cell starts right after the frontmatter.
    const insert = at < doc.length && doc.lineAt(at).length ? `${first.insert}\n` : first.insert;
    const caret = Math.max(0, Math.min(first.insert.length, tr.newSelection.main.head - first.fromB));
    return { changes: { from: at, insert }, selection: { anchor: at + caret }, scrollIntoView: true, userEvent: tr.annotation(Transaction.userEvent) };
  }
  const placed = edits.map((e) => {
    const [a, b] = [placeOf(drawn, e.from), placeOf(drawn, e.to)];
    if (typeof a === "number" && a === b) return e;
    const from = a === "front" ? drawn.front : e.from;
    const start = a === "front" ? placeOf(drawn, from) : a;
    if (b === "front" || from > e.to || (from === e.to && e.from !== e.to)) return null;
    if (typeof start === "number" && typeof b === "number" && from < e.to) return from === e.from ? e : { ...e, from };
    if (start !== "outside" || b !== "outside" || breaksFence(tr.startState, drawn, from, e.to, e.insert)) return null;
    return from === e.from ? e : { ...e, from };
  });
  if (placed.some((e) => e === null)) return [];
  const kept = placed as typeof edits;
  // No lone fence made or left in the prose: the lines an edit touches keep
  // their fences in pairs.
  const { doc } = tr.startState;
  for (const e of kept) {
    if (typeof placeOf(drawn, e.from) === "number") continue;
    const [from, to] = [tr.changes.mapPos(e.from, -1), tr.changes.mapPos(e.to, 1)];
    const before = countFenceMarks(doc.sliceString(doc.lineAt(e.from).from, doc.lineAt(e.to).to));
    const after = countFenceMarks(tr.newDoc.sliceString(tr.newDoc.lineAt(from).from, tr.newDoc.lineAt(to).to));
    if ((before - after) % 2) return [];
  }
  // Every cell gone, and none put in: one empty cell stays.
  const gone = drawn.cells.every((c) => kept.some((e) => e.from <= c.from && c.to <= e.to));
  const empty = gone && !kept.some((e) => /^\s*(`{3,}|~{3,})/m.test(e.insert));
  if (!empty && kept.every((e, i) => e === edits[i])) return tr;
  let caretAfter = kept.at(-1)!;
  let caret = caretAfter.insert.length;
  if (empty) {
    const cell = fencedCell(notebookLanguageOf(tr.startState) ?? "", "");
    kept[0] = caretAfter = { ...kept[0], insert: cell + kept[0].insert };
    caret = cell.indexOf("\n") + 1;
  }
  const changes = ChangeSet.of(kept.map(({ from, to, insert }) => ({ from, to, insert })), tr.startState.doc.length);
  return { changes, selection: { anchor: changes.mapPos(caretAfter.from, -1) + caret }, scrollIntoView: true, userEvent: tr.annotation(Transaction.userEvent) };
});

/** ⌘Z, ⇧⌘Z and ⌘Y do nothing in a notebook, nor does the Edit menu's Undo
 *  (which reaches the editor as a `historyUndo` input). */
const noUndoKeys = Prec.highest([
  keymap.of(["Mod-z", "Mod-Shift-z", "Mod-y"].map((key) => ({ key, run: (view: EditorView) => isNotebookState(view.state) }))),
  EditorView.domEventHandlers({
    beforeinput(e, view) {
      if ((e.inputType !== "historyUndo" && e.inputType !== "historyRedo") || !isNotebookState(view.state)) return false;
      e.preventDefault();
      return true;
    },
  }),
]);

export const notebookMode: Extension = [
  language,
  notebookDecorations,
  scrolledBars,
  // A selection in the prose is drawn as one in code is: the editor's own is
  // hidden, as it would cover the outputs.
  drawnSelections.of((state) => state.field(notebookDecorations, false)?.prose ?? []),
  editsInCode,
  noUndoKeys,
];
