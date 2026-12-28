<script lang="ts">
  // An HTML or SVG file's page beside its editor, as saved.
  // A page drawn for paper (an A4 CV is 794 px wide) is scaled down to fit a
  // narrower side, as Typst's pages are; a wider side shows it as it is.
  import type { Orchid } from "../app.svelte";
  import { displayName } from "../paths";
  import PageFrames from "./PageFrames.svelte";

  let { app, path, saved }: { app: Orchid; path: string; saved: string } = $props();

  /** The width a page is drawn at before scaling: A4 at 96 px an inch, and a
   *  scrollbar. */
  const PAGE = 820;
  let width = $state(0);
  let height = $state(0);
  const scale = $derived(width > 0 && width < PAGE ? width / PAGE : 1);
</script>

<div class="host" bind:clientWidth={width} bind:clientHeight={height}>
  <!-- Drawn once the file is read (its hash is known), and at each save.
       Scaled around the frames, not on them: Orchid's WebKit draws nothing
       for a scaled frame from another site (`page://`). -->
  <PageFrames
    {app}
    {path}
    title="Preview of {displayName(path)}"
    version={saved || null}
    keepsPlace
    style="width: {width / scale}px; height: {height / scale}px; transform: scale({scale})"
  />
</div>

<style>
  .host {
    position: relative;
    height: 100%;
    overflow: hidden;
    background: var(--page-canvas);
  }
</style>
