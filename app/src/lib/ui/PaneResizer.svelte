<script lang="ts">
  // The line between two side-by-side panes: drag it to share their width
  // differently, double-click to share it evenly, or use the arrow keys.
  // Neither pane gets narrower than MIN_PANE.
  import type { Orchid } from "../app.svelte";
  import { followPointer } from "../primitives/drag";

  let { app, left, right }: { app: Orchid; left: number; right: number } = $props();
  const MIN_PANE = 240;
  let dragging = $state(false);

  /** The two panes' widths, as drawn. */
  function widths() {
    const els = [...document.querySelectorAll<HTMLElement>("[data-pane-id]")];
    const box = (id: number) => els.find((el) => el.dataset.paneId === String(id))?.getBoundingClientRect().width ?? 0;
    return { left: box(left), total: box(left) + box(right) };
  }

  /** Give the left pane `px` of the two's width, within limits. */
  function setLeft(px: number, total: number) {
    if (total <= 0) return;
    const min = Math.min(MIN_PANE, total / 2);
    app.workspace.resizePanes(left, right, Math.max(min, Math.min(total - min, px)) / total);
  }

  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    const from = e.clientX;
    const start = widths();
    let x = from;
    let raf = 0;
    const flush = () => {
      raf = 0;
      setLeft(start.left + x - from, start.total);
    };
    dragging = true;
    document.documentElement.classList.add("resizing");
    followPointer(
      e,
      (ev) => {
        x = ev.clientX;
        if (!raf) raf = requestAnimationFrame(flush);
      },
      () => {
        if (raf) {
          cancelAnimationFrame(raf);
          flush();
        }
        dragging = false;
        document.documentElement.classList.remove("resizing");
      },
    );
  }
  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? 80 : 20;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const now = widths();
    setLeft(now.left + (e.key === "ArrowRight" ? step : -step), now.total);
  }
</script>

<!-- A focusable separator is the ARIA pattern for a resizable splitter. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="pane-resizer"
  class:dragging
  role="separator"
  aria-orientation="vertical"
  aria-label="Resize panes"
  tabindex="0"
  onpointerdown={down}
  ondblclick={() => app.workspace.resizePanes(left, right, 0.5)}
  onkeydown={key}
></div>

<style>
  /* No width of its own: its handle straddles the panes' dividing line. */
  .pane-resizer {
    position: relative;
    flex: none;
    width: 0;
    z-index: 6;
    --resize-cursor: col-resize;
    touch-action: none;
  }
  .pane-resizer::before {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: -4px;
    width: 8px;
  }
  .pane-resizer::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 1px;
    background: transparent;
    transition: background 120ms;
  }
  .pane-resizer:hover::after,
  .pane-resizer.dragging::after,
  .pane-resizer:focus-visible::after {
    left: -1px;
    width: 2px;
    background: var(--accent);
  }
  .pane-resizer:focus-visible {
    outline: none;
  }
</style>
