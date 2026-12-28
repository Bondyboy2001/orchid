<script lang="ts">
  // A Typst or LaTeX file's pages beside its editor, compiled to a PDF as
  // it's typed and drawn (by PDFKit where the app can, else pdf.js) with a
  // text layer, so text can be selected and copied. Only pages that changed
  // are drawn again. While the text doesn't compile, the last pages stay and
  // its errors show above them; an error's line number goes to that line. A
  // pinch (or Ctrl-scroll) zooms the pages. A click in the text shows where
  // it is on the pages (`reveal`); a click on a page goes to the text it
  // shows (`onSpot`).
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { PageBox, SourcePlace, Typeset, TypesetError } from "../ipc/backend";
  import { errorMessage } from "../primitives/errorMessage";
  import { nativePages, pdfjsPages, placePage, releasePage, type PageDoc } from "../pdf/page";
  import { loadPdfjs, openPdf } from "../pdf/pdfjs";
  import { pinchZoom } from "../pdf/pinch";
  import type { Doc } from "../state/documents.svelte";
  import { compileDebounceMs, markBoxes, planPages, scrollTarget, wordAtPoint } from "./typesetSync";

  let {
    app,
    path,
    doc,
    onLine,
    onSpot,
  }: { app: Orchid; path: string; doc: Doc; onLine: (line: number) => void; onSpot: (spot: SourcePlace, word: string | null) => void } = $props();

  /** Pages are as wide as the pane, up to this (CSS px). */
  const MAX_WIDTH = 900;
  /** How far a pinch may zoom out and in, from the pane's width. */
  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 4;

  /** Draw up to this many pages in parallel. */
  const RENDER_LIMIT = 6;
  /** Pages kept drawn either side of those within a screen of view, while
   *  scrolling; none once it has settled. Each is up to 18 MB on Retina. */
  const EVICT_BUFFER = 2;
  const SETTLED_AFTER = 10_000;

  type Pdf = PageDoc;
  /** A page on screen, what it shows (its key), and whether it's drawn yet. */
  type Drawn = { key: string; el: HTMLElement; painted: boolean };

  let errors = $state.raw<TypesetError[]>([]);
  /** The pages on screen, in order, the width they're drawn at, and the PDF
   *  they're from. */
  let drawn = $state.raw<Drawn[]>([]);
  let width = 0;
  /** Zoom by pinching: pages are `zoom` times the pane's width. */
  let zoom = 1;
  let pdf: Pdf | null = null;
  /** The scroller, and the sheet in it that holds the pages (a pinch stretches it). */
  let pagesEl: HTMLDivElement;
  let sheetEl: HTMLDivElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastCompileMs = 0;
  let gone = false;
  /** The latest jump asked for: an older answer arriving after it is dropped. */
  let jump = 0;
  /** Watches the pages not drawn yet, to draw each as it nears the screen. */
  let offScreen: IntersectionObserver | undefined;
  let evictRaf = 0;
  let settled: ReturnType<typeof setTimeout> | undefined;

  async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }

  let paintingCount = 0;
  const paintWaiters: (() => void)[] = [];
  async function acquirePaintSlot() {
    if (paintingCount < RENDER_LIMIT) {
      paintingCount++;
      return;
    }
    await new Promise<void>((resolve) => paintWaiters.push(resolve));
    paintingCount++;
  }
  function releasePaintSlot() {
    paintingCount--;
    paintWaiters.shift()?.();
  }

  /** The width pages are drawn at, from the pane's. */
  function pageWidth() {
    const style = getComputedStyle(pagesEl);
    const inner = pagesEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return Math.max(100, Math.floor(Math.min(MAX_WIDTH, inner) * zoom));
  }

  /** Draw page `n` of `from` into `d`'s place. `eager` is true when `show()`
   *  pre-paints the incoming compile off-DOM before swapping `pdf` and the DOM
   *  (preventing a blank flash between compiles). */
  async function paint(from: Pdf, n: number, d: Drawn, eager = false) {
    if (d.painted) return;
    d.painted = true;
    await acquirePaintSlot();
    try {
      if (gone || (!eager && from !== pdf)) {
        d.painted = false;
        return;
      }
      await from.paint(n, d.el, { deferText: true });
      offScreen?.unobserve(d.el);
      if (!eager && from.attachText) {
        requestAnimationFrame(() => {
          if (!gone && from === pdf) void from.attachText?.(n, d.el);
        });
      }
    } catch (e) {
      // Not drawn after all (its PDF was replaced meanwhile): the next show draws it.
      d.painted = false;
      throw e;
    } finally {
      releasePaintSlot();
    }
  }

  let cachedGap = -1;
  let cachedPaddingTop = 0;

  /** Which of `pages` will be on screen, or within a screen of it. */
  function nearView(pages: Drawn[]) {
    if (cachedGap < 0) {
      cachedGap = parseFloat(getComputedStyle(sheetEl).rowGap) || 0;
      cachedPaddingTop = parseFloat(getComputedStyle(pagesEl).paddingTop) || 0;
    }
    const gap = cachedGap;
    const [from, to] = [pagesEl.scrollTop - pagesEl.clientHeight, pagesEl.scrollTop + 2 * pagesEl.clientHeight];
    let top = cachedPaddingTop;
    return pages.map((p) => {
      const height = parseFloat(p.el.style.height);
      const near = top < to && top + height > from;
      top += height + gap;
      return near;
    });
  }

  function evictFarPages(pages: Drawn[], buffer = EVICT_BUFFER) {
    const near = nearView(pages);
    let minNear = -1;
    let maxNear = -1;
    for (let i = 0; i < near.length; i++) {
      if (near[i]) {
        if (minNear < 0) minNear = i;
        maxNear = i;
      }
    }
    if (minNear < 0) return;
    const keepFrom = minNear - buffer;
    const keepTo = maxNear + buffer;
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      if (p.painted && (i < keepFrom || i > keepTo)) {
        releasePage(p.el);
        p.el.replaceChildren();
        p.painted = false;
        offScreen?.observe(p.el);
      }
    }
  }

  /** Not while text is selected: its page may be one of them. */
  function evictSettled() {
    if (!gone && drawn.length && window.getSelection()?.isCollapsed !== false) evictFarPages(drawn, 0);
  }

  function scheduleEvict() {
    clearTimeout(settled);
    settled = setTimeout(evictSettled, SETTLED_AFTER);
    if (evictRaf) return;
    evictRaf = requestAnimationFrame(() => {
      evictRaf = 0;
      if (!gone && drawn.length) evictFarPages(drawn);
    });
  }

  /** Show `next`'s pages (`keys`) at the pane's width. Those already on
   *  screen at it stay as they are, selection and all; the rest are drawn,
   *  those far off screen once scrolled near. No PDF: no pages. */
  async function show(next: Pdf | null, keys: string[]) {
    const at = pageWidth();
    const reuse = at === width;
    const plan = planPages(reuse ? drawn : [], keys);
    const missing: number[] = [];
    for (let i = 0; i < keys.length; i++) if (!plan.pages[i]) missing.push(i);
    let pages: Drawn[];
    let toPaint: number[] = [];
    try {
      const created = await mapLimit(missing, RENDER_LIMIT, async (i) => ({
        key: keys[i], el: placePage(await next!.size(i + 1), at), painted: false,
      }));
      let index = 0;
      pages = plan.pages.map((page) => page ?? created[index++]);
      const near = nearView(pages);
      toPaint = pages.map((p, i) => (!p.painted && near[i] ? i : -1)).filter((i) => i >= 0);
      await mapLimit(toPaint, RENDER_LIMIT, (i) => paint(next!, i + 1, pages[i], true));
    } catch (e) {
      if (next !== pdf) next?.destroy();
      throw e;
    }
    if (gone) {
      if (next !== pdf) next?.destroy();
      for (const p of pages) releasePage(p.el);
      return;
    }
    pages.forEach((p, i) => {
      drawnIndex.set(p.el, i);
      if (sheetEl.children[i] !== p.el) sheetEl.insertBefore(p.el, sheetEl.children[i] ?? null);
    });
    while (sheetEl.children.length > pages.length) sheetEl.lastElementChild!.remove();
    for (const d of reuse ? plan.unused : drawn) releasePage(d.el);
    drawn = pages;
    width = at;
    if (pdf !== next) pdf?.destroy();
    pdf = next;
    if (next?.attachText && toPaint.length) {
      const committed = next;
      const paintedIndices = toPaint;
      requestAnimationFrame(() => {
        if (gone || pdf !== committed) return;
        for (const i of paintedIndices) void committed.attachText?.(i + 1, pages[i].el);
      });
    }
    for (const p of pages) if (!p.painted) offScreen?.observe(p.el);
    evictFarPages(pages);
  }

  /** A compile under way; the pages of earlier ones being drawn. */
  let compiling = $state(false);
  let drawing = $state(false);
  const busy = $derived(compiling || drawing);
  type Pending = Typeset & { changed: boolean };
  /** The newest compile's outcome, till the pages being drawn are in. */
  let waiting: Pending | null = null;
  /** The newest compile's pages: the backend sends no PDF for these. */
  let have: string[] = [];
  /** The newest compile's PDF bytes, for Open in browser (on non-native hosts). */
  let latestPdf: Uint8Array | null = null;

  async function compile() {
    if (compiling) return; // it compiles again when done, the text having changed
    compiling = true;
    const revision = doc.revision;
    const prevHave = have;
    const needPdf = !app.backend.typesetPageSizes;
    if (needPdf) void loadPdfjs();
    const started = performance.now();
    let out: Typeset;
    try {
      out = await app.backend.typeset(path, doc.text(), have, needPdf);
    } catch (e) {
      out = { pages: null, pdf: null, errors: [{ message: errorMessage(e), line: null }] };
    } finally {
      lastCompileMs = performance.now() - started;
    }
    compiling = false;
    if (gone) return;
    const changed =
      !!out.pages &&
      out.pages.length > 0 &&
      (!!out.pdf || !pdf || out.pages.length !== prevHave.length || out.pages.some((k, i) => k !== prevHave[i]));
    if (out.pages) have = out.pages;
    if (out.pdf) latestPdf = out.pdf;
    else if (out.pages?.length === 0) latestPdf = null;
    app.typeset.report(path, revision, out.errors);
    // The next compile runs while these pages are drawn, not after.
    if (doc.revision !== revision) void compile();
    // Pages still to draw stay, with this one's errors, unless it has its own.
    waiting = waiting && !changed && out.pages?.length !== 0 ? { ...waiting, errors: out.errors } : { ...out, changed };
    if (!drawing) void draw();
  }

  /** Draw the pages shown again, if they'd be another width now. */
  function redraw() {
    if (pdf && pageWidth() !== width) return show(pdf, drawn.map((d) => d.key));
  }

  /** Draw the newest compile's pages, then those of any newer one in by then. */
  async function draw() {
    drawing = true;
    while (waiting && !gone) {
      const out = waiting;
      waiting = null;
      try {
        if (out.pages && out.changed) {
          // PDFKit draws the pages Rust kept where it can; else pdf.js reads the PDF.
          const next =
            (await nativePages(app.backend, out.pages)) ??
            (out.pdf ? pdfjsPages(await openPdf((await loadPdfjs()).lib, { data: out.pdf.slice(), disableFontFace: true }).promise) : null);
          if (next) {
            if (gone) next.destroy();
            else await show(next, out.pages);
          }
        } else if (out.pages?.length === 0 && pdf) await show(null, []);
        else await redraw();
        errors = out.errors;
      } catch (e) {
        errors = [{ message: errorMessage(e), line: null }];
      }
    }
    drawing = false;
  }

  // Start the first compile right away; coalesce rapid typing with a smooth
  // adaptive delay based on the last compile duration.
  $effect(() => {
    doc.revision;
    if (doc.status === "loading" || doc.status === "error") return;
    clearTimeout(timer);
    // Untracked: only the text starts a compile, not its own pages arriving.
    const delay = untrack(() => compileDebounceMs(lastCompileMs, drawn.length > 0));
    if (delay === 0) untrack(() => void compile());
    else timer = setTimeout(() => void compile(), delay);
  });

  const drawnIndex = new WeakMap<Element, number>();
  $effect(() => {
    offScreen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const i = drawnIndex.get(entry.target) ?? -1;
          if (entry.isIntersecting && i >= 0 && pdf && drawn[i] && !drawn[i].painted) void paint(pdf, i + 1, drawn[i]).catch(() => {});
        }
      },
      { root: pagesEl, rootMargin: "100% 0px" },
    );
    return () => offScreen?.disconnect();
  });

  // A pane of another width draws the pages again, once it's done changing.
  $effect(() => {
    let wait: ReturnType<typeof setTimeout> | undefined;
    const watch = new ResizeObserver(() => {
      cachedGap = -1;
      clearTimeout(wait);
      wait = setTimeout(() => {
        if (!busy) void redraw()?.catch(() => {});
      }, 150);
    });
    watch.observe(pagesEl);
    return () => {
      clearTimeout(wait);
      watch.disconnect();
    };
  });

  // Pinch on the trackpad zooms about the fingers, as in the PDF viewer
  // (pinch.ts): the pages are drawn again at the new size once they lift.
  $effect(() =>
    pinchZoom(pagesEl, sheetEl, {
      zoom: () => (pdf ? zoom : null),
      min: MIN_ZOOM,
      max: MAX_ZOOM,
      settle(to) {
        zoom = to;
        // A compile under way draws them at the new zoom itself.
        if (!busy) return redraw();
      },
      pages: () => drawn.map((d) => d.el),
    }),
  );

  /** The pages as last compiled, as raw PDF bytes (or empty marker when kept
   *  natively in Rust); null before the first compile. */
  export function pdfBytes() {
    return latestPdf ?? (drawn.length ? new Uint8Array(0) : null);
  }

  /** Scroll to where line `line` (1-based) or UTF-16 `offset` of the text
   *  shows on the pages, and mark it there for a moment. */
  export async function reveal(line: number, offset: number) {
    const mine = ++jump;
    const place = await app.backend.typesetPlace(path, line, offset).catch(() => null);
    const page = place && drawn[place.page - 1];
    if (gone || mine !== jump || !place || !page || !place.boxes.length) return;
    const scale = Number(page.el.dataset.scale);
    for (const old of sheetEl.querySelectorAll(".sync-mark")) old.remove();
    markBoxes(page.el, place.boxes, scale);
    const box = page.el.getBoundingClientRect();
    const view = pagesEl.getBoundingClientRect();
    const to = scrollTarget(
      { top: pagesEl.scrollTop, left: pagesEl.scrollLeft, width: pagesEl.clientWidth, height: pagesEl.clientHeight },
      place.boxes.map((b): PageBox => ({
        x: box.left - view.left + pagesEl.scrollLeft + b.x * scale,
        y: box.top - view.top + pagesEl.scrollTop + b.y * scale,
        width: b.width * scale,
        height: b.height * scale,
      })),
    );
    if (!to) return;
    const near = Math.abs(to.top - pagesEl.scrollTop) < pagesEl.clientHeight * 1.5;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    pagesEl.scrollTo({ ...to, behavior: near && !still ? "smooth" : "instant" });
  }

  /** A click on a page: the text it shows there. A drag or double-click
   *  that selects text on the page stays put. */
  async function toText(e: MouseEvent) {
    if (e.altKey || !(window.getSelection()?.isCollapsed ?? true)) return;
    const el = (e.target as Element).closest<HTMLElement>(".pdf-page");
    const page = drawn.findIndex((d) => d.el === el) + 1;
    if (!el || !page) return;
    const box = el.getBoundingClientRect();
    const scale = Number(el.dataset.scale);
    const word = wordAtPoint(e.clientX, e.clientY);
    const mine = ++jump;
    const spot = await app.backend.typesetSpot(path, page, (e.clientX - box.left) / scale, (e.clientY - box.top) / scale).catch(() => null);
    if (spot && !gone && mine === jump) onSpot(spot, word);
  }

  $effect(() => () => {
    gone = true;
    clearTimeout(timer);
    clearTimeout(settled);
    cancelAnimationFrame(evictRaf);
    for (const d of drawn) releasePage(d.el);
    drawn = [];
    pdf?.destroy();
    void app.backend.forgetTypeset(path).catch(() => {});
    app.typeset.forget(path);
  });
</script>

<section class="typeset-preview" aria-label="Preview">
  {#if errors.length}
    <ul class="errors" role="alert">
      {#each errors as error}
        <li>
          {#if error.line !== null}
            {@const line = error.line}
            <button class="line" onclick={() => onLine(line)}>Line {line}</button>
          {/if}
          <span class="message">{error.message}</span>
        </li>
      {/each}
    </ul>
  {/if}
  <div class="pages" bind:this={pagesEl} onclick={toText} onscroll={scheduleEvict} role="presentation"><div class="sheet" bind:this={sheetEl}></div></div>
  <!-- The first pages on their way. -->
  {#if busy && !drawn.length}
    <svg class="loading" viewBox="0 0 40 40" role="img" aria-label="Rendering">
      <circle class="track" cx="20" cy="20" r="16" />
      <circle class="arc" cx="20" cy="20" r="16" />
    </svg>
  {/if}
</section>

<style>
  .typeset-preview {
    position: relative;
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--page-canvas);
  }
  .errors {
    flex-shrink: 0;
    max-height: 40%;
    overflow: auto;
    margin: 0;
    padding: 8px 16px;
    list-style: none;
    background: var(--bg);
    font: var(--code-size)/1.55 var(--font-mono);
    font-variant-ligatures: none;
    color: var(--danger);
    user-select: text;
    -webkit-user-select: text;
  }
  .errors li {
    display: flex;
    gap: 10px;
    align-items: baseline;
  }
  .line {
    flex-shrink: 0;
    border: 0;
    padding: 0;
    background: none;
    font: inherit;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .line:hover {
    color: var(--fg);
    text-decoration: underline;
  }
  .message {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .pages {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  /* As wide as the widest page, and at least the pane. */
  .sheet {
    width: max-content;
    min-width: 100%;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--page-gap);
    /* Pages run edge to edge, bare: no gutter, no shadow. */
  }
  /* A ring in the accent, its arc drawing out and back as it turns. It
     fades in only when the pages are slow to come. */
  .loading {
    position: absolute;
    top: 50%;
    left: 50%;
    width: calc(48px * var(--ui-scale));
    height: calc(48px * var(--ui-scale));
    margin: calc(-24px * var(--ui-scale));
    animation:
      appear 0.2s 0.3s ease-out backwards,
      spin 1.4s linear infinite;
  }
  .loading circle {
    fill: none;
    stroke-width: 3;
  }
  .track {
    stroke: color-mix(in srgb, var(--fg-faint) 22%, transparent);
  }
  .arc {
    stroke: var(--accent);
    stroke-linecap: round;
    stroke-dasharray: 1 100;
    animation: draw 1.4s ease-in-out infinite;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  @keyframes draw {
    0% {
      stroke-dasharray: 1 100;
      stroke-dashoffset: 0;
    }
    50% {
      stroke-dasharray: 60 100;
      stroke-dashoffset: -15;
    }
    100% {
      stroke-dasharray: 60 100;
      stroke-dashoffset: -100;
    }
  }
  /* Centred by margins, so a page zoomed wider than the pane scrolls to
     both edges (centring by alignment would cut its left off). */
  .pages :global(.pdf-page) {
    flex-shrink: 0;
    margin-inline: auto;
    background: white;
  }
  /* Where a click in the text shows: the find highlight's colour laid on
     the type (multiplied, so it stays crisp), fading as the editor's flash does. */
  .pages :global(.sync-mark) {
    position: absolute;
    z-index: 1;
    pointer-events: none;
    border-radius: var(--radius-sm);
    background: var(--mark);
    mix-blend-mode: multiply;
    animation: sync-mark var(--sync-mark-ms) ease-out forwards;
  }
  @keyframes -global-sync-mark {
    0% {
      opacity: 0;
    }
    8%,
    60% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }
</style>
