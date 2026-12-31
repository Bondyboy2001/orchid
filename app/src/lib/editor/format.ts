// Tidies a note's blank lines: exactly one around every heading, image line,
// code block, numbered list and $$ math block at the top of the note, at most
// one between other blocks, none at the start or end of a code block, and none
// at the start or end of the note (a notebook keeps one at its top, to write
// text on above its first cell). Linting a note also:
// - leaves at most one blank line inside lists and quotes;
// - removes a heading at its top that repeats the note's title;
// - puts maths written `\(x\)`, `\[x\]` or as a bare `\begin{align}` between dollars;
// - puts the `$$`s of a math block and its closing `\tag` and `\label` on lines
//   of their own and the rows of a wide matrix one to a line (mathLayout.ts);
// - drops space at the ends of lines and before punctuation, and leaves one
//   space between words and after a heading's `#`s;
// - sets brackets against their text and off the word before (parens.ts);
// - makes every bullet a `-` with one space after it, and list items of bullets
//   typed as characters (`- • text`, `• text`);
// - moves a space from just inside inline code's backticks to outside them;
// - puts a space after a number against an emoji (`1.🌟`), making it a list's;
// - joins the lines of a paragraph wrapped by hand (unwrap.ts);
// - removes divider lines (`---`, `***`, `___`);
// - sets a list straight under the text that introduces it (`Two are:`), indented by 3.
// None of these spaces or bullets changes if the note would then read otherwise
// (sameReading.ts).
// How far any other list is indented is left as written. A source file only loses the
// blank lines at its start and end (a patch, whose blank lines are its text,
// none: the callers leave it out).
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { ChangeSet, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { FORMATTED } from "./editOrigins";
import { extensionOf, fold } from "../paths";
import { applyChanges, type TextChange } from "../textChange";
import { headingTextOf } from "../state/outline";
import { dropBlockId, frontmatterEnd } from "../noteText";
import { MD_IMAGE_SRC } from "./embeds";
import { mathLineChanges, mathRowChanges } from "./mathLayout";
import { sameReading } from "./sameReading";
import { LITERAL, NOT_PROSE, within } from "./notProse";
import { parenChanges } from "./parens";
import { cutParagraphChanges, unwrapChanges } from "./unwrap";
import { bracketedTex, closeAt, INLINE_TEX, markdownBlocks as blocks, orchidMarkdownParser as parser } from "./syntax";

const SPACED = new Set([
  "ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6",
  "SetextHeading1", "SetextHeading2", "FencedCode", "CodeBlock", "BlockMath",
]);

/** `![[pic.png]]` or `![alt](pic.png)`; `\![` is an escaped `!`, not one. The
 *  `!` is looked for first, as few lines have one. */
const IMAGE_SRC = String.raw`(?=!\[)(?<=(?<!\\)(?:\\\\)*)(?:!\[\[[^\]\n]+\]\]|${MD_IMAGE_SRC})`;
const IMAGE = new RegExp(IMAGE_SRC, "g");
const IMAGE_GROUP = `(?:${IMAGE_SRC})(?:[ \\t]*(?:${IMAGE_SRC}))*`;
const BLOCK_ID_TAIL = String.raw`(?:[ \t]+\^[a-zA-Z0-9-]+)?`;
/** An image with text after it on its line, and one with text before it. */
const LEADING_IMAGE = new RegExp(`^[ \\t]*(${IMAGE_GROUP})([ \\t]*)(.+)$`);
const TRAILING_IMAGE = new RegExp(`^(.+?)([ \\t]*)(${IMAGE_GROUP}${BLOCK_ID_TAIL})[ \\t]*$`);

/** Text that starts a sentence, and text that ends one, in brackets, quotes or
 *  marks (`**`) or not. An image beside any other is part of the sentence, as a
 *  formula drawn as a picture is. */
const SENTENCE_START = /^[\p{Ps}\p{Pi}\p{Quotation_Mark}*_~=]*[\p{Lu}\p{Lt}\p{Lo}]/u;
const SENTENCE_END = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}\p{Quotation_Mark}*_~=]*$/u;

/** Images that are links (`[![badge](a.svg)](url)`). */
const LINKED_IMAGES = new RegExp(`\\[(?:${IMAGE_SRC}|!\\[[^\\]]*\\])\\](?:\\([^)]*\\)|\\[[^\\]]*\\])`, "g");

/** Whether `text`, beside an image, is more images: a row of them is one line. */
const moreImages = (text: string) => !INK.test(text.replace(LINKED_IMAGES, "").replace(IMAGE, ""));

/** A line that shows only images (with an optional trailing `^block-id`). */
function imageLine(line: string): boolean {
  if (!line.includes("![")) return false;
  const withoutId = dropBlockId(line);
  const rest = withoutId.replace(IMAGE, "");
  return rest !== withoutId && rest.trim() === "";
}

/** A paragraph's line indented this far: alone, it would be a code block. */
const CODE_INDENT = /^(?: {0,3}\t| {4})/;

/** Lines `from`–`to` (0-based, inclusive) and character span `fromPos`–`toPos`
 *  of one block; `spaced` when it wants a blank line either side. A `farList`
 *  is one indented as far as code; a `run` ends in text on the last line of
 *  its maths (`$$ where`), which may go on below. */
type Unit = { from: number; to: number; fromPos: number; toPos: number; spaced: boolean; afterList?: boolean; farList?: boolean; frontmatter?: boolean; run?: boolean };

/** `text`'s lines, where each starts, and the line a position is on. */
function lineIndex(text: string) {
  const lines = text.split("\n");
  const starts: number[] = [];
  for (let i = 0, at = 0; i < lines.length; at += lines[i].length + 1, i++) starts.push(at);
  const lineAt = (pos: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return { lines, starts, lineAt };
}
type Lines = ReturnType<typeof lineIndex>;

/** Blank as Markdown reads it: only spaces and tabs. A line of other
 *  space (a no-break space, put there to hold a gap open) is text. */
const blankLine = (line: string) => /^[ \t\r]*$/.test(line);

/** Anything but the space a blank line is made of. */
const INK = /[^ \t\r\n]/;

/** How much of `text` is blank lines above its first line with anything on it. */
function leadingBlanks(text: string): number {
  const first = text.search(INK);
  return first < 0 ? 0 : text.lastIndexOf("\n", first) + 1;
}

/** The changes that tidy note `text`, in document order. `tree` is `text`'s
 *  parse, used when no blank lines lead it. A `notebook` keeps a blank line
 *  under its frontmatter. */
function noteChanges(text: string, tree?: Tree, notebook = false): TextChange[] {
  // Blank lines at the top go before the rest is read: frontmatter is only
  // frontmatter as the first thing in the note.
  const lead = leadingBlanks(text);
  if (lead) return [{ from: 0, to: lead, insert: "" }, ...noteChanges(text.slice(lead), undefined, notebook).map((c) => ({ from: c.from + lead, to: c.to + lead, insert: c.insert }))];
  tree ??= blocks.parse(text);
  const lines = lineIndex(text);
  const all = [...blankLineChanges(text, tree, lines, notebook), ...codeBlockChanges(text, tree, lines), ...edgeChanges(text)].sort((a, b) => a.from - b.from);
  // An unclosed code block's end is the note's end: both tidy it once.
  return all.filter((c, i) => i === 0 || c.from >= all[i - 1].to);
}

/** The changes that remove blank lines at the start and end of `text`; a
 *  final newline stays (one). */
function edgeChanges(text: string): TextChange[] {
  const first = text.search(INK);
  if (first < 0) return text ? [{ from: 0, to: text.length, insert: "" }] : [];
  const changes: TextChange[] = [];
  const lead = text.lastIndexOf("\n", first) + 1;
  if (lead > 0) changes.push({ from: 0, to: lead, insert: "" });
  let last = text.length;
  while (!INK.test(text[last - 1])) last--;
  const end = text.indexOf("\n", last);
  if (end >= 0 && end < text.length - 1) changes.push({ from: end, to: text.length, insert: "\n" });
  return changes;
}

/** A line with nothing on it but the `>`s of the `depth` quotes it is in. */
const quotedBlank = (depth: number) => new RegExp(`^(?:[ \\t]*>){0,${depth}}[ \\t]*$`);

/** The changes that remove blank lines just inside each fenced code block,
 *  keeping one line in a block with no code at all: a block always has
 *  somewhere to type. An unclosed block's end is the note's end; in a quote
 *  or list it ends with its last line, and only loses those at its start. */
function codeBlockChanges(text: string, tree: Tree, { lines, starts, lineAt }: Lines): TextChange[] {
  const changes: TextChange[] = [];
  tree.iterate({
    enter(node) {
      if (node.name !== "FencedCode") return;
      const open = lineAt(node.from);
      const last = node.node.lastChild;
      const closed = last?.name === "CodeMark" && last.from > node.from;
      const top = node.node.parent?.name === "Document";
      let quotes = 0;
      for (let up = node.node.parent; up; up = up.parent) if (up.name === "Blockquote") quotes++;
      // In a quote, a blank line still has its `>`; a `>` past those is code.
      const blank = quotes ? (line: string) => quotedBlank(quotes).test(line) : blankLine;
      const close = closed ? lineAt(last.from) : top ? lines.length : lineAt(Math.max(node.from, node.to - 1)) + 1;
      let from = open + 1;
      while (from < close && blank(lines[from])) from++;
      if (from === close) {
        // No code, only blank lines or none: keep exactly one.
        if (!closed) {
          if (top && from > open + 1) changes.push({ from: starts[open + 1], to: from < lines.length ? starts[from] : text.length, insert: "" });
        } else if (close === open + 1) {
          // The closing fence sits right under the opening one: give the block
          // a line, indented or quoted as its closing fence is.
          changes.push({ from: starts[close], to: starts[close], insert: `${text.slice(starts[close], last.from)}\n` });
        } else if (close > open + 2) {
          changes.push({ from: starts[open + 2], to: starts[close], insert: "" });
        }
        return false;
      }
      if (from > open + 1) changes.push({ from: starts[open + 1], to: from < lines.length ? starts[from] : text.length, insert: "" });
      if (!closed && !top) return false;
      let to = close;
      while (to > from && blank(lines[to - 1])) to--;
      // An unclosed block ends with the note: past its last line, nothing starts.
      const end = closed ? starts[close] : text.length;
      if (starts[to] < end) changes.push({ from: starts[to], to: end, insert: "" });
      return false;
    },
  });
  return changes;
}

/** Whether a paragraph's `parts`, a blank line between each, still read as
 *  themselves.
 *  Under an image, `1986. A year` on its own would start a list, and
 *  `[ref]: url` name a link, so those parts are not split off. */
function readApart(parts: Unit[], text: string): boolean {
  const apart = parts.map((p) => text.slice(p.fromPos, p.toPos)).join("\n\n");
  let count = 0;
  for (let node = blocks.parse(apart).topNode.firstChild; node; node = node.nextSibling, count++) {
    if (node.name !== "Paragraph") return false;
  }
  return count === parts.length;
}

/** The blocks in the paragraph on lines `from`–`to`. */
function paragraphUnits(text: string, { lines, starts }: Pick<Lines, "lines" | "starts">, from: number, to: number): Unit[] {
  // An image on a line of its own (or glued to the start/end of a paragraph
  // line) is a block too: the text either side becomes separate paragraphs.
  const parts: Unit[] = [];
  const pushText = (i: number, a: number, b: number) => {
    const last = parts.at(-1);
    if (last && !last.spaced && last.to === i - 1) {
      last.to = i;
      last.toPos = b;
    } else {
      parts.push({ from: i, to: i, fromPos: a, toPos: b, spaced: false });
    }
  };
  for (let i = from; i <= to; i++) {
    const lineStart = starts[i];
    const lineEnd = lineStart + lines[i].length;
    const last = parts.at(-1);
    if (last && CODE_INDENT.test(lines[i])) {
      last.to = i;
      last.toPos = lineEnd;
      continue;
    }
    if (imageLine(lines[i])) {
      parts.push({ from: i, to: i, fromPos: lineStart, toPos: lineEnd, spaced: true });
      continue;
    }
    if (!lines[i].includes("![")) {
      pushText(i, lineStart, lineEnd);
      continue;
    }
    const lead = LEADING_IMAGE.exec(lines[i]);
    if (lead && SENTENCE_START.test(lead[3]) && !moreImages(lead[3])) {
      const imgEnd = lineStart + lines[i].indexOf(lead[1]) + lead[1].length;
      const restStart = imgEnd + lead[2].length;
      parts.push({ from: i, to: i, fromPos: lineStart, toPos: imgEnd, spaced: true });
      pushText(i, restStart, lineEnd);
      continue;
    }
    const trail = TRAILING_IMAGE.exec(lines[i]);
    if (trail && SENTENCE_END.test(trail[1]) && !moreImages(trail[1])) {
      const beforeEnd = lineStart + trail[1].length;
      const imgStart = beforeEnd + trail[2].length;
      const imgEnd = imgStart + trail[3].length;
      pushText(i, lineStart, beforeEnd);
      parts.push({ from: i, to: i, fromPos: imgStart, toPos: imgEnd, spaced: true });
      continue;
    }
    pushText(i, lineStart, lineEnd);
  }
  if (parts.length === 1 || readApart(parts, text)) return parts;
  return [{ from, to, fromPos: starts[from], toPos: starts[to] + lines[to].length, spaced: false }];
}

/** Text that introduces what is under it. */
const INTRODUCES = /:[\p{Pe}\p{Pf}\p{Quotation_Mark}*_~=]*[ \t]*$/u;

/** More than one blank line. */
const BLANK_LINES = /\n[ \t\r]*\n[ \t\r]*\n/;

/** The changes that give `text` its blank lines around blocks, in document order. */
function blankLineChanges(text: string, tree: Tree, { lines, starts, lineAt }: Lines, notebook: boolean): TextChange[] {
  const units: Unit[] = [];
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const from = lineAt(node.from);
    const to = lineAt(Math.max(node.from, node.to - 1));
    const fromPos = starts[from];
    const toPos = starts[to] + lines[to].length;
    const last = units.at(-1);
    if (last?.to === from) {
      units[units.length - 1] = { ...last, to, toPos, run: true };
      continue;
    }
    if (node.name === "BulletList" || node.name === "OrderedList") {
      // Straight under the text introducing it, a numbered list needs none above.
      const above = node.prevSibling;
      const introduced = above?.name === "Paragraph" && lineAt(above.to) === from - 1 && INTRODUCES.test(text.slice(above.from, above.to));
      // Unindented text straight under an item is the item's, wrapped: it stays.
      units.push({ from, to, fromPos, toPos, spaced: node.name === "OrderedList" && !introduced, afterList: true, farList: CODE_INDENT.test(lines[from]) });
      continue;
    }
    if (node.name !== "Paragraph") {
      units.push({ from, to, fromPos, toPos, spaced: SPACED.has(node.name), frontmatter: node.name === "Frontmatter" });
      continue;
    }
    units.push(...paragraphUnits(text, { lines, starts }, from, to));
  }

  const changes: TextChange[] = [];
  for (let i = 1; i < units.length; i++) {
    const [a, b] = [units[i - 1], units[i]];
    const gap = text.slice(a.toPos, b.fromPos);
    // The editor leaves room under closed frontmatter, so no blank line
    // should sit between it and the first body block. A notebook hides its
    // frontmatter: the blank line is its top one.
    const insert = a.frontmatter && !notebook ? "\n" : "\n\n";
    if (gap === insert || INK.test(gap)) continue;
    // Text needs no blank line around it, but one is the most it has.
    if (!a.frontmatter && (!a.spaced || a.run) && !a.afterList && !b.spaced && !BLANK_LINES.test(gap)) continue;
    // Under another list, it reads as nested in it.
    if (a.afterList && b.farList) continue;
    changes.push({ from: a.toPos, to: b.fromPos, insert });
  }
  return changes;
}

/** Text compared as it reads: case, spacing and Unicode form don't count. */
export const plain = (s: string) => fold(s.replace(/\s+/g, " ").trim());

/** Blank lines from a position (the one ending its line included). */
const BLANKS = /\n?(?:[ \t]*(?:\n|$))*/y;

/** The change that removes a heading repeating `title` (the note's name, shown
 *  above it) from the top of `text`, after any frontmatter, along with the
 *  blank lines after it. Without a `tree`, only the first block is parsed:
 *  the text up to the first blank line after the frontmatter. */
export function titleHeadingChange(text: string, title: string, tree?: Tree): TextChange | null {
  if (!tree) {
    const content = /\S/g;
    content.lastIndex = frontmatterEnd(text);
    const blank = /\n[ \t]*\r?\n/g;
    blank.lastIndex = content.exec(text) ? content.lastIndex : text.length;
    const gap = blank.exec(text);
    tree = blocks.parse(gap ? text.slice(0, gap.index + 1) : text);
  }
  const first = (tree: Tree) => {
    const node = tree.topNode.firstChild;
    return node?.name === "Frontmatter" ? node.nextSibling : node;
  };
  const node = first(tree);
  if (!node || !/^(ATX|Setext)Heading/.test(node.name)) return null;
  // The heading's text needs its inline content: parsed up to its end only.
  if (plain(headingTextOf(text, first(parser.parse(text.slice(0, node.to)))!)) !== plain(title)) return null;
  BLANKS.lastIndex = node.to;
  return { from: node.from, to: node.to + BLANKS.exec(text)![0].length, insert: "" };
}

/** A line starting with a bullet character, after a list marker or not, with
 *  text after it. Only `•` counts without a space, and a row of them
 *  (`● ● ○`) is text. */
const TYPED_BULLET = /^([ \t>]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?(?:•[ \t\xa0]*|[●◦▪‣⁃∙·○■][ \t\xa0]+)(?=[^\s•●◦▪‣⁃∙·○■])/gm;

/** Blocks whose text is not prose: a bullet character in one stays. */
const VERBATIM = new Set([...LITERAL, "BlockMath"]);
const LITERAL_BLOCKS = new Set(LITERAL);

/** The changes that drop a bullet character doubling its list marker, and
 *  make one standing in for a marker a `-`. */
function typedBulletChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(TYPED_BULLET)) {
    const from = m.index + m[1].length + (m[2]?.length ?? 0);
    if (!within(outline(), from, 1, VERBATIM)) changes.push({ from, to: m.index + m[0].length, insert: m[2] ? "" : "- " });
  }
  return changes;
}

/** A divider line, or what may be one. */
const DIVIDER = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*([-*_])[ \t]*(?:\1[ \t]*){2,}$/m;
/** Properties at the top of a note that aren't read as such, for a blank line in them. */
const LOOSE_PROPERTIES = /^---[ \t]*\n\s*[\p{L}_][\p{L}\p{N}_ -]*:(?:\s[^]*?\n---[ \t]*(?=\n|$)|\s)/u;

/** The changes that remove divider lines, each leaving a blank line, so that
 *  what was above and under it stay apart. */
function dividerChanges(text: string, outline: () => Tree): TextChange[] {
  if (!DIVIDER.test(text)) return [];
  const changes: TextChange[] = [];
  const top = LOOSE_PROPERTIES.exec(text)?.[0].length ?? 0;
  outline().iterate({
    enter({ name, node, from, to }) {
      if (name !== "HorizontalRule" || from < top) return;
      let before = node.prevSibling;
      while (before?.name === "QuoteMark") before = before.prevSibling;
      let after = node.nextSibling;
      while (after?.name === "QuoteMark") after = after.nextSibling;
      const line = text.lastIndexOf("\n", from - 1) + 1;
      const inside = node.parent?.name !== "Document";
      const first = !before || before.name === "ListMark";
      // Indented text under it would become part of the list above it.
      if (/List$/.test(before?.name ?? "") && after && /[ \t]/.test(text[text.lastIndexOf("\n", after.from - 1) + 1])) return;
      if (inside && first) {
        // All there is in a quote or list item: that goes too.
        if (!after) changes.push({ from: line, to, insert: "" });
      } else if (inside && !after) changes.push({ from: before!.to, to, insert: "" });
      else changes.push({ from: inside ? from : line, to: line ? to : to + /^\s*\n|/.exec(text.slice(to))![0].length, insert: "" });
    },
  });
  return changes;
}

/** A number against an emoji: a list's, but for the space. */
const TIGHT_NUMBER = /^([ \t>]*\d{1,3}\.)(?=\p{Extended_Pictographic})/gmu;

/** The changes that put a space after the numbers of paragraphs that start so. */
function tightNumberChanges(text: string, outline: () => Tree): TextChange[] {
  if (text.search(TIGHT_NUMBER) < 0) return [];
  const changes: TextChange[] = [];
  outline().iterate({
    enter({ name, from, to }) {
      if (name !== "Paragraph") return;
      const body = text.slice(from, to);
      const found = [...body.matchAll(TIGHT_NUMBER)];
      if (found[0]?.index === 0) for (const m of found) changes.push({ from: from + m.index + m[0].length, to: from + m.index + m[0].length, insert: " " });
      return false;
    },
  });
  return changes;
}

/** Space at the end of a line with text on it. Looked for only where a run of
 *  spaces starts: from each of its spaces, a padded table takes seconds. */
const LINE_END_SPACE = /(?<![ \t])[ \t]+$/gm;

/** A line of nothing but markers (`- `, `> `, `1. [ ] `, `# `): the space
 *  after one is what makes it a marker. */
const ONLY_MARKERS = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*(?:\[.\]|#{1,6})?$/;

/** The changes that remove space at the ends of lines. Two spaces are a line
 *  break and `\ ` is an escaped space: both stay, as does what is in code. */
function lineEndChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(LINE_END_SPACE)) {
    if (m[0].endsWith("  ") || text[m.index - 1] === "\\") continue;
    if (ONLY_MARKERS.test(text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index))) continue;
    if (!within(outline(), m.index, -1, LITERAL_BLOCKS)) changes.push({ from: m.index, to: m.index + m[0].length, insert: "" });
  }
  return changes;
}

/** Two or more lines with nothing on them but the `>`s of the same quotes. */
const BLANK_RUN = /^([ \t]*(?:>[ \t]*)*)\n(?:[ \t>]*\n)+/gm;

/** The changes that leave one blank line of several, in lists and quotes too. */
function blankRunChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  const depth = (line: string) => line.split(">").length;
  for (const m of text.matchAll(BLANK_RUN)) {
    if (within(outline(), m.index, 1, VERBATIM)) continue;
    const lines = m[0].split("\n").slice(0, -1);
    for (let i = 1, at = m.index + lines[0].length + 1; i < lines.length; at += lines[i++].length + 1) {
      if (depth(lines[i]) === depth(lines[i - 1])) changes.push({ from: at, to: at + lines[i].length + 1, insert: "" });
    }
  }
  return changes;
}

/** What may be a `*` or `+` bullet. */
const OTHER_BULLET = /(?:^|[ \t>])[*+](?:[ \t]|$)/m;

/** The changes that make every bullet a `-`, a list's together. */
function bulletMarkChanges(text: string, outline: () => Tree): TextChange[][] {
  if (!OTHER_BULLET.test(text)) return [];
  const lists = new Map<number, TextChange[]>();
  outline().iterate({
    enter({ name, node, from, to }) {
      if (name !== "ListMark" || !/[*+]/.test(text.slice(from, to))) return;
      const list = node.parent!.parent!.from;
      lists.set(list, [...(lists.get(list) ?? []), { from, to, insert: "-" }]);
    },
  });
  return [...lists.values()];
}

/** Space between text and the punctuation after it. Not
 *  before `...`, a smiley (`:)`), a name (`.env`) or a ratio's colon (`3 : 4`). */
const SPACED_MARK = /(?<=[^\s.,:;!?|])(?!(?<=\p{N}) +: +\p{N}) +(?=(?:[,;:]|\.(?![. ]*\.)|[.!?]*[!?])(?:\s|$)|(?:[,.]|[!?]+)[)"'”’*_]+(?:\s|$))/gmu;

/** More than one space between words. After a `\`, the first is escaped. */
const WIDE_SPACE = /(?<=[^\s\\]) {2,}(?=\S)/g;

/** Where a wide space may line things up, or isn't in a line's text. */
const NOT_SPACED = new Set([...NOT_PROSE, "Table", "LinkReference"]);

const NOT_MARKED = new Set([...NOT_SPACED, ...[...SPACED].filter((name) => name.includes("Heading"))]);

/** The changes that replace what `spaces` matches in the prose of `text`'s
 *  lines by `insert`. */
function spaceChanges(text: string, spaces: RegExp, insert: string, outline: () => Tree, full: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(spaces)) {
    const { index } = m;
    // Most are in code, which the blocks alone tell.
    if (within(outline(), index, 1, VERBATIM)) continue;
    // The space after a list's marker places what is in the item; after `#`s it is only space.
    const before = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
    if (ONLY_MARKERS.test(before) && !(insert && before.endsWith("#"))) continue;
    // In a table or a heading (`Result and ?` names the operator), only a comma's.
    const skipped = insert ? NOT_SPACED : text[index + m[0].length] === "," ? NOT_PROSE : NOT_MARKED;
    if (!within(full(), index, 1, skipped)) changes.push({ from: index, to: index + m[0].length, insert });
  }
  return changes;
}

/** A bullet with more than one space after it. */
const WIDE_BULLET = /^([ \t>]*)[-*+] {2,4}(?=\S)/gm;

/** The changes that leave one space after each bullet. An item holding more
 *  than its own text keeps its spaces, as they place the rest in it. */
function wideBulletChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(WIDE_BULLET)) {
    const mark = m.index + m[1].length;
    const node = outline().resolveInner(mark, 1);
    const item = node.name === "ListMark" ? node.parent! : null;
    const held = item ? contentOf(item) : [];
    if (held.length !== 1 || (held[0].name !== "Paragraph" && held[0].name !== "Task")) continue;
    changes.push({ from: mark + 2, to: m.index + m[0].length, insert: "" });
  }
  return changes;
}

/** How far a list under the text introducing it is indented: any further, and
 *  apps other than Orchid read it as more of the text. */
const UNDER_TEXT = 3;

/** The changes that set a list straight under text ending in a colon, with no
 *  blank line between, and those that indent it. One holding a
 *  code block isn't indented: its code would move. */
function introducedListChanges(text: string, outline: () => Tree): TextChange[][] {
  const groups: TextChange[][] = [];
  for (let node = outline().topNode.firstChild; node; node = node.nextSibling) {
    const above = node.prevSibling;
    if ((node.name !== "BulletList" && node.name !== "OrderedList") || above?.name !== "Paragraph" || !INTRODUCES.test(text.slice(above.from, above.to))) continue;
    const start = text.lastIndexOf("\n", node.from - 1) + 1;
    const indent = /^[ \t]*/.exec(text.slice(start, node.to))![0];
    const under = text.indexOf("\n", above.to) + 1;
    // Apart from the indent: a list from 2 on needs the blank line to be one.
    if (under < start) groups.push([{ from: under, to: start, insert: "" }]);
    let stays = indent.length === UNDER_TEXT || indent.includes("\t");
    if (!stays) node.cursor().iterate(({ name }) => void (stays ||= LITERAL_BLOCKS.has(name)));
    if (stays) continue;
    const less = indent.length - UNDER_TEXT;
    const insert = " ".repeat(Math.max(0, -less));
    // A line that goes on at the margin has none to lose.
    groups.push([...text.slice(start, node.to).matchAll(/^( *)(?=\S)/gm)].map(({ index, 1: spaces }) => (
      { from: start + index, to: start + index + Math.min(spaces.length, Math.max(0, less)), insert })));
  }
  return groups;
}

/** The blocks in list item `item`. */
function contentOf(item: SyntaxNode): SyntaxNode[] {
  const held: SyntaxNode[] = [];
  for (let node = item.firstChild; node; node = node.nextSibling) if (!node.name.endsWith("Mark")) held.push(node);
  return held;
}

/** Inline code with a space just inside a backtick: worth a parse with inline
 *  Markdown. Pairs may be misread here. */
const LOOSE_CODE = /`[ \t]|[ \t]`/;

/** What no space goes after, and what none goes before. */
const OPENS = /[\s\p{Ps}\p{Pi}\p{Quotation_Mark}]/u;
const CLOSES = /[\s\p{Pe}\p{Pf}\p{Quotation_Mark}\p{Terminal_Punctuation}]/u;

/** Blocks that hold inline Markdown directly. */
const INLINE_BLOCK = /^(?:Paragraph|Task|TableCell|FootnoteDefinition|(?:ATX|Setext)Heading\d)$/;

/** The changes that move a space from just inside inline code's backticks to
 *  outside them where there is none (`` `a `then `` is `` `a` then ``), each code's
 *  together. A letter against the outside stays: it is mostly an ending
 *  (`` `Vec`s ``). A block with an unpaired backtick is left alone: its pairs may
 *  be the wrong way round, the "code" being the prose between. */
function inlineCodeChanges(text: string, full: () => Tree): TextChange[][] {
  if (!LOOSE_CODE.test(text)) return [];
  const groups: TextChange[][] = [];
  const blocksOf = new Map<number, { to: number; codes: SyntaxNode[] }>();
  full().iterate({
    enter(node) {
      if (node.name !== "InlineCode") return;
      let up = node.node.parent;
      while (up && !INLINE_BLOCK.test(up.name)) up = up.parent;
      if (!up) return false;
      const block = blocksOf.get(up.from) ?? { to: up.to, codes: [] };
      block.codes.push(node.node);
      blocksOf.set(up.from, block);
      return false;
    },
  });
  for (const [start, { to: end, codes }] of blocksOf) {
    let at = start;
    const stray = codes.some(({ from, to }) => {
      const found = text.slice(at, from).includes("`");
      at = to;
      return found;
    });
    if (stray || text.slice(at, end).includes("`")) continue;
    for (const { from, to, prevSibling, nextSibling } of codes) {
      const [, ticks, lead, body, trail] = /^(`+)([ \t]*)([^]*?)([ \t]*)`+$/.exec(text.slice(from, to))!;
      if (!body) continue;
      if (ticks.length > 1 || body.includes("`")) continue;
      // A space inside, and none outside where one belongs: it was put on the wrong
      // side. None belongs against a mark around the code (`**`) or a tag (after
      // `<br>`, it is the code's indentation).
      const inMarks = (beside: SyntaxNode | null, at: number) => /(?:Mark|HTMLTag)$/.test(beside?.name ?? "") && (beside!.to === at || beside!.from === at);
      const movedOut = lead !== "" && from > start && !OPENS.test(text.slice(from - 1, from)) && !inMarks(prevSibling, from);
      const movedAfter = trail !== "" && to < end && !CLOSES.test(text.slice(to, to + 1)) && !inMarks(nextSibling, to);
      // One each side is no part of the code. Any other is: `npm run `.
      const padded = lead === " " && trail === " ";
      const changes: TextChange[] = [];
      if (movedOut) changes.push({ from, to: from, insert: " " });
      if (movedOut || padded) changes.push({ from: from + 1, to: from + 1 + lead.length, insert: "" });
      if (movedAfter || padded) changes.push({ from: to - 1 - trail.length, to: to - 1, insert: "" });
      if (movedAfter) changes.push({ from: to, to, insert: " " });
      if (changes.length) groups.push(changes);
    }
  }
  return groups;
}

/** What can start on one line and end on another. */
const SPANS = new Set([
  "InlineCode", "Emphasis", "StrongEmphasis", "Strikethrough", "Highlight", "Link", "Image", "Comment", "HTMLTag",
]);

/** Whether something in `tree`'s lines goes on across `from`–`to`. */
function spans(tree: Tree, from: number, to = from): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(from, 0); node; node = node.parent) {
    if (SPANS.has(node.name) && node.from < from && node.to > to) return true;
  }
  return false;
}

/** `changes` without those that would part lines in the middle of code, bold
 *  and the like: cut in two, its marks would pair with others. */
function keepSpans(text: string, changes: TextChange[], full: () => Tree): TextChange[] {
  return changes.filter(({ from, to, insert }) => insert !== "\n\n" || /\n[^]*\n/.test(text.slice(from, to)) || !spans(full(), from, to));
}

/** Note `text` with its blank lines tidied. */
export function tidyBlankLines(text: string): string {
  let inline: Tree | undefined;
  const full = () => (inline ??= parser.parse(text));
  return applyChanges(text, keepSpans(text, changesOutside(text, full)(noteChanges(text)), full));
}

type Range = { from: number; to: number };

/** The first line of a box that MkDocs and the like draw (`!!! note`, `???+ tip`,
 *  `=== "Python"`), and the lines indented under it, which are its text. */
const INDENTED_BOX = /^([ \t]*)(?:!!!|\?\?\?\+?|===[!+]?(?= ")) +\S.*(?:\n(?:[ \t]*(?=\n|$)|\1(?: {4}|\t).*))+/gm;

/** What one of those starts with. */
const BOX_MARKS = ["!!!", "???", "==="];

/** Where such boxes are: Markdown sees one paragraph or code there, not the
 *  lists and code blocks that the indent holds. */
function findBoxes(text: string): Range[] {
  // Looked for as they are first: from every line, the pattern is slow.
  if (!BOX_MARKS.some((mark) => text.includes(mark)) || !/^[ \t]*(?:!!!|\?\?\?|===) *\S/m.test(text)) return [];
  return Array.from(text.matchAll(INDENTED_BOX), (m) => ({ from: m.index, to: m.index + m[0].trimEnd().length }));
}

/** Display maths as other apps find it, up to a blank line. */
const DISPLAY = String.raw`(?:(?!\n[ \t>]*\n)[^])*?`;
const ANY_DISPLAY = new RegExp(String.raw`(?<!\\)(?:\$\$${DISPLAY}(?<!\\)\$\$|\\\[(?=.*\n)${DISPLAY}\\\]|\\begin\{([^{}\n]+)\}${DISPLAY}\\end\{\1\})`, "g");

/** Where display maths is that isn't read as such here (`Text $$` with the
 *  formula under it): what looks like a bullet there is a sign. */
function findUnreadMaths(text: string, outline: () => Tree): Range[] {
  if (!/\$\$|\\\[|\\begin\{/.test(text)) return [];
  return Array.from(text.matchAll(ANY_DISPLAY), (m) => ({ from: m.index, to: m.index + m[0].length }))
    .filter(({ from }) => !within(outline(), from, 1, VERBATIM));
}

/** Leaves out the changes to parts of `text` that stay as they are, which are looked for once. */
function changesOutside(text: string, outline: () => Tree): (changes: TextChange[]) => TextChange[] {
  let kept: Range[] | undefined;
  return (changes) => {
    if (!changes.length) return changes;
    const parts = (kept ??= [...findBoxes(text), ...findUnreadMaths(text, outline)]);
    return parts.length ? changes.filter(({ from, to }) => !parts.some((part) => from < part.to && to > part.from)) : changes;
  };
}

/** The changes that put maths between TeX's own brackets, or in an environment
 *  alone, between dollars, which every Markdown app reads. */
function dollarChanges(text: string, full: () => Tree): TextChange[] {
  if (!/\\[([]|\\begin\{/.test(text)) return [];
  const found: { sure: boolean; changes: TextChange[] }[] = [];
  full().iterate({
    enter({ name, node, from, to }) {
      if (name !== "InlineMath" && name !== "BlockMath") return;
      if (text[from] !== "\\") return false;
      const [open, close] = node.getChildren("MathMark");
      const tex = text.slice(open?.to ?? from, close?.from ?? to);
      const inside = tex.trim();
      if (name === "InlineMath") {
        // Only where the dollars then read as this formula.
        if (!inside.includes("$") && text[from - 1] !== "$" && ONLY_INLINE.exec(`$${inside}$${text.slice(to, to + 1)}`)?.[1] === inside) {
          found.push({ sure: bracketedTex(tex) === "tex", changes: [{ from, to, insert: `$${inside}$` }] });
        }
      } else if (closeAt(`${inside}$$`, 0) === inside.length) {
        const lead = text.slice(text.lastIndexOf("\n", from - 1) + 1, from).replace(/[^ \t>]/g, " ");
        const changes = open
          ? [{ from, to: open.to, insert: "$$" }, { from: close.from, to, insert: "$$" }]
          : [{ from, to: from, insert: `$$\n${lead}` }, { from: to, to, insert: `\n${lead}$$` }];
        found.push({ sure: true, changes });
      }
      return false;
    },
  });
  // `\(n\)` may be brackets, escaped: a formula in a note that has one that can't be.
  return found.some(({ sure }) => sure) ? found.flatMap(({ changes }) => changes) : [];
}
const ONLY_INLINE = new RegExp(`^${INLINE_TEX}`);

/** Notes settle in two or three rounds; no more, in case one never does. */
const MAX_ROUNDS = 5;

/** The passes that lint `text` (no blank lines above it), each over the last
 *  one's result: divider lines and a heading at its top repeating `title` removed, then, until
 *  nothing changes, its bullets, wrapped lines, punctuation, spaces, brackets, line ends, math blocks,
 *  inline code and blank lines tidied. `tree` is `text`'s parse, used until a
 *  pass changes something; `titleTree`, one that may hold only its start. */
function lintPasses(text: string, title?: string, tree?: Tree, titleTree = tree, notebook = false) {
  const passes: { length: number; changes: TextChange[] }[] = [];
  const pass = (found: TextChange[], after?: Tree) => {
    const changes = after ? found : outside(found);
    if (!changes.length) return;
    passes.push({ length: text.length, changes });
    text = applyChanges(text, changes);
    tree = parsed = undefined;
    inline = after;
    outside = changesOutside(text, outline);
  };
  /** Those of `groups` that leave the note reading as it does, but for the nodes named `skip`. */
  const safely = (found: TextChange[][], skip?: string) => {
    const groups = found.filter((group) => outside(group).length === group.length);
    if (!groups.length) return;
    const kept = sameReading(text, full(), groups, skip);
    pass(kept.changes, kept.tree);
  };
  const each = (changes: TextChange[]) => changes.map((change) => [change]);
  // The note's blocks, read once for all the passes that change nothing.
  let parsed: Tree | undefined;
  const outline = () => tree ?? inline ?? (parsed ??= blocks.parse(text));
  // Read once too, with what is in its lines.
  let inline: Tree | undefined;
  const full = () => tree ?? (inline ??= parser.parse(text));
  let outside = changesOutside(text, outline);
  // First: one may be above the title.
  pass(dividerChanges(text, outline));
  if (passes.length) titleTree = undefined;
  const heading = title === undefined ? null : titleHeadingChange(text, title, titleTree);
  if (heading) pass([heading]);
  // One fix can show another (a space moved out of code, then a comma after
  // it): again until nothing changes, so formatting twice is formatting once.
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const before = passes.length;
    pass(dividerChanges(text, outline));
    pass(dollarChanges(text, full));
    pass(typedBulletChanges(text, outline).filter(({ from }) => !spans(full(), from)));
    pass(tightNumberChanges(text, outline));
    safely(bulletMarkChanges(text, outline));
    safely(each(unwrapChanges(text, outline)));
    safely(each(cutParagraphChanges(text, outline)), "Paragraph");
    // Before the brackets' own spaces, which would stand in for those put inside.
    safely(inlineCodeChanges(text, full));
    safely(each(spaceChanges(text, SPACED_MARK, "", outline, full)));
    safely(each(spaceChanges(text, WIDE_SPACE, " ", outline, full)));
    safely(parenChanges(text, outline, full));
    pass(lineEndChanges(text, outline));
    pass(mathLineChanges(text, outline));
    pass(mathRowChanges(text, outline));
    safely(each(wideBulletChanges(text, outline)));
    safely(introducedListChanges(text, outline));
    safely(each(blankRunChanges(text, outline)));
    pass(keepSpans(text, noteChanges(text, outline(), notebook), full));
    if (passes.length === before) break;
  }
  return { text, passes };
}

/** Note `text` linted as in its editor (`lintPasses`). */
export function lintNote(text: string, title?: string): string {
  // A file read from disk may have Windows line endings (an editor's text
  // never has): they stay, unless it has both kinds.
  if (text.includes("\r\n")) {
    const unix = text.replace(/\r\n/g, "\n");
    const out = lintNote(unix, title);
    if (out === unix) return text;
    return /(?:^|[^\r])\n/.test(text) ? out : out.replace(/\n/g, "\r\n");
  }
  return lintPasses(text.slice(leadingBlanks(text)), title).text;
}

/** The longest tidying waits for the editor's own parse, in ms. */
const PARSE_MS = 100;

const TAIL_BLANK = /^[ \t\r]*$/;

/** `edgeChanges` without flattening `doc` or copying its text. */
function docEdgeChanges(doc: Text): TextChange[] {
  if (!doc.length) return [];
  const total = doc.lines;
  let first = 1;
  while (first <= total && !INK.test(doc.line(first).text)) first++;
  if (first > total) return [{ from: 0, to: doc.length, insert: "" }];
  const changes: TextChange[] = [];
  const lead = doc.line(first).from;
  if (lead > 0) changes.push({ from: 0, to: lead, insert: "" });
  let last = total;
  while (last > first && TAIL_BLANK.test(doc.line(last).text)) last--;
  if (last < total) {
    const end = doc.line(last).to;
    if (end < doc.length - 1) changes.push({ from: end, to: doc.length, insert: "\n" });
  }
  return changes;
}

/** What tidying the note in `view` changes (`tidyView`), or null. A
 *  `notebook` always has one blank line at its top. */
export function noteTidying(view: EditorView, title?: string, notebook = false): ChangeSet | null {
  const { doc } = view.state;
  const text = doc.toString();
  // The editor's own parse once it reaches the end (its blocks are the
  // same), which after an edit takes little more; otherwise a new one. (The
  // state's own tree can lag behind a finished parse, so it is taken from
  // the parse.)
  // Read without the blank lines above it (`noteChanges`), which go first.
  const lead = leadingBlanks(text);
  const body = text.slice(lead);
  const parsed = lead ? null : ensureSyntaxTree(view.state, doc.length, PARSE_MS);
  const tree = parsed?.type.name === "Document" ? parsed : undefined;
  // The title needs only the first complete block. Spacing still needs the whole note.
  let titleTree = tree;
  if (title !== undefined && !lead && !tree) {
    const partial = syntaxTree(view.state);
    const first = partial.topNode.firstChild;
    if (partial.type.name === "Document" && first && first.name !== "Frontmatter" && first.to < partial.length) {
      titleTree = partial;
    }
  }
  const { passes } = lintPasses(body, title, tree, titleTree, notebook);
  // Under frontmatter, the passes leave the notebook's blank line.
  const top = notebook && body && !frontmatterEnd(body) ? "\n" : "";
  const kept = text.slice(0, lead) === top;
  if (kept && !passes.length) return null;
  return passes.reduce(
    (all, { length, changes }) =>
      all.compose(ChangeSet.of(changes.map((c) => ({ ...c, from: c.from + top.length, to: c.to + top.length })), length + top.length)),
    ChangeSet.of(kept ? [] : [{ from: 0, to: lead, insert: top }], doc.length),
  );
}

/** Tidy the note (or notebook, or source file) in `view`, as one undo step, first
 *  removing a heading that repeats `title` when given. Returns whether
 *  anything changed. */
export function tidyView(view: EditorView, title?: string, kind: "note" | "notebook" | "source" = "note"): boolean {
  const source = kind === "source";
  const edges = source ? docEdgeChanges(view.state.doc) : [];
  const changes = source ? edges.length && edges : noteTidying(view, title, kind === "notebook");
  if (!changes) return false;
  view.dispatch({ changes, userEvent: FORMATTED, annotations: isolateHistory.of("full") });
  return true;
}

/** Tidy the source file at `path` in `view` (`tidyView`). A patch is left as
 *  it is: a blank line at its end is a line of the file it patches. */
export function tidySource(view: EditorView, path: string): boolean {
  return ![".patch", ".diff"].includes(extensionOf(path).toLowerCase()) && tidyView(view, undefined, "source");
}
