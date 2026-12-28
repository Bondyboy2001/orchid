<script lang="ts">
  // The note's three views, at its top right: the current one is pressed.
  // Pressing reading or raw view again turns it off, as ⌘E and ⇧⌘E do.
  // A locked note stays in reading view: only that one shows.
  import type { Orchid } from "../app.svelte";
  import type { Tab } from "../state/workspace.svelte";
  import { shownMode, viewsOf } from "../views";
  import Icon from "./Icon.svelte";

  let { app, tab }: { app: Orchid; tab: Tab } = $props();
  const locked = $derived(app.locked.has(tab.path));
  /** Reading view first, the others in their order. */
  const views = $derived([...viewsOf(tab.path)].sort((a, b) => Number(b.mode === "read") - Number(a.mode === "read")));
  const shown = $derived(locked ? views.filter((v) => v.mode === "read") : views);
  const viewing = $derived(shownMode(tab.path, app.workspace.viewOf(tab)));
</script>

<div class="segmented">
{#each shown as view (view.mode)}
  <button
    class="icon-button"
    class:current={viewing === view.mode}
    aria-pressed={viewing === view.mode}
    aria-label={view.label}
    onclick={() => app.workspace.toggleMode(view.mode, tab)}
  >
    <Icon name={view.icon} />
  </button>
{/each}
</div>
