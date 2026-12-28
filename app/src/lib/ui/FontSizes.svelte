<script lang="ts">
  // "Change font size" (command palette): the one font size slider, focused.
  // The size applies as the slider moves, so the page stays undimmed and
  // scrollable behind it; Escape or a click outside closes it, keeping it.
  // Dragging it anywhere but a control moves it.
  import { onMount } from "svelte";
  import FontSizeSlider from "./FontSizeSlider.svelte";
  import { followPointer } from "../primitives/drag";
  import { dialogBox, notifyLayers } from "../primitives/layers";
  import type { Orchid } from "../app.svelte";
  import { FONT_SIZES } from "../fonts/fonts";

  let { app }: { app: Orchid } = $props();

  let input = $state<HTMLInputElement>();
  let panel = $state<HTMLElement>();

  /** As in Settings: zoomed to the interface size, holding still while a
   *  slider is dragged so it doesn't move under the pointer. */
  const live = $derived(app.fontSizes.interface / FONT_SIZES.interface.default);
  let held = $state<number | null>(null);
  const zoom = $derived(held ?? live);

  /** Moved by dragging, in window pixels from where it opens; kept on screen. */
  let dx = $state(0);
  let dy = $state(0);

  $effect(() => {
    void [dx, dy, zoom];
    notifyLayers();
  });

  function grab(e: PointerEvent) {
    if (e.button !== 0 || (e.target as Element).closest("input, button")) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const [x0, y0, dx0, dy0] = [e.clientX, e.clientY, dx, dy];
    followPointer(e, (m) => {
      dx = dx0 + Math.min(Math.max(m.clientX - x0, -r.left), innerWidth - r.right);
      dy = dy0 + Math.min(Math.max(m.clientY - y0, -r.top), innerHeight - r.bottom);
    });
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      app.closeOverlay();
    } else if (e.key === "Tab") {
      // WebKit's Tab skips sliders, so Tab keeps to the one here.
      e.preventDefault();
      input?.focus();
    }
    e.stopPropagation();
  }

  onMount(() => input?.focus());
</script>

<svelte:window onpointerup={() => (held = null)} onpointercancel={() => (held = null)} onpointerdown={(e) => !panel?.contains(e.target as Node) && app.closeOverlay()} />

<div bind:this={panel} class="modal sizes" style:--zoom={zoom} style:--dx="{dx}px" style:--dy="{dy}px" onpointerdown={grab} role="dialog" aria-label="Font size" tabindex="-1" onkeydown={onKey} {@attach dialogBox}>
  <div class="row">
    <span class="name" id="font-size">Font size</span>
    <FontSizeSlider {app} labelledby="font-size" bind:input ongrab={() => (held = live)} />
  </div>
</div>

<style>
  .sizes {
    --ui-scale: 1;
    --icon-size: 16px;
    zoom: var(--zoom);
    top: auto;
    bottom: calc(6vh / var(--zoom));
    width: min(30rem, calc(92vw / var(--zoom)));
    padding: 10px 20px;
    /* The zoom scales these too, so the move is divided back out. */
    transform: translate(calc(-50% + var(--dx) / var(--zoom)), calc(var(--dy) / var(--zoom)));
    cursor: grab;
    user-select: none;
    touch-action: none;
    font-size: 13px;
  }
  .sizes:active {
    cursor: grabbing;
  }
  .sizes :global(input) {
    cursor: default;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: var(--row-lg);
  }
  .name {
    font-size: 13.5px;
    white-space: nowrap;
  }
</style>
