<script lang="ts">
  import { otherKey, primaryKey } from "../platform";
  // A sidebar list of files (Recent, Linked from), one row each with its icon;
  // the one showing now is marked. A row opens its file (⌘ in a new tab).
  import type { Orchid } from "../app.svelte";
  import { fileHue } from "../icons/fileIcons";
  import PathIcon from "./PathIcon.svelte";

  let { app, paths, label }: { app: Orchid; paths: readonly string[]; label: string } = $props();
  const active = $derived(app.workspace.activePath);
  const rows = $derived(paths.map((path) => ({ path, label: app.vault.label(path) })));
  let list: HTMLUListElement;

  function openRow(at: number, newTab: boolean) {
    const row = rows[at];
    if (row) app.open(row.path, { newTab });
  }

  const rowButton = (at: number) => list.children[at]?.firstElementChild as HTMLButtonElement | undefined;

  function rowKey(e: KeyboardEvent, at: number) {
    if (e.isComposing || otherKey(e) || e.altKey || (primaryKey(e) && e.key !== "Enter")) return;
    if (e.key === "ArrowDown") rowButton(at + 1)?.focus();
    else if (e.key === "ArrowUp") rowButton(at - 1)?.focus();
    else if (e.key === "Enter") openRow(at, primaryKey(e));
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<section class="files" aria-label={label}>
  <ul bind:this={list}>
    {#each rows as row, at (row.path)}
      <li>
        <button class:active={row.path === active} data-hue={fileHue(row.path)} onclick={(e) => openRow(at, primaryKey(e))} onkeydown={(e) => rowKey(e, at)}>
          <PathIcon {app} path={row.path} />
          <span class="name">{row.label}</span>
        </button>
      </li>
    {/each}
  </ul>
</section>

<style>
  .files {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: var(--list-pad);
    overflow-y: auto;
  }
  li button {
    display: flex;
    align-items: center;
    gap: var(--gap);
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    text-align: left;
    padding: 0 var(--row-pad);
    white-space: nowrap;
    cursor: pointer;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  li button:hover {
    color: var(--accent);
  }
  li button.active {
    background: var(--accent-soft);
    color: var(--on-soft);
    font-weight: 600;
  }
  /* The row the keyboard is on. */
  li button:focus-visible {
    background: var(--bg-hover);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
</style>
