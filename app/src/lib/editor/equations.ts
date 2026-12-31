// The note's equation numbers (see math/numbering): the TeX each formula is
// typeset from, kept in a field that most typing (prose away from math) only
// maps, rather than walking the note again. With them, the commands the note
// defines (see math/definitions).
import { syntaxTree } from "@codemirror/language";
import { type EditorState, StateField, type Transaction } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { definitionsOf, hasDefinitions, withDefinitions } from "../math/definitions";
import { type Formula, hasNumbering, numberFormulasWithKey } from "../math/numbering";
import { fenceAt } from "./codeBlocks";
import { LITERAL, within } from "./notProse";
import { blockMathTex } from "./syntax";

/** Where math never is: nothing inside is looked at. */
const NO_MATH = new Set([...LITERAL, "InlineCode", "Comment", "Table"]);

/** The formula a math node shows: `$x$` or `\(x\)` inline, `$$x$$` (a block, or inside
 *  a line of text) display. */
export function formulaOf(node: SyntaxNode, src: (from: number, to: number) => string): Formula {
  if (node.name === "BlockMath") {
    return { from: node.from, tex: blockMathTex(node, src), display: true };
  }
  const width = node.firstChild!.to - node.firstChild!.from;
  return { from: node.from, tex: src(node.from + width, node.to - width), display: src(node.from, node.from + 2) === "$$" };
}

interface Numbering {
  /** The tree it was worked out from (or mapped onto). */
  tree: Tree;
  /** Only the formulas with numbering tokens (`\label`, `\ref`, numbered envs) or definitions, in note order. */
  relevant: readonly Formula[];
  tex: Map<number, string>;
  /** The commands the note defines, if any. */
  macros: Record<string, string> | null;
  key: string;
}

/** Whether `tex` changes how other formulas are drawn, or is changed by them. */
const matters = (tex: string) => hasNumbering(tex) || hasDefinitions(tex);

function workOut(tree: Tree, relevant: readonly Formula[]): Numbering {
  const { tex, key } = numberFormulasWithKey(relevant.filter((f) => hasNumbering(f.tex)));
  const defining = relevant.filter((f) => hasDefinitions(f.tex));
  if (!defining.length) return { tree, relevant, tex, macros: null, key };
  const macros = definitionsOf(defining);
  return { tree, relevant, tex, macros, key: `${key}|${JSON.stringify(macros)}` };
}

function number(state: EditorState): Numbering {
  const tree = syntaxTree(state);
  const relevant: Formula[] = [];
  const src = (from: number, to: number) => state.sliceDoc(from, to);
  tree.iterate({
    enter: (n) => {
      if (n.name === "InlineMath" || n.name === "BlockMath") {
        const f = formulaOf(n.node, src);
        if (matters(f.tex)) relevant.push(f);
      } else if (!NO_MATH.has(n.name)) return;
      return false;
    },
  });
  return workOut(tree, relevant);
}

const SHAPES_MATH = /[$\\`~%<|\n]/;
const SHAPES_MATH_INLINE = /[$\\`~%<|]/;
const FENCE_CHARS = /[`~]/;
/** Blocks whose text, edited, stays what it is around any math in it. */
const PROSE = /^(?:Paragraph|ATXHeading\d|SetextHeading\d|Task)$/;

function insideClosedFenceBody(
  before: EditorState,
  after: EditorState,
  fromA: number,
  toA: number,
  fromB: number,
  toB: number,
  deleted: string,
  inserted: string,
): boolean {
  if (FENCE_CHARS.test(deleted) || FENCE_CHARS.test(inserted)) return false;
  const fence = fenceAt(before, fromA);
  const close = fence?.lastChild;
  if (!fence || !close || close === fence.firstChild || close.name !== "CodeMark") return false;
  const bodyStart = before.doc.lineAt(fence.from).to;
  const bodyEnd = before.doc.lineAt(close.from).from;
  if (fromA <= bodyStart || toA >= bodyEnd) return false;
  const afterFence = fenceAt(after, fromB);
  return afterFence !== null && afterFence.from === fenceAt(after, toB)?.from;
}

/** Whether `pos` is in prose: the text of a paragraph or heading, or
 *  against its end. */
function inProse(state: EditorState, pos: number): boolean {
  for (const side of [-1, 1] as const) {
    for (let n: SyntaxNode | null = syntaxTree(state).resolve(pos, side); n; n = n.parent) if (PROSE.test(n.name)) return true;
  }
  return false;
}

const TABLE = new Set(["Table"]);
const inTable = (state: EditorState, pos: number) => within(syntaxTree(state), pos, -1, TABLE) || within(syntaxTree(state), pos, 1, TABLE);

/** Whether `pos` sits on an empty line directly under `Document` (typing the
 *  first character on a blank line between paragraphs). */
function isBlankDocLine(state: EditorState, pos: number): boolean {
  return state.doc.lineAt(pos).text.length === 0 && syntaxTree(state).resolveInner(pos, 0).name === "Document";
}

/** Whether `tr` leaves which formulas there are, and their TeX, as they
 *  were: only prose typed or deleted away from math (most typing). */
function keepsNumbering(tr: Transaction): boolean {
  let keeps = true;
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (!keeps) return;
    const [before, after] = [tr.startState, tr.state];
    const deleted = before.sliceDoc(fromA, toA);
    const added = inserted.toString();
    if (insideClosedFenceBody(before, after, fromA, toA, fromB, toB, deleted, added)) return;
    if (inTable(before, fromA) && inTable(before, toA) && inTable(after, fromB) && inTable(after, toB)) return;
    const breaksCleanLine =
      !SHAPES_MATH_INLINE.test(deleted) &&
      !SHAPES_MATH_INLINE.test(added) &&
      !SHAPES_MATH.test(
        before.sliceDoc(before.doc.lineAt(fromA).from, fromA) + before.sliceDoc(toA, before.doc.lineAt(toA).to),
      );
    const line1 = before.doc.lineAt(fromA).number === 1;
    const touchesFrontmatter = line1 && (before.doc.line(1).text.startsWith("---") || after.doc.line(1).text.startsWith("---") || deleted.includes("-") || added.includes("-"));
    const startsOnBlank = fromA === toA && isBlankDocLine(before, fromA);
    keeps =
      !touchesFrontmatter &&
      ((!SHAPES_MATH.test(deleted) && !SHAPES_MATH.test(added)) || breaksCleanLine) &&
      (inProse(before, fromA) || startsOnBlank) &&
      inProse(after, fromB) &&
      inProse(after, toB) &&
      !enclosingMath(before, fromA) &&
      !enclosingMath(before, toA) &&
      !enclosingMath(after, fromB) &&
      !enclosingMath(after, toB);
  });
  return keeps;
}

function enclosingMath(state: EditorState, pos: number): SyntaxNode | null {
  for (const side of [-1, 1] as const) {
    for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) {
      if (n.name === "InlineMath" || n.name === "BlockMath") return n;
    }
  }
  return null;
}

function mathInnerBounds(node: SyntaxNode): [number, number] | null {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first === last || first.name !== "MathMark" || last.name !== "MathMark") return null;
  return [first.to, last.from];
}

function mapRelevant(relevant: readonly Formula[], changes: Transaction["changes"]): readonly Formula[] {
  if (relevant.length === 0) return relevant;
  return relevant.map((f) => ({ from: changes.mapPos(f.from), tex: f.tex, display: f.display }));
}

function mapTex(tex: Map<number, string>, changes: Transaction["changes"]): Map<number, string> {
  if (tex.size === 0) return tex;
  const mapped = new Map<number, string>();
  for (const [from, t] of tex) mapped.set(changes.mapPos(from), t);
  return mapped;
}

/** The same numbering after `changes` that leave it as it is. */
const moved = (value: Numbering, changes: Transaction["changes"], tree: Tree): Numbering => ({
  ...value,
  tree,
  relevant: mapRelevant(value.relevant, changes),
  tex: mapTex(value.tex, changes),
});

/** Fast path for edits strictly inside the interior of one existing math node:
 *  avoids walking the entire syntax tree and slicing every formula in the note. */
function updateInsideMath(value: Numbering, tr: Transaction, tree: Tree): Numbering | null {
  let beforeNode: SyntaxNode | null = null;
  let ok = true;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (!ok) return;
    const deleted = tr.startState.sliceDoc(fromA, toA);
    const added = inserted.toString();
    if (deleted.includes("$") || added.includes("$")) {
      ok = false;
      return;
    }
    const node = enclosingMath(tr.startState, fromA);
    if (!node || (beforeNode && beforeNode.from !== node.from)) {
      ok = false;
      return;
    }
    const inner = mathInnerBounds(node);
    if (!inner || fromA < inner[0] || toA > inner[1]) {
      ok = false;
      return;
    }
    beforeNode = node;
  });
  if (!ok || !beforeNode) return null;
  const nodeBefore: SyntaxNode = beforeNode;
  const mappedFrom = tr.changes.mapPos(nodeBefore.from);
  const mappedTo = tr.changes.mapPos(nodeBefore.to);
  const afterNode = enclosingMath(tr.state, mappedFrom + 1);
  if (
    !afterNode ||
    afterNode.name !== nodeBefore.name ||
    afterNode.from !== mappedFrom ||
    afterNode.to !== mappedTo
  ) {
    return null;
  }
  const beforeF = formulaOf(nodeBefore, (a, b) => tr.startState.sliceDoc(a, b));
  const afterF = formulaOf(afterNode, (a, b) => tr.state.sliceDoc(a, b));
  const hadNum = matters(beforeF.tex);
  const hasNum = matters(afterF.tex);
  if (!hadNum && !hasNum) {
    return moved(value, tr.changes, tree);
  }
  const nextRelevant: Formula[] = [];
  let insertedAfter = false;
  for (const f of value.relevant) {
    const pos = tr.changes.mapPos(f.from);
    if (f.from === nodeBefore.from) {
      if (hasNum) nextRelevant.push(afterF);
      insertedAfter = true;
    } else {
      if (hasNum && !insertedAfter && pos > afterF.from) {
        nextRelevant.push(afterF);
        insertedAfter = true;
      }
      nextRelevant.push({ from: pos, tex: f.tex, display: f.display });
    }
  }
  if (hasNum && !insertedAfter) nextRelevant.push(afterF);
  return workOut(tree, nextRelevant);
}

/** Extend numbering incrementally when background parsing advances `tree.length`
 *  without changing the document, avoiding an O(N) full-tree walk per idle chunk. */
function extendNumbering(value: Numbering, state: EditorState, tree: Tree): Numbering {
  const prevLen = value.tree.length;
  const src = (from: number, to: number) => state.sliceDoc(from, to);
  const added: Formula[] = [];
  const lastKept = value.relevant.at(-1);
  let replacedLast = false;
  tree.iterate({
    from: prevLen,
    to: tree.length,
    enter: (n) => {
      if (n.name === "InlineMath" || n.name === "BlockMath") {
        const f = formulaOf(n.node, src);
        if (lastKept && f.from === lastKept.from) {
          if (f.tex !== lastKept.tex || f.display !== lastKept.display) {
            replacedLast = true;
            if (matters(f.tex)) added.push(f);
          }
        } else if (f.from >= prevLen && matters(f.tex)) {
          added.push(f);
        }
      } else if (!NO_MATH.has(n.name)) return;
      return false;
    },
  });
  if (added.length === 0 && !replacedLast) {
    return { ...value, tree };
  }
  const base = replacedLast ? value.relevant.slice(0, -1) : value.relevant;
  const nextRelevant = base.length ? [...base, ...added] : added;
  return workOut(tree, nextRelevant);
}

function changesWithin(changes: Transaction["changes"], limit: number): boolean {
  let ok = true;
  changes.iterChanges((_fromA, _toA, _fromB, toB) => {
    if (toB > limit) ok = false;
  });
  return ok;
}

export const equationNumbering = StateField.define<Numbering>({
  create: number,
  update(value, tr) {
    const tree = syntaxTree(tr.state);
    if (tree === value.tree) return value;
    if (!tr.docChanged) {
      if (tree.length > value.tree.length) return extendNumbering(value, tr.state, tree);
      return number(tr.state);
    }
    const mappedLen = tr.changes.mapPos(value.tree.length);
    if (tree.length !== mappedLen) {
      // On large notes (`markdownTypingBudget`), typing truncates the parsed
      // prefix while leaving tail equations untouched. Keep mapped numbering
      // stable so `livePreview` doesn't trigger a full `blockPreview` rebuild.
      if (tree.length < mappedLen && changesWithin(tr.changes, tree.length) && keepsNumbering(tr)) {
        return moved(value, tr.changes, tree);
      }
      return number(tr.state);
    }
    if (keepsNumbering(tr)) {
      return moved(value, tr.changes, tree);
    }
    return updateInsideMath(value, tr, tree) ?? number(tr.state);
  },
});

const numbered = new WeakMap<Tree, Numbering>();

/** The numbering of `state`: its field's, or (without one) worked out once
 *  per parse. */
function numberingOf(state: EditorState): Numbering {
  const field = state.field(equationNumbering, false);
  if (field) return field;
  const tree = syntaxTree(state);
  let found = numbered.get(tree);
  if (!found) numbered.set(tree, (found = number(state)));
  return found;
}

/** The TeX `formula` is typeset from, numbered as the note numbers it and with the note's commands. */
export function numberedTex(state: EditorState, formula: Formula): string {
  const { tex, macros } = numberingOf(state);
  const own = tex.get(formula.from) ?? formula.tex;
  return macros ? withDefinitions(own, macros) : own;
}

/** What the note's numbering gives, to tell whether an edit changed it. */
export const numberingKey = (state: EditorState) => numberingOf(state).key;
