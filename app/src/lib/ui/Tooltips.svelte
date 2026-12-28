<script lang="ts">
  // Tooltips for a `title` (an error, a count, a link's address), icon-only
  // buttons (from their `aria-label`), and text cut off with an ellipsis, in
  // full. A bubble with an arrow, in the theme's colours, under what's hovered
  // (over it when there's no room below: `tooltipPlace.ts`). The title is taken
  // off while the pointer is on its element, so the system's own tooltip never
  // shows, and put back when it leaves. After one tooltip, the next shows at once.
  import { onMount } from "svelte";
  import { on } from "svelte/events";
  import { nativeViews, notifyLayers, showThrough } from "../primitives/layers";
  import { placeTooltip, sides } from "./tooltipPlace";

  const DELAY = 450;
  /** Within this long of one hiding, the next shows without waiting. */
  const WARM = 400;

  /** What the bubble says. */
  let label = $state("");
  let rect = $state<DOMRect | null>(null);
  let place = $state<{ left: number; top: number; arrow: number; above: boolean } | null>(null);
  let bubble = $state<HTMLDivElement>();

  let anchor: HTMLElement | null = null;
  /** The anchor's title, taken off it; "" for text that is cut off. */
  let title = "";
  let timer = 0;
  let hiddenAt = -Infinity;
  let watch: MutationObserver | null = null;

  /** Hide the bubble; the title stays off while the pointer is still there. */
  function hide() {
    clearTimeout(timer);
    if (rect) hiddenAt = performance.now();
    rect = null;
    place = null;
  }

  /** Let go of the element: hide, and give it its title back. */
  function release() {
    hide();
    watch?.disconnect();
    watch = null;
    if (anchor?.isConnected && title && !anchor.hasAttribute("title")) anchor.setAttribute("title", title);
    anchor = null;
    title = "";
    label = "";
  }

  function show() {
    if (!anchor?.isConnected || !label) return release();
    rect = anchor.getBoundingClientRect();
  }

  /** The element cut off with an ellipsis that `target` is in, if any. */
  function cutOff(target: Element): HTMLElement | null {
    let el: Element | null = target;
    for (let up = 0; el && up < 3; up++, el = el.parentElement) {
      if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis") return el;
    }
    return null;
  }

  /** An icon-only button (has an `aria-label` and no visible text). */
  function iconButton(target: Element): HTMLElement | null {
    const btn = target.closest<HTMLElement>("button[aria-label]");
    if (!btn || btn.closest(".drawing, iframe")) return null;
    if ((btn.textContent ?? "").trim()) return null;
    return btn;
  }

  function over(e: PointerEvent) {
    const target = e.target instanceof Element ? e.target : null;
    if (anchor && target && anchor.contains(target)) return;
    release();
    if (!target) return;
    const next = target.closest<HTMLElement>("[title]") ?? iconButton(target) ?? cutOff(target);
    if (!next) return;
    anchor = next;
    title = next.getAttribute("title") ?? "";
    // Excalidraw names its buttons with titles, and a page needs one to be
    // named: taken off, and not shown.
    label = next.closest(".drawing, iframe") ? "" : (title || (!(next.textContent ?? "").trim() ? next.getAttribute("aria-label") : "") || next.textContent || "").trim();
    next.removeAttribute("title");
    if (!label) return;
    // A title changed while hovered (a count) is taken off too, and shown.
    watch = new MutationObserver(() => {
      if (!anchor?.hasAttribute("title")) return;
      title = label = anchor.title;
      anchor.removeAttribute("title");
    });
    watch.observe(next, { attributes: true, attributeFilter: ["title"] });
    timer = window.setTimeout(show, performance.now() - hiddenAt < WARM ? 0 : DELAY);
  }

  function out(e: PointerEvent) {
    if (!e.relatedTarget) release();
  }

  // Placed once drawn, when its size is known, the arrow pointing at the element.
  $effect(() => {
    if (!rect || !bubble || !label) return;
    const views = nativeViews(anchor ?? undefined);
    // Narrower where a website leaves it less room, which makes it taller.
    bubble.style.maxWidth = "";
    const room = sides(rect, bubble.offsetHeight, views, window.innerWidth);
    if (room.right - room.left < bubble.offsetWidth) bubble.style.maxWidth = `${Math.max(room.right - room.left, 80)}px`;
    place = placeTooltip(
      rect,
      { width: bubble.offsetWidth, height: bubble.offsetHeight },
      views,
      { width: window.innerWidth, height: window.innerHeight },
    );
  });

  // One of the copilot's may reach past it, over a website.
  $effect(() => {
    if (place && bubble) return showThrough(bubble);
  });
  $effect(() => {
    void place;
    notifyLayers();
  });

  onMount(() => {
    const opts = { capture: true, passive: true };
    const off = [
      on(document, "pointerover", over, opts),
      on(document, "pointerout", out, opts),
      on(document, "pointerdown", hide, opts),
      on(document, "keydown", hide, opts),
      on(document, "wheel", hide, opts),
      on(window, "blur", release),
      on(window, "orchid:native-enter", release),
    ];
    return () => {
      release();
      for (const stop of off) stop();
    };
  });
</script>

{#if rect}
  <div
    class="tooltip"
    class:above={place?.above}
    role="tooltip"
    bind:this={bubble}
    style:left="{place?.left ?? 0}px"
    style:top="{place?.top ?? 0}px"
    style:--arrow="{place?.arrow ?? 0}px"
    style:visibility={place ? "visible" : "hidden"}
  >
    {label}
  </div>
{/if}

<style>
  /* Theme-matched surface: dark in dark mode, light in light mode. */
  .tooltip {
    position: fixed;
    z-index: 1000;
    max-width: min(28rem, 90vw);
    width: max-content;
    padding: 5px 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-raised);
    color: var(--fg);
    font: 500 calc(12.5px * var(--ui-scale)) / 1.3 var(--font-ui);
    white-space: pre-line;
    overflow-wrap: anywhere;
    box-shadow: var(--shadow-menu);
    pointer-events: none;
    animation: appear 90ms ease-out;
  }
  .tooltip::before {
    content: "";
    position: absolute;
    bottom: 100%;
    left: calc(var(--arrow) - 6px);
    border: 6px solid transparent;
    border-top-width: 0;
    border-bottom-color: var(--bg-raised);
  }
  .tooltip.above::before {
    top: 100%;
    bottom: auto;
    border-top-width: 6px;
    border-bottom-width: 0;
    border-top-color: var(--bg-raised);
    border-bottom-color: transparent;
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .tooltip {
      animation: none;
    }
  }
</style>
