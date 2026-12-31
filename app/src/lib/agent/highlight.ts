// Code blocks in agent replies, coloured as the editor colours them: the same
// language list (loaded on first use), fenced-code rules, and highlight styles.
import { LanguageDescription } from "@codemirror/language";
import { languages } from "../editor/languages";
import { type Parser, type Tree, TreeFragment } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import { LRParser } from "@lezer/lr";
import { StyleModule } from "style-mod";
import { codeHighlightsFor } from "../editor/theme";
import { magicRanges, namerOf } from "../editor/builtins";
import { isPlainText } from "../notebook/blockLanguages";
import { isPython } from "../notebook/notebook";
import { fenceWords } from "../editor/codeBlocks";
import { isRustFile, magicAt, packageFiles } from "../notebook/cellMagic";
import { fencedMarkdown } from "../editor/syntax";
import { BoundedMap } from "../boundedMap";

/** A piece of one line: its text and the highlight style's class, if any. */
export interface Span {
  text: string;
  cls: string;
}

const mountedModules = new WeakSet<StyleModule>();

function mountStyles(styles: ReturnType<typeof codeHighlightsFor>) {
  if (typeof document === "undefined") return;
  for (const style of styles) {
    const mod = style.module;
    if (mod && !mountedModules.has(mod)) {
      StyleModule.mount(document, mod);
      mountedModules.add(mod);
    }
  }
}

/** Highlighted code blocks kept by language and text, so reopening chats or
 *  unfolding/toggling panels is an instant cache hit. */
const highlightedCache = new BoundedMap<string, Span[][]>(200);

/** The last code coloured: a block streaming in grows at its end, so its
 *  next parse reuses this one and lezer re-reads only the end. */
let last: { parser: Parser; code: string; tree: Tree } | null = null;

/** Each language's parser with small buffers. Lezer reuses whole subtrees,
 *  never buffers, and by default a code block's tree is one buffer, so every
 *  chunk of a streamed block was parsed afresh. */
const streaming = new WeakMap<Parser, Parser>();
function parserOf(parser: Parser): Parser {
  if (!(parser instanceof LRParser)) return parser;
  let small = streaming.get(parser);
  if (!small) streaming.set(parser, (small = parser.configure({ bufferLength: 128 })));
  return small;
}

/** The lines last returned: a line coloured as before is the same array, so
 *  a block streaming in redraws only its end. */
let shown: Span[][] = [];

const sameLine = (a: Span[], b: Span[]) => a.length === b.length && a.every((s, i) => s.text === b[i].text && s.cls === b[i].cls);

type Resolved = { name: string; parser: Parser; desc?: undefined } | { name: string; parser?: undefined; desc: LanguageDescription };

const described = new Map<string, Resolved | null>();

/** The language a fence's info string names: matching `setup.ts` (`fenceWords`,
 *  `manim` as Python, `markdown`/`md` as `fencedMarkdown`), else by name,
 *  alias, or file extension (`py`, `rs`). */
function describe(lang: string): Resolved | null {
  const word = fenceWords(lang)[0] ?? "";
  // Not looked up: `text` would match LaTeX's `tex`.
  if (isPlainText(word)) return null;
  const key = word.toLowerCase();
  let cached = described.get(key);
  if (cached === undefined) {
    if (key === "markdown" || key === "md") {
      cached = { name: "Markdown", parser: fencedMarkdown.parser };
    } else {
      const target = key === "manim" ? "python" : word;
      const desc = LanguageDescription.matchLanguageName(languages, target, true) ?? LanguageDescription.matchFilename(languages, `x.${target}`);
      cached = desc ? { name: desc.name, desc } : null;
    }
    described.set(key, cached);
  }
  return cached;
}

function splitLines(code: string, extra: readonly [number, number, string][], emitTree?: (emit: (from: number, to: number, cls: string) => void) => void): Span[][] {
  const lines: Span[][] = [[]];
  const pushSlice = (from: number, to: number, cls: string) => {
    let pos = from;
    while (pos < to) {
      const nl = code.indexOf("\n", pos);
      if (nl < 0 || nl >= to) {
        const text = code.slice(pos, to);
        const line = lines[lines.length - 1];
        const prev = line[line.length - 1];
        if (prev && prev.cls === cls) prev.text += text;
        else line.push({ text, cls });
        break;
      }
      if (nl > pos) {
        const text = code.slice(pos, nl);
        const line = lines[lines.length - 1];
        const prev = line[line.length - 1];
        if (prev && prev.cls === cls) prev.text += text;
        else line.push({ text, cls });
      }
      lines.push([]);
      pos = nl + 1;
    }
  };
  let pos = 0;
  let bi = 0;
  const emitRange = (from: number, to: number, cls: string) => {
    let cur = from;
    while (bi < extra.length && extra[bi][1] <= cur) bi++;
    while (cur < to) {
      if (bi >= extra.length || extra[bi][0] >= to) {
        pushSlice(cur, to, cls);
        return;
      }
      const [bf, bt, extraCls] = extra[bi];
      if (bf > cur) {
        pushSlice(cur, bf, cls);
        cur = bf;
      }
      const stop = bt < to ? bt : to;
      pushSlice(cur, stop, cls ? `${cls} ${extraCls}` : extraCls);
      cur = stop;
      if (bt <= cur) bi++;
    }
  };
  if (emitTree) {
    emitTree((from, to, cls) => {
      if (to <= from) return;
      if (from > pos) emitRange(pos, from, "");
      emitRange(from, to, cls);
      pos = to;
    });
  }
  if (pos < code.length) emitRange(pos, code.length, "");
  return lines;
}

/** `code` split into lines of coloured spans: null if `lang` isn't a
 *  language the editor knows, undefined if it is but hasn't loaded yet. */
export function highlightNow(code: string, lang: string): Span[][] | null | undefined {
  const found = describe(lang);
  if (!found) return null;
  if (found.desc && !found.desc.support) return undefined;
  const styles = codeHighlightsFor(found.name);
  mountStyles(styles);
  const cacheKey = `${found.name}\0${code}`;
  const cached = highlightedCache.get(cacheKey);
  if (cached) return cached;

  const python = isPython(found.name);
  const header = magicAt((a, b) => code.slice(a, b), 0, code.length, python);
  const extra: [number, number, string][] = [];
  let lines: Span[][];

  if (header?.foreign) {
    extra.push([header.from, header.to, "cm-magic"]);
    lines = splitLines(code, extra);
  } else {
    const bodyOffset = header && !python ? header.body : 0;
    let body = bodyOffset > 0 ? code.slice(bodyOffset) : code;
    if (header?.packageName !== undefined) {
      // What isn't Rust is blanked, so the rest stays where it is.
      const blank = (from: number, to: number) => {
        body = body.slice(0, from - bodyOffset) + body.slice(from - bodyOffset, to - bodyOffset).replace(/[^\n]/g, " ") + body.slice(to - bodyOffset);
      };
      for (const f of packageFiles(code, bodyOffset)) {
        if (f.to > f.from) extra.push([f.from, f.to, "cm-magic"]);
        blank(f.from, isRustFile(f) ? f.to : f.end);
      }
    }
    const baseParser = found.parser ?? found.desc!.support!.language.parser;
    const parser = parserOf(baseParser);
    const end = last?.code.length ?? 0;
    const grew = last?.parser === parser && body.startsWith(last.code);
    const fragments = grew
      ? TreeFragment.applyChanges(TreeFragment.addTree(last!.tree), [{ fromA: end, toA: end, fromB: end, toB: body.length }])
      : undefined;
    const tree = parser.parse(body, fragments);
    last = { parser, code: body, tree };
    if (python) for (const [f, t] of magicRanges(code)) extra.push([f, t, "cm-magic"]);
    else if (header) extra.push([header.from, header.to, "cm-magic"]);
    const namer = namerOf(found.name);
    if (namer) {
      tree.iterate({
        enter: (node) => {
          const cls = namer(node, () => body.slice(node.from, node.to));
          if (cls) extra.push([node.from + bodyOffset, node.to + bodyOffset, cls]);
        },
      });
    }
    extra.sort((a, b) => a[0] - b[0]);
    lines = splitLines(code, extra, (emit) => {
      if (bodyOffset < code.length) {
        highlightTree(tree, styles, (from, to, cls) => emit(from + bodyOffset, to + bodyOffset, cls));
      }
    });
  }

  for (let i = 0; i < lines.length && i < shown.length; i++) if (sameLine(lines[i], shown[i])) lines[i] = shown[i];
  shown = lines;
  highlightedCache.set(cacheKey, lines);
  return lines;
}

/** Loads `lang`'s parser; true once `highlightNow` can colour it. */
export async function loadLanguage(lang: string): Promise<boolean> {
  const found = describe(lang);
  if (!found) return false;
  if (found.desc && !found.desc.support) await found.desc.load();
  return true;
}
