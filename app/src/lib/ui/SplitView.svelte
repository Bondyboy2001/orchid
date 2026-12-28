<script lang="ts">
  // A tab split in two: the file's text (`main`) on the left and what it
  // shows (`aside`) on the right, with the line between them dragged to
  // share out the width. Every split (a note's reading view, an HTML or SVG
  // page, Typst or LaTeX pages, a manim scene) is this one, so they behave
  // and look the same, and share one width (splitShare.svelte.ts).
  // A preview that can be opened outside Orchid (`onOpen`) has a button in
  // its top-right corner that opens it in the default browser.
  // The preview can fill the whole tab, the text hidden, by dragging the
  // line to the left edge. Dragging the line back out brings the text back.
  // Without `aside` the text has the whole tab.
  import type { Snippet } from "svelte";
  import { followPointer } from "../primitives/drag";
  import Icon from "./Icon.svelte";
  import { SPLIT_DEFAULT, SPLIT_MIN, splitShare } from "./splitShare.svelte";

  let {
    main,
    aside = null,
    kind,
    onOpen = null,
  }: {
    main: Snippet;
    aside?: Snippet | null;
    /** `data-split` on the right side, naming what it shows. */
    kind?: string;
    onOpen?: (() => void) | null;
  } = $props();

  let host = $state<HTMLElement | null>(null);
  let dragging = $state(false);
  const share = $derived(splitShare.value);
  const full = $derived(splitShare.full);
  /** Let go this near the left edge, the preview takes the whole tab. */
  const SNAP = SPLIT_MIN / 2;

  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    dragging = true;
    followPointer(
      e,
      (ev) => {
        const box = host?.getBoundingClientRect();
        if (!box || box.width <= 0) return;
        const at = (ev.clientX - box.left) / box.width;
        splitShare.full = at < SNAP;
        if (!splitShare.full) splitShare.set(at);
      },
      () => {
        dragging = false;
        splitShare.save();
      },
    );
  }
  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === "ArrowLeft") {
      if (share <= SPLIT_MIN) splitShare.full = true;
      else splitShare.set(share - step);
    } else if (e.key === "ArrowRight") {
      if (full) splitShare.full = false;
      else splitShare.set(share + step);
    } else if (e.key === "Home" || e.key === "Enter") {
      splitShare.full = false;
      splitShare.set(SPLIT_DEFAULT);
    } else return;
    e.preventDefault();
    splitShare.save();
  }
  /** A double-click puts the line back in the middle. */
  function reset() {
    splitShare.full = false;
    splitShare.set(SPLIT_DEFAULT);
    splitShare.save();
  }
</script>

<div class="split-view" class:dragging bind:this={host}>
  <div class="side main" class:hidden={aside && full} style:flex={aside ? `0 0 ${share * 100}%` : null}>{@render main()}</div>
  {#if aside}
    <!-- A focusable separator is the ARIA pattern for a resizable splitter. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="divider"
      class:full
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize preview"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={full ? 0 : Math.round(share * 100)}
      tabindex="0"
      style:left={full ? "0%" : `${share * 100}%`}
      onpointerdown={down}
      ondblclick={reset}
      onkeydown={key}
    ></div>
    <div class="side aside" class:full data-split={kind}>
      {@render aside()}
      {#if onOpen}
        <div class="corner">
          <button class="icon-button" aria-label="Open in browser" onclick={onOpen}>
            <Icon name="external-link" />
          </button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .split-view {
    position: relative;
    display: flex;
    height: 100%;
  }
  .side {
    flex: 1 1 0;
    min-width: 0;
    height: 100%;
  }
  .aside {
    position: relative;
    /* The same line as between panes (Pane.svelte). */
    border-left: 1px solid var(--border);
  }
  /* Kept in the page (its editor, scroll and undo stay), just not shown. */
  .main.hidden {
    display: none;
  }
  .aside.full {
    border-left: 0;
  }
  /* Wider than it looks, to be easy to catch; it lights up in the accent
     while hovered or dragged, as the run panel's edge does. */
  .divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 9px;
    margin-left: -4px;
    z-index: 6;
    --resize-cursor: col-resize;
    touch-action: none;
  }
  /* At the tab's left edge, clear of the sidebar's (or the next pane's) resize
     handle, which reaches 4px in and lies over this one. */
  .divider.full {
    margin-left: 4px;
  }
  .divider::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 3px;
    width: 3px;
    background: transparent;
    transition: background 0.12s;
  }
  .divider.full::after {
    left: 0;
  }
  .divider:hover::after,
  .divider:focus-visible::after,
  .dragging .divider::after {
    background: var(--accent);
  }
  .divider:focus {
    outline: none;
  }
  /* While dragging, a page's frame or a video can't take the pointer, and
     nothing gets selected. */
  .dragging {
    --resize-cursor: col-resize;
    user-select: none;
    -webkit-user-select: none;
  }
  .dragging .side {
    pointer-events: none;
  }
  .corner {
    position: absolute;
    top: 0;
    right: 0;
    z-index: 6;
    display: flex;
    border: solid var(--border);
    border-width: 0 0 1px 1px;
    border-radius: 0 0 0 var(--radius-md);
    overflow: hidden;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.12);
  }
  .corner .icon-button {
    border-radius: 0;
    background: color-mix(in srgb, var(--bg) 88%, transparent);
    -webkit-backdrop-filter: blur(6px);
    backdrop-filter: blur(6px);
  }
</style>
