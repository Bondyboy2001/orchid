<script lang="ts" module>
  import type { IconName } from "./Icon.svelte";

  export interface SidebarTab<T extends string> {
    id: T;
    label: string;
    icon: IconName;
  }
</script>

<script lang="ts" generics="Tab extends string">
  // A sidebar's frame, the same on both sides: a draggable inner edge, a
  // title-bar strip with the panel tabs (when there is more than one), the
  // panel's own controls either side of a free space (in the strip when there
  // are no tabs, else in a row under them), then the panel itself. Its toggle
  // is in the panes' bar. What the panels hold is the caller's. Its panel is
  // built when it first opens; closed after that, it stays mounted but
  // hidden, so opening it again slides it in instead of building it anew; its
  // contents keep their open width while the column grows or shrinks.
  import { onMount, untrack, type Snippet } from "svelte";
  import type { Sidebar } from "../state/sidebar.svelte";
  import Icon from "./Icon.svelte";
  import Resizer from "./Resizer.svelte";

  let {
    sidebar,
    label,
    tabs,
    selected,
    start,
    actions,
    children,
    footer,
    hue,
  }: {
    sidebar: Sidebar<Tab>;
    /** Names the sidebar for assistive tech ("Sidebar", "Right sidebar"). */
    label: string;
    tabs: SidebarTab<Tab>[];
    /** The tab showing, when it isn't the sidebar's own (one not offered here). */
    selected?: Tab;
    /** What the strip shows before its free space; it may be cut short. */
    start?: Snippet;
    /** What the strip shows after its free space. */
    actions?: Snippet;
    children: Snippet;
    footer?: Snippet;
    /** The colour of what it holds (`data-hue`, app.css). */
    hue?: string;
  } = $props();
  /** The desk right of the copilot's card (--desk-gap, app.css). */
  const DESK_GAP = 8;
  const current = $derived(selected ?? sidebar.tab);
  // Its panel is first built when it first opens: a launch with it shut
  // builds none.
  let opened = $state(untrack(() => sidebar.open));
  $effect.pre(() => {
    if (sidebar.open) opened = true;
  });

  let bar: HTMLDivElement;
  let lead: HTMLSpanElement;
  let grow: HTMLSpanElement;
  let startEl = $state<HTMLDivElement>();
  /** `start` is cut no shorter than this. */
  const START_MIN = 110;

  // The sidebar is never narrower than its bar of tabs and button: measured
  // again as the sidebar or the tabs change (a PDF adds one), a frame later,
  // since a new width resizes what's observed.
  onMount(() => {
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const spare = startEl ? Math.max(0, startEl.offsetWidth - START_MIN) : 0;
        const fit = sidebar.shownWidth - grow.offsetWidth - lead.offsetWidth - spare + bar.scrollWidth - bar.clientWidth;
        if (fit !== sidebar.fit) sidebar.fit = fit;
      });
    });
    observer.observe(bar);
    for (const child of bar.children) observer.observe(child);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  });
</script>

<aside class="sidebar {sidebar.side}" class:closed={!sidebar.open} aria-label={label} data-hue={hue} inert={!sidebar.open}>
  <Resizer side={sidebar.side} width={sidebar.shownWidth} defaultWidth={sidebar.defaultWidth} onresize={(w, commit) => sidebar.resize(w, commit)} />
  <div class="clip">
    <div class="frame" style:width="{sidebar.shownWidth - (sidebar.side === 'right' ? DESK_GAP : 0)}px">
      <div class="bar" data-tauri-drag-region bind:this={bar}>
        <span class="lead" data-tauri-drag-region bind:this={lead}></span>
        {#if tabs.length > 1}
          <div class="tabs" role="tablist" aria-label={label}>
            {#each tabs as tab (tab.id)}
              <button
                role="tab"
                class="icon-button"
                aria-label={tab.label}
                aria-selected={current === tab.id}
                onpointerdown={(e) => {
                  if (e.button === 0) sidebar.show(tab.id);
                }}
                onclick={() => sidebar.show(tab.id)}
              >
                <Icon name={tab.icon} />
              </button>
            {/each}
          </div>
        {/if}
        {#if start}<div class="start" bind:this={startEl}>{@render start()}</div>{/if}
        <span class="grow" data-tauri-drag-region bind:this={grow}></span>
        {#if tabs.length <= 1}{@render actions?.()}{/if}
      </div>
      {#if tabs.length > 1 && actions}
        <div class="controls">
          <span class="grow"></span>
          {@render actions?.()}
        </div>
      {/if}
      {#if opened}
        {@render children()}
        {@render footer?.()}
      {/if}
    </div>
  </div>
</aside>

<style>
  .sidebar {
    position: relative;
    grid-row: 1;
    min-width: 0;
    min-height: 0;
    contain: style;
    background: var(--bg-sidebar);
    /* A deeper shade than the page, so selection and faint text are
       re-tuned to stay visible on it. */
    --accent-soft: color-mix(in srgb, var(--accent) 16%, var(--bg-sidebar));
    --fg-faint: color-mix(in srgb, var(--fg-muted) 82%, var(--bg-sidebar));
  }
  /* The copilot's: a card on the desk, as a file is. */
  .right .frame {
    top: 6px;
    bottom: var(--desk-gap);
    overflow: clip;
    border-radius: var(--radius-card);
    background: var(--bg);
    --accent-soft: var(--hue-tint);
  }
  .right .bar {
    position: relative;
    height: calc(var(--bar-height) - 2px);
    background: var(--hue-tint);
  }
  /* Hidden once it has finished sliding shut; shown at once as it opens. */
  .sidebar.closed {
    visibility: hidden;
    transition: visibility 0s var(--sidebar-slide, 0s);
  }
  /* Its contents skipped too, not just unseen: a reply streaming into a
     shut copilot was still laid out and animated. Opening it scrolls the
     chat to its end, which lays it out afresh. */
  .sidebar.right.closed {
    position: absolute;
    top: 0;
    left: 0;
    width: 0;
    height: 100%;
    transition: none;
    content-visibility: hidden;
  }
  .clip {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }
  .frame {
    position: absolute;
    top: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
  }
  .left .frame {
    right: 0;
  }
  .right .frame {
    left: 0;
  }
  /* The title-bar strip. On the left there is room for the window's traffic
     lights. */
  .bar {
    height: var(--bar-height);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .left .bar {
    padding: 0 8px 0 var(--traffic-lights);
  }
  .right .bar {
    padding: 0 8px;
  }
  .start {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
  }
  .controls {
    height: calc(var(--row) * var(--ui-scale));
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 8px;
  }
  .grow {
    flex: 1;
    align-self: stretch;
  }
  /* On the left the tabs are centred on the sidebar. The space after them
     starts as wide as the traffic lights' room before them, so they sit in
     the middle when there's room, and when there isn't only that space
     gives way: they move right rather than under the traffic lights. */
  .lead {
    display: none;
  }
  .left .lead {
    display: block;
    flex: 1 1 0;
    align-self: stretch;
  }
  .left .grow {
    flex: 1 1 calc(var(--traffic-lights) - 8px);
  }
  /* Level with the traffic lights and the panes' tabs and buttons. */
  .tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    margin-top: 6px;
    /* Never squeezed: the sidebar is as wide as they need. */
    flex-shrink: 0;
  }
</style>
