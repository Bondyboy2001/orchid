<script lang="ts">
  // The language of one code block, in a note or a notebook.
  import { onDestroy, untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { LanguageAsk } from "../editor/cellsShown";
  import { BLOCK_LANGUAGES } from "../notebook/blockLanguages";
  import LanguagePicker from "./LanguagePicker.svelte";

  let { app, ask }: { app: Orchid; ask: LanguageAsk } = $props();

  const { choose, done } = untrack(() => ask);
  onDestroy(done);
</script>

<LanguagePicker
  languages={() => BLOCK_LANGUAGES}
  match={(l) => `${l.name} ${l.id}`}
  label="Block language"
  onchoose={(language) => {
    choose(language.id);
    app.closeOverlay();
  }}
  onclose={() => app.closeOverlay()}
/>
