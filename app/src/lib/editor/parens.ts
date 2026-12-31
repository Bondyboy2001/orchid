// Spaces around brackets in a note's prose: none just inside them
// (`( public )`), and always one before them after a word (`code(public)`,
// and `f(x)` and `test(s)` alike: a rule with no guessing). Code, maths,
// links and addresses are left as written, and so is a bracket against a word
// in a clip, where `P(E)` is what the page says.
import type { Tree } from "@lezer/common";
import type { TextChange } from "../textChange";
import { LITERAL, NOT_PROSE, within } from "./notProse";

/** A bracket worth a parse: spaced inside, or against a word, inline code or a
 *  link. The bracket is looked for first, as most text has none. */
const LOOSE = /\((?:(?=[ \t])|(?<=[\p{L}\p{N}_`*~=!?]\(|\]\([^()\n]*\)\())|\)(?<=[ \t]\))/gu;

/** A page saved as a note: its properties link to where it came from. */
const CLIP = /^---\n(?:(?!---\n).*\n)*?link: *["']?https?:\/\/.*\n(?:.*\n)*?---\n/;

const VERBATIM = new Set([...LITERAL, "BlockMath"]);

/** Blocks that hold inline Markdown directly: brackets pair up within one. */
const INLINE_BLOCK = /^(?:Paragraph|Task|TableCell|FootnoteDefinition|(?:ATX|Setext)Heading\d)$/;

/** Not text a reader sees as words. */
const OPAQUE = new Set([...NOT_PROSE, "Escape", "Entity", "LinkReference", "FootnoteRef", "TaskMarker"]);
/** Of those, the ones that read as a word in their sentence. */
const WORDLIKE = new Set(["InlineCode", "WikiLink", "Link"]);

// What stands for them in a block's masked text, a character for each of theirs.
const HIDDEN = "\0";
const MARK = "\x01";
const OPENING = "\x02";
const WORD = "x";

/** A word, with any `!` or `?` and closing marks after it, then any opening
 *  marks, against a bracket. The space goes before those. */
const WORD_BEFORE = /[\p{L}\p{N}_][!?]*\x01*(\x02*)$/u;

/** A web address as typed, whether or not Markdown makes a link of it. */
const ADDRESS = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>\0\x01\x02]+/gi;

/** The changes that set brackets in `text`'s prose, those inside a pair together.
 *  `outline` gives its blocks, `full` its whole parse. */
export function parenChanges(text: string, outline: () => Tree, full: () => Tree): TextChange[][] {
  let loose = false;
  for (const { index } of text.matchAll(LOOSE)) {
    // Most are in code, which the blocks alone tell.
    if ((loose = !within(outline(), index, 1, VERBATIM))) break;
  }
  if (!loose) return [];
  const groups: TextChange[][] = [];
  const spaced = !CLIP.test(text);
  full().iterate({
    enter({ name, node, from, to }) {
      if (VERBATIM.has(name)) return false;
      if (!INLINE_BLOCK.test(name)) return;
      const raw = text.slice(from, to);
      if (raw.search(LOOSE) >= 0) blockChanges(raw, from, mask(node.toTree(), raw), spaced, groups);
      return false;
    },
  });
  return groups;
}

/** `raw` with what isn't prose blanked out; `block` is its own tree. */
function mask(block: Tree, raw: string): string {
  let out = "";
  let at = 0;
  const fill = (from: number, to: number, by: string) => {
    if (from < at) return;
    out += raw.slice(at, from) + by.repeat(to - from);
    at = to;
  };
  block.iterate({
    enter({ name, node, from, to }) {
      if (OPAQUE.has(name)) {
        fill(from, to, WORDLIKE.has(name) ? WORD : HIDDEN);
        return false;
      }
      if (/^(?:Emphasis|Strikethrough|Highlight)Mark$/.test(name)) fill(from, to, node.prevSibling ? MARK : OPENING);
      else if (name === "QuoteMark" || name === "HeaderMark") fill(from, to, HIDDEN);
    },
  });
  // Brackets closing around an address are not its own: `(see https://a.b)`.
  return (out + raw.slice(at)).replace(ADDRESS, (url) => {
    let end = url.length;
    while (url[end - 1] === ")" && url.slice(0, end).split(")").length > url.slice(0, end).split("(").length) end--;
    return HIDDEN.repeat(end) + url.slice(end);
  });
}

function blockChanges(raw: string, start: number, masked: string, spaced: boolean, groups: TextChange[][]) {
  const open: number[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "(") open.push(i);
    if (masked[i] !== ")" || !open.length) continue;
    const from = open.pop()!;
    const inside = masked.slice(from + 1, i);
    const lead = !inside.trim() ? 0 : /^[ \t]+(?=[^ \t\n])/.exec(inside)?.[0].length ?? 0;
    const trail = /[^ \t\n][ \t]+$/.test(inside) ? inside.length - inside.trimEnd().length : 0;
    const inner: TextChange[] = [];
    if (lead) inner.push({ from: start + from + 1, to: start + from + 1 + lead, insert: "" });
    if (trail) inner.push({ from: start + i - trail, to: start + i, insert: "" });
    if (inner.length) groups.push(inner);
    if (!spaced) continue;
    // `[a](b c)` is no link, but was meant as one: a space would not help it.
    if (masked[from - 1] === WORD && raw[from - 1] === "]" && raw[from - 2] !== "]") continue;
    const before = WORD_BEFORE.exec(masked.slice(Math.max(0, from - 12), from));
    const at = start + from - (before?.[1].length ?? 0);
    if (before) groups.push([{ from: at, to: at, insert: " " }]);
  }
}
