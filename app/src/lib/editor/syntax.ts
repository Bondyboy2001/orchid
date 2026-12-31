// Obsidian syntax for @lezer/markdown: [[wikilinks]], ![[embeds]],
// ==highlights==, %%comments%%, $inline$ and $$block$$ math (TeX's own \( \), \[ \] and
// \begin{align} too), YAML frontmatter. The parse tree
// drives highlighting, live preview and link following.
import { defineLanguageFacet, ensureSyntaxTree, foldNodeProp, Language, languageDataProp } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Input, SyntaxNode } from "@lezer/common";
import { tags as t } from "@lezer/highlight";
import type { BlockContext, InlineContext, LeafBlock, LeafBlockParser, Line, MarkdownConfig, MarkdownExtension, MarkdownParser } from "@lezer/markdown";
import { GFM, parser as baseMarkdownParser } from "@lezer/markdown";
import { TASK_MARKER } from "../taskBox";

const OPEN_BRACKET = 91; // [
const BANG = 33; // !
const EQUALS = 61; // =
const PERCENT = 37; // %
const DOLLAR = 36; // $
const BACKSLASH = 92; // \
const OPEN_PAREN = 40; // (
const Punctuation = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\p{P}\p{S}]/u;

/** `[[target|alias]]` starting at `pos` (the first `[`), or -1. */
function wikilink(cx: InlineContext, pos: number, start: number, type: string): number {
  const text = cx.slice(pos, cx.end);
  // Inside tables the alias pipe is escaped: `[[target\|alias]]`.
  const m = /^\[\[([^\]\n[]+?)(?:\\?\|([^\]\n[]*))?\]\]/.exec(text);
  if (!m || !m[1].trim()) return -1;
  const targetFrom = pos + 2;
  const targetTo = targetFrom + m[1].length;
  const end = pos + m[0].length;
  const children = [cx.elt("WikiLinkMark", start, pos + 2), cx.elt("WikiLinkTarget", targetFrom, targetTo)];
  if (m[2] !== undefined) children.push(cx.elt("WikiLinkAlias", end - 2 - m[2].length, end - 2));
  children.push(cx.elt("WikiLinkMark", end - 2, end));
  return cx.addElement(cx.elt(type, start, end, children));
}

const HighlightDelim = { resolve: "Highlight", mark: "HighlightMark" };

/** Maths in a line: `$$x$$` (display) and `$x$` (no space just inside
 *  either dollar, no digit right after the close; `\$` is a dollar in it, unless nothing closes it later: `$x \$` as a command is typed). html.ts reads HTML's
 *  text with them too. */
export const DISPLAY_TEX = String.raw`\$\$([^\n]*?)\$\$`;
export const INLINE_TEX = String.raw`\$((?:\\[^\n]|[^\s$\\])(?:(?:\\[^\n]|[^$\n\\])*(?:\\\S|[^\s$\\]))?|[^\s$](?:[^$\n]*[^\s$])?)\$(?!\d)`;
const DISPLAY_AT = new RegExp(`^${DISPLAY_TEX}`);
const INLINE_AT = new RegExp(`^${INLINE_TEX}`);

/** Links, footnotes, code and more escaped brackets: Markdown, which TeX's own don't hold. */
const MARKDOWN_INSIDE = /\]\(|\[\[|\[\^|:\/\/|`|(?<!\\)\\\(/;
/** Two words of prose, looked for outside commands and braces. */
const WORDS = /\p{L}{2,}[ ,;:]+\p{L}{2,}/u;
const TEX_ONLY = /\\[A-Za-z]|(?<!\\)\^|(?<![\p{L}\p{N}]{2})(?<=[\p{L}\p{N})}])_/u;

/** Whether what is between `\(` and `\)` or `\[` and `\]` is a formula. In
 *  Markdown those are brackets with an escape each, and many tools escape them
 *  so in prose. "tex": only TeX is written so; "maybe": letters and signs, no
 *  words (`\(n + 1\)`), which may be either; null: prose. */
export function bracketedTex(tex: string): "tex" | "maybe" | null {
  if (MARKDOWN_INSIDE.test(tex) || WORDS.test(tex.replace(/\\[A-Za-z]+/g, "").replace(/\{[^{}]*\}/g, ""))) return null;
  if (TEX_ONLY.test(tex)) return "tex";
  // `i.e.`, a word, a character that is one. Where brackets are escaped, a bare one is TeX's.
  if (/\p{L}{2}|\p{Lo}|\p{L}\./u.test(tex)) return null;
  return /\p{L}|(?<!\\)[()[\]]/u.test(tex) ? "maybe" : null;
}

/** Elements left to CommonMark: void ones (never closed), those it already
 *  runs to their closing tag, and `<details>`, whose body is Markdown
 *  (livePreview.ts draws it). */
const OWN_END = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr|details|pre|script|style|textarea)$/i;

/** Elements omitted from CommonMark's block-tag list that still stand as an
 *  HTMLBlock when opened and closed on one line (e.g. a minified `<svg>…</svg>`). */
const SINGLE_LINE_HTML = /^(svg|math|canvas|video|audio|picture)$/i;
const htmlTagPatterns = new Map<string, { tag: RegExp; end: RegExp }>();
function htmlPatterns(name: string) {
  const key = name.toLowerCase();
  let pair = htmlTagPatterns.get(key);
  if (!pair) {
    pair = {
      tag: new RegExp(`<(/?)${key}(?=[\\s/>])[^>]*?(/?)>`, "gi"),
      end: new RegExp(`(?:</${key}\\s*>|/>)\\s*$`, "i"),
    };
    htmlTagPatterns.set(key, pair);
  }
  return pair;
}
function htmlDepth(text: string, tag: RegExp): number {
  tag.lastIndex = 0;
  let d = 0;
  for (let m; (m = tag.exec(text));) {
    if (!m[2]) d += m[1] ? -1 : 1;
  }
  return d;
}

/** Whether `line` is a complete single-line `SINGLE_LINE_HTML` element (or
 *  adjacent elements of the same tag) with nothing else on the line. */
function isSingleLineHtml(line: Line): boolean {
  if (line.indent >= 4 || line.text.charCodeAt(line.pos) !== 60 /* < */) return false;
  const text = line.text.slice(line.pos);
  const name = /^<([a-z][\w-]*)(?=[\s/>]|$)/i.exec(text)?.[1];
  if (!name || !SINGLE_LINE_HTML.test(name)) return false;
  const { tag, end } = htmlPatterns(name);
  return htmlDepth(text, tag) === 0 && end.test(text);
}

/** An HTML element as one HTMLBlock up to the tag closing it, blank lines
 *  inside and all: CommonMark ends it at the first blank line and reads the
 *  rest as Markdown (its indented lines as code). Like `$$`, one never closed
 *  runs to the end of the note. */
function htmlElement(cx: BlockContext, line: Line): boolean {
  if (line.indent >= 4 || line.text.charCodeAt(line.pos) !== 60 /* < */ || cx.parentType().name !== "Document") return false;
  const name = /^<([a-z][\w-]*)(?=[\s/>]|$)/i.exec(line.text.slice(line.pos))?.[1];
  if (!name || OWN_END.test(name)) return false;
  const { tag, end: closing } = htmlPatterns(name);
  let open = htmlDepth(line.text, tag);
  const start = cx.lineStart + line.pos;
  if (open <= 0) {
    if (open !== 0 || !SINGLE_LINE_HTML.test(name) || !closing.test(line.text)) return false;
    cx.addElement(cx.elt("HTMLBlock", start, cx.lineStart + line.text.length));
    cx.nextLine();
    return true;
  }
  let end = -1;
  while (cx.nextLine()) {
    open += htmlDepth(line.text, tag);
    if (open <= 0) {
      end = cx.lineStart + line.text.length;
      cx.nextLine();
      break;
    }
  }
  if (end < 0) end = cx.prevLineEnd();
  cx.addElement(cx.elt("HTMLBlock", start, end));
  return true;
}

/** Where the first `close` (`$$`, `\]`) in TeX `text` from `at` on is, or -1. Commands
 *  are read whole: `\$` is a dollar in the TeX, and `\\` before a `]` a new row. */
export function closeAt(text: string, at: number, close = "$$"): number {
  for (let i = at; i < text.length; i += text.charCodeAt(i) === BACKSLASH ? 2 : 1) if (text.startsWith(close, i)) return i;
  return -1;
}

/** Whether a `$$` at `at` in `line` starts a block: closed on the same line,
 *  with text after it, it is a formula in a line of text. */
export function opensMathBlock(line: string, at: number): boolean {
  if (!line.startsWith("$$", at)) return false;
  const close = closeAt(line, at + 2);
  return close < 0 || !line.slice(close + 2).trim();
}

/** The environments that are display maths without `$$` around them. */
const DISPLAY_ENVIRONMENT = /^\\begin\{((?:equation|align|alignat|gather|multline)\*?)\}/;
/** How far the end of a formula in `\[` or an environment is looked for. */
const FORMULA_MOST = 8000;

/** The end of the formula that `\[` or `\begin{align}` starts at `line`'s text, or
 *  null. Unlike `$$`, both also start prose, so one counts only if it ends,
 *  with no blank line before that, as in TeX, and reads as a formula. */
function texBlock(cx: BlockContext, line: Line): { mark: number; close: string } | null {
  if (line.text.charCodeAt(line.pos) !== BACKSLASH) return null;
  const rest = line.text.slice(line.pos);
  const environment = DISPLAY_ENVIRONMENT.exec(rest);
  if (!environment && !rest.startsWith("\\[")) return null;
  // Not in its types, as in `commentedYaml`.
  const { input } = cx as unknown as { input: Input };
  const from = cx.lineStart + line.pos;
  const ahead = input.read(from, Math.min(input.length, from + FORMULA_MOST)).split(/\n[ \t>]*(?:\n|$)/, 1)[0];
  if (environment) {
    const close = `\\end{${environment[1]}}`;
    return closeAt(ahead, 0, close) >= 0 ? { mark: 0, close } : null;
  }
  const end = closeAt(ahead, 2, "\\]");
  // After it, only punctuation: `\[1\] A. Author` is a reference.
  if (end < 0 || !/^[ \t]*[.,;]?[ \t]*(?:\n|$)/.test(ahead.slice(end + 2))) return null;
  const inside = ahead.slice(2, end);
  // Nobody sets prose out with its brackets on lines of their own.
  const apart = /^[ \t]*\n[^]*\n[ \t>]*$/.test(inside) && !MARKDOWN_INSIDE.test(inside);
  const sure = bracketedTex(inside);
  return apart || sure === "tex" || (sure && /[=<>+]/.test(inside)) ? { mark: 2, close: "\\]" } : null;
}

function blockMath(cx: BlockContext, line: Line): boolean {
  const tex = texBlock(cx, line);
  if (!tex && !opensMathBlock(line.text, line.pos)) return false;
  const { mark, close } = tex ?? { mark: 2, close: "$$" };
  const start = cx.lineStart + line.pos;
  const marks = mark ? [cx.elt("MathMark", start, start + mark)] : [];
  let at = closeAt(line.text, line.pos + mark, close);
  while (at < 0 && cx.nextLine()) at = closeAt(line.text, line.pos, close);
  if (at < 0) {
    cx.addElement(cx.elt("BlockMath", start, cx.prevLineEnd(), marks));
    return true;
  }
  const end = cx.lineStart + at + close.length;
  // What follows on its last line (`$$ (1)`, `$$ where`) is text, whatever it starts with.
  const text = line.text.slice(at + close.length).trimEnd();
  if (mark) marks.push(cx.elt("MathMark", end - mark, end));
  cx.addElement(cx.elt("BlockMath", start, end, marks));
  const from = end + /^\s*/.exec(text)![0].length;
  if (text.trim()) cx.addElement(cx.elt("Paragraph", from, end + text.length, cx.parser.parseInline(text.trim(), from)));
  cx.nextLine();
  return true;
}

const FENCE = /^(---|\.\.\.)\s*$/;

const KEY = /^[\p{L}\p{N}_"'][^:]*:(\s|$)/u;
/** How far frontmatter that starts with a comment is looked through. */
const COMMENTED_MOST = 8000;

/** Whether the note starts with closed frontmatter that has a property and,
 *  besides, only comments, blank lines and what is under a property: its first
 *  line, a `#` comment, could as well be a heading under a rule. */
function commentedYaml(cx: BlockContext): boolean {
  // Not in its types; the parser's own line reader goes one line ahead only.
  const { input } = cx as unknown as { input: Input };
  let keyed = false;
  for (const line of input.read(0, Math.min(input.length, COMMENTED_MOST)).split("\n").slice(1)) {
    if (FENCE.test(line)) return keyed;
    if (KEY.test(line)) keyed = true;
    else if (!/^(#|\s*$)/.test(line) && !(keyed && /^(\s|- )/.test(line))) return false;
  }
  return false;
}

const YAML_LINKS = new Set(["Link", "Autolink", "URL", "WikiLink"]);

/** `---` YAML `---` as the first thing in the note. The line after the opening
 *  `---` must look like YAML (or close it), which keeps a note that starts with
 *  a rule a rule. */
function frontmatter(cx: BlockContext, line: Line): boolean {
  if (cx.lineStart !== 0 || line.pos !== 0 || !/^---\s*$/.test(line.text)) return false;
  const next = cx.peekLine();
  if (!FENCE.test(next) && !KEY.test(next) && !(next.startsWith("#") && commentedYaml(cx))) return false;
  const marks = [cx.elt("FrontmatterMark", 0, 3)];
  const links: { text: string; from: number }[] = [];
  let end = -1;
  while (cx.nextLine()) {
    if (/\]\(|\[\[|:\/\//.test(line.text)) links.push({ text: line.text, from: cx.lineStart });
    if (FENCE.test(line.text)) {
      end = cx.lineStart + 3;
      marks.push(cx.elt("FrontmatterMark", cx.lineStart, end));
      cx.nextLine();
      break;
    }
  }
  if (end < 0) end = cx.prevLineEnd();
  // Of Markdown, only links count in it.
  else {
    const { types } = cx.parser.nodeSet;
    const found = links.flatMap(({ text, from }) => cx.parser.parseInline(text, from).filter((e) => YAML_LINKS.has(types[e.type].name)));
    marks.splice(1, 0, ...found);
  }
  cx.addElement(cx.elt("Frontmatter", 0, end, marks));
  return true;
}

/** A task item's paragraph, built as GFM's own task parser builds it. */
class TaskParser implements LeafBlockParser {
  nextLine() {
    return false;
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    cx.addLeafElement(
      leaf,
      cx.elt("Task", leaf.start, leaf.start + leaf.content.length, [
        cx.elt("TaskMarker", leaf.start, leaf.start + 3),
        ...cx.parser.parseInline(leaf.content.slice(3), leaf.start + 3),
      ]),
    );
    return true;
  }
}

/** A footnote's label, as in `[^1]` or `[^note]`. */
export const FOOTNOTE_LABEL = String.raw`[^\s[\]^]+`;
const FOOTNOTE_REF = new RegExp(String.raw`^\[\^(${FOOTNOTE_LABEL})\]`);
const FOOTNOTE_DEF = new RegExp(String.raw`^\[\^(${FOOTNOTE_LABEL})\]:`);

/** `[^label]: text`: a footnote's definition, its text read as inline Markdown. */
class FootnoteParser implements LeafBlockParser {
  // A definition is nothing else, whatever follows: with a line under it,
  // `[^1]: https://…` would end there as a link's reference, and vanish.
  nextLine(_cx: BlockContext, _line: Line, leaf: LeafBlock) {
    leaf.parsers.splice(0, leaf.parsers.length, this);
    return false;
  }
  finish(cx: BlockContext, leaf: LeafBlock) {
    const m = FOOTNOTE_DEF.exec(leaf.content);
    if (!m) return false;
    const labelFrom = leaf.start + 2;
    const labelTo = labelFrom + m[1].length;
    const textFrom = leaf.start + m[0].length;
    cx.addLeafElement(
      leaf,
      cx.elt("FootnoteDefinition", leaf.start, leaf.start + leaf.content.length, [
        cx.elt("FootnoteMark", leaf.start, labelFrom),
        cx.elt("FootnoteLabel", labelFrom, labelTo),
        cx.elt("FootnoteMark", labelTo, textFrom),
        ...cx.parser.parseInline(leaf.content.slice(m[0].length), textFrom),
      ]),
    );
    return true;
  }
}

/** A list item with text, at the start of what is left of a line. */
const LIST_ITEM = /^(?:[-*+]|(\d{1,2})[.)])[ \t]+(?![-*_ \t]*$)/;

/** The list item `line` starts when indented so far that CommonMark would read
 *  code there (or, under a paragraph, more of its text), else null. */
const indentedItem = (line: Line) => (line.indent >= line.baseIndent + 4 ? LIST_ITEM.exec(line.text.slice(line.pos)) : null);

/** A list item with no text yet, all that is left of a line. */
const EMPTY_ITEM = /^(?:[-*+]|(\d{1,2})[.)])[ \t]*$/;

/** What Lezer keeps of the blocks a line is in; missing from its types. */
type Context = { type: number; value: number };
type Internals = { stack: Context[]; finishLeaf(leaf: LeafBlock): void };
type LineDepth = { depth: number };
type SkipMarkup = Record<number, (context: Context, cx: BlockContext, line: Line) => boolean>;

/** The item `line` adds to a list it is still in, but not in an item of, when
 *  indented as far as an `indentedItem`; one with no text yet counts. */
function siblingItem(line: Line, ordered: boolean, delimiter: number) {
  const item = indentedItem(line) ?? (line.indent >= line.baseIndent + 4 ? EMPTY_ITEM.exec(line.text.slice(line.pos)) : null);
  const same = item && (item[1] !== undefined) === ordered && line.text.charCodeAt(line.pos + /[ \t]|$/.exec(item[0])!.index - 1) === delimiter;
  return same ? item : null;
}

/** `parser` with the items of a list indented as far as code in one list: Lezer
 *  ends a list at any line indented so far that isn't in its last item. */
function joinIndentedLists(parser: MarkdownParser): MarkdownParser {
  const skip = (parser as unknown as { skipContextMarkup: SkipMarkup }).skipContextMarkup;
  for (const name of ["BulletList", "OrderedList"]) {
    const type = parser.nodeSet.types.find((t) => t.name === name)!.id;
    const within = skip[type];
    skip[type] = (list, cx, line) => within(list, cx, line) || !!siblingItem(line, name === "OrderedList", list.value);
  }
  return parser;
}

/** `base` as a note's Markdown is read: with `extensions`, `obsidian` among them. */
export const noteParser = (base: MarkdownParser, extensions: MarkdownExtension) => joinIndentedLists(base.configure(extensions));

/** Starts a list, or its next item, at an `indentedItem`, as Obsidian does. */
function indentedList(cx: BlockContext, line: Line): boolean | null {
  const parent = cx.parentType().name;
  const { stack } = cx as unknown as Internals;
  const joined = parent.endsWith("List") ? siblingItem(line, parent === "OrderedList", stack[stack.length - 1].value) : null;
  const item = joined ?? indentedItem(line);
  if (!item) return false;
  const markTo = line.pos + /[ \t]|$/.exec(item[0])!.index;
  const afterMark = line.countIndent(markTo, line.pos, line.indent);
  const textFrom = line.skipSpace(markTo);
  const textAt = line.countIndent(textFrom, markTo, afterMark);
  // Text five columns past its marker is code inside the item, as in any list.
  const base = textFrom === line.text.length || textAt >= afterMark + 5 ? afterMark + 1 : textAt;
  if (!joined) cx.startComposite(item[1] === undefined ? "BulletList" : "OrderedList", line.basePos, line.text.charCodeAt(markTo - 1));
  cx.startComposite("ListItem", line.basePos, base - line.baseIndent);
  cx.addElement(cx.elt("ListMark", cx.lineStart + line.pos, cx.lineStart + markTo));
  line.moveBaseColumn(base);
  return null;
}

/** Ends a paragraph at an `indentedItem` under it (`endLeaf` isn't asked about
 *  lines indented so far). A number only starts a list there at 1, as in
 *  CommonMark, unless it goes on from the item above. */
const endAtIndentedItem: LeafBlockParser = {
  nextLine(cx, line, leaf) {
    const { stack } = cx as unknown as Internals;
    const inItem = cx.parentType().name === "ListItem";
    // Past the item the paragraph is in, but still in its list.
    const next = inItem && (line as unknown as LineDepth).depth === stack.length - 1;
    const item = indentedItem(line) ?? (next && line.indent >= line.baseIndent + 4 ? EMPTY_ITEM.exec(line.text.slice(line.pos)) : null);
    if (!item || (item[1] !== undefined && item[1] !== "1" && !inItem)) return false;
    (cx as unknown as Internals).finishLeaf(leaf);
    return true;
  },
  finish: () => false,
};

export const obsidian: MarkdownConfig = {
  remove: ["TaskList"],
  props: [foldNodeProp.add({ FencedCode: () => null, CodeBlock: () => null })],
  defineNodes: [
    { name: "WikiLink", style: t.link },
    { name: "Embed", style: t.link },
    { name: "WikiLinkMark", style: t.processingInstruction },
    { name: "WikiLinkTarget" },
    { name: "WikiLinkAlias" },
    { name: "Highlight", style: { "Highlight/...": t.special(t.content) } },
    { name: "HighlightMark", style: t.processingInstruction },
    { name: "Comment", style: t.comment },
    { name: "InlineMath", style: t.special(t.string) },
    { name: "BlockMath", block: true, style: t.special(t.string) },
    { name: "MathMark", style: t.processingInstruction },
    { name: "Frontmatter", block: true, style: t.meta },
    { name: "FrontmatterMark", style: t.processingInstruction },
    // As GFM defines them (whichever comes first is kept).
    { name: "Task", block: true, style: t.list },
    { name: "TaskMarker", style: t.atom },
    { name: "FootnoteRef", style: t.link },
    { name: "FootnoteDefinition", block: true },
    { name: "FootnoteMark", style: t.processingInstruction },
    { name: "FootnoteLabel", style: t.labelName },
  ],
  parseInline: [
    {
      name: "FootnoteRef",
      parse(cx, next, pos) {
        if (next !== OPEN_BRACKET || cx.char(pos + 1) !== 94 /* ^ */) return -1;
        const m = FOOTNOTE_REF.exec(cx.slice(pos, cx.end));
        if (!m) return -1;
        const end = pos + m[0].length;
        return cx.addElement(
          cx.elt("FootnoteRef", pos, end, [
            cx.elt("FootnoteMark", pos, pos + 2),
            cx.elt("FootnoteLabel", pos + 2, end - 1),
            cx.elt("FootnoteMark", end - 1, end),
          ]),
        );
      },
      before: "Link",
    },
    {
      name: "Embed",
      parse: (cx, next, pos) =>
        next === BANG && cx.char(pos + 1) === OPEN_BRACKET && cx.char(pos + 2) === OPEN_BRACKET
          ? wikilink(cx, pos + 1, pos, "Embed")
          : -1,
      before: "Image",
    },
    {
      name: "WikiLink",
      parse: (cx, next, pos) =>
        next === OPEN_BRACKET && cx.char(pos + 1) === OPEN_BRACKET ? wikilink(cx, pos, pos, "WikiLink") : -1,
      before: "Link",
    },
    {
      name: "Highlight",
      parse(cx, next, pos) {
        if (next !== EQUALS || cx.char(pos + 1) !== EQUALS || cx.char(pos + 2) === EQUALS) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        const sBefore = /\s|^$/.test(before);
        const sAfter = /\s|^$/.test(after);
        const pBefore = Punctuation.test(before);
        const pAfter = Punctuation.test(after);
        return cx.addDelimiter(
          HighlightDelim, pos, pos + 2,
          !sAfter && (!pAfter || sBefore || pBefore),
          !sBefore && (!pBefore || sAfter || pAfter),
        );
      },
      after: "Emphasis",
    },
    {
      name: "Comment",
      parse(cx, next, pos) {
        if (next !== PERCENT || cx.char(pos + 1) !== PERCENT) return -1;
        const close = cx.slice(pos + 2, cx.end).indexOf("%%");
        return close < 0 ? -1 : cx.addElement(cx.elt("Comment", pos, pos + 2 + close + 2));
      },
    },
    {
      name: "InlineMath",
      parse(cx, next, pos) {
        if (next === BACKSLASH && cx.char(pos + 1) === OPEN_PAREN) {
          const m = /^\\\(((?:\\[^\n)]|[^\n\\])+?)\\\)/.exec(cx.slice(pos, cx.end));
          const sure = m && bracketedTex(m[1]);
          // Against a word, `file\(s\)` and `P\(x\)` are brackets.
          if (!m || !sure || (sure === "maybe" && /[\p{L}\p{N}]/u.test(cx.slice(Math.max(cx.offset, pos - 1), pos)))) return -1;
          const end = pos + m[0].length;
          return cx.addElement(cx.elt("InlineMath", pos, end, [cx.elt("MathMark", pos, pos + 2), cx.elt("MathMark", end - 2, end)]));
        }
        if (next !== DOLLAR) return -1;
        // `$$x$$` inside a line of text: display math, as Obsidian shows it.
        // `$x$`: no space just inside either dollar, no digit right after the close.
        const m = (cx.char(pos + 1) === DOLLAR ? DISPLAY_AT : INLINE_AT).exec(cx.slice(pos, cx.end));
        if (!m?.[1].trim()) return -1;
        const end = pos + m[0].length;
        const mark = m[0].startsWith("$$") ? 2 : 1;
        return cx.addElement(
          cx.elt("InlineMath", pos, end, [cx.elt("MathMark", pos, pos + mark), cx.elt("MathMark", end - mark, end)]),
        );
      },
      before: "Escape",
    },
  ],
  parseBlock: [
    {
      name: "IndentedList",
      parse: indentedList,
      leaf: () => endAtIndentedItem,
      before: "IndentedCode",
    },
    { name: "Frontmatter", parse: frontmatter, before: "FencedCode" },
    // Before link references, which `[^1]: https://…` would also be.
    {
      name: "Footnotes",
      leaf: (_cx, leaf) => (FOOTNOTE_DEF.test(leaf.content) ? new FootnoteParser() : null),
      // Each definition starts afresh, even straight after another line.
      endLeaf: (_cx, line) => line.text.charCodeAt(line.pos) === OPEN_BRACKET && FOOTNOTE_DEF.test(line.text.slice(line.pos)),
      before: "LinkReference",
    },
    { name: "HTMLElement", parse: htmlElement, endLeaf: (_cx, line) => isSingleLineHtml(line), before: "HTMLBlock" },
    // Tasks, in place of GFM's (which knows only `[ ]` and `[x]`): Obsidian's
    // in-progress `[/]` and cancelled `[-]` too.
    {
      name: "Tasks",
      leaf: (cx, leaf) => (TASK_MARKER.test(leaf.content) && cx.parentType().name === "ListItem" ? new TaskParser() : null),
      after: "SetextHeading",
    },
    {
      name: "BlockMath",
      parse: blockMath,
      // Like fenced code, `$$` may start right after a paragraph line.
      endLeaf: (cx, line) => opensMathBlock(line.text, line.pos) || !!texBlock(cx, line),
      before: "FencedCode",
    },
  ],
};

/** Shared GFM + Obsidian Markdown Lezer parser, compiled once per bundle. */
export const orchidMarkdownParser = noteParser(baseMarkdownParser, [GFM, obsidian]);

/** Markdown inside a fenced code block: the note's parser under a language of
 *  its own, so the note's styling (`orchidHighlight`, scoped to note Markdown)
 *  leaves it to `fencedMarkdownHighlight` and `codeHighlight`. */
const fencedMarkdownData = defineLanguageFacet();
export const fencedMarkdown = new Language(
  fencedMarkdownData,
  orchidMarkdownParser.configure({ props: [languageDataProp.add({ Document: fencedMarkdownData })] }),
  [],
  "markdown",
);

/** Whole-note operations need all block boundaries, without inline highlighting. */
export const markdownBlocks = noteParser(baseMarkdownParser, [GFM, obsidian]);
markdownBlocks.parseInline = () => [];

/** How many Blockquotes wrap `node`. */
export function quoteDepth(node: SyntaxNode): number {
  let depth = 0;
  for (let p = node.parent; p; p = p.parent) if (p.name === "Blockquote") depth++;
  return depth;
}

const quotePrefixes = new Map<number, RegExp>();

/** Strips up to `depth` leading blockquote markers (`> `) from every line after
 *  the first, leaving any further `>` (such as a math relation) untouched. */
export function stripQuotePrefix(text: string, depth: number): string {
  if (depth <= 0 || !text.includes("\n")) return text;
  let prefix = quotePrefixes.get(depth);
  if (!prefix) {
    prefix = new RegExp(`^(?:[ \\t]*>[ \\t]?){1,${depth}}`);
    quotePrefixes.set(depth, prefix);
  }
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) lines[i] = lines[i].replace(prefix, "");
  return lines.join("\n");
}

/** The TeX inside a `BlockMath` node, with enclosing blockquote `>` prefixes
 *  and the `$$` or `\[ \]` around it removed (an environment has neither). */
export function blockMathTex(node: SyntaxNode, slice: (from: number, to: number) => string): string {
  const [open, close] = node.getChildren("MathMark");
  return stripQuotePrefix(slice(open?.to ?? node.from, close?.from ?? node.to), quoteDepth(node)).trim();
}

/** `state` with its syntax tree parsed to the end (given up to `ms`), not
 *  only the first 3,000 characters CodeMirror parses at once. `ensureSyntaxTree`
 *  alone parses, but the tree `state` holds (what `syntaxTree` reads) stays
 *  as it was; a transaction takes the finished tree into the next state. */
export function parsedToEnd(state: EditorState, ms: number): EditorState {
  ensureSyntaxTree(state, state.doc.length, ms);
  return state.update({}).state;
}

/** `state` with its syntax tree parsed synchronously up to `upto` characters
 *  (at most `ms`), leaving the rest to CodeMirror's background parser. */
export function parsedUpTo(state: EditorState, upto: number, ms: number): EditorState {
  ensureSyntaxTree(state, Math.min(state.doc.length, upto), ms);
  return state.update({}).state;
}
