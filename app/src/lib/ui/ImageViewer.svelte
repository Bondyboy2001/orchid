<script lang="ts">
  // An image shown big over the window (`app.ui.viewImage`): a copilot
  // attachment clicked. Esc or a click anywhere closes it; focus returns.
  import { onMount } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { watchInk } from "../imageInk";
  import { dialogBox } from "../primitives/layers";
  import Modal from "./Modal.svelte";

  let { app, path }: { app: Orchid; path: string } = $props();
  let dialog = $state<HTMLDivElement>();

  const close = () => (app.ui.viewImage = null);

  onMount(() => dialog?.focus());

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
    e.stopPropagation();
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<Modal bind:el={dialog} class="image-viewer" aria-label={app.vault.name(path)} tabindex={-1} returnsFocus fills onclick={close} onclose={close}>
  <img src={app.fileUrl(path)} alt={app.vault.name(path)} draggable="false" use:watchInk {@attach dialogBox} />
</Modal>

<style>
  :global(.image-viewer) {
    position: fixed;
    inset: 0;
    z-index: 41;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6vh 6vw;
    outline: none;
    cursor: zoom-out;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: var(--radius-xl);
    background: var(--bg);
    box-shadow: var(--shadow-menu);
  }
</style>
