// Python's built-in names (`print`, `range`, `len`…) coloured as a Jupyter
// notebook colours them, and Rust's types and variants (`HashMap::new()`,
// `None`, `Ok(…)`), TypeScript's built-in types and YAML's values. The parser sees only names, so they're picked out by what
// they say: in a note's code blocks (livePreview.ts) and in source files.
import { syntaxTree } from "@codemirror/language";
import { NodeProp, type SyntaxNode, type SyntaxNodeRef, type Tree } from "@lezer/common";
import type { EditorState, Range } from "@codemirror/state";
import { isPython } from "../notebook/notebook";
import { fenceWords } from "./codeBlocks";
import { magicAt, packageFiles } from "../notebook/cellMagic";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

export const BUILTINS = new Set(
  ("abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir "
    + "divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance "
    + "issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed "
    + "round set setattr slice sorted staticmethod str sum super tuple type vars zip __import__").split(" "),
);

/** Of those, the types: coloured as types, not as functions. */
const PYTHON_TYPE = /^(?:bool|bytearray|bytes|classmethod|complex|dict|float|frozenset|int|list|object|property|set|slice|staticmethod|str|tuple|type|[A-Z]\w*(?:Error|Exception|Warning)|Exception|KeyboardInterrupt|StopIteration)$/;
/** `MAX_SIZE`: a constant, in Python and Rust by convention. */
const CONSTANT = /^[A-Z][A-Z0-9_]+$/;

/** Rust's grammar tags a type only where one must stand: `Vec<i32>`, but not
 *  `None` or anything in a macro's arguments. rustc warns of a type or
 *  variant that isn't CamelCase, so the case tells. */
const RUST_NAMES = new Set(["Identifier", "ScopeIdentifier", "BoundIdentifier"]);
const RUST_TYPE = /^[A-Z][A-Za-z0-9]*$/;
const RUST_PRIMITIVE = /^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)|bool|char|str)$/;

/** TypeScript's built-in types, which its grammar takes for any other. */
const SCRIPT_PRIMITIVE = /^(?:string|number|boolean|any|unknown|never|object|symbol|bigint|undefined)$/;
/** A YAML value that isn't text. */
const YAML_CONSTANT = /^(?:true|false|null|~)$/i;
const YAML_NUMBER = /^[-+]?(?:\d[\d_]*(?:\.\d+)?(?:e[-+]?\d+)?|0x[\da-f]+)$/i;

export type NameClass = "cm-builtin" | "cm-type" | "cm-self" | "cm-keyword" | "cm-number";
/** The class of the name at `node`, which reads `text()`, if its tree doesn't
 *  give its colour but what it says does. */
export type Namer = (node: SyntaxNodeRef, text: () => string) => NameClass | null;

const pythonName: Namer = (node, text) => {
  if (node.name !== "VariableName") return null;
  const name = text();
  if (name === "self" || name === "cls") return "cm-self";
  if (PYTHON_TYPE.test(name) || CONSTANT.test(name)) return "cm-type";
  return BUILTINS.has(name) ? "cm-builtin" : null;
};

const rustName: Namer = (node, text) => {
  if (node.name === "TypeIdentifier") return text() === "Self" ? "cm-self" : null;
  if (!RUST_NAMES.has(node.name)) return null;
  const name = text();
  if (RUST_TYPE.test(name) || CONSTANT.test(name)) return name === "Self" ? "cm-self" : "cm-type";
  // A macro's arguments are bare names to the grammar.
  if (node.name !== "Identifier" || !node.node.parent?.name.endsWith("Tokens")) return null;
  if (name === "self") return "cm-self";
  if (RUST_PRIMITIVE.test(name)) return "cm-type";
  const next = node.node.nextSibling;
  return next?.name === "ParenthesizedTokens" && next.from === node.to && !inAttribute(node.node) ? "cm-builtin" : null;
};

const scriptName: Namer = (node, text) => (node.name === "TypeName" && SCRIPT_PRIMITIVE.test(text()) ? "cm-keyword" : null);

const yamlValue: Namer = (node, text) => {
  if (node.name !== "Literal" || node.node.parent?.name === "Key") return null;
  const value = text();
  return YAML_CONSTANT.test(value) ? "cm-type" : YAML_NUMBER.test(value) ? "cm-number" : null;
};

/** `derive(…)` in `#[derive(Debug)]` is no call. */
function inAttribute(node: SyntaxNode): boolean {
  for (let n = node.parent; n; n = n.parent) if (n.name === "Attribute") return true;
  return false;
}

/** What names the names of `language` (a fence's word, a file's extension or
 *  the language's own name), if its tree leaves any out. */
export function namerOf(language: string): Namer | null {
  if (isPython(language)) return pythonName;
  if (/^(?:rust|rs)$/i.test(language)) return rustName;
  if (/^(?:typescript|tsx?|[cm]ts)$/i.test(language)) return scriptName;
  return /^ya?ml$/i.test(language) ? yamlValue : null;
}

const NAME_MARKS: Record<NameClass, Decoration> = {
  "cm-builtin": Decoration.mark({ class: "cm-builtin" }),
  "cm-type": Decoration.mark({ class: "cm-type" }),
  "cm-self": Decoration.mark({ class: "cm-self" }),
  "cm-keyword": Decoration.mark({ class: "cm-keyword" }),
  "cm-number": Decoration.mark({ class: "cm-number" }),
};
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

/** Marks on the built-in names (and Python's magics) from `from` to `to`
 *  (`language`'s code there). A
 *  code block's Python is a tree mounted in the note's, which iterating the
 *  note's doesn't enter, so each mount is walked as well. */
export function builtinMarks(state: EditorState, from: number, to: number, rootNode?: SyntaxNode, language = "python"): Range<Decoration>[] {
  const namer = namerOf(language);
  if (from >= to || !namer) return [];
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
        const [start, end] = [node.from + offset, node.to + offset];
        if (start < rangeFrom || end > rangeTo) return;
        const cls = namer(node, () => text.slice(start - lineFrom, end - lineFrom));
        if (cls) out.push(NAME_MARKS[cls].range(start, end));
      },
    });
  if (rootNode?.tree) walk(rootNode.tree, rootNode.from);
  else walk(syntaxTree(state), 0);
  if (namer === pythonName && text.includes("%")) {
    for (const [start, end] of magicRanges(text, lineFrom)) {
      if (start >= from && end <= to) out.push(magic.range(start, end));
    }
  }
  return out;
}

interface RelativeMark {
  from: number;
  to: number;
  mark: Decoration;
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
 *  has no colours for: Python's built-in names and magics, Rust's types, another language's
 *  `%%` line. In no order. */
export function namedMarks(state: EditorState, block: SyntaxNode, from: number, to: number): readonly Range<Decoration>[] {
  const info = block.getChild("CodeInfo");
  const codes = block.getChildren("CodeText");
  if (!info || !codes.length) return [];
  const [codeFrom, codeTo] = [codes[0].from, codes[codes.length - 1].to];
  from = Math.max(from, codeFrom);
  to = Math.min(to, codeTo);
  if (from >= to) return [];
  const language = fenceWords(state.sliceDoc(info.from, info.to))[0] ?? "";
  if (isPython(language)) return cachedBuiltinMarks(state, block, codeFrom, codeTo, from, to);
  const names = namerOf(language) ? cachedBuiltinMarks(state, block, codeFrom, codeTo, from, to, language) : [];
  const header = magicAt((a, b) => state.sliceDoc(a, b), codeFrom, codeTo, false);
  if (!header) return names;
  const [start, end] = [codeFrom + header.from, codeFrom + header.to];
  const past = names.filter((r) => r.from >= end);
  const marks = start >= from && end <= to ? [magic.range(start, end), ...past] : past;
  if (header.packageName === undefined) return marks;
  const files = packageFiles(state.sliceDoc(codeFrom, codeTo), header.body)
    .filter((f) => f.to > f.from && codeFrom + f.from >= from && codeFrom + f.to <= to)
    .map((f) => magic.range(codeFrom + f.from, codeFrom + f.to));
  return [...marks, ...files];
}

/** Cached `builtinMarks` for a fenced code block (`blockNode`), clipped
 *  to `[from, to]`. Reused across scroll frames via the document tree and
 *  across edits outside the block via the mounted tree. */
export function cachedBuiltinMarks(
  state: EditorState,
  blockNode: SyntaxNode,
  codeFrom: number,
  codeTo: number,
  from: number,
  to: number,
  language = "python",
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
        if (s >= from && e <= to) out.push(r.mark.range(s, e));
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
          const head = sortMarks(builtinMarks(state, reqFrom, prevEnd, blockNode, language));
          if (head.length) entry.marks = head.concat(entry.marks);
        }
        entry.from = reqFrom;
      }
      if (reqTo > entry.to) {
        const nextStart = doc.lineAt(Math.min(doc.length, entry.to + 1)).from;
        if (nextStart < reqTo) {
          const tail = sortMarks(builtinMarks(state, nextStart, reqTo, blockNode, language));
          for (let i = 0; i < tail.length; i++) entry.marks.push(tail[i]);
        }
        entry.to = reqTo;
      }
      return sliceSortedMarks(entry.marks, from, to);
    }
    const marks = sortMarks(builtinMarks(state, reqFrom, reqTo, blockNode, language));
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
        all = builtinMarks(state, codeFrom, codeTo, blockNode, language);
        rel = all.map((r) => ({ from: r.from - codeFrom, to: r.to - codeFrom, mark: r.value }));
        mountedMarksCache.set(mounted.tree, rel);
      } else {
        all = rel.map((r) => r.mark.range(codeFrom + r.from, codeFrom + r.to));
      }
    } else {
      all = builtinMarks(state, codeFrom, codeTo, blockNode, language);
    }
    byBlock.set(blockNode.from, all);
  }
  if (!partial) return all;
  return all.filter((r) => r.from >= from && r.to <= to);
}

/** What may change lines below its own: quotes and comments, and YAML's
 *  block text (`|`, `>`). */
const UNSAFE_SOURCE_EDIT = /["'`\\#%\n\r/*![\]|>]/;

/** For a source file, while `language()` (its name may change) has names to
 *  mark: those names, where it shows. */
export const sourceBuiltins = (language: () => string) => ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    was: string;
    constructor(view: EditorView) {
      this.was = language();
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      const now = language();
      if (now !== this.was) {
        this.was = now;
        this.decorations = this.build(u.view);
        return;
      }
      if (!namerOf(now)) return;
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
          if (from < to) add.push(...builtinMarks(u.state, from, to, undefined, this.was));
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
      return Decoration.set(view.visibleRanges.flatMap(({ from, to }) => builtinMarks(view.state, from, to, undefined, this.was)), true);
    }
  },
  { decorations: (v) => v.decorations },
);
