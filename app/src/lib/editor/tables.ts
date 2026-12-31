// Tables in live preview: rendered, and edited in place. Clicking a cell (or
// moving the cursor into the table) edits that cell, showing its Markdown
// while it has focus, styled as the line being edited is; each keystroke goes straight into the note's text, so
// undo, saving and other views follow along. Tab and Enter move between cells
// as in a spreadsheet, and either one past the last row adds a row. Dragging
// across cells (or ⇧-clicking) picks a block of them to copy, cut or empty
// (whole rows picked are deleted);
// a cell not yet edited opens when the button comes up, so a drag across
// cells doesn't open the first one on the way.
import { redo, undo } from "@codemirror/commands";
import { EditorSelection, type EditorState, type Line, Prec } from "@codemirror/state";
import { type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { minimalChange } from "../textChange";
import { cellSpans, cellTextOffsets, deleteColumnInLine, emptyRow, insertColumnInLine, parseTable, setAlign, setCell, splitRow, type Table } from "./blocks";
import { heightOf, knownHeight, measure, tableGuess, unmeasure } from "./heights";
import { followClicks, highlightSource, inlineSourceAt, type PreviewHooks, releaseEmbeds, renderInline, revealCellSource } from "./widgets";
import { arrowDown, arrowUp, funnel } from "../icons/lineIcon";
import { vaultOrder } from "../wasm/textWasm";
import { columnWidths, TableWindow } from "./tableWindow";
import { byName } from "../paths";
import { MAC } from "../platform";
import { commonAlign, formatCellsTsv, inRange, rangeBounds, selectedColumns, type CellAlign, type CellPos, type CellRange } from "../table/selection";
import type { TableMenuActions } from "../table/TableMenuItems.svelte";

/** The widget each table's DOM shows now (CodeMirror hands a table's DOM to
 *  the next widget as its source changes). */
const current = new WeakMap<HTMLElement, TableWidget>();

/** A table's rows shown sorted by a column (right-click → Sort ascending),
 *  or only those with one cell's text in its column (Show only …): only on
 *  screen, the note's text keeps its rows. Per editor, by the table's header
 *  line, so it lasts while the table is redrawn. */
type TableSort = { col: number; dir: "asc" | "desc" };
type TableFilter = { col: number; text: string };
type Arranged = { sort?: TableSort; only?: TableFilter };
const sorts = new WeakMap<EditorView, Map<string, Arranged>>();
const sortKey = (source: string) => source.split("\n", 1)[0];
/** How the table is shown (sorted, filtered), or null: as the note has it. */
const sortOf = (view: EditorView, source: string) => sorts.get(view)?.get(sortKey(source)) ?? null;

/** A cell: its row (0 the header, then the body rows) and column. */
type Cell = CellPos;
type Caret = "start" | "end" | number;

/** The block of cells picked in each table: every cell from `anchor` to
 *  `head`, in any direction. While cells are picked, the table has the keys. */
const picked = new WeakMap<HTMLElement, CellRange>();

/** Original body row index for each rendered `<tr>`, so sorting and unsorting
 *  can reorder existing DOM rows without rebuilding cells. */
const rowOrder = new WeakMap<HTMLTableRowElement, number>();

const windows = new WeakMap<HTMLTableElement, TableWindow>();

/** Draws every row of the long tables in `dom`, which show only those near the
 *  screen, to print them. */
export function drawAllRows(dom: ParentNode) {
  for (const table of dom.querySelectorAll("table")) windows.get(table)?.drawAll();
}

const quotePrefix = /^[ \t]*>[ \t]?/;

function tableLine(line: Line) {
  const prefix = quotePrefix.exec(line.text)?.[0] ?? "";
  return { start: line.from, from: line.from + prefix.length, to: line.to, text: line.text.slice(prefix.length) };
}

/** Measured/estimated height carried across in-cell `write()` edits so
 *  CodeMirror's height-map update skips re-parsing the whole table per keystroke. */
let activeTableHeight: number | null = null;

export class TableWidget extends WidgetType {
  #table: Table | null = null;
  #widths: number[] | null | undefined;
  #fallbackHeight: number | null;
  get widths() {
    if (this.#widths === undefined) this.#widths = this.callout ? null : columnWidths(this.table);
    return this.#widths;
  }
  constructor(
    readonly source: string,
    readonly hooks: PreviewHooks | null,
    readonly callout: "body" | "last" | null = null,
  ) {
    super();
    this.#fallbackHeight = activeTableHeight;
  }
  /** Parsed when first needed: a widget equal to the one shown is dropped unused. */
  get table(): Table {
    return (this.#table ??= parseTable(this.callout ? this.source.replace(/^[ \t]*>[ \t]?/gm, "") : this.source));
  }
  eq(other: TableWidget) {
    return other.source === this.source && other.callout === this.callout;
  }
  describe() {
    return `table ${this.table.header.length}x${this.table.rows.length}`;
  }
  get columns() {
    return this.table.header.length;
  }
  get rows() {
    return this.table.rows.length + 1;
  }
  get #key() {
    return `table\n${this.source}`;
  }
  /** Its height before it's drawn (heights.ts). */
  get estimatedHeight() {
    return heightOf(this.#key, () => this.#fallbackHeight ?? tableGuess(this.table.header, this.table.rows));
  }
  /** Known or last-used height for carrying across live cell edits without reparsing. */
  get carryHeight() {
    return knownHeight(this.#key) ?? this.#fallbackHeight;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-table-wrap";
    if (this.callout) wrap.classList.add("cm-callout");
    if (this.callout === "last") wrap.classList.add("cm-callout-last");
    current.set(wrap, this);
    measure(wrap, this.#key);
    this.render(wrap, view);
    followClicks(wrap, this.hooks, (e) => {
      // Sorted, it's for reading: its rows aren't where the note has them.
      if (sortOf(view, this.source)) return e.preventDefault();
      const cell = cellOf(e.target);
      if (cell && e.button === 0 && editable(view)) {
        const formula = (e.target as Element).closest<HTMLElement>(".cm-cell-formula, .cm-math");
        if (formula && !e.shiftKey) {
          const from = formula.dataset.sourceFrom ?? inlineSourceAt(formula, 0);
          if (from != null) {
            e.preventDefault();
            const at = Number(from) + 1;
            if (cell.isContentEditable) {
              revealCellSource(cell, at, at);
              placeCaret(cell, at);
            } else editCell(view, wrap, address(cell), at);
            return;
          }
        }
        // In the cell being edited, a double click selects a word and
        // ⇧-click extends the selection, as usual.
        if (cell.isContentEditable && (e.detail > 1 || e.shiftKey)) return;
        e.preventDefault();
        // ⇧-click picks the cells from the one being edited (or picked) to this one.
        const from = picked.get(wrap)?.anchor ?? editedIn(wrap);
        if (e.shiftKey && from) return pick(wrap, from, address(cell));
        unpick(wrap);
        followDrag(view, wrap, cell, e);
        return;
      }
      if (cell?.isContentEditable) return; // already editing: the caret moves as usual
      // Right-clicking keeps any picked range intact so context-menu actions
      // (like Align center or Copy) apply to the selected cells.
      if (e.button !== 0) return;
      e.preventDefault();
      if (cell && editable(view)) editCell(view, wrap, address(cell), caretFromPoint(view, wrap, cell, e.clientX, e.clientY) ?? "end");
    });
    wrap.addEventListener("keydown", (e) => onKey(view, wrap, e));
    // Browsers move insertions out of hidden text, which can put a space
    // before a closing delimiter. Restore its DOM position for the edit.
    wrap.addEventListener("beforeinput", (e) => {
      const cell = cellOf(e.target);
      if (!cell?.isContentEditable || (e as InputEvent).isComposing) return;
      revealCellSource(cell, 0, cell.textContent?.length ?? 0);
      requestAnimationFrame(syncCellSource);
    });
    wrap.addEventListener("input", (e) => {
      const cell = cellOf(e.target);
      if (!cell) return;
      write(view, wrap, address(cell), cell.textContent ?? "");
      // Not mid-composition (an input method's text isn't settled yet).
      if (!(e as InputEvent).isComposing) restyle(cell);
    });
    wrap.addEventListener("compositionend", (e) => {
      const cell = cellOf(e.target);
      if (cell?.isContentEditable) restyle(cell);
    });
    wrap.addEventListener("focusout", (e) => {
      const cell = cellOf(e.target);
      if (cell?.isConnected) stopEditing(view, wrap, cell);
      // Cells stay picked only while the table has the keys.
      if (e.target === wrap) unpick(wrap);
    });
    return wrap;
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    if (current.get(dom)?.callout !== this.callout) return false;
    current.set(dom, this);
    measure(dom, this.#key);
    // While a cell is typed in, every keystroke changes the source; the cell
    // keeps its text and caret, and the rest is redrawn when editing moves on.
    if (!dom.contains(document.activeElement)) this.render(dom, view);
    return true;
  }
  render(wrap: HTMLElement, view: EditorView) {
    const table = document.createElement("table");
    table.className = "cm-table";
    const head = document.createElement("thead");
    head.appendChild(this.row(this.table.header, "th"));
    // `| | |` headers (a two-column fact table): no blank strip above the rows.
    // Kept in the table, so rows keep their numbers and the header can be typed in.
    head.classList.toggle("cm-head-empty", this.table.header.every((text) => !text.trim()));
    const body = document.createElement("tbody");
    const arranged = sortOf(view, this.source);
    const widths = !arranged && this.widths;
    const makeRow = (widget: TableWidget, index: number) => {
      const tr = widget.row(widget.table.rows[index], "td");
      rowOrder.set(tr, index);
      return tr;
    };
    if (widths) {
      table.setAttribute("aria-rowcount", String(this.rows));
      widths.forEach((width, i) => { head.rows[0].cells[i].style.setProperty("--cm-column-width", width + "em"); });
      windows.set(table, new TableWindow(body, this.table.rows.length,
        (index) => makeRow(current.get(wrap) ?? this, index),
        () => { if (picked.has(wrap) && table.isConnected) paint(wrap); }));
    } else {
      this.table.rows.forEach((_, i) => body.appendChild(makeRow(this, i)));
    }
    if (arranged?.sort) sortRows(head, body, arranged.sort);
    if (arranged?.only) filterRows(head, body, arranged.only);
    wrap.classList.toggle("cm-table-sorted", !!arranged);
    table.append(head, body);
    releaseEmbeds(wrap); // the PDFs the old cells showed
    wrap.replaceChildren(table);
    if (picked.has(wrap)) paint(wrap); // fresh cells have no marks to clear
    // A header row held at the top is held again in its fresh cells.
    if (wrap.isConnected) EditorView.findFromDOM(wrap)?.plugin(stickyTableHeads)?.schedule();
  }
  row(cells: readonly string[], tag: "th" | "td") {
    const tr = document.createElement("tr");
    cells.forEach((text, i) => {
      const cell = document.createElement(tag);
      const align = this.table.align[i];
      if (align) cell.style.textAlign = align;
      drawCell(cell, text, this.hooks);
      tr.appendChild(cell);
    });
    return tr;
  }
  destroy(dom: HTMLElement) {
    if (dom.querySelector(".cm-cell-editing")) document.removeEventListener("selectionchange", syncCellSource);
    releaseEmbeds(dom);
    unmeasure(dom);
  }
  ignoreEvent() {
    return true;
  }
}

/** Put `body`'s rows in `sort`'s order by their shown text (numbers and
 *  dates in order), empty cells last either way; mark the column's header. */
function sortRows(head: HTMLTableSectionElement, body: HTMLTableSectionElement, { col, dir }: TableSort) {
  const filled: { row: HTMLTableRowElement; key: string }[] = [];
  const empty: HTMLTableRowElement[] = [];
  for (const row of body.rows) {
    const key = row.cells[col]?.textContent?.trim() ?? "";
    if (key) filled.push({ row, key });
    else empty.push(row);
  }
  const frag = document.createDocumentFragment();
  const keys = filled.length >= 128 ? filled.map(({ key }) => ({ name: key, folder: 0 })) : null;
  // Reverse both the input and output for a stable descending order.
  const desc = dir === "desc";
  const order = keys && vaultOrder(desc ? keys.reverse() : keys, byName);
  if (order) {
    const last = order.length - 1;
    for (let i = 0; i <= last; i++) {
      const at = desc ? last - order[last - i]! : order[i]!;
      frag.appendChild(filled[at]!.row);
    }
  } else {
    filled.sort((a, b) => (desc ? byName.compare(b.key, a.key) : byName.compare(a.key, b.key)));
    for (const { row } of filled) frag.appendChild(row);
  }
  for (const row of empty) frag.appendChild(row);
  body.appendChild(frag);
  const th = head.rows[0]?.cells[col];
  if (!th) return;
  const mark = document.createElement("span");
  mark.className = "cm-sort-mark";
  mark.contentEditable = "false";
  mark.append(dir === "asc" ? arrowUp() : arrowDown());
  th.append(mark);
}

/** Hide `body`'s rows whose cell in `only`'s column doesn't read `only.text`;
 *  mark the column's header. */
function filterRows(head: HTMLTableSectionElement, body: HTMLTableSectionElement, { col, text }: TableFilter) {
  for (const row of body.rows) row.hidden = (row.cells[col]?.textContent?.trim() ?? "") !== text;
  const th = head.rows[0]?.cells[col];
  if (!th) return;
  const mark = document.createElement("span");
  mark.className = "cm-sort-mark";
  mark.contentEditable = "false";
  mark.append(funnel());
  th.append(mark);
}

/** Right-click menu actions for the Markdown/language table cell at `target`. */
export function tableMenuAt(target: EventTarget | null): TableMenuActions | null {
  const cell = cellOf(target);
  const wrap = cell?.closest<HTMLElement>(".cm-table-wrap");
  const view = wrap && EditorView.findFromDOM(wrap);
  const widget = wrap && current.get(wrap);
  if (!cell || !wrap || !view || !widget) return null;
  const at = address(cell);
  const arranged = sortOf(view, widget.source);
  const text = cell.tagName === "TD" ? (cell.textContent?.trim() ?? "") : "";
  const activeRange = picked.get(wrap);
  const useRange = activeRange && inRange(activeRange, at.row, at.col) ? activeRange : null;
  const cols = selectedColumns(useRange, at.col);
  const canEdit = editable(view) && !arranged;

  const actions: TableMenuActions = {
    sort: {
      sorted: !!arranged?.sort,
      by: (dir) => setArranged(view, wrap, { ...arranged, sort: dir ? { col: at.col, dir } : undefined }),
    },
    filter: {
      filtered: !!arranged?.only,
      cellText: text || null,
      set: (on) => setArranged(view, wrap, { ...arranged, only: on && text ? { col: at.col, text } : undefined }),
    },
    selectAll: () => {
      const now = current.get(wrap);
      if (now) pick(wrap, { row: 0, col: 0 }, { row: now.rows - 1, col: now.columns - 1 });
    },
    copy: () => {
      const range = useRange ?? { anchor: at, head: at };
      return navigator.clipboard?.writeText(pickedText(view, wrap, range));
    },
  };

  if (canEdit) {
    actions.align = {
      current: commonAlign(cols, (c) => widget.table.align[c] ?? "center"),
      set: (align) => alignColumns(view, wrap, cols, align),
    };
    actions.edit = {
      bodyRow: at.row > 0,
      canDeleteColumn: widget.columns > 1,
      insertRowAbove: () => insertTableRow(view, wrap, at.row, at.col),
      insertRowBelow: () => insertTableRow(view, wrap, at.row + 1, at.col),
      insertColumnLeft: () => insertTableColumn(view, wrap, at.col),
      insertColumnRight: () => insertTableColumn(view, wrap, at.col + 1),
      deleteRow: () => deleteTableRow(view, wrap, at.row),
      deleteColumn: () => deleteTableColumn(view, wrap, at.col),
    };
  }
  return actions;
}

/** Update column alignment in the table's delimiter row and redraw, keeping any selection. */
function alignColumns(view: EditorView, wrap: HTMLElement, cols: readonly number[], align: CellAlign) {
  const widget = current.get(wrap);
  if (!widget) return;
  const delim = tableLine(view.state.doc.line(Math.min(firstLine(view, wrap) + 1, view.state.doc.lines)));
  const next = setAlign(delim.text, cols, align);
  const change = minimalChange(delim.text, next);
  if (change) {
    view.dispatch({ changes: { from: delim.from + change.from, to: delim.from + change.to, insert: change.insert }, userEvent: "input" });
  }
  current.get(wrap)?.render(wrap, view);
}

function insertTableRow(view: EditorView, wrap: HTMLElement, row: number, col: number) {
  const widget = current.get(wrap);
  if (!widget) return;
  const target = Math.max(1, Math.min(row, widget.rows));
  const afterLine = view.state.doc.line(Math.min(firstLine(view, wrap) + target, view.state.doc.lines));
  view.dispatch({ changes: { from: afterLine.to, insert: `\n${widget.callout ? "> " : ""}${emptyRow(widget.columns)}` }, userEvent: "input" });
  redrawAndEdit(view, wrap, { row: target, col }, "start");
}

function deleteTableRow(view: EditorView, wrap: HTMLElement, row: number) {
  if (row < 1) return;
  const line = lineOf(view, wrap, row);
  unpick(wrap);
  view.dispatch({ changes: { from: line.start - 1, to: line.to }, userEvent: "delete" });
  current.get(wrap)?.render(wrap, view);
}

/** Rewrite each of the table's lines (`n` counts from the header, 0). */
function editColumns(view: EditorView, wrap: HTMLElement, widget: TableWidget, userEvent: string, edit: (line: string, n: number) => string) {
  const start = firstLine(view, wrap);
  const last = Math.min(start + widget.rows, view.state.doc.lines);
  const changes: { from: number; to: number; insert: string }[] = [];
  for (let n = start; n <= last; n++) {
    const line = tableLine(view.state.doc.line(n));
    const change = minimalChange(line.text, edit(line.text, n - start));
    if (change) changes.push({ from: line.from + change.from, to: line.from + change.to, insert: change.insert });
  }
  if (changes.length) view.dispatch({ changes, userEvent });
  unpick(wrap);
  current.get(wrap)?.render(wrap, view);
}

function insertTableColumn(view: EditorView, wrap: HTMLElement, col: number) {
  const widget = current.get(wrap);
  if (widget) editColumns(view, wrap, widget, "input", (line, n) => insertColumnInLine(line, col, n === 1 ? "---" : ""));
}

function deleteTableColumn(view: EditorView, wrap: HTMLElement, col: number) {
  const widget = current.get(wrap);
  if (widget && widget.columns > 1) editColumns(view, wrap, widget, "delete", (line) => deleteColumnInLine(line, col));
}

/** Show the table in `wrap` sorted and filtered as `arranged` says, or in the note's order. */
function setArranged(view: EditorView, wrap: HTMLElement, arranged: Arranged | null) {
  const widget = current.get(wrap);
  if (!widget) return;
  let map = sorts.get(view);
  if (!map) sorts.set(view, (map = new Map()));
  if (arranged?.sort || arranged?.only) map.set(sortKey(widget.source), { sort: arranged.sort, only: arranged.only });
  else map.delete(sortKey(widget.source));
  unpick(wrap);
  // A right-click selects the word under it; moving its row would drop the
  // cursor at the table's start, which edits a cell and undoes the sort.
  const selected = wrap.ownerDocument.getSelection();
  if (selected?.anchorNode && wrap.contains(selected.anchorNode)) selected.removeAllRanges();
  const table = wrap.querySelector("table");
  const head = table?.tHead;
  const body = table?.tBodies[0];
  if (!table || !head || !body || windows.has(table) || (!sortOf(view, widget.source) && widget.widths)) {
    widget.render(wrap, view);
    return;
  }
  for (const mark of head.querySelectorAll(".cm-sort-mark")) mark.remove();
  if (arranged?.sort) {
    sortRows(head, body, arranged.sort);
  } else {
    const original = [...body.rows].sort((a, b) => (rowOrder.get(a) ?? 0) - (rowOrder.get(b) ?? 0));
    const frag = document.createDocumentFragment();
    for (const row of original) frag.appendChild(row);
    body.appendChild(frag);
  }
  if (arranged?.only) filterRows(head, body, arranged.only);
  else for (const row of body.rows) row.hidden = false;
  wrap.classList.toggle("cm-table-sorted", !!arranged);
  if (wrap.isConnected) EditorView.findFromDOM(wrap)?.plugin(stickyTableHeads)?.schedule();
}

function drawCell(cell: HTMLTableCellElement, text: string, hooks: PreviewHooks | null) {
  cell.classList.toggle("cm-cell-word", /^\S{1,24}$/.test(text.trim()));
  cell.replaceChildren(renderInline(text, hooks));
}

const editable = (view: EditorView) => view.state.facet(EditorView.editable) && !view.state.readOnly;

const cellOf = (target: EventTarget | null) => (target instanceof Node ? (target instanceof Element ? target : target.parentElement) : null)?.closest<HTMLTableCellElement>("th, td") ?? null;

function address(cell: HTMLTableCellElement): Cell {
  const tr = cell.parentElement as HTMLTableRowElement;
  return { row: tr.hasAttribute("aria-rowindex") ? rowOrder.get(tr)! + 1 : tr.rowIndex, col: cell.cellIndex };
}

function cellAt(wrap: HTMLElement, { row, col }: Cell) {
  const table = wrap.querySelector("table");
  if (!table) return null;
  const windowed = windows.get(table);
  return windowed && row ? windowed.cell(row, col) : table.rows[row]?.cells[col] ?? null;
}

/** The note line number of the table's header. */
const firstLine = (view: EditorView, wrap: HTMLElement) => view.state.doc.lineAt(view.posAtDOM(wrap)).number;

/** The note line holding `row` (the delimiter line sits after the header). */
function lineOf(view: EditorView, wrap: HTMLElement, row: number) {
  return tableLine(view.state.doc.line(Math.min(firstLine(view, wrap) + (row === 0 ? 0 : row + 1), view.state.doc.lines)));
}

/** A cell's Markdown, as written in the note. */
function sourceOf(view: EditorView, wrap: HTMLElement, { row, col }: Cell): string {
  const text = lineOf(view, wrap, row).text;
  const span = cellSpans(text)[col];
  return span ? text.slice(span.from, span.to) : "";
}

/** The place in `cell`'s text nearest the point (`x`, `y`), taken inside the cell. */
function textAt(cell: HTMLElement, x: number, y: number): Range | null {
  const box = cell.getBoundingClientRect();
  const within = (at: number, low: number, high: number) => Math.min(Math.max(at, low + 1), high - 1);
  const range = document.caretRangeFromPoint?.(within(x, box.left, box.right), within(y, box.top, box.bottom));
  return range && cell.contains(range.startContainer) ? range : null;
}

/** Where in the cell's Markdown the point (`x`, `y`) is: the place in its
 *  rendered text (bold, code or a link shown without its marks), found in the
 *  Markdown. Before or after all of its text is the start or end of the
 *  Markdown, marks and all (null for the end). */
function caretFromPoint(view: EditorView, wrap: HTMLElement, cell: HTMLTableCellElement, x: number, y: number): number | null {
  const range = textAt(cell, x, y);
  if (!range) return null;
  const before = document.createRange();
  before.setStart(cell, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const into = before.toString().length;
  if (into === 0) return 0;
  if (into >= (cell.textContent?.length ?? 0)) return null;
  const shown = inlineSourceAt(range.startContainer, range.startOffset);
  return shown === null ? null : (cellTextOffsets(sourceOf(view, wrap, address(cell)))[shown] ?? null);
}

/** The cell being edited in the table, if any. */
function editedIn(wrap: HTMLElement): Cell | null {
  const cell = wrap.querySelector<HTMLTableCellElement>(".cm-cell-editing");
  return cell ? address(cell) : null;
}

/** Follow a press that began on `start`: into other cells, it picks every
 *  cell it spans; kept inside, it selects some of the cell's text. A cell not
 *  yet edited is edited when the button comes up, the caret where it was
 *  pressed and the text dragged over selected (shown as it's dragged over).
 *  The browser's own text dragging is kept out: past the table, it would
 *  carry the focus off into the note. */
function followDrag(view: EditorView, wrap: HTMLElement, start: HTMLTableCellElement, down: MouseEvent) {
  const from = address(start);
  const editing = start.isContentEditable;
  const anchor = textAt(start, down.clientX, down.clientY);
  if (editing && anchor) getSelection()?.collapse(anchor.startContainer, anchor.startOffset);
  let moved = false;
  let picking = false;
  let lastTo: Cell | null = null;
  type RowRects = { bottom: number; cells: { el: HTMLTableCellElement; right: number }[] };
  let cachedRows: RowRects[] | null = null;
  const measureRows = (): RowRects[] => {
    const rows = [...(wrap.querySelector("table")?.rows ?? [])];
    return rows.filter((r) => r.cells.length).map((r) => ({
      bottom: r.getBoundingClientRect().bottom,
      cells: [...r.cells].map((el) => ({ el, right: el.getBoundingClientRect().right })),
    }));
  };
  const cellNearCached = (x: number, y: number): HTMLTableCellElement | null => {
    cachedRows ??= measureRows();
    const row = cachedRows.find((r) => y < r.bottom) ?? cachedRows.at(-1);
    return row?.cells.find((c) => x < c.right)?.el ?? row?.cells.at(-1)?.el ?? null;
  };
  const invalidateRects = () => {
    cachedRows = null;
  };
  const processMove = (e: MouseEvent) => {
    const over = cellNearCached(e.clientX, e.clientY);
    if (!over) return;
    const to = address(over);
    if (picking || to.row !== from.row || to.col !== from.col) {
      // The drag selects no text, in the table or past it.
      if (picking && lastTo && to.row === lastTo.row && to.col === lastTo.col) return;
      picking = true;
      lastTo = to;
      showDragged(null);
      pick(wrap, from, to);
    } else if (anchor && start.isConnected) {
      const head = textAt(start, e.clientX, e.clientY);
      if (head && editing) getSelection()?.setBaseAndExtent(anchor.startContainer, anchor.startOffset, head.startContainer, head.startOffset);
      else if (head) showDragged(spanning(anchor, head));
    }
  };
  const move = (e: MouseEvent) => {
    // Not until the pointer really moves.
    moved ||= Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 3;
    if (!moved) return;
    if (picking || !editing) e.preventDefault();
    processMove(e);
  };
  const up = (e: MouseEvent) => {
    cachedRows = null;
    view.scrollDOM.removeEventListener("scroll", invalidateRects);
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    showDragged(null);
    if (picking) getSelection()?.removeAllRanges();
    // The table may have been redrawn since: the cell where it was pressed.
    const cell = cellAt(wrap, from);
    if (picking || editing || !cell || !editable(view)) return;
    const caret = caretFromPoint(view, wrap, cell, down.clientX, down.clientY) ?? "end";
    const head = moved ? (caretFromPoint(view, wrap, cell, e.clientX, e.clientY) ?? "end") : caret;
    editCell(view, wrap, from, caret, head);
  };
  view.scrollDOM.addEventListener("scroll", invalidateRects, { passive: true });
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}

/** The text between two places, whichever comes first. */
function spanning(a: Range, b: Range): Range {
  const [first, last] = a.compareBoundaryPoints(Range.START_TO_START, b) <= 0 ? [a, b] : [b, a];
  const range = document.createRange();
  range.setStart(first.startContainer, first.startOffset);
  range.setEnd(last.startContainer, last.startOffset);
  return range;
}

/** Highlight the text a drag has gone over in a cell not yet edited (none
 *  for null). */
function showDragged(range: Range | null) {
  if (typeof Highlight === "undefined" || !CSS.highlights) return;
  if (range) CSS.highlights.set("cm-cell-drag", new Highlight(range));
  else CSS.highlights.delete("cm-cell-drag");
}

/** Pick the cells from `anchor` to `head`. The table takes the keys, so a
 *  cell being edited is left. */
function pick(wrap: HTMLElement, anchor: Cell, head: Cell) {
  picked.set(wrap, { anchor, head });
  wrap.tabIndex = -1;
  if (document.activeElement !== wrap) wrap.focus({ preventScroll: true });
  getSelection()?.removeAllRanges();
  paint(wrap);
}

function unpick(wrap: HTMLElement) {
  if (!picked.delete(wrap)) return;
  wrap.removeAttribute("tabindex");
  paint(wrap);
}

/** Mark the picked cells, and those on each edge of the block. */
function paint(wrap: HTMLElement) {
  const range = picked.get(wrap);
  const box = range && rangeBounds(range);
  for (const row of wrap.querySelector("table")?.rows ?? []) {
    for (const cell of row.cells) {
      const { row: r, col: c } = address(cell);
      const inside = !!box && r >= box.top && r <= box.bottom && c >= box.left && c <= box.right;
      cell.classList.toggle("cm-cell-selected", inside);
      cell.classList.toggle("cm-pick-top", inside && r === box?.top);
      cell.classList.toggle("cm-pick-bottom", inside && r === box?.bottom);
      cell.classList.toggle("cm-pick-left", inside && c === box?.left);
      cell.classList.toggle("cm-pick-right", inside && c === box?.right);
    }
  }
}

/** The picked cells' Markdown, a row per line and a tab between cells, as
 *  spreadsheets copy cells. */
function pickedText(view: EditorView, wrap: HTMLElement, range: CellRange): string {
  return formatCellsTsv(range, (row, col) => sourceOf(view, wrap, { row, col }));
}

/** Empty the picked cells, in one undoable change. Whole rows picked go,
 *  except the header, which stays as it is. */
function emptyPicked(view: EditorView, wrap: HTMLElement, range: { anchor: Cell; head: Cell }) {
  const { top, bottom, left, right } = rangeBounds(range);
  const widget = current.get(wrap);
  if (widget && left === 0 && right === widget.columns - 1 && bottom > 0) {
    const first = lineOf(view, wrap, Math.max(top, 1));
    const last = lineOf(view, wrap, bottom);
    // With the line break before them, so no blank line is left in the table.
    view.dispatch({ changes: { from: first.start - 1, to: last.to }, userEvent: "delete" });
    redrawAndEdit(view, wrap, { row: top, col: 0 }, "end");
    return;
  }
  const changes: { from: number; to: number; insert: string }[] = [];
  for (let row = top; row <= bottom; row++) {
    const line = lineOf(view, wrap, row);
    let text = line.text;
    for (let col = left; col <= right; col++) text = setCell(text, col, "");
    const change = minimalChange(line.text, text);
    if (change) changes.push({ from: line.from + change.from, to: line.from + change.to, insert: change.insert });
  }
  if (changes.length) view.dispatch({ changes, userEvent: "delete" });
  widget?.render(wrap, view);
}

/** Select the whole note, leaving the table. */
function selectNote(view: EditorView) {
  (document.activeElement as HTMLElement | null)?.blur();
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length }, userEvent: "select" });
  view.focus();
}

/** Keys while cells are picked: ⌘C copies them, ⌘X cuts them, Delete or
 *  Backspace empties them (or deletes whole rows), ⌘A picks every cell and then the whole note,
 *  undo and redo work, Esc leaves the table, and arrows, Tab or Enter edit
 *  the cell the pick ended on. */
function onPickedKey(view: EditorView, wrap: HTMLElement, e: KeyboardEvent, range: { anchor: Cell; head: Cell }) {
  const widget = current.get(wrap);
  if (!widget) return;
  const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
  const key = e.key.toLowerCase();
  const all = { anchor: { row: 0, col: 0 }, head: { row: widget.rows - 1, col: widget.columns - 1 } };
  const handled = () => e.preventDefault();
  if (mod && (key === "c" || key === "x")) {
    handled();
    void navigator.clipboard?.writeText(pickedText(view, wrap, range));
    if (key === "x" && editable(view)) emptyPicked(view, wrap, range);
  } else if (!mod && (e.key === "Backspace" || e.key === "Delete")) {
    handled();
    if (editable(view)) emptyPicked(view, wrap, range);
  } else if (mod && key === "a") {
    handled();
    const box = rangeBounds(range);
    if (box.top === 0 && box.left === 0 && box.bottom === all.head.row && box.right === all.head.col) selectNote(view);
    else pick(wrap, all.anchor, all.head);
  } else if (mod && (key === "z" || (key === "y" && !e.shiftKey))) {
    handled();
    (key === "z" && !e.shiftKey ? undo : redo)(view);
    current.get(wrap)?.render(wrap, view);
  } else if (e.key === "Escape") {
    handled();
    leave(view, wrap, true);
  } else if (!mod && (e.key.startsWith("Arrow") || e.key === "Tab" || e.key === "Enter")) {
    handled();
    editCell(view, wrap, range.head, "end");
  }
}

/** Put the caret `caret` characters into the cell's text (which is split
 *  into styled pieces while it's edited), selecting up to `head` if given. */
function placeCaret(cell: HTMLElement, caret: Caret, head: Caret = caret) {
  const [a, b] = [domPoint(cell, caret), domPoint(cell, head)];
  getSelection()?.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
}

/** The DOM place `caret` characters into the cell's text. */
function domPoint(cell: HTMLElement, caret: Caret): { node: Node; offset: number } {
  const length = cell.textContent?.length ?? 0;
  let at = caret === "start" ? 0 : caret === "end" ? length : Math.min(caret, length);
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = node.textContent?.length ?? 0;
    if (at <= size) return { node, offset: at };
    at -= size;
  }
  return { node: cell, offset: 0 };
}

/** How many characters into the cell's text the caret is (its focus end). */
function caretIn(cell: HTMLElement): number {
  const selection = getSelection();
  if (!selection?.focusNode || !cell.contains(selection.focusNode)) return 0;
  const range = document.createRange();
  range.setStart(cell, 0);
  range.setEnd(selection.focusNode, selection.focusOffset);
  return range.toString().length;
}

/** Style the edited cell's text again, the caret where it was. */
function restyle(cell: HTMLElement) {
  const fresh = highlightSource(cell.textContent ?? "");
  // Plain text, which typing left as one text node already: as it is (and
  // the caret isn't set again, which makes the browser lay out the table).
  const plain = (n: ParentNode) => n.childNodes.length === 1 && n.firstChild instanceof Text;
  if (plain(fresh) && plain(cell)) return;
  const at = caretIn(cell);
  cell.replaceChildren(fresh);
  revealCellSource(cell, at, at);
  placeCaret(cell, at);
}

function syncCellSource() {
  const selection = getSelection();
  const cell = cellOf(selection?.focusNode ?? null);
  if (!selection?.rangeCount || !cell?.classList.contains("cm-cell-editing") || !cell.contains(selection.anchorNode)) return;
  const range = selection.getRangeAt(0);
  const before = document.createRange();
  before.setStart(cell, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const from = before.toString().length;
  revealCellSource(cell, from, from + range.toString().length);
}

/** Edit the cell at `at`: it shows its Markdown and takes the caret (and
 *  the text from it to `head`, if given). */
function editCell(view: EditorView, wrap: HTMLElement, at: Cell, caret: Caret, head: Caret = caret) {
  // Its cells are edited where the note has them: arrowing into a sorted
  // table puts it back in order.
  const widget = current.get(wrap);
  if (widget && sortOf(view, widget.source)) setArranged(view, wrap, null);
  const cell = cellAt(wrap, at);
  if (!cell) return;
  unpick(wrap);
  cell.replaceChildren(highlightSource(sourceOf(view, wrap, at)));
  cell.contentEditable = "plaintext-only";
  cell.spellcheck = false;
  cell.classList.add("cm-cell-editing");
  cell.focus({ preventScroll: true });
  placeCaret(cell, caret, head);
  syncCellSource();
  document.addEventListener("selectionchange", syncCellSource);
  cell.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** Done with a cell: it shows rendered Markdown again. */
function stopEditing(view: EditorView, wrap: HTMLElement, cell: HTMLTableCellElement) {
  document.removeEventListener("selectionchange", syncCellSource);
  cell.removeAttribute("contenteditable");
  cell.classList.remove("cm-cell-editing");
  const text = splitRow(`|${sourceOf(view, wrap, address(cell))}|`)[0] ?? "";
  const widget = current.get(wrap);
  drawCell(cell, text, widget?.hooks ?? null);
  if (widget && cell.closest("table[aria-rowcount]") && !widget.widths) {
    queueMicrotask(() => {
      if (cell.isConnected && current.get(wrap) === widget && !editedIn(wrap)) widget.render(wrap, view);
    });
  }
}

/** Put a cell's new text into the note, changing only what changed. */
function write(view: EditorView, wrap: HTMLElement, at: Cell, text: string) {
  const line = lineOf(view, wrap, at.row);
  const change = minimalChange(line.text, setCell(line.text, at.col, text));
  if (!change) return;
  const widget = current.get(wrap);
  const prevHeight = widget?.carryHeight ?? (wrap.getBoundingClientRect().height || widget?.estimatedHeight || null);
  activeTableHeight = prevHeight && prevHeight > 0 ? prevHeight : null;
  try {
    view.dispatch({
      changes: { from: line.from + change.from, to: line.from + change.to, insert: change.insert },
      userEvent: "input.type",
    });
  } finally {
    activeTableHeight = null;
  }
}

function redrawAndEdit(view: EditorView, wrap: HTMLElement, at: Cell, caret: Caret) {
  const widget = current.get(wrap);
  if (!wrap.isConnected || !widget) return view.focus();
  widget.render(wrap, view);
  const row = Math.min(at.row, widget.rows - 1);
  editCell(view, wrap, { row, col: Math.min(at.col, widget.columns - 1) }, caret);
}

function addRow(view: EditorView, wrap: HTMLElement, col: number) {
  const widget = current.get(wrap);
  if (!widget) return;
  // The table's last line: the delimiter row if it has no body rows.
  const last = view.state.doc.line(Math.min(firstLine(view, wrap) + widget.rows, view.state.doc.lines));
  view.dispatch({ changes: { from: last.to, insert: `\n${widget.callout ? "> " : ""}${emptyRow(widget.columns)}` }, userEvent: "input" });
  // The rows above are drawn already (the edited cell redraws as it's
  // left): only the new one is added, not the whole table drawn again.
  const now = current.get(wrap);
  const body = wrap.querySelector("tbody");
  if (!wrap.isConnected || !now || !body || body.closest("table[aria-rowcount]") || now.rows !== widget.rows + 1) return redrawAndEdit(view, wrap, { row: widget.rows, col }, "start");
  const tr = now.row(now.table.rows.at(-1)!, "td");
  rowOrder.set(tr, now.table.rows.length - 1);
  body.appendChild(tr);
  editCell(view, wrap, { row: widget.rows, col }, "start");
}

/** Leave the table for the text before or after it. After it, the cursor goes
 *  below a blank line (a line typed straight under a table would join it as
 *  a row), on an empty line made if there isn't one. */
function leave(view: EditorView, wrap: HTMLElement, after: boolean) {
  const widget = current.get(wrap);
  const from = view.posAtDOM(wrap);
  const to = from + (widget?.source.length ?? 0);
  const doc = view.state.doc;
  (document.activeElement as HTMLElement | null)?.blur();
  const go = (cursor: number, changes?: { from: number; insert: string }) =>
    view.dispatch({ changes, selection: EditorSelection.cursor(cursor), scrollIntoView: true });
  if (!after) {
    if (from > 0) go(from - 1);
    else go(0, { from: 0, insert: "\n" });
  } else if (widget?.callout === "body") {
    go(doc.line(doc.lineAt(to).number + 1).to);
  } else {
    const last = doc.lineAt(to).number;
    const gap = last < doc.lines && !doc.line(last + 1).text.trim() ? doc.line(last + 1) : null;
    const free = gap && last + 1 < doc.lines && !doc.line(last + 2).text.trim() ? doc.line(last + 2) : null;
    if (free) go(free.from);
    else if (gap) go(gap.to + 1, { from: gap.to, insert: "\n" });
    else go(to + 2, { from: to, insert: "\n\n" });
  }
  view.focus();
}

function onKey(view: EditorView, wrap: HTMLElement, e: KeyboardEvent) {
  const range = picked.get(wrap);
  if (range && e.target === wrap && !e.isComposing) return onPickedKey(view, wrap, e, range);
  const cell = cellOf(e.target);
  const widget = current.get(wrap);
  if (!cell?.isContentEditable || !widget || e.isComposing) return;
  const { row, col } = address(cell);
  const last = widget.rows - 1;
  const selection = getSelection();
  const collapsed = !!selection?.isCollapsed;
  const offset = caretIn(cell);
  const length = cell.textContent?.length ?? 0;
  const mod = e.metaKey || e.ctrlKey;
  const go = (at: Cell, caret: Caret) => {
    e.preventDefault();
    editCell(view, wrap, at, caret);
  };
  const next = () => (col < widget.columns - 1 ? go({ row, col: col + 1 }, "end") : row < last ? go({ row: row + 1, col: 0 }, "end") : (e.preventDefault(), addRow(view, wrap, 0)));
  const previous = () => (col > 0 ? go({ row, col: col - 1 }, "end") : row > 0 ? go({ row: row - 1, col: widget.columns - 1 }, "end") : e.preventDefault());

  if (mod && !e.altKey && e.key.toLowerCase() === "z") {
    e.preventDefault();
    (e.shiftKey ? redo : undo)(view);
    redrawAndEdit(view, wrap, { row, col }, "end");
  } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "y") {
    e.preventDefault();
    redo(view);
    redrawAndEdit(view, wrap, { row, col }, "end");
  } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
    // The cell's text; once all of it is selected, every cell.
    e.preventDefault();
    if ((selection?.toString().length ?? 0) < length) {
      const all = document.createRange();
      all.selectNodeContents(cell);
      selection?.removeAllRanges();
      selection?.addRange(all);
    } else pick(wrap, { row: 0, col: 0 }, { row: last, col: widget.columns - 1 });
  } else if (!e.shiftKey && !e.altKey && (MAC ? e.metaKey && (e.key === "ArrowRight" || e.key === "ArrowLeft") : !mod && (e.key === "End" || e.key === "Home"))) {
    // Let native line navigation include the hidden delimiters at either end.
    revealCellSource(cell, 0, length);
    requestAnimationFrame(syncCellSource);
  } else if (mod || e.altKey) {
    return;
  } else if (e.key === "Tab") {
    if (e.shiftKey) previous();
    else next();
  } else if (e.key === "Enter") {
    if (row < last) go({ row: row + 1, col }, "end");
    else {
      e.preventDefault();
      addRow(view, wrap, col);
    }
  } else if (e.key === "Escape") {
    e.preventDefault();
    leave(view, wrap, true);
  } else if (e.key === "ArrowUp" && !e.shiftKey) {
    if (row > 0) go({ row: row - 1, col }, "end");
    else (e.preventDefault(), leave(view, wrap, false));
  } else if (e.key === "ArrowDown" && !e.shiftKey) {
    if (row < last) go({ row: row + 1, col }, "end");
    else (e.preventDefault(), leave(view, wrap, true));
  } else if (e.key === "ArrowLeft" && !e.shiftKey && collapsed && offset === 0) {
    if (col > 0 || row > 0) previous();
    else (e.preventDefault(), leave(view, wrap, false));
  } else if (e.key === "ArrowRight" && !e.shiftKey && collapsed && offset === length) {
    if (col < widget.columns - 1) go({ row, col: col + 1 }, "start");
    else if (row < last) go({ row: row + 1, col: 0 }, "start");
    else (e.preventDefault(), leave(view, wrap, true));
  }
}

/** A long table's header row stays at the top of the editor while its rows
 *  scroll under it, and leaves with the table. (CSS `sticky` can't do it:
 *  each table scrolls sideways in a box of its own.) It's moved by a
 *  transform, so the heights CodeMirror measured hold. */
export const stickyTableHeads = ViewPlugin.fromClass(
  class {
    #frame = 0;
    /** The tables drawn now (a live list: no tables, no work). Only these:
     *  a note's own HTML tables scroll as they are. */
    readonly tables: HTMLCollectionOf<HTMLTableElement>;
    constructor(readonly view: EditorView) {
      this.tables = view.contentDOM.getElementsByClassName("cm-table") as HTMLCollectionOf<HTMLTableElement>;
      if (this.tables.length) this.schedule();
      view.scrollDOM.addEventListener("scroll", this.schedule, { passive: true });
    }
    update(u: ViewUpdate) {
      if (u.viewportChanged || u.geometryChanged) this.schedule();
    }
    schedule = () => {
      if (!this.tables.length) return;
      this.#frame ||= requestAnimationFrame(() => {
        this.#frame = 0;
        this.place();
      });
    };
    place() {
      if (!this.tables.length) return;
      const { top, bottom: viewportBottom } = this.view.scrollDOM.getBoundingClientRect();
      // Measured first, then moved, so one table's move doesn't make the
      // next one's measuring lay the page out again.
      const moves = [...this.tables].flatMap((table) => {
        const head = table.tHead;
        if (!head) return [];
        const box = head.getBoundingClientRect();
        const draw = windows.get(table)?.measure(top, viewportBottom, this.view.scaleY);
        if (head.classList.contains("cm-head-empty")) return [{ table, head, draw, height: box.height, shift: 0 }];
        const bottom = table.getBoundingClientRect().bottom;
        // A pixel higher: the half of its top border a cell doesn't paint
        // goes out of view.
        return [{ table, head, draw, height: box.height, shift: Math.max(0, Math.min(top - box.top - 1, bottom - box.bottom)) }];
      });
      for (const { table, head, draw, height, shift } of moves) {
        draw?.();
        // A cell scrolled to (the one edited next) stops below the header
        // row, which may be held over where it would be.
        const margin = `${Math.ceil(height)}px`;
        if (table.style.getPropertyValue("--cm-table-head") !== margin) table.style.setProperty("--cm-table-head", margin);
        const transform = shift ? `translateY(${shift}px)` : "";
        // The cells move, not the row: WebKit won't lift a row group over
        // the rows' links (faded ones paint in layers of their own).
        for (const cell of head.querySelectorAll<HTMLElement>("th")) {
          if (cell.style.transform !== transform) cell.style.transform = transform;
        }
        head.classList.toggle("cm-stuck", shift > 0);
      }
    }
    destroy() {
      cancelAnimationFrame(this.#frame);
      this.view.scrollDOM.removeEventListener("scroll", this.schedule);
    }
  },
);

/** The rendered table whose source starts at `from`, if it's on screen. */
function wrapAt(view: EditorView, from: number): HTMLElement | null {
  for (const wrap of view.contentDOM.querySelectorAll<HTMLElement>(".cm-table-wrap")) {
    if (view.posAtDOM(wrap) === from) return wrap;
  }
  return null;
}

/** The cursor landing in a rendered table (arrowing down into it, say)
 *  edits the cell it landed in instead, as the table's text is hidden. */
const landing = (decorations: (state: EditorState) => DecorationSet) =>
  EditorView.updateListener.of((u) => {
    if (!u.selectionSet || u.docChanged || !u.view.hasFocus || !editable(u.view)) return;
    const { main } = u.state.selection;
    if (!main.empty) return;
    decorations(u.state).between(main.head, main.head, (from, _to, deco) => {
      const widget = deco.spec.widget;
      if (!(widget instanceof TableWidget)) return;
      const doc = u.state.doc;
      const raw = doc.lineAt(main.head);
      const line = tableLine(raw);
      const index = raw.number - doc.lineAt(from).number;
      // The delimiter line belongs to the first body row (or the header).
      const row = Math.min(index === 0 ? 0 : Math.max(1, index - 1), widget.rows - 1);
      const spans = cellSpans(line.text);
      const at = main.head - line.from;
      const found = spans.findIndex((s) => at <= s.end);
      const col = Math.min(found < 0 ? spans.length - 1 : found, widget.columns - 1);
      const span = index === 1 ? undefined : spans[col];
      const caret: Caret = span ? Math.max(0, Math.min(at, span.to) - span.from) : "start";
      const view = u.view;
      // After this update has been drawn.
      requestAnimationFrame(() => {
        const wrap = wrapAt(view, from);
        if (wrap) editCell(view, wrap, { row, col: Math.max(0, col) }, caret);
      });
      return false;
    });
  });

/** The rendered table starting (`edge` "from") or ending ("to") at `pos`. */
function tableAt(state: EditorState, decorations: (state: EditorState) => DecorationSet, pos: number, edge: "from" | "to") {
  let found: { from: number; widget: TableWidget } | null = null;
  decorations(state).between(pos, pos, (from, to, deco) => {
    if (deco.spec.widget instanceof TableWidget && (edge === "from" ? from : to) === pos) found = { from, widget: deco.spec.widget };
  });
  return found as { from: number; widget: TableWidget } | null;
}

/** ↑/↓ from the line next to a table go into it (CodeMirror would skip it):
 *  down into its header, up into its last row. */
const arrows = (decorations: (state: EditorState) => DecorationSet) =>
  Prec.high(
    keymap.of(
      ([1, -1] as const).map((dir) => ({
        key: dir > 0 ? "ArrowDown" : "ArrowUp",
        run: (view: EditorView) => {
          const { main } = view.state.selection;
          const doc = view.state.doc;
          if (!main.empty || !editable(view)) return false;
          const n = doc.lineAt(main.head).number + dir;
          if (n < 1 || n > doc.lines) return false;
          const line = doc.line(n);
          const table = tableAt(view.state, decorations, dir > 0 ? line.from : line.to, dir > 0 ? "from" : "to");
          const wrap = table && wrapAt(view, table.from);
          if (!table || !wrap) return false;
          editCell(view, wrap, { row: dir > 0 ? 0 : table.widget.rows - 1, col: 0 }, dir > 0 ? "start" : "end");
          return true;
        },
      })),
    ),
  );

/** Moving the cursor into a rendered table edits its cells. */
export const enterTables = (decorations: (state: EditorState) => DecorationSet) => [landing(decorations), arrows(decorations)];
