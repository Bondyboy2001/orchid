<script lang="ts">
  // The videos or pictures a ```manim block of a note rendered, one after another.
  import type { Shown } from "../manim/types";
  import RenderedMedia from "./RenderedMedia.svelte";

  let { scenes }: { scenes: Shown[] } = $props();
</script>

{#each scenes as { src, mime }, i (i)}
  <RenderedMedia {src} {mime} alt="Scene" />
{/each}
