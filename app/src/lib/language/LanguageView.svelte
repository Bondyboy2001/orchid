<script lang="ts">
  // A language being learned: its words as a table, or their review.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { TableRow } from "../ipc";
  import { stem } from "../paths";
  import { CLIPBOARD_FAILED } from "../primitives/menu";
  import type { Languages } from "../state/languages.svelte";
  import { trackTable } from "../state/tables";
  import TableGrid, { type TableEdits, type WindowedTable } from "../table/TableGrid.svelte";
  import Icon from "../ui/Icon.svelte";
  import { codeOf } from "./names";
  import ReviewView from "./ReviewView.svelte";
  import { SHOWN } from "./words";

  let { app, languages, path, focused }: { app: Orchid; languages: Languages; path: string; focused: boolean } = $props();
  const list = $derived(languages.list(path));
  const code = $derived(codeOf(stem(path)));
  const voiced = $derived(!!code && languages.hasVoice(code));

  let grid = $state<ReturnType<typeof TableGrid> | null>(null);
  $effect(() => {
    if (!grid) return;
    const [at, handle, active] = [path, { find: grid.find, step: grid.step }, focused];
    return untrack(() => trackTable(at, handle, active));
  });

  /** Rows drawn at once; the rest are read as they're scrolled to. */
  const AHEAD = 200;
  let version = 0;
  const source = $derived.by<WindowedTable | null>(() => {
    if (!list) return null;
    const words = list;
    const row = (index: number): TableRow => ({ index, cells: SHOWN.map((column) => words.get(index, column)) });
    let sorted: { by: string; rows: number[] } | null = null;
    /** The lines in the order asked for: blanks last, as in any table. */
    function ordered(column: number, descending: boolean): number[] {
      const by = `${column} ${descending}`;
      if (sorted?.by !== by) {
        const name = SHOWN[column]!;
        const { compare } = new Intl.Collator(code ?? undefined, { numeric: true });
        const rows = Array.from({ length: words.size }, (_, i) => i + 1);
        rows.sort((a, b) => {
          const [x, y] = [words.get(a, name), words.get(b, name)];
          if (!x || !y) return Number(!x) - Number(!y) || a - b;
          return (descending ? compare(y, x) : compare(x, y)) || a - b;
        });
        sorted = { by, rows };
      }
      return sorted.rows;
    }
    const rows = (from: number, to: number, column: number | null, descending: boolean) =>
      column === null
        ? Array.from({ length: Math.max(0, Math.min(to, words.size) - from) }, (_, i) => row(from + i + 1))
        : ordered(column, descending).slice(from, to).map(row);
    return {
      version: untrack(() => ++version),
      meta: {
        headers: [...SHOWN],
        columns: SHOWN.length,
        totalRows: words.size,
        numeric: SHOWN.map(() => false),
        widths: [16, 20, 44, 18],
        editable: true,
        initial: rows(0, AHEAD, null, false),
      },
      fetchWindow: async (offset, limit, column, descending) => ({ offset, rows: rows(offset, offset + limit, column, descending) }),
      copyRange: async (top, bottom, left, right, column, descending) =>
        [...(top < 0 ? [[...SHOWN]] : []), ...rows(Math.max(0, top), bottom + 1, column, descending).map((r) => r.cells)].map((cells) => cells.slice(left, right + 1).join("\t")).join("\n"),
    };
  });

  const edits: TableEdits = {
    async cell(row, column, value) {
      await languages.edit(path, (words) => words.set(row, { [SHOWN[column]!]: value }));
      if (SHOWN[column] === "Word" && value.trim()) void languages.wordTyped(path, value).catch(() => {});
    },
    clearRange: (rows, from, to) => languages.edit(path, (words) => words.clear(rows.filter((row) => row > 0), from, to)),
    insertRow: (row) => languages.edit(path, (words) => words.insert(row)),
    deleteRow: (row) => languages.edit(path, (words) => words.remove(row)),
  };
</script>

{#snippet speaker(row: TableRow)}
  {@const word = row.cells[0]}
  {#if word && voiced && code}
    <button class="icon-button" tabindex="-1" aria-label="Listen to {word}" onclick={() => languages.say(word, code)}><Icon name="volume" /></button>
  {/if}
{/snippet}

{#if list && languages.reviewing(path)}
  {#key path}<ReviewView {languages} {path} {list} code={code ?? "en"} {focused} />{/key}
{:else if source}
  {#key path}
    <TableGrid
      bind:this={grid}
      {source}
      {edits}
      {focused}
      plain
      gutter={speaker}
      onCopyFailed={() => app.notify(CLIPBOARD_FAILED)}
      onReadFailed={() => {}}
    />
  {/key}
{/if}
