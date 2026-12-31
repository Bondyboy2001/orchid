<script lang="ts">
  // Where the open file is, in its bar: its folders, each of which shows
  // itself in the file tree when pressed, then its name. Outside any folder
  // there is nothing to say: the tab has the name.
  import type { Orchid } from "../app.svelte";
  import { displayName } from "../paths";

  let { app, path }: { app: Orchid; path: string } = $props();
  const folders = $derived(path.split("/").slice(0, -1));
</script>

{#if folders.length}
<nav class="crumbs" aria-label="Location">
  {#each folders as folder, i (i)}
    <button onclick={() => app.showInFiles(folders.slice(0, i + 1).join("/"))}>{folder}</button>
    <span class="sep" aria-hidden="true">/</span>
  {/each}
  <span class="current" aria-current="page">{displayName(path)}</span>
</nav>
{/if}

<style>
  .crumbs {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    flex: 0 1 auto;
    padding-left: 4px;
    color: var(--fg-muted);
    font-size: calc(var(--type-md) * var(--ui-scale));
    white-space: nowrap;
    overflow: hidden;
  }
  /* The deepest folders and the name give way last. */
  button {
    flex: 0 1 auto;
    min-width: 2ch;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: inherit;
    font: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  button:hover {
    color: var(--fg);
  }
  .sep {
    flex: none;
    opacity: 0.7;
  }
  .current {
    flex: 0 1 auto;
    min-width: 4ch;
    padding: 2px 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--h1);
    font-weight: 600;
  }
</style>
