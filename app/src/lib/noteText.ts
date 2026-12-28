// Rules for reading a note's text a line at a time, without the editor's
// syntax tree (which may not have been parsed that far yet).

/** Where a note's body starts: just after its frontmatter, or 0. The Rust copy
 *  is `crates/orchid-core/src/parse/frontmatter.rs`; both run its
 *  `tests/fixtures/frontmatter.json`. */
export function frontmatterEnd(text: string): number {
  const m = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*\r?(?:\n|$)/.exec(text);
  return m ? m[0].length : 0;
}

const FENCE = /^[ \t>]*(`{3,}|~{3,})/;

/** The marks of a line that can open or close fenced code. */
const fenceMarker = (line: string): string | undefined =>
  line.includes("`") || line.includes("~") ? FENCE.exec(line)?.[1] : undefined;

/** Whether any line of `text` can open or close fenced code. */
export const hasFence = (text: string): boolean => (text.includes("`") || text.includes("~")) && /^[ \t>]*(?:`{3,}|~{3,})/m.test(text);

/** Given a text's lines in order, says of each whether it is fenced code (the
 *  fences included). */
export function fenceReader(): (line: string) => boolean {
  let open = "";
  return (line) => {
    const marker = fenceMarker(line);
    if (!open) {
      open = marker ?? "";
      return marker !== undefined;
    }
    if (marker?.startsWith(open)) open = "";
    return true;
  };
}

/** `line` with its inline code blanked out, positions kept. */
export const blankCode = (line: string): string => line.replace(/(`+)[^`]*?\1/g, (code) => " ".repeat(code.length));

/** The `^block-id` that ends `line`, and where its `^` is. */
export function blockIdOf(line: string): { id: string; from: number } | null {
  const m = /(?:^|\s)\^([A-Za-z0-9-]+)\s*$/.exec(line);
  return m && { id: m[1], from: line.indexOf("^", m.index) };
}

/** `line` without the ` ^block-id` after its text. */
export function dropBlockId(line: string): string {
  const id = blockIdOf(line);
  return id?.from ? line.slice(0, id.from).trimEnd() : line;
}

/** Markdown with its links and embeds as the words they show. */
export const linksAsText = (md: string) =>
  md
    .replace(/!?\[\[([^\]|]*)\|?([^\]]*)\]\]/g, (_, target: string, alias: string) => alias || target)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
