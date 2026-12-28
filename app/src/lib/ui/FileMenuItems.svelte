<script lang="ts">
  // The items a file's right-click menu has wherever it's opened from: a tab
  // or the file tree. Each menu adds its own last item (Close tab, Delete).
  import type { Orchid } from "../app.svelte";
  import { isMarkdown } from "../paths";
  import { REVEAL_LABEL } from "../platform";

  const reveal = REVEAL_LABEL;

  let {
    app,
    path,
    folder = false,
    pane,
    run,
    rename,
    showInFiles = false,
  }: {
    app: Orchid;
    path: string;
    folder?: boolean;
    /** The pane Split right / Split left open beside (its tab of the file moves). */
    pane: number;
    /** Runs an item's action; the menu says how it closes and reports errors. */
    run: (action: () => Promise<unknown>) => void;
    rename: () => void;
    showInFiles?: boolean;
  } = $props();
</script>

<div class="menu-sep" role="separator"></div>
<button role="menuitem" tabindex="-1" onclick={() => run(async () => rename())}>Rename</button>
{#if !folder}
  <button role="menuitem" tabindex="-1" onclick={() => run(() => app.duplicate(path))}>Duplicate</button>
{/if}
<button role="menuitem" tabindex="-1" onclick={() => run(() => app.revealInFinder(path))}>{reveal}</button>
{#if showInFiles}
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.showInFiles(path))}>Show in files</button>
{/if}
<button role="menuitem" tabindex="-1" onclick={() => run(() => app.copyPath(path))}>Copy path</button>
{#if !folder}
  <div class="menu-sep" role="separator"></div>
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.workspace.splitOpen(path, pane, "right"))}>Split right</button>
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.workspace.splitOpen(path, pane, "left"))}>Split left</button>
  <button role="menuitem" tabindex="-1" onclick={() => run(() => app.openInNewWindow(path))}>Open in new window</button>
{/if}
{#if !folder && isMarkdown(path)}
  <div class="menu-sep" role="separator"></div>
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.toggleLock(path))}>{app.locked.has(path) ? "Unlock" : "Lock"}</button>
{/if}
{#if folder || app.icons.has(path)}
  <div class="menu-sep" role="separator"></div>
{/if}
{#if folder}
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.chooseIcon(path))}>Change icon…</button>
{/if}
<!-- A file's icon (from before only folders had them) can still go. -->
{#if app.icons.has(path)}
  <button role="menuitem" tabindex="-1" onclick={() => run(async () => app.icons.set(path, null))}>Remove icon</button>
{/if}
