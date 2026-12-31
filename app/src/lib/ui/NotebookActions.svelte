<script lang="ts">
  // A notebook's controls at its top right: its language (click to change
  // it), Run all, Clear outputs and Restart.
  import type { Orchid } from "../app.svelte";
  import { editorFor } from "../editor/active";
  import { NOTEBOOK_LANGUAGES } from "../notebook/notebook";
  import { errorMessage } from "../primitives/errorMessage";
  import { untrack } from "svelte";
  import { fileIcon } from "../icons/fileIcons";
  import FileKindIcon from "./FileKindIcon.svelte";
  import Icon from "./Icon.svelte";

  let { app, path }: { app: Orchid; path: string } = $props();
  // Looked up untracked: a Notebook first made while a derived runs would be
  // owned by it, and its later changes wouldn't show here. The path is read
  // tracked: the pane keeps this for another notebook's tab.
  const book = $derived.by(() => {
    const at = path;
    return untrack(() => app.notebooks.get(at));
  });
  const fence = $derived(book.language);
  const language = $derived(NOTEBOOK_LANGUAGES.find((l) => l.id === fence));
  const name = $derived(language?.name ?? fence ?? "Language");
  const batch = $derived(book.batch.map((id) => book.cells[id]).filter((c) => c !== undefined));
  const left = $derived(batch.filter((c) => c.status === "running" || c.status === "queued").length);

  async function runAll() {
    const view = editorFor(path);
    const { runAllCells } = await import("../editor/cells");
    if (!view || !runAllCells(view)) {
      app.notify("Switch to editing view to run cells");
    }
  }
</script>

<button class="language" onclick={() => app.chooseLanguageFor(path)}>
  {#if language}<FileKindIcon icon={fileIcon(`file.${language.ext}`, "attachment", false)} /><span class="language-name">{name}</span>{:else}{name}{/if}
</button>
{#if left > 0}
  <button class="icon-button" aria-label="Stop running cells" onclick={() => app.notebooks.stopAll(path)}><Icon name="square" /></button>
{/if}
<button class="icon-button" aria-label="Run all cells" onclick={runAll}><Icon name="play" /></button>
<button class="icon-button deletes" aria-label="Clear outputs" onclick={() => app.clearOutputs(path)}><Icon name="eraser" /></button>
<button class="icon-button" aria-label="Restart" onclick={() => app.notebooks.restart(path).catch((e) => app.notify(errorMessage(e)))}>
  <Icon name="rotate-ccw" />
</button>

<style>
  .language {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
    cursor: pointer;
  }
  /* Its logo says it in a narrow pane. */
  @container (max-width: 380px) {
    .language-name {
      display: none;
    }
  }
  .language:hover {
    color: var(--fg);
  }
</style>
