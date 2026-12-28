// A PDF embedded in a note (`![[paper.pdf]]`): its pages, one under another
// at the box's width, each drawn when it scrolls near view and let go again
// when it's far off (a page's bitmap is megabytes). Drawn by PDFKit where
// the app can (no pdf.js to load), else by pdf.js. A preview with no
// toolbar: the note's button opens the PDF in a tab for that. Part of the
// PDF module.
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import { nativePdfOf, paintBitmap } from "./native";
import { canvasPixels, loadPdfjs, openPdf } from "./pdfjs";

/** What draws an embed's pages, wherever they come from: how many, each
 *  one's natural size, and drawing page `n` into a canvas (with a cancel). */
interface Pages {
  count: number;
  size(n: number): { width: number; height: number };
  draw(n: number, canvas: HTMLCanvasElement, width: number, height: number): { done: Promise<void>; cancel(): void };
  close(): void;
}

async function nativePages(url: string): Promise<Pages | null> {
  const pdf = await nativePdfOf(url);
  if (!pdf) return null;
  return {
    count: pdf.sizes.length,
    size: (n) => pdf.sizes[n - 1],
    draw(n, canvas, width, height) {
      let cancelled = false;
      const done = pdf.draw(n, width).then((bitmap) => {
        if (!bitmap) throw new Error(`page ${n} wasn't drawn`);
        if (cancelled) return bitmap.close();
        canvas.width = width;
        canvas.height = height;
        paintBitmap(canvas, bitmap);
      });
      return { done, cancel: () => (cancelled = true) };
    },
    close() {},
  };
}

async function pdfjsPages(url: string, task: { current: PDFDocumentLoadingTask | null }): Promise<Pages> {
  const { lib } = await loadPdfjs();
  task.current = openPdf(lib, { url });
  const doc: PDFDocumentProxy = await task.current.promise;
  // Every page starts the shape of the first, until drawn.
  const firstPage = await doc.getPage(1);
  const first = firstPage.getViewport({ scale: 1 });
  firstPage.cleanup();
  return {
    count: doc.numPages,
    size: () => ({ width: first.width, height: first.height }),
    draw(n, canvas, width) {
      let render: { cancel(): void } | null = null;
      let cancelled = false;
      const done = doc.getPage(n).then(async (p) => {
        if (cancelled) return;
        const natural = p.getViewport({ scale: 1 });
        const ratio = `${natural.width} / ${natural.height}`;
        if (canvas.style.aspectRatio !== ratio) canvas.style.aspectRatio = ratio;
        const viewport = p.getViewport({ scale: width / natural.width });
        canvas.width = width;
        canvas.height = Math.round(viewport.height);
        const rendering = p.render({ canvas, viewport });
        render = rendering;
        try {
          await rendering.promise;
        } finally {
          p.cleanup();
        }
      });
      return {
        done,
        cancel: () => {
          cancelled = true;
          render?.cancel();
        },
      };
    },
    close: () => void task.current?.destroy(),
  };
}

/** Show the PDF at `url` in `box` (a scrolling element), at `page`
 *  (1-based) if given. Returns what lets the document go. */
export function embedPdf(box: HTMLElement, url: string, page?: number): () => void {
  let stopped = false;
  const task: { current: PDFDocumentLoadingTask | null } = { current: null };
  let pages: Pages | null = null;
  /** Pages drawn or being drawn: the cancel for their drawing. */
  const drawn = new Map<HTMLCanvasElement, () => void>();

  function draw(canvas: HTMLCanvasElement) {
    if (!pages || drawn.has(canvas)) return;
    const n = Number(canvas.dataset.page);
    const natural = pages.size(n);
    // Read layout width before writing sizes to avoid read-after-write reflows.
    const cssWidth = canvas.getBoundingClientRect().width || natural.width;
    const pixels = canvasPixels(cssWidth, (cssWidth * natural.height) / natural.width);
    const { done, cancel } = pages.draw(n, canvas, pixels.width, pixels.height);
    drawn.set(canvas, cancel);
    done.catch(() => {
      if (drawn.get(canvas) === cancel) drawn.delete(canvas);
    });
  }

  /** A page far out of view: its bitmap goes (it keeps its shape). */
  function release(canvas: HTMLCanvasElement) {
    const cancel = drawn.get(canvas);
    if (!cancel) return;
    cancel();
    drawn.delete(canvas);
    canvas.width = canvas.height = 0;
  }

  let observer: IntersectionObserver | null = null;

  void (async () => {
    const native = await nativePages(url);
    pages = native ?? (stopped ? null : await pdfjsPages(url, task));
    if (stopped || !pages) {
      pages?.close();
      return;
    }
    // Pages are drawn as they come near the box's view, let go well past it.
    observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const canvas = e.target as HTMLCanvasElement;
          if (e.isIntersecting) draw(canvas);
          else release(canvas);
        }
      },
      { root: box, rootMargin: "100% 0px" },
    );
    const frag = document.createDocumentFragment();
    const canvases: HTMLCanvasElement[] = [];
    for (let i = 1; i <= pages.count; i++) {
      const { width, height } = pages.size(i);
      const canvas = document.createElement("canvas");
      canvas.className = "pdf-embed-page";
      canvas.dataset.page = String(i);
      canvas.setAttribute("aria-label", `Page ${i}`);
      canvas.style.aspectRatio = `${width} / ${height}`;
      frag.append(canvas);
      canvases.push(canvas);
    }
    box.append(frag);
    for (const canvas of canvases) observer.observe(canvas);
    const start = page ? box.querySelector<HTMLElement>(`[data-page="${page}"]`) : null;
    if (start) box.scrollTop = start.offsetTop; // the box is positioned
  })().catch(() => {
    if (stopped) return;
    const notice = document.createElement("p");
    notice.className = "pdf-embed-notice";
    notice.textContent = "Couldn't open this PDF";
    box.replaceChildren(notice);
  });

  return () => {
    stopped = true;
    observer?.disconnect();
    for (const [canvas, cancel] of drawn) {
      cancel();
      canvas.width = canvas.height = 0;
    }
    drawn.clear();
    pages?.close();
    void task.current?.destroy();
  };
}
