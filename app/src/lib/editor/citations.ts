import type { Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { blankCode, fenceReader, hasFence } from "../noteText";
import { isTextWasmReady, preloadTextWasm, tryScanCitationsWasm } from "../wasm/textWasm";
import { isFollowClick } from "../platform";
import { flashLine } from "./flash";
import { carriedIndex, changedLines, firstIndex, mapped } from "./mapped";
import { plainText } from "./footnotes";

interface Entry {
  from: number;
  text: string;
  first?: number;
}

const keyOf = (label: string) => label.replace(/<sup>\+<\/sup>|⁺/gi, "+").replace(/[ \t]/g, "");

const BIB_HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/m;
const BIB_TITLE_RE = /^(bibliography|references|works cited)$/i;
const TASK_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s/;
const BARE_BRACKET_RE = /(?<![!\\])\[([^\[\]]*\S[^\[\]]*)\](?!\]|\[|\((?!#\)))/;

// The bibliography may be far beyond the part CodeMirror has parsed.
function scanBibliography(doc: Text): Map<string, Entry> {
  const wasm = isTextWasmReady() ? tryScanCitationsWasm(doc.toString()) : (void preloadTextWasm(), null);
  if (wasm) {
    const entries = new Map<string, Entry>();
    for (const item of wasm) {
      entries.set(item.key, { from: item.from, text: plainText(item.raw), first: item.first });
    }
    return entries;
  }
  const entries = new Map<string, Entry>();
  const refs = new Map<string, number>();
  let depth = 0;
  const fenced = fenceReader();
  let offset = 0;
  for (const line of doc.iterLines()) {
    const start = offset;
    offset += line.length + 1;
    if (fenced(line)) continue;
    const heading = line.includes("#") ? BIB_HEADING_RE.exec(line) : null;
    if (heading) {
      if (BIB_TITLE_RE.test(heading[2])) depth = heading[1].length;
      else if (heading[1].length <= depth) depth = 0;
      continue;
    }
    if (!depth) {
      // Keep the first occurrence as a return target when the reader scrolls here directly.
      if (!line.includes("[")) continue;
      const prose = blankCode(line);
      for (const ref of prose.matchAll(/(?<![!\\])\[([^\[\]]+)\](?!\]|\[|\((?!#\)))/g)) {
        for (const part of ref[1].matchAll(/[^,;]+/g)) {
          const key = keyOf(part[0].replace(/\$\$/g, ""));
          if (!refs.has(key)) refs.set(key, start + ref.index + 1 + part.index);
        }
      }
      continue;
    }
    const match = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)\[([^\[\]]+)\]\s+(.+)/.exec(line);
    if (!match) continue;
    const key = keyOf(match[2]);
    if (/^[\p{L}\d][\p{L}\d.+_-]*$/u.test(key) && !entries.has(key)) {
      const from = start + match[1].length;
      entries.set(key, { from, text: plainText(match[3]), first: refs.get(key) });
    }
  }
  return entries;
}

const positionsOf = (entries: Map<string, Entry>) =>
  [...entries.values()].flatMap(({ from, first }) => (first === undefined ? [from] : [from, first])).sort((a, b) => a - b);

const minEntryFromOf = (entries: Map<string, Entry>) => {
  let min = Infinity;
  for (const { from } of entries.values()) if (from < min) min = from;
  return min;
};

const citations = carriedIndex({
  scan(doc) {
    const entries = scanBibliography(doc);
    return { entries, positions: positionsOf(entries), minEntryFrom: minEntryFromOf(entries) };
  },
  touches(edit) {
    const { entries, positions, minEntryFrom } = edit.index;
    const { before, after } = changedLines(edit);
    const beforeH = before.text.includes("#") ? BIB_HEADING_RE.exec(before.text) : null;
    const afterH = after.text.includes("#") ? BIB_HEADING_RE.exec(after.text) : null;
    const mayAffect = (text: string, h: RegExpExecArray | null, otherH: RegExpExecArray | null) => {
      if (hasFence(text)) return true;
      if (h) {
        if (BIB_TITLE_RE.test(h[2]) || text.includes("\n")) return true;
        if (entries.size > 0 && (mapped(edit.pending, minEntryFrom, 1) <= edit.toA || h[1].length !== otherH?.[1].length)) return true;
      }
      if (!text.includes("[")) return false;
      if (entries.size === 0 && !text.includes("\n") && TASK_LINE_RE.test(text)) return false;
      return BARE_BRACKET_RE.test(text);
    };
    if (mayAffect(before.text, beforeH, afterH) || mayAffect(after.text, afterH, beforeH)) return true;
    const next = firstIndex(positions.length, (i) => mapped(edit.pending, positions[i], 1) >= edit.fromA);
    return next < positions.length && mapped(edit.pending, positions[next], 1) <= edit.toA;
  },
  move({ entries }, changes) {
    const moved = new Map<string, Entry>();
    for (const [key, { from, text, first }] of entries) {
      moved.set(key, { from: changes.mapPos(from, 1), text, first: first === undefined ? undefined : changes.mapPos(first, 1) });
    }
    return { entries: moved, positions: positionsOf(moved), minEntryFrom: minEntryFromOf(moved) };
  },
  empty: ({ entries }) => !entries.size,
});

const bibliography = (doc: Text) => citations.of(doc).entries;

export function citationMarks(doc: Text, from: number, to: number) {
  const entries = bibliography(doc);
  if (!entries.size) return [];
  const label = doc.sliceString(from + 1, to - 1);
  const single = !/[,;]/.test(label);
  const marks = [];
  for (const part of label.matchAll(/[^,;]+/g)) {
    const key = keyOf(part[0]);
    const entry = entries.get(key);
    if (!entry || (entry.from === from && entry.first === undefined)) continue;
    const start = from + 1 + part.index;
    const mark = Decoration.mark({ class: "cm-citation", attributes: { "data-citation": key } });
    marks.push(single ? mark.range(from, to) : mark.range(start + part[0].search(/\S/), start + part[0].trimEnd().length));
  }
  return marks;
}

/** What the citation `key` at `pos` cites; null on the entry itself. */
export function citedText(doc: Text, key: string, pos: number): string | null {
  const entry = bibliography(doc).get(key);
  return entry && doc.lineAt(pos).from !== doc.lineAt(entry.from).from ? entry.text : null;
}

const origins = new WeakMap<EditorView, { doc: Text; key: string; pos: number }>();

export const citationClicks = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (!isFollowClick(event) || event.shiftKey || event.altKey) return false;
    const el = (event.target as HTMLElement)?.closest?.<HTMLElement>("[data-citation]");
    if (!el || !view.contentDOM.contains(el)) return false;
    const key = el.dataset.citation!;
    const doc = view.state.doc;
    const entry = bibliography(doc).get(key);
    if (!entry) return false;
    const pos = view.posAtDOM(el);
    const line = doc.lineAt(pos);
    let target = entry.from;
    if (line.from === doc.lineAt(entry.from).from) {
      const origin = origins.get(view);
      const back = origin?.doc === doc && origin.key === key ? origin.pos : entry.first;
      if (back === undefined) return false;
      target = back;
    } else {
      origins.set(view, { doc, key, pos });
    }
    event.preventDefault();
    flashLine(view, target);
    return true;
  },
});
