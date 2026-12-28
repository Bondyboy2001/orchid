<script lang="ts">
  // A CSV or TSV file as a table, indexed and edited in Rust so large files
  // never load into WebView memory. Edits splice only the bytes they touch.
  import type { Orchid } from "../app.svelte";
  import type { CsvEdit } from "../ipc";
  import { fileName } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import type { Doc } from "../state/documents.svelte";
  import type { TableEdits } from "./TableGrid.svelte";
  import WindowedTableView from "./WindowedTableView.svelte";

  let { app, path, doc, focused }: { app: Orchid; path: string; doc: Doc; focused: boolean } = $props();

  let view = $state<WindowedTableView>();
  let editChain = Promise.resolve();

  /** Queue an edit behind the ones in flight (so they land in order) and
   *  resolve once this one has landed and the new shape is shown. */
  function applyEdit(edit: CsvEdit): Promise<void> {
    const at = path;
    editChain = editChain.then(async () => {
      try {
        const updated = await app.backend.tableEditCsv(at, edit);
        app.docs.userEdited(at);
        if (at === path) view?.updateMeta(updated);
      } catch (e) {
        app.notify(`Couldn't edit ${fileName(at)}: ${errorMessage(e)}`);
      }
    });
    return editChain;
  }

  const edits = $derived<TableEdits | null>(
    app.locked.has(path)
      ? null
      : {
          cell: (row, col, value) => applyEdit({ kind: "setCell", row, col, value }),
          clearRange: (rows, colStart, colEnd) => applyEdit({ kind: "clearRange", rows, colStart, colEnd }),
          insertRow: (row) => applyEdit({ kind: "insertRow", row }),
          deleteRow: (row) => applyEdit({ kind: "deleteRow", row }),
          insertColumn: (col) => applyEdit({ kind: "insertColumn", col }),
          deleteColumn: (col) => applyEdit({ kind: "deleteColumn", col }),
        },
  );
</script>

<WindowedTableView bind:this={view} {app} {path} {focused} trigger={doc.revision} {edits} />
