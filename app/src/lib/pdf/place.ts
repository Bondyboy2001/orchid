// Finding where a note's heading is in a book: its bookmarks first, then the
// exercise number it starts with ("9-1. Restaurant") searched for in the text
// of the pages. Pure: the PDF's outline and page texts are handed in.
import type { PdfOutlineItem } from "./model";

const DASHES = "-‐‑‒–−";

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The bookmark `heading` names: the first whose text starts with it, as a
 *  whole word ("Chapter 9" is "Chapter 9: Classes", not "Chapter 90"), an
 *  exact one before a longer one. Bookmarks with no page are passed over. */
export function outlineMatch<T extends Pick<PdfOutlineItem, "text" | "page">>(outline: readonly T[], heading: string): T | null {
  const want = squash(heading).replace(/[\s.:;,\-]+$/, "");
  if (!want) return null;
  const shown = outline.filter((item) => item.page !== null);
  const exact = shown.find((item) => squash(item.text) === want);
  if (exact) return exact;
  return (
    shown.find((item) => {
      const text = squash(item.text);
      return text.startsWith(want) && !/[\p{L}\p{N}]/u.test(text.charAt(want.length));
    }) ?? null
  );
}

/** The exercise number a heading starts with ("9-1. Restaurant" is "9-1";
 *  "## Exercise 9-1" too), as digits joined by a hyphen, or null. */
export function exerciseNumber(heading: string): string | null {
  const m = new RegExp(`^(?:exercises?\\s+)?(\\d+)\\s*[${DASHES}]\\s*(\\d+)(?![\\d])`, "i").exec(heading.trim());
  return m ? `${m[1]}-${m[2]}` : null;
}

/** The physical page (1-based) where exercise `number` ("9-1") is printed: the
 *  first page with a line starting "9-1.", the one whose line also holds
 *  `title` winning over another; failing that, the first page with "9-1."
 *  anywhere. Null if none. */
export function exercisePage(pages: readonly string[], number: string, title = ""): number | null {
  const [a, b] = number.split("-");
  const num = `${a}\\s*[${DASHES}]\\s*${b}`;
  const starts = new RegExp(`^[ \\t]*${num}\\.(?!\\d)[^\\n]*`, "gm");
  const hits: { page: number; line: string }[] = [];
  const suffix = /^\d+$/.test(b) ? b + "." : "";
  pages.forEach((text, i) => {
    if (!text.includes(suffix)) return;
    for (const m of text.matchAll(starts)) hits.push({ page: i + 1, line: squash(m[0]) });
  });
  if (hits.length) {
    const words = squash(title.replace(new RegExp(`^(?:exercises?\\s+)?${num}[.:)]?`, "i"), "")).slice(0, 20);
    return (words ? hits.find((h) => h.line.includes(words)) : undefined)?.page ?? hits[0].page;
  }
  const anywhere = new RegExp(`(?<![\\d${DASHES}])${num}\\.(?!\\d)`);
  const found = pages.findIndex((text) => text.includes(suffix) && anywhere.test(text));
  return found < 0 ? null : found + 1;
}

/** Where `heading` is in a book: its bookmark's page, else its exercise
 *  number's page; null if neither. */
export function headingPage(outline: readonly Pick<PdfOutlineItem, "text" | "page">[] | null, pages: () => Promise<readonly string[]>, heading: string): Promise<number | null> {
  const mark = outline ? outlineMatch(outline, heading) : null;
  if (mark?.page) return Promise.resolve(mark.page);
  const number = exerciseNumber(heading);
  return number ? pages().then((all) => exercisePage(all, number, heading)) : Promise.resolve(null);
}

/** The heading holding line `line` (0-based): the last at or above it. */
export function headingAtLine<T extends { line: number }>(headings: readonly T[], line: number): T | null {
  let found: T | null = null;
  for (const h of headings) if (h.line <= line && (!found || h.line >= found.line)) found = h;
  return found;
}
