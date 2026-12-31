<script lang="ts">
  // A passing message at the bottom middle, gone after a few seconds (a
  // lasting one, for work under way, when it's replaced or cleared).
  import type { Orchid } from "../app.svelte";
  import { BOTTOM, placeToast } from "./toastPlace";
  import { nativeViews, onLayersChange } from "../primitives/layers";

  let { app }: { app: Orchid } = $props();
  const notice = $derived(app.ui.notice);
  let region = $state<HTMLDivElement>();
  let place = $state<ReturnType<typeof placeToast>>(null);

  // Clear of live websites, which can come, go and change size while it shows.
  $effect(() => {
    if (!notice || !region) return;
    const el = region;
    const put = () => {
      const views = nativeViews();
      place = views.length ? placeToast({ width: el.offsetWidth, height: el.offsetHeight }, views, { width: innerWidth, height: innerHeight }) : null;
    };
    put();
    return onLayersChange(put);
  });

  $effect(() => {
    const shown = notice;
    if (!shown || shown.lasting) return;
    const timer = setTimeout(() => {
      if (app.ui.notice?.seq === shown.seq) app.ui.notice = null;
    }, shown.action ? 10_000 : 3000);
    return () => clearTimeout(timer);
  });

  /** Do what the notice offers. Read before it's cleared, which takes `notice` with it. */
  function act() {
    const action = notice?.action;
    app.ui.notice = null;
    action?.run();
  }
</script>

<div
  class="toast-region"
  role="status"
  aria-live="polite"
  bind:this={region}
  style:left={place ? `${place.middle}px` : null}
  style:top={place ? `${place.top}px` : null}
  style:bottom={place ? "auto" : `${BOTTOM}px`}
  style:max-width={place ? `min(28rem, ${place.room}px)` : null}
>
  {#if notice}
    {#key notice.seq}
      <div class="toast">
        <button onclick={() => (app.ui.notice = null)}>{notice.text}</button>
        {#if notice.action}
          <button class="action" onclick={act}>{notice.action.label}</button>
        {/if}
      </div>
    {/key}
  {/if}
</div>

<style>
  .toast-region {
    position: fixed;
    left: 50%;
    z-index: 50;
    width: max-content;
    max-width: min(28rem, calc(100vw - 32px));
    /* Centred, on its own layer: in the app's WebView a cell's output
       buttons, in the editor's composited scroller, otherwise paint over it. */
    transform: translate3d(-50%, 0, 0);
  }
  .toast {
    display: flex;
    align-items: stretch;
    color: var(--bg);
    background: var(--fg);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    overflow: hidden;
  }
  button {
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    font-size: calc(var(--type-md) * var(--ui-scale));
    font-weight: 500;
    line-height: 1.4;
    text-align: left;
    padding: 9px 15px;
    cursor: pointer;
  }
  .action {
    flex-shrink: 0;
    padding-left: 4px;
    font-weight: 700;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  /* Solid, never see-through. */
</style>
