<script lang="ts">
  // A video or picture a run rendered (a manim scene): videos play muted on a
  // loop, in the app's player.
  import MediaPlayer from "./MediaPlayer.svelte";

  let { src, mime, alt }: { src: string; mime: string; alt: string } = $props();
</script>

{#if mime.startsWith("video/")}
  <MediaPlayer {src} {alt} />
{:else}
  <img {src} {alt} />
{/if}
