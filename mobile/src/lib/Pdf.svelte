<script lang="ts">
  // A PDF's pages, drawn by pdf.js at the screen's resolution and the
  // width of the phone. pdf.js loads only when a PDF is first shown.
  import { onDestroy } from "svelte";

  let { data }: { data: Uint8Array | string } = $props();
  let pages: HTMLDivElement;
  let error = $state("");
  let destroyed = false;
  let current: { destroy(): Promise<void> } | undefined;

  async function draw(src: Uint8Array | string) {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    const task = typeof src === "string" ? pdfjs.getDocument({ url: src }) : pdfjs.getDocument({ data: src.slice() });
    const doc = await task.promise;
    if (destroyed) return void task.destroy();
    const old = current;
    current = task;
    const width = pages.clientWidth || window.innerWidth;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    const frag = document.createDocumentFragment();
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const unscaled = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: (width / unscaled.width) * ratio });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${width}px`;
      canvas.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
      await page.render({ canvas, viewport }).promise;
      frag.append(canvas);
      if (destroyed) return;
    }
    // Swapped in whole, so a recompile doesn't flash an empty preview.
    pages.replaceChildren(frag);
    void old?.destroy();
  }

  $effect(() => {
    error = "";
    draw(data).catch((e) => (error = String(e?.message ?? e)));
  });

  onDestroy(() => {
    destroyed = true;
    void current?.destroy();
  });
</script>

{#if error}<p class="error">{error}</p>{/if}
<div class="pages" bind:this={pages}></div>

<style>
  .pages {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 0 40px;
  }
  .pages :global(canvas) {
    display: block;
    background: white;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.18);
  }
  .error {
    color: var(--danger);
    padding: 0 var(--gutter);
  }
</style>
