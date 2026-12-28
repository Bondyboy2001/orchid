<script lang="ts">
  // A PDF's pages one under the other, in a preview (a hovered link's card,
  // Go to file): each is drawn as it scrolls near. The preview's own scroller
  // is the ancestor marked `data-preview`.
  let { path, url, page }: { path: string; url: string; page: number } = $props();
  let pages = $state<HTMLDivElement>();

  /** The width a page is drawn at, then scaled to the preview's. */
  const PDF_WIDTH = 1000;

  $effect(() => {
    const current = { path, page, url };
    const wrap = pages;
    if (!wrap) return;
    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    let destroyPdf: (() => Promise<void>) | null = null;
    const scrollRoot = wrap.closest<HTMLElement>("[data-preview]");

    void Promise.all([import("../pdf/pdfjs"), import("../pdf/native")]).then(async ([{ loadPdfjs, openPdf, canvasPixels }, { nativePdfAt, paintBitmap }]) => {
      const native = await nativePdfAt(current.path);
      if (cancelled) return;

      let pageCount = 0;
      let fallbackRatio = 8.5 / 11;
      let getRatio: (pageNum: number) => number;
      let drawPage: (pageNum: number, canvas: HTMLCanvasElement) => Promise<void>;

      if (native) {
        pageCount = native.sizes.length;
        getRatio = (pageNum) => {
          const s = native.sizes[pageNum - 1];
          return s && s.height > 0 ? s.width / s.height : fallbackRatio;
        };
        drawPage = async (pageNum, canvas) => {
          const s = native.sizes[pageNum - 1];
          if (!s) return;
          const pixels = canvasPixels(PDF_WIDTH, (s.height * PDF_WIDTH) / s.width);
          const bitmap = await native.draw(pageNum, pixels.width);
          if (cancelled || !bitmap) {
            bitmap?.close();
            return;
          }
          if (!canvas.isConnected) {
            bitmap.close();
            return;
          }
          canvas.width = pixels.width;
          canvas.height = pixels.height;
          paintBitmap(canvas, bitmap);
        };
      } else {
        const { lib } = await loadPdfjs();
        if (cancelled) return;
        const task = openPdf(lib, { url: current.url });
        destroyPdf = async () => {
          try {
            await task.destroy();
          } catch {
            // Already destroyed.
          }
        };
        const doc = await task.promise;
        if (cancelled) {
          await destroyPdf();
          destroyPdf = null;
          return;
        }
        pageCount = doc.numPages;
        const initialPageNum = Math.min(Math.max(1, current.page), pageCount);
        const firstPage = await doc.getPage(initialPageNum);
        if (cancelled) return;
        const firstVp = firstPage.getViewport({ scale: 1 });
        fallbackRatio = firstVp.height > 0 ? firstVp.width / firstVp.height : fallbackRatio;
        firstPage.cleanup();
        getRatio = () => fallbackRatio;
        drawPage = async (pageNum, canvas) => {
          const page = await doc.getPage(pageNum);
          try {
            if (cancelled || !canvas.isConnected) return;
            const natural = page.getViewport({ scale: 1 });
            const pixels = canvasPixels(PDF_WIDTH, (natural.height * PDF_WIDTH) / natural.width);
            canvas.width = pixels.width;
            canvas.height = pixels.height;
            const viewport = page.getViewport({ scale: pixels.width / natural.width });
            await page.render({ canvas, viewport }).promise;
          } finally {
            page.cleanup();
          }
        };
      }

      if (cancelled || pageCount === 0) return;
      wrap.replaceChildren();
      const slots: HTMLDivElement[] = [];
      for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
        const slot = document.createElement("div");
        slot.className = "pdf-page";
        slot.dataset.page = String(pageNum);
        slot.style.aspectRatio = String(getRatio(pageNum));
        wrap.append(slot);
        slots.push(slot);
      }

      const targetIndex = Math.min(Math.max(1, current.page), pageCount) - 1;
      if (targetIndex > 0) {
        slots[targetIndex].scrollIntoView({ block: "start" });
      }

      const rendering = new Set<number>();
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const slot = entry.target as HTMLDivElement;
            const pageNum = Number(slot.dataset.page);
            if (!entry.isIntersecting) {
              const existing = slot.firstElementChild as HTMLCanvasElement | null;
              if (existing && !rendering.has(pageNum)) {
                existing.width = existing.height = 0;
                existing.remove();
              }
              continue;
            }
            if (slot.firstElementChild || rendering.has(pageNum)) continue;
            rendering.add(pageNum);
            const canvas = document.createElement("canvas");
            slot.append(canvas);
            void drawPage(pageNum, canvas)
              .catch(() => {})
              .finally(() => {
                rendering.delete(pageNum);
                if (cancelled || (canvas.width === 0 && canvas.height === 0)) {
                  canvas.remove();
                }
              });
          }
        },
        { root: scrollRoot, rootMargin: "600px 0px" },
      );
      for (const slot of slots) observer.observe(slot);
    }).catch(() => {});

    return () => {
      cancelled = true;
      observer?.disconnect();
      for (const canvas of wrap.querySelectorAll("canvas")) {
        canvas.width = canvas.height = 0;
      }
      wrap.replaceChildren();
      if (destroyPdf) void destroyPdf();
    };
  });
</script>

<div class="pdf-wrap" bind:this={pages}></div>

<style>
  .pdf-wrap {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pdf-wrap :global(.pdf-page) {
    width: 100%;
    border-radius: var(--radius-sm);
    background: #fff;
    overflow: hidden;
  }
  .pdf-wrap :global(canvas) {
    display: block;
    width: 100%;
    height: auto;
  }
</style>
