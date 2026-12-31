<script lang="ts">
  // One thing the agent did (read a file, edited one, ran a command): a
  // compact row, opening to show its diff or output.
  import { blockText, type ToolItem, toolShown } from "../../agent/transcript";
  import type { Orchid } from "../../app.svelte";
  import Icon, { type IconName } from "../Icon.svelte";
  import PathIcon from "../PathIcon.svelte";
  import DiffView from "./DiffView.svelte";

  let { app, tool, source, opens, onopen }: { app: Orchid; tool: ToolItem; source: (path: string) => string; opens: (rel: string) => boolean; onopen?: (path: string) => void } = $props();
  let open = $state(false);

  const ICONS: Record<string, IconName> = {
    read: "file-text",
    edit: "pencil",
    delete: "trash",
    move: "arrow-right-left",
    search: "search",
    execute: "terminal",
    think: "sparkles",
    fetch: "globe",
    switch_mode: "settings",
    other: "wrench",
  };

  const diffs = $derived(tool.diffs);
  const output = $derived(
    tool.content
      .flatMap((c) => (c.type === "content" ? [blockText(c.content)] : []))
      .join("\n")
      .trim(),
  );
  const files = $derived([...new Set(tool.locations.map(source))].map((path) => ({ path, opens: opens(path) })));
  const stats = $derived(diffs.reduce((s, d) => ({ added: s.added + d.added, removed: s.removed + d.removed }), { added: 0, removed: 0 }));
  const shown = $derived(toolShown(tool));
  const title = $derived(tool.command ?? shown.title);
  const openable = $derived(diffs.length > 0 || output.length > 0);
  const running = $derived(tool.status === "pending" || tool.status === "in_progress");
</script>

<div class="tool" class:failed={tool.status === "failed"}>
  <div class="row">
    <button class="summary" disabled={!openable} aria-expanded={openable ? open : undefined} onclick={() => (open = !open)}>
      <span class="kind"><Icon name={ICONS[shown.kind] ?? "wrench"} /></span>
      <span class="title" class:mono={tool.command !== null}>{title}</span>
    </button>
    <span class="meta">
      {#snippet chip(path: string)}<PathIcon {app} {path} /><span>{app.vault.name(path) || path}</span>{/snippet}
      {#each files as { path, opens } (path)}
        <!-- A folder (or a file outside the vault) is named, not a link. -->
        {#if opens}
          <button class="file" onclick={() => (onopen ? onopen(path) : app.open(path))}>{@render chip(path)}</button>
        {:else}
          <span class="file">{@render chip(path)}</span>
        {/if}
      {/each}
      {#if stats.added || stats.removed}
        <span class="stats"><span class="add">+{stats.added}</span> <span class="del">−{stats.removed}</span></span>
      {/if}
      <span class="status" aria-label={tool.status}>
        {#if running}<span class="spinner"></span>{:else if tool.status === "failed"}<Icon name="x" />{:else}<Icon name="check" />{/if}
      </span>
      {#if openable}
        <button class="chevron" class:open tabindex="-1" aria-hidden="true" onclick={() => (open = !open)}><Icon name="chevron-right" /></button>
      {/if}
    </span>
  </div>
  {#if open}
    <div class="detail">
      {#each diffs as d (d.path)}
        <DiffView diff={d} />
      {/each}
      {#if output && !diffs.length}<pre class="output">{output}</pre>{/if}
    </div>
  {/if}
</div>

<style>
  .tool {
    /* Its icon in line with the thoughts' (.thought-row). */
    margin-left: -8px;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 6px 0 0;
    border-radius: var(--radius-md);
    min-width: 0;
  }
  .summary:not(:disabled):hover {
    color: var(--accent);
  }
  .summary {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 0 4px 8px;
    border: 0;
    background: none;
    text-align: left;
    cursor: pointer;
    color: var(--fg);
    font: inherit;
  }
  .summary:disabled {
    cursor: default;
  }
  .kind {
    display: flex;
    width: var(--icon-size);
    justify-content: center;
    color: var(--fg-faint);
  }
  .summary:not(:disabled):hover .kind {
    color: var(--fg-muted);
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .mono {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: calc(var(--type-sm) * var(--ui-scale));
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 1;
    min-width: 0;
  }
  .stats {
    font-family: var(--font-mono);
    font-size: calc(var(--type-xs) * var(--ui-scale));
    white-space: nowrap;
  }
  .add {
    color: var(--success);
  }
  .del {
    color: var(--danger);
  }
  .file {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    max-width: 150px;
    color: var(--fg-muted);
    font-size: calc(var(--type-xs) * var(--ui-scale));
    line-height: 16px;
  }
  .file span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  button.file {
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
  }
  button.file:hover {
    color: var(--accent);
  }
  .status {
    display: flex;
    width: var(--icon-size);
    justify-content: center;
    flex-shrink: 0;
    color: var(--success);
  }
  .failed .status,
  .failed .title {
    color: var(--danger);
  }
  .chevron {
    display: flex;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fg-faint);
    cursor: pointer;
    transition: transform 0.15s;
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  .detail {
    margin: 2px 0 6px 32px;
    border-radius: var(--radius-lg);
    background: var(--soft);
    max-height: 320px;
    overflow: auto;
    scrollbar-width: thin;
  }
  .output {
    margin: 0;
    padding: 8px 12px;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--fg);
  }
</style>
