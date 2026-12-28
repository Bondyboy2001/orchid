<script lang="ts" module>
  import type { CellAlign } from "./selection";

  /** Shared right-click menu actions for both CSV/Parquet tables and Markdown tables. */
  export interface TableMenuActions {
    sort?: {
      sorted: boolean;
      by: (dir: "asc" | "desc" | null) => void;
    };
    filter?: {
      filtered: boolean;
      cellText: string | null;
      set: (on: boolean) => void;
    };
    selectAll: () => void;
    copy?: () => unknown;
    align?: {
      current: CellAlign | null;
      set: (align: CellAlign) => void;
    };
    edit?: {
      /** True when the right-clicked cell is a body row (enables insert above / delete row). */
      bodyRow: boolean;
      canDeleteColumn: boolean;
      insertRowAbove: () => void;
      insertRowBelow: () => void;
      /** Left out where the columns are fixed. */
      insertColumnLeft?: () => void;
      insertColumnRight?: () => void;
      deleteRow: () => void;
      deleteColumn: () => void;
    };
  }
</script>

<script lang="ts">
  import Icon from "../ui/Icon.svelte";

  let { actions, run, showClipboard = true }: { actions: TableMenuActions; run: (action: () => unknown) => void; showClipboard?: boolean } = $props();

  const ALIGNS: readonly { value: CellAlign; label: string; icon: "align-left" | "align-center" | "align-right" }[] = [
    { value: "left", label: "Align left", icon: "align-left" },
    { value: "center", label: "Align center", icon: "align-center" },
    { value: "right", label: "Align right", icon: "align-right" },
  ];
</script>

{#if showClipboard}
  {#if actions.copy}
    {@const copy = actions.copy}
    <button role="menuitem" tabindex="-1" onclick={() => run(copy)}>Copy</button>
  {/if}
  <button role="menuitem" tabindex="-1" onclick={() => run(() => actions.selectAll())}>Select all cells</button>
{/if}

{#if actions.align}
  {@const align = actions.align}
  <div class="menu-sep" role="separator"></div>
  <div class="menu-strip" role="group" aria-label="Cell alignment">
    {#each ALIGNS as option (option.value)}
      <button
        role="menuitemradio"
        tabindex="-1"
        aria-label={option.label}
        aria-checked={align.current === option.value}
        onclick={() => run(() => align.set(option.value))}
      >
        <Icon name={option.icon} />
      </button>
    {/each}
  </div>
{/if}

{#if actions.sort || actions.filter}
  <div class="menu-sep" role="separator"></div>
{/if}
{#if actions.sort}
  {@const sort = actions.sort}
  <button role="menuitem" tabindex="-1" onclick={() => run(() => sort.by("asc"))}>Sort ascending</button>
  <button role="menuitem" tabindex="-1" onclick={() => run(() => sort.by("desc"))}>Sort descending</button>
  {#if sort.sorted}<button role="menuitem" tabindex="-1" onclick={() => run(() => sort.by(null))}>Original order</button>{/if}
{/if}
{#if actions.filter}
  {@const filter = actions.filter}
  {#if filter.cellText}
    {@const text = filter.cellText}
    <button role="menuitem" tabindex="-1" onclick={() => run(() => filter.set(true))}>Show only “{text.length > 28 ? `${text.slice(0, 27)}…` : text}”</button>
  {/if}
  {#if filter.filtered}<button role="menuitem" tabindex="-1" onclick={() => run(() => filter.set(false))}>Show all rows</button>{/if}
{/if}

{#if actions.edit}
  {@const edit = actions.edit}
  <div class="menu-sep" role="separator"></div>
  {#if edit.bodyRow}
    <button role="menuitem" tabindex="-1" onclick={() => run(() => edit.insertRowAbove())}>Insert row above</button>
  {/if}
  <button role="menuitem" tabindex="-1" onclick={() => run(() => edit.insertRowBelow())}>Insert row below</button>
  {#if edit.insertColumnLeft}
    <button role="menuitem" tabindex="-1" onclick={() => run(() => edit.insertColumnLeft?.())}>Insert column left</button>
    <button role="menuitem" tabindex="-1" onclick={() => run(() => edit.insertColumnRight?.())}>Insert column right</button>
  {/if}
  {#if edit.bodyRow || edit.canDeleteColumn}
    <div class="menu-sep" role="separator"></div>
    {#if edit.bodyRow}<button role="menuitem" tabindex="-1" class="danger" onclick={() => run(() => edit.deleteRow())}>Delete row</button>{/if}
    {#if edit.canDeleteColumn}<button role="menuitem" tabindex="-1" class="danger" onclick={() => run(() => edit.deleteColumn())}>Delete column</button>{/if}
  {/if}
{/if}
