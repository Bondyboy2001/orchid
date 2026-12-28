// Where the caret is in a .tex or .typ file: in a comment, in maths, inside
// which environments. Small and list-free, so the source editor can load it
// at startup and leave the completion lists (typesetCompletion.ts) for later.
import type { EditorState } from "@codemirror/state";
import { extensionOf, isTypeset } from "../paths";
import { TEX_ENVIRONMENTS } from "./texCommands";

export type TypesetKind = "tex" | "typ";

export const typesetKind = (path: string): TypesetKind | null => (!isTypeset(path) ? null : extensionOf(path).toLowerCase() === ".typ" ? "typ" : "tex");

/** The caret's line up to it. */
export const lineBefore = (state: EditorState, pos: number) => state.sliceDoc(state.doc.lineAt(pos).from, pos);

/** Whether `before` (a line up to the caret) is inside a `%` comment. */
export const inTexComment = (before: string) => /(?:^|[^\\])(?:\\\\)*%/.test(before);

/** Whether `before` (a line up to the caret) is inside a `//` comment (not a URL's). */
export const inTypstComment = (before: string) => /(?:^|[^:\\])\/\//.test(before);

/** Maths environments that only appear inside maths (`aligned`, `pmatrix`):
 *  they don't open it. */
const INNER_MATH = /^(?:aligned|split|gathered|d?r?cases|matrix\*?|[pbBvV]matrix\*?|smallmatrix|subarray|d?array|CD)$/;
const MATH_ENVIRONMENTS = new Set(TEX_ENVIRONMENTS.split(" ").filter((e) => !INNER_MATH.test(e)));
const BEGIN_END = /\\(begin|end)\{([a-zA-Z*]+)\}/y;
/** How far back maths is looked for. */
const TEX_LOOKBACK = 20000;

/** Whether `pos` is in maths: inside `$…$`, `$$…$$`, `\(…\)`, `\[…\]` or a
 *  maths environment. Comments and escapes skipped. */
export function inTexMath(state: EditorState, pos: number): boolean {
  const start = Math.max(0, pos - TEX_LOOKBACK);
  const text = state.sliceDoc(start, pos);
  let [dollars, brackets, envs] = [0, 0, 0];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "%") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
    } else if (ch === "\\") {
      const next = text[i + 1];
      if (next === "(" || next === "[") brackets++;
      else if (next === ")" || next === "]") brackets = Math.max(0, brackets - 1);
      else if (next === "b" || next === "e") {
        BEGIN_END.lastIndex = i;
        const env = BEGIN_END.exec(text);
        if (env && MATH_ENVIRONMENTS.has(env[2])) envs = Math.max(0, envs + (env[1] === "begin" ? 1 : -1));
      }
      i++;
    } else if (ch === "$") {
      if (text[i + 1] === "$") {
        dollars = dollars === 2 ? 0 : 2;
        i++;
      } else dollars = dollars === 1 ? 0 : dollars || 1;
    }
  }
  return dollars > 0 || brackets > 0 || envs > 0;
}

/** The environments open at `pos`, innermost first. */
export function openEnvironments(text: string, pos = text.length): string[] {
  if (text.lastIndexOf("\\begin", pos) < 0) return [];
  const stack: string[] = [];
  for (const m of text.slice(0, pos).matchAll(/(?<!\\)\\(begin|end)\{([^{}\s]+)\}/g)) {
    if (m[1] === "begin") stack.push(m[2]);
    else {
      const at = stack.lastIndexOf(m[2]);
      if (at >= 0) stack.splice(at);
    }
  }
  return stack.reverse();
}

/** Whether `pos` is in Typst maths: an odd number of `$` before it, past
 *  comments, raw text and escapes. */
export function inTypstMath(state: EditorState, pos: number): boolean {
  let start = Math.max(0, pos - TEX_LOOKBACK);
  let text = state.sliceDoc(start, pos);
  if (start > 0) {
    const para = text.indexOf("\n\n");
    if (para >= 0) text = text.slice(para + 2);
  }
  let math = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "/" && text[i + 1] === "/" && text[i - 1] !== ":") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return math;
      i = nl;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return math;
      i = end + 1;
    } else if (ch === "`" && !math) {
      const fence = /^`{3,}/.exec(text.slice(i, i + 10))?.[0] ?? "`";
      const end = text.indexOf(fence, i + fence.length);
      if (end < 0) return false;
      i = end + fence.length - 1;
    } else if (ch === "$") math = !math;
  }
  return math;
}
