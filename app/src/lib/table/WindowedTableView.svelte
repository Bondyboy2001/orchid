<script lang="ts">
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { TableMeta } from "../ipc";
  import { fileName } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import { CLIPBOARD_FAILED } from "../primitives/menu";
  import { trackTable } from "../state/tables";
  import TableGrid, { type TableEdits, type WindowedTable } from "./TableGrid.svelte";

  let {
    app,
    path,
    focused,
    trigger = 0,
    edits = null,
  }: {
    app: Orchid;
    path: string;
    focused: boolean;
    trigger?: number;
    edits?: TableEdits | null;
  } = $props();

  let grid = $state<ReturnType<typeof TableGrid> | null>(null);
  // Commands reach the table in the active pane, when two show one file.
  $effect(() => {
    if (!grid) return;
    const [at, handle, active] = [path, { find: grid.find, step: grid.step }, focused];
    return untrack(() => trackTable(at, handle, active));
  });

  let meta = $state.raw<TableMeta | null>(null);
  let version = $state(0);
  let failed = $state<string | null>(null);

  export function updateMeta(updated: TableMeta) {
    meta = updated;
    version++;
  }

  $effect(() => {
    const at = path;
    void trigger;
    let gone = false;
    void app.backend.tableOpen(at).then(
      (opened) => {
        if (gone) return;
        meta = opened;
        version++;
        failed = null;
      },
      (e) => {
        if (!gone) failed = errorMessage(e);
      },
    );
    return () => {
      gone = true;
    };
  });

  const source = $derived<WindowedTable | null>(
    meta
      ? {
          meta,
          version,
          fetchWindow: (offset, limit, sortCol, descending) => app.backend.tableWindow(path, offset, limit, sortCol, descending),
          copyRange: (rowStart, rowEnd, colStart, colEnd, sortCol, descending) =>
            app.backend.tableCopyRange(path, rowStart, rowEnd, colStart, colEnd, sortCol, descending),
        }
      : null,
  );
</script>

{#if failed}
  <p class="notice">Couldn't read {fileName(path)}: {failed}</p>
{:else if source}
  <TableGrid
    bind:this={grid}
    {source}
    {edits}
    {focused}
    onCopyFailed={() => app.notify(CLIPBOARD_FAILED)}
    onReadFailed={(e) => app.notify(`Couldn't read ${fileName(path)}: ${errorMessage(e)}`)}
  />
{/if}

<style>
  .notice {
    margin-top: 20vh;
    text-align: center;
    color: var(--fg-faint);
    font-family: var(--font-ui);
  }
</style>
