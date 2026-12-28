<script lang="ts">
  // "Show broken links" (command palette): every link and embed whose target
  // doesn't exist, by note. Picking one opens its note at the link's line
  // (⌘ in a new tab).
  import type { Orchid } from "../app.svelte";
  import type { DeadLink } from "../ipc";
  import { primaryKey } from "../platform";
  import { MatchList, matchParts } from "../state/palette.svelte";
  import Marked from "./Marked.svelte";
  import PathIcon from "./PathIcon.svelte";
  import PickerDialog from "./PickerDialog.svelte";

  let { app, links }: { app: Orchid; links: DeadLink[] } = $props();
  const list = new MatchList(() => links, (d) => `${app.vault.label(d.path)} ${d.target}`);

  function open(link: DeadLink, newTab: boolean) {
    app.closeOverlay();
    app.open(link.path, { newTab, line: link.line });
  }
</script>

<PickerDialog
  {list}
  key={(link, i) => `${link.path}:${link.line}:${link.target}:${i}`}
  label="Broken links"
  searchLabel="Filter broken links"
  placeholder="Broken links…"
  emptyText="No matching links"
  onchoose={(link, e) => open(link, primaryKey(e))}
  onclose={() => app.closeOverlay()}
>
  {#snippet row(link)}
    <span class="name"><PathIcon {app} path={link.path} /><span class="text"><Marked parts={matchParts(list.query, app.vault.label(link.path))} /></span></span>
    <span class="target"><Marked parts={matchParts(list.query, link.target)} /></span>
  {/snippet}
</PickerDialog>

<style>
  .name {
    flex-shrink: 0;
    max-width: 55%;
    display: flex;
    align-items: center;
    gap: var(--gap);
  }
  .text,
  .target {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .target {
    flex: 1 1 0;
    text-align: right;
    font-weight: var(--text-weight);
  }
</style>
