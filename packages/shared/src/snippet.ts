// A search hit's excerpt, whose matches the core wraps in STX and ETX
// (`HIT_START` and `HIT_END` in its search.rs).

interface SnippetPart {
  text: string;
  hit: boolean;
}

/** What marks a line out: quote, heading, list and task markers. */
const LINE_MARKS = /^(?:(?:>|(?:#{1,6}|[-*+]|\d+[.)]|\[[ xX]\])(?=\s))\s*)+/;
/** A wikilink or embed (shown as its alias, else its target), a Markdown
 *  link (as its text), bold and code marks. */
const INLINE_MARKS = /!?\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]|\[([^\]]*)\]\([^)]*\)|\*\*|__|`/g;

/** A snippet as plain text: its lines with a match (or its first line, for
 *  a title match), on one line, without the Markdown around the words. */
function plainSnippet(snippet: string): string {
  return shownLines(snippet)
    .map((l) => plainText(l.replace(LINE_MARKS, "")))
    .join(" ");
}

function shownLines(snippet: string): string[] {
  const lines = snippet.split("\n").map((l) => l.trim()).filter(Boolean);
  const hit = lines.filter((l) => l.includes("\u0002"));
  return hit.length ? hit : lines.slice(0, 1);
}

const plainText = (md: string) => md.replace(INLINE_MARKS, (_, target, alias, text) => alias ?? text ?? target ?? "");

/** Split a search snippet on its STX/ETX highlight markers, as plain text
 *  (`plainSnippet`). Rendering the parts as text (never as HTML) keeps note
 *  content from injecting markup. */
export function snippetParts(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  for (const [i, chunk] of plainSnippet(snippet).split(/[\u0002\u0003]/).entries()) {
    if (chunk) parts.push({ text: chunk, hit: i % 2 === 1 });
  }
  return parts;
}

/** A stretch of a snippet: words, or a formula to draw. */
export interface SnippetRun extends SnippetPart {
  /** `text` is TeX, without its dollars. */
  math?: true;
}

/** `$$…$$`, or `$…$` as Orchid reads it: no space just inside, no digit after. */
const MATH = /\$\$((?:\\[^]|[^$\\])+?)\$\$|(?<![\\$])\$(?!\s)((?:\\[^]|[^$\\])*?[^\s$\\]|(?:\\[^]|[^$\\])*?\\[^\s])\$(?!\d)/g;
/** A callout's first line: `[!kind]`, folded or not (its quote marks gone). */
const CALLOUT = /^[\u0002\u0003]*\[!([^\]\n]+)\][+-]?\s*/;

/** As `snippetParts`, with its formulas apart so they can be drawn: a match
 *  inside one marks it whole. `callout` is the kind of the callout whose
 *  first line it is ("definition"), which isn't in the text then. */
export function snippetRuns(snippet: string): { runs: SnippetRun[]; callout: string | null } {
  let callout: string | null = null;
  const text = shownLines(snippet)
    .map((l) =>
      l.replace(LINE_MARKS, "").replace(CALLOUT, (marks, kind: string) => {
        callout ??= kind.replace(/[\u0002\u0003]/g, "").split("|")[0].trim();
        // A match in the kind itself has nothing left to mark.
        return marks.lastIndexOf("\u0002") > marks.lastIndexOf("\u0003") ? "\u0002" : "";
      }),
    )
    .join(" ");
  return { runs: markedRuns(text), callout };
}

/** The runs of `text`, a heading say, its matches between STX and ETX. */
export function markedRuns(text: string): SnippetRun[] {
  const runs: SnippetRun[] = [];
  let hit = false;
  const words = (md: string) => {
    for (const piece of plainText(md).split(/([\u0002\u0003])/)) {
      if (piece === "\u0002") hit = true;
      else if (piece === "\u0003") hit = false;
      else if (piece) runs.push({ text: piece, hit });
    }
  };
  let at = 0;
  for (const m of text.matchAll(MATH)) {
    words(text.slice(at, m.index));
    const marked = m[1] ?? m[2];
    runs.push({ text: marked.replace(/[\u0002\u0003]/g, ""), hit: hit || m[0].includes("\u0002"), math: true });
    hit = m[0].includes("\u0002") || m[0].includes("\u0003") ? m[0].lastIndexOf("\u0002") > m[0].lastIndexOf("\u0003") : hit;
    at = m.index + m[0].length;
  }
  words(text.slice(at));
  return runs;
}
