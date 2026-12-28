<script lang="ts">
  // "New language": which one, by its name.
  import type { Orchid } from "../app.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import LanguagePicker from "../ui/LanguagePicker.svelte";
  import { languagesFor, readerLanguage } from "./names";

  let { app, folder }: { app: Orchid; folder: string } = $props();
  const all = languagesFor(readerLanguage()).map(({ name }) => ({ name, ext: "language" }));

  function choose(name: string) {
    app.closeOverlay();
    app.newLanguage(folder, name).catch((e) => app.notify(errorMessage(e)));
  }
</script>

<LanguagePicker languages={() => all} match={(l) => l.name} label="New language" onchoose={(l) => choose(l.name)} onclose={() => app.closeOverlay()} />
