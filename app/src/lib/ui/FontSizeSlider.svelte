<script lang="ts">
  // The interface or text size slider, between a small and a large A, with
  // the size beside it: Settings' and the font size popup's. The size applies
  // as it moves, at most once a frame: each one lays out the whole window
  // again, and a drag crossing steps faster than that would otherwise hold
  // the thumb up.
  import Slider from "../primitives/Slider.svelte";
  import type { Orchid } from "../app.svelte";
  import { codeSizeFor, FONT_SIZES } from "../fonts/fonts";
  import { measureEditors } from "../editor/active";

  let {
    app,
    kind = "file",
    labelledby,
    input = $bindable(),
    ongrab,
  }: { app: Orchid; kind?: "interface" | "file"; labelledby: string; input?: HTMLInputElement; ongrab?: () => void } = $props();

  const { min, max } = $derived(FONT_SIZES[kind]);

  let dragging = false;
  let shown = $state<number | null>(null);
  let pending: number | null = null;
  let frame = 0;
  let targets: HTMLElement[] = [];

  /** Apply scoped text/code CSS vars only to content panes, Copilot and the
   *  Settings preview during a drag so UI chrome (sidebar, tabs, modals) isn't
   *  invalidated on every step. */
  function paintScoped(size: number) {
    const code = codeSizeFor(size);
    const textScale = String(size / FONT_SIZES.file.default);
    const textSize = `${size}px`;
    const codeSize = `${code}px`;
    const codeScale = String(code / FONT_SIZES.code.default);
    for (const el of targets) {
      el.style.setProperty("--text-scale", textScale);
      el.style.setProperty("--text-size", textSize);
      el.style.setProperty("--code-size", codeSize);
      el.style.setProperty("--code-scale", codeScale);
    }
  }

  function clearScoped() {
    for (const el of targets) {
      el.style.removeProperty("--text-scale");
      el.style.removeProperty("--text-size");
      el.style.removeProperty("--code-size");
      el.style.removeProperty("--code-scale");
    }
    targets = [];
  }

  function grab() {
    dragging = true;
    document.documentElement.classList.add("sizing-font");
    targets = [...document.querySelectorAll<HTMLElement>("[data-pane-drop], [data-copilot], .sample-page")];
    ongrab?.();
  }

  function apply(size: number) {
    shown = size;
    if (!dragging) {
      app.setFontSize(size);
      shown = null;
      return;
    }
    pending = size;
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      if (pending !== null) paintScoped(pending);
      pending = null;
    });
  }

  function release() {
    if (!dragging) return;
    cancelAnimationFrame(frame);
    frame = 0;
    dragging = false;
    const final = pending ?? shown ?? app.fontSizes.file;
    pending = null;
    shown = null;
    clearScoped();
    document.documentElement.classList.remove("sizing-font");
    app.setFontSize(final);
    measureEditors();
  }

  $effect(() => () => {
    if (dragging) release();
    else cancelAnimationFrame(frame);
  });
</script>

<div class="size">
  <span class="a small" aria-hidden="true">A</span>
  <span class="track">
    {#if kind === "interface"}
      <Slider {min} {max} value={app.fontSizes.interface} {labelledby} {ongrab} onchange={(size) => app.setInterfaceFontSize(size)} />
    {:else}
      <Slider bind:input {min} {max} value={shown ?? app.fontSizes.file} {labelledby} ongrab={grab} onrelease={release} onchange={apply} />
    {/if}
  </span>
  <span class="a big" aria-hidden="true">A</span>
  <output>{shown ?? app.fontSizes[kind]}</output>
</div>

<style>
  .size {
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 100%;
    min-width: 0;
  }
  /* A small and a large A either side: smaller to the left, larger right. */
  .a {
    width: 14px;
    flex-shrink: 0;
    color: var(--fg-muted);
    font-family: var(--font-ui);
    line-height: 1;
    text-align: center;
  }
  .a.small {
    font-size: var(--type-xs);
  }
  .a.big {
    font-size: 17px;
  }
  .track {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    width: 13rem;
    max-width: 13rem;
  }
  /* Two digits wide, so the slider doesn't shift as the number changes. */
  output {
    width: 2ch;
    flex-shrink: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--fg);
  }
</style>
