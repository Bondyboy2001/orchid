<script lang="ts" module>
  /** Entries folded or unfolded by hand, by file path (kept while Orchid
   *  runs); the rest keep their default, which is folded. */
  const folds: Record<string, Record<string, boolean>> = $state({});

  /** One entry: a note's heading, or a PDF's bookmark. `at` is where it is
   *  (a line, or a page), never less than the entry before's. */
  export interface OutlineEntry {
    level: number;
    text: string;
    at: number;
    /** Optional right-aligned metadata (e.g. a PDF bookmark's page number). */
    meta?: string;
  }
</script>

<script lang="ts">
  // An outline, the same for a note's headings and a PDF's bookmarks.
  // Clicking an entry goes to it and, if it has entries under it, folds or
  // unfolds them. Every such entry starts folded, except a lone top one (the
  // title), which never folds. The entry you're in is highlighted.
  import { SvelteSet } from "svelte/reactivity";
  import Icon from "./Icon.svelte";

  let {
    path,
    entries,
    here: at,
    onchoose,
  }: {
    /** Whose outline: folds are kept per file. */
    path: string;
    entries: OutlineEntry[];
    /** Where you are (a line, a page), or null. */
    here: number | null;
    onchoose: (index: number) => void;
  } = $props();

  const INDENT = 14;
  const set = $derived(folds[path] ?? {});

  /** Each entry with how deep it sits under the ones above it (a skipped
   *  level, an H3 straight under an H1, indents one step, not two), the
   *  entry it sits under, and whether it has entries under it. Keyed by
   *  level and text (and which of its kind), so folds survive typing. */
  const tree = $derived.by(() => {
    const open: { level: number; index: number }[] = [];
    const seen = new Map<string, number>();
    const out = entries.map((entry, index) => {
      while (open.length && open[open.length - 1].level >= entry.level) open.pop();
      const id = `${entry.level}:${entry.text}`;
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      const row = { entry, key: `${id}#${n}`, depth: open.length, up: open.length ? open[open.length - 1].index : -1, parent: false };
      open.push({ level: entry.level, index });
      return row;
    });
    out.forEach((row, i) => (row.parent = (out[i + 1]?.depth ?? 0) > row.depth));
    return out;
  });
  /** A lone top entry with others under it is the title: always open, and
   *  not an indent step for the rest. */
  const title = $derived(tree.length > 1 && tree[0].parent && tree.every((r, i) => i === 0 || r.depth > 0) ? 0 : -1);
  const canFold = (i: number) => tree[i].parent && i !== title;
  const isFolded = (i: number) => canFold(i) && (set[tree[i].key] ?? true);
  const hidden = $derived(tree.map((r) => {
    for (let up = r.up; up !== -1; up = tree[up].up) if (isFolded(up)) return true;
    return false;
  }));

  // Reserve space for distant groups and fill them just before they
  // scroll into view. Keep visited groups so wrapped titles retain their
  // measured heights and keyboard focus survives scrolling.
  const GROUP = 48;
  const visible = $derived(tree.map((_, i) => i).filter((i) => !hidden[i]));
  const groups = $derived(Array.from({ length: Math.ceil(visible.length / GROUP) }, (_, i) =>
    visible.slice(i * GROUP, (i + 1) * GROUP)));
  const drawn = $derived.by(() => {
    void path;
    return new SvelteSet<number>([0]);
  });
  function nearList(el: HTMLElement, group: number) {
    if (typeof IntersectionObserver === "undefined") {
      drawn.add(group);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) drawn.add(group);
    }, { root: el.parentElement, rootMargin: "600px 0px" });
    observer.observe(el);
    return { destroy: () => observer.disconnect() };
  }

  /** The entry last clicked, and whose outline it was in. */
  let chosen = $state<{ path: string; index: number } | null>(null);

  /** The entry you're in, or the nearest one showing above it. Entries at
   *  the same place (bookmarks on one page) can't be told apart by where you
   *  are, so among them the one clicked is the one you're in. */
  const here = $derived.by(() => {
    if (at == null) return -1;
    let i = -1;
    let end = tree.length;
    while (end - i > 1) {
      const mid = (end + i) >> 1;
      if (tree[mid].entry.at <= at) i = mid;
      else end = mid;
    }
    const c = chosen?.path === path ? chosen.index : -1;
    if (i !== -1 && c !== -1 && c < tree.length && tree[c].entry.at === tree[i].entry.at) i = c;
    while (i !== -1 && hidden[i]) i = tree[i].up;
    return i;
  });
  const above = $derived.by(() => {
    const out = new Set<number>();
    if (here !== -1) for (let up = tree[here].up; up !== -1; up = tree[up].up) out.add(up);
    return out;
  });

  const foldable = $derived(tree.map((_, i) => i).filter(canFold));
  const allFolded = $derived(foldable.length > 0 && foldable.every(isFolded));

  function setFolds(indices: number[], fold: boolean) {
    const next = { ...set };
    for (const i of indices) next[tree[i].key] = fold;
    folds[path] = next;
  }

  function choose(i: number) {
    chosen = { path, index: i };
    if (canFold(i)) setFolds([i], !isFolded(i));
    onchoose(i);
  }
</script>

{#if foldable.length}
  <div class="toolbar">
    {#if allFolded}
      <button class="fold-all" aria-label="Expand all headings" onclick={() => setFolds(foldable, false)}><Icon name="expand-all" /></button>
    {:else}
      <button class="fold-all" aria-label="Collapse all headings" onclick={() => setFolds(foldable, true)}><Icon name="collapse-all" /></button>
    {/if}
  </div>
{/if}
<ul>
  {#each groups as rows, group (group)}
    {#if drawn.has(group)}
      {#each rows as i, offset (i)}
        {@const { entry, depth } = tree[i]}
        {@const indent = Math.max(0, depth - (title === -1 ? 0 : 1))}
        <li
          aria-posinset={group * GROUP + offset + 1}
          aria-setsize={visible.length}
          class="h{Math.min(entry.level, 6)}"
          class:title={i === title}
          class:section={indent === 0 && i !== title}
          class:nested={indent > 0}
          class:here={i === here}
          class:above={above.has(i)}
          style:--indent="{indent * INDENT}px"
        >
          <button class="heading" tabindex="0" aria-expanded={canFold(i) ? !isFolded(i) : undefined} onmousedown={(e) => e.preventDefault()} onclick={() => choose(i)}>
            {#if canFold(i)}<span class="chevron" aria-hidden="true"><Icon name="chevron-right" /></span>{/if}
            <span class="text">{entry.text}</span>
            {#if entry.meta}<span class="page" aria-hidden="true">{entry.meta}</span>{/if}
          </button>
        </li>
      {/each}
    {:else}
      {@const sections = rows.filter((i) => i !== title && tree[i].depth === (title === -1 ? 0 : 1)).length}
      <li aria-hidden="true" use:nearList={group} style:height="calc({rows.length} * var(--row) * var(--ui-scale) + {sections * 6}px)"></li>
    {/if}
  {/each}
</ul>

<style>
  /* The module's own icon button (the app's look, from its tokens). */
  .fold-all {
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-md, 6px);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .fold-all:hover {
    color: var(--fg);
  }
  .fold-all:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .toolbar {
    display: flex;
    justify-content: flex-end;
    padding: var(--list-pad) var(--list-pad) 0;
    flex-shrink: 0;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 2px var(--list-pad) 12px;
    overflow-y: auto;
  }
  li {
    position: relative;
  }
  /* Sections are spaced apart; what's under them sits close. */
  .section {
    padding-top: 6px;
  }
  .title + .section {
    padding-top: 4px;
  }
  /* One faint guide beside nested headings, accent beside the current one.
     It runs down from the parent's chevron, clear of the entry's own. */
  .nested::before {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(var(--indent) - 3px);
    width: 1px;
    background: color-mix(in srgb, var(--fg) 16%, transparent);
  }
  .nested.here::before {
    width: 2px;
    background: var(--accent);
  }
  .here > .heading {
    background: var(--accent-soft);
  }
  .heading {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    text-align: left;
    padding: 4px var(--row-pad) 4px calc(var(--indent) + 18px * var(--ui-scale) + 8px);
    cursor: pointer;
    color: var(--fg-muted);
  }
  /* The space above a section is still its entry's, so the pointer is never
     between two. */
  li:hover > .heading {
    color: var(--accent);
  }
  .heading:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  /* Long headings wrap to a second line before they are cut. */
  .text {
    flex: 1;
    min-width: 0;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .page {
    flex-shrink: 0;
    margin-left: auto;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    color: var(--fg-faint);
  }
  li:hover > .heading .page,
  .here > .heading .page {
    color: var(--fg-muted);
  }
  /* A cue only: the whole heading folds. It hangs left of the text. */
  .chevron {
    position: absolute;
    /* Centred on the first line: the row less the chevron, halved. */
    top: calc(7px * var(--ui-scale));
    left: calc(var(--indent) + 2px);
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(18px * var(--ui-scale));
    height: calc(18px * var(--ui-scale));
    color: var(--fg-faint);
    pointer-events: none;
  }
  .chevron :global(svg) {
    transition: transform 0.12s;
  }
  .heading[aria-expanded="true"] .chevron :global(svg) {
    transform: rotate(90deg);
  }
  li:hover > .heading .chevron {
    color: var(--accent);
  }
  .heading:focus-visible .chevron {
    color: var(--fg);
  }
  .title .heading {
    color: var(--fg);
    font-weight: 600;
  }
  .section .heading {
    color: var(--fg);
    font-weight: 500;
  }
  .above .heading {
    color: var(--fg);
    font-weight: 600;
  }
  .here .heading {
    color: var(--fg);
    font-weight: 600;
  }
</style>
