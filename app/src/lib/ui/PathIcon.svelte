<script lang="ts">
  // A file's icon where the copilot names it, the one the file tree shows.
  // Takes a vault path or an absolute one (inside the vault or not).
  import type { Orchid } from "../app.svelte";
  import { fileIcon, onExtraFileLogosLoaded } from "../icons/fileIcons";
  import type { FileKind } from "@orchid/shared/gen/FileKind";
  import { extensionOf, inVault } from "../paths";
  import FileKindIcon from "./FileKindIcon.svelte";
  import { iconColorVar } from "../icons/iconMeta";

  /** `kind`: for a path the vault no longer has (a deleted file). */
  let { app, path, kind: known }: { app: Orchid; path: string; kind?: FileKind } = $props();
  const root = $derived(app.vault.info?.root ?? "");
  const rel = $derived(path === root ? "" : inVault(root, path));
  // Outside the vault, a path with no extension is most likely a folder.
  const kind = $derived(known ?? (rel === "" ? "folder" : (app.vault.kind(rel) ?? (extensionOf(rel) ? "attachment" : "folder"))));
  let extraLogosVersion = $state(0);
  $effect(() => onExtraFileLogosLoaded(() => { extraLogosVersion++; }));
  const icon = $derived((void extraLogosVersion, fileIcon(rel || path, kind, false)));
</script>

<span class="kind" data-tone={"tone" in icon ? icon.tone : undefined} style:color={iconColorVar(app.icons.color(rel))} aria-hidden="true">
  <FileKindIcon {icon} custom={app.icons.get(rel)} />
</span>

<style>
  .kind {
    display: flex;
    flex-shrink: 0;
    color: var(--tone);
  }
</style>
