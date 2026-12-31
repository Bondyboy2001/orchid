<script lang="ts">
  // Over the file tree: quick-create buttons and fold/unfold.
  import type { Orchid } from "../app.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: Orchid } = $props();
</script>

<div class="toolbar" data-pills>
  <button class="icon-button" data-hue="note" aria-label="New note" onclick={() => app.runCommand("new-note")}><Icon name="new-note" /></button>
  <button class="icon-button" data-hue="notebook" aria-label="New notebook" onclick={() => app.runCommand("new-notebook")}><Icon name="notebook" /></button>
  <button class="icon-button" data-hue="code" aria-label="New source file" onclick={() => app.runCommand("new-source-file")}><Icon name="code" /></button>
  <button class="icon-button" aria-label="Open web viewer" onclick={() => app.runCommand("open-web-viewer")}><Icon name="globe" /></button>
  <button class="icon-button" aria-label="New folder" onclick={() => app.runCommand("new-folder")}><Icon name="new-folder" /></button>
  {#if app.vault.anyExpanded}
    <button class="icon-button" aria-label="Collapse all folders" onclick={() => app.vault.collapseAll()}><Icon name="collapse-all" /></button>
  {:else}
    <button class="icon-button" aria-label="Expand all folders" onclick={() => app.vault.expandAll()}><Icon name="expand-all" /></button>
  {/if}
</div>

<style>
  .toolbar {
    display: flex;
    justify-content: center;
    gap: 2px;
    padding: 6px 8px 4px;
    flex-shrink: 0;
  }
</style>
