<script lang="ts">
  import type { Orchid } from "../app.svelte";
  import { THEMES } from "../themes";
  import PreviewPicker from "./PreviewPicker.svelte";

  let { app }: { app: Orchid } = $props();
</script>

<PreviewPicker
  items={THEMES}
  initial={app.theme}
  current={() => app.theme}
  dialogLabel="Change theme"
  searchLabel="Theme"
  placeholder="Choose theme…"
  emptyText="No matching themes"
  onPreview={(id) => app.previewTheme(id)}
  onCommit={(id) => app.setTheme(id)}
  onClose={() => app.closeOverlay()}
/>
