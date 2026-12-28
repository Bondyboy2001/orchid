<script lang="ts">
  // A font's or the theme's picker in Settings: a box showing the choice, in
  // its own face, opening a themed list of the choices below it, each in its
  // own face.
  import Icon from "./Icon.svelte";
  import { ListPopup } from "./listPopup.svelte";
  import { pointerMoved } from "./pointerMoved";

  type Choice = { id: string; name: string; stack?: string };
  let { items, value, onpick, label }: { items: readonly Choice[]; value: string; onpick: (id: string) => void; label: string } = $props();

  const current = $derived(items.find((f) => f.id === value) ?? items[0]);

  const popup = new ListPopup();
  const moved = pointerMoved();

  async function toggle() {
    if (popup.open) return void (popup.open = false);
    await popup.show(items.findIndex((f) => f.id === current.id));
    popup.focus();
  }

  function choose(id: string) {
    if (id !== current.id) onpick(id);
    popup.close();
  }
</script>

<svelte:window onpointerdown={popup.onpointerdown} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="select" bind:this={popup.root} onkeydown={popup.onkeydown}>
  <button class="current" aria-label="{label}: {current.name}" aria-haspopup="listbox" aria-expanded={popup.open} onclick={toggle}>
    <span class="font" style:font-family={current.stack}>{current.name}</span>
    <Icon name="chevron-down" />
  </button>
  {#if popup.open}
    <ul bind:this={popup.list} role="listbox" aria-label={label}>
      {#each items as font, i (font.id)}
        <li>
          <button
            role="option"
            aria-selected={font.id === current.id}
            class:selected={i === popup.selected}
            style:font-family={font.stack}
            onclick={() => choose(font.id)}
            onpointermove={(e) => moved(e) && (popup.selected = i)}
          >
            <span class="font">{font.name}</span>
            {#if font.id === current.id}<span class="check"><Icon name="check" /></span>{/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .select {
    position: relative;
    max-width: 100%;
    min-width: 0;
  }
  .current {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: min(15rem, 100%);
    height: calc(var(--field) * var(--ui-scale));
    padding: 0 8px 0 10px;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .current:hover,
  .current[aria-expanded="true"] {
    color: var(--fg);
  }
  .current:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .font {
    overflow: hidden;
    color: var(--fg);
    font-size: 14px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  ul {
    position: absolute;
    z-index: 20;
    top: calc(100% + 4px);
    left: 0;
    width: 100%;
    margin: 0;
    padding: var(--list-pad);
    list-style: none;
    max-height: 300px;
    overflow-y: auto;
    scrollbar-width: thin;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
  }
  li button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: var(--gap);
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    text-align: left;
    cursor: pointer;
  }
  li button.selected,
  li button:focus-visible {
    background: var(--accent-soft);
    outline: none;
  }
  li button[aria-selected="true"] .font {
    font-weight: 600;
  }
  .check {
    display: flex;
    margin-left: auto;
    color: var(--accent);
  }
</style>
