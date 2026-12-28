<script lang="ts">
  // An HTML or SVG file's page, as saved, filling the box it's put in. It's
  // drawn again when `version` changes, when the page or a file in its folder
  // (a stylesheet, a model) changes on disk, and on `draw`. The next drawing
  // loads behind the one shown and takes its place once loaded, so it never
  // flashes. Sandboxed without same-origin or modals (pointer lock for
  // mouse-look scenes): the page can't reach Orchid, read the vault, or pop up
  // a dialog.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { pageChanged, reportFrom } from "../pageErrors";

  let {
    app,
    path,
    title,
    version,
    settle = 0,
    keepsPlace = false,
    style,
    loading = $bindable(false),
    onloaded,
    onerror,
  }: {
    app: Orchid;
    path: string;
    title: string;
    /** Nothing is drawn while it's null. */
    version: string | number | null;
    /** How long changes on disk have to pause before it's drawn again, in ms. */
    settle?: number;
    /** Scroll each drawing to where the last one was (`pagePlace.js`). */
    keepsPlace?: boolean;
    /** For the box around the frames: to scale them. */
    style?: string;
    loading?: boolean;
    onloaded?: () => void;
    /** The page shown reported an error. */
    onerror?: (message: string) => void;
  } = $props();

  /** The drawing shown, then at most one loading to take its place. */
  let frames = $state<{ id: number; src: string; name: string; shown: boolean }[]>([]);
  let drawn = 0;
  /** Another drawing was asked for while one loaded: drawn once it's in. */
  let again = false;
  /** Where the shown page is scrolled, as it last said. */
  let place: [number, number] = [0, 0];
  let settling = 0;
  let host: HTMLElement;

  export function draw() {
    if (frames.some((f) => !f.shown)) {
      again = true;
      return;
    }
    loading = true;
    const name = place[0] || place[1] ? `orchid-place:${place[0]},${place[1]}` : "";
    app.pageErrors.clear(path);
    frames.push({ id: ++drawn, src: app.backend.pageUrl(path), name, shown: !frames.length });
  }

  function loaded(id: number) {
    const at = frames.findIndex((f) => f.id === id);
    if (at < 0) return;
    frames = frames.slice(at).map((f, i) => (i === 0 ? { ...f, shown: true } : f));
    loading = false;
    onloaded?.();
    if (again) {
      again = false;
      draw();
    }
  }

  $effect(() => {
    if (version === null) return;
    clearTimeout(settling);
    untrack(draw);
  });

  let seen = untrack(() => app.changedFiles.seq);
  $effect(() => {
    const { paths, seq } = app.changedFiles;
    if (seq === seen) return;
    seen = seq;
    // Not any change in the vault, which would reset a 3D scene at each PDF
    // highlight.
    if (!pageChanged(paths, path)) return;
    clearTimeout(settling);
    const redraw = () => frames.length && draw();
    if (settle) settling = window.setTimeout(redraw, settle);
    else untrack(redraw);
  });
  $effect(() => () => clearTimeout(settling));

  function heard(e: MessageEvent) {
    const error = reportFrom(app.pageErrors, path, e, host);
    if (e.source !== host.querySelector<HTMLIFrameElement>("iframe.page")?.contentWindow) return;
    if (error !== null) {
      if (error) onerror?.(error);
      return;
    }
    const at = (e.data as { orchidPlace?: unknown } | null)?.orchidPlace;
    if (!keepsPlace || !Array.isArray(at) || at.length !== 2) return;
    const [x, y] = at.map(Number);
    if (Number.isFinite(x) && Number.isFinite(y)) place = [Math.max(0, x), Math.max(0, y)];
  }
</script>

<svelte:window onmessage={heard} />

<div class="frames" {style} bind:this={host}>
  {#each frames as frame (frame.id)}
    <iframe
      class={frame.shown ? "page" : "next"}
      sandbox="allow-scripts allow-forms allow-pointer-lock"
      name={frame.name}
      src={frame.src}
      {title}
      onload={() => loaded(frame.id)}
    ></iframe>
  {/each}
</div>

<style>
  .frames {
    position: relative;
    height: 100%;
    transform-origin: 0 0;
  }
  iframe {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    display: block;
    border: 0;
    background: var(--page-canvas);
  }
  .next {
    visibility: hidden;
  }
</style>
