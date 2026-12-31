// Notebook cells in the editor: a run button on each runnable code block,
// its output in a block under the closing fence, and ⇧↵ to run the block at
// the cursor. Outputs live in the note's Notebook (shared by split views);
// each view keeps where every cell's block starts, mapped through edits.
import { isolateHistory } from "@codemirror/commands";
import { foldedRanges, syntaxTree } from "@codemirror/language";
import { type ChangeSpec, type EditorState, type Extension, Facet, MapMode, Prec, type Range, StateEffect, StateField, type Text, Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { diagramError } from "../diagram/render";
import type { AnsiPart } from "../ipc";
import { ICONS } from "../icons/icons";
import { drawLanguageIcon } from "../icons/languageIcon";
import { adoptScenes, sceneFails, sceneRendered, scenesRunning } from "../manim/render";
import { isNotebook } from "../paths";
import { errorLabel, fencedHtmlError, PLAIN_ERROR } from "../renderError";
import type { CodeAsk } from "../state/copilotHelpers";
import { isPlainText } from "../notebook/blockLanguages";
import { canonicalLanguage, fencedCell, isPython, notebookLanguage } from "../notebook/notebook";
import { type Cell, cellErrorText, cellOutputText, errorSummary, type Notebook } from "../state/notebooks.svelte";
import { OUTPUT_LIMIT } from "../notebook/run";
import { canCopyOutput, hasFailed, outputHead, trimmedPlain } from "../state/cellOutputView";
import { sentCode } from "../notebook/sliders";
import { failingLines } from "../notebook/traceback";
import { COPIED_MS, writeClipboard } from "../ui/copied.svelte";
import CellOutput from "../ui/CellOutput.svelte";
import { cellFences, cellHooks, type CellHooks, cellsShown, isNotebookState, registerCellRuntime } from "./cellsShown";
import { blockFromFence, type CodeBlock, codeBlocks, codeLineRange, drawnAcross, drawnAs, fenceAt, findSpanAt, holdsBlocks, isFenceClosed } from "./codeBlocks";
import { cellMagic } from "../notebook/cellMagic";
import { SHOWN } from "./codeGeometry";
import { isScrollable, setScrollable } from "./codeWindow";
import { appEdit, CELL_ADDED, CELL_DELETED, CODE_LINE_ADDED, LANGUAGE_CHANGED } from "./editOrigins";
import { type ErrorMark, errorRulerSource } from "./errorRuler";
import { fontPx, heightOf, measure, metrics, outputGuess, unmeasure } from "./heights";
import { breaksLines, changesFenceMarks, editedCode, editOutsideFences, editStaysInline, FENCE_MARK, hasFence, linesAround } from "./inlineEdit";
import { drawnBlocks, notePath } from "./livePreview";
import { sceneDrawn } from "./scenes";
import { mountIn, unmountIn } from "./mounted";
import { diagramFailed } from "./widgets";

/** 1-based position of the notebook cell starting at `from`, or undefined if
 *  not a notebook cell. */
export function cellNumberAt(state: EditorState, from: number): number | undefined {
  let n = 0;
  for (const b of codeBlocks(state)) {
    if (!cellFences(state, b) || !state.facet(cellHooks)?.runs(b.language)) continue;
    n++;
    if (b.from === from) return n;
  }
  return undefined;
}

function askAbout(view: EditorView, pos: number, ask?: CodeAsk) {
  const block = blockAt(view.state, pos);
  if (!block) return;
  const { doc } = view.state;
  const cell = cellAt(view.state, block.from);
  const cellNumber = cellNumberAt(view.state, block.from);
  view.state.facet(cellHooks)?.askCopilot?.(
    {
      from: doc.lineAt(block.from).number,
      to: doc.lineAt(block.to).number,
      language: block.languageAsWritten,
      code: block.code,
      output: cell ? cellOutputText(cell) : undefined,
      ...(ask && cell ? { error: cellErrorText(cell) } : {}),
      ...(cellNumber !== undefined ? { cell: cellNumber } : {}),
    },
    ask,
  );
}

/** The notebook's language, from its frontmatter or the first of `blocks` that `runs`. */
export const languageOfBlocks = (state: EditorState, blocks: readonly { language: string }[], runs: (language: string) => boolean) =>
  notebookLanguage(state.sliceDoc(0, 4000), runs, blocks);

export function blockAt(state: EditorState, pos: number): CodeBlock | null {
  return findSpanAt(codeBlocks(state), pos);
}

/** `blockAt` for many places in one state: the blocks are found once, not
 *  again for each place. */
function blocksAt(state: EditorState): (pos: number) => CodeBlock | null {
  const blocks = codeBlocks(state);
  return (pos) => findSpanAt(blocks, pos);
}

/** Places kept through edits while work awaits (a reactive run gathering
 *  its cells, a format), by whose they are: block starts. */
const keep = StateEffect.define<{ owner: object; at: readonly number[] | null }>();
const kept = StateField.define<Map<object, readonly number[]>>({
  create: () => new Map(),
  update(value, tr) {
    let next = value;
    if (tr.docChanged && value.size) next = new Map([...value].map(([owner, at]) => [owner, at.map((p) => tr.changes.mapPos(p, 1))]));
    for (const e of tr.effects) {
      if (!e.is(keep)) continue;
      if (next === value) next = new Map(value);
      if (e.value.at) next.set(e.value.owner, e.value.at);
      else next.delete(e.value.owner);
    }
    return next;
  },
});

/** Keep block starts `at` in `view` through the edits from now on, for work
 *  that awaits: `places()` is where they are now, `done()` lets them go. */
export function keepPlaces(view: EditorView, at: readonly number[]): { places(): readonly number[]; done(): void } {
  if (view.state.field(kept, false) === undefined) return { places: () => at, done: () => {} };
  const owner = {};
  view.dispatch({ effects: keep.of({ owner, at }) });
  return {
    places: () => view.state.field(kept).get(owner) ?? at,
    done: () => view.dispatch({ effects: keep.of({ owner, at: null }) }),
  };
}

const anchorStarts = new WeakMap<Map<number, number>, Map<number, number>>();

function startsOf(map: Map<number, number>): Map<number, number> {
  let byPos = anchorStarts.get(map);
  if (!byPos) {
    byPos = new Map<number, number>();
    for (const [id, pos] of map) byPos.set(pos, id);
    anchorStarts.set(map, byPos);
  }
  return byPos;
}

/** The id of the cell whose block starts at `from`, if it has one. */
export function cellIdAt(state: EditorState, from: number): number | undefined {
  const book = state.facet(cellHooks)?.notebook();
  if (!book) return undefined;
  const map = state.field(anchors);
  const id = startsOf(map).get(from);
  if (id === undefined) return undefined;
  if (book.cells[id]) return id;
  for (const [cid, at] of map) if (at === from && book.cells[cid]) return cid;
  return undefined;
}

export function cellIdsByStart(state: EditorState): Map<number, number> {
  const out = new Map<number, number>();
  const book = state.facet(cellHooks)?.notebook();
  if (!book) return out;
  for (const [id, pos] of state.field(anchors)) if (book.cells[id]) out.set(pos, id);
  return out;
}

export function cellAt(state: EditorState, from: number): Cell | undefined {
  const id = cellIdAt(state, from);
  return id === undefined ? undefined : state.facet(cellHooks)?.notebook().cells[id];
}

/** Take the store's anchors into `view` now (after runs made new cells). */
export function reseed(view: EditorView) {
  const hooks = view.state.facet(cellHooks);
  if (!hooks) return;
  holdScroll(view);
  view.dispatch({ effects: seed.of(hooks.notebook().anchors) });
}

const holding = new WeakSet<EditorView>();

// The top block can be an output that is about to disappear or resize.
function visibleLineTarget(view: EditorView) {
  const { top, bottom } = view.scrollDOM.getBoundingClientRect();
  if (bottom <= top || view.scrollDOM.scrollTop === 0) return null;
  for (const line of view.contentDOM.querySelectorAll(":scope > .cm-line")) {
    const rect = line.getBoundingClientRect();
    if (rect.top >= bottom) break;
    if (Math.round(rect.top) < Math.round(top) || !rect.height || !line.textContent?.trim()) continue;
    const pos = view.posAtDOM(line);
    const coords = view.coordsAtPos(pos);
    if (coords) return EditorView.scrollIntoView(pos, { y: "start", yMargin: coords.top - top });
  }
  return null;
}

/** Put the page back where it is now once this tick's redraws are done.
 *  CodeMirror keeps it through one change before it measures, but Run all
 *  is one per cell, and output added above the screen would push it down.
 *  Scrolled to the bottom, CodeMirror keeps the bottom where it is through a
 *  change instead: a run's cell added (or code formatted) at the end of a
 *  notebook pushed the page up. */
export function holdScroll(view: EditorView) {
  if (holding.has(view)) return;
  holding.add(view);
  const snapshot = visibleLineTarget(view) ?? view.scrollSnapshot();
  queueMicrotask(() => {
    holding.delete(view);
    view.dispatch({ effects: snapshot });
  });
}

/** Runs a notebook's cells reactively (reactiveRun.ts, given by the setup:
 *  it needs this module). */
export const reactiveRunner = Facet.define<(view: EditorView, targets: number[]) => void, ((view: EditorView, targets: number[]) => void) | null>({
  combine: (v) => v[0] ?? null,
});

/** Where each cell's block starts in this view: the store's, mapped through edits. */
const seed = StateEffect.define<Map<number, number>>();
/** Whether `tr` takes the store's anchors in (cells came or went). */
export const seeds = (tr: Transaction) => tr.effects.some((e) => e.is(seed));
/** The notebook's `version` when the cells were last placed in this state. */
const seededAt = StateField.define<number>({
  create: () => -1,
  update: (version, tr) => {
    if (!seeds(tr)) return version;
    return tr.state.facet(cellHooks)?.notebook().version ?? -1;
  },
});

/** A new editor's `state` with its cells placed against its parse as it is
 *  now (past the first 3,000 characters): its view needn't redraw them. */
export function seeded(state: EditorState): EditorState {
  const book = state.facet(cellHooks)?.notebook();
  return book ? state.update({ effects: seed.of(book.anchors) }).state : state;
}
const anchors = StateField.define<Map<number, number>>({
  // The store's anchors may predate edits made while no view showed the note.
  // Defer full-document reattachment until the syntax tree reaches EOF so
  // opening a large notebook never blocks EditorState.create.
  create: (state) => settle(state, new Map(state.facet(cellHooks)?.notebook().anchors), false),
  update(value, tr) {
    let next = value;
    if (tr.docChanged && (value.size || undone(tr))) next = mapAnchors(value, tr);
    const full = syntaxTree(tr.state).length >= tr.state.doc.length;
    for (const e of tr.effects) if (e.is(seed)) next = settle(tr.state, new Map(e.value), full);
    return next;
  },
});

function sameAnchors(a: Map<number, number>, b: Map<number, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, pos] of a) if (b.get(id) !== pos) return false;
  return true;
}

/** Whether a code block starts at `pos` (as far as the document is parsed). */
function blockStartsAt(state: EditorState, pos: number): boolean {
  // Past the end: saved outputs of a longer notebook that was there before.
  if (pos > state.doc.length) return false;
  const tree = syntaxTree(state);
  if (pos >= tree.length) return true; // not parsed yet: leave it be
  return fenceAt(state, pos, 1)?.from === pos;
}

function mapAnchors(value: Map<number, number>, tr: Transaction): Map<number, number> {
  const next = new Map<number, number>();
  const lost: number[] | null = tr.annotation(appEdit) ? [] : null;
  for (const [id, pos] of value) {
    // TrackAfter: a block whose first character was deleted loses its anchor.
    const mapped = tr.changes.mapPos(pos, 1, MapMode.TrackAfter);
    if (mapped === null) lost?.push(id);
    else {
      next.set(id, mapped);
      if (lost && !blockStartsAt(tr.state, mapped)) lost.push(id);
    }
  }
  // An app-made edit is one change that can span a block it didn't touch.
  // A block the user deleted stays deleted, even if another has its code.
  if (lost) return reattach(tr.state, next, lost);
  // Unless undone: its cell, still in the store with no block, goes back on it.
  if (undone(tr)) {
    const cells = tr.state.facet(cellHooks)?.notebook().cells ?? {};
    return reattach(tr.state, next, Object.values(cells).filter((c) => !next.has(c.id) && !value.has(c.id)).map((c) => c.id));
  }
  return next;
}

const undone = (tr: Transaction) => tr.isUserEvent("undo") || tr.isUserEvent("redo");

/** Tell the store where `tr`, made to a state no view shows (an editor
 *  catching up with its note), moved the cells' blocks, as a view's sync
 *  would; else a view opened on it re-seeds the old places. A cell the store
 *  has moved meanwhile (another view) is left as the store has it. */
export function syncAnchors(tr: Transaction) {
  const hooks = tr.state.facet(cellHooks);
  const [before, after] = [tr.startState.field(anchors, false), tr.state.field(anchors, false)];
  if (!hooks || !before || !after || before === after) return;
  const book = hooks.notebook();
  const next = new Map(book.anchors);
  for (const [id, pos] of before) {
    if (next.get(id) !== pos) continue;
    const moved = after.get(id);
    if (moved === undefined) next.delete(id);
    else next.set(id, moved);
  }
  book.anchors = next;
}

registerCellRuntime(seeded, syncAnchors);

/** Anchors from the store, with any that no longer start a block found
 *  again, and outputs from an earlier session on a block with other code.
 *  A cell whose block holds other code than when the note was last shown
 *  (`Notebook.seen`: the file changed meanwhile) is found again by it, or
 *  goes. */
function settle(state: EditorState, value: Map<number, number>, allowFullParse = true): Map<number, number> {
  const book = state.facet(cellHooks)?.notebook();
  const tree = syntaxTree(state);
  const full = tree.length >= state.doc.length;
  // Past what is parsed, a block can't be told apart yet: left for later.
  const parsed = (pos: number) => pos < tree.length;
  if (!allowFullParse && !full) {
    // Keep anchors valid on open without forcing a synchronous full-doc parse
    // or dropping restored cells before the background parser reaches EOF.
    for (const [id, pos] of value) if (pos > state.doc.length) value.delete(id);
    return value;
  }
  const seen = new Map<number, string>();
  for (const [id, pos] of value) {
    const code = book?.seen.get(id);
    if (code === undefined || !parsed(pos)) continue;
    seen.set(id, code);
    book!.seen.delete(id);
  }
  /** Those whose place the store takes in. */
  const placed = new Set(seen.keys());
  if (full) for (const [id, pos] of value) if (book?.cells[id]?.restored && parsed(pos)) placed.add(id);
  let at: ((pos: number) => CodeBlock | null) | undefined;
  const codeAt = (pos: number) => (at ??= blocksAt(state))(pos)?.code;
  const moved = (id: number, pos: number) => {
    const cell = book?.cells[id];
    if (seen.has(id)) return codeAt(pos) !== seen.get(id);
    return !!cell?.restored && parsed(pos) && codeAt(pos) !== cell.code;
  };
  const lost = [...value].filter(([id, pos]) => !blockStartsAt(state, pos) || moved(id, pos)).map(([id]) => id);
  // Their old places are another cell's block now: not theirs to keep.
  for (const id of lost) if (seen.has(id)) value.delete(id);
  const next = lost.length ? reattach(state, value, lost, seen) : value;
  // The store takes those in now, or the next seed puts them back.
  for (const id of placed) {
    const pos = next.get(id);
    if (pos === undefined) book!.anchors.delete(id);
    else book!.anchors.set(id, pos);
  }
  // One left past the end would break every edit (mapping it throws).
  for (const [id, pos] of next) if (pos > state.doc.length) next.delete(id);
  // Placed once: from now on it follows edits as any cell does.
  for (const [id, pos] of next) if (book?.cells[id]?.restored && parsed(pos)) book.cells[id].restored = false;
  return next;
}

/** Find each lost cell's block again by the code it last ran (or, in
 *  `seen`, last showed), when exactly one block without a cell has it. */
function reattach(state: EditorState, next: Map<number, number>, lost: number[], seen = new Map<number, string>()): Map<number, number> {
  const book = state.facet(cellHooks)?.notebook();
  if (!book || lost.length === 0) return next;
  const blocks = codeBlocks(state);
  const byCode = new Map<string, number[]>();
  for (const b of blocks) {
    const c = b.code;
    if (!c.trim()) continue;
    let list = byCode.get(c);
    if (!list) {
      list = [];
      byCode.set(c, list);
    }
    list.push(b.from);
  }
  const taken = new Set<number>(next.values());
  for (const id of lost) {
    const own = next.get(id);
    const code = seen.get(id) ?? book.cells[id]?.code;
    const candidates = code?.trim() ? byCode.get(code) : undefined;
    let match: number | null = null;
    let count = 0;
    if (candidates) {
      for (const pos of candidates) {
        if (pos !== own && taken.has(pos)) continue;
        match = pos;
        if (++count > 1) break;
      }
    }
    if (count === 1 && match !== null) {
      if (own !== undefined) taken.delete(own);
      next.set(id, match);
      taken.add(match);
    } else if (book.cells[id]?.restored) {
      if (own !== undefined) taken.delete(own);
      next.delete(id);
    }
  }
  return next;
}

/** Write code to the clipboard; rejects where there is none (a test, or a
 *  webview that won't give one). */
async function copyCode(code: string): Promise<void> {
  if (!navigator.clipboard) throw new Error("no clipboard");
  // The block's trailing newline is its layout's, not part of the code.
  await navigator.clipboard.writeText(code.replace(/\n$/, ""));
}

/** The span of a block with the blank line before it and its line's end. */
export function blockSpan(doc: Text, block: CodeBlock): { from: number; to: number } {
  const [open, close] = [doc.lineAt(block.from), doc.lineAt(block.to)];
  const before = open.number > 1 ? doc.line(open.number - 1) : null;
  return { from: before && !before.text.trim() ? before.from : open.from, to: Math.min(close.to + 1, doc.length) };
}

/** Delete the code block at `pos`, fences and all, with the blank line
 *  before it (⌘Z puts it back). A notebook keeps one cell: its last is
 *  emptied instead. */
function deleteBlockAt(view: EditorView, pos: number): boolean {
  const { state } = view;
  const block = blockAt(state, pos);
  if (!block || state.readOnly) return false;
  const fences = cellFences(state, block);
  if (fences && codeBlocks(state).filter((b) => cellFences(state, b)).length === 1) {
    const { open, close } = fences;
    if (close.number > open.number + 1) view.dispatch({ changes: { from: open.to + 1, to: close.from - 1 }, selection: { anchor: open.to + 1 }, userEvent: CELL_DELETED });
    return true;
  }
  const { from, to } = blockSpan(state.doc, block);
  view.dispatch({ changes: { from, to }, selection: { anchor: Math.min(from, state.doc.length - (to - from)) }, userEvent: CELL_DELETED });
  return true;
}

/** Give the code block at `pos` the language `fence`: the first word of its
 *  opening fence (a chunk's `{r}` loses its braces as text, which has none).
 *  Its output goes: it was the old language's. */
export function setBlockLanguage(view: EditorView, pos: number, fence: string): boolean {
  const { state } = view;
  const block = blockAt(state, pos);
  if (!block || state.readOnly) return false;
  if (isPlainText(fence) ? isPlainText(block.language) : canonicalLanguage(block.language) === canonicalLanguage(fence)) return true;
  const line = state.doc.lineAt(block.from);
  const [, marks, info] = /^([`~]+[ \t]*)(.*)$/.exec(state.sliceDoc(block.from, line.to))!;
  const at = block.from + marks.length;
  const chunk = info.startsWith("{");
  const from = chunk && !isPlainText(fence) ? at + info.indexOf(block.languageAsWritten) : at;
  const to = chunk && isPlainText(fence) ? line.to : from + block.languageAsWritten.length;
  const id = cellIdAt(state, block.from);
  view.dispatch({ changes: { from, to, insert: fence }, userEvent: LANGUAGE_CHANGED, annotations: isolateHistory.of("full") });
  if (id !== undefined) {
    holdScroll(view);
    view.state.facet(cellHooks)?.clear(id);
  }
  return true;
}

/** Ask for another language for the code block at `pos`; false if there is
 *  none. The block is followed through edits made meanwhile. */
export function askLanguage(view: EditorView, pos: number): boolean {
  const block = blockAt(view.state, pos);
  const hooks = view.state.facet(cellHooks);
  if (!block || !hooks?.chooseLanguage || view.state.readOnly) return false;
  const { places, done } = keepPlaces(view, [block.from]);
  hooks.chooseLanguage({ choose: (fence) => void setBlockLanguage(view, places()[0], fence), done });
  return true;
}

const iconMarkup = (name: keyof typeof ICONS) =>
  `<svg class="icon" data-icon="${name}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

/** Whether a long block scrolls inside itself; a short one has no button for it. */
type ScrollButton = "on" | "off" | null;
function scrollButton(state: EditorState, block: CodeBlock): ScrollButton {
  if (block.to - block.from <= SHOWN) return null;
  const [first, last] = codeLineRange(state.doc, block);
  if (last - first + 1 <= SHOWN) return null;
  return isScrollable(state, block.from) ? "on" : "off";
}

const buttonTemplates = new Map<number, HTMLSpanElement>();
function buttonTemplate(runnable: boolean, busy: boolean, scroll: ScrollButton): HTMLSpanElement {
  const key = (runnable ? 1 : 0) | (busy ? 4 : 0) | (scroll === "on" ? 8 : scroll === "off" ? 16 : 0);
  let tpl = buttonTemplates.get(key);
  if (!tpl) {
    tpl = document.createElement("span");
    tpl.className = "cm-cell-button";
    let html = "";
    html += '<button class="cell-language" data-act="language" aria-label="Change language"></button>';
    html += `<button class="cell-copy" data-act="copy" aria-label="Copy code">${iconMarkup("copy")}</button>`;
    html += `<button class="cell-ask" data-act="ask" aria-label="Send to Copilot">${iconMarkup("sparkles")}</button>`;
    html += `<button class="cell-delete" data-act="delete" aria-label="Delete code block">${iconMarkup("trash")}</button>`;
    if (scroll) {
      const label = scroll === "on" ? "Show all code" : "Make scrollable";
      html += `<button class="cell-scroll" data-act="scroll" aria-label="${label}">${iconMarkup(scroll === "on" ? "unfold-vertical" : "fold-vertical")}</button>`;
    }
    if (runnable) {
      html += `<button class="cell-run${busy ? " busy" : ""}" data-act="run" aria-label="${busy ? "Stop cell" : "Run cell"}">${iconMarkup(busy ? "square" : "play")}</button>`;
    }
    tpl.innerHTML = html;
    buttonTemplates.set(key, tpl);
  }
  return tpl;
}

const widgetCleanups = new WeakMap<HTMLElement, () => void>();
const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

async function copyWithTick(btn: HTMLButtonElement, write: () => unknown, idleLabel: string) {
  try {
    await write();
  } catch {
    return;
  }
  btn.classList.add("copied");
  btn.setAttribute("aria-label", "Copied");
  btn.innerHTML = iconMarkup("check");
  const prev = copyTimers.get(btn);
  if (prev !== undefined) clearTimeout(prev);
  copyTimers.set(
    btn,
    setTimeout(() => {
      copyTimers.delete(btn);
      btn.classList.remove("copied");
      btn.setAttribute("aria-label", idleLabel);
      btn.innerHTML = iconMarkup("copy");
    }, COPIED_MS),
  );
}

class ButtonWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly runnable: boolean,
    readonly id: number | undefined,
    /** A ```mermaid diagram (or ```manim scene, ```svg image) that can't be drawn: why, said beside Copy. */
    readonly error: string | null,
    readonly scroll: ScrollButton,
    /** A notebook cell's: a block of no height over its code, so no line of
     *  code holds it (on an empty line the caret would take its height). */
    readonly block = false,
  ) {
    super();
  }
  eq(other: ButtonWidget) {
    return other.language === this.language && other.id === this.id && other.runnable === this.runnable && other.error === this.error && other.scroll === this.scroll && other.block === this.block;
  }
  /** Before it's drawn: the row its buttons sit on and the gap under it
   *  (`--code-bar-gap`). Counted as less, the cells above a notebook's place
   *  would come up short, and its scroll drift as they're drawn. */
  get estimatedHeight() {
    return metrics.lineHeight + fontPx() / 2;
  }
  toDOM(view: EditorView) {
    // The controls hang at the line's right edge, but the widget is placed at
    // the block's very first position: an empty wrapper there, with the
    // controls positioned inside it. A caret at the start of the fence line is
    // then drawn at the line's start, not at the positioned widget's box.
    const wrapper = document.createElement(this.block ? "div" : "span");
    wrapper.className = this.block ? "cm-cell-host cm-cell-host-block" : "cm-cell-host";
    const id = this.id;
    const hooks = () => view.state.facet(cellHooks);
    const isBusy = () => {
      if (id === undefined) return false;
      const status = hooks()?.notebook().cells[id]?.status;
      return status === "running" || status === "queued";
    };
    let busy = isBusy();
    const bar = buttonTemplate(this.runnable, busy, this.scroll).cloneNode(true) as HTMLSpanElement;
    if (this.error) bar.prepend(errorLabel(this.error));
    drawLanguageIcon(bar.querySelector<HTMLElement>(".cell-language")!, this.language);
    wrapper.appendChild(bar);

    wrapper.addEventListener("mousedown", (e) => {
      if ((e.target as Element | null)?.closest("button")) e.preventDefault();
    });
    wrapper.addEventListener("click", (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
      if (!btn) return;
      switch (btn.dataset.act) {
        case "run":
          if (isBusy()) {
            if (id !== undefined) hooks()?.stop(id);
            view.contentDOM.blur();
          } else {
            const doc = view.state.doc;
            runCellAt(view, view.posAtDOM(wrapper), false);
            if (view.state.doc === doc) view.contentDOM.blur();
            else view.focus();
          }
          break;
        case "scroll": {
          const block = blockAt(view.state, view.posAtDOM(wrapper));
          if (block) view.dispatch({ effects: setScrollable.of({ from: block.from, on: this.scroll === "off" }) });
          break;
        }
        case "copy": {
          const block = blockAt(view.state, view.posAtDOM(wrapper));
          if (block) void copyWithTick(btn, () => copyCode(block.code), "Copy code");
          break;
        }
        case "language":
          askLanguage(view, view.posAtDOM(wrapper));
          break;
        case "ask":
          askAbout(view, view.posAtDOM(wrapper));
          break;
        case "delete":
          deleteBlockAt(view, view.posAtDOM(wrapper));
          view.contentDOM.blur();
          break;
      }
    });

    if (id !== undefined && this.runnable) {
      const book = hooks()?.notebook();
      const runBtn = bar.querySelector<HTMLButtonElement>(".cell-run");
      if (book && runBtn) {
        const unlisten = book.listenCell(id, () => {
          const next = isBusy();
          if (next === busy) return;
          busy = next;
          runBtn.classList.toggle("busy", busy);
          runBtn.setAttribute("aria-label", busy ? "Stop cell" : "Run cell");
          runBtn.innerHTML = iconMarkup(busy ? "square" : "play");
        });
        widgetCleanups.set(wrapper, unlisten);
      }
    }
    return wrapper;
  }
  destroy(dom: HTMLElement) {
    widgetCleanups.get(dom)?.();
    widgetCleanups.delete(dom);
  }
  ignoreEvent() {
    return true;
  }
}

function isStaticOutput(cell: Cell): boolean {
  if (cell.status === "running" || cell.status === "queued" || cell.asking || cell.installing?.length) return false;
  for (const o of cell.outputs) {
    if (o.type !== "stream" && o.type !== "value" && o.type !== "note" && o.type !== "truncated") return false;
  }
  return true;
}

function appendAnsiParts(parent: HTMLElement, parts: readonly AnsiPart[]) {
  for (const p of parts) {
    if (p.cls) {
      const span = document.createElement("span");
      span.className = p.cls;
      span.textContent = p.text;
      parent.appendChild(span);
    } else if (p.text) {
      parent.appendChild(document.createTextNode(p.text));
    }
  }
}

function renderStaticOutput(
  host: HTMLElement,
  cell: Cell,
  view: EditorView,
  id: number,
  hooks: () => CellHooks | null,
) {
  const box = document.createElement("div");
  box.className = "cell-output";
  box.dataset.status = cell.status;

  const head = document.createElement("div");
  head.className = "head";
  const status = document.createElement("span");
  const { text, time, tone } = outputHead(cell, 0);
  status.className = tone === "plain" ? "status" : `status ${tone}`;
  status.textContent = text;
  // One run of text, so the dot has a space either side (as CellOutput.svelte).
  const ran = document.createElement("span");
  ran.className = "ran";
  ran.appendChild(status);
  head.appendChild(ran);

  if (time) {
    const took = document.createElement("span");
    took.className = "time";
    took.textContent = `· ${time}`;
    ran.append(" ", took);
  }
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  head.appendChild(spacer);

  const button = (act: string, label: string, icon: Parameters<typeof iconMarkup>[0]) => {
    const b = document.createElement("button");
    b.className = "icon-button";
    b.dataset.act = act;
    b.setAttribute("aria-label", label);
    b.innerHTML = iconMarkup(icon);
    head.appendChild(b);
  };
  if (hooks()?.askCopilot) {
    const failed = hasFailed(cell);
    if (failed) button("explain", "Explain error", "help");
    button("fix", failed ? "Fix with Copilot" : "Ask Copilot", "sparkles");
  }
  if (canCopyOutput(cell)) button("copy", "Copy output", "copy");
  button("clear", "Clear output", "x");
  box.appendChild(head);

  if (cell.error || cell.outputs.length) {
    const body = document.createElement("div");
    body.className = "body";
    if (cell.error) {
      const p = document.createElement("p");
      p.className = "note error-note";
      p.textContent = cell.error;
      body.appendChild(p);
    }
    for (let i = 0; i < cell.outputs.length; i++) {
      const o = cell.outputs[i];
      if (o.type === "stream") {
        const sv = cell.stream(i);
        if (sv.pages.length || sv.tail.length) {
          const pre = document.createElement("pre");
          if (o.stderr) pre.className = "stderr";
          for (const page of sv.pages) {
            const block = document.createElement("span");
            block.className = "output-page";
            appendAnsiParts(block, page);
            pre.appendChild(block);
          }
          appendAnsiParts(pre, sv.tail);
          body.appendChild(pre);
        }
      } else if (o.type === "value") {
        const pre = document.createElement("pre");
        pre.className = "value";
        appendAnsiParts(pre, o.parts ?? trimmedPlain(o.text));
        body.appendChild(pre);
      } else if (o.type === "note") {
        const p = document.createElement("p");
        p.className = "note";
        p.textContent = o.text;
        body.appendChild(p);
      } else if (o.type === "truncated") {
        const p = document.createElement("p");
        p.className = "note";
        p.textContent = `Output past ${OUTPUT_LIMIT} was dropped.`;
        body.appendChild(p);
      }
    }
    box.appendChild(body);
  }

  host.addEventListener("click", (e) => {
    const btn = (e.target as Element | null)?.closest<HTMLButtonElement>("button[data-act]");
    if (!btn) return;
    switch (btn.dataset.act) {
      case "copy":
        void copyWithTick(btn, () => writeClipboard(cellOutputText(cell)), "Copy output");
        break;
      case "clear":
        hooks()?.clear(id);
        break;
      case "fix":
      case "explain": {
        const from = view.state.field(anchors).get(id);
        if (from !== undefined) askAbout(view, from, hasFailed(cell) ? btn.dataset.act as CodeAsk : undefined);
        break;
      }
    }
  });

  host.appendChild(box);
}

/** The run each notebook's cell output was last drawn for, by cell id. */
const drawnRuns = new WeakMap<Notebook, Map<number, Cell>>();

class OutputWidget extends WidgetType {
  // A run again replaces the Cell, so the widget (and its DOM) is per Cell;
  // streaming output updates the mounted component in place.
  constructor(
    readonly cell: Cell,
    readonly book: Notebook | null = null,
  ) {
    super();
  }
  eq(other: OutputWidget) {
    return other.cell === this.cell;
  }
  /** While a run again waits or runs, the height the last run's output was
   *  drawn at (else -1): its box keeps it rather than shrinking to its head
   *  and growing back, which moved the page when scrolled to the bottom. */
  get held() {
    const last = this.book && drawnRuns.get(this.book)?.get(this.cell.id);
    const going = this.cell.status === "queued" || this.cell.status === "running";
    return last && last !== this.cell && going ? heightOf(last) : -1;
  }
  /** The height this run's output was drawn at, once drawn (heights.ts). */
  get estimatedHeight() {
    return heightOf(this.cell, () => {
      const h = this.held;
      return h > 0 ? h : outputGuess(this.cell);
    });
  }
  toDOM(view: EditorView) {
    const hold = this.held;
    if (this.book) {
      let drawn = drawnRuns.get(this.book);
      if (!drawn) drawnRuns.set(this.book, (drawn = new Map()));
      drawn.set(this.cell.id, this.cell);
    }
    const host = document.createElement("div");
    host.className = "cm-cell-output";
    const id = this.cell.id;
    const hooks = () => view.state.facet(cellHooks);
    if (isStaticOutput(this.cell)) {
      renderStaticOutput(host, this.cell, view, id, hooks);
      measure(host, this.cell);
      return host;
    }
    const props = {
      cell: this.cell,
      hold: Math.max(0, hold),
      onClear: () => hooks()?.clear(id),
      onStop: () => hooks()?.stop(id),
      onAnswer: (value: string) => {
        if (hooks()?.answer?.(id, value)) runAgain(view, id);
      },
      mediaUrl: (path: string) => hooks()?.mediaUrl(path) ?? "",
      onLink: (href: string) => hooks()?.openLink?.(href),
      onLine: (line: number) => {
        const from = view.state.field(anchors).get(id);
        if (from !== undefined) goToLine(view, from, line);
      },
      onAsk: hooks()?.askCopilot
        ? (ask?: CodeAsk) => {
            const from = view.state.field(anchors).get(id);
            if (from !== undefined) askAbout(view, from, ask);
          }
        : undefined,
    };
    mountIn(host, CellOutput, props);
    measure(host, this.cell);
    return host;
  }
  destroy(dom: HTMLElement) {
    unmountIn(dom);
    unmeasure(dom);
  }
  ignoreEvent() {
    return true;
  }
}

/** Put the caret on `line` (1-based) of the code of the block starting at `from`. */
function goToLine(view: EditorView, from: number, line: number) {
  const first = view.state.doc.lineAt(from).number + 1;
  const target = view.state.doc.line(Math.min(view.state.doc.lines, first + line - 1));
  view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
  view.focus();
}

const firstLine = Decoration.line({ class: "cm-cell-first" });
/** A line one of a cell's errors was raised from: its number in the gutter tinted. */
const errorLine = Decoration.line({ class: "cm-cell-error-line" });
/** The block's last line, when its output hangs under it: they join. */
const outputBelow = Decoration.line({ class: "cm-cell-has-output" });

/** Whether a fold covers a whole block. */
function foldedOver(folds: ReturnType<typeof foldedRanges>, block: CodeBlock): boolean {
  if (folds.size === 0) return false;
  let hidden = false;
  folds.between(block.from, block.to, (from, to) => {
    if (from <= block.from && block.to <= to) hidden = true;
  });
  return hidden;
}

function decorations(state: EditorState): DecorationSet {
  const hooks = state.facet(cellHooks);
  if (!hooks || !state.facet(cellsShown)) return Decoration.none;
  const book = hooks.notebook();
  const byStart = cellIdsByStart(state);
  const folds = foldedRanges(state);
  const note = notePath(state);
  const out: Range<Decoration>[] = [];
  for (const block of codeBlocks(state, syntaxTree(state))) {
    const runnable = hooks.runs(block.language);
    const cellId = byStart.get(block.from);
    const id = runnable || (cellId !== undefined && book.cells[cellId]?.restored) ? cellId : undefined;
    const fences = cellFences(state, block);
    if (fences) {
      // Its controls over its first line of code; its output under its last,
      // joined to it as a note's is (past the hidden closing fence).
      out.push(Decoration.widget({ widget: new ButtonWidget(block.language, runnable, id, null, scrollButton(state, block), true), block: true, side: -1 }).range(block.from));
      if (id !== undefined && !foldedOver(folds, block)) {
        out.push(outputBelow.range(state.doc.line(fences.close.number - 1).from));
        out.push(Decoration.widget({ widget: new OutputWidget(book.cells[id], book), block: true, side: 1 }).range(block.to));
      }
      continue;
    }
    out.push(firstLine.range(block.from));
    const lastLine = state.doc.lineAt(block.to);
    const drawnLanguage = drawnAs(block.language, () => block.code, note);
    const error = (block.closed && drawErrors[drawnLanguage]?.(block.code, note)) || null;
    out.push(Decoration.widget({ widget: new ButtonWidget(block.language, runnable, id, error, scrollButton(state, block)), side: 1 }).range(block.from));
    // A note's scene showing its videos in place: a run that worked leaves no
    // output under it (one that failed shows manim's traceback; one the
    // block doesn't show, under the cursor or not drawn, shows its videos).
    const shown = id !== undefined && !(drawnLanguage === "manim" && book.cells[id].status === "ok" && showsScene(state, block, note));
    // A folded heading hides the block; take its output with it. The output
    // hangs at the block's last position, just past the fold's end, where
    // CodeMirror would leave it standing on its own.
    if (shown && !foldedOver(folds, block)) {
      out.push(outputBelow.range(lastLine.from));
      out.push(Decoration.widget({ widget: new OutputWidget(book.cells[id], book), block: true, side: 1 }).range(block.to));
    }
  }
  return Decoration.set(out, true);
}

/** The blocks drawn in place of their code, each with why it can't be
 *  (in `note`), which its buttons then say; null if it can. */
const drawErrors: Record<string, (code: string, note: string) => string | null> = {
  mermaid: (code) => diagramError(code),
  // Its output has manim's traceback.
  manim: (code, note) => (sceneFails(note, code) ? PLAIN_ERROR : null),
  svg: (code, note) => (isNotebook(note) ? null : fencedHtmlError("svg", code.trim())),
  html: (code, note) => (isNotebook(note) ? null : fencedHtmlError("html", code.trim())),
};

/** Whether a note's scene block shows its rendered videos in place of its code. */
function showsScene(state: EditorState, block: CodeBlock, note: string): boolean {
  return sceneRendered(note, block.code) && !!drawnBlocks(state)?.some((b) => b.from <= block.from && block.from < b.to);
}

const sameSpans = (a: readonly { from: number; to: number }[] | null, b: readonly { from: number; to: number }[] | null) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((s, i) => s.from === b[i].from && s.to === b[i].to));

/** An edit in a block drawn in place of its code: whether it can be drawn may
 *  change. A note's Python counts only while it is (or was) a manim scene. */
function inDrawnBlock(tr: Transaction): boolean {
  const note = notePath(tr.state);
  const drawn = (language: string | null) => !!language && Object.hasOwn(drawErrors, language);
  return drawnAcross(tr, note, (before, after) => drawn(before) || drawn(after));
}

/** Whether `tr` only edits inside the code lines of fenced blocks
 *  without changing fences, fold state, or the last code line of a cell that
 *  has output (which carries `outputBelow`), so cell decorations can map. */
function editInsideCell(tr: Transaction): boolean {
  if (!tr.docChanged || tr.reconfigured || foldedRanges(tr.state) !== foldedRanges(tr.startState)) return false;
  const doc = tr.startState.doc;
  let safe = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    const edited = editedCode(tr, fromA, toA, fromB, toB);
    // Grown long enough to be made scrollable, or no longer.
    if (!edited || edited.lines > SHOWN !== edited.linesNow > SHOWN) {
      safe = false;
      return;
    }
    const { block } = edited;
    if (cellIdAt(tr.startState, block.from) !== undefined) {
      const lastCodeLine = doc.line(doc.lineAt(block.to).number - 1);
      if (toA >= lastCodeLine.from && (tr.startState.doc.lineAt(fromA).number !== tr.startState.doc.lineAt(toA).number || tr.state.sliceDoc(fromB, toB).includes("\n"))) {
        safe = false;
        return;
      }
    }
  });
  return safe;
}

const cellDecorations = StateField.define<DecorationSet>({
  create: decorations,
  // Typing or pressing Enter in prose outside fenced blocks or strictly inside
  // a cell's code lines moves the cells rather than rebuilding them; a line
  // break on the last code line of a cell with output moves `outputBelow`.
  // A scene drawn or put back as code shows or hides its run's output.
  update: (deco, tr) =>
    tr.effects.some((e) => e.is(seed) || e.is(diagramFailed) || e.is(sceneDrawn) || e.is(setScrollable))
      ? decorations(tr.state)
      : ((!breaksLines(tr) && editStaysInline(tr)) || (!tr.reconfigured && (editOutsideFences(tr) || editInsideCell(tr)))) && !inDrawnBlock(tr)
        ? deco.map(tr.changes)
        : tr.docChanged || tr.reconfigured || syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
            foldedRanges(tr.state) !== foldedRanges(tr.startState) || !sameSpans(drawnBlocks(tr.state), drawnBlocks(tr.startState))
          ? decorations(tr.state)
          : deco,
  provide: (f) => EditorView.decorations.from(f),
});

/** The marked failing lines, and the span of the block each belongs to (the
 *  edits that clear it). */
type ErrorMarks = { deco: DecorationSet; blocks: { from: number; to: number; marks: number[] }[] };
const noMarks: ErrorMarks = { deco: Decoration.none, blocks: [] };

/** The starts of the lines of `block` that `cell`'s errors were raised from, in order. */
function failingLinePositions(state: EditorState, block: CodeBlock, cell: Cell): number[] {
  const tracebacks = cell.outputs.flatMap((o) => (o.type === "error" ? [o.traceback] : []));
  if (!tracebacks.length) return [];
  const fence = state.doc.lineAt(block.from).number;
  return failingLines(tracebacks, cell.count, block.code)
    .filter((line) => fence + line <= state.doc.lines)
    .map((line) => state.doc.line(fence + line).from);
}

/** The failing lines of each block whose cell's last run raised an error, as
 *  its tracebacks name them. They're marked only while the block's code is
 *  what ran; an edit clears it, and a run again replaces the cell. */
function errorLines(state: EditorState): ErrorMarks {
  const hooks = state.facet(cellHooks);
  if (!hooks || !state.facet(cellsShown)) return noMarks;
  const book = hooks.notebook();
  if (!hasLiveErrorCell(book)) return noMarks;
  const byStart = cellIdsByStart(state);
  const out: Range<Decoration>[] = [];
  const blocks: ErrorMarks["blocks"] = [];
  for (const block of codeBlocks(state, syntaxTree(state))) {
    const id = byStart.get(block.from);
    const cell = id === undefined ? undefined : book.cells[id];
    if (!cell || cell.status !== "error" || cell.restored || cell.code !== block.code) continue;
    const marks = failingLinePositions(state, block, cell);
    if (!marks.length) continue;
    for (const mark of marks) out.push(errorLine.range(mark));
    blocks.push({ from: block.from, to: block.to, marks });
  }
  return { deco: Decoration.set(out, true), blocks };
}

/** An edit moves the marks with the text, and clears those of blocks it touched. */
function editMarks(marks: ErrorMarks, tr: Transaction): ErrorMarks {
  if (!marks.blocks.length) return marks;
  const touched = new Set<number>();
  tr.changes.iterChangedRanges((fromA, toA) => {
    marks.blocks.forEach((b, i) => {
      if (fromA <= b.to && toA >= b.from) touched.add(i);
    });
  });
  const at = (pos: number, assoc: -1 | 1) => tr.changes.mapPos(pos, assoc);
  const blocks = marks.blocks.filter((_, i) => !touched.has(i)).map((b) => ({ from: at(b.from, 1), to: at(b.to, -1), marks: b.marks.map((m) => at(m, 1)) }));
  return { deco: Decoration.set(blocks.flatMap((b) => b.marks.map((m) => errorLine.range(m)))), blocks };
}

/** Error marks for the scrollbar overview ruler: one per failing cell, at its
 *  first failing line when unchanged since the run, else the start of its code. */
function cellErrorMarks(state: EditorState): ErrorMark[] {
  const hooks = state.facet(cellHooks);
  if (!hooks || !state.facet(cellsShown)) return [];
  const book = hooks.notebook();
  if (!hasErrorCell(book)) return [];
  const byStart = cellIdsByStart(state);
  const lineMarks = state.field(errorLineMarks, false);
  const markByFrom = new Map(lineMarks?.blocks.map((b) => [b.from, b.marks[0]]) ?? []);
  const out: ErrorMark[] = [];
  for (const block of codeBlocks(state, syntaxTree(state))) {
    const id = byStart.get(block.from);
    const cell = id === undefined ? undefined : book.cells[id];
    if (!cell || cell.status !== "error") continue;
    let pos = markByFrom.get(block.from);
    if (pos === undefined && cell.code === block.code) {
      pos = failingLinePositions(state, block, cell)[0];
    }
    if (pos === undefined) {
      const firstCodeLine = Math.min(state.doc.lineAt(block.from).number + 1, state.doc.lines);
      pos = state.doc.line(firstCodeLine).from;
    }
    const errOut = cell.outputs.find((o) => o.type === "error");
    const rawSummary =
      errOut?.type === "error" && (errOut.name || errOut.message)
        ? errorSummary(errOut)
        : cell.error || (cellErrorText(cell).split("\n").map((s) => s.trim()).find(Boolean) ?? "Cell error");
    const summary = rawSummary.split("\n").map((s) => s.trim()).find(Boolean) ?? "Cell error";
    const clipped = summary.length > 100 ? `${summary.slice(0, 99)}…` : summary;
    out.push({ pos, message: clipped });
  }
  return out;
}

function hasLiveErrorCell(book: Notebook): boolean {
  for (const k in book.cells) {
    const c = book.cells[k];
    if (c.status === "error" && !c.restored) return true;
  }
  return false;
}

function hasErrorCell(book: Notebook): boolean {
  for (const k in book.cells) {
    if (book.cells[k].status === "error") return true;
  }
  return false;
}

function errorKeyOf(book: Notebook): string {
  const keys: string[] = [];
  for (const k in book.cells) {
    const c = book.cells[k];
    if (c.status === "error") keys.push(`${c.id}:${c.count}`);
  }
  return keys.length > 1 ? keys.sort().join(",") : keys[0] ?? "";
}

/** A cell finished with an error: its failing line is looked for again. */
const errored = StateEffect.define<null>();

const errorLineMarks = StateField.define<ErrorMarks>({
  create: errorLines,
  update: (marks, tr) =>
    tr.reconfigured || tr.effects.some((e) => e.is(seed) || e.is(errored)) ? errorLines(tr.state) : tr.docChanged ? editMarks(marks, tr) : marks,
  provide: (f) => EditorView.decorations.from(f, (marks) => marks.deco),
});

const cellRulerMarks = StateField.define<ErrorMark[]>({
  create: cellErrorMarks,
  update: (marks, tr) =>
    tr.reconfigured || tr.effects.some((e) => e.is(seed) || e.is(errored))
      ? cellErrorMarks(tr.state)
      : tr.docChanged
        ? marks.map((m) => ({ ...m, pos: tr.changes.mapPos(m.pos, 1) }))
        : marks,
});

const WRITEFILE_TOKEN = /%%(?:(?:write)?file|package)\b/;

/** When a `%%writefile` / `%%file` / `%%package` cell is deleted (or emptied), ask the
 *  backend to remove the file it wrote unless another remaining cell still
 *  writes the same filename. */
function dropDeletedWritefiles(u: ViewUpdate, hooks: CellHooks) {
  if (!hooks.dropWrittenFiles || !u.docChanged || u.transactions.some((tr) => tr.annotation(appEdit))) return;
  const deleted: [number, number][] = [];
  u.changes.iterChanges((fromA, toA) => {
    if (toA > fromA && WRITEFILE_TOKEN.test(u.startState.sliceDoc(fromA, toA))) deleted.push([fromA, toA]);
  });
  if (!deleted.length) return;
  const isWritefile = (b: { code: string; language: string }) =>
    WRITEFILE_TOKEN.test(b.code) && !!cellMagic(b.code, isPython(b.language))?.writesFile;
  const removed = codeBlocks(u.startState).filter(
    (b) => isWritefile(b) && deleted.some(([fromA, toA]) => b.from < toA && b.to > fromA),
  );
  if (!removed.length) return;
  const kept = codeBlocks(u.state)
    .filter(isWritefile)
    .map((b) => b.code);
  for (const b of removed) hooks.dropWrittenFiles(b.language, b.code, kept);
}

/** Keeps the store's anchors current, and redraws when cells come or go. */
const sync = ViewPlugin.fromClass(
  class {
    #stop: () => void = () => {};
    #queued = false;
    /** Only cells finished since the last redraw (none came or went). */
    #finished: Cell[] | null = [];
    #adopted = new WeakSet<Cell>();
    #book: Notebook | null = null;
    #errorKey = "";
    #errorForce = false;
    #errorFrame: number | null = null;
    #scheduleErrorRefresh(force: boolean) {
      if (force) this.#errorForce = true;
      this.#errorFrame ??= requestAnimationFrame(() => {
        this.#errorFrame = null;
        const forceNow = this.#errorForce;
        this.#errorForce = false;
        const hooks = this.view.state.facet(cellHooks);
        if (!hooks) return;
        const book = hooks.notebook();
        const nextErrorKey = errorKeyOf(book);
        if (forceNow || nextErrorKey !== this.#errorKey) {
          this.#errorKey = nextErrorKey;
          this.view.dispatch({ effects: errored.of(null) });
        }
      });
    }
    constructor(readonly view: EditorView) {
      const hooks = view.state.facet(cellHooks);
      if (!hooks) return;
      this.#book = hooks.notebook();
      this.#errorKey = errorKeyOf(this.#book);
      this.#stop = this.#book.listen((finished) => this.#refreshSoon(finished));
      this.#refreshSoon();
      // Placed in this state since the notebook last changed: checked, not redrawn.
      if (view.state.field(seededAt) === this.#book.version) this.#finished = [];
    }
    /** One redraw for every change in this tick (a run adds many cells). */
    #refreshSoon(finished?: Cell) {
      if (!finished) this.#finished = null;
      else this.#finished?.push(finished);
      if (this.#queued) return;
      this.#queued = true;
      queueMicrotask(() => {
        this.#queued = false;
        const only = this.#finished;
        this.#finished = [];
        this.refresh(only);
      });
    }
    refresh(finished: Cell[] | null = null) {
      const hooks = this.view.state.facet(cellHooks);
      if (!hooks) return;
      const book = hooks.notebook();
      const { state } = this.view;
      // A note's scene that ran draws its run's videos, rather than rendering
      // them again (or staying failed from an earlier try).
      const redraw = adoptRuns(state, book, hooks, this.#adopted);
      const hadError = !!finished?.some((c) => c.status === "error");
      if (hadError || !finished) {
        this.#scheduleErrorRefresh(hadError);
      }
      // A cell's output and button follow it on their own: a finish (or a
      // reseed already placed at this version) only redraws a scene's (its
      // output may hide) or one with cells left to place.
      const treeFull = syntaxTree(state).length >= state.doc.length;
      if (
        !redraw &&
        (state.field(seededAt) === book.version || finished?.every((c) => c.language !== "manim")) &&
        sameAnchors(book.anchors, state.field(anchors)) &&
        (!unsettled(state, book) || !treeFull)
      ) return;
      if (book.anchors.size < state.field(anchors).size) holdScroll(this.view);
      this.view.dispatch({ effects: redraw ? [seed.of(book.anchors), diagramFailed.of(null)] : seed.of(book.anchors) });
    }
    update(u: ViewUpdate) {
      const hooks = u.state.facet(cellHooks);
      if (hooks) dropDeletedWritefiles(u, hooks);
      // Once background parsing reaches EOF, settle any deferred restored cells.
      const prevTree = syntaxTree(u.startState);
      const nextTree = syntaxTree(u.state);
      if (nextTree.length >= u.state.doc.length && prevTree.length < u.startState.doc.length && this.#book && unsettled(u.state, this.#book)) {
        this.#refreshSoon();
      }
      const [before, after] = [u.startState.field(anchors), u.state.field(anchors)];
      if (!hooks || after === before) return;
      const book = hooks.notebook();
      book.anchors = new Map(after);
      // An edit here is one every editor of the note sees: what the last one closed saw is old.
      if (u.docChanged && book.seen.size) book.seen = new Map();
      // A cell whose block was deleted can't be reached any more: stop it.
      const seeded = u.transactions.some((tr) => tr.effects.some((e) => e.is(seed)));
      if (u.docChanged && !seeded) for (const id of before.keys()) if (!after.has(id)) hooks.stop(id);
    }
    destroy() {
      this.#stop();
      if (this.#errorFrame !== null) cancelAnimationFrame(this.#errorFrame);
      // What its cells' blocks hold, for the next editor to check against.
      const book = this.#book;
      if (!book) return;
      const { state } = this.view;
      const map = state.field(anchors);
      if (!map.size) return;
      const tree = syntaxTree(state);
      let maxPos = 0;
      for (const pos of map.values()) if (pos > maxPos) maxPos = pos;
      if (maxPos < tree.length) {
        for (const [id, pos] of map) {
          const fence = fenceAt(state, pos, 1) ?? fenceAt(state, pos, -1);
          if (fence) book.seen.set(id, blockFromFence(state.doc, fence).code);
        }
        return;
      }
      const at = blocksAt(state);
      for (const [id, pos] of map) {
        const code = at(pos)?.code;
        if (code !== undefined) book.seen.set(id, code);
      }
    }
  },
);

/** Take the videos of `book`'s scenes that ran into their drawings (in a
 *  note: a notebook's scenes are cells), once per run in each view (in
 *  `adopted`). Whether any drawing in this view is new. */
function adoptRuns(state: EditorState, book: Notebook, hooks: CellHooks, adopted: WeakSet<Cell>): boolean {
  const note = notePath(state);
  if (!note || isNotebook(note)) return false;
  const scenes = Object.values(book.cells).filter((c) => c.language === "manim");
  // A drawing of a scene still running waits for its videos.
  scenesRunning(note, scenes.filter((c) => c.status === "queued" || c.status === "running").map((c) => c.code));
  let any = false;
  for (const cell of scenes) {
    if (cell.status !== "ok" || adopted.has(cell)) continue;
    adopted.add(cell);
    const media = cell.outputs.flatMap((o) => (o.type === "media" ? [{ src: hooks.mediaUrl(o.path), mime: o.mime }] : []));
    if (adoptScenes(note, cell.code, media)) any = true;
  }
  return any;
}

/** Whether a seed still has cells to place: ones restored or last seen by
 *  a closed editor, which wait until their blocks are parsed. */
function unsettled(state: EditorState, book: Notebook): boolean {
  for (const id of state.field(anchors).keys()) if (book.seen.has(id) || book.cells[id]?.restored) return true;
  for (const id of book.anchors.keys()) if (book.seen.has(id) || book.cells[id]?.restored) return true;
  return false;
}

/** The changes that give each code block with no code lines an empty one: a
 *  block always keeps a line to type on, not just its two fences. The line
 *  takes the closing fence's indentation or quote marker, so the block keeps
 *  its container. */
function emptyBlockChanges(state: EditorState, tree: Tree, from = 0): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  tree.iterate({
    from,
    to: tree.length,
    enter: (ref) => {
      if (ref.name !== "FencedCode") return holdsBlocks(ref.name);
      const node = ref.node;
      if (!isFenceClosed(node)) return false;
      const closeLine = state.doc.lineAt(node.lastChild!.from);
      // Only a block with no code has its closing fence right on the next line.
      if (closeLine.number === state.doc.lineAt(node.from).number + 1) {
        out.push({ from: closeLine.from, insert: `${state.sliceDoc(closeLine.from, node.lastChild!.from)}\n` });
      }
      return false;
    },
  });
  return out;
}

function nearFence(state: EditorState, from: number, to: number): boolean {
  const near = linesAround(state, from, to, 1);
  return hasFence(state, near) || FENCE_MARK.test(state.sliceDoc(near.from, near.to));
}

/** Whether `tr` could leave a code block with no code line: it adds or
 *  removes a fence character, or edits a line break / indentation / quote
 *  marker inside or adjacent to a fenced block. */
function mayEmptyBlock(tr: Transaction): boolean {
  let may = false;
  const lead = (state: EditorState, pos: number) => /^[\s>]*$/.test(state.sliceDoc(state.doc.lineAt(pos).from, pos));
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (may) return;
    const ins = inserted.toString();
    const del = tr.startState.sliceDoc(fromA, toA);
    if (changesFenceMarks(tr, fromA, toA, fromB, toB)) {
      may = true;
      return;
    }
    if ((ins.includes("\n") || del.includes("\n") || lead(tr.startState, fromA) || lead(tr.state, fromB)) && (nearFence(tr.startState, fromA, toA) || nearFence(tr.state, fromB, toB))) {
      may = true;
    }
  });
  return may;
}

/** Code blocks always keep a line, even one typed closed straight away: the
 *  parse catches up a frame after the closing fence, so the line goes in
 *  then (never from inside a view update). */
const codeLines = ViewPlugin.fromClass(
  class {
    #queued = false;
    #live = true;
    /** An edit that could leave a block without a line, which the parse
     *  may not have caught up with yet: until it has parsed to the end,
     *  each new parse is looked at again. */
    #pending = true;
    /** Parsed prefix already checked for empty fenced blocks (avoids O(N²) re-walks
     *  as background parsing advances on large notes). */
    #checkedTo = 0;
    constructor(readonly view: EditorView) {
      this.check();
    }
    update(u: ViewUpdate) {
      // Typing letters can't leave a block without a line, and scanning every
      // block on each keystroke (and each parse after it) was a fifth of its
      // cost in a long note.
      for (const tr of u.transactions) {
        if (tr.reconfigured) {
          this.#pending = true;
          this.#checkedTo = 0;
        } else if (tr.docChanged) {
          if (mayEmptyBlock(tr)) {
            this.#pending = true;
            let earliest = this.#checkedTo;
            tr.changes.iterChangedRanges((_fromA, _toA, fromB) => {
              if (fromB < earliest) earliest = fromB;
            });
            this.#checkedTo = Math.max(0, earliest - 1);
          } else {
            this.#checkedTo = tr.changes.mapPos(this.#checkedTo, -1);
          }
        }
      }
      if (this.#pending && (u.docChanged || u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState) || u.transactions.some((tr) => tr.reconfigured))) this.check();
    }
    check() {
      if (this.#queued) return;
      this.#queued = true;
      queueMicrotask(() => {
        this.#queued = false;
        if (!this.#live) return;
        const { state } = this.view;
        if (state.readOnly) return;
        // Inspect the incrementally parsed tree instead of forcing a full-doc
        // synchronous parse (up to 200 ms) on note open or Enter. If parsing
        // hasn't reached the end yet, #pending stays true and re-checks as
        // background parsing advances.
        const tree = syntaxTree(state);
        const from = Math.min(this.#checkedTo, tree.length);
        const changes = emptyBlockChanges(state, tree, from);
        this.#checkedTo = tree.length;
        if (tree.length >= state.doc.length) this.#pending = false;
        // Not in the undo history: a line that undo took away would be put
        // straight back, leaving undo stuck on it.
        if (changes.length) this.view.dispatch({ changes, userEvent: CODE_LINE_ADDED, annotations: Transaction.addToHistory.of(false) });
      });
    }
    destroy() {
      this.#live = false;
    }
  },
);

/** Run the code block at `pos`; with `advance`, move the cursor to the start
 *  of the next runnable block's code. Past a notebook's last cell, add an
 *  empty one under it, as Jupyter does. The page never scrolls: a caret
 *  moved off screen comes back into view when typed at. False if `pos`
 *  isn't in one. */
export function runCellAt(view: EditorView, pos: number, advance = true): boolean {
  // The raw view shows no output, so it runs nothing; ⇧↵ keeps its meaning there.
  const hooks = view.state.facet(cellsShown) ? view.state.facet(cellHooks) : null;
  const block = hooks ? blockAt(view.state, pos) : null;
  if (!hooks || !block || !hooks.runs(block.language)) return false;
  const reactive = isNotebookState(view.state) ? view.state.facet(reactiveRunner) : null;
  // Before the run: a cell added under it while the run gathers its cells
  // would send it round again. It goes in after the block, which stays put.
  if (advance || reactive) {
    const next = codeBlocks(view.state).find((b) => b.from > block.from && hooks.runs(b.language));
    if (next && advance) {
      const line = view.state.doc.lineAt(next.from);
      const start = Math.min(line.to + 1, view.state.doc.length);
      view.dispatch({ selection: { anchor: start } });
    } else if (!next && !view.state.readOnly) {
      const cell = emptyCell(view.state, block, true, block.languageAsWritten);
      if (cell) {
        holdScroll(view);
        view.dispatch({ changes: cell.changes, selection: { anchor: cell.anchor }, userEvent: CELL_ADDED });
      }
    }
  }
  startRun(view, hooks, block, reactive);
  return true;
}

/** Run cell `id` again where its block is now (with what depends on it,
 *  in a notebook); by the code it ran if its block is gone. */
function runAgain(view: EditorView, id: number) {
  const from = view.state.field(anchors).get(id);
  if (from !== undefined && runBlockAt(view, from)) return;
  const hooks = view.state.facet(cellHooks);
  const cell = hooks?.notebook().cells[id];
  if (hooks && cell) {
    const send = sentCode(cell.code, canonicalLanguage(cell.language), hooks.notebook().sliders);
    hooks.run(cell.language, cell.code, hooks.notebook().anchors.get(id) ?? 0, id, send === cell.code ? undefined : { send });
  }
}

/** Run the block at `pos` and nothing else: the caret stays, no cell is
 *  added. False if there's no block to run there. */
export function runBlockAt(view: EditorView, pos: number): boolean {
  const hooks = view.state.facet(cellsShown) ? view.state.facet(cellHooks) : null;
  const block = hooks ? blockAt(view.state, pos) : null;
  if (!hooks || !block || !hooks.runs(block.language)) return false;
  startRun(view, hooks, block, isNotebookState(view.state) ? view.state.facet(reactiveRunner) : null);
  return true;
}

function startRun(view: EditorView, hooks: CellHooks, block: CodeBlock, reactive: ((view: EditorView, targets: number[]) => void) | null) {
  if (reactive) reactive(view, [block.from]);
  else {
    runBlock(view, hooks, block);
    // Take the new anchor now: an edit or another run before the queued
    // re-seed would otherwise miss it.
    reseed(view);
  }
}

/** Hand `block` to the store to run, as it's drawn in this note. */
function runBlock(view: EditorView, hooks: CellHooks, block: CodeBlock) {
  const note = notePath(view.state);
  hooks.run(drawnAs(block.language, () => block.code, note), block.code, block.from, cellIdAt(view.state, block.from));
}

/** An empty `language` cell above or below `block`'s: the change, where its
 *  block starts and its code's caret. Null if `block` isn't a cell. */
export function emptyCell(state: EditorState, block: CodeBlock, below: boolean, language: string) {
  const fences = cellFences(state, block);
  if (!fences) return null;
  const cell = fencedCell(language, "");
  const [at, insert, start] = below ? [fences.close.to, `\n\n${cell}`, fences.close.to + 2] : [fences.open.from, `${cell}\n\n`, fences.open.from];
  return { changes: { from: at, insert }, start, anchor: start + cell.indexOf("\n") + 1 };
}

/** Run every runnable block, top to bottom. False in a view without cells. */
export function runAllCells(view: EditorView): boolean {
  const hooks = view.state.facet(cellHooks);
  if (!hooks || !view.state.facet(cellsShown)) return false;
  const reactive = isNotebookState(view.state) ? view.state.facet(reactiveRunner) : null;
  const blocks = codeBlocks(view.state).filter((b) => hooks.runs(b.language));
  if (reactive) reactive(view, blocks.map((b) => b.from));
  else {
    // One redraw for all of them, as Run selected does.
    hooks.notebook().defer(() => {
      for (const block of blocks) runBlock(view, hooks, block);
    });
    reseed(view);
  }
  return true;
}

/** How long a note must stay on screen before its kernels start, so flicking
 *  through tabs doesn't start and end them. */
const WARM_AFTER_MS = 500;
const NOTEBOOK_WARM_MS = 600;

function hasCodeFence(doc: Text): boolean {
  const iter = doc.iter();
  let carry = "";
  while (!iter.next().done) {
    const chunk = carry + iter.value;
    if (chunk.includes("```") || chunk.includes("~~~")) return true;
    carry = chunk.slice(-2);
  }
  return false;
}

/** Starts the kernels for a note's code blocks while it is on screen, so its
 *  first run needn't wait; a hidden tab's editor stays mounted, so on screen
 *  is what the editor's box intersecting the window says. */
const warming = ViewPlugin.fromClass(
  class {
    #observer: IntersectionObserver | null = null;
    #visible = false;
    #warmed = false;
    #timer: ReturnType<typeof setTimeout> | undefined;

    constructor(readonly view: EditorView) {
      if (typeof IntersectionObserver === "undefined") return;
      this.#observer = new IntersectionObserver((entries) => {
        this.#visible = entries.at(-1)?.isIntersecting ?? false;
        this.#sync();
      });
      this.#observer.observe(view.dom);
    }

    update(u: ViewUpdate) {
      if (u.docChanged || u.startState.facet(cellsShown) !== u.state.facet(cellsShown)) this.#sync();
    }

    #sync() {
      const hooks = this.view.state.facet(cellHooks);
      if (!this.#visible || !this.view.state.facet(cellsShown)) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        if (this.#warmed) {
          this.#warmed = false;
          hooks?.hide?.(this.view);
        }
        return;
      }
      // Let initial warm-up run even while typing. Inspect the latest
      // document once per burst instead of scanning it on each keystroke.
      if (this.#timer !== undefined && !this.#warmed) return;
      clearTimeout(this.#timer);
      const note = notePath(this.view.state);
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        const state = this.view.state;
        const tree = syntaxTree(state);
        // Use the incrementally parsed tree instead of blocking up to 200 ms
        // on note open; if parsing hasn't reached EOF yet, re-check shortly.
        const blocks = hasCodeFence(state.doc) ? codeBlocks(state, tree) : [];
        const fences = new Set(blocks.map((b) => drawnAs(b.language, () => b.code, note)));
        if (fences.size) state.facet(cellHooks)?.show?.(this.view, [...fences]);
        else if (this.#warmed && tree.length >= state.doc.length) state.facet(cellHooks)?.hide?.(this.view);
        if (fences.size > 0) this.#warmed = true;
        if (tree.length < state.doc.length && this.#visible && state.facet(cellsShown)) {
          this.#timer = setTimeout(() => {
            this.#timer = undefined;
            this.#sync();
          }, 250);
        }
      }, !this.#warmed && isNotebook(note) ? NOTEBOOK_WARM_MS : WARM_AFTER_MS);
    }

    destroy() {
      clearTimeout(this.#timer);
      this.#observer?.disconnect();
      if (this.#warmed) this.view.state.facet(cellHooks)?.hide?.(this.view);
    }
  },
);

/** How long the caret or typing rests in a Rust program before it's built, so
 *  its run needn't wait for the compiler. */
const BUILD_AFTER_MS = 250;

const buildingAhead = ViewPlugin.fromClass(
  class {
    #timer: ReturnType<typeof setTimeout> | undefined;
    #built = "";

    constructor(readonly view: EditorView) {}

    update(u: ViewUpdate) {
      if (!u.docChanged && !u.selectionSet) return;
      clearTimeout(this.#timer);
      if (!u.state.facet(cellHooks)?.buildAhead || !u.view.hasFocus) return;
      this.#timer = setTimeout(() => this.#build(), BUILD_AFTER_MS);
    }

    #build() {
      const { state } = this.view;
      const hooks = state.facet(cellsShown) ? state.facet(cellHooks) : null;
      const block = hooks ? blockAt(state, state.selection.main.head) : null;
      if (!hooks || !block || canonicalLanguage(block.language) !== "rust" || !hooks.runs(block.language)) return;
      const code = sentCode(block.code, "rust", hooks.notebook().sliders);
      if (code === this.#built || !/\bfn\s+main\b/.test(code)) return;
      this.#built = code;
      hooks.buildAhead?.(block.language, code);
    }

    destroy() {
      clearTimeout(this.#timer);
    }
  },
);

export const cells: Extension = [
  anchors,
  seededAt,
  kept,
  cellDecorations,
  errorLineMarks,
  cellRulerMarks,
  errorRulerSource.of((state) => state.field(cellRulerMarks, false) ?? []),
  sync,
  warming,
  buildingAhead,
  codeLines,
  Prec.high(keymap.of([{ key: "Shift-Enter", run: (view) => runCellAt(view, view.state.selection.main.head) }])),
];
