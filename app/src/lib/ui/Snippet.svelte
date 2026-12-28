<script lang="ts">
  // A search snippet with its matches highlighted and its formulas drawn.
  import { type SnippetRun, snippetRuns } from "@orchid/shared/snippet";
  import MathTex from "../primitives/MathTex.svelte";
  import Marked from "./Marked.svelte";
  let { text, runs }: { text?: string; runs?: SnippetRun[] } = $props();
  const shown = $derived(runs ?? snippetRuns(text ?? "").runs);
</script>

<span class="snippet">{#each shown as run, i (i)}{#if run.math}<span class="tex" class:hit={run.hit}><MathTex tex={run.text} /></span>{:else}<Marked parts={[run]} />{/if}{/each}</span>

<style>
  .snippet {
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* Drawn maths runs larger than the words beside it. */
  .snippet :global(.math) {
    font-size: 0.82em;
  }
  /* As a matched word (Marked.svelte). */
  .hit {
    background: var(--mark);
    border-radius: 2px;
  }
</style>
