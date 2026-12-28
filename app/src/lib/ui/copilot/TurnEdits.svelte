<script lang="ts">
  // Under a reply that changed files: a card naming each, opening to what
  // changed in it (a shell command's writes too), with Undo for one file or
  // for all. The newest reply's card shows its files; an older one is one line.
  import type { Orchid } from "../../app.svelte";
  import { type FileDiff, fileDiff } from "../../agent/transcript";
  import type { Copilot } from "../../state/copilot.svelte";
  import Icon from "../Icon.svelte";
  import PathIcon from "../PathIcon.svelte";
  import DiffView from "./DiffView.svelte";

  let { app, copilot, userId, count, paths, latest = false }: {
    app: Orchid; copilot: Copilot; userId: number; count: number;
    /** The files, where a checkpoint has them (each then undone alone). */
    paths?: string[];
    latest?: boolean;
  } = $props();

  /** More files than this start folded, each read only once it's opened. */
  const MANY = 8;
  const few = $derived(count <= MANY);
  /** Opened or folded by hand; until then the newest shows its files. */
  let unfolded = $state<boolean | null>(null);
  const open = $derived(unfolded ?? (latest && few));
  let selected = $state<string | undefined>();

  type Change = FileDiff & { gone: boolean };
  async function review(path?: string): Promise<Change[]> {
    const files = await copilot.turnDiff(userId, path);
    return files.map(({ path, before, after }) => ({
      ...(before === null && after === null ? { path, hunks: [], added: 0, removed: 0 } : fileDiff(path, before ?? "", after ?? "")),
      gone: before !== null && after === null,
    }));
  }

  /** What changed in a card of few files, read once it shows. */
  const changes = $derived.by((): Promise<Change[]> | null => {
    void paths?.length;
    return open && few ? review() : null;
  });

  const toggle = (path: string) => (selected = selected === path ? undefined : path);
</script>

{#snippet row(path: string, change?: Change)}
  <div class="file-row">
    <button class="file" aria-expanded={selected === path} onclick={() => toggle(path)}>
      <span class="chevron" class:open={selected === path}><Icon name="chevron-right" /></span>
      <PathIcon {app} {path} />
      <span class="path">{few ? app.vault.name(path) || path : path}</span>
      {#if change && (change.added || change.removed)}
        <span class="stats"><span class="add">+{change.added}</span> <span class="del">−{change.removed}</span></span>
      {/if}
    </button>
    {#if !change?.gone}
      <button class="icon-button" aria-label="Open {path}" onclick={() => app.open(path)}><Icon name="arrow-right" /></button>
    {/if}
    {#if paths}
      <button class="icon-button" aria-label="Undo {path}" disabled={copilot.working} onclick={() => void copilot.undoFile(userId, path)}><Icon name="undo-2" /></button>
    {/if}
  </div>
{/snippet}
{#snippet diff(change: Change)}
  {#if change.hunks.length}<div class="change"><DiffView diff={change} /></div>{:else}<div class="status">Nothing to show line by line</div>{/if}
{/snippet}

<div class="turn-edits">
  <div class="head">
    <button class="show" aria-expanded={open} onclick={() => { unfolded = !open; selected = undefined; }}>
      <span class="chevron" class:open><Icon name="chevron-right" /></span>
      {count === 1 ? "1 file changed" : `${count} files changed`}
    </button>
    <button class="undo" disabled={copilot.working} onclick={() => void copilot.undoTurn(userId)}><Icon name="undo-2" />Undo all</button>
  </div>
  {#if open}
    {#if !few && paths}
      {#each paths as path (path)}
        {@render row(path)}
        {#if selected === path}
          {#await review(path)}
            <div class="status">Loading changes…</div>
          {:then changes}
            {#each changes as change (change.path)}{@render diff(change)}{:else}<div class="status">Changes unavailable</div>{/each}
          {:catch}
            <div class="status">Couldn’t load changes</div>
          {/await}
        {/if}
      {/each}
    {:else}
      {#await changes ?? review()}
        {#each paths ?? [] as path (path)}{@render row(path)}{:else}<div class="status">Loading changes…</div>{/each}
      {:then changes}
        {#each changes as change (change.path)}
          {@render row(change.path, change)}
          {#if selected === change.path}{@render diff(change)}{/if}
        {:else}
          <div class="status">Changes unavailable</div>
        {/each}
      {:catch}
        <div class="status">Couldn’t load changes</div>
      {/await}
    {/if}
  {/if}
</div>

<style>
  .turn-edits {
    margin-top: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
    font-family: var(--font-ui);
    font-size: calc(13px * var(--ui-scale));
    line-height: 1.4;
    user-select: none;
    -webkit-user-select: none;
  }
  .head,
  .file-row {
    display: flex;
    align-items: center;
    padding: 2px 4px;
  }
  .head {
    background: var(--soft);
  }
  .file-row {
    border-top: 1px solid var(--border);
  }
  .show, .undo, .file {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: calc(28px * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    cursor: pointer;
  }
  :is(.show, .undo, .file):hover:enabled {
    color: var(--accent);
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .show,
  .file {
    flex: 1;
    min-width: 0;
    text-align: left;
  }
  .show {
    font-weight: 600;
  }
  .undo {
    flex-shrink: 0;
  }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status {
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    color: var(--fg-muted);
  }
  .chevron {
    display: flex;
    color: var(--fg-faint);
    transition: transform 0.15s;
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  .change {
    max-height: 320px;
    overflow: auto;
    scrollbar-width: thin;
    font-size: calc(11.5px * var(--ui-scale));
    user-select: text;
    -webkit-user-select: text;
  }
  .stats {
    flex-shrink: 0;
    font-family: var(--font-mono);
    font-size: calc(12px * var(--ui-scale));
    white-space: nowrap;
  }
  .add {
    color: var(--success);
  }
  .del {
    color: var(--danger);
  }
</style>
