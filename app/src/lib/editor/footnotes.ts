// Footnotes, as Obsidian writes them: `[^label]` in the text and a
// `[^label]: text` line defining it. Live preview shows a reference as a small
// raised number (counted in the order the references come) whose tooltip is
// the footnote's text, and a definition with its number in front. ⌘-clicking a
// reference goes to its definition; ⌘-clicking a definition's number, back.
import type { Text } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { blankCode, fenceReader, hasFence, linksAsText } from "../noteText";
import { isTextWasmReady, preloadTextWasm, tryScanFootnotesWasm, tryScanSuperscriptsWasm } from "../wasm/textWasm";
import { isFollowClick } from "../platform";
import { flashLine, flashRange } from "./flash";
import { carriedIndex, changedLines, firstIndex, mapped } from "./mapped";
import { FOOTNOTE_LABEL } from "./syntax";

interface Span {
  from: number;
  to: number;
}

interface Footnotes {
  /** Each label's number: by its first reference, then unreferenced definitions in order. */
  numbers: Map<string, number>;
  /** Each label's first reference (`[^label]`). */
  refs: Map<string, Span>;
  /** Each label's definition: where its text is, its raw Markdown, and the text as plain words. */
  defs: Map<string, Definition>;
}

/** `lineFrom`: where the definition's line starts. */
type Definition = Span & { lineFrom: number; text: string; raw: string };

const REF = new RegExp(String.raw`\[\^(${FOOTNOTE_LABEL})\]`, "g");
const DEF = new RegExp(String.raw`^([ \t>]*)\[\^(${FOOTNOTE_LABEL})\]:[ \t]*`, "m");

/** Markdown taken down to its words, for a tooltip. */
export function plainText(md: string): string {
  return linksAsText(md)
    .replace(/\[\^[^\]]*\]/g, "")
    .replace(/(\*\*|__|==|~~|[*_`])/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The footnotes of `doc`. Fenced code and inline code don't count: `[^a-z]`
 *  there is a regex. */
function scanFootnotes(doc: Text): Footnotes {
  const wasm = isTextWasmReady() ? tryScanFootnotesWasm(doc.toString()) : (void preloadTextWasm(), null);
  if (wasm) {
    const notes: Footnotes = { numbers: new Map(), refs: new Map(), defs: new Map() };
    for (const ref of wasm.refs) {
      notes.refs.set(ref.label, { from: ref.from, to: ref.to });
      notes.numbers.set(ref.label, notes.numbers.size + 1);
    }
    for (const def of wasm.defs) {
      notes.defs.set(def.label, { lineFrom: def.lineFrom, from: def.from, to: def.to, raw: def.raw, text: plainText(def.raw) });
      if (!notes.numbers.has(def.label)) notes.numbers.set(def.label, notes.numbers.size + 1);
    }
    return notes;
  }
  const notes: Footnotes = { numbers: new Map(), refs: new Map(), defs: new Map() };
  const fenced = fenceReader();
  /** The definition whose text the lines being read continue. */
  let open: { def: Definition; text: string[] } | null = null;
  const close = () => {
    if (open) {
      open.def.raw = open.text.join(" ").trim();
      open.def.text = plainText(open.def.raw);
    }
    open = null;
  };
  let next = 0;
  for (const lineText of doc.iterLines()) {
    const lineFrom = next;
    const lineTo = lineFrom + lineText.length;
    next = lineTo + 1;
    if (fenced(lineText) || !lineText.trim()) {
      close();
      continue;
    }
    let from = 0;
    const hasMarker = lineText.includes("[^");
    if (!open && !hasMarker) {
      continue;
    }
    const def = hasMarker ? DEF.exec(lineText) : null;
    if (def) {
      close();
      const label = def[2];
      from = def[0].length;
      if (!notes.defs.has(label)) {
        open = { def: { lineFrom, from: lineFrom + from, to: lineTo, text: "", raw: "" }, text: [] };
        notes.defs.set(label, open.def);
      }
    }
    if (open) {
      open.text.push(lineText.slice(from));
      open.def.to = lineTo;
    }
    if (!hasMarker) {
      continue;
    }
    const text = blankCode(lineText.slice(from));
    for (const m of text.matchAll(REF)) {
      const label = m[1];
      if (notes.refs.has(label)) continue;
      const at = lineFrom + from + m.index;
      notes.refs.set(label, { from: at, to: at + m[0].length });
      notes.numbers.set(label, notes.numbers.size + 1);
    }
  }
  close();
  for (const label of notes.defs.keys()) if (!notes.numbers.has(label)) notes.numbers.set(label, notes.numbers.size + 1);
  return notes;
}

const footnotes = carriedIndex({
  scan(doc) {
    const notes = scanFootnotes(doc);
    // Both maps are in the order of the note.
    return { ...notes, refList: [...notes.refs.values()], defList: [...notes.defs.values()] };
  },
  /** A line that could create, remove or edit a fence, a reference or a
   *  definition, or one just after a definition, which it could continue. */
  touches({ index, pending, tr, fromA, toA, fromB, toB }) {
    const mayAffect = (doc: Text, from: number, to: number) => {
      const startLine = doc.lineAt(from);
      const endLine = doc.lineAt(to);
      if (doc.sliceString(Math.max(startLine.from, from - 2), Math.min(endLine.to, to + 2)).includes("[^")) return true;
      const lines = doc.sliceString(startLine.from, endLine.to);
      return hasFence(lines) || (lines.includes("[^") && DEF.test(lines));
    };
    const oldDoc = tr.startState.doc;
    if (mayAffect(oldDoc, fromA, toA) || mayAffect(tr.state.doc, fromB, toB)) return true;
    const { refList, defList } = index;
    const startA = oldDoc.lineAt(fromA).from;
    const endA = oldDoc.lineAt(toA).to;
    const ref = firstIndex(refList.length, (i) => mapped(pending, refList[i].from, 1) > endA) - 1;
    if (ref >= 0 && startA <= mapped(pending, refList[ref].to, -1)) return true;
    const def = firstIndex(defList.length, (i) => mapped(pending, defList[i].lineFrom, 1) > endA) - 1;
    if (def < 0) return false;
    const defTo = mapped(pending, defList[def].to, -1);
    return startA <= oldDoc.lineAt(Math.min(oldDoc.length, defTo + 1)).to;
  },
  move({ numbers, refs, defs }, changes) {
    const span = <S extends Span>(s: S): S => ({ ...s, from: changes.mapPos(s.from, 1), to: changes.mapPos(s.to, -1) });
    const movedRefs = new Map([...refs].map(([label, ref]) => [label, span(ref)]));
    const movedDefs = new Map([...defs].map(([label, def]) => [label, { ...span(def), lineFrom: changes.mapPos(def.lineFrom, 1) }]));
    return { numbers, refs: movedRefs, defs: movedDefs, refList: [...movedRefs.values()], defList: [...movedDefs.values()] };
  },
  empty: ({ refs, defs }) => !refs.size && !defs.size,
});

export const footnotesOf = (doc: Text): Footnotes => footnotes.of(doc);

interface SuperscriptPair {
  label: string;
  definition: number;
  references: number[];
  text: string;
  raw: string;
}

// Imported books reuse numbers. A line-leading number closes the references
// since the previous definition of that number, even beyond the parsed viewport.
function scanSuperscripts(doc: Text): Map<number, SuperscriptPair> {
  const wasm = isTextWasmReady() ? tryScanSuperscriptsWasm(doc.toString()) : (void preloadTextWasm(), null);
  if (wasm) {
    const pairs = new Map<number, SuperscriptPair>();
    for (const item of wasm) {
      const text = item.raw.match(/^<(https?:\/\/[^>]+)>[.]?$/)?.[1] ?? plainText(item.raw);
      const pair: SuperscriptPair = { label: item.label, definition: item.definition, references: item.references, text, raw: item.raw };
      pairs.set(item.definition, pair);
      for (const ref of item.references) pairs.set(ref, pair);
    }
    return pairs;
  }
  const pairs = new Map<number, SuperscriptPair>();
  const pending = new Map<string, number[]>();
  const fenced = fenceReader();
  let offset = 0;
  for (const line of doc.iterLines()) {
    const start = offset;
    offset += line.length + 1;
    if (fenced(line)) continue;
    if (!line.includes("<")) continue;
    const prose = blankCode(line);
    for (const match of prose.matchAll(/(?<!\\)<sup>(\d+)<\/sup>/gi)) {
      const label = match[1];
      const pos = start + match.index;
      const references = pending.get(label) ?? [];
      if (line.slice(0, match.index).trim()) {
        references.push(pos);
        pending.set(label, references);
        continue;
      }
      const body = line.slice(match.index + match[0].length).trim();
      if (!references.length || !body) continue;
      const text = body.match(/^<(https?:\/\/[^>]+)>[.]?$/)?.[1] ?? plainText(body);
      const pair = { label, definition: pos, references, text, raw: body };
      pairs.set(pos, pair);
      for (const ref of references) pairs.set(ref, pair);
      pending.delete(label);
    }
  }
  return pairs;
}

const sorted = (positions: Iterable<number>) => [...positions].sort((a, b) => a - b);

const superscripts = carriedIndex({
  scan(doc) {
    const pairs = scanSuperscripts(doc);
    return { pairs, positions: sorted(pairs.keys()) };
  },
  touches(edit) {
    const { before, after } = changedLines(edit);
    const mayAffect = (text: string) => /<\/?sup>/i.test(text) || hasFence(text);
    if (mayAffect(before.text) || mayAffect(after.text)) return true;
    const { pending } = edit;
    const { positions } = edit.index;
    const next = firstIndex(positions.length, (i) => mapped(pending, positions[i], 1) >= before.from);
    return next < positions.length && mapped(pending, positions[next], 1) <= before.from + before.text.length;
  },
  move({ pairs }, changes) {
    const move = (pos: number) => changes.mapPos(pos, 1);
    const moved = new Map<SuperscriptPair, SuperscriptPair>();
    for (const pair of pairs.values()) {
      if (!moved.has(pair)) moved.set(pair, { ...pair, definition: move(pair.definition), references: pair.references.map(move) });
    }
    const next = new Map([...pairs].map(([pos, pair]) => [move(pos), moved.get(pair)!]));
    return { pairs: next, positions: sorted(next.keys()) };
  },
  empty: ({ pairs }) => !pairs.size,
});

const superscriptPairs = (doc: Text) => superscripts.of(doc).pairs;

const lastSuperscript = new WeakMap<EditorView, number>();

class SuperscriptWidget extends WidgetType {
  constructor(readonly label: string, readonly preview: string | null) {
    super();
  }
  eq(other: SuperscriptWidget) {
    return this.label === other.label && this.preview === other.preview;
  }
  describe() {
    return this.preview === null ? "superscript definition " + this.label : "superscript reference " + this.label;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("sup");
    el.className = "cm-footnote-ref";
    el.textContent = this.label;
    el.addEventListener("mousedown", (event) => {
      if (!isFollowClick(event)) return;
      const doc = view.state.doc;
      const pos = view.posAtDOM(el);
      const pair = superscriptPairs(doc).get(pos);
      if (!pair) return;
      event.preventDefault();
      let target = pair.definition;
      if (pos === pair.definition) {
        const last = lastSuperscript.get(view);
        target = last !== undefined && pair.references.includes(last) ? last : pair.references[0];
      } else lastSuperscript.set(view, pos);
      flashLine(view, target);
    });
    return el;
  }
}

export function superscriptNote(doc: Text, from: number) {
  const pair = superscriptPairs(doc).get(from);
  return pair && new SuperscriptWidget(pair.label, pair.definition === from ? null : pair.text);
}

/** A footnote reference, drawn as its raised number; ⌘-hovering shows the footnote. */
export class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly number: number | undefined,
    /** The footnote's text, or null if nothing defines it. */
    readonly text: string | null,
  ) {
    super();
  }
  eq(other: FootnoteRefWidget) {
    return other.label === this.label && other.number === this.number && other.text === this.text;
  }
  describe() {
    return `footnote ${this.number ?? this.label}${this.text === null ? " missing" : ""}`;
  }
  toDOM() {
    const el = document.createElement("sup");
    el.className = this.text === null ? "cm-footnote-ref cm-unresolved" : "cm-footnote-ref";
    el.dataset.footnote = this.label;
    el.textContent = String(this.number ?? this.label);
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/** A definition's `[^label]:`, drawn as its number. */
export class FootnoteNumberWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly number: number | undefined,
  ) {
    super();
  }
  eq(other: FootnoteNumberWidget) {
    return other.label === this.label && other.number === this.number;
  }
  describe() {
    return `footnote number ${this.number ?? this.label}`;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-footnote-num";
    el.dataset.footnote = this.label;
    el.textContent = `${this.number ?? this.label}.`;
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/** Footnote reference under `pos` for rich hover previews (both `[^label]`
 *  and imported `<sup>N</sup>` footnote references). */
export function footnotePreviewAt(
  doc: Text,
  pos: number,
  side: number,
): { from: number; to: number; raw: string } | null {
  const line = doc.lineAt(pos);
  const offset = pos - line.from;
  const text = line.text;
  const blanked = blankCode(text);
  const touches = (from: number, to: number) =>
    side > 0 ? offset >= from && offset < to : side < 0 ? offset > from && offset <= to : offset >= from && offset <= to;
  if (blanked.includes("[^")) {
    const def = DEF.exec(text);
    const startCol = def ? def[0].length : 0;
    const notes = footnotesOf(doc);
    for (const m of blanked.slice(startCol).matchAll(REF)) {
      const from = startCol + m.index;
      const to = from + m[0].length;
      if (!touches(from, to)) continue;
      const label = m[1];
      const entry = notes.defs.get(label);
      if (!entry?.raw) return null;
      return { from: line.from + from, to: line.from + to, raw: entry.raw };
    }
  }
  if (blanked.includes("<")) {
    const pairs = superscriptPairs(doc);
    for (const m of blanked.matchAll(/(?<!\\)<sup>(\d+)<\/sup>/gi)) {
      const from = m.index;
      const to = from + m[0].length;
      if (!touches(from, to)) continue;
      const pair = pairs.get(line.from + from);
      if (!pair || pair.definition === line.from + from || !pair.raw) return null;
      return { from: line.from + from, to: line.from + to, raw: pair.raw };
    }
  }
  return null;
}

/** Where a click on a footnote's reference or number goes: its definition's
 *  text, or its first reference; null if there is none. */
export function footnoteTarget(doc: Text, label: string, fromRef: boolean): Span | null {
  const notes = footnotesOf(doc);
  return (fromRef ? notes.defs.get(label) : notes.refs.get(label)) ?? null;
}

/** ⌘-clicking a reference scrolls to its definition (and a definition's number
 *  back to the reference), highlighting it for a moment; the cursor stays. */
export const footnoteClicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (!isFollowClick(e)) return false;
    const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-footnote]");
    if (!el || !view.contentDOM.contains(el)) return false;
    const target = footnoteTarget(view.state.doc, el.dataset.footnote!, el.classList.contains("cm-footnote-ref"));
    e.preventDefault();
    if (!target) return true;
    const line = view.state.doc.lineAt(target.from);
    flashRange(view, line.from, Math.max(line.to, line.from + 1), [EditorView.scrollIntoView(line.from, { y: "center" })], { anchor: line.from });
    return true;
  },
});
