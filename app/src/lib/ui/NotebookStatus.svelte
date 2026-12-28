<script lang="ts">
  // A run's bar along the note's top; a click scrolls to the running cell.
  import { untrack } from "svelte";
  import { EditorView } from "@codemirror/view";
  import type { Orchid } from "../app.svelte";
  import { editorFor } from "../editor/active";

  let { app, path }: { app: Orchid; path: string } = $props();
  // Looked up untracked (the path tracked), as NotebookActions does.
  const book = $derived.by(() => {
    const at = path;
    return untrack(() => app.notebooks.get(at));
  });

  const batch = $derived(book.batch.map((id) => book.cells[id]).filter((c) => c !== undefined));
  const left = $derived(batch.filter((c) => c.status === "running" || c.status === "queued").length);
  const kernel = $derived(batch.find((c) => c.status === "running" && c.kernel)?.kernel ?? batch.find((c) => c.kernel)?.kernel ?? "");

  /** The bar's share done: the cells of the run finished (a running one
   *  counts a little, so the bar moves as soon as it starts). */
  const progress = $derived(batch.length === 0 ? 0 : 1 - Math.max(0, left - 0.3) / batch.length);
  let barShown = $state(false);
  $effect(() => {
    if (left > 0) {
      barShown = true;
      return;
    }
    const timer = setTimeout(() => (barShown = false), 500);
    return () => clearTimeout(timer);
  });

  /** Scroll to the cell running now (or next to). */
  function toBusyCell() {
    const cell = batch.find((c) => c.status === "running") ?? batch.find((c) => c.status === "queued");
    const at = cell && book.anchors.get(cell.id);
    const view = editorFor(path);
    if (view && at !== undefined && at <= view.state.doc.length) view.dispatch({ effects: EditorView.scrollIntoView(at, { y: "center" }) });
  }
</script>

{#if barShown}
  <button
    class="loading-bar"
    class:done={left === 0}
    style:transform="scaleX({left === 0 ? 1 : progress})"
    aria-label="Show running cell"
    title={kernel ? `${kernel} · Running cells ${batch.length - left}/${batch.length}` : `Running cells ${batch.length - left}/${batch.length}`}
    onclick={toBusyCell}
  ></button>
{/if}

<style>
  .loading-bar {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    z-index: 6;
    height: 3px;
    padding: 0;
    border: 0;
    border-radius: 0 2px 2px 0;
    background: var(--accent);
    transform-origin: left center;
    cursor: pointer;
    transition: transform 250ms ease-out, opacity 400ms;
  }
  .loading-bar.done {
    opacity: 0;
  }
</style>
