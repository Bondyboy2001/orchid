<script lang="ts">
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { loadBundledFont } from "../fonts/bundledFonts";
  import { FONT_KINDS, fontsFor, type FontKind } from "../fonts/fonts";
  import PreviewPicker from "./PreviewPicker.svelte";

  let { app, kind }: { app: Orchid; kind: FontKind } = $props();
  const fonts = untrack(() => fontsFor(kind));
  for (const font of fonts) void loadBundledFont(font.id);
  const label = untrack(() => FONT_KINDS[kind].name);
</script>

<PreviewPicker
  items={fonts}
  initial={app.fonts[kind]}
  current={() => app.fonts[kind]}
  dialogLabel="Change {label.toLowerCase()}"
  searchLabel={label}
  placeholder="Choose {label.toLowerCase()}…"
  emptyText="No matching fonts"
  onPreview={(id) => app.previewFont(kind, id)}
  onCommit={(id) => app.setFont(kind, id)}
  onClose={() => app.closeOverlay()}
/>
