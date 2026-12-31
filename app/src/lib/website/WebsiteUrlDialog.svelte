<script lang="ts">
  // "Open web viewer": one field for a link, or words to search for. Return opens it in a virtual Web
  // Viewer tab (native WKWebView, no vault file created); ⇧Return clips it
  // directly to a Markdown note in Clippings/; Escape closes.
  // "New website" (`saveIn`, a folder): Return keeps the link there as a file.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import ModalSearch from "../ui/ModalSearch.svelte";
  import { addressOrSearch, connectAhead, webUrl } from "./link";
  import Modal from "../ui/Modal.svelte";

  let { app, saveIn = null }: { app: Orchid; saveIn?: string | null } = $props();
  const title = $derived(saveIn === null ? "Open web viewer" : "New website");
  let url = $state("");
  untrack(() => app.backend.liveWeb?.warm());

  function oninput(typed: string) {
    url = typed;
    if (saveIn === null) connectAhead(app.backend.liveWeb, typed);
  }

  function submit(clip: boolean) {
    const target = url.trim();
    if (!target) return;
    const address = clip ? target : addressOrSearch(target);
    if (!address) return void app.notify("Invalid URL");
    app.closeOverlay();
    if (clip) void app.clipUrl("Clippings", address);
    else app.openWeb(address);
  }

  function save(folder: string) {
    if (!url.trim()) return;
    if (!webUrl(url)) return void app.notify("Invalid URL");
    app.closeOverlay();
    app.newWebLink(folder, url).catch((e) => app.notify(errorMessage(e)));
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      app.closeOverlay();
    } else if (e.key === "Enter" && url.trim()) {
      e.preventDefault();
      if (saveIn === null) submit(e.shiftKey);
      else save(saveIn);
    }
  }
</script>

<Modal aria-label={title} onclose={() => app.closeOverlay()}>
  <ModalSearch value={url} placeholder={saveIn === null ? "Search or paste a link…" : "Paste a link…"} label="Link" icon="globe" {oninput} {onkeydown} />
  <div class="hints">
    {#if saveIn !== null}
      <button type="button" class="hint primary" disabled={!url.trim()} onclick={() => save(saveIn)}>
        <span>Create</span><span class="keys"><kbd class="key">↵</kbd></span>
      </button>
    {:else}
      <button type="button" class="hint primary" disabled={!url.trim()} onclick={() => submit(false)}>
        <span>Open</span><span class="keys"><kbd class="key">↵</kbd></span>
      </button>
      <button type="button" class="hint" disabled={!url.trim()} onclick={() => submit(true)}>
        <span>Clip to note</span><span class="keys"><kbd class="key">⇧</kbd><kbd class="key">↵</kbd></span>
      </button>
    {/if}
  </div>
</Modal>

<style>
  .hints {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px 10px;
  }
  .hint {
    display: inline-flex;
    align-items: center;
    gap: var(--gap);
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--fg-muted);
    font: inherit;
    cursor: pointer;
    transition: color 120ms;
  }
  .hint.primary {
    color: var(--fg);
  }
  .hint:hover:not(:disabled) {
    color: var(--fg);
  }
  .hint:disabled {
    opacity: 0.45;
    cursor: default;
  }
</style>
