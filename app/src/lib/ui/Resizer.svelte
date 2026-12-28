<script lang="ts">
  // A sidebar's draggable edge. Drag to resize; double-click for the default width.
  import { followPointer } from "../primitives/drag";

  let { side, width, defaultWidth, onresize }: { side: "left" | "right"; width: number; defaultWidth: number; onresize: (width: number, commit?: boolean) => void } = $props();
  let el: HTMLDivElement;
  let dragging = $state(false);
  let hovered = $state(false);
  let raf = 0;
  let pendingWidth: number | null = null;

  // In WKWebView, CSS `:hover` can stick after pointer capture or when the
  // pointer crosses straight into a native child webview. Clear `hovered`
  // immediately whenever the pointer moves elsewhere, leaves the document,
  // enters a native child webview, or the window loses focus.
  $effect(() => {
    if (!hovered) return;
    const clear = () => (hovered = false);
    const move = (e: PointerEvent) => {
      if (!dragging && e.target !== el) hovered = false;
    };
    document.addEventListener("pointermove", move, { capture: true, passive: true });
    document.documentElement.addEventListener("mouseleave", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("orchid:native-enter", clear);
    return () => {
      document.removeEventListener("pointermove", move, true);
      document.documentElement.removeEventListener("mouseleave", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("orchid:native-enter", clear);
    };
  });

  function flush(commit = false) {
    raf = 0;
    if (pendingWidth !== null) {
      const next = pendingWidth;
      pendingWidth = null;
      onresize(next, commit);
    } else if (commit) {
      onresize(width, true);
    }
  }

  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    const x = e.clientX;
    const from = width;
    dragging = true;
    document.documentElement.classList.add("resizing");
    followPointer(
      e,
      (ev) => {
        const dx = ev.clientX - x;
        pendingWidth = side === "left" ? from + dx : from - dx;
        if (!raf) raf = requestAnimationFrame(() => flush(false));
      },
      () => {
        if (raf) cancelAnimationFrame(raf);
        flush(true);
        dragging = false;
        hovered = false;
        document.documentElement.classList.remove("resizing");
      },
    );
  }
  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? 40 : 10;
    const grow = side === "left" ? "ArrowRight" : "ArrowLeft";
    const shrink = side === "left" ? "ArrowLeft" : "ArrowRight";
    if (e.key === grow) onresize(width + step);
    else if (e.key === shrink) onresize(width - step);
    else return;
    e.preventDefault();
  }
</script>

<!-- A focusable separator is the ARIA pattern for a resizable splitter. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  bind:this={el}
  class="resizer {side}"
  class:dragging
  class:hovered
  role="separator"
  aria-orientation="vertical"
  aria-label="Resize {side} sidebar"
  aria-valuenow={width}
  tabindex="0"
  onmousedown={(e) => e.preventDefault()}
  onpointerenter={() => (hovered = true)}
  onpointerleave={() => (hovered = false)}
  onpointercancel={() => (hovered = false)}
  onpointerdown={down}
  ondblclick={() => onresize(defaultWidth)}
  onkeydown={key}
></div>

<style>
  .resizer {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 7px;
    z-index: 10;
    --resize-cursor: col-resize;
    touch-action: none;
  }
  .resizer.left {
    right: -4px;
  }
  .resizer.right {
    left: -4px;
  }
  /* Paint the highlight line on the desk/sidebar side of the seam (never into
     the pane, where a native webview or rounded corner mask would cover it). */
  .resizer::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: transparent;
    transition: background 120ms;
  }
  .resizer.left::after {
    right: 4px;
  }
  .resizer.right::after {
    right: 3px;
  }
  .resizer.hovered::after,
  .resizer.dragging::after {
    background: var(--accent);
    width: 2px;
  }
  .resizer:focus-visible {
    outline: none;
  }
</style>
