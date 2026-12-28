// Tidies a note's blank lines: exactly one around every heading, image line,
// code block, numbered list and $$ math block (only blocks at the top of the note count;
// those inside lists and quotes are left as written), none at the start or
// end of a code block, and none at the start or end of the note. Linting a
// note also removes a heading at its top that repeats the note's title, puts the
// `$$`s of a math block and its closing `\tag` and `\label` on lines of their own and the
// rows of a wide matrix one to a line (mathLayout.ts), drops space at the ends of lines and before
// a comma, makes every bullet a `-`, makes
// bullets typed as characters (`- • text`, `• text`) list items, and leaves one
// space after a bullet, no space just inside inline code's backticks and one
// between it and a word it touches. How far a list is indented is left as written. A source
// file only loses the blank lines at its start and end (a patch, whose blank
// lines are its text, none: the callers leave it out).
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Annotation, ChangeSet, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { FORMATTED } from "./editOrigins";
import { extensionOf, fold } from "../paths";
import { applyChanges, type TextChange } from "../textChange";
import { tryLintPassesWasm, tryNoteChangesWasm } from "../wasm/textWasm";
import { headingTextOf } from "../state/outline";
import { dropBlockId, frontmatterEnd } from "../noteText";
import { MD_IMAGE_SRC } from "./embeds";
import { mathLineChanges, mathRowChanges } from "./mathLayout";
import { LITERAL, NOT_PROSE, within } from "./notProse";
import { orchidMarkdownParser as parser, markdownBlocks as blocks } from "./syntax";

const SPACED = new Set([
  "ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6",
  "SetextHeading1", "SetextHeading2", "FencedCode", "CodeBlock", "BlockMath",
]);

/** `![[pic.png]]` or `![alt](pic.png)`. */
const IMAGE_SRC = String.raw`!\[\[[^\]\n]+\]\]|${MD_IMAGE_SRC}`;
const IMAGE = new RegExp(IMAGE_SRC, "g");
const IMAGE_GROUP = `(?:${IMAGE_SRC})(?:[ \\t]+(?:${IMAGE_SRC}))*`;
const BLOCK_ID_TAIL = String.raw`(?:[ \t]+\^[a-zA-Z0-9-]+)?`;
const LEADING_IMAGE = new RegExp(`^[ \\t]*(${IMAGE_GROUP})([ \\t]*)(.+)$`);
const TRAILING_IMAGE = new RegExp(`^(.+?)([ \\t]*)(${IMAGE_GROUP}${BLOCK_ID_TAIL})[ \\t]*$`);

/** A line that shows only images (with an optional trailing `^block-id`). */
function imageLine(line: string): boolean {
  const withoutId = dropBlockId(line);
  const rest = withoutId.replace(IMAGE, "");
  return rest !== withoutId && rest.trim() === "";
}

/** A paragraph's line indented this far: alone, it would be a code block. */
const CODE_INDENT = /^(?: {0,3}\t| {4})/;

/** A list item indented as far as code. */
const FAR_ITEM = /^(?: {4}| {0,3}\t)[ \t]*(?:[-*+]|\d{1,2}[.)])[ \t]/m;

/** A numbered item as written, whatever it starts at: after paragraph text a list
 *  starting above 1 is read as text, so spacing it is what makes it a list. Two
 *  digits at most, so `1986. A year` stays prose. */
const NUMBERED_ITEM = /^ {0,3}(\d{1,2})[.)][ \t]+/;

/** Lines `from`–`to` (0-based, inclusive) and character span `fromPos`–`toPos`
 *  of one block; `spaced` when it wants a blank line either side. A `farList`
 *  is one indented as far as code. `numbered` (a numbered item run split from
 *  a paragraph, `num` its last item's number) reads back as a list, not a
 *  paragraph. */
type Unit = { from: number; to: number; fromPos: number; toPos: number; spaced: boolean; afterList?: boolean; farList?: boolean; frontmatter?: boolean; numbered?: boolean; num?: number };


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
 *  parse, used when no blank lines lead it. */
function noteChanges(text: string, tree?: Tree): TextChange[] {
  // `text.wasm` reads a list indented as far as code as CommonMark does: as
  // code or more of the paragraph above, where the editor shows a list.
  if (!tree && !FAR_ITEM.test(text)) {
    const fast = tryNoteChangesWasm(text);
    if (fast) return fast;
  }
  // Blank lines at the top go before the rest is read: frontmatter is only
  // frontmatter as the first thing in the note.
  const lead = leadingBlanks(text);
  if (lead) return [{ from: 0, to: lead, insert: "" }, ...noteChanges(text.slice(lead)).map((c) => ({ from: c.from + lead, to: c.to + lead, insert: c.insert }))];
  tree ??= blocks.parse(text);
  const lines = lineIndex(text);
  const all = [...blankLineChanges(text, tree, lines), ...codeBlockChanges(text, tree, lines), ...edgeChanges(text)].sort((a, b) => a.from - b.from);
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
  const end = text.indexOf("\n", text.replace(/[ \t\r\n]+$/, "").length);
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
 *  themselves: paragraphs, except a numbered part, which reads as a list.
 *  Under an image, `1986. A year` on its own would start a list, and
 *  `[ref]: url` name a link, so those parts are not split off. */
function readApart(parts: Unit[], text: string): boolean {
  const apart = parts.map((p) => text.slice(p.fromPos, p.toPos)).join("\n\n");
  let count = 0;
  for (let node = blocks.parse(apart).topNode.firstChild; node; node = node.nextSibling, count++) {
    if (parts[count]?.numbered ? node.name !== "OrderedList" : node.name !== "Paragraph") return false;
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
    const lead = LEADING_IMAGE.exec(lines[i]);
    if (lead && !CODE_INDENT.test(lines[i])) {
      const imgEnd = lineStart + lines[i].indexOf(lead[1]) + lead[1].length;
      const restStart = imgEnd + lead[2].length;
      parts.push({ from: i, to: i, fromPos: lineStart, toPos: imgEnd, spaced: true });
      pushText(i, restStart, lineEnd);
      continue;
    }
    const trail = TRAILING_IMAGE.exec(lines[i]);
    if (trail) {
      const beforeEnd = lineStart + trail[1].length;
      const imgStart = beforeEnd + trail[2].length;
      const imgEnd = imgStart + trail[3].length;
      pushText(i, lineStart, beforeEnd);
      parts.push({ from: i, to: i, fromPos: imgStart, toPos: imgEnd, spaced: true });
      continue;
    }
    // A numbered item after paragraph text (only a list starting at 1 is
    // parsed as one there) starts a spaced part, so it gets its blank line
    // and reads as a list; the run's next items and their continuation
    // lines stay in it. After an image part it is left as text, above.
    const item = NUMBERED_ITEM.exec(lines[i]);
    const lastPart = parts.at(-1);
    if (item && lastPart && !lastPart.spaced) {
      parts.push({ from: i, to: i, fromPos: lineStart, toPos: lineEnd, spaced: true, numbered: true, num: Number(item[1]) });
      continue;
    }
    if (lastPart?.numbered && (item || /^\s/.test(lines[i]))) {
      if (item && Number(item[1]) === (lastPart.num ?? 0) + 1) lastPart.num = Number(item[1]);
      lastPart.to = i;
      lastPart.toPos = lineEnd;
      continue;
    }
    pushText(i, lineStart, lineEnd);
  }
  if (parts.length === 1 || readApart(parts, text)) return parts;
  return [{ from, to, fromPos: starts[from], toPos: starts[to] + lines[to].length, spaced: false }];
}

/** Whether unindented text under a list, set apart from it, would become a
 *  heading (by an `===` in it) or a list of its own (`1986. A year`). */
const changesApart = (text: string) => /^SetextHeading|List$/.test(blocks.parse(text).topNode.firstChild?.name ?? "");

/** A rule that would make text just above it a heading. */
const UNDERLINE = /^ {0,3}-+[ \t\r]*$/;

/** The changes that give `text` its blank lines around blocks, in document order. */
function blankLineChanges(text: string, tree: Tree, { lines, starts, lineAt }: Lines): TextChange[] {
  const units: Unit[] = [];
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const from = lineAt(node.from);
    const to = lineAt(Math.max(node.from, node.to - 1));
    const fromPos = starts[from];
    const toPos = starts[to] + lines[to].length;
    if (node.name === "BulletList" || node.name === "OrderedList") {
      // Markdown accepts unindented prose as a lazy continuation of the last item.
      let end = to;
      while (end > from && !/^(?:\s|[-+*](?:\s|$)|\d+[.)](?:\s|$)|$)/.test(lines[end])) end--;
      if (end < to && changesApart(text.slice(starts[end + 1], toPos))) end = to;
      units.push({ from, to: end, fromPos, toPos: starts[end] + lines[end].length, spaced: node.name === "OrderedList", afterList: true, farList: CODE_INDENT.test(lines[from]) });
      if (end < to) {
        units.push(...paragraphUnits(text, { lines, starts }, end + 1, to));
        if (UNDERLINE.test(lines[to + 1] ?? "")) units.at(-1)!.afterList = true;
      }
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
    if (a.frontmatter) {
      // Closed frontmatter is hidden at the top of the editor, so no blank line
      // should sit between it and the first body block.
      const gap = text.slice(a.toPos, b.fromPos);
      if (gap !== "\n" && /^[ \t\r\n]*$/.test(gap)) changes.push({ from: a.toPos, to: b.fromPos, insert: "\n" });
      continue;
    }
    if (!a.spaced && !a.afterList && !b.spaced) continue;
    // Under another list, it reads as nested in it.
    if (a.afterList && b.farList) continue;
    const gap = text.slice(a.toPos, b.fromPos);
    if (gap === "\n\n") continue;
    if (!/^[ \t\r\n]*$/.test(gap)) continue;
    changes.push({ from: a.toPos, to: b.fromPos, insert: "\n\n" });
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
function typedBulletChanges(text: string, tree?: Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(TYPED_BULLET)) {
    tree ??= blocks.parse(text);
    const from = m.index + m[1].length + (m[2]?.length ?? 0);
    if (!within(tree, from, 1, VERBATIM)) changes.push({ from, to: m.index + m[0].length, insert: m[2] ? "" : "- " });
  }
  return changes;
}

/** Space at the end of a line with text on it. */
const LINE_END_SPACE = /[ \t]+$/gm;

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

/** What may be a `*` or `+` bullet. */
const OTHER_BULLET = /(?:^|[ \t>])[*+](?:[ \t]|$)/m;

/** A line Markdown reads as a rule. */
const RULE = /^[ \t>]*(?:-[ \t]*){3,}$/;

/** The changes that make every bullet a `-`. Two lists with nothing between
 *  them are two only by their marks, so those keep them. */
function bulletMarkChanges(text: string, outline: () => Tree): TextChange[] {
  if (!OTHER_BULLET.test(text)) return [];
  const changes: TextChange[] = [];
  outline().iterate({
    enter({ name, node, from, to }) {
      if (name !== "ListMark" || !/[*+]/.test(text.slice(from, to))) return;
      const list = node.parent?.parent;
      if (list?.name !== "BulletList" || list.prevSibling?.name === "BulletList" || list.nextSibling?.name === "BulletList") return;
      // `* - -` would be a rule.
      const start = text.lastIndexOf("\n", from - 1) + 1;
      const end = text.indexOf("\n", from);
      if (!RULE.test(text.slice(start, end < 0 ? text.length : end).replace(/[*+]/g, "-"))) changes.push({ from, to, insert: "-" });
    },
  });
  return changes;
}

/** A space between a word (or closing mark) and the comma after it. */
const SPACED_COMMA = /(?<=[\p{L}\p{N}`$*_)\]"'”’]) (?=,(?:\s|$))/gmu;

/** The changes that remove the space before a comma in prose. */
function commaChanges(text: string, outline: () => Tree, tree?: Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const { index } of text.matchAll(SPACED_COMMA)) {
    if (ONLY_MARKERS.test(text.slice(text.lastIndexOf("\n", index - 1) + 1, index))) continue;
    // Most are in code, which the blocks alone tell.
    if (within(outline(), index, 1, VERBATIM)) continue;
    tree ??= parser.parse(text);
    if (!within(tree, index, 1, NOT_PROSE)) changes.push({ from: index, to: index + 1, insert: "" });
  }
  return changes;
}

/** A bullet with more than one space after it. */
const WIDE_BULLET = /^([ \t>]*)[-*+] {2,4}(?=\S)/gm;

/** How far in a line starting with `lead` is. */
const columnsOf = (lead: string) => lead.replace(/\t/g, "    ").length;

/** The changes that leave one space after each bullet. An item holding more
 *  than its own text keeps its spaces, as they place the rest in it; so does
 *  one whose next line would, with fewer, fall inside it. */
function wideBulletChanges(text: string, tree?: Tree): TextChange[] {
  const changes: TextChange[] = [];
  for (const m of text.matchAll(WIDE_BULLET)) {
    tree ??= blocks.parse(text);
    const mark = m.index + m[1].length;
    const node = tree.resolveInner(mark, 1);
    const item = node.name === "ListMark" ? node.parent! : null;
    const held = item ? contentOf(item) : [];
    if (held.length !== 1 || (held[0].name !== "Paragraph" && held[0].name !== "Task")) continue;
    const after = /\n([ \t>]*)[^ \t>\n]/g;
    after.lastIndex = item!.to;
    const next = after.exec(text);
    if (next && columnsOf(next[1]) >= columnsOf(m[1]) + 2) continue;
    changes.push({ from: mark + 2, to: m.index + m[0].length, insert: "" });
  }
  return changes;
}

/** The blocks in list item `item`. */
function contentOf(item: SyntaxNode): SyntaxNode[] {
  const held: SyntaxNode[] = [];
  for (let node = item.firstChild; node; node = node.nextSibling) if (!node.name.endsWith("Mark")) held.push(node);
  return held;
}

/** Inline code with a space just inside a backtick, or a letter against its
 *  outside: worth a parse with inline Markdown. Pairs may be misread here. */
const LOOSE_CODE = /`[ \t]|[ \t]`|(?<!`)`(?!`)\p{L}|\p{L}`(?!`)/u;

/** Blocks that hold inline Markdown directly. */
const INLINE_BLOCK = /^(?:Paragraph|Task|TableCell|FootnoteDefinition|(?:ATX|Setext)Heading\d)$/;

/** Letters of a script that puts spaces between words. */
const LETTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]`;
const WORD_BEFORE = new RegExp(`${LETTER}+$`, "u");
const WORD_AFTER = new RegExp(`^${LETTER}+`, "u");

/** Endings and beginnings written against code: `Vec`s, `map`ped, non-`Copy`. */
const ENDING = /^(?:e?s|e?d|ing|ped|ping|ted|ting|ers?|st|nd|rd|n?th|ly|able|ish|like)$/i;
const BEGINNING = /^(?:non|un|re|pre|sub|de)$/i;

/** The changes that take spaces from just inside inline code's backticks, and
 *  put one between it and a word it touches (`` `a `then `` is `` `a` then ``).
 *  Code that is only punctuation (`` `, ` ``) keeps its spaces unless one is
 *  plainly on the wrong side; code holding a backtick needs them. A block with
 *  an unpaired backtick is left alone: its pairs may be the wrong way round,
 *  the "code" being the prose between. */
function inlineCodeChanges(text: string, tree?: Tree): TextChange[] {
  if (!LOOSE_CODE.test(text)) return [];
  const changes: TextChange[] = [];
  const blocksOf = new Map<number, { to: number; codes: { from: number; to: number }[] }>();
  (tree ?? parser.parse(text)).iterate({
    enter(node) {
      if (node.name !== "InlineCode") return;
      let up = node.node.parent;
      while (up && !INLINE_BLOCK.test(up.name)) up = up.parent;
      if (!up) return false;
      const block = blocksOf.get(up.from) ?? { to: up.to, codes: [] };
      block.codes.push({ from: node.from, to: node.to });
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
    for (const { from, to } of codes) {
      const [, ticks, lead, body, trail] = /^(`+)([ \t]*)([^]*?)([ \t]*)`+$/.exec(text.slice(from, to))!;
      if (!body) continue;
      const before = text.slice(Math.max(start, from - 20), from);
      const after = text.slice(to, Math.min(end, to + 20));
      // A space inside, and none outside where one belongs: it was put on the wrong side.
      const single = ticks.length === 1 && !body.includes("`");
      const movedOut = single && lead !== "" && /[\p{L}\p{N},.;:!?)]$/u.test(before);
      const movedAfter = single && trail !== "" && /^[\p{L}\p{N}(]/u.test(after);
      const trims = single && (movedOut || movedAfter || /[\p{L}\p{N}]/u.test(body));
      const wordBefore = WORD_BEFORE.exec(before)?.[0];
      const wordAfter = WORD_AFTER.exec(after)?.[0];
      if (movedOut || (wordBefore && !BEGINNING.test(wordBefore))) changes.push({ from, to: from, insert: " " });
      if (trims && lead) changes.push({ from: from + 1, to: from + 1 + lead.length, insert: "" });
      if (trims && trail) changes.push({ from: to - 1 - trail.length, to: to - 1, insert: "" });
      if (movedAfter || (wordAfter && !ENDING.test(wordAfter))) changes.push({ from: to, to, insert: " " });
    }
  }
  return changes;
}

/** Note `text` with its blank lines tidied. `tree` is its parse, if there is
 *  one: without it, `text.wasm` does the work once loaded. */
export function tidyBlankLines(text: string, tree?: Tree): string {
  return applyChanges(text, noteChanges(text, tree));
}

/** The passes that lint `text` (no blank lines above it), each over the last
 *  one's result: a heading at its top repeating `title` removed, its
 *  bullets made `-`, space before a comma and at the ends of lines dropped, its math blocks set out in lines, its lists and inline code tidied, then its blank lines. `tree` is `text`'s parse, used until a pass
 *  changes something; `titleTree`, one that may hold only its start. */
function lintPasses(text: string, title?: string, tree?: Tree, titleTree = tree) {
  const passes: { length: number; changes: TextChange[] }[] = [];
  const pass = (changes: TextChange[]) => {
    if (!changes.length) return;
    passes.push({ length: text.length, changes });
    text = applyChanges(text, changes);
    tree = parsed = undefined;
  };
  // The note's blocks, read once for all the passes that change nothing.
  let parsed: Tree | undefined;
  const outline = () => tree ?? (parsed ??= blocks.parse(text));
  const heading = title === undefined ? null : titleHeadingChange(text, title, titleTree);
  if (heading) pass([heading]);
  pass(bulletMarkChanges(text, outline));
  pass(commaChanges(text, outline, tree));
  pass(lineEndChanges(text, outline));
  pass(mathLineChanges(text, outline));
  pass(mathRowChanges(text, outline));
  if (!tree) {
    const fast = tryLintPassesWasm(text);
    if (fast) {
      for (const p of fast) pass(p.changes);
      return { text, passes };
    }
  }
  pass(typedBulletChanges(text, tree));
  pass(wideBulletChanges(text, tree));
  pass(inlineCodeChanges(text, tree));
  pass(noteChanges(text, tree));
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

/** Marks the tidying itself, so it doesn't count as an edit to tidy after. */
export const tidied = Annotation.define<boolean>();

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

/** What tidying the note in `view` changes (`tidyView`), or null. */
export function noteTidying(view: EditorView, title?: string): ChangeSet | null {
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
  const { passes } = lintPasses(body, title, tree, titleTree);
  if (!lead && !passes.length) return null;
  return passes.reduce(
    (all, { length, changes }) => all.compose(ChangeSet.of(changes, length)),
    ChangeSet.of(lead ? [{ from: 0, to: lead }] : [], doc.length),
  );
}

/** Tidy the note (or `source` file) in `view`, as one undo step, first
 *  removing a heading that repeats `title` when given. Returns whether
 *  anything changed. */
export function tidyView(view: EditorView, title?: string, source = false): boolean {
  const edges = source ? docEdgeChanges(view.state.doc) : [];
  const changes = source ? edges.length && edges : noteTidying(view, title);
  if (!changes) return false;
  view.dispatch({ changes, userEvent: FORMATTED, annotations: [tidied.of(true), isolateHistory.of("full")] });
  return true;
}

/** Tidy a notebook's prose span `from`–`to` (outside frontmatter and runnable
 *  code cells), applying the same Markdown formatting as `lintNote` without
 *  touching code cells or other prose spans. Returns the replacement, or null
 *  when already tidy. */
export function proseTidyChange(
  doc: Text,
  from: number,
  to: number,
  front: number,
): { from: number; to: number; insert: string } | null {
  const raw = doc.sliceString(from, to);
  const atStart = from === 0;
  const hasFrontBefore = front > 0 && from === front;
  const hasCellBefore = !atStart && !hasFrontBefore;
  const hasCellAfter = to < doc.length;

  if (!INK.test(raw)) {
    if ((atStart || hasFrontBefore) && hasCellAfter) {
      return { from, to: to + 1, insert: "" };
    }
    return raw === "" ? null : { from, to, insert: "" };
  }

  // Prepend a plain paragraph when not at the start of the document so a
  // leading `---` stays a horizontal rule rather than YAML frontmatter.
  const trimmed = raw.slice(leadingBlanks(raw));
  let formatted: string;
  if (atStart) {
    formatted = lintNote(trimmed);
  } else {
    const sentinel = "_\n\n";
    const out = lintNote(sentinel + trimmed);
    formatted = out.startsWith(sentinel) ? out.slice(sentinel.length) : lintNote(trimmed);
  }
  const core = formatted.replace(/\n$/, "");
  const prefix = hasCellBefore ? "\n" : "";
  const suffix = hasCellAfter ? "\n" : formatted.endsWith("\n") ? "\n" : "";
  const next = prefix + core + suffix;
  return next === raw ? null : { from, to, insert: next };
}

/** Tidy the source file at `path` in `view` (`tidyView`). A patch is left as
 *  it is: a blank line at its end is a line of the file it patches. */
export function tidySource(view: EditorView, path: string): boolean {
  return ![".patch", ".diff"].includes(extensionOf(path).toLowerCase()) && tidyView(view, undefined, true);
}
