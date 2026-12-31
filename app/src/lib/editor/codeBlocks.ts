// A note's fenced code blocks, from its syntax tree. Nothing here draws, so
// notebook cells (cells.ts), their selection layer (codeLayers.ts) and Insert
// code block (fences.ts) share one walk.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Line, Text, Transaction } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { cellMagic } from "../notebook/cellMagic";
import { isNotebook } from "../paths";
import { isPython } from "../notebook/notebook";

export interface CodeBlock {
  readonly from: number;
  readonly to: number;
  /** The info string's first word, lowercased: what runs it. */
  readonly language: string;
  /** That word as written (`R`, not `r`). */
  readonly languageAsWritten: string;
  readonly code: string;
  /** It has its closing fence (it isn't still being typed). */
  readonly closed: boolean;
}

/** Blocks that can hold a code block; the walk skips everything else. */
export const holdsBlocks = (name: string) => name === "Document" || name === "Blockquote" || name === "ListItem" || name.endsWith("List");

/** Whether a FencedCode node has a closing fence. */
export function isFenceClosed(fence: SyntaxNode): boolean {
  const last = fence.lastChild;
  return last !== null && last.name === "CodeMark" && last.from > fence.from;
}

/** Where each of a fenced block's code lines starts, by line number: past its
 *  container's prefix (a quote's `>`s, a list's indent). A blank line in a
 *  container has no code node, so its whole text is prefix. */
export function fenceStrips(doc: Text, fence: SyntaxNode, texts = fence.getChildren("CodeText")): Map<number, number> {
  const strips = new Map<number, number>();
  for (const text of texts) {
    if (text.to <= text.from) continue;
    // A block's one CodeText spanning its lines starts mid-line only on the first.
    const first = doc.lineAt(text.from).number;
    const last = doc.lineAt(text.to - 1).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      strips.set(n, Math.max(line.from, text.from));
    }
  }
  const open = doc.lineAt(fence.from).number;
  const last = doc.lineAt(fence.to).number - (isFenceClosed(fence) ? 1 : 0);
  for (let n = open + 1; n <= last; n++) {
    if (!strips.has(n)) strips.set(n, doc.line(n).to);
  }
  return strips;
}

/** `doc[from..to]` with the container prefix taken off every code line in
 *  `strips`, keeping the code's own indentation. */
function sliceStripped(doc: Text, strips: ReadonlyMap<number, number>, from: number, to: number, lineBreak = "\n"): string {
  const parts: string[] = [];
  for (let n = doc.lineAt(from).number, last = doc.lineAt(to).number; n <= last; n++) {
    const line = doc.line(n);
    parts.push(doc.sliceString(Math.max(line.from, from, strips.get(n) ?? 0), Math.min(line.to, to)));
  }
  return parts.join(lineBreak);
}

/** Text of `from..to` as code: lines of fenced blocks in it lose their
 *  container prefix (what's before their code: a quote's `>`, a list's
 *  indent), so copied code keeps its indentation wherever it lands. Null
 *  when no fenced block is in it. */
export function codeSlice(state: EditorState, from: number, to: number): string | null {
  const strips = new Map<number, number>();
  let found = false;
  wholeTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.name !== "FencedCode") return holdsBlocks(node.name);
      found = true;
      for (const [n, at] of fenceStrips(state.doc, node.node)) strips.set(n, at);
      return false;
    },
  });
  if (!found) return null;
  let start = from;
  const firstLine = state.doc.lineAt(from);
  const lastLine = state.doc.lineAt(to);
  if (firstLine.number < lastLine.number && strips.has(firstLine.number)) {
    const codeStart = Math.max(firstLine.from, strips.get(firstLine.number)!);
    if (from > codeStart) {
      const lead = state.doc.sliceString(codeStart, from);
      const tail = state.doc.sliceString(from, firstLine.to);
      if (/^[ \t]+$/.test(lead) && tail.trim() !== "") start = codeStart;
    }
  }
  return sliceStripped(state.doc, strips, start, to, state.lineBreak);
}

/** A fenced block's prefix on one of its code lines ("" at the top level), or
 *  null when the line isn't its code (a fence, or a blank line in a container). */
export function codeLinePrefix(doc: Text, fence: SyntaxNode, lineNumber: number): string | null {
  const line = doc.line(lineNumber);
  for (const text of fence.getChildren("CodeText")) {
    if (text.from < line.to && line.from < text.to) return doc.sliceString(line.from, Math.max(line.from, text.from));
  }
  return null;
}

/** What a fenced block's code lines are prefixed with: from its first line of
 *  code, else its opening fence (an empty block in a container). */
export function fencePrefix(doc: Text, fence: SyntaxNode): string {
  for (const text of fence.getChildren("CodeText")) {
    if (text.to <= text.from) continue;
    const line = doc.lineAt(text.from);
    return doc.sliceString(line.from, Math.max(line.from, text.from));
  }
  const mark = fence.getChild("CodeMark");
  if (!mark) return "";
  const line = doc.lineAt(mark.from);
  return doc.sliceString(line.from, mark.from);
}

/** The last walk per syntax tree: reused across states sharing the same tree
 *  and document (cursor moves, selection changes, effect transactions). */
const blockCache = new WeakMap<Tree, { doc: Text; blocks: readonly CodeBlock[] }>();

/** `state`'s tree to the note's end: an edit's own parse stops after 20 ms
 *  (sooner on a busy machine), and the note's blocks mustn't stop where it did. */
function wholeTree(state: EditorState): Tree {
  const tree = syntaxTree(state);
  return tree.length >= state.doc.length ? tree : (ensureSyntaxTree(state, state.doc.length, 200) ?? tree);
}

/** The code blocks in `tree` (by default the whole note's). */
export function codeBlocks(state: EditorState, tree: Tree = wholeTree(state)): readonly CodeBlock[] {
  const hit = blockCache.get(tree);
  if (hit?.doc === state.doc) return hit.blocks;
  const doc = state.doc;
  const out: CodeBlock[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.name !== "FencedCode") return holdsBlocks(node.name);
      out.push(blockFromFence(doc, node.node));
      return false;
    },
  });
  blockCache.set(tree, { doc, blocks: out });
  return out;
}

/** Keep a single-block lookup and a full note walk identical. Most walks
 *  only need positions and language, so defer collecting the code nodes. */
export function blockFromFence(doc: Text, fence: SyntaxNode): CodeBlock {
  const info = fence.getChild("CodeInfo");
  const [written = ""] = info ? fenceWords(doc.sliceString(info.from, info.to)) : [];
  let code: string | undefined;
  let closed: boolean | undefined;
  return {
    from: fence.from,
    to: fence.to,
    language: written.toLowerCase(),
    languageAsWritten: written,
    get closed() {
      return (closed ??= isFenceClosed(fence));
    },
    get code() {
      if (code !== undefined) return code;
      const texts = fence.getChildren("CodeText");
      if (!texts.length) return (code = "");
      const from = texts[0].from;
      const to = texts[texts.length - 1].to;
      code = texts.length === 1 ? doc.sliceString(from, to) : sliceStripped(doc, fenceStrips(doc, fence, texts), from, to);
      return code;
    },
  };
}

/** A block's fence lines, when it stands on its own lines at the top of the
 *  note (not in a list or quote), closed, with a line of code or more. */
export function fenceLines(doc: Text, block: CodeBlock): { open: Line; close: Line } | null {
  if (!block.closed) return null;
  const [open, close] = [doc.lineAt(block.from), doc.lineAt(block.to)];
  if (open.from !== block.from || close.number < open.number + 2 || !/^\s*(`{3,}|~{3,})\s*$/.test(close.text)) return null;
  return { open, close };
}

/** The numbers of a block's first and last lines of code (between its fences). */
export function codeLineRange(doc: Text, block: CodeBlock): [number, number] {
  return [doc.lineAt(block.from).number + 1, doc.lineAt(block.to).number - (block.closed ? 1 : 0)];
}

/** The numbers of a FencedCode node's first and last lines of code. */
export function fenceLineRange(doc: Text, fence: SyntaxNode): [number, number] {
  return [doc.lineAt(fence.from).number + 1, doc.lineAt(fence.to).number - (isFenceClosed(fence) ? 1 : 0)];
}

/** Binary search for the sorted span holding `pos` (`from <= pos <= to`). */
export function findSpanAt<T extends { from: number; to: number }>(spans: readonly T[], pos: number): T | null {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = spans[mid];
    if (pos < item.from) hi = mid - 1;
    else if (pos > item.to) lo = mid + 1;
    else return item;
  }
  return null;
}

/** Binary search for the sorted item starting at `from`. */
export function findByFrom<T extends { from: number }>(items: readonly T[], from: number): T | null {
  let lo = 0;
  let hi = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = items[mid];
    if (from < item.from) hi = mid - 1;
    else if (from > item.from) lo = mid + 1;
    else return item;
  }
  return null;
}

/** A fence's info string as words, its language first. A Quarto or R
 *  Markdown chunk's `{r}` or `{python, echo=FALSE}` names its language too. */
export function fenceWords(info: string): string[] {
  const trimmed = info.trim();
  if (!trimmed) return [""];
  if (trimmed.charCodeAt(0) !== 123 && !/\s/.test(trimmed)) return [trimmed];
  const chunk = /^\{\s*([\w+#.-]+)[\s,]*([^}]*)\}?/.exec(trimmed);
  if (chunk) return [chunk[1], ...chunk[2].split(/[\s,]+/).filter(Boolean)];
  return trimmed.split(/\s+/);
}

/** Whether Python `code` imports manim (the shell's `run::is_manim`). */
export const importsManim = (code: string) => /^[ \t]*(from|import)[ \t]+manim(\.|[\s,]|$)/m.test(code);

/** Whether Python `code` defines a scene: a class on a `…Scene` base. */
const definesScene = (code: string) => /^[ \t]*class[ \t]+\w+[ \t]*\([^)]*Scene[ \t]*[,)]/m.test(code);

/** The language a block of `note` draws (and runs) as: a note's Python that
 *  imports manim and defines a scene is one, as ```manim is (a helper that
 *  only imports it runs in the note's kernel); a notebook's stays a Python
 *  cell. `code` is read only for a note's Python. */
export function drawnAs(language: string, code: () => string, note: string): string {
  if (!isPython(language) || language === "manim" || !note || isNotebook(note)) return language;
  const text = code();
  return !cellMagic(text, true) && importsManim(text) && definesScene(text) ? "manim" : language;
}

/** The FencedCode node holding `pos`, or null. */
export function fenceAt(state: EditorState, pos: number, side: -1 | 1 = -1): SyntaxNode | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) if (n.name === "FencedCode") return n;
  return null;
}

/** A FencedCode node's info string's first word, lowercased (`CodeBlock.language`). */
export function languageOf(node: SyntaxNode, src: (from: number, to: number) => string): string {
  const info = node.getChild("CodeInfo");
  return info ? (fenceWords(src(info.from, info.to))[0]?.toLowerCase() ?? "") : "";
}

/** What the code block at `pos` draws as (`drawnAs`), or null when `pos`
 *  isn't in one. */
function drawnAsAt(state: EditorState, pos: number, note: string): string | null {
  const node = fenceAt(state, pos);
  if (!node) return null;
  const texts = node.getChildren("CodeText");
  if (texts.length && texts[texts.length - 1].to - texts[0].from > MAX_PARSED_BLOCK) {
    return languageOf(node, (a, b) => state.sliceDoc(a, b));
  }
  return drawnAs(
    languageOf(node, (a, b) => state.sliceDoc(a, b)),
    () => (texts.length ? state.sliceDoc(texts[0].from, texts[texts.length - 1].to) : ""),
    note,
  );
}

const drawnAcrossCache = new WeakMap<Transaction, Map<string, [string | null, string | null][]>>();

function drawnPairsFor(tr: Transaction, note: string): [string | null, string | null][] {
  let byNote = drawnAcrossCache.get(tr);
  if (!byNote) {
    byNote = new Map();
    drawnAcrossCache.set(tr, byNote);
  }
  let pairs = byNote.get(note);
  if (!pairs) {
    pairs = [];
    tr.changes.iterChangedRanges((fromA, _toA, fromB) => {
      pairs!.push([drawnAsAt(tr.startState, fromA, note), drawnAsAt(tr.state, fromB, note)]);
    });
    byNote.set(note, pairs);
  }
  return pairs;
}

/** Whether, at any range `tr` changes, `test` holds for what the block there
 *  draws as before and after (`drawnAsAt`; null outside a block). */
export function drawnAcross(tr: Transaction, note: string, test: (before: string | null, after: string | null) => boolean): boolean {
  for (const [before, after] of drawnPairsFor(tr, note)) {
    if (test(before, after)) return true;
  }
  return false;
}

/** Fenced blocks larger than this skip mixed-language parsing, Python builtin
 *  scanning, and code completion to keep giant data blocks fast. */
export const MAX_PARSED_BLOCK = 200_000;
