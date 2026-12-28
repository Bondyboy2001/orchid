// How a note's `$$` math blocks are set out: each `$$`, and the `\tag` and
// `\label` after the formula, on a line of its own, and the rows of a wide
// matrix one to a line. Only line breaks and spaces between commands change.
import type { Tree } from "@lezer/common";
import type { TextChange } from "../textChange";

/** Anything but the space a blank line is made of. */
const INK = /[^ \t\r\n]/;

/** Calls `each` with the closed math blocks in `text` (`outline` its parse): where the TeX is and
 *  what starts a line added to it (in its quote, or as far in as its list
 *  item's text). */
function eachMath(text: string, outline: () => Tree, each: (from: number, to: number, tex: string, newline: string) => void) {
  outline().iterate({
    enter({ name, node }) {
      if (name !== "BlockMath") return;
      const marks = node.getChildren("MathMark");
      if (marks.length < 2) return false;
      const from = marks[0].to;
      const to = marks[1].from;
      const tex = text.slice(from, to);
      // With `$$` inside, it is prose between two formulas (`$$x$$ where …`).
      if (tex.includes("$$") || !INK.test(tex)) return false;
      const lead = text.slice(text.lastIndexOf("\n", node.from - 1) + 1, node.from);
      if (/^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*$/.test(lead)) each(from, to, tex, "\n" + lead.replace(/[^ \t>]/g, " "));
      return false;
    },
  });
}

/** A line that may hold maths `mathLineChanges` would break up. */
const CROWDED_MATH = /\$\$[ \t]*[^\s$]|[^\s$>][ \t]*\$\$[ \t]*$|^(?![ \t>]*\\(?:tag|label)\b).*\\(?:tag|label)\b/m;

/** The tags and labels ending a line of TeX, with the space before them. */
const TAGS_AT_END = /[ \t]*(?:(?<!\\)\\(?:tag\*?|label)\{[^{}]*\}[ \t]*)+$/;

/** A `%` that starts a TeX comment. */
const TEX_COMMENT = /(?<!\\)(?:\\\\)*%/;

/** The changes that put a math block's `$$`s, and the `\tag` and `\label`
 *  after its formula, on lines of their own. */
export function mathLineChanges(text: string, outline: () => Tree): TextChange[] {
  if (!CROWDED_MATH.test(text)) return [];
  const changes: TextChange[] = [];
  eachMath(text, outline, (from, to, tex, newline) => {
    const opening = /^[ \t]*(?=[^ \t\n])/.exec(tex);
    if (opening) changes.push({ from, to: from + opening[0].length, insert: newline });

    // Up from the last line, past those that are only tags, to the formula's.
    const lines = tex.split("\n");
    for (let i = lines.length - 1, end = to; i >= 0; end -= lines[i].length + 1, i--) {
      const line = lines[i];
      const start = i === 0 ? 0 : /^[ \t>]*/.exec(line)![0].length;
      const body = line.slice(start);
      if (!INK.test(body)) continue;
      const tags = TAGS_AT_END.exec(body);
      if (!tags) break;
      const before = body.slice(0, tags.index);
      if (!INK.test(before)) continue;
      // After a `%` they are a comment, which a new line would end.
      if (!TEX_COMMENT.test(before)) {
        const at = end - line.length + start + tags.index;
        changes.push({ from: at, to: at + /^[ \t]*/.exec(tags[0])![0].length, insert: newline });
      }
      break;
    }

    if (/[^ \t>]/.test(lines.length > 1 ? lines.at(-1)! : tex)) {
      changes.push({ from: from + tex.trimEnd().length, to, insert: newline });
    }
  });
  return changes;
}

/** Environments always set out a row to a line. */
const ALIGNED = /^(?:align|gather|alignat|aligned|gathered|alignedat|split|multline)\*?$/;
/** Those set out so only when wide. */
const MATRIX = /^(?:[pbBvV]?matrix|smallmatrix|[dr]?cases|array)\*?$/;
/** The longest line of TeX a matrix is left on, and the longest matrix left
 *  whole on a longer one (`\begin{pmatrix} A \\ B \end{pmatrix}`). */
const LINE_MOST = 72;
const MATRIX_MOST = 40;

/** What follows `\begin{name}` as its arguments; null if it can't be told. */
function argumentsOf(name: string, rest: string): string | null {
  if (MATRIX.test(name) && !name.startsWith("array")) return "";
  const args = /^(?:[ \t]*\[[^\]]*\])?/.exec(rest)![0];
  if (!/^(?:array|alignat|alignedat)/.test(name)) return args;
  const columns = /^[ \t]*\{(?:[^{}]|\{[^{}]*\})*\}/.exec(rest.slice(args.length));
  return columns && args + columns[0];
}

type Environment = { from: number; to: number; name: string; bodyFrom: number; bodyTo: number; breaks: { from: number; to: number }[] };

/** The outermost environments that open and close in `line`, with the `\\`s
 *  between their own rows. */
function environments(line: string): Environment[] {
  const found: Environment[] = [];
  const open: { from: number; name: string; bodyFrom: number; braces: number; breaks: { from: number; to: number }[] }[] = [];
  let braces = 0;
  for (const m of line.matchAll(/\\begin\{([^{}]*)\}|\\end\{([^{}]*)\}|\\\\(?:\*?\[[^\][]*\]|\*)?|\\[^]|[{}]/g)) {
    const end = m.index + m[0].length;
    if (m[1] !== undefined) open.push({ from: m.index, name: m[1], bodyFrom: end, braces, breaks: [] });
    else if (m[2] !== undefined) {
      const env = open.pop();
      // Closing one opened on a line above.
      if (!env) continue;
      if (env.name !== m[2] || env.braces !== braces) return [];
      while (found.length && found.at(-1)!.from > env.from) found.pop();
      found.push({ from: env.from, to: end, name: env.name, bodyFrom: env.bodyFrom, bodyTo: m.index, breaks: env.breaks });
    } else if (m[0] === "{") braces++;
    else if (m[0] === "}") braces--;
    else if (m[0].startsWith("\\\\")) {
      const env = open.at(-1);
      if (env?.braces === braces) env.breaks.push({ from: m.index, to: end });
    }
  }
  return found;
}

/** `line` of TeX with the environments in it that need it a row to a line. */
function rowsApart(line: string): string[] {
  if (!line.includes("\\begin{") || TEX_COMMENT.test(line)) return [line];
  const indent = /^[ \t]*/.exec(line)![0];
  const out: string[] = [];
  let current = "";
  let at = 0;
  for (const env of environments(line)) {
    const wide = MATRIX.test(env.name) && line.trim().length > LINE_MOST && env.to - env.from > MATRIX_MOST;
    if (!wide && !ALIGNED.test(env.name)) continue;
    const args = argumentsOf(env.name, line.slice(env.bodyFrom, env.bodyTo));
    if (args === null) continue;
    const rows: string[] = [];
    let from = env.bodyFrom + args.length;
    for (const b of env.breaks) {
      rows.push(`${line.slice(from, b.from).trim()} ${line.slice(b.from, b.to)}`.trim());
      from = b.to;
    }
    const last = line.slice(from, env.bodyTo).trim();
    if (last) rows.push(last);
    if (rows.length < 2) continue;
    out.push(current + line.slice(at, env.bodyFrom + args.length));
    for (const row of rows) out.push(...rowsApart(`${indent}  ${row}`));
    current = indent;
    at = env.bodyTo;
  }
  return out.length ? [...out, current + line.slice(at)] : [line];
}

/** The changes that put the rows of a math block's environments on lines of
 *  their own, two spaces in: always for `aligned` and its like, and for a
 *  matrix too wide to read on one. */
export function mathRowChanges(text: string, outline: () => Tree): TextChange[] {
  if (!/\\begin\{.*\\\\.*\\end\{/.test(text)) return [];
  const changes: TextChange[] = [];
  eachMath(text, outline, (from, _to, tex, newline) => {
    let at = from;
    for (const [i, whole] of tex.split("\n").entries()) {
      const quote = i === 0 ? "" : /^(?:[ \t]*>)*[ \t]?/.exec(whole)![0];
      // Two spaces of a list item's text belong to the item, not the TeX.
      const lead = i > 0 && whole.startsWith(newline.slice(1)) ? newline.slice(1) : quote;
      const line = whole.slice(lead.length);
      const rows = rowsApart(line);
      if (rows.length > 1) changes.push({ from: at + lead.length, to: at + whole.length, insert: rows.join(newline) });
      at += whole.length + 1;
    }
  });
  return changes;
}
