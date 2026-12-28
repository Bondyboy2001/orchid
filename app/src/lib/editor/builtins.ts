// Python's built-in names (`print`, `range`, `len`…) coloured as a Jupyter
// notebook colours them. The parser sees only names, so they're picked out
// by what they say: in a note's Python code blocks (livePreview.ts) and in
// Python source files.
import { syntaxTree } from "@codemirror/language";
import { NodeProp, type SyntaxNode, type Tree } from "@lezer/common";
import type { EditorState, Range } from "@codemirror/state";
import { isPython } from "../notebook/notebook";
import { fenceWords } from "./codeBlocks";
import { magicAt } from "../notebook/cellMagic";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

export const BUILTINS = new Set(
  ("abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir "
    + "divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance "
    + "issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed "
    + "round set setattr slice sorted staticmethod str sum super tuple type vars zip __import__").split(" "),
);

const builtin = Decoration.mark({ class: "cm-builtin" });
const magic = Decoration.mark({ class: "cm-magic" });

/** An IPython magic's name (`%%time`, `%matplotlib`) at a line's start, past
 *  its indent (and a blockquote's `>`s): group 1. Python has no line that
 *  starts with `%`, so it's never code. */
const MAGIC_LINE = /^[ \t>]*(%%?[\p{L}_][\p{L}\p{N}_.-]*)/gmu;
const CHAINED_MAGIC = /^%%[\p{L}_][\p{L}\p{N}_.-]*/u;

/** The magics' [from, to] in `text`, which starts at `offset`. */
export function magicRanges(text: string, offset = 0): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(MAGIC_LINE)) {
    const start = offset + m.index + m[0].length - m[1].length;
    out.push([start, start + m[1].length]);
    if (!m[1].startsWith("%%")) continue;
    const lineEnd = text.indexOf("\n", m.index + m[0].length);
    const tailEnd = lineEnd === -1 ? text.length : lineEnd;
    let quote: string | null = null;
    let escaped = false;
    let prevSpace = false;
    for (let i = m.index + m[0].length; i < tailEnd; i++) {
      const ch = text[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === quote) quote = null;
        prevSpace = false;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        prevSpace = false;
        continue;
      }
      if (prevSpace && ch === "%" && text[i + 1] === "%") {
        const sub = CHAINED_MAGIC.exec(text.slice(i, tailEnd));
        if (sub) {
          out.push([offset + i, offset + i + sub[0].length]);
          i += sub[0].length - 1;
          prevSpace = false;
          continue;
        }
      }
      prevSpace = ch === " " || ch === "\t";
    }
  }
  return out;
}

/** Marks on the built-in names (and magics) from `from` to `to` (Python code there). A
 *  code block's Python is a tree mounted in the note's, which iterating the
 *  note's doesn't enter, so each mount is walked as well. */
export function builtinMarks(state: EditorState, from: number, to: number, rootNode?: SyntaxNode): Range<Decoration>[] {
  if (from >= to) return [];
  const lineFrom = state.doc.lineAt(from).from;
  const text = state.sliceDoc(lineFrom, to);
  const out: Range<Decoration>[] = [];
  const walk = (tree: Tree, offset: number, rangeFrom = from, rangeTo = to) =>
    tree.iterate({
      from: rangeFrom - offset,
      to: rangeTo - offset,
      enter: (node) => {
        const mounted = node.tree?.prop(NodeProp.mounted);
        if (mounted) {
          const base = offset + node.from;
          const overlay = mounted.overlay;
          // An overlay's tree starts where the first of its ranges does.
          const treeOffset = base + (overlay?.[0]?.from ?? 0);
          if (overlay && overlay.length > 1) {
            for (const seg of overlay) {
              const segFrom = Math.max(rangeFrom, base + seg.from);
              const segTo = Math.min(rangeTo, base + seg.to);
              if (segFrom < segTo) walk(mounted.tree, treeOffset, segFrom, segTo);
            }
          } else {
            walk(mounted.tree, treeOffset, rangeFrom, rangeTo);
          }
          return false;
        }
        const len = node.to - node.from;
        if (len > 12 || node.name !== "VariableName") return;
        const [start, end] = [node.from + offset, node.to + offset];
        if (start >= rangeFrom && end <= rangeTo && BUILTINS.has(text.slice(start - lineFrom, end - lineFrom))) {
          out.push(builtin.range(start, end));
        }
      },
    });
  if (rootNode?.tree) walk(rootNode.tree, rootNode.from);
  else walk(syntaxTree(state), 0);
  if (text.includes("%")) {
    for (const [start, end] of magicRanges(text, lineFrom)) {
      if (start >= from && end <= to) out.push(magic.range(start, end));
    }
  }
  return out;
}

interface RelativeMark {
  from: number;
  to: number;
  magic: boolean;
}

interface CoveredRange {
  from: number;
  to: number;
  marks: Range<Decoration>[];
}

const blockMarksCache = new WeakMap<Tree, Map<number, readonly Range<Decoration>[]>>();
const rangeMarksCache = new WeakMap<Tree, Map<number, CoveredRange>>();
const mountedMarksCache = new WeakMap<Tree, readonly RelativeMark[]>();

function sortMarks(marks: Range<Decoration>[]): Range<Decoration>[] {
  if (marks.length > 1) marks.sort((a, b) => a.from - b.from || a.to - b.to);
  return marks;
}

function sliceSortedMarks(marks: readonly Range<Decoration>[], from: number, to: number): Range<Decoration>[] {
  if (!marks.length) return [];
  let lo = 0;
  let hi = marks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (marks[mid].from < from) lo = mid + 1;
    else hi = mid;
  }
  const out: Range<Decoration>[] = [];
  for (let i = lo; i < marks.length; i++) {
    const r = marks[i];
    if (r.from > to) break;
    if (r.to <= to) out.push(r);
  }
  return out;
}

/** Only pre-scan and cache an entire code block when it is small enough that
 *  the upfront scan is negligible; larger blocks scan only the visible range. */
const FULL_BLOCK_CACHE_LIMIT = 4096;

/** The marks from `from` to `to` in code block `block` that its syntax tree
 *  has no colours for: Python's built-in names and magics, another language's
 *  `%%` line. In no order. */
export function namedMarks(state: EditorState, block: SyntaxNode, from: number, to: number): readonly Range<Decoration>[] {
  const info = block.getChild("CodeInfo");
  const codes = block.getChildren("CodeText");
  if (!info || !codes.length) return [];
  const [codeFrom, codeTo] = [codes[0].from, codes[codes.length - 1].to];
  from = Math.max(from, codeFrom);
  to = Math.min(to, codeTo);
  if (from >= to) return [];
  if (isPython(fenceWords(state.sliceDoc(info.from, info.to))[0] ?? "")) return cachedBuiltinMarks(state, block, codeFrom, codeTo, from, to);
  const header = magicAt((a, b) => state.sliceDoc(a, b), codeFrom, codeTo, false);
  if (!header) return [];
  const [start, end] = [codeFrom + header.from, codeFrom + header.to];
  return start >= from && end <= to ? [magic.range(start, end)] : [];
}

/** Cached `builtinMarks` for a Python fenced code block (`blockNode`), clipped
 *  to `[from, to]`. Reused across scroll frames via the document tree and
 *  across edits outside the block via the mounted Python tree. */
export function cachedBuiltinMarks(
  state: EditorState,
  blockNode: SyntaxNode,
  codeFrom: number,
  codeTo: number,
  from: number,
  to: number,
): readonly Range<Decoration>[] {
  const tree = syntaxTree(state);
  const partial = from > codeFrom || to < codeTo;
  const mounted = blockNode.tree?.prop(NodeProp.mounted);
  const reusable =
    mounted
    && (!mounted.overlay || mounted.overlay.length <= 1)
    && state.doc.lineAt(codeFrom).from === codeFrom;

  // When only a visible slice of a large block is needed and the whole block
  // isn't already cached for this mounted tree, scan only [from, to] instead of
  // walking the entire block on every keystroke inside it.
  if (partial && codeTo - codeFrom > FULL_BLOCK_CACHE_LIMIT) {
    const existingAll = blockMarksCache.get(tree)?.get(blockNode.from);
    if (existingAll) return existingAll.filter((r) => r.from >= from && r.to <= to);
    const existingRel = reusable ? mountedMarksCache.get(mounted.tree) : undefined;
    if (existingRel) {
      const out: Range<Decoration>[] = [];
      for (const r of existingRel) {
        const s = codeFrom + r.from;
        const e = codeFrom + r.to;
        if (s >= from && e <= to) out.push((r.magic ? magic : builtin).range(s, e));
      }
      return out;
    }
    let byBlock = rangeMarksCache.get(tree);
    if (!byBlock) {
      byBlock = new Map();
      rangeMarksCache.set(tree, byBlock);
    }
    const { doc } = state;
    const reqFrom = Math.max(codeFrom, doc.lineAt(from).from);
    const reqTo = Math.min(codeTo, doc.lineAt(to).to);
    const entry = byBlock.get(blockNode.from);
    if (entry && reqFrom >= entry.from && reqTo <= entry.to) {
      return sliceSortedMarks(entry.marks, from, to);
    }
    if (
      entry &&
      reqFrom <= entry.to + 1 &&
      reqTo >= entry.from - 1 &&
      (reqFrom >= entry.from || doc.lineAt(entry.from).from === entry.from) &&
      (reqTo <= entry.to || doc.lineAt(entry.to).to === entry.to)
    ) {
      if (reqFrom < entry.from) {
        const prevEnd = doc.lineAt(entry.from - 1).to;
        if (reqFrom < prevEnd) {
          const head = sortMarks(builtinMarks(state, reqFrom, prevEnd, blockNode));
          if (head.length) entry.marks = head.concat(entry.marks);
        }
        entry.from = reqFrom;
      }
      if (reqTo > entry.to) {
        const nextStart = doc.lineAt(Math.min(doc.length, entry.to + 1)).from;
        if (nextStart < reqTo) {
          const tail = sortMarks(builtinMarks(state, nextStart, reqTo, blockNode));
          for (let i = 0; i < tail.length; i++) entry.marks.push(tail[i]);
        }
        entry.to = reqTo;
      }
      return sliceSortedMarks(entry.marks, from, to);
    }
    const marks = sortMarks(builtinMarks(state, reqFrom, reqTo, blockNode));
    byBlock.set(blockNode.from, { from: reqFrom, to: reqTo, marks });
    return sliceSortedMarks(marks, from, to);
  }

  let byBlock = blockMarksCache.get(tree);
  if (!byBlock) {
    byBlock = new Map();
    blockMarksCache.set(tree, byBlock);
  }
  let all = byBlock.get(blockNode.from);
  if (!all) {
    if (reusable) {
      let rel = mountedMarksCache.get(mounted.tree);
      if (!rel) {
        all = builtinMarks(state, codeFrom, codeTo, blockNode);
        rel = all.map((r) => ({ from: r.from - codeFrom, to: r.to - codeFrom, magic: r.value === magic }));
        mountedMarksCache.set(mounted.tree, rel);
      } else {
        all = rel.map((r) => (r.magic ? magic : builtin).range(codeFrom + r.from, codeFrom + r.to));
      }
    } else {
      all = builtinMarks(state, codeFrom, codeTo, blockNode);
    }
    byBlock.set(blockNode.from, all);
  }
  if (!partial) return all;
  return all.filter((r) => r.from >= from && r.to <= to);
}

const UNSAFE_SOURCE_EDIT = /["'\\#%\n\r]/;

/** For a source file, while `python()` (its name may change): its built-in
 *  names, where it shows. */
export const sourceBuiltins = (python: () => boolean) => ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    wasPython: boolean;
    constructor(view: EditorView) {
      this.wasPython = python();
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      const isPy = python();
      if (!isPy) {
        this.wasPython = false;
        this.decorations = Decoration.none;
        return;
      }
      if (!this.wasPython) {
        this.wasPython = true;
        this.decorations = this.build(u.view);
        return;
      }
      if (!u.docChanged && !u.viewportChanged && syntaxTree(u.state) === syntaxTree(u.startState)) return;
      if (u.docChanged && !u.viewportChanged && this.tryIncremental(u)) return;
      this.decorations = this.build(u.view);
    }
    tryIncremental(u: ViewUpdate): boolean {
      const vpEnd = Math.min(u.state.doc.length, u.view.viewport.to);
      if (syntaxTree(u.state).length < vpEnd) return false;
      const lines: { from: number; to: number }[] = [];
      let safe = true;
      u.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
        if (!safe) return;
        if (inserted.lines > 1 || u.startState.doc.lineAt(fromA).to < toA) {
          safe = false;
          return;
        }
        if (UNSAFE_SOURCE_EDIT.test(inserted.toString()) || UNSAFE_SOURCE_EDIT.test(u.startState.sliceDoc(fromA, toA))) {
          safe = false;
          return;
        }
        const lineFrom = u.state.doc.lineAt(fromB).from;
        const lineTo = u.state.doc.lineAt(toB).to;
        const last = lines.at(-1);
        if (last && lineFrom <= last.to) last.to = Math.max(last.to, lineTo);
        else lines.push({ from: lineFrom, to: lineTo });
      });
      if (!safe || !lines.length) return false;
      const add: Range<Decoration>[] = [];
      for (const span of lines) {
        for (const vr of u.view.visibleRanges) {
          const from = Math.max(span.from, vr.from);
          const to = Math.min(span.to, vr.to);
          if (from < to) add.push(...builtinMarks(u.state, from, to));
        }
      }
      this.decorations = this.decorations.map(u.changes).update({
        filterFrom: lines[0].from,
        filterTo: lines[lines.length - 1].to,
        filter: (from, to) => !lines.some((l) => from <= l.to && to >= l.from),
        add,
        sort: true,
      });
      return true;
    }
    build(view: EditorView) {
      if (!python()) return Decoration.none;
      return Decoration.set(view.visibleRanges.flatMap(({ from, to }) => builtinMarks(view.state, from, to)), true);
    }
  },
  { decorations: (v) => v.decorations },
);
