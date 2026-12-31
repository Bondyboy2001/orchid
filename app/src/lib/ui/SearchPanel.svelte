<script lang="ts">
  // The search state lives in the app (`app.search`), so the query, results
  // and scroll position are still there after switching to Files and back.
  // Down from the field goes into the results; up from the first comes back.
  import { otherKey, primaryKey } from "../platform";
  import { onMount, tick } from "svelte";
  import type { ExactSearch, SearchHit } from "../ipc";
  import type { Orchid } from "../app.svelte";
  import { isPdf } from "../paths";
  import { searchable } from "../state/panels.svelte";
  import Icon from "./Icon.svelte";
  import PathIcon from "./PathIcon.svelte";
  import Snippet from "./Snippet.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import { snippetRuns } from "@orchid/shared/snippet";

  const OPTIONS = [
    ["matchCase", "Match case", "Aa"],
    ["wholeWord", "Whole word", "ab"],
    ["regex", "Regex", ".*"],
  ] as const satisfies readonly (readonly [keyof ExactSearch, string, string])[];

  let { app }: { app: Orchid } = $props();
  const search = $derived(app.search);
  let input: HTMLInputElement;
  let replaceInput = $state<HTMLInputElement>();
  let list: HTMLUListElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onMount(() => {
    input.focus();
    list.scrollTop = search.scrollTop;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fillViewport);
    resize?.observe(list);
    return () => {
      resize?.disconnect();
      clearTimeout(timer);
    };
  });

  function onInput(event: Event) {
    clearTimeout(timer);
    const value = input.value;
    const edit = event instanceof InputEvent ? event : null;
    // At once, unless a slow scan is still running or a letter is being composed.
    if (!value || edit?.inputType === "insertFromPaste" || (!search.running && !edit?.isComposing)) void search.run(value);
    else timer = setTimeout(() => void search.run(value), 50);
  }

  /** A note opens at the hit's line; a PDF at its page. */
  function openHit(path: string, line: number, newTab: boolean) {
    app.open(path, isPdf(path) ? { newTab, page: line + 1 } : { newTab, line });
  }

  /** The matches listed under a file's first, until the rest are asked for. */
  const FEW = $derived(search.tasks ? 7 : 2);
  const listed = (hit: SearchHit) => (search.expanded.has(hit.path) ? hit.more : hit.more.slice(0, FEW));
  /** Show all of `hit`'s matches, on to the first of those just added. */
  async function expand(hit: SearchHit, button: HTMLElement) {
    const at = rows().indexOf(button as HTMLButtonElement);
    search.expanded.add(hit.path);
    await tick();
    rows()[at]?.focus({ preventScroll: true });
  }

  type Scope = "all" | "notes" | "pdfs";
  const scope = $derived<Scope>(search.scope);
  function setScope(next: Scope) {
    if (next === scope) return;
    list.scrollTop = search.scrollTop = 0;
    search.scope = next;
  }
  const counts = $derived.by(() => {
    let notes = 0, pdfs = 0;
    for (const h of search.hits) {
      if (isPdf(h.path)) pdfs++;
      else notes++;
    }
    return { all: search.hits.length, notes, pdfs };
  });
  const filteredHits = $derived.by(() => {
    if (scope === "all") return search.hits;
    if (scope === "pdfs") return search.hits.filter((h) => isPdf(h.path));
    return search.hits.filter((h) => !isPdf(h.path));
  });

  const PAGE = 24;
  // Keep the window as more hits stream in. Restore enough rows for a
  // saved scroll position when returning from another sidebar tab.
  let shownLimit = $derived.by(() => {
    void search.query;
    void scope;
    return search.scrollTop > 0 ? Infinity : PAGE;
  });
  const visibleHits = $derived(filteredHits.length > shownLimit ? filteredHits.slice(0, shownLimit) : filteredHits);

  function fillViewport() {
    if (shownLimit < filteredHits.length && list.clientHeight > 0 &&
        list.scrollTop + list.clientHeight >= list.scrollHeight - 240) {
      shownLimit += PAGE;
    }
  }

  $effect(() => {
    if (visibleHits.length < filteredHits.length) {
      const frame = requestAnimationFrame(fillViewport);
      return () => cancelAnimationFrame(frame);
    }
  });

  // A new search starts at the top; the last one's rows may still be listed.
  $effect(() => {
    void search.query;
    if (search.running && search.scrollTop === 0) list.scrollTop = 0;
  });

  function onScroll() {
    search.scrollTop = list.scrollTop;
    fillViewport();
  }

  const rows = () => [...list.querySelectorAll<HTMLButtonElement>("button:not(.replace-one)")];

  /** How many lines of `hit` match (the core stops at 101). */
  const matches = (hit: SearchHit) => (hit.more.length >= 100 ? "100+" : String(hit.more.length + 1));

  /** Open the Replace row: the search is exact from then on, so what's
   *  listed is what will change. */
  async function startReplacing() {
    clearTimeout(timer);
    search.toggleReplace(input.value);
    await tick();
    replaceInput?.focus();
  }
  function stopReplacing() {
    clearTimeout(timer);
    search.toggleReplace(input.value);
    search.replacement = "";
    input.focus();
  }
  let replacing = $state(false);
  async function replace(only: string | null = null) {
    if (replacing) return;
    clearTimeout(timer);
    replacing = true;
    try {
      if (search.query !== input.value) await search.run(input.value);
      await app.replaceMatches(only);
    } catch (e) {
      app.notify(errorMessage(e));
    } finally {
      replacing = false;
    }
  }

  function inputKey(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" || e.isComposing || !rows().length) return;
    e.preventDefault();
    rows()[0].focus();
  }

  /** A row's keys: arrows go between the rows, ↵ does `enter`. */
  function hitKey(e: KeyboardEvent & { currentTarget: HTMLButtonElement }, enter: (newTab: boolean) => void) {
    if (e.isComposing || otherKey(e) || e.altKey || (primaryKey(e) && e.key !== "Enter")) return;
    const at = rows().indexOf(e.currentTarget);
    if (e.key === "ArrowDown") {
      if (at + 1 >= rows().length && shownLimit < filteredHits.length) {
        shownLimit = Math.min(filteredHits.length, shownLimit + PAGE);
        queueMicrotask(() => rows()[at + 1]?.focus());
      } else rows()[at + 1]?.focus();
    } else if (e.key === "ArrowUp") (at > 0 ? rows()[at - 1] : input).focus();
    else if (e.key === "Escape") input.focus();
    else if (e.key === "Enter") enter(primaryKey(e));
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<section class="search" aria-label="Search">
  <label class="field">
    <!-- Replace changes notes, so it isn't offered over a list of tasks. -->
    {#if search.tasks}
      <Icon name="search" />
    {:else}
      <button class="expander" aria-label="Replace" aria-expanded={search.replacing} onclick={() => (search.replacing ? stopReplacing() : void startReplacing())}><Icon name="chevron-right" /></button>
    {/if}
    <input
      bind:this={input}
      type="search"
      placeholder="Search…"
      aria-label="Search vault"
      spellcheck="false"
      autocomplete="off"
      autocorrect="off"
      autocapitalize="off"
      value={search.query}
      oninput={onInput}
      onkeydown={inputKey}
    />
    {#if search.query}
      <button class="clear" aria-label="Clear search" onclick={() => { clearTimeout(timer); void search.run(""); input.focus(); }}><Icon name="x" /></button>
    {/if}
    {#each OPTIONS as [option, label, sign] (option)}
      <button class="option" aria-label={label} aria-pressed={search.options[option]} onclick={() => { clearTimeout(timer); search.toggle(option, input.value); input.focus(); }}><span class={option}>{sign}</span></button>
    {/each}
  </label>
  {#if search.replacing}
    <label class="field replace">
      <Icon name="replace" />
      <input
        bind:this={replaceInput}
        type="text"
        placeholder="Replace with…"
        aria-label="Replace with"
        spellcheck="false"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        value={search.replacement}
        oninput={(e) => (search.replacement = e.currentTarget.value)}
        onkeydown={(e) => {
          if (e.isComposing) return;
          if (e.key === "Enter") void replace();
          else if (e.key === "Escape") stopReplacing();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      {#if search.hits.length}<button class="all" disabled={replacing} onclick={(e) => (e.preventDefault(), void replace())}>Replace all</button>{/if}
    </label>
  {:else if search.tasks}
    <p class="listed">Tasks still to do</p>
  {/if}
  {#if search.hits.length > 0 && counts.pdfs > 0}
    <div class="scopes" role="tablist" aria-label="Filter results">
      {#each [["all", "All"], ["notes", "Notes"], ["pdfs", "PDFs"]] as const as [id, label] (id)}
        {#if id === "all" || counts[id] > 0}
          <button
            role="tab"
            aria-selected={scope === id}
            class:active={scope === id}
            onclick={() => setScope(id)}
          >
            {label} <span class="count">{counts[id]}</span>
          </button>
        {/if}
      {/each}
    </div>
  {/if}
  {#if search.error}
    <p class="note error">{search.error}</p>
  {:else if search.query && !search.running && filteredHits.length === 0}
    {@const tooShort = !(search.options.matchCase || search.options.wholeWord || search.options.regex) && !searchable(search.query)}
    <p class="note">{tooShort ? "Type at least 2 characters" : "No matches"}</p>
  {/if}
  {#snippet excerpt(path: string, text: string, section: string | undefined)}
    {#if search.tasks}
      <!-- The match is only the box and the letter after it. -->
      <span class="task"><Icon name="square" /><Snippet text={text.replace(/[\u0002\u0003]/g, "")} /></span>
    {:else}
      {@const { runs, callout } = snippetRuns(text)}
      <!-- A title that repeats the note's name says nothing new. -->
      {@const over = callout ? callout.charAt(0).toUpperCase() + callout.slice(1) : section === app.vault.label(path) ? undefined : section}
      {#if over}<span class="over">{over}</span>{/if}
      <Snippet {runs} />
    {/if}
  {/snippet}
  <ul bind:this={list} onscroll={onScroll}>
    {#each visibleHits as hit, at (hit.path)}
      <li aria-posinset={at + 1} aria-setsize={filteredHits.length}>
        <button onclick={(e) => openHit(hit.path, hit.line, primaryKey(e))} onkeydown={(e) => hitKey(e, (tab) => openHit(hit.path, hit.line, tab))}>
          <span class="head"><PathIcon {app} path={hit.path} /><span class="title">{app.vault.label(hit.path)}</span><span class="matches">{matches(hit)}</span></span>
          {@render excerpt(hit.path, hit.snippet, hit.section)}
        </button>
        {#if search.replacing}<button class="replace-one" disabled={replacing} onclick={() => void replace(hit.path)}>Replace</button>{/if}
        {#each listed(hit) as other (other.line)}
          <button onclick={(e) => openHit(hit.path, other.line, primaryKey(e))} onkeydown={(e) => hitKey(e, (tab) => openHit(hit.path, other.line, tab))}>{@render excerpt(hit.path, other.snippet, other.section)}</button>
        {/each}
        {#if hit.more.length > listed(hit).length}
          <button class="rest" onclick={(e) => expand(hit, e.currentTarget)} onkeydown={(e) => hitKey(e, () => expand(hit, e.currentTarget))}>{hit.more.length - FEW} more</button>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .search {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  /* The field as Settings' search has it: the theme's accent when focused,
     and its own clear button rather than the system's. */
  .field {
    display: flex;
    align-items: center;
    gap: var(--gap);
    height: calc(var(--field) * var(--ui-scale));
    margin: var(--list-pad) var(--list-pad) 8px;
    padding: 0 4px 0 var(--row-pad);
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg-muted);
    flex-shrink: 0;
  }
  .field:focus-within {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
    color: var(--accent);
  }
  input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    outline: none;
  }
  input::-webkit-search-cancel-button {
    display: none;
  }
  .clear,
  .option,
  .expander {
    display: grid;
    place-items: center;
    width: calc(20px * var(--ui-scale));
    height: calc(20px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
  }
  /* As in the find bars (FindBar.svelte): muted when off, the accent when on. */
  .option {
    flex-shrink: 0;
    font: 600 calc(var(--type-xs) * var(--ui-scale))/1 var(--font-ui);
  }
  .wholeWord {
    padding-bottom: 1px;
    box-shadow: inset 0 -1.5px 0 currentColor;
  }
  .regex {
    font: 600 calc(var(--type-sm) * var(--ui-scale))/1 var(--font-mono);
    letter-spacing: -0.5px;
  }
  .option:hover,
  .expander:hover {
    color: var(--fg);
  }
  /* As wide as the icon it stands in for, so the words don't move. */
  .expander {
    flex-shrink: 0;
    width: var(--icon-size);
  }
  .expander[aria-expanded="true"] :global(svg) {
    transform: rotate(90deg);
  }
  .replace {
    margin-top: 0;
  }
  .all {
    flex-shrink: 0;
    padding: 2px 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--chip);
    box-shadow: var(--chip-shadow);
    color: var(--accent);
    font: inherit;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
    cursor: pointer;
  }
  .all:disabled {
    opacity: 0.5;
  }
  .listed {
    margin: 0 var(--list-pad) 6px;
    padding: 0 var(--row-pad);
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
  }
  .scopes {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 0 var(--list-pad) 6px;
    flex-shrink: 0;
  }
  .scopes button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    cursor: pointer;
  }
  .scopes button:hover {
    color: var(--fg);
  }
  .scopes button.active {
    color: var(--accent);
  }
  .scopes .count {
    opacity: 0.7;
  }
  .option[aria-pressed="true"] {
    color: var(--accent);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0 var(--list-pad);
    overflow-y: auto;
  }
  li {
    position: relative;
  }
  li + li {
    margin-top: 6px;
  }
  li button {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    border: 0;
    background: none;
    text-align: left;
    padding: 6px var(--row-pad);
    border-radius: var(--radius-md);
    cursor: pointer;
  }
  li button:hover {
    color: var(--accent);
  }
  /* The hit the keyboard is on. */
  li button:focus-visible {
    background: var(--bg);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--gap);
    padding-bottom: 1px;
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: var(--fg);
  }
  .matches {
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  /* What's under the file's name lines up with it. */
  li button:not(.replace-one) > :global(:not(.head)),
  .rest {
    margin-left: calc(var(--icon-size) + var(--gap));
  }
  .rest {
    width: auto;
  }
  .over {
    color: var(--accent);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
  }
  .task {
    display: flex;
    align-items: baseline;
    gap: 6px;
    color: var(--fg-muted);
  }
  .task > :global(svg) {
    flex-shrink: 0;
    transform: translateY(3px);
  }
  li .replace-one {
    position: absolute;
    top: 3px;
    right: 2px;
    width: auto;
    min-height: calc(24px * var(--ui-scale));
    padding: 0 8px;
    background: var(--bg-raised);
    box-shadow: var(--chip-shadow);
    color: var(--accent);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
    opacity: 0;
  }
  li:hover .replace-one,
  li .replace-one:focus-visible {
    opacity: 1;
  }
  .rest {
    color: var(--accent);
  }
  /* Empty states are centred, as everywhere in Orchid. */
  .note {
    color: var(--fg-muted);
    padding: 0 12px;
    text-align: center;
  }
  .error {
    color: var(--danger);
  }
</style>
