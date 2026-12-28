<script lang="ts">
  // A session option's picker (model, mode, …): a small button showing the
  // current choice, opening a themed list centred above it, as wide as its
  // longest choice (up to the row it sits in); long lists can be filtered by
  // typing.
  import { tick } from "svelte";
  import { choices as allChoices, type ConfigChoice, type ConfigOption } from "../../agent/acp";
  import Icon from "../Icon.svelte";
  import { ListPopup } from "../listPopup.svelte";

  let {
    option,
    choices = allChoices(option),
    strong = false,
    below = false,
    disabled = false,
    onopen,
    onchoose,
  }: {
    option: ConfigOption;
    choices?: ConfigChoice[];
    /** Full-strength text rather than muted (the model). */
    strong?: boolean;
    below?: boolean;
    disabled?: boolean;
    onopen?: () => void;
    onchoose: (value: string) => void;
  } = $props();

  const picker = new ListPopup();
  let query = $state("");
  let popup = $state<HTMLDivElement>();
  /** Horizontal offset (local CSS px) from centred over the picker so the popup stays inside its bounds. */
  let shift = $state(0);
  let widest = $state<number>();
  let tallest = $state<number>();
  /** Hidden for the first microtask while bounds and shift are measured so it never flashes off-screen. */
  let placed = $state(false);

  const value = $derived(option.currentValue);
  const current = $derived(allChoices(option).find((c) => c.value === value));
  const label = $derived(current?.name ?? value);
  const searchable = $derived(allChoices(option).length > 8);
  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const matches = (c: ConfigChoice) => c.name.toLowerCase().includes(q) || c.value.toLowerCase().includes(q);
    return q ? choices.filter(matches) : choices;
  });

  function rowElement(): HTMLElement | null {
    return picker.root?.closest<HTMLElement>(".controls") ?? picker.root?.parentElement ?? null;
  }

  /** Intersect the viewport with every clipping ancestor around `el`. */
  function clipBounds(el: HTMLElement, margin = 8) {
    let left = margin;
    let right = window.innerWidth - margin;
    let top = margin;
    let bottom = window.innerHeight - margin;
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const contain = style.contain || "";
      const clips = contain.includes("paint") || contain.includes("strict") || contain.includes("content");
      const clipsX = clips || style.overflowX !== "visible";
      const clipsY = clips || style.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const rect = node.getBoundingClientRect();
      if (clipsX) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      if (clipsY) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
    }
    return { left, right, top, bottom };
  }

  async function toggle() {
    if (picker.open) return void (picker.open = false);
    onopen?.();
    query = "";
    shift = 0;
    placed = false;
    await picker.show(choices.findIndex((c) => c.value === value));
    if (!picker.open || !popup) return;
    place(true);
    await tick();
    if (!picker.open || !popup) return;
    place(false);
    placed = true;
    picker.focus();
  }

  /** Keep the popup inside the row, clipping ancestors, and viewport. */
  function place(measureLimits: boolean) {
    const root = picker.root;
    if (!root || !popup) return;
    const rowEl = rowElement();
    const row = rowEl?.getBoundingClientRect();
    if (!row) return;
    const rootRect = root.getBoundingClientRect();
    const scale = root.offsetWidth ? rootRect.width / root.offsetWidth : 1;
    const clip = clipBounds(root);
    const minLeft = Math.max(row.left, clip.left);
    const maxRight = Math.min(row.right, clip.right);
    if (maxRight <= minLeft) return;

    if (measureLimits) {
      const nextWidest = Math.floor((maxRight - minLeft) / scale);
      if (widest === undefined || Math.abs(nextWidest - widest) >= 1) widest = nextWidest;

      const panel = !below ? root.closest(".copilot")?.getBoundingClientRect() : null;
      const minTop = panel ? Math.max(clip.top, panel.top) : clip.top;
      const gap = 4 * scale;
      const availH = below ? clip.bottom - (rootRect.bottom + gap) : rootRect.top - gap - minTop;
      const nextTallest = Math.max(80, Math.floor(availH / scale));
      if (tallest === undefined || Math.abs(nextTallest - tallest) >= 1) tallest = nextTallest;
    }

    const popupW = popup.getBoundingClientRect().width;
    const center = rootRect.left + rootRect.width / 2;
    const left0 = center - popupW / 2;
    const right0 = center + popupW / 2;
    const dx = left0 < minLeft ? minLeft - left0 : right0 > maxRight ? maxRight - right0 : 0;
    const nextShift = Math.round(dx / scale);
    if (Math.abs(nextShift - shift) >= 1) shift = nextShift;
  }

  // Re-clamp whenever the popup's contents change (async model survey, typing
  // to filter) or its container / window resizes.
  $effect(() => {
    if (!picker.open || !popup) return;
    const el = popup;
    const rowEl = rowElement();
    const onResize = () => place(true);
    const onScroll = (e: Event) => {
      if (el.contains(e.target as Node)) return;
      place(true);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        const containerChanged = rowEl ? entries.some((e) => e.target === rowEl) : false;
        place(containerChanged);
      });
      observer.observe(el);
      if (rowEl) observer.observe(rowEl);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      observer?.disconnect();
    };
  });

  function choose(picked: string) {
    if (picked !== value) onchoose(picked);
    picker.close();
  }
</script>

<svelte:window onpointerdown={picker.onpointerdown} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="picker" bind:this={picker.root} onkeydown={picker.onkeydown}>
  <button class="current" {disabled} class:strong aria-haspopup="listbox" aria-expanded={picker.open} onclick={toggle}>
    <span class="label">{label}</span>
  </button>
  {#if picker.open}
    <div
      class="popup"
      class:below
      bind:this={popup}
      style:--shift="{shift}px"
      style:--popup-max-w={widest ? `${widest}px` : null}
      style:max-height={tallest ? `${tallest}px` : null}
      style:visibility={placed ? null : "hidden"}
      role="dialog"
      aria-label={option.name}
    >
      {#if searchable}
        <input bind:this={picker.input} bind:value={query} placeholder="Search {option.name.toLowerCase()}s" aria-label="Search {option.name.toLowerCase()}s" oninput={() => (picker.selected = 0)} />
      {/if}
      <ul bind:this={picker.list} role="listbox" aria-label={option.name}>
        {#each shown as choice, i (choice.value)}
          <li>
            <button role="option" aria-selected={choice.value === value} class:selected={i === picker.selected} onclick={() => choose(choice.value)} onpointermove={() => (picker.selected = i)}>
              <span class="name">{choice.name}</span>
              {#if choice.value === value}<span class="check"><Icon name="check" /></span>{/if}
            </button>
          </li>
        {:else}
          <li class="none">No matches</li>
        {/each}
      </ul>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
    min-width: 0;
  }
  .current {
    display: flex;
    align-items: center;
    gap: 3px;
    max-width: 100%;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
    cursor: pointer;
  }
  .current:disabled { opacity: 0.55; cursor: default; }
  .current:enabled:hover,
  .current:enabled[aria-expanded="true"] {
    color: var(--accent);
  }
  .current.strong {
    color: var(--fg);
  }
  .label {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .popup {
    position: absolute;
    z-index: 20;
    bottom: calc(100% + 4px);
    left: 50%;
    transform: translateX(calc(-50% + var(--shift, 0px)));
    width: max-content;
    min-width: min(max(220px, 100%), var(--popup-max-w, 92vw));
    max-width: var(--popup-max-w, 92vw);
    display: flex;
    flex-direction: column;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    overflow: hidden;
  }
  .popup.below { top: calc(100% + 4px); bottom: auto; }
  input:not([type]) {
    flex-shrink: 0;
    min-width: 0;
    margin: var(--list-pad) var(--list-pad) 0;
    height: calc(var(--field) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg);
    font: inherit;
    outline: none;
  }
  input:not([type]):focus {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: var(--list-pad);
    min-height: 0;
    max-height: 280px;
    overflow-y: auto;
    scrollbar-width: thin;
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
    color: var(--fg);
  }
  li button.selected,
  li button:focus-visible {
    background: var(--accent-soft);
    outline: none;
  }
  li button[aria-selected="true"] {
    font-weight: 600;
  }
  .check {
    display: flex;
    margin-left: auto;
    color: var(--accent);
  }
  .name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .none {
    padding: 6px 8px;
    font-size: calc(12px * var(--ui-scale));
    color: var(--fg-muted);
  }
</style>
