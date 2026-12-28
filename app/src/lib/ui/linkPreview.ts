// Pure helpers for hover link previews: slicing a note (or a `#heading` /
// `#^block-id` subpath) to a readable excerpt, and placing and resizing the
// floating card inside the viewport.
import { dropBlockId, fenceReader, frontmatterEnd } from "../noteText";
import { blockTargetStart, subpathLine } from "../state/navigation";

const DEFAULT_MAX_CHARS = 12_000;
const GAP = 8;
const EDGE = 10;

const atxLevel = (line: string): number => {
  const m = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line);
  return m ? m[1].length : 0;
};

/** The lines from `line` that belong with it: a heading's section, a
 *  callout's box, else the lines up to the next blank one. */
function sectionAt(lines: readonly string[], line: number): string {
  const level = atxLevel(lines[line] ?? "");
  let end = line + 1;
  if (level > 0) {
    const fenced = fenceReader();
    for (; end < lines.length; end++) {
      const next = fenced(lines[end]) ? 0 : atxLevel(lines[end]);
      if (next > 0 && next <= level) break;
    }
  } else {
    const quoted = /^\s*>/.test(lines[line] ?? "");
    while (end < lines.length && (quoted ? /^\s*>/.test(lines[end]) : lines[end].trim() !== "")) end++;
  }
  return lines.slice(line, end).join("\n").trim();
}

/** Extract the Markdown snippet to preview for `text`: what's at `subpath`
 *  (a `#Heading` section or `#^block-id` paragraph) or at `line` when given,
 *  else what comes after the YAML frontmatter. Truncated cleanly at `maxChars`. */
export function slicePreview(text: string, subpath = "", maxChars = DEFAULT_MAX_CHARS, line?: number): { content: string; truncated: boolean } {
  const normalized = text.replace(/\r\n?/g, "\n");
  let slice: string;
  const startLine = line ?? (subpath ? subpathLine(normalized, subpath) : null);
  if (startLine !== null) {
    const lines = normalized.split("\n");
    if (line === undefined && subpath.startsWith("^")) {
      // Show the referenced block/paragraph up to the next blank line, plus
      // any figure/visual block immediately preceding a caption block.
      let end = startLine + 1;
      while (end < lines.length && lines[end].trim() !== "") end++;
      const { start, hasFigure } = blockTargetStart(lines, startLine);
      slice = dropBlockId(lines.slice(start, end).join("\n").trim());
      if (hasFigure) maxChars = Math.max(maxChars, 200_000);
    } else if (line === undefined && atxLevel(lines[startLine] ?? "") === 0) {
      slice = lines.slice(startLine).join("\n").trim(); // an underlined heading, say
    } else {
      slice = sectionAt(lines, startLine);
    }
  } else {
    slice = normalized.slice(frontmatterEnd(normalized)).trim();
  }

  if (slice.length <= maxChars) return { content: slice, truncated: false };
  const cut = slice.lastIndexOf("\n", maxChars);
  const at = cut > maxChars * 0.6 ? cut : maxChars;
  return { content: `${slice.slice(0, at).trimEnd()}\n\n…`, truncated: true };
}

/** Place a preview card of size `(width, height)` near `rect` inside a
 *  viewport of `(viewportW, viewportH)`: below if room, else above, clamped
 *  within `EDGE` px of all sides. */
export function placePreview(
  rect: Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width">,
  width: number,
  height: number,
  viewportW: number,
  viewportH: number,
): { left: number; top: number } {
  const w = Math.min(width, Math.max(120, viewportW - EDGE * 2));
  const h = Math.min(height, Math.max(120, viewportH - EDGE * 2));
  const roomBelow = viewportH - rect.bottom - GAP - EDGE;
  const roomAbove = rect.top - GAP - EDGE;
  let top: number;
  if (roomBelow >= h || roomBelow >= roomAbove) {
    top = Math.min(rect.bottom + GAP, viewportH - h - EDGE);
  } else {
    top = Math.max(EDGE, rect.top - GAP - h);
  }
  top = Math.max(EDGE, Math.min(top, viewportH - h - EDGE));
  const desiredLeft = rect.left;
  const left = Math.max(EDGE, Math.min(desiredLeft, viewportW - w - EDGE));
  return { left: Math.round(left), top: Math.round(top) };
}

/** The card's sides and corners that drag to resize it, by compass point. */
export const EDGES = ["n", "e", "s", "w", "ne", "se", "sw", "nw"] as const;
export type Edge = (typeof EDGES)[number];

type Box = { left: number; top: number; width: number; height: number };

const MIN_WIDTH = 280;
const MIN_HEIGHT = 160;

/** `start` with `edge` dragged by `(dx, dy)`: the opposite sides stay put, the
 *  card no smaller than its minimum and no further than the viewport. */
export function resizeBox(start: Box, edge: Edge, dx: number, dy: number, viewportW: number, viewportH: number): Box {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
  let { left, top, width, height } = start;
  const right = left + width;
  const bottom = top + height;
  if (edge.includes("e")) width = clamp(width + dx, MIN_WIDTH, viewportW - left);
  if (edge.includes("s")) height = clamp(height + dy, MIN_HEIGHT, viewportH - top);
  if (edge.includes("w")) {
    left = clamp(left + dx, 0, right - MIN_WIDTH);
    width = right - left;
  }
  if (edge.includes("n")) {
    top = clamp(top + dy, 0, bottom - MIN_HEIGHT);
    height = bottom - top;
  }
  return { left, top, width, height };
}
