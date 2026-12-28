<script lang="ts">
  // "New source file": choosing a kind makes an untitled file of it, for the
  // file tree to name.
  import type { Orchid } from "../app.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import { SOURCE_KINDS } from "../sourceKinds";
  import LanguagePicker from "./LanguagePicker.svelte";

  let { app, folder }: { app: Orchid; folder: string } = $props();

  function make(ext: string) {
    app.closeOverlay();
    app.newSourceFile(folder, ext).catch((e) => app.notify(errorMessage(e)));
  }
</script>

<LanguagePicker languages={() => [...SOURCE_KINDS]} match={(k) => `${k.name} ${k.ext}`} label="New source file" onchoose={(kind) => make(kind.ext)} onclose={() => app.closeOverlay()} />
