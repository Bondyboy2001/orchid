// Selecting whole cells in a notebook, as Pluto does: ⌘A selects the code of
// the cell the caret is in, and ⌘A again selects every cell; a click on a
// cell's line numbers or left of them selects it (the pointer an arrow
// there), a drag there down or up selects the cells it passes, ⇧-click selects those between too, ⌘-click adds or takes away one,
// and Escape in a cell's code selects that cell.
// Selected cells are outlined, with no text selection, so the prose, the gaps
// and the hidden fences between them aren't selected. ⇧↵ or ⌘↵ runs them, ⌘C
// copies their code, ⌘X cuts them, ⌘V pastes cells copied below them (or, in
// the prose, where the caret is), ⌘⌫ deletes them (⌫ alone does nothing:
// a cell is never deleted by accident), A and B add a cell above
// or below (selected in their place), ↑ and ↓ select the cell before or after,
// and ↵ edits the cell; typing does nothing. Escape, a click or a move of the
// caret lets go.
import { completionStatus } from "@codemirror/autocomplete";
import { EditorState, type Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { BlockType, Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { blockSpan, emptyCell, reactiveRunner } from "./cells";
import { cellHooks, cellsShown, notebookShown } from "./cellsShown";
import { type CodeBlock, findSpanAt } from "./codeBlocks";
import { lineElement } from "./codeGeometry";
import { CELL_ADDED, CELL_DELETED, isCellEdit, isUsersEdit } from "./editOrigins";
import { drawnNotebookCells, type NotebookCell, notebookLanguageOf } from "./notebookMode";
import { fencedCell } from "../notebook/notebook";
import { primaryKey } from "../platform";

interface CellCode {
  block: CodeBlock;
  /** Its code, first line's start to last line's end. */
  from: number;
  to: number;
}

function toCellCode(state: EditorState, c: NotebookCell): CellCode {
  const from = c.code.from;
  const to = Math.max(from, c.code.to);
  return {
    block: {
      from: c.from,
      to: c.to,
      language: c.language,
      languageAsWritten: c.languageAsWritten,
      get code() {
        return state.sliceDoc(from, c.code.to + 1);
      },
      closed: true,
    },
    from,
    to,
  };
}

/** The notebook's cells (blocks shown as cells, fences hidden), in order. */
const cells = (state: EditorState): CellCode[] => (drawnNotebookCells(state) ?? []).map((c) => toCellCode(state, c));

/** Which cells are selected: where their blocks start. */
const setSelected = StateEffect.define<number[]>();

const selected = StateField.define<number[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSelected)) return e.value;
    if (!value.length) return value;
    // An edit or a move of the caret lets go; a change the app makes (a run
    // adding its output, or a cell formatted as the caret left it) keeps
    // them, moved along.
    if (tr.selection || isUsersEdit(tr)) return [];
    return tr.docChanged ? value.map((pos) => tr.changes.mapPos(pos)) : value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (starts) => (view: EditorView) => drawn(view.state, starts)),
    EditorView.editorAttributes.from(f, (starts) => ({ class: starts.length ? "cm-cells-selected" : "" })),
  ],
});

/** Marks a notebook's editor, so a text selection is drawn only over code and prose. */
const notebookClass = EditorView.editorAttributes.compute([cellHooks, cellsShown], (state) => ({ class: notebookShown(state) ? "cm-notebook" : "" }));

const selectedLine = Decoration.line({ class: "cm-cell-selected" });

function drawn(state: EditorState, starts: number[]): DecorationSet {
  if (!starts.length) return Decoration.none;
  const lines: number[] = [];
  for (const c of chosen(state, starts)) {
    for (let n = state.doc.lineAt(c.from).number; n <= state.doc.lineAt(c.to).number; n++) lines.push(state.doc.line(n).from);
  }
  return Decoration.set(lines.map((at) => selectedLine.range(at)), true);
}

/** The selected cells, in order. */
function chosen(state: EditorState, starts = state.field(selected)): CellCode[] {
  const want = new Set(starts);
  return cells(state).filter((c) => want.has(c.block.from));
}

/** ⌘A: the cell's code, or with that selected already (or the caret in no
 *  cell, or an empty one), every cell. */
function selectAll(view: EditorView): boolean {
  const { state } = view;
  if (!notebookShown(state)) return false;
  const all = cells(state);
  if (!all.length) return false;
  if (state.field(selected).length === all.length) return true;
  const sel = state.selection.main;
  const here = all.find((c) => c.from <= sel.head && sel.head <= c.to);
  if (here && here.to > here.from && !(sel.from === here.from && sel.to === here.to)) {
    view.dispatch({ selection: { anchor: here.from, head: here.to }, userEvent: "select" });
    return true;
  }
  view.dispatch({ selection: { anchor: sel.head }, effects: setSelected.of(all.map((c) => c.block.from)) });
  return true;
}

const letGo = (view: EditorView) => view.dispatch({ effects: setSelected.of([]) });

/** Run the selected cells and the cells that use them. */
function runSelected(view: EditorView): boolean {
  const hooks = view.state.facet(cellHooks);
  const picked = chosen(view.state).filter((c) => hooks?.runs(c.block.language));
  if (!picked.length) return false;
  view.state.facet(reactiveRunner)?.(view, picked.map((c) => c.block.from));
  letGo(view);
  return true;
}

/** The cells last copied, and the text they went to the clipboard as (their
 *  code, a blank line between), so a paste of that text brings back cells. */
let copied: { text: string; cells: { language: string; code: string }[] } | null = null;

function copySelected(view: EditorView): boolean {
  const { state } = view;
  const cells = chosen(state).map((c) => ({ language: c.block.language, code: state.sliceDoc(c.from, c.to).replace(/\n$/, "") }));
  const text = cells.map((c) => c.code).join("\n\n");
  copied = { text, cells };
  void navigator.clipboard?.writeText(text).catch(() => {});
  return true;
}

/** `text` pasted as cells: those it was copied from, or one of it all. */
function cellsOf(text: string, language: string): { language: string; code: string }[] {
  return copied?.text === text ? copied.cells : [{ language, code: text.replace(/\n$/, "") }];
}

const fenced = (cells: { language: string; code: string }[]) => cells.map((c) => fencedCell(c.language, c.code));

/** Paste `text` as cells below the last selected one, or, with the caret in
 *  the prose, cells copied there; they're selected in their place. In a
 *  cell's code a paste is text, as anywhere. */
function pasteCells(view: EditorView, text: string): boolean {
  const { state } = view;
  if (state.readOnly || !text) return false;
  const language = notebookLanguageOf(state) ?? "";
  const last = chosen(state).at(-1);
  let at: number;
  let before: string;
  let after = "";
  let blocks: string[];
  if (last) {
    blocks = fenced(cellsOf(text, last.block.language || language));
    at = last.block.to;
    before = "\n\n";
  } else {
    const sel = state.selection.main;
    if (copied?.text !== text || !sel.empty || cells(state).some((c) => c.block.from <= sel.head && sel.head <= c.block.to)) return false;
    blocks = fenced(copied.cells);
    // On lines of their own, a blank line from the prose either side.
    const line = state.doc.lineAt(sel.head);
    const blank = (n: number) => n < 1 || n > state.doc.lines || !state.doc.line(n).text.trim();
    if (line.text.trim()) {
      at = line.to;
      before = "\n\n";
      if (!blank(line.number + 1)) after = "\n";
    } else {
      at = line.from;
      before = blank(line.number - 1) ? "" : "\n";
      after = line.number < state.doc.lines && !blank(line.number + 1) ? "\n" : "";
    }
  }
  const starts: number[] = [];
  let pos = at + before.length;
  for (const b of blocks) {
    starts.push(pos);
    pos += b.length + 2;
  }
  view.dispatch({
    changes: { from: at, insert: before + blocks.join("\n\n") + after },
    selection: { anchor: starts[0] + blocks[0].indexOf("\n") + 1 },
    effects: setSelected.of(starts),
    scrollIntoView: true,
    userEvent: CELL_ADDED,
  });
  return true;
}

/** Delete the selected cells, each with the blank line before it; with
 *  every cell selected, the first stays, emptied, as a notebook keeps one. */
function deleteSelected(view: EditorView): boolean {
  const { state } = view;
  const all = cells(state);
  const picked = chosen(state);
  if (!picked.length || state.readOnly) return false;
  const changes: { from: number; to: number }[] = [];
  for (const [i, c] of picked.entries()) {
    if (i === 0 && picked.length === all.length) {
      changes.push({ from: c.from, to: c.to });
      continue;
    }
    changes.push(blockSpan(state.doc, c.block));
  }
  const set = state.changes(changes);
  // The caret goes to the start of the first cell left after them.
  const gone = new Set(picked.map((c) => c.block.from));
  const left = all.filter((c) => picked.length === all.length || !gone.has(c.block.from));
  const next = left.find((c) => c.from > picked[0].from) ?? left.at(-1) ?? picked[0];
  view.dispatch({ changes: set, selection: { anchor: set.mapPos(next.from, -1) }, scrollIntoView: true, userEvent: CELL_DELETED });
  return true;
}

/** Select `cell` alone (the caret, hidden, at its code's start). */
function pick(view: EditorView, cell: CellCode) {
  view.dispatch({ selection: { anchor: cell.from }, effects: setSelected.of([cell.block.from]), scrollIntoView: true, userEvent: "select" });
}

/** A: a cell above the first selected one; B: below the last. The new cell
 *  is selected instead. */
function addCell(view: EditorView, below: boolean): boolean {
  const { state } = view;
  const picked = chosen(state);
  if (!picked.length || state.readOnly) return false;
  const { changes, start, anchor } = emptyCell(state, (below ? picked.at(-1)! : picked[0]).block, below, notebookLanguageOf(state) ?? "")!;
  view.dispatch({
    changes,
    selection: { anchor },
    effects: setSelected.of([start]),
    scrollIntoView: true,
    userEvent: CELL_ADDED,
  });
  return true;
}

/** ↑ / ↓: select the cell before the first selected one, or after the last. */
function step(view: EditorView, down: boolean): boolean {
  const all = cells(view.state);
  const picked = chosen(view.state);
  const at = all.findIndex((c) => c.block.from === (down ? picked.at(-1) : picked[0])?.block.from);
  const next = all[at + (down ? 1 : -1)];
  if (next) pick(view, next);
  return true;
}

/** ↵: edit the (first) selected cell, the caret at its code's start. */
function edit(view: EditorView): boolean {
  const [cell] = chosen(view.state);
  if (!cell) return false;
  view.dispatch({ selection: { anchor: cell.from }, effects: setSelected.of([]), scrollIntoView: true, userEvent: "select" });
  return true;
}

/** Escape with the caret in a cell's code (no completions shown): select it. */
function selectHere(view: EditorView): boolean {
  const { state } = view;
  if (!notebookShown(state) || state.field(selected).length || completionStatus(state) === "active") return false;
  const sel = state.selection.main;
  const here = cellOf(state, sel.from);
  if (!here || sel.to > here.to) return false;
  pick(view, here);
  return true;
}

/** The line of code at `y`, and where it starts. */
function codeLineAtHeight(view: EditorView, y: number): { from: number; line: HTMLElement } | null {
  const block = view.lineBlockAtHeight(y - view.documentTop);
  if (block.type !== BlockType.Text) return null;
  const line = lineElement(view, block.from);
  return line?.classList.contains("cm-codeblock") && view.contentDOM.contains(line) ? { from: block.from, line } : null;
}

function cellOf(state: EditorState, pos: number): CellCode | null {
  const at = findSpanAt(drawnNotebookCells(state) ?? [], pos);
  const cell = at && toCellCode(state, at);
  return cell && cell.from <= pos && pos <= cell.to ? cell : null;
}

/** The cell on the line at `y`, if it's one of a cell's lines of code. */
function cellAtHeight(view: EditorView, y: number): CellCode | null {
  const at = codeLineAtHeight(view, y);
  return at && cellOf(view.state, at.from);
}

/** Cached x-coordinate of the right edge of a cell's left selection strip,
 *  invalidated on resize / horizontal scroll / geometry changes so mousemove
 *  over the code or prose fast-rejects without layout queries. */
const stripBoundary = new WeakMap<EditorView, number>();

const stripCache = ViewPlugin.fromClass(
  class {
    #ro: ResizeObserver | null = null;
    /** Not read as the editor is made: that would lay the page out once more. */
    #scrollLeft = NaN;
    #scaleX = 1;
    #onScroll = () => {
      const left = this.view.scrollDOM.scrollLeft;
      if (left !== this.#scrollLeft) {
        this.#scrollLeft = left;
        stripBoundary.delete(this.view);
      }
    };
    #onResize = () => stripBoundary.delete(this.view);

    constructor(readonly view: EditorView) {
      this.#scaleX = view.scaleX;
      if (typeof ResizeObserver !== "undefined") {
        this.#ro = new ResizeObserver(() => stripBoundary.delete(this.view));
        this.#ro.observe(view.dom);
      }
      view.scrollDOM.addEventListener("scroll", this.#onScroll, { passive: true });
      window.addEventListener("resize", this.#onResize, { passive: true });
    }
    update(u: ViewUpdate) {
      if (u.view.scaleX !== this.#scaleX || (u.geometryChanged && !u.heightChanged && !u.docChanged)) {
        this.#scaleX = u.view.scaleX;
        stripBoundary.delete(this.view);
      }
    }
    destroy() {
      this.#ro?.disconnect();
      this.view.scrollDOM.removeEventListener("scroll", this.#onScroll);
      window.removeEventListener("resize", this.#onResize);
      stripBoundary.delete(this.view);
    }
  },
);

function stripX(view: EditorView): number | null {
  const cached = stripBoundary.get(view);
  if (cached !== undefined) return cached;
  const line = view.contentDOM.querySelector<HTMLElement>(".cm-line.cm-codeblock");
  if (!line) return null;
  const style = getComputedStyle(line);
  const width = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0);
  const boundary = line.getBoundingClientRect().left + width;
  stripBoundary.set(view, boundary);
  return boundary;
}

/** The cell whose line numbers, or the strip and margin left of them, the
 *  pointer is on: anywhere left of its code's text. The code and its right
 *  edge are left to a click. */
function cellAtStrip(view: EditorView, e: MouseEvent): CellCode | null {
  const boundary = stripX(view);
  if (boundary === null || e.clientX >= boundary) return null;
  const target = e.target instanceof Element ? e.target : null;
  if (!target || target.closest("a, button, input, select, textarea, .cm-cell-host, .cm-slider")) return null;
  const at = codeLineAtHeight(view, e.clientY);
  return at ? cellOf(view.state, at.from) : null;
}

/** The cells from `a` to `b`, either way round, as their blocks' starts. */
function between(state: EditorState, a: CellCode, b: CellCode): number[] {
  const all = cells(state);
  const ends = [a, b].map((c) => all.findIndex((x) => x.block.from === c.block.from));
  return all.slice(Math.min(...ends), Math.max(...ends) + 1).map((c) => c.block.from);
}

const choose = (view: EditorView, starts: number[], caret: number) =>
  view.dispatch({ selection: { anchor: caret }, effects: setSelected.of(starts), userEvent: "select" });

/** A click in a cell's strip selects it; with ⇧, it and those back to the
 *  selected ones; with ⌘, it's added or taken away. Without either, a drag
 *  from there selects every cell it passes over, scrolling at the editor's
 *  top and bottom. */
function clickStrip(view: EditorView, e: MouseEvent, cell: CellCode) {
  const picked = chosen(view.state);
  view.focus();
  if (e.shiftKey && picked.length) return choose(view, between(view.state, picked[0], cell), cell.from);
  if (primaryKey(e)) {
    const starts = picked.map((c) => c.block.from);
    const kept = starts.includes(cell.block.from) ? starts.filter((s) => s !== cell.block.from) : [...starts, cell.block.from];
    return choose(view, kept, (picked[0] ?? cell).from);
  }
  choose(view, [cell.block.from], cell.from);
  let y = e.clientY;
  let frame = 0;
  const follow = () => {
    const box = view.scrollDOM.getBoundingClientRect();
    const over = y < box.top ? y - box.top : y > box.bottom ? y - box.bottom : 0;
    if (over) view.scrollDOM.scrollTop += Math.max(-40, Math.min(40, over / 2));
    const at = cellAtHeight(view, Math.max(box.top + 1, Math.min(box.bottom - 1, y)));
    if (at && view.state.field(selected).length) {
      const starts = between(view.state, cell, at);
      const now = view.state.field(selected);
      if (starts.length !== now.length || starts.some((s, i) => s !== now[i])) view.dispatch({ effects: setSelected.of(starts) });
    }
    frame = over ? requestAnimationFrame(follow) : 0;
  };
  const move = (m: MouseEvent) => {
    y = m.clientY;
    // At once, so a quick let-go keeps the last cell; scrolling runs on frames.
    if (!frame) follow();
  };
  const up = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}

/** Only while cells are selected. */
const whenSelected = (run: (view: EditorView) => boolean) => (view: EditorView) => view.state.field(selected).length > 0 && run(view);

/** Typing or pasting with cells selected does nothing but let go of them. */
const noTypingOverCells = EditorState.transactionFilter.of((tr) =>
  tr.docChanged && tr.isUserEvent("input") && !isCellEdit(tr) && tr.startState.field(selected).length ? { effects: setSelected.of([]) } : tr,
);

export const cellSelection: Extension = [
  selected,
  notebookClass,
  noTypingOverCells,
  stripCache,
  Prec.highest(
    keymap.of([
      { key: "Mod-a", run: selectAll },
      { key: "Shift-Enter", run: whenSelected(runSelected) },
      { key: "Mod-Enter", run: whenSelected(runSelected) },
      { key: "Mod-c", run: whenSelected(copySelected) },
      { key: "Mod-x", run: whenSelected((view) => copySelected(view) && deleteSelected(view)) },
      { key: "Mod-Backspace", run: whenSelected(deleteSelected) },
      { key: "Backspace", run: whenSelected(() => true) },
      { key: "Delete", run: whenSelected(() => true) },
      { key: "a", run: whenSelected((view) => addCell(view, false)) },
      { key: "b", run: whenSelected((view) => addCell(view, true)) },
      { key: "ArrowUp", run: whenSelected((view) => step(view, false)) },
      { key: "ArrowDown", run: whenSelected((view) => step(view, true)) },
      { key: "Enter", run: whenSelected(edit) },
      { key: "Escape", run: (view) => (view.state.field(selected).length ? (letGo(view), true) : selectHere(view)) },
    ]),
  ),
  EditorView.domEventHandlers({
    mousemove: (e, view) => {
      const over = e.buttons === 0 && notebookShown(view.state) && cellAtStrip(view, e) !== null;
      view.dom.classList.toggle("cm-over-cell-strip", over);
      return false;
    },
    mouseleave: (_e, view) => view.dom.classList.remove("cm-over-cell-strip"),
    mousedown: (e, view) => {
      const cell = e.button === 0 && notebookShown(view.state) ? cellAtStrip(view, e) : null;
      if (cell) {
        e.preventDefault();
        clickStrip(view, e, cell);
        return true;
      }
      if (view.state.field(selected).length) letGo(view);
      return false;
    },
    paste: (e, view) => {
      if (!notebookShown(view.state) || !pasteCells(view, e.clipboardData?.getData("text/plain") ?? "")) return false;
      e.preventDefault();
      return true;
    },
  }),
  EditorView.baseTheme({
    ".cm-codeblock.cm-cell-selected": {
      "--cb-edge": "var(--accent)",
      backgroundColor: "color-mix(in srgb, var(--accent) 12%, var(--code-block-bg))",
    },
    // No caret while whole cells are selected.
    // A selection is drawn over the code and the prose (codeLayers.ts), not
    // over the outputs and the cells' hidden fences.
    "&.cm-notebook .cm-selectionLayer": { display: "none" },
    "&.cm-cells-selected .cm-cursorLayer": { visibility: "hidden" },
    "&.cm-cells-selected .cm-content": { caretColor: "transparent" },
    "&.cm-over-cell-strip, &.cm-over-cell-strip .cm-content": { cursor: "default" },
  }),
];
