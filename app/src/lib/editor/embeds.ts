// Embeds (`![[file]]`, `![alt](path)`) in a note's text, for right-click →
// Delete image: which one is at a spot, and what to cut to take it out.
import { isUrl } from "../paths";

/** An embed in one line: its span there, and the file it names. */
export interface Embed {
  from: number;
  to: number;
  /** As written (`resolveLink` splits and decodes it), without `|size`. */
  target: string;
  /** A Markdown `![](path)` embed, as opposed to `![[file]]`. */
  markdown: boolean;
}

/** Regex source (no capture groups) for `![alt](path "title")`. A `)` in a quoted
 *  title or a balanced pair in the path doesn't end it; the last branch takes
 *  anything else up to the first `)`. */
export const MD_IMAGE_SRC = (() => {
  const path = String.raw`(?:[^()\n]|\([^()\n]*\))*`;
  const title = String.raw`(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')`;
  return String.raw`!\[[^\]\n]*\]\((?:${path}?[ \t]${title}[ \t]*\)|${path}\)|[^)\n]*\))`;
})();

const EMBED = new RegExp(String.raw`!\[\[([^\]|#\n]*)[^\]\n]*\]\]|${MD_IMAGE_SRC}`, "g");

/** The embed of a vault file covering `offset` in `line`, or null. */
export function embedAt(line: string, offset: number): Embed | null {
  for (const m of line.matchAll(EMBED)) {
    const from = m.index;
    const to = from + m[0].length;
    if (offset < from || offset > to) continue;
    if (m[1] !== undefined) return { from, to, target: m[1], markdown: false };
    const target = /^\S+/.exec(m[0].slice(m[0].indexOf("](") + 2, -1))?.[0];
    if (!target) continue;
    if (isUrl(target)) return null; // on the web, not in the vault
    return { from, to, target, markdown: true };
  }
  return null;
}

/** The range to delete to take the embed at `from`–`to` out of `text`: its
 *  line too if it stood alone, else one space beside it. */
export function withoutEmbed(text: string, from: number, to: number): { from: number; to: number } {
  const start = text.lastIndexOf("\n", from - 1) + 1;
  const end = text.indexOf("\n", to) < 0 ? text.length : text.indexOf("\n", to);
  if (text.slice(start, from).trim() === "" && text.slice(to, end).trim() === "") {
    // The line goes, with one of the line breaks around it.
    return end < text.length ? { from: start, to: end + 1 } : { from: Math.max(0, start - 1), to: end };
  }
  if (text[to] === " ") return { from, to: to + 1 };
  if (text[from - 1] === " ") return { from: from - 1, to };
  return { from, to };
}
