<script lang="ts">
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { CommandPalette, matchParts } from "../state/palette.svelte";
  import { labelKeys } from "../state/hotkeys.svelte";
  import Marked from "./Marked.svelte";
  import PickerDialog from "./PickerDialog.svelte";

  let { app }: { app: Orchid } = $props();
  // Snapshot on open so a cell finishing mid-search cannot reset the query.
  const palette = untrack(() => new CommandPalette(app.paletteCommands(), () => app.recentCommands.items));

  function run(id: string) {
    app.closeOverlay();
    app.recentCommands.visit(id);
    void app.runCommand(id);
  }
</script>

<PickerDialog
  list={palette}
  key={(cmd) => cmd.id}
  label="Command palette"
  searchLabel="Command"
  placeholder="Type a command…"
  emptyText="No matching commands"
  onchoose={(cmd) => run(cmd.id)}
  onclose={() => app.closeOverlay()}
>
  {#snippet row(cmd)}
    <span class="title"><Marked parts={matchParts(palette.query, cmd.title)} /></span>
    {#if cmd.shortcut}
      <span class="keys" aria-label={cmd.shortcut}>{#each labelKeys(cmd.shortcut) as key, j (j)}<kbd class="key">{key}</kbd>{/each}</span>
    {/if}
  {/snippet}
</PickerDialog>

<style>
  .title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
