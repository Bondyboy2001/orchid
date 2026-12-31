// Live preview reveals inline syntax only inside the edited span. Block markers
// have their own rules, and reading view keeps everything rendered.
import { syntaxTree } from "@codemirror/language";
import { type ChangeDesc, Compartment, EditorSelection, EditorState, Facet, type Range, type SelectionRange, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, type WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  CalloutTitleWidget, CheckboxWidget, diagramFailed, diagramSized, DiagramWidget, EmbedWidget, embedOf, imageOf, linkMissing, ListMarkWidget, MathWidget, openSource,
  parseInlineHtmlTag, type PreviewHooks, RenderErrorWidget,
} from "./widgets";
import { FileIconWidget } from "./fileIconWidget";
import { lazy } from "../lazy";
import { blockIdOf, dropBlockId } from "../noteText";
import { isNotebook, isUrl } from "../paths";
import { carriedIndex, carryIndexes, changedLines, firstIndex, mapped } from "./mapped";
import { plain } from "./format";
import { scanText } from "../wasm/textWasm";
const tablesCompartment = new Compartment();
const tablesLoaded = StateEffect.define<null>();
/** `tables.ts`, loaded when a Markdown table appears (keeps it out of `editor.js`). */
const tablesMod = lazy(() => import("./tables"));
export const loadTables = tablesMod.load;

export const tableMenuAt = (target: EventTarget | null) => tablesMod.value?.tableMenuAt(target) ?? null;

const tableExtensions = (m: typeof import("./tables")) => [
  m.stickyTableHeads,
  m.enterTables((state) => state.field(blockField).decorations),
];

const tablesLoader = ViewPlugin.fromClass(
  class {
    attached = false;
    constructor(view: EditorView) {
      this.maybeAttach(view);
    }
    update(u: ViewUpdate) {
      if (!this.attached && u.state.field(blockField).tables.length > 0) this.maybeAttach(u.view);
    }
    maybeAttach(view: EditorView) {
      if (this.attached) return;
      const m = tablesMod.value;
      if (m) {
        const cur = tablesCompartment.get(view.state);
        if (Array.isArray(cur) && cur.length === 0) {
          this.attached = true;
          queueMicrotask(() => {
            if (!view.dom.isConnected) return;
            view.dispatch({ effects: tablesCompartment.reconfigure(tableExtensions(m)) });
          });
        } else {
          this.attached = true;
        }
        return;
      }
      if (view.state.field(blockField).tables.length === 0) return;
      this.attached = true;
      void loadTables().then((m) => {
        if (!view.dom.isConnected) return;
        view.dispatch({
          effects: [
            tablesCompartment.reconfigure(tableExtensions(m)),
            tablesLoaded.of(null),
          ],
        });
      }, () => {});
    }
  },
);
import { calloutOf } from "../callout";
import { struck, taskState } from "../taskBox";
import { editStaysInline } from "./inlineEdit";
import { codeLayers } from "./codeLayers";
import { codeScroll } from "./codeScroll";
import { codeWindow, codeWindows, pureWindowScroll, replaceLines, sameOuterViewport, type ScrolledWindow, scrolledLines, shownCodeLines, windowScrollDelta } from "./codeWindow";
import { equationNumbering, formulaOf, numberedTex, numberingKey } from "./equations";
import { namedMarks } from "./builtins";
import { isPython } from "../notebook/notebook";
import { beforeDetailsClose, closesDetails, crossesBlocks, detailsDepth, HtmlWidget, onlyStyleOrScript, opensDetails } from "./html";
import { diagramFails } from "../diagram/render";
import { sceneFails } from "../manim/render";
import { SceneWidget } from "./scenes";
import { fenceAt, holdsBlocks, isFenceClosed, drawnAcross, drawnAs, languageOf, MAX_PARSED_BLOCK } from "./codeBlocks";
import { fencedHtmlFails, htmlSvgFails, PLAIN_ERROR, svgError } from "../renderError";
import { editorMetrics } from "./heights";
import { hrefOf } from "./linkTarget";
import { renderedChanged, renderedRanges } from "./rendered";
import { referencePreview } from "./referencePreview";
import { crossReferenceClicks, crossReferenceMarks, hasCrossReference, placeholderFigure } from "./crossReferences";
import { citationClicks, citationMarks } from "./citations";
import { footnoteClicks, FootnoteNumberWidget, FootnoteRefWidget, footnotesOf, superscriptNote } from "./footnotes";

export type { PreviewHooks };

export const previewHooks = Facet.define<PreviewHooks, PreviewHooks | null>({
  combine: (values) => values[0] ?? null,
});

/** The path of the note `state` shows ("" without one). */
export const notePath = (state: EditorState) => state.facet(previewHooks)?.notePath?.() ?? "";

/** Reading view: no line shows its Markdown, wherever the selection is. */
export const reading = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });

/** Files were added, removed or renamed: restyle links (resolved or not). */
export const linksChanged = StateEffect.define<null>();
const relinked = (tr: Transaction) => tr.effects.some((e) => e.is(linksChanged));

const hide = Decoration.replace({});
const markCache = new Map<string, Decoration>();
const lineCache = new Map<string, Decoration>();
const markOf = (cls: string, attributes?: Record<string, string>) => {
  if (attributes) return Decoration.mark({ class: cls, attributes });
  let d = markCache.get(cls);
  if (!d) markCache.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};
// CodeMirror takes the note's line height from the first short line of plain
// text it draws (at most 20 characters, no spans), and when that changes it
// throws its whole height map away and guesses every line again. Code
// uses a different size, and a block's first and last lines are
// padded, so as a notebook scrolled the sample went from prose to code and
// back (23, 26, 34, 57 px): the page's height swung by tens of thousands of
// px, the viewport moved onto other lines, and round it went, ≈100 ms a
// frame. Their short lines are wrapped in a mark, which it never samples.
const unsampled = Decoration.mark({});
const SAMPLED_MAX = 20;
const lineOf = (cls: string, attributes?: Record<string, string>) => {
  if (attributes) return Decoration.line({ class: cls, attributes });
  let d = lineCache.get(cls);
  if (!d) lineCache.set(cls, (d = Decoration.line({ class: cls })));
  return d;
};
/** Code isn't prose: macOS doesn't spell-check, correct or suggest in it
 *  (in the app's webview that work runs on every keystroke and selection). */
const CODE = { spellcheck: "false", autocorrect: "off", writingsuggestions: "false" };
const codeblockLine = Decoration.line({ class: "cm-codeblock", attributes: CODE });
const inlineCodeMark = Decoration.mark({ class: "cm-inline-code", attributes: CODE });
const numberedLineCache = new Map<number, Decoration>();
const numberedLine = (n: number): Decoration => {
  let d = numberedLineCache.get(n);
  if (!d) numberedLineCache.set(n, (d = Decoration.line({ class: "cm-code-numbered", attributes: { "data-ln": String(n) } })));
  return d;
};

/** The mouse button went down (true) or came up (false) in the editor. */
const pointerHeld = StateEffect.define<boolean>();

/** While the mouse button is down, the selection whose lines show raw.
 *  Re-rendering lines mid-click would move the text under the pointer, and
 *  CodeMirror reads the pointer position again on every mouse move, so the
 *  cursor would land on the wrong line. */
const heldSelection = StateField.define<EditorSelection | null>({
  create: () => null,
  update(held, tr) {
    for (const e of tr.effects) if (e.is(pointerHeld)) return e.value ? tr.startState.selection : null;
    if (held && tr.selection && !tr.isUserEvent("select.pointer")) return null;
    return held && tr.docChanged ? held.map(tr.changes) : held;
  },
});

const holdWhilePressed = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0) return false;
    // A rule's `---` shows at once: it moves nothing, and held hidden, the
    // caret would show at the line's start, then jump past the `---`.
    if ((e.target as Element).closest?.(".cm-hr-rule")) return false;
    view.dispatch({ effects: pointerHeld.of(true) });
    // On the window, so CodeMirror's own mouseup (on the document) runs first.
    const release = () => {
      window.removeEventListener("mouseup", release);
      window.removeEventListener("dragend", release);
      if (view.state.field(heldSelection)) view.dispatch({ effects: pointerHeld.of(false) });
    };
    window.addEventListener("mouseup", release);
    window.addEventListener("dragend", release);
    return false;
  },
});

/** Put a note back as just opened (a jump from the outline or a search):
 *  no line shows raw until it's clicked, typed or moved in again. */
export const settle = StateEffect.define<null>();

/** Opened, and not yet clicked, typed or moved in: the caret's line shows
 *  rendered, so a note's first heading doesn't open with its `#` showing.
 *  Any input or cursor move ends it; text changed elsewhere (on disk, in the
 *  other side of a split) doesn't. A click ends it on release, so the text
 *  doesn't move under the press. */
const untouched = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    if (tr.effects.some((e) => e.is(settle))) return true;
    if (!value) return false;
    // Pressed: still untouched; released: touched.
    for (const e of tr.effects) if (e.is(pointerHeld)) return e.value;
    if (tr.startState.field(heldSelection, false) && tr.isUserEvent("select.pointer")) return true;
    return !tr.annotation(Transaction.userEvent) && !tr.selection;
  },
});

/** Where a caret put at the start of a line (`text`, at `from`) goes so
 *  typing lands where it shows: past a heading's hidden `#`s, into its text. */
export function pastHeadingMark(text: string, from: number): number {
  return from + (/^#{1,6}[ \t]+/.exec(text)?.[0].length ?? 0);
}

const holdChanged = (tr: { effects: readonly StateEffect<unknown>[] }) => tr.effects.some((e) => e.is(pointerHeld));

/** A line's block markup (indent, quote marks, a list's marker or task box,
 *  a heading's #s), then emphasis marks only: what's hidden before its text. */
const HIDDEN_BEFORE = /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\[.\][ \t]+)?(?:#{1,6}[ \t]+)?((?:\*\*|__|~~|==|\*|_)+)$/;
const HIDDEN_AFTER = /^((?:\*\*|__|~~|==|\*|_)+)[ \t]*$/;

/** A selection dragged from where a line's text starts (or to where it ends)
 *  takes in the emphasis marks hidden there: dragging over a line that
 *  begins with bold selects its `**` too, as everything shown is selected.
 *  Only where they were hidden when the drag began; a click is left as is. */
const takeHiddenMarks = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || !tr.isUserEvent("select.pointer") || tr.selection.ranges.every((r) => r.empty)) return tr;
  const raw = activeLines(tr.startState);
  const doc = tr.newDoc;
  let changed = false;
  const ranges = tr.selection.ranges.map((r) => {
    if (r.empty) return r;
    let [from, to] = [r.from, r.to];
    const first = doc.lineAt(from);
    const before = HIDDEN_BEFORE.exec(doc.sliceString(first.from, from));
    if (before && !raw.has(first.number)) from -= before[1].length;
    const last = doc.lineAt(to);
    const after = HIDDEN_AFTER.exec(doc.sliceString(to, last.to));
    if (after && !raw.has(last.number)) to += after[1].length;
    if (from === r.from && to === r.to) return r;
    changed = true;
    return r.anchor <= r.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
  });
  if (!changed) return tr;
  return [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex), userEvent: "select.pointer", sequential: true }];
});

/** What's been typed on the cursor's line since it came there: markers in it
 *  (a bare `-`, a quote's `>`) stay raw until the cursor
 *  leaves the line, so typing `---` doesn't flash a bullet on the way. */
interface Typed {
  /** Where the cursor's line starts. */
  line: number;
  ranges: readonly { from: number; to: number }[];
}

const typedHere = StateField.define<Typed>({
  create: (state) => ({ line: state.doc.lineAt(state.selection.main.head).from, ranges: [] }),
  update(typed, tr) {
    if (!tr.docChanged && !tr.selection) return typed;
    const line = tr.state.doc.lineAt(tr.state.selection.main.head).from;
    if (!tr.docChanged) return line === typed.line ? typed : { line, ranges: [] };
    if (tr.changes.mapPos(typed.line, -1) !== line) return { line, ranges: [] };
    const ranges = typed.ranges.map((r) => ({ from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) })).filter((r) => r.from < r.to);
    if (tr.isUserEvent("input")) {
      tr.changes.iterChangedRanges((_fromA, _toA, from, to) => {
        if (from === to) return;
        const touching = ranges.find((r) => r.from <= to && from <= r.to);
        if (touching) [touching.from, touching.to] = [Math.min(touching.from, from), Math.max(touching.to, to)];
        else ranges.push({ from, to });
      });
    }
    return { line, ranges };
  },
});

/** The selection that decides what shows raw: the held one while the mouse
 *  button is down; none in reading view. */
function liveSelection(state: EditorState): EditorSelection | null {
  if (state.facet(reading) || state.field(untouched, false)) return null;
  return state.field(heldSelection, false) ?? state.selection;
}

/** Sorted, merged 1-based inclusive line intervals covered by a selection,
 *  avoiding per-line Set allocations across multi-thousand-line selections. */
class LineRanges implements Iterable<number> {
  private readonly spans: readonly [number, number][];
  readonly size: number;

  constructor(spans: [number, number][]) {
    if (spans.length > 1) {
      spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged: [number, number][] = [];
      for (const [a, b] of spans) {
        const last = merged[merged.length - 1];
        if (last && a <= last[1] + 1) {
          if (b > last[1]) last[1] = b;
        } else {
          merged.push([a, b]);
        }
      }
      this.spans = merged;
    } else {
      this.spans = spans;
    }
    let count = 0;
    for (const [a, b] of this.spans) count += b - a + 1;
    this.size = count;
  }

  has(n: number): boolean {
    const spans = this.spans;
    for (let i = 0; i < spans.length; i++) {
      const [a, b] = spans[i];
      if (n < a) return false;
      if (n <= b) return true;
    }
    return false;
  }

  overlaps(first: number, last: number): boolean {
    const spans = this.spans;
    for (let i = 0; i < spans.length; i++) {
      const [a, b] = spans[i];
      if (last < a) return false;
      if (first <= b) return true;
    }
    return false;
  }

  equals(other: LineRanges): boolean {
    if (this.size !== other.size || this.spans.length !== other.spans.length) return false;
    for (let i = 0; i < this.spans.length; i++) {
      if (this.spans[i][0] !== other.spans[i][0] || this.spans[i][1] !== other.spans[i][1]) return false;
    }
    return true;
  }

  *[Symbol.iterator](): Iterator<number> {
    for (const [a, b] of this.spans) {
      for (let n = a; n <= b; n++) yield n;
    }
  }
}

const EMPTY_LINES = new LineRanges([]);

/** Line numbers touched by any selection range. These show raw Markdown. */
export function activeLines(state: EditorState): LineRanges {
  const selection = liveSelection(state);
  if (!selection) return EMPTY_LINES;
  return new LineRanges(
    selection.ranges.map((r) => [state.doc.lineAt(r.from).number, state.doc.lineAt(r.to).number]),
  );
}

/** Whether the selection touches an inline span (including its edges). */
function atCursor(state: EditorState, from: number, to: number): boolean {
  return !!liveSelection(state)?.ranges.some((r) => r.from <= to && r.to >= from);
}

const children = (node: SyntaxNode, name: string) => node.getChildren(name);

/** Whether any line from `from` to `to` holds the selection. */
function touches(state: EditorState, active: LineRanges, from: number, to: number) {
  return active.size > 0 && active.overlaps(state.doc.lineAt(from).number, state.doc.lineAt(to).number);
}

function tableStart(state: EditorState, node: SyntaxNode) {
  const line = state.doc.lineAt(node.from);
  if (line.from === node.from) return node.from;
  const parent = node.parent;
  if (parent?.name === "Blockquote" && parent.parent?.name === "Document"
    && calloutOf(state.doc.lineAt(parent.from).text)?.type === "table"
    && /^\s*>\s*$/.test(state.sliceDoc(line.from, node.from))) return line.from;
  return null;
}

/** Whether a whole-line table at `from`–`to` renders (and is edited cell by
 *  cell). It shows its Markdown only while a selection ends inside it, as
 *  when find picks a match there; a cursor in it edits the cell instead. */
function tableRenders(state: EditorState, from: number, to: number) {
  if (state.facet(reading)) return true;
  const inside = (pos: number) => pos > from && pos < to;
  return !state.selection.ranges.some((r) => !r.empty && (inside(r.from) || inside(r.to)));
}

/** Whether a Frontmatter node is closed; an open one is still being typed. */
export function frontmatterClosed(node: SyntaxNode): boolean {
  return children(node, "FrontmatterMark").length >= 2;
}

const PROPERTY = /^[\p{L}\p{N}_"'][^:]*:(?=\s|$)/u;

/** The box round a note's frontmatter, on the lines it is written on, so that
 *  nothing moves when it is edited: its `---`s and its names' colons show only
 *  while the selection is in it (`raw`), and its outline only while it isn't. */
function decorateFrontmatter(state: EditorState, node: SyntaxNode, from: number, to: number, raw: boolean, out: Range<Decoration>[]) {
  const first = state.doc.lineAt(node.from).number;
  const last = state.doc.lineAt(node.to).number;
  const end = Math.min(last, state.doc.lineAt(Math.min(node.to, to)).number);
  for (let n = state.doc.lineAt(Math.max(node.from, from)).number; n <= end; n++) {
    const line = state.doc.line(n);
    out.push(lineOf(raw ? "cm-frontmatter cm-frontmatter-raw" : "cm-frontmatter").range(line.from));
    if (n === first || n === last) {
      out.push(lineOf(n === first ? "cm-frontmatter-start" : "cm-frontmatter-end").range(line.from));
      if (!raw && line.length) out.push(hide.range(line.from, line.to));
      continue;
    }
    const name = PROPERTY.exec(line.text)?.[0].length;
    if (!name) continue;
    out.push(lineOf("cm-prop").range(line.from), markOf("cm-prop-name").range(line.from, line.from + name));
    if (!raw) out.push(markOf("cm-prop-colon").range(line.from + name - 1, line.from + name));
  }
}

/** Nesting depth of the list a ListMark belongs to (0 = top level). */
function listDepth(mark: SyntaxNode): number {
  let depth = 0;
  for (let p = mark.parent?.parent?.parent ?? null; p; p = p.parent) if (p.name === "BulletList" || p.name === "OrderedList") depth++;
  return depth;
}

/** How wide a list line's indentation is drawn in the editor, in em. */
const indentEm = (indent: string) => [...indent].reduce((em, c) => em + (c === "\t" ? 1 : 0.25), 0);
/** Any quote marks before a line's own text. */
const QUOTE_PREFIX = /^(?:[ \t]*>[ \t]?)+/;
const LIST_LINE = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]|$)/;

const INDENT_EM = 1.5;
/** A task's box and the gap after it (app.css `.task-box`):
 *  as wide as a bullet's mark, so their texts line up. */
const TASK_EM = 1.3;

/** A quote's line naming its source, `> — Someone` (or `–`, `--`): up to
 *  where its text starts. */
const QUOTE_CITE = /^[ \t>]*(?=(?:—|–|--)\s)/;

/** Whether an image is all its line of a quote or callout holds: it's centred there, as on a line of its own outside. */
function aloneInQuote(state: EditorState, node: { from: number; to: number }): boolean {
  const line = state.doc.lineAt(node.from);
  return /^(?:\s*>)+\s*$/.test(state.sliceDoc(line.from, node.from)) && !state.sliceDoc(node.to, line.to).trim();
}
/** `pos`, or just past a space there. */
const pastSpace = (state: EditorState, pos: number) => (/[ \t]/.test(state.sliceDoc(pos, pos + 1)) ? pos + 1 : pos);


const DEFINITION = /^[ \t>]*\[([^\]\n]+)\]:/gm;

/** The labels `[label]: url` lines define, as compared (`plain`: case and
 *  spacing don't count). */
const linkDefinitions = carriedIndex<Set<string>>({
  scan(doc) {
    const text = doc.toString();
    const spans = text.length >= 1536 ? scanText(text, "links_wasm") : null;
    if (!spans) return new Set(Array.from(text.matchAll(DEFINITION), (m) => plain(m[1])));
    const labels = new Set<string>();
    for (let i = 0; i < spans.length; i += 2) labels.add(plain(text.slice(spans[i], spans[i + 1])));
    return labels;
  },
  touches(edit) {
    const { before, after } = changedLines(edit);
    return [before, after].some(({ text }) => text.includes("[") && text.search(DEFINITION) >= 0);
  },
  move: (labels) => labels,
  empty: () => true,
});

/** Lines where an image or PDF embed's raw Markdown is currently open: only
 *  opened by the embed's top-right <> button (`openSource`), by typing on the
 *  line, or by a Find match — never by simply clicking before/on the line.
 *  Stays open until the selection leaves that line. */
const openEmbedLines = StateField.define<readonly number[]>({
  create: () => [],
  update(prev, tr) {
    if (tr.state.facet(reading)) return prev.length ? [] : prev;
    if (!tr.docChanged && !tr.selection && !tr.effects.some((e) => e.is(openSource))) return prev;
    const opening = tr.effects.some((e) => e.is(openSource));
    const findHit = !tr.docChanged && !tr.isUserEvent("select") && tr.state.selection.ranges.some((r) => !r.empty);
    if (prev.length === 0 && !opening && !findHit) return prev;
    const doc = tr.state.doc;
    const touched = new LineRanges(
      tr.state.selection.ranges.map((r) => [doc.lineAt(r.from).number, doc.lineAt(r.to).number]),
    );
    if (!opening && !findHit) {
      const next: number[] = [];
      for (const oldLine of prev) {
        if (oldLine <= tr.startState.doc.lines) {
          const mapped = doc.lineAt(tr.changes.mapPos(tr.startState.doc.line(oldLine).from)).number;
          if (touched.has(mapped) && !next.includes(mapped)) next.push(mapped);
        }
      }
      if (next.length === prev.length && next.every((n, i) => n === prev[i])) return prev;
      return next.sort((a, b) => a - b);
    }
    const next = new Set<number>();
    for (const oldLine of prev) {
      if (oldLine <= tr.startState.doc.lines) {
        const mapped = doc.lineAt(tr.changes.mapPos(tr.startState.doc.line(oldLine).from)).number;
        if (touched.has(mapped)) next.add(mapped);
      }
    }
    for (const n of touched) next.add(n);
    if (next.size === prev.length && prev.every((n) => next.has(n))) return prev;
    return Array.from(next).sort((a, b) => a - b);
  },
});

const sameEmbedLines = (a: EditorState, b: EditorState) =>
  a.field(openEmbedLines, false) === b.field(openEmbedLines, false);

function decorateCodeLines(
  state: EditorState,
  node: SyntaxNode,
  firstCode: number,
  lineStart: number,
  lineEnd: number,
  out: Range<Decoration>[],
  clipFrom = 0,
  clipTo = state.doc.length,
) {
  if (lineStart > lineEnd) return;
  for (let n = lineStart; n <= lineEnd; n++) {
    const line = state.doc.line(n);
    out.push(codeblockLine.range(line.from));
    if (line.to > line.from && line.to - line.from <= SAMPLED_MAX) out.push(unsampled.range(line.from, line.to));
    out.push(numberedLine(n - firstCode + 1).range(line.from));
  }
  if (node.to - node.from > MAX_PARSED_BLOCK) return;
  const from = Math.max(clipFrom, state.doc.line(lineStart).from);
  const to = Math.min(clipTo, state.doc.line(lineEnd).to);
  out.push(...namedMarks(state, node, from, to));
}

/** Inline decorations for `ranges` (the viewport), plus the marker spans
 *  whose rendering depends on the cursor overlapping them (`inMarker`). */
function buildPreviewWithMarkers(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): { decorations: DecorationSet; unitMarks: DecorationSet; markers: MarkerSpan[] } {
  const active = activeLines(state);
  const openedEmbeds = state.field(openEmbedLines, false);
  const hooks = state.facet(previewHooks);
  const out: Range<Decoration>[] = [];
  const markers: MarkerSpan[] = [];
  const unitMarks: Range<Decoration>[] = [];
  let activeLineFrom = -1;
  let activeLineTo = -1;
  let activeLineHit = false;
  const onActive = (pos: number) => {
    if (active.size === 0) return false;
    if (pos < activeLineFrom || pos > activeLineTo) {
      const line = state.doc.lineAt(pos);
      activeLineFrom = line.from;
      activeLineTo = line.to;
      activeLineHit = active.has(line.number);
    }
    return activeLineHit;
  };
  // Markers (lists, tasks, quotes, callouts) stay drawn while
  // the text around them is edited, so nothing jumps: raw only with the
  // cursor in `from`–`to` (at `to` doesn't count), or typed on this line.
  const inlineHtml: { tag: string; from: number; to: number; line: number }[] = [];
  const selection = liveSelection(state);
  const typed = state.field(typedHere, false)?.ranges ?? [];
  const inMarker = (from: number, to: number, keepTypedRaw = true) => {
    markers.push({ from, to, exclusiveEnd: true });
    return !!selection && (selection.ranges.some((r) => r.from < to && r.to >= from) || (keepTypedRaw && typed.some((r) => r.from < to && from < r.to)));
  };
  /** `atCursor`, noted so a cursor touching the span redraws it. */
  const inlineRaw = ({ from, to }: Span) => {
    markers.push({ from, to });
    return atCursor(state, from, to);
  };
  const lines = (from: number, to: number, cls: string, attributes?: Record<string, string>) => {
    for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) {
      out.push(lineOf(cls, attributes).range(state.doc.line(n).from));
    }
  };
  const isReading = state.facet(reading);
  /** Where each nested list line's guides go, in em from the list's edge. */
  const guides = new Map<number, Set<number>>();
  const unquoted = (text: string) => text.slice(QUOTE_PREFIX.exec(text)?.[0].length ?? 0);
  /** 1 for a list that is, or is in, one indented as far as code, which goes
   *  under the text above it; else 0. */
  const underText = (list: SyntaxNode) => {
    while (list.parent?.name === "ListItem") list = list.parent.parent!;
    const mark = list.getChild("ListItem")?.getChild("ListMark");
    if (!mark) return 0;
    const line = state.doc.lineAt(mark.from);
    return indentEm(unquoted(line.text.slice(0, mark.from - line.from))) >= 1 ? 1 : 0;
  };
  /** A guide under the marker of the item holding `list`, down its lines. */
  const guide = (list: SyntaxNode, from: number, to: number) => {
    const mark = list.parent?.name === "ListItem" ? list.parent.getChild("ListMark") : null;
    // Indented under text, it has one at the text's edge, as under a bullet there.
    if (!mark) {
      if (underText(list)) guideAt(isReading || list.getChild("ListItem")?.getChild("Task") ? 0.6 : 0.2, list, from, to);
      return;
    }
    const task = !!list.parent!.getChild("Task")?.getChild("TaskMarker");
    const depth = listDepth(mark) + (isReading || task ? underText(list) : 0);
    const line = state.doc.lineAt(mark.from);
    const number = list.parent!.parent?.name === "OrderedList";
    const x = isReading || task
      ? depth * INDENT_EM + (task ? 0.5 : number ? 0.75 : 0.6)
      : depth + indentEm(unquoted(line.text.slice(0, mark.from - line.from))) + (number ? 0.3 : 0.2);
    guideAt(x, list, from, to);
  };
  const guideAt = (x: number, list: SyntaxNode, from: number, to: number) => {
    const last = state.doc.lineAt(Math.min(list.to, to)).number;
    for (let n = state.doc.lineAt(Math.max(list.from, from)).number; n <= last; n++) {
      const { from: at, text } = state.doc.line(n);
      const own = unquoted(text);
      // Wrapped text may start left of the guide, which would cross it.
      if (own.trim() && !LIST_LINE.test(own) && indentEm(/^[ \t]*/.exec(own)![0]) <= x) continue;
      let xs = guides.get(at);
      if (!xs) guides.set(at, (xs = new Set()));
      xs.add(x);
    }
  };
  /** A block drawn as a box of its own has no guides through it. */
  const unguided = (node: Span) => {
    if (!guides.size) return;
    const first = state.doc.lineAt(node.from).from;
    for (const at of guides.keys()) if (at >= first && at <= node.to) guides.delete(at);
  };
  const renderPrefix = (mark: SyntaxNode) => {
    const end = pastSpace(state, mark.to);
    const incomplete = end === mark.to && end === state.doc.lineAt(mark.to).to;
    if (inMarker(mark.from, end, incomplete)) return true;
    out.push(hide.range(mark.from, end));
    return false;
  };
  const markBlockId = (linePos: number) => {
    const line = state.doc.lineAt(linePos);
    const id = blockIdOf(line.text);
    if (!id?.from) return;
    if (isReading) out.push(hide.range(line.from + dropBlockId(line.text).length, line.to));
    else out.push(markOf("cm-block-id").range(line.from + id.from, line.from + id.from + 1 + id.id.length));
  };

  for (const { from, to } of ranges) {
    out.push(...crossReferenceMarks(state.doc, from, to));
    syntaxTree(state).iterate({
      from,
      to,
      enter: (ref) => {
        const node = ref.node;
        const raw = onActive(node.from);
        const name = node.name;

        if (name.startsWith("ATXHeading")) {
          const ch = name.charCodeAt(10);
          if (ch >= 49 && ch <= 54) {
            out.push(lineOf(`cm-h${ch - 48}`).range(state.doc.lineAt(node.from).from));
            const mark = node.getChild("HeaderMark");
            if (mark && !raw) renderPrefix(mark);
            markBlockId(node.to);
            return;
          }
        }
        switch (name) {
          case "Paragraph": {
            markBlockId(node.to);
            return;
          }
          case "StrongEmphasis":
          case "Emphasis":
            if (!inlineRaw(node)) {
              for (const mark of children(node, "EmphasisMark")) out.push(hide.range(mark.from, mark.to));
            }
            return;
          case "Strikethrough":
          case "Highlight": {
            const marks = children(node, name + "Mark");
            if (!inlineRaw(node)) {
              for (const mark of marks) out.push(hide.range(mark.from, mark.to));
            }
            if (name === "Highlight" && marks.length === 2) out.push(markOf("cm-highlight").range(marks[0].to, marks[1].from));
            return;
          }
          case "HTMLTag": {
            const info = parseInlineHtmlTag(state.sliceDoc(node.from, node.to));
            if (!info) return;
            const line = state.doc.lineAt(node.from).number;
            if (!info.close) {
              inlineHtml.push({ tag: info.tag, from: node.from, to: node.to, line });
              return;
            }
            for (let idx = inlineHtml.length - 1; idx >= 0; idx--) {
              if (inlineHtml[idx].tag !== info.tag || inlineHtml[idx].line !== line) continue;
              const open = inlineHtml.splice(idx, 1)[0];
              const editing = inlineRaw({ from: open.from, to: node.to });
              if (!editing && info.tag === "sup" && /^\d+$/.test(state.sliceDoc(open.to, node.from))) {
                const note = superscriptNote(state.doc, open.from);
                if (note) {
                  out.push(Decoration.replace({ widget: note }).range(open.from, node.to));
                  return;
                }
              }
              if (!editing) out.push(hide.range(open.from, open.to));
              if (node.from > open.to) out.push(markOf(info.cls).range(open.to, node.from));
              if (!editing) out.push(hide.range(node.from, node.to));
              return;
            }
            return;
          }
          case "InlineCode": {
            const marks = children(node, "CodeMark");
            if (marks.length < 2) return false;
            // Shown, the backticks go inside the chip so it stays whole.
            if (inlineRaw(node)) {
              out.push(inlineCodeMark.range(node.from, node.to));
              return false;
            }
            out.push(hide.range(marks[0].from, marks[0].to));
            out.push(inlineCodeMark.range(marks[0].to, marks[1].from));
            out.push(hide.range(marks[1].from, marks[1].to));
            return false;
          }
          case "WikiLink": {
            const target = node.getChild("WikiLinkTarget");
            const alias = node.getChild("WikiLinkAlias");
            const [open, close] = children(node, "WikiLinkMark");
            if (!target || !open || !close) return false;
            const shown = alias ?? target;
            const text = state.sliceDoc(target.from, target.to);
            const attrs = { "data-target": text };
            const cls = linkMissing(hooks, text, "wiki") ? "cm-wikilink cm-unresolved" : "cm-wikilink";
            const showRaw = inlineRaw(node);
            if (!showRaw) {
              out.push(hide.range(open.from, open.to));
              if (alias) out.push(hide.range(target.from, alias.from));
            }
            if (shown.to > shown.from) out.push(markOf(cls, attrs).range(shown.from, shown.to));
            if (!showRaw) out.push(hide.range(close.from, close.to));
            return false;
          }
          case "Embed": {
            const embed = embedOf(node, (from, to) => state.sliceDoc(from, to));
            if (!embed) return false;
            const lineInfo = state.doc.lineAt(node.from);
            const solo = state.sliceDoc(lineInfo.from, node.from).trim() === "" && state.sliceDoc(node.to, lineInfo.to).trim() === "";
            const widget = new EmbedWidget(embed.target, hooks, { size: embed.size, solo });
            const showRaw = widget.kind === "note" ? inlineRaw(node) : raw && !!openedEmbeds?.includes(lineInfo.number);
            if (showRaw) out.push(markOf("cm-embed-src").range(node.from, node.to));
            else {
              out.push(Decoration.replace({ widget }).range(node.from, node.to));
              if (aloneInQuote(state, node)) out.push(lineOf("cm-figure-media").range(lineInfo.from));
            }
            return false;
          }
          case "Image": {
            // A Markdown image (`![alt](path)` or `![alt](https://…)`), which
            // Obsidian also writes. Reference-style `![alt][ref]` stays as written.
            const image = imageOf(node, (from, to) => state.sliceDoc(from, to));
            if (!image) return false;
            const lineInfo = state.doc.lineAt(node.from);
            const showRaw = raw && !!openedEmbeds?.includes(lineInfo.number);
            if (showRaw) out.push(markOf("cm-embed-src").range(node.from, node.to));
            else {
              const solo = state.sliceDoc(lineInfo.from, node.from).trim() === "" && state.sliceDoc(node.to, lineInfo.to).trim() === "";
              out.push(Decoration.replace({ widget: new EmbedWidget(image.target, hooks, { size: image.size, markdown: true, alt: image.alt, solo }) }).range(node.from, node.to));
              if (aloneInQuote(state, node)) out.push(lineOf("cm-figure-media").range(lineInfo.from));
            }
            return false;
          }
          case "InlineMath": {
            if (inlineRaw(node)) return false;
            const formula = formulaOf(node.node, (from, to) => state.sliceDoc(from, to));
            out.push(Decoration.replace({ widget: new MathWidget(numberedTex(state, formula), formula.display) }).range(node.from, node.to));
            return false;
          }
          case "Comment":
          case "CommentBlock": // <!-- … -->, muted like %%…%%
            out.push(markOf("cm-comment").range(node.from, node.to));
            return false;
          case "FootnoteRef": {
            const label = node.getChild("FootnoteLabel");
            if (!label || inlineRaw(node)) return false;
            const name = state.sliceDoc(label.from, label.to);
            const notes = footnotesOf(state.doc);
            const widget = new FootnoteRefWidget(name, notes.numbers.get(name), notes.defs.get(name)?.text ?? null);
            out.push(Decoration.replace({ widget }).range(node.from, node.to));
            return false;
          }
          case "FootnoteDefinition": {
            // `[^label]: ` drawn as the number, as a list's marker is.
            const label = node.getChild("FootnoteLabel");
            const marks = children(node, "FootnoteMark");
            if (!label || marks.length < 2) return;
            const end = pastSpace(state, marks[1].to);
            if (inMarker(node.from, end)) return;
            const name = state.sliceDoc(label.from, label.to);
            out.push(Decoration.replace({ widget: new FootnoteNumberWidget(name, footnotesOf(state.doc).numbers.get(name)) }).range(node.from, end));
            return;
          }
          case "Link": {
            const marks = children(node, "LinkMark");
            const url = node.getChild("URL");
            if (marks.length < 2) return false;
            // `[text]` alone is a link only if a `[text]: url` line defines it;
            // otherwise (`⌘[ and ⌘]`) it reads as the text it is.
            if (!url && !node.getChild("LinkLabel") && !linkDefinitions.of(state.doc).has(plain(state.sliceDoc(marks[0].to, marks[1].from)))) {
              out.push(markOf("cm-bare-link").range(node.from, node.to));
              out.push(...citationMarks(state.doc, node.from, node.to));
              return;
            }
            const textFrom = marks[0].to;
            const textTo = marks[1].from;
            const href = hrefOf(node.node, (from, to) => state.sliceDoc(from, to));
            // PDF imports sometimes wrap citations in dummy links, including [$$key$$](#).
            if (href === "#") {
              const label = state.sliceDoc(textFrom, textTo);
              if (placeholderFigure(state.doc, textFrom, label)) {
                if (!inlineRaw(node)) out.push(hide.range(node.from, textFrom), hide.range(textTo, node.to));
                return false;
              }
              const dollars = label.startsWith("$$") && label.endsWith("$$") && label.length > 4;
              const start = dollars ? textFrom + 2 : textFrom;
              const end = dollars ? textTo - 2 : textTo;
              const citations = citationMarks(state.doc, start - 1, end + 1);
              if (citations.length) {
                out.push(...citations);
                if (!inlineRaw(node)) {
                  out.push(hide.range(node.from, start), hide.range(end, node.to));
                  if (dollars) {
                    for (const sup of label.matchAll(/<sup>\+<\/sup>/gi)) {
                      const at = textFrom + sup.index;
                      out.push(hide.range(at, at + 5), markOf("cm-sup").range(at + 5, at + 6), hide.range(at + 6, at + 12));
                    }
                  }
                }
                return !dollars;
              }
            }
            const attrs = href === null ? undefined : { "data-href": href };
            const cls = href !== null && linkMissing(hooks, href, "markdown") ? "cm-link cm-unresolved" : "cm-link";
            const inFrontmatter = node.parent?.name === "Frontmatter" ? node.parent : null;
            const file = inFrontmatter && href !== null && !isUrl(href) ? FileIconWidget.of(href) : null;
            if (file) {
              out.push(Decoration.widget({ widget: file, side: -1 }).range(node.from));
              // Beside its icon a file's name has no extension.
              const shown = textTo - file.ext.length;
              if (shown > textFrom && !touches(state, active, inFrontmatter!.from, inFrontmatter!.to) && state.sliceDoc(shown, textTo).toLowerCase() === file.ext) {
                out.push(hide.range(shown, textTo));
              }
            }
            const hasImage = !!node.node.getChild("Image");
            const showRawLink = hasImage ? raw && !!openedEmbeds?.includes(state.doc.lineAt(node.from).number) : inlineRaw(node);
            if (!showRawLink) out.push(hide.range(marks[0].from, marks[0].to));
            if (textTo > textFrom) out.push(markOf(file ? `${cls} cm-prop-file` : cls, attrs).range(textFrom, textTo));
            if (!showRawLink) out.push(hide.range(marks[1].from, node.to));
            // Render inline formatting (code, emphasis, images, …) inside the link text.
            return;
          }
          case "Autolink": {
            const url = node.getChild("URL");
            const marks = children(node, "LinkMark");
            const from = url ? url.from : node.from + 1;
            const to = url ? url.to : node.to - 1;
            const href = state.sliceDoc(from, to);
            const hideMarks = !inlineRaw(node) && marks.length >= 2;
            if (hideMarks) out.push(hide.range(marks[0].from, marks[0].to));
            if (to > from) out.push(markOf("cm-link", { "data-href": href }).range(from, to));
            if (hideMarks) out.push(hide.range(marks[1].from, marks[1].to));
            return false;
          }
          case "URL": {
            const href = hrefOf(node.node, (from, to) => state.sliceDoc(from, to));
            if (href !== null && isUrl(href)) out.push(markOf("cm-link", { "data-href": href }).range(node.from, node.to));
            return false;
          }
          case "BulletList":
          case "OrderedList":
            guide(node, from, to);
            return;
          case "HeaderMark":
          case "ListMark": {
            const line = state.doc.lineAt(node.from);
            const prefix = state.sliceDoc(line.from, node.from);
            let start = line.from;
            if (prefix.trim()) {
              const quoted = /^(?:[ \t]*>[ \t]?)+/.exec(prefix);
              if (!quoted || prefix.slice(quoted[0].length).trim()) return false;
              start += quoted[0].length;
            }
            // A lone dash just below a callout title parses as a Setext underline.
            if (name === "HeaderMark") {
              if (start === line.from || line.text.slice(node.from - line.from) !== "- ") return false;
              let quote = node.parent;
              while (quote && quote.name !== "Blockquote") quote = quote.parent;
              if (!quote || !calloutOf(state.doc.lineAt(quote.from).text)) return false;
            }
            const item = node.parent;
            const task = item?.getChild("Task")?.getChild("TaskMarker");
            const kind = task ? "task" : item?.parent?.name === "OrderedList" ? "ordered" : "bullet";
            const end = pastSpace(state, (task ?? node).to);
            const depth = listDepth(node);
            const text = state.sliceDoc(node.from, node.to);
            // As Obsidian has it: a number is text as typed, and a dash too, a dot
            // drawn over it but where the cursor touches it. Neither changes
            // width, so a click moves nothing. The line hangs by about as much.
            if (!isReading && !task) {
              const hang = (node.from - start) * 0.25 + text.length * 0.5 + 0.3;
              out.push(Decoration.line({ class: "cm-list-line", attributes: { style: `--hang: ${hang.toFixed(2)}em; --list-indent: ${depth}em` } }).range(line.from));
              const dot = kind === "bullet" && !inlineRaw({ from: node.from, to: node.to });
              out.push(markOf(dot ? "cm-list-typed cm-list-dot" : "cm-list-typed").range(node.from, node.to));
              return false;
            }
            // A box still being typed (`- [ ]`, no space yet) waits for the cursor to leave.
            if (task && end === task.to && inMarker(start, end)) return false;
            const markEm = kind === "task" ? 0 : kind === "ordered" ? Math.max(1.6, text.length * 0.62 + 0.55) : 1.3;
            const width = (depth + (item?.parent ? underText(item.parent) : 0)) * INDENT_EM + markEm;
            const hang = width + (kind === "task" ? TASK_EM : 0);
            out.push(Decoration.line({ class: "cm-list-line", attributes: { style: `--hang: ${hang}em` } }).range(line.from));
            const mark = Decoration.replace({ widget: new ListMarkWidget(kind, depth, text, width) }).range(start, pastSpace(state, node.to));
            out.push(mark);
            if (task) unitMarks.push(mark);
            return false;
          }
          case "TaskMarker": {
            const task = taskState(state.sliceDoc(node.from, node.to));
            // The space after it goes too: the box's own margin spaces the text.
            const end = pastSpace(state, node.to);
            // Drawn with the cursor there too, but for one still being typed.
            if (end > node.to || !inMarker(node.parent?.parent?.getChild("ListMark")?.from ?? node.from, end)) {
              const box = Decoration.replace({ widget: new CheckboxWidget(task) }).range(node.from, end);
              out.push(box);
              unitMarks.push(box);
            }
            if (struck(task) && node.parent!.to > end) out.push(markOf("task-struck").range(end, node.parent!.to));
            return false;
          }
          case "Blockquote": {
            // A quote (app.css `.quote`): its first line carries the quote mark,
            // a `— Someone` line is its source. A callout: a box in its type's
            // colour, its first line a title band, its last closing the box.
            // A callout inside another callout renders as a nested inner box
            // using `--inner-callout` so both outer and inner hues stay intact.
            const first = state.doc.lineAt(node.from);
            const lastNumber = state.doc.lineAt(node.to).number;
            const callout = calloutOf(first.text);
            let inCallout = false;
            for (let p = node.node.parent; p; p = p.parent) {
              if (p.name === "Blockquote" && calloutOf(state.doc.lineAt(p.from).text)) {
                inCallout = true;
                break;
              }
            }
            const nested = !!callout && inCallout;
            const cls = nested
              ? `cm-callout-nested cm-callout-inner-${callout.hue}`
              : callout
                ? `cm-callout cm-callout-${callout.hue}`
                : "quote";
            const end = (n: number) =>
              callout && n === lastNumber ? (nested ? " cm-callout-nested-last" : " cm-callout-last") : "";
            const visFrom = state.doc.lineAt(Math.max(node.from, from)).number;
            const visTo = state.doc.lineAt(Math.min(node.to, to)).number;
            if (visFrom <= first.number && first.number <= visTo) {
              const firstCls = nested ? "cm-callout-nested-title" : callout ? "cm-callout-title" : "quote-first";
              out.push(lineOf(`${cls} ${firstCls}${end(first.number)}`).range(first.from));
            }
            for (let n = Math.max(first.number + 1, visFrom); n <= Math.min(lastNumber, visTo); n++) {
              const line = state.doc.line(n);
              const cite = !callout && QUOTE_CITE.exec(line.text);
              const figure = callout?.type === "figure" && /^(?:\s*>)+\s*!\[/.test(line.text) ? " cm-figure-media" : "";
              out.push(lineOf(cite ? `${cls} quote-cite` : `${cls}${end(n)}${figure}`).range(line.from));
              if (cite) out.push(markOf("quote-cite-text").range(line.from + cite[0].length, line.to));
            }
            const markTo = callout ? first.from + callout.markTo : 0;
            if (callout && visFrom <= first.number && first.number <= visTo && !inMarker(first.from + callout.markFrom, markTo, false)) {
              // Its icon, and the type's name where it has no title of its own.
              const title = new CalloutTitleWidget(callout.icon, callout.titled ? null : callout.title);
              out.push(Decoration.replace({ widget: title }).range(first.from + callout.markFrom, markTo));
            }
            return;
          }
          case "QuoteMark": {
            // As Obsidian has it: a `>` always keeps its place, unseen until the
            // cursor is on its line, so a click moves nothing.
            const end = pastSpace(state, node.to);
            const line = state.doc.lineAt(node.from);
            // A code block's fence row holds nothing else.
            if (isReading || /^[ \t>]*(?:```|~~~)/.test(line.text)) {
              out.push(hide.range(node.from, end));
              return false;
            }
            // The marks before a line's text hang in the quote's (or callout's) indent.
            if (!state.sliceDoc(line.from, node.from).trim()) {
              const marks = /^(?:[ \t]*>)+/.exec(line.text)?.[0].split(">").length ?? 2;
              out.push(Decoration.line({ class: raw ? "cm-quote-marked quote-raw" : "cm-quote-marked", attributes: { style: `--quote-marks: ${marks - 1}` } }).range(line.from));
            }
            out.push(markOf(raw ? "cm-quote-mark cm-quote-mark-on" : "cm-quote-mark").range(node.from, end));
            return false;
          }
          case "FencedCode": {
            unguided(node);
            const openLine = state.doc.lineAt(node.from);
            const closeLine = state.doc.lineAt(node.to);
            const hasOpen = node.from >= from && node.from <= to;
            const hasClose = node.to >= from && node.to <= to;
            if (hasOpen) out.push(lineOf("cm-codeblock-first").range(openLine.from));
            if (hasClose) out.push(lineOf("cm-codeblock-last").range(closeLine.from));
            // Keep both fence rows in the layout. Only the fence being edited is visible.
            const [open, close] = children(node, "CodeMark");
            // In a quote, each line's `>` goes: a click or an arrow passes over it.
            for (const quote of children(node, "QuoteMark")) {
              if (quote.to < from || quote.from > to) continue;
              const gone = hide.range(quote.from, pastSpace(state, quote.to));
              out.push(gone);
              unitMarks.push(gone);
            }
            // Each line of code numbered, from 1, in the block's own gutter.
            // Its lines only where they're drawn: a long block's off-screen
            // lines would cost every keystroke.
            const firstCode = openLine.number + 1;
            const lastCode = closeLine.number - (close && close !== open ? 1 : 0);
            const shownFrom = state.doc.lineAt(Math.max(node.from, from)).number;
            const shownTo = state.doc.lineAt(Math.min(node.to, to)).number;
            const [winFirst, winLast] = shownCodeLines(state, node.from, firstCode, lastCode);
            const decorateFenceLine = (n: number) => {
              const line = state.doc.line(n);
              out.push(codeblockLine.range(line.from));
              if (line.to > line.from && line.to - line.from <= SAMPLED_MAX) out.push(unsampled.range(line.from, line.to));
            };
            if (hasOpen) decorateFenceLine(openLine.number);
            decorateCodeLines(state, node, firstCode, Math.max(shownFrom, winFirst), Math.min(shownTo, winLast), out, from, to);
            if (close && close !== open && hasClose) decorateFenceLine(closeLine.number);
            if (hasOpen) {
              out.push(lineOf("cm-fence").range(openLine.from));
              if (open && openLine.to > open.from && !inMarker(open.from, openLine.to + 1, false)) out.push(markOf("cm-fence-hidden").range(open.from, openLine.to));
            }
            // An unclosed block (typing it) ends in code, not a fence.
            if (close && close !== open && close.from >= from && close.from <= to) {
              out.push(lineOf("cm-fence").range(state.doc.lineAt(close.from).from));
              if (close.to > close.from && !inMarker(close.from, close.to + 1, false)) out.push(markOf("cm-fence-hidden").range(close.from, close.to));
            }
            return false;
          }
          case "HorizontalRule":
            // A line across the page; its `---` only with the cursor on it.
            out.push(lineOf(raw ? "cm-hr" : "cm-hr-rule").range(state.doc.lineAt(node.from).from));
            if (!raw) out.push(hide.range(node.from, node.to));
            return false;
          case "BlockMath":
            unguided(node);
            return false; // handled by the block field
          case "Table": {
            unguided(node);
            const start = tableStart(state, node.node);
            if (start !== null && tableRenders(state, start, node.to)) return false; // the block field renders it
            lines(Math.max(node.from, from), Math.min(node.to, to), "cm-table-row");
            return;
          }
          case "Frontmatter":
            // A box of its rows; a notebook's is hidden.
            if (!frontmatterClosed(node)) return false;
            decorateFrontmatter(state, node, from, to, touches(state, active, node.from, node.to), out);
            return;
        }
      },
    });
  }
  for (const [at, xs] of guides) {
    const each = (css: (x: number) => string) => [...xs].map(css).join(", ");
    const style = `background-image: ${each(() => "linear-gradient(var(--list-guide), var(--list-guide))")}; background-position: ${each((x) => `calc(var(--list-edge) + ${x.toFixed(2)}em) 0`)}`;
    out.push(Decoration.line({ class: "cm-list-guides", attributes: { style } }).range(at));
  }
  // A plugin's replacement can't cross a line break (CodeMirror throws, and
  // the edit stops halfway): `![a⏎b](c.png)`, `[a][b⏎c]` stay as text.
  let checkLineFrom = -1;
  let checkLineTo = -1;
  const onOneLine = ({ from, to, value }: Range<Decoration>) => {
    if (!value.point || to <= from + 1) return true;
    if (from < checkLineFrom || from > checkLineTo) {
      const line = state.doc.lineAt(from);
      checkLineFrom = line.from;
      checkLineTo = line.to;
    }
    return checkLineTo >= to;
  };
  return { decorations: Decoration.set(out.filter(onOneLine), true), unitMarks: Decoration.set(unitMarks, true), markers };
}

/** Inline decorations for `ranges` (the viewport). */
export function buildPreview(state: EditorState, ranges: readonly { from: number; to: number }[]): DecorationSet {
  return buildPreviewWithMarkers(state, ranges).decorations;
}

type Span = { from: number; to: number };
type MarkerSpan = Span & { exclusiveEnd?: boolean };

/** Block decorations, and where the blocks are that the selection can show raw. */
interface BlockPreview {
  decorations: DecorationSet;
  /** Math, diagrams and HTML can reveal their source. */
  revealable: Span[];
  /** Tables: raw while a selection ends inside. */
  tables: Span[];
  /** Block math, diagrams and HTML drawn: the cursor steps past them. */
  closed: Span[];
  /** Sorted spans covering cross-block HTML (`<details>…</details>` pairs and
   *  `<style>`/`<script>` groups) where edits must fall back to full rebuild. */
  crossBlockHtml: Span[];
  /** Length of the syntax tree covered by these block decorations. */
  parsedLen: number;
}

/** The syntax nodes drawn as blocks. */
const BLOCK_NODES = new Set(["Table", "BlockMath", "FencedCode", "HTMLBlock", "Frontmatter"]);

/** Whether any of the sorted, non-overlapping `blocks` overlaps `[from, to]`. */
function overlaps(blocks: readonly Span[], from: number, to: number): boolean {
  const i = firstIndex(blocks.length, (i) => blocks[i].to >= from);
  return i < blocks.length && blocks[i].from <= to;
}

/** The closed blocks after `tr` (none when the preview was off, in raw view). */
const closedAfter = (tr: Transaction): readonly Span[] => {
  const closed = tr.startState.field(blockField, false)?.closed ?? [];
  if (!tr.docChanged || !closed.length) return closed;
  return closed.map((b) => ({ from: tr.changes.mapPos(b.from, 1), to: tr.changes.mapPos(b.to, -1) }));
};

/** A selection made inside a block (find's), which opens it. */
const within = (r: SelectionRange, block: Span, tr: Transaction) => !r.empty && !tr.isUserEvent("select.pointer") && block.from <= r.from && r.to <= block.to;

/** The closed block holding `pos` after `changes`, if any. */
function holdingMapped(blocks: readonly Span[], changes: ChangeDesc | null, pos: number): Span | undefined {
  const block = blocks[firstIndex(blocks.length, (i) => mapped(changes, blocks[i].to, -1) >= pos)];
  if (!block) return undefined;
  const from = mapped(changes, block.from, 1);
  return from <= pos ? { from, to: mapped(changes, block.to, -1) } : undefined;
}

/** The blocks drawn before `tr` that stay drawn: all but the one a <> button
 *  (`openSource`) or find opens. One showing its source (opened, or being
 *  typed) stays so while the selection is on it; arrow keys and clicks never
 *  open one. None after reading view, where every block is drawn. */
function keptClosed(tr: Transaction): readonly Span[] | null {
  if (tr.startState.facet(reading)) return null;
  const closed = closedAfter(tr);
  const selection = tr.selection;
  if (!selection || !closed.length) return closed;
  const opening = tr.effects.some((e) => e.is(openSource));
  if (!opening && selection.ranges.every((r) => r.empty)) return closed;
  let opened: Set<number> | null = null;
  for (const r of selection.ranges) {
    const idx = firstIndex(closed.length, (i) => closed[i].to >= r.head);
    const b = closed[idx];
    if (b && b.from <= r.head && (opening || within(r, b, tr))) {
      (opened ??= new Set()).add(idx);
    }
  }
  return opened ? closed.filter((_, i) => !opened.has(i)) : closed;
}

/** A cursor that lands on a closed block (arrowing onto it, a click above or
 *  below it) goes past it: on along the way it was going, or for a click, to
 *  the nearer side. The end of a selection steps past it the same way. */
const stepPastClosed = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.effects.some((e) => e.is(openSource)) || tr.startState.facet(reading)) return tr;
  const rawClosed = tr.startState.field(blockField, false)?.closed;
  if (!rawClosed?.length) return tr;
  const changes = tr.docChanged ? tr.changes : null;
  const doc = tr.newDoc;
  const pointer = tr.isUserEvent("select.pointer");
  const old = tr.startState.selection;
  let moved = false;
  const ranges = tr.selection.ranges.map((r, i) => {
    const block = holdingMapped(rawClosed, changes, r.head);
    // A selection made inside one (find's) opens it instead (keptClosed).
    if (!block || within(r, block, tr)) return r;
    const was = tr.changes.mapPos((old.ranges[i] ?? old.main).head);
    const before = block.from > 0 ? block.from - 1 : null;
    const after = block.to < doc.length ? block.to + 1 : null;
    const onward = pointer ? r.head - block.from > block.to - r.head : r.head >= was;
    const head = (onward ? (after ?? before) : (before ?? after)) ?? r.head;
    if (head === r.head) return r;
    moved = true;
    return r.empty ? EditorSelection.cursor(head) : EditorSelection.range(r.anchor, head);
  });
  return moved ? [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex), sequential: true }] : tr;
});

/** Block-level decorations (rendered `$$…$$`, ```mermaid diagrams, tables,
 *  a notebook's hidden frontmatter). CodeMirror requires these to come from a state field, not a
 *  view plugin. */
export function blockDecorations(state: EditorState): DecorationSet {
  return blockPreview(state, state.field(blockField, false)?.closed ?? null).decorations;
}

/** Shared block collector for full (`bounds === null`) and incremental
 *  (`bounds !== null`) block decoration passes. When `bounds` is non-null, a
 *  cross-block `<details>` / `<style>` / `<script>` HTML block sets `aborted`
 *  so the caller falls back to a full pass. */
function collectBlocks(
  state: EditorState,
  kept: readonly Span[] | null,
  bounds: { from: number; to: number } | null,
) {
  const active = activeLines(state);
  const hooks = state.facet(previewHooks);
  // A note's ```manim, ```html and ```svg draw; a notebook's stay cells.
  const note = hooks?.notePath?.() ?? "";
  const inNote = !!note && !isNotebook(note);
  const out: Range<Decoration>[] = [];
  const revealable: Span[] = [];
  const tables: Span[] = [];
  const closed: Span[] = [];
  const block = (widget: WidgetType, from: number, to: number) =>
    out.push(Decoration.replace({ widget, block: true }).range(from, to));
  /** A diagram, maths or HTML: drawn unless it shows its source with the selection on it. */
  const drawn = (from: number, to: number) => {
    revealable.push({ from, to });
    if (touches(state, active, from, to) && !overlaps(kept ?? [], from, to)) return false;
    closed.push({ from, to });
    return true;
  };
  /** An SVG that can't render stays its source, marked Error on its first line. */
  const failed = (from: number, reason: string) => out.push(Decoration.widget({ widget: new RenderErrorWidget(reason), side: 1 }).range(state.doc.lineAt(from).to));
  /** The note's own blocks of HTML (not those inside a list or quote). */
  const html: (Span & { text: string })[] = [];
  const crossBlockHtml: Span[] = [];
  let aborted = false;
  syntaxTree(state).iterate({
    from: bounds?.from,
    to: bounds?.to,
    enter: (ref) => {
      if (aborted) return false;
      if (ref.name === "Document") return;
      if (bounds && (ref.from > bounds.to || ref.to < bounds.from)) return false;
      if (!BLOCK_NODES.has(ref.name)) return holdsBlocks(ref.name) ? undefined : false;
      if (ref.name === "HTMLBlock") {
        if (ref.node.parent?.name === "Document") {
          const text = state.sliceDoc(ref.from, ref.to);
          if (bounds && crossesBlocks(text)) aborted = true;
          else html.push({ from: ref.from, to: ref.to, text });
        }
        return false;
      }
      if (ref.name === "Table") {
        const start = tableStart(state, ref.node);
        if (start === null) return false;
        tables.push({ from: start, to: ref.to });
        if (tablesMod.value && tableRenders(state, start, ref.to)) {
          const callout = start === ref.from ? null : ref.node.parent?.to === ref.to ? "last" : "body";
          block(new tablesMod.value.TableWidget(state.sliceDoc(start, ref.to), hooks, callout), start, ref.to);
        } else if (!tablesMod.value) void loadTables().catch(() => {});
        return false;
      }
      if (ref.name === "Frontmatter") {
        // A notebook's stays out of sight.
        if (isNotebook(note) && frontmatterClosed(ref.node)) {
          closed.push({ from: ref.from, to: ref.to });
          out.push(Decoration.replace({ block: true }).range(ref.from, ref.to));
        }
        return false;
      }
      if (ref.name === "FencedCode") {
        // Each that can't be drawn stays code (cells.ts marks it Error).
        if (ref.node.getChildren("CodeMark").length < 2) return false;
        const slice = (from: number, to: number) => state.sliceDoc(from, to);
        const rawLang = languageOf(ref.node, slice);
        const maybeManim = inNote && !!hooks?.renderScene && (rawLang === "manim" || isPython(rawLang));
        if (rawLang !== "mermaid" && !maybeManim && !(inNote && (rawLang === "html" || rawLang === "svg"))) return false;
        const codeNode = ref.node.getChild("CodeText");
        const code = codeNode ? slice(codeNode.from, codeNode.to) : "";
        const language = drawnAs(rawLang, () => code, note);
        if (language === "mermaid") {
          // Keep invalid diagrams in the tracked ranges so editing or undo can make them renderable again.
          if (diagramFails(code)) revealable.push({ from: ref.from, to: ref.to });
          else if (drawn(ref.from, ref.to)) block(new DiagramWidget(code, hooks), ref.from, ref.to);
        } else if (inNote && language === "manim" && hooks?.renderScene) {
          // Its videos (a notebook's ```manim is a cell, its videos its output).
          if (code.trim() && !sceneFails(note, code) && drawn(ref.from, ref.to)) block(new SceneWidget(code, note, hooks), ref.from, ref.to);
        } else if (inNote && (language === "html" || language === "svg")) {
          // Drawn as the note's own HTML is.
          const trimmed = code.trim();
          if (trimmed && !fencedHtmlFails(language, trimmed) && drawn(ref.from, ref.to)) block(new HtmlWidget(trimmed, null, hooks), ref.from, ref.to);
        }
        return false;
      }
      const formula = formulaOf(ref.node, (from, to) => state.sliceDoc(from, to));
      let start = ref.from;
      // Text after the closing `$$` keeps its line, without what is before it: the widget takes the lines above.
      const closing = state.doc.lineAt(ref.to);
      const after = state.sliceDoc(ref.to, closing.to);
      const end = after.trim() && closing.from > start ? closing.from - 1 : ref.to;
      let calloutClass: string | null = null;
      const calloutAncestors: { hue: string; lastLine: number }[] = [];
      for (let parent = ref.node.parent; parent; parent = parent.parent) {
        if (parent.name !== "Blockquote") continue;
        const callout = calloutOf(state.doc.lineAt(parent.from).text);
        if (callout) calloutAncestors.push({ hue: callout.hue, lastLine: state.doc.lineAt(parent.to).number });
      }
      if (calloutAncestors.length) {
        const refLast = state.doc.lineAt(end).number;
        const outer = calloutAncestors[calloutAncestors.length - 1];
        const parts = [`cm-callout cm-callout-${outer.hue}${refLast === outer.lastLine ? " cm-callout-last" : ""}`];
        if (calloutAncestors.length > 1) {
          const inner = calloutAncestors[0];
          parts.push(`cm-callout-nested cm-callout-inner-${inner.hue}${refLast === inner.lastLine ? " cm-callout-nested-last" : ""}`);
        }
        calloutClass = parts.join(" ");
        // From the line's start, its `>` too: left out, they'd stay an empty
        // line over the formula, closing the callout's box above it.
        const line = state.doc.lineAt(ref.from);
        if (/^[ \t>]*$/.test(state.sliceDoc(line.from, ref.from))) start = line.from;
      }
      if (!drawn(start, ref.to)) return false;
      block(new MathWidget(numberedTex(state, formula), true, true, calloutClass), start, end);
      if (end < ref.to) out.push(hide.range(end + 1 + /^[ \t]*/.exec(closing.text)![0].length, ref.to + /^\s*/.exec(after)![0].length));
      return false;
    },
  });
  if (aborted || !html.length) return { out, revealable, tables, closed, crossBlockHtml, aborted };
  // Each block of HTML shows rendered; a `<details>` takes in everything up to
  // the `</details>` closing it, its body Markdown. Raw with the cursor in it.
  // The pairs are found in one pass, so `<details>` never closed don't make
  // it quadratic.
  const closeAt = new Int32Array(html.length).fill(-1);
  const detailsStack: { idx: number; depth: number }[] = [];
  html.forEach(({ text }, i) => {
    const delta = detailsDepth(text);
    if (opensDetails(text)) {
      detailsStack.push({ idx: i, depth: delta });
    } else if (detailsStack.length && delta !== 0) {
      const top = detailsStack[detailsStack.length - 1];
      top.depth += delta;
      if (top.depth <= 0 && closesDetails(text)) {
        closeAt[top.idx] = i;
        detailsStack.pop();
      }
    }
  });
  for (let i = 0; i < html.length; i++) {
    const { from, text } = html[i];
    let to = html[i].to;
    let crossBlock = crossesBlocks(text);
    if (htmlSvgFails(text)) {
      if (crossBlock) crossBlockHtml.push({ from, to });
      failed(from, svgError(text.trim()) ?? PLAIN_ERROR);
      continue;
    }
    let markdown: string | null = null;
    const j = closeAt[i];
    if (j > i) {
      markdown = (state.sliceDoc(to, html[j].from) + beforeDetailsClose(html[j].text)).trim();
      to = html[j].to;
      i = j;
      crossBlock = true;
    }
    // A <style> or <script> just after the HTML is part of it.
    while (markdown === null && i + 1 < html.length && !state.sliceDoc(to, html[i + 1].from).trim() && onlyStyleOrScript(html[i + 1].text)) {
      to = html[++i].to;
      crossBlock = true;
    }
    if (crossBlock) crossBlockHtml.push({ from, to });
    // A <details> draws its opening block as HTML; its body only as the Markdown.
    if (drawn(from, to)) block(new HtmlWidget(markdown === null ? state.sliceDoc(from, to) : text, markdown, hooks), from, to);
  }
  revealable.sort((a, b) => a.from - b.from);
  closed.sort((a, b) => a.from - b.from);
  return { out, revealable, tables, closed, crossBlockHtml, aborted };
}

/** `kept`: the blocks drawn before that stay drawn under the selection. */
function blockPreview(state: EditorState, kept: readonly Span[] | null): BlockPreview {
  const { out, revealable, tables, closed, crossBlockHtml } = collectBlocks(state, kept, null);
  return { decorations: Decoration.set(out, true), revealable, tables, closed, crossBlockHtml, parsedLen: syntaxTree(state).length };
}

/** Replace spans overlapping `[rangeFrom, rangeTo]` in sorted `prev` with sorted `fresh`. */
function spliceSpans(prev: readonly Span[], rangeFrom: number, rangeTo: number, fresh: readonly Span[]): Span[] {
  const out: Span[] = [];
  let inserted = false;
  for (let i = 0; i < prev.length; i++) {
    const s = prev[i];
    if (s.to < rangeFrom) {
      out.push(s);
    } else if (s.from > rangeTo) {
      if (!inserted) {
        for (let j = 0; j < fresh.length; j++) out.push(fresh[j]);
        inserted = true;
      }
      out.push(s);
    }
  }
  if (!inserted) {
    for (let j = 0; j < fresh.length; j++) out.push(fresh[j]);
  }
  return out;
}

/** Rebuild block decorations only for top-level blocks overlapping `[dirtyFrom, dirtyTo]`,
 *  splicing into `prev` (already mapped through `tr.changes` if any). Returns `null` if
 *  a cross-block HTML element is encountered and a full rebuild is needed for `<details>` pairing. */
function blockPreviewRange(
  state: EditorState,
  prev: BlockPreview,
  dirtyFrom: number,
  dirtyTo: number,
  kept: readonly Span[] | null,
): BlockPreview | null {
  const tree = syntaxTree(state);
  const top = tree.topNode;
  let rangeFrom = dirtyFrom;
  let rangeTo = dirtyTo;
  const first = top.childBefore(dirtyFrom) ?? top.childAfter(dirtyFrom);
  if (first && first.to >= dirtyFrom && first.from < rangeFrom) rangeFrom = first.from;
  const last = top.childAfter(dirtyTo) ?? top.childBefore(dirtyTo);
  if (last && last.from <= dirtyTo && last.to > rangeTo) rangeTo = last.to;
  // Also cover any previous span that overlaps [rangeFrom, rangeTo] so partial overlaps don't duplicate.
  for (const list of [prev.revealable, prev.tables, prev.closed]) {
    for (let i = firstIndex(list.length, (i) => list[i].to >= rangeFrom); i < list.length && list[i].from <= rangeTo; i++) {
      if (list[i].from < rangeFrom) rangeFrom = list[i].from;
      if (list[i].to > rangeTo) rangeTo = list[i].to;
    }
  }

  const treeLen = tree.length;
  const collectTo = Math.min(rangeTo, treeLen);
  const { out, revealable, tables, closed, aborted } =
    rangeFrom <= collectTo
      ? collectBlocks(state, kept, { from: rangeFrom, to: collectTo })
      : { out: [], revealable: [], tables: [], closed: [], aborted: false };
  if (aborted) return null;
  return {
    decorations: prev.decorations.update({
      filter: (from, to) => to < rangeFrom || from > rangeTo,
      filterFrom: rangeFrom,
      filterTo: rangeTo,
      add: out,
      sort: true,
    }),
    revealable: spliceSpans(prev.revealable, rangeFrom, rangeTo, revealable),
    tables: spliceSpans(prev.tables, rangeFrom, rangeTo, tables),
    closed: spliceSpans(prev.closed, rangeFrom, rangeTo, closed),
    crossBlockHtml: prev.crossBlockHtml,
    parsedLen: treeLen,
  };
}

/** Whether a transaction changes what the preview shows: the text, the
 *  selection (its lines show raw), a held pointer, the first touch, the parse, or the config
 *  (a view switch, where reading view renders every line, or new hooks). */
const previewStale = (tr: Transaction) =>
  tr.docChanged || !!tr.selection || tr.reconfigured || holdChanged(tr) || syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
  tr.state.field(untouched, false) !== tr.startState.field(untouched, false);

const diagramRedrawn = (tr: Transaction) => tr.effects.some((e) => e.is(diagramFailed) || e.is(diagramSized) || e.is(tablesLoaded));

/** Sorted, non-overlapping spans: index of the span strictly containing `pos`, or -1. */
function indexStrictlyInside(blocks: readonly Span[], pos: number): number {
  const i = firstIndex(blocks.length, (i) => blocks[i].to > pos);
  return i < blocks.length && blocks[i].from < pos ? i : -1;
}

/** Whether any non-empty selection range starts or ends strictly inside a table. */
function hasTableHit(state: EditorState, tables: readonly Span[]): boolean {
  for (const r of state.selection.ranges) {
    if (!r.empty && (indexStrictlyInside(tables, r.from) >= 0 || indexStrictlyInside(tables, r.to) >= 0)) return true;
  }
  return false;
}

/** Whether the set of tables switched from rendered to raw is identical between two states. */
function sameTableSelectionWith(a: EditorState, b: EditorState, tables: readonly Span[]): boolean {
  if (!tables.length) return true;
  const readA = a.facet(reading);
  const readB = b.facet(reading);
  if (readA && readB) return true;
  if (readA !== readB) return false;
  const hitA = hasTableHit(a, tables);
  const hitB = hasTableHit(b, tables);
  if (!hitA && !hitB) return true;
  if (hitA !== hitB) return false;
  const collect = (state: EditorState) => {
    const set = new Set<number>();
    for (const r of state.selection.ranges) {
      if (r.empty) continue;
      const i = indexStrictlyInside(tables, r.from);
      if (i >= 0) set.add(i);
      const j = indexStrictlyInside(tables, r.to);
      if (j >= 0) set.add(j);
    }
    return set;
  };
  const sa = collect(a);
  const sb = collect(b);
  if (sa.size !== sb.size) return false;
  for (const idx of sa) if (!sb.has(idx)) return false;
  return true;
}

/** Whether a selection-only transaction leaves every table's and revealable block's
 *  rendered/raw state unchanged. */
function sameBlockReveal(tr: Transaction, blocks: BlockPreview): boolean {
  if (!sameTableSelectionWith(tr.startState, tr.state, blocks.tables)) return false;
  const kept = keptClosed(tr);
  if (!kept || kept.length !== blocks.closed.length) return false;
  const selA = liveSelection(tr.startState);
  const selB = liveSelection(tr.state);
  if (selA === selB) return true;
  if (!selA || !selB) return false;
  if (!blocks.revealable.length) return true;
  const activeA = activeLines(tr.startState);
  const activeB = activeLines(tr.state);
  const doc = tr.state.doc;
  const revealable = blocks.revealable;
  const checkSelection = (sel: EditorSelection) => {
    for (const r of sel.ranges) {
      const rangeFrom = doc.lineAt(r.from).from;
      const rangeTo = doc.lineAt(r.to).to;
      for (let i = firstIndex(revealable.length, (i) => revealable[i].to >= rangeFrom); i < revealable.length; i++) {
        const b = revealable[i];
        if (b.from > rangeTo) break;
        if (overlaps(blocks.closed, b.from, b.to)) continue;
        if (touches(tr.startState, activeA, b.from, b.to) !== touches(tr.state, activeB, b.from, b.to)) return false;
      }
    }
    return true;
  };
  return checkSelection(selA) && checkSelection(selB);
}

/** Whether `tr` makes a note's code block draw as something else: a manim
 *  import and scene typed or pasted into its Python, or taken out. */
function drawsOtherwise(tr: Transaction): boolean {
  const note = notePath(tr.state);
  if (!note || isNotebook(note)) return false;
  return drawnAcross(tr, note, (before, after) => before !== after);
}

function mapBlocks(blocks: BlockPreview, changes: ChangeDesc): BlockPreview {
  const move = (b: Span) => ({ from: changes.mapPos(b.from), to: changes.mapPos(b.to, 1) });
  return {
    decorations: blocks.decorations.map(changes),
    revealable: blocks.revealable.map(move),
    tables: blocks.tables.map(move),
    closed: blocks.closed.map(move),
    crossBlockHtml: blocks.crossBlockHtml.map(move),
    parsedLen: changes.mapPos(blocks.parsedLen),
  };
}

/** Whether `state` has any block-preview node intersecting the lines of `[from, to]`. */
function hasBlockNear(state: EditorState, from: number, to: number): boolean {
  const start = state.doc.lineAt(Math.max(0, from)).from;
  const end = state.doc.lineAt(Math.min(state.doc.length, to)).to;
  let found = false;
  syntaxTree(state).iterate({
    from: start,
    to: end,
    enter: (ref) => {
      if (found) return false;
      if (BLOCK_NODES.has(ref.name)) {
        found = true;
        return false;
      }
      return holdsBlocks(ref.name) ? undefined : false;
    },
  });
  return found;
}

/** Whether `state`'s selection shows any of `blocks` raw. */
function revealsBlock(state: EditorState, blocks: BlockPreview): boolean {
  const selection = liveSelection(state);
  if (!selection) return false;
  const { doc } = state;
  for (const r of selection.ranges) {
    const [from, to] = [doc.lineAt(r.from).from, doc.lineAt(r.to).to];
    if (overlaps(blocks.revealable, from, to)) return true;
  }
  return !state.facet(reading) && hasTableHit(state, blocks.tables);
}

/** Whether `tr` only changed lines outside any block-preview node (both before
 *  and after the edit), so existing block decorations can simply be mapped. */
function editOutsideBlocks(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  let safe = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    if (hasBlockNear(tr.startState, fromA, toA) || hasBlockNear(tr.state, fromB, toB)) safe = false;
  });
  return safe;
}

/** The blocks are rebuilt when the preview may have changed; a selection
 *  that moves without coming to or leaving a block that shows raw under it
 *  (most cursor moves) leaves them as they are, and so does typing or adding
 *  lines in a paragraph or heading outside any block, which moves them. */
const blockField = StateField.define<BlockPreview>({
  create: (state) => blockPreview(state, null),
  update: (blocks, tr) => {
    // A diagram that couldn't be drawn shows as code: only the blocks change.
    if (diagramRedrawn(tr)) return blockPreview(tr.state, keptClosed(tr));
    if (!previewStale(tr)) return blocks;
    const selectionOnly = !tr.docChanged && !tr.reconfigured && syntaxTree(tr.state) === syntaxTree(tr.startState);
    if (selectionOnly && !tr.effects.some((e) => e.is(openSource)) && sameBlockReveal(tr, blocks)) return blocks;
    // An equation numbered or labelled anew renumbers those after it.
    if (numberingKey(tr.state) !== numberingKey(tr.startState)) return blockPreview(tr.state, keptClosed(tr));
    const newTreeLen = syntaxTree(tr.state).length;
    const prevParsedLen = tr.docChanged ? tr.changes.mapPos(blocks.parsedLen) : blocks.parsedLen;
    if (
      (editStaysInline(tr) || (!tr.reconfigured && editOutsideBlocks(tr))) &&
      newTreeLen === prevParsedLen &&
      !holdChanged(tr) &&
      !revealsBlock(tr.startState, blocks) &&
      !drawsOtherwise(tr)
    ) {
      const moved = mapBlocks(blocks, tr.changes);
      if (!revealsBlock(tr.state, moved)) return moved;
    }
    // Incremental update for local edits, selection moves, or partial-parse
    // horizons (notes >= 100 KB where `markdownTypingBudget` stops parsing before EOF)
    // as long as the dirty range does not touch any cross-block HTML span.
    if (!tr.reconfigured) {
      let dirtyFrom = tr.state.doc.length;
      let dirtyTo = 0;
      const include = (from: number, to: number) => {
        if (from < dirtyFrom) dirtyFrom = from;
        if (to > dirtyTo) dirtyTo = to;
      };
      if (tr.docChanged) {
        tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => include(fromB, toB));
      }
      if (newTreeLen !== prevParsedLen) {
        include(Math.min(prevParsedLen, newTreeLen), Math.max(prevParsedLen, newTreeLen));
      }
      const addSel = (sel: EditorSelection | null, map: boolean) => {
        if (!sel) return;
        for (const r of sel.ranges) {
          const from = map ? tr.changes.mapPos(r.from) : r.from;
          const to = map ? tr.changes.mapPos(r.to, 1) : r.to;
          include(tr.state.doc.lineAt(from).from, tr.state.doc.lineAt(to).to);
        }
      };
      addSel(liveSelection(tr.startState), tr.docChanged);
      addSel(liveSelection(tr.state), false);
      if (dirtyFrom <= dirtyTo) {
        const base = tr.docChanged ? mapBlocks(blocks, tr.changes) : blocks;
        if (!overlaps(base.crossBlockHtml, Math.max(0, dirtyFrom - 2), dirtyTo + 2)) {
          const partial = blockPreviewRange(tr.state, base, dirtyFrom, dirtyTo, keptClosed(tr));
          if (partial) return partial;
        }
      }
    }
    return blockPreview(tr.state, keptClosed(tr));
  },
  provide: (f) => EditorView.decorations.from(f, (blocks) => blocks.decorations),
});

/** The blocks drawn in place of their code (null with no preview, in raw view). */
export const drawnBlocks = (state: EditorState): readonly Span[] | null => state.field(blockField, false)?.closed ?? null;

/** Whether both states render/reveal the exact same set of tables. */
function sameTableSelection(a: EditorState, b: EditorState): boolean {
  const tablesA = a.field(blockField, false)?.tables ?? [];
  const tablesB = b.field(blockField, false)?.tables ?? [];
  if (tablesA !== tablesB) return false;
  return sameTableSelectionWith(a, b, tablesA);
}

/** The same typed markers to keep raw (none on either line, mostly). */
const sameTyped = (a: Typed | undefined, b: Typed | undefined) => a?.ranges === b?.ranges || (!a?.ranges.length && !b?.ranges.length);

/** Whether `pos` sits on an interior code line of a fenced block (never on an
 *  opening or closing fence), where cursor movement never toggles any inline
 *  Markdown or fence-visibility decoration. */
function inCodeInterior(state: EditorState, pos: number): boolean {
  const fence = fenceAt(state, pos, 1);
  if (!fence) return false;
  const line = state.doc.lineAt(pos).number;
  const open = state.doc.lineAt(fence.from).number;
  const close = state.doc.lineAt(fence.to).number;
  return line > open && (line < close || !isFenceClosed(fence));
}

/** Whether two states have the exact same set of raw (cursor-touched) lines. */
function sameActiveLines(a: EditorState, b: EditorState): boolean {
  const sa = liveSelection(a);
  const sb = liveSelection(b);
  if (sa === sb) return true;
  if (!sa || !sb) return false;
  if (sa.ranges.length === 1 && sb.ranges.length === 1) {
    const [ra, rb] = [sa.ranges[0], sb.ranges[0]];
    if (a.doc.lineAt(ra.from).number === b.doc.lineAt(rb.from).number && a.doc.lineAt(ra.to).number === b.doc.lineAt(rb.to).number) {
      return true;
    }
    return ra.empty && rb.empty && inCodeInterior(a, ra.head) && inCodeInterior(b, rb.head);
  }
  return activeLines(a).equals(activeLines(b));
}

/** Whether every recorded inline marker keeps the same raw/rendered state. */
function sameMarkerOverlap(a: EditorState, b: EditorState, markers: readonly MarkerSpan[]): boolean {
  if (markers.length === 0) return true;
  const sa = liveSelection(a);
  const sb = liveSelection(b);
  if (sa === sb) return true;
  const hit = (sel: EditorSelection | null, m: MarkerSpan) =>
    !!sel && sel.ranges.some((r) => (m.exclusiveEnd ? r.from < m.to : r.from <= m.to) && r.to >= m.from);
  for (const m of markers) if (hit(sa, m) !== hit(sb, m)) return false;
  return true;
}

/** A selection moved without changing which lines show raw or crossing any
 *  inline marker (e.g., arrowing along a line, or dragging with pointer held):
 *  what's drawn stays identical, so skip rebuilding viewport decorations. */
const inlineKept = (tr: Transaction, markers: readonly MarkerSpan[]) =>
  !tr.docChanged && !tr.reconfigured && syntaxTree(tr.state) === syntaxTree(tr.startState) &&
  sameActiveLines(tr.startState, tr.state) &&
  sameEmbedLines(tr.startState, tr.state) &&
  sameTyped(tr.state.field(typedHere, false), tr.startState.field(typedHere, false)) &&
  sameTableSelection(tr.startState, tr.state) &&
  sameMarkerOverlap(tr.startState, tr.state, markers);

/** A single caret typing in plain prose can move the surrounding preview
 *  without resolving every visible link and widget again. Check both parses:
 *  even a letter can complete a link or turn a paragraph into a list. */
function plainTyping(u: ViewUpdate): boolean {
  if (u.viewportMoved || u.transactions.length !== 1 || !u.docChanged) return false;
  const tr = u.transactions[0];
  if (!tr.isUserEvent("input.type") || tr.effects.length || !editStaysInline(tr)) return false;
  // A background parse advancing into the viewport needs new decorations.
  if (syntaxTree(u.state).length < u.view.viewport.to ||
      syntaxTree(u.startState).length < u.view.viewport.to - (u.state.doc.length - u.startState.doc.length)) return false;
  for (const state of [u.startState, u.state]) {
    const sel = liveSelection(state);
    if (sel !== state.selection || sel.ranges.length !== 1 || !sel.main.empty) return false;
    const at = sel.main.head;
    const line = state.doc.lineAt(at);
    if (at <= line.from || line.text.includes("^") || line.text.includes("[") || hasCrossReference(line.text)) return false;
    const node = syntaxTree(state).topNode.childBefore(at);
    if (node?.name !== "Paragraph" || node.firstChild || node.to < at) return false;
  }
  let atCaret = false;
  tr.changes.iterChangedRanges((from, to, _start, end) => {
    atCaret = from === to && from === u.startState.selection.main.head && end === u.state.selection.main.head;
  });
  return atCaret;
}

/** Incrementally update only the newly shown/hidden lines of scrolled code
 *  windows, leaving all unchanged lines and prose/math/links untouched. */
function updateScrolledCode(
  preview: ReturnType<typeof buildPreviewWithMarkers>,
  state: EditorState,
  oldVp: { from: number; to: number },
  newVp: { from: number; to: number },
  moved: readonly ScrolledWindow[],
): ReturnType<typeof buildPreviewWithMarkers> | null {
  let decorations = preview.decorations;
  for (const { window: { from, first }, gone, shown } of scrolledLines(state.doc, oldVp, newVp, moved)) {
    const node = fenceAt(state, from, 1);
    if (node?.from !== from) return null;
    const add: Range<Decoration>[] = [];
    for (const [a, b] of shown) decorateCodeLines(state, node, first, a, b, add, newVp.from, newVp.to);
    decorations = replaceLines(decorations, state.doc, gone, add);
  }
  return { ...preview, decorations };
}

const inlinePlugin = ViewPlugin.fromClass(
  class {
    preview: ReturnType<typeof buildPreviewWithMarkers>;
    lastViewport: { from: number; to: number };
    constructor(view: EditorView) {
      this.preview = buildPreviewWithMarkers(view.state, renderedRanges(view));
      this.lastViewport = { from: view.viewport.from, to: view.viewport.to };
    }
    update(u: ViewUpdate) {
      const vp = u.view.viewport;
      const windowsChanged = codeWindows(u.state) !== codeWindows(u.startState);
      if (!windowsChanged && plainTyping(u)) {
        const { decorations, unitMarks, markers } = this.preview;
        const at = u.startState.selection.main.head;
        const shift = u.state.doc.length - u.startState.doc.length;
        this.preview = {
          decorations: decorations.map(u.changes),
          unitMarks: unitMarks.map(u.changes),
          markers: markers.map((m) => m.from < at ? m : { ...m, from: m.from + shift, to: m.to + shift }),
        };
        this.lastViewport = { from: vp.from, to: vp.to };
        return;
      }
      if (windowsChanged && !u.docChanged && !u.transactions.some(relinked)) {
        const moved = pureWindowScroll(u) ?? (
          u.transactions.every((tr) => !previewStale(tr) || inlineKept(tr, this.preview.markers))
            ? windowScrollDelta(u.startState, u.state)
            : null
        );
        if (moved && sameOuterViewport(u.state, this.lastViewport, vp, moved)) {
          const updated = moved.length ? updateScrolledCode(this.preview, u.state, this.lastViewport, vp, moved) : this.preview;
          if (updated) {
            this.preview = updated;
            this.lastViewport = { from: vp.from, to: vp.to };
            return;
          }
        }
      }
      if (
        renderedChanged(u) ||
        windowsChanged ||
        u.transactions.some((tr) => (previewStale(tr) && !inlineKept(tr, this.preview.markers)) || relinked(tr))
      ) {
        this.preview = buildPreviewWithMarkers(u.state, renderedRanges(u.view));
      }
      this.lastViewport = { from: vp.from, to: vp.to };
    }
  },
  {
    decorations: (v) => v.preview.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.preview.unitMarks ?? Decoration.none),
  },
);

/** While text is selected, the rendered blocks' buttons hide (theme.ts):
 *  their page-coloured backs would show as boxes over the selection. */
const SELECTING_ATTR: Record<string, string> = { class: "cm-selecting" };
const EMPTY_ATTR: Record<string, string> = {};
const selecting = EditorView.editorAttributes.compute(["selection"], (state): Record<string, string> =>
  state.selection.ranges.some((r) => !r.empty) ? SELECTING_ATTR : EMPTY_ATTR,
);

/** Files came, went or were renamed: the links the tables drew restyle in
 *  place (faded while their file is missing), the tables left as they are. */
const tableLinks = ViewPlugin.define(() => ({
  update(u: ViewUpdate) {
    if (!u.transactions.some(relinked)) return;
    const hooks = u.state.facet(previewHooks);
    for (const link of u.view.contentDOM.querySelectorAll<HTMLElement>(".cm-table .cm-wikilink[data-target], .cm-table .cm-link[data-href]")) {
      const wiki = link.classList.contains("cm-wikilink");
      link.classList.toggle("cm-unresolved", linkMissing(hooks, (wiki ? link.dataset.target : link.dataset.href) ?? "", wiki ? "wiki" : "markdown"));
    }
  },
}));

/** The rendering itself, without its hooks (views switch it on and off). */
export const rendering = [editorMetrics, equationNumbering, heldSelection, untouched, typedHere, openEmbedLines, holdWhilePressed, takeHiddenMarks, stepPastClosed, selecting, carryIndexes, footnoteClicks, citationClicks, crossReferenceClicks, referencePreview(previewHooks), inlinePlugin, tableLinks, blockField, codeLayers, codeScroll, codeWindow, tablesCompartment.of([]), tablesLoader];
