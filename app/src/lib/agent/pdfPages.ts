// The pages around one in a PDF's extracted text, whose pages start at `[Page N]` lines.
import type { BoundedMap } from "../boundedMap";

export const PDF_WINDOW_LIMIT = 12_000;

interface PdfPageMark {
  page: number;
  at: number;
}

function pdfPageMarks(text: string): PdfPageMark[] {
  const re = /^\[Page (\d+)\]$/gm;
  const marks: PdfPageMark[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) marks.push({ page: Number(m[1]), at: m.index });
  return marks;
}

function slicePdfPageRange(text: string, marks: readonly PdfPageMark[], from: number, to: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < marks.length; i++) {
    const p = marks[i].page;
    if (p >= from && p <= to) {
      const end = i + 1 < marks.length ? marks[i + 1].at : text.length;
      chunks.push(text.slice(marks[i].at, end).trim());
    }
  }
  return chunks;
}

/** Pages `page` - 1 to `page` + 1 of `text`; its marks kept in `cache` under `cacheKey`. */
export function pdfPageWindow(
  text: string,
  page: number,
  cache?: BoundedMap<string, { length: number; marks: PdfPageMark[] }>,
  cacheKey?: string,
): string {
  let marks: PdfPageMark[];
  const hit = cache && cacheKey ? cache.get(cacheKey) : undefined;
  if (hit && hit.length === text.length) {
    marks = hit.marks;
  } else {
    marks = pdfPageMarks(text);
    if (cache && cacheKey) cache.set(cacheKey, { length: text.length, marks });
  }
  const chunks = slicePdfPageRange(text, marks, page - 1, page + 1);
  if (!chunks.length) return "";
  const joined = chunks.join("\n\n");
  return joined.length <= PDF_WINDOW_LIMIT ? joined : `${joined.slice(0, PDF_WINDOW_LIMIT - 1).trimEnd()}…`;
}
