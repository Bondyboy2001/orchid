<script lang="ts">
  // A Mermaid diagram in a reply, drawn as the editor draws it; its links
  // open as a reply's do. One Mermaid can't parse shows as its code, with
  // what is wrong with it.
  import { diagramError, diagramLink, renderDiagram } from "../diagram/render";
  import CodeBlock from "./CodeBlock.svelte";

  let { source, onlink }: { source: string; onlink: (href: string) => void } = $props();
  let el = $state<HTMLElement>();
  /** The source that couldn't be drawn. */
  let failed = $state<string | null>(null);

  $effect(() => {
    const drawing = source;
    if (el) renderDiagram(drawing, el, () => (failed = drawing));
  });
</script>

{#if failed === source}
  <CodeBlock code={source} lang="mermaid" error={diagramError(source) ?? "Error"} />
{:else}
  <!-- The diagram's links take the keyboard themselves; this only catches their clicks. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="diagram" bind:this={el} onclick={(e) => diagramLink(e, onlink)}></div>
{/if}

<style>
  .diagram {
    margin: 0.2em 0 0.75em;
    padding: 0.5em 0;
    overflow-x: auto;
  }
</style>
