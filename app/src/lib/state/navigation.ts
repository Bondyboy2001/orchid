// Where a `#subpath` points inside a note's text.
import { blockIdOf } from "../noteText";
import { blockLineWasm } from "../wasm/textWasm";
import { outlineOf } from "./outline";

/** Case, spacing, closing `#`s and the characters a link can't hold
 *  (`[`, `]`, `|`, which `headingSubpath` makes spaces) don't count. */
const normalize = (s: string) =>
  s.replace(/\s+#+\s*$/, "").replace(/[[\]|]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/** A heading (its `line` and outline `text`) as a link's `#subpath`: as
 *  written after its `#`s (the outline text for a setext heading or one in
 *  a quote or list), with what would end the link (`[`, `]`, `|`) as spaces. */
export function headingSubpath(line: string, text: string): string {
  const atx = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  return (atx ? atx[1] : text).replace(/[[\]|]/g, " ").replace(/\s+/g, " ").trim();
}

/** Whether `line` is only a `^block-id`. */
const isIdAlone = (line: string) => {
  const id = blockIdOf(line);
  return id !== null && !line.slice(0, id.from).trim();
};

/**
 * 0-based line for `Heading text` (case- and spacing-insensitive, closing
 * `#`s ignored; any heading the outline lists, as written or as it reads)
 * or `^block-id` (a line ending in ` ^block-id`); null if absent.
 */
export function subpathLine(text: string, subpath: string, revealStandalone = false): number | null {
  if (subpath.startsWith("^")) {
    const id = subpath.slice(1).replace(/[^\w-]/g, "");
    const match = text.length >= 8192 ? blockLineWasm(text, id) : undefined;
    if (match === null) return null;
    if (match && !revealStandalone) return match.line;
    const lines = splitLines(text);
    if (match) return blockTargetStart(lines, match.line).start;
    const pattern = new RegExp(`(^|\\s)\\^${id}\\s*$`);
    const at = lines.findIndex((line) => pattern.test(line));
    if (at < 0) return null;
    return revealStandalone ? blockTargetStart(lines, at).start : at;
  }
  const lines = splitLines(text);
  const want = normalize(subpath);
  const heading = outlineOf(text).find((h) => normalize(headingSubpath(lines[h.line] ?? "", h.text)) === want || normalize(h.text) === want);
  return heading ? heading.line : null;
}

const splitLines = (text: string) => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text).split("\n");

/**
 * When `blockLine` is a `^block-id` caption immediately below a figure/visual
 * block (fenced html/svg/mermaid, `$$` math, inline `<svg>`/`<figure>`/`<img>`,
 * or Markdown image) — or a standalone `^block-id` line below any block — return
 * the 0-based start line of that referenced block instead of the `^id` line.
 */
export function blockTargetStart(lines: string[], blockLine: number): { start: number; hasFigure: boolean } {
  let prev = blockLine - 1;
  while (prev >= 0 && lines[prev].trim() === "") prev--;
  if (prev < 0) return { start: blockLine, hasFigure: false };

  const standaloneId = isIdAlone(lines[blockLine] ?? "");
  const closeFence = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[prev]);
  if (closeFence) {
    const fenceChar = closeFence[1][0];
    const fenceLen = closeFence[1].length;
    const openRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*([a-zA-Z0-9_-]*)`);
    for (let i = prev - 1; i >= 0; i--) {
      const m = openRe.exec(lines[i]);
      if (m) {
        const lang = (m[1] || "").toLowerCase();
        if (lang === "html" || lang === "svg" || lang === "mermaid") {
          return { start: i, hasFigure: true };
        }
        if (standaloneId) return { start: i, hasFigure: false };
        break;
      }
    }
    return { start: blockLine, hasFigure: false };
  }

  if (/^ {0,3}\$\$\s*$/.test(lines[prev])) {
    for (let i = prev - 1; i >= 0; i--) {
      if (/^ {0,3}\$\$/.test(lines[i])) return { start: i, hasFigure: true };
    }
  }

  let blockStart = prev;
  while (blockStart > 0 && lines[blockStart - 1].trim() !== "") blockStart--;
  const head = lines[blockStart].trim();
  if (/^(<svg[\s>]|<figure[\s>]|<img[\s>]|!\[)/i.test(head)) {
    return { start: blockStart, hasFigure: true };
  }
  if (standaloneId) return { start: blockStart, hasFigure: false };
  return { start: blockLine, hasFigure: false };
}
