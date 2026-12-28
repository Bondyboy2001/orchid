<script lang="ts">
  // The copilot as a window floating over the panes. Drag its bar anywhere;
  // let go and it settles into the nearest corner. Its inner edges and the
  // corner between them resize it. Dragging only moves it by transform (no layout),
  // so it keeps up with the pointer.
  import { tick, type Snippet } from "svelte";
  import { followPointer } from "../../primitives/drag";
  import { floatOver, notifyLayers } from "../../primitives/layers";
  import { type FloatWindow, nearestCorner } from "../../state/floatWindow.svelte";

  let { win, shown, left, start, actions, children }: { win: FloatWindow; shown: boolean; left: number; start?: Snippet; actions?: Snippet; children: Snippet } = $props();
  /** Kept clear between it and the edges of the panes. */
  const GAP = 12;
  /** The slide into a corner. */
  const SETTLE_MS = 180;
  let el: HTMLElement;
  let sliding = 0;

  // It shows through a live website.
  $effect(() => {
    if (shown) return floatOver(el);
  });
  $effect(() => {
    void [win.corner, win.width, win.height, left];
    notifyLayers();
  });

  /** Move by (dx, dy). Pointer moves already come once a frame, and a
   *  transform needs no layout, so it's set straight away. */
  function shift(dx: number, dy: number) {
    el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    notifyLayers();
  }

  /** Back to its place, no longer moved. */
  function rest() {
    el.style.transform = "";
    notifyLayers();
  }

  /** Slide home from (dx, dy), easing out. Set frame by frame, not by a CSS
   *  transition: as one ends, WebKit takes the window to be back near where it
   *  started for a few ms, and a press then goes through to the note. */
  function slideHome(dx: number, dy: number) {
    const start = performance.now();
    const step = () => {
      const t = (performance.now() - start) / SETTLE_MS;
      if (t >= 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return rest();
      const togo = (1 - t) ** 5;
      shift(dx * togo, dy * togo);
      sliding = requestAnimationFrame(step);
    };
    step();
  }
  $effect(() => () => cancelAnimationFrame(sliding));

  function grab(e: PointerEvent) {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, textarea, a, [role=dialog]")) return;
    const x0 = e.clientX, y0 = e.clientY;
    let dx = 0, dy = 0;
    cancelAnimationFrame(sliding);
    el.style.transform = "";
    el.classList.add("moving");
    const move = (ev: PointerEvent) => shift((dx = ev.clientX - x0), (dy = ev.clientY - y0));
    const up = async () => {
      el.classList.remove("moving");
      if (Math.abs(dx) + Math.abs(dy) < 4) return rest();
      // Settle into the nearest corner: place it there, then slide from where it was let go.
      const before = el.getBoundingClientRect();
      const area = el.parentElement!.getBoundingClientRect();
      const corner = nearestCorner(before.left + before.width / 2, before.top + before.height / 2, { left: area.left + left, top: area.top, width: area.width - left, height: area.height });
      el.style.transform = "";
      if (corner !== win.corner) win.place(corner);
      await tick();
      const after = el.getBoundingClientRect();
      slideHome(before.left - after.left, before.top - after.top);
    };
    followPointer(e, move, () => void up());
  }

  /** Resize from the free side edge (x), the free top/bottom edge (y), or
   *  the corner between them (both). They're on the sides away from the
   *  anchored corner, so it grows toward the middle. */
  function grabEdge(e: PointerEvent, axes: "x" | "y" | "xy") {
    if (e.button !== 0) return;
    const x0 = e.clientX, y0 = e.clientY, w0 = el.offsetWidth, h0 = el.offsetHeight;
    const sx = axes === "y" ? 0 : win.corner.endsWith("r") ? -1 : 1;
    const sy = axes === "x" ? 0 : win.corner.startsWith("b") ? -1 : 1;
    // No bigger than the room it has, so the saved size is the shown size.
    const barH = el.querySelector<HTMLElement>(".bar")!.offsetHeight;
    const maxW = window.innerWidth - left - 2 * GAP, maxH = window.innerHeight - barH - 2 * GAP;
    let w = w0, h = h0;
    const move = (ev: PointerEvent) => {
      w = Math.min(maxW, w0 + sx * (ev.clientX - x0));
      h = Math.min(maxH, h0 + sy * (ev.clientY - y0));
      win.resize(w, h);
    };
    followPointer(e, move, () => win.resize(w, h, true));
  }
</script>

<section class="float {win.corner}" class:closed={!shown} inert={!shown} aria-label="Copilot" data-hue="copilot" style:width="{win.width}px" style:height="{win.height}px" style:--float-left="{left}px" style:--float-gap="{GAP}px" bind:this={el}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="bar" onpointerdown={grab}>
    {@render start?.()}
    <span class="grow"></span>
    {@render actions?.()}
  </div>
  {@render children()}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="edge x" onpointerdown={(e) => grabEdge(e, "x")}></div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="edge y" onpointerdown={(e) => grabEdge(e, "y")}></div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="grip" onpointerdown={(e) => grabEdge(e, "xy")}></div>
</section>

<style>
  .float {
    /* Placed on the window (the shell fills it): an offset parent on the
       shell would move what's placed inside it. */
    position: fixed;
    z-index: 18;
    display: flex;
    flex-direction: column;
    max-width: calc(100% - var(--float-left) - 2 * var(--float-gap));
    max-height: calc(100% - var(--bar-height) - 2 * var(--float-gap));
    background: var(--bg);
    border-radius: var(--radius-xl);
    box-shadow: var(--shadow-modal);
    overflow: hidden;
    contain: layout paint;
    /* Its own faint text, tuned to its page colour. */
    --fg-faint: color-mix(in srgb, var(--fg-muted) 82%, var(--bg));
  }
  /* Contents skipped while shut, as in the docked copilot (Sidebar.svelte). */
  .float.closed {
    visibility: hidden;
    content-visibility: hidden;
  }
  .float.tl, .float.tr { top: calc(var(--bar-height) + var(--float-gap)); }
  .float.bl, .float.br { bottom: var(--float-gap); }
  .float.tl, .float.bl { left: calc(var(--float-left) + var(--float-gap)); }
  .float.tr, .float.br { right: var(--float-gap); }
  .float:global(.moving) {
    will-change: transform;
  }
  .float:global(.moving) .bar {
    cursor: grabbing;
  }
  .bar {
    position: relative;
    height: var(--bar-height);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 8px;
    background: var(--hue-tint);
    cursor: grab;
    user-select: none;
    -webkit-user-select: none;
  }
  .grow {
    flex: 1;
    align-self: stretch;
  }
  /* Above the bar and the composer, which reach the edges. */
  .edge, .grip {
    position: absolute;
    z-index: 10;
  }
  .edge.x { top: 0; bottom: 0; width: 6px; --resize-cursor: ew-resize; }
  .edge.y { left: 0; right: 0; height: 6px; --resize-cursor: ns-resize; }
  .tl .edge.x, .bl .edge.x { right: 0; }
  .tr .edge.x, .br .edge.x { left: 0; }
  .tl .edge.y, .tr .edge.y { bottom: 0; }
  .bl .edge.y, .br .edge.y { top: 0; }
  .grip { width: 16px; height: 16px; z-index: 11; }
  .tl .grip { right: 0; bottom: 0; --resize-cursor: nwse-resize; }
  .br .grip { left: 0; top: 0; --resize-cursor: nwse-resize; }
  .tr .grip { left: 0; bottom: 0; --resize-cursor: nesw-resize; }
  .bl .grip { right: 0; top: 0; --resize-cursor: nesw-resize; }
</style>
