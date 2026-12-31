import type { Backend } from "../ipc";
import type { PdfHost } from "../pdf/host";
import { pdfFor, pdfGeneration } from "../state/pdfPanes";

// Range-fetch only the pages being viewed (a 60 MB textbook opens at p. 200
// without streaming all 60 MB up front; saveDocument() fetches the rest on demand).
export const PDF_LOADING: PdfHost["loading"] = { rangeChunkSize: 262_144, disableAutoFetch: true, disableStream: true };

/** Reads the PDF at `path` by parts, where the backend can. */
export function pdfRange(backend: Backend, path: string): PdfHost["openRange"] {
  const open = backend.pdfOpenRange;
  const read = backend.pdfReadRange;
  if (!open || !read) return undefined;
  return async (chunkSize) => ({
    ...(await open.call(backend, path, chunkSize)),
    read: (begin, end) => read.call(backend, path, begin, end),
  });
}

/** Its file is being clicked: open the PDF at `path` while the click ends. */
export function openPdfAhead(backend: Backend, path: string) {
  const range = pdfRange(backend, path);
  if (!range || pdfFor(path)) return;
  const generation = pdfGeneration(path);
  void import("../pdf/pdfjs").then((m) => m.openAhead(path, generation, range, PDF_LOADING)).catch(() => {});
}

/** Start the viewer and its worker together. Neither reads the PDF until the tab opens. */
export function loadPdfPane() {
  void import("../pdf/pdfjs").then((m) => m.loadPdfjs()).catch(() => {});
  return import("./PdfPane.svelte");
}
