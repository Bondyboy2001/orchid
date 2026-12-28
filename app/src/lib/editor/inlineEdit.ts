// Whether an edit leaves a note's blocks as they were, so block decorations
// (tables, block math, code cells) can move with the text instead of being
// rebuilt over the whole note on every keystroke.

import { syntaxTree } from "@codemirror/language";
import type { EditorState, Transaction } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { fenceAt, holdsBlocks, isFenceClosed } from "./codeBlocks";

/** Blocks whose text can change without any other block changing. */
const PLAIN = /^(Paragraph|ATXHeading\d|Task)$/;
/** Blocks that hold blocks: an edit inside one is looked for further in. */
const HOLDS = /^(BulletList|OrderedList|ListItem|Blockquote)$/;

/** The child of `parent` holding `from`…`to`, if one does (an edit at a
 *  block's very end, typing on at the end of its line, is in it too). */
function blockAround(parent: SyntaxNode, from: number, to: number): SyntaxNode | null {
  for (const node of [parent.childAfter(from), parent.childBefore(to)]) if (node && node.from <= from && to <= node.to) return node;
  return null;
}

/** The blocks holding `from`…`to`, outermost first: the top-level one, then
 *  in through lists, list items and quotes. */
function blocksAround(top: SyntaxNode, from: number, to: number): SyntaxNode[] {
  const chain: SyntaxNode[] = [];
  for (let node = blockAround(top, from, to); node; node = HOLDS.test(node.name) ? blockAround(node, from, to) : null) chain.push(node);
  return chain;
}

/** Whether `from`…`to` is in the code of fenced code block `block`. */
function inCode(block: SyntaxNode, from: number, to: number): boolean {
  const code = block.getChild("CodeText");
  return !!code && code.from <= from && to <= code.to;
}

// Preview, cell controls and code windows ask about the same transaction.
const inlineEdits = new WeakMap<Transaction, boolean>();

/** Whether `tr` only edits the text of one line of a paragraph, heading or
 *  task, or the code of a fenced code block (any lines of it), at the top
 *  level or in a list or quote, and that block, those holding it and the
 *  block after each keep their kind and place: the edit then changes no
 *  block but that one. */
export function editStaysInline(tr: Transaction): boolean {
  if (!tr.docChanged || tr.reconfigured) return false;
  const known = inlineEdits.get(tr);
  if (known !== undefined) return known;
  const result = checkInlineEdit(tr);
  inlineEdits.set(tr, result);
  return result;
}

function checkInlineEdit(tr: Transaction): boolean {
  const ranges: [number, number, number, number][] = [];
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => void ranges.push([fromA, toA, fromB, toB]));
  if (ranges.length !== 1) return false;
  const [fromA, toA, fromB, toB] = ranges[0];
  const before = blocksAround(syntaxTree(tr.startState).topNode, fromA, toA);
  const after = blocksAround(syntaxTree(tr.state).topNode, fromB, toB);
  if (!after.length || before.length !== after.length) return false;
  const [inner, innerBefore] = [after[after.length - 1], before[before.length - 1]];
  if (inner.name === "FencedCode") {
    if (!inCode(innerBefore, fromA, toA) || !inCode(inner, fromB, toB)) return false;
  } else if (
    !PLAIN.test(inner.name) ||
    tr.startState.sliceDoc(fromA, toA).includes("\n") ||
    tr.state.sliceDoc(fromB, toB).includes("\n")
  ) {
    return false;
  }
  const { changes } = tr;
  return after.every((a, i) => {
    const b = before[i];
    if (a.name !== b.name || a.from !== changes.mapPos(b.from) || a.to !== changes.mapPos(b.to, 1)) return false;
    const [next, nextBefore] = [a.nextSibling, b.nextSibling];
    if (!next || !nextBefore) return !next && !nextBefore;
    return next.name === nextBefore.name && next.from === changes.mapPos(nextBefore.from, 1);
  });
}

/** Whether `tr` puts in or takes out a line break: in a block's code that
 *  can move its last line, which editStaysInline lets through. */
export function breaksLines(tr: Transaction): boolean {
  let breaks = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    breaks ||= inserted.lines > 1 || tr.startState.doc.lineAt(fromA).to < toA;
  });
  return breaks;
}

/** What a fence is written with: an edit with none can't make or break one. */
export const FENCE_MARK = /[`~]/;

/** Whether the change from `fromA`…`toA` to `fromB`…`toB` takes out or puts in a fence's character. */
export const changesFenceMarks = (tr: Transaction, fromA: number, toA: number, fromB: number, toB: number) =>
  FENCE_MARK.test(tr.startState.sliceDoc(fromA, toA)) || FENCE_MARK.test(tr.state.sliceDoc(fromB, toB));

/** The closed code block whose lines of code hold the whole change from
 *  `fromA`…`toA` to `fromB`…`toB`, which leaves its fences alone, and how
 *  many lines it had and has; else null. */
export function editedCode(tr: Transaction, fromA: number, toA: number, fromB: number, toB: number): { block: SyntaxNode; lines: number; linesNow: number } | null {
  if (changesFenceMarks(tr, fromA, toA, fromB, toB)) return null;
  const block = fenceAt(tr.startState, fromA, 1);
  if (!block || !isFenceClosed(block)) return null;
  const { doc } = tr.startState;
  const [open, close] = [doc.lineAt(block.from), doc.lineAt(block.to)];
  if (fromA <= open.to || toA >= close.from) return null;
  const lineNow = (pos: number, assoc: -1 | 1) => tr.state.doc.lineAt(tr.changes.mapPos(pos, assoc)).number;
  return { block, lines: close.number - open.number - 1, linesNow: lineNow(block.to, -1) - lineNow(block.from, 1) - 1 };
}

/** The lines `from`…`to` is on, and `more` either side. */
export function linesAround({ doc }: EditorState, from: number, to: number, more = 0): { from: number; to: number } {
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(to).number;
  return { from: doc.line(Math.max(1, first - more)).from, to: doc.line(Math.min(doc.lines, last + more)).to };
}

/** Whether a fenced code block is in or touches `from`…`to`. */
export function hasFence(state: EditorState, { from, to }: { from: number; to: number }): boolean {
  let found = false;
  syntaxTree(state).iterate({
    from,
    to,
    enter: (ref) => {
      if (found) return false;
      if (ref.name === "FencedCode") {
        found = true;
        return false;
      }
      return holdsBlocks(ref.name);
    },
  });
  return found;
}

/** Whether `tr` only changed lines outside any fenced code block (both before
 *  and after), so existing fence-derived state can simply be mapped. */
export function editOutsideFences(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  let safe = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (!safe) return;
    if (hasFence(tr.startState, linesAround(tr.startState, fromA, toA)) || hasFence(tr.state, linesAround(tr.state, fromB, toB))) safe = false;
  });
  return safe;
}
