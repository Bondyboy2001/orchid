<script lang="ts">
  // The language a notebook's cells are in: for a new notebook (made once one
  // is chosen), or to change an open notebook's. Only languages Orchid can run
  // are listed.
  import type { Orchid } from "../app.svelte";
  import { NOTEBOOK_LANGUAGES } from "../notebook/notebook";
  import { errorMessage } from "../primitives/errorMessage";
  import LanguagePicker from "./LanguagePicker.svelte";

  let { app, target }: { app: Orchid; target: { folder: string; path?: undefined } | { path: string } } = $props();

  function choose(fence: string) {
    app.closeOverlay();
    if (target.path !== undefined) app.setNotebookLanguage(target.path, fence);
    else app.newNotebook(target.folder, fence).catch((e) => app.notify(errorMessage(e)));
  }
</script>

<LanguagePicker
  languages={() => NOTEBOOK_LANGUAGES.filter((l) => app.notebooks.runs(l.id))}
  match={(l) => `${l.name} ${l.id}`}
  label={target.path === undefined ? "New notebook" : "Notebook language"}
  onchoose={(language) => choose(language.id)}
  onclose={() => app.closeOverlay()}
/>
