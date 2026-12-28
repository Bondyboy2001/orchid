<script lang="ts">
  import { onDestroy } from "svelte";
  import Icon from "./Icon.svelte";

  let {
    query = $bindable(""),
    matchCase = $bindable(false),
    wholeWord = $bindable(false),
    regexp = $bindable(),
    label,
    status,
    hasMatches,
    onfind,
    onclose,
  }: {
    query: string;
    matchCase: boolean;
    wholeWord: boolean;
    /** Left out: no Regex toggle. */
    regexp?: boolean;
    label: string;
    status: string;
    hasMatches: boolean;
    onfind: (type: "" | "again", previous?: boolean) => void;
    onclose: () => void;
  } = $props();

  let findInput = $state<HTMLInputElement | null>(null);
  let findTimer: ReturnType<typeof setTimeout> | undefined;

  onDestroy(() => clearTimeout(findTimer));

  export function focus() {
    findInput?.focus();
    findInput?.select();
  }

  function trigger(type: "" | "again", previous = false) {
    clearTimeout(findTimer);
    onfind(type, previous);
  }

  function findSoon() {
    clearTimeout(findTimer);
    if (!query.trim()) {
      onfind("");
      return;
    }
    findTimer = setTimeout(() => onfind(""), 120);
  }

  function findKey(e: KeyboardEvent) {
    if (e.key === "Escape") onclose();
    else if (e.key === "Enter" && e.target === findInput && !e.isComposing) trigger("again", e.shiftKey);
    else return;
    e.preventDefault();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="findbar" class:none={status === "No matches"} role="search" onkeydown={findKey}>
  <span></span>
  <div class="find-field" class:regex={regexp}>
    <input
      bind:this={findInput}
      placeholder="Find"
      aria-label={label}
      spellcheck="false"
      autocomplete="off"
      autocorrect="off"
      autocapitalize="off"
      bind:value={query}
      oninput={findSoon}
    />
    <!-- The cursor stays in the field while a toggle is clicked. -->
    <button class="find-toggle" aria-label="Match case" aria-pressed={matchCase} onmousedown={(e) => e.preventDefault()} onclick={() => ((matchCase = !matchCase), trigger(""))}>Aa</button>
    <button class="find-toggle" aria-label="Whole word" aria-pressed={wholeWord} onmousedown={(e) => e.preventDefault()} onclick={() => ((wholeWord = !wholeWord), trigger(""))}><span class="word">ab</span></button>
    {#if regexp !== undefined}
      <button class="find-toggle mono" aria-label="Regex" aria-pressed={regexp} onmousedown={(e) => e.preventDefault()} onclick={() => ((regexp = !regexp), trigger(""))}>.*</button>
    {/if}
  </div>
  <div class="find-actions">
    <span class="find-count" role="status">{status}</span>
    <div class="find-steps">
      <button class="find-icon" aria-label="Previous" disabled={!hasMatches} onclick={() => trigger("again", true)}><Icon name="match-up" /></button>
      <button class="find-icon" aria-label="Next" disabled={!hasMatches} onclick={() => trigger("again")}><Icon name="match-down" /></button>
    </div>
    <button class="find-icon" aria-label="Close find" onclick={onclose}><Icon name="x" /></button>
  </div>
</div>

<style>
  /* Find: the note editor's find panel (editor/findPanel.ts), part for part. */
  .findbar {
    display: grid;
    grid-template-columns: 22px minmax(0, 24rem) auto;
    justify-content: start;
    align-items: center;
    gap: 8px 12px;
    flex-shrink: 0;
    padding: 9px 14px 9px 10px;
    background: var(--bg-alt);
    color: var(--fg);
    font-family: var(--font-ui);
    font-size: calc(13px * var(--ui-scale));
  }
  .find-field {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    height: 30px;
    padding: 0 4px 0 0;
    box-sizing: border-box;
    background: var(--soft);
    border-radius: var(--radius-md);
  }
  .find-field:focus-within {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  .find-field input {
    flex: 1;
    min-width: 0;
    height: 100%;
    padding: 0 8px;
    font: inherit;
    color: var(--fg);
    background: transparent;
    border: 0;
    outline: none;
  }
  .find-field input::placeholder {
    color: var(--fg-muted);
  }
  .regex input {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: calc(12px * var(--ui-scale));
  }
  .none .find-field input,
  .none .find-count {
    color: var(--danger);
  }
  .find-toggle {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 22px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--fg-muted);
    font: 600 calc(11px * var(--ui-scale))/1 var(--font-ui);
    cursor: pointer;
  }
  .find-toggle:hover {
    color: var(--fg);
  }
  .find-toggle[aria-pressed="true"] {
    color: var(--accent);
  }
  .find-toggle.mono {
    font: 600 calc(12px * var(--ui-scale))/1 var(--font-mono);
    letter-spacing: -0.5px;
  }
  .word {
    box-shadow: inset 0 -1.5px 0 currentColor;
    padding-bottom: 1px;
    line-height: 1;
  }
  .find-actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .find-count {
    min-width: 46px;
    padding: 0 2px;
    text-align: right;
    font-size: calc(12px * var(--ui-scale));
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .find-icon {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .find-icon:hover {
    color: var(--fg);
  }
  .find-icon:disabled {
    color: var(--fg-faint);
    background: transparent;
    cursor: default;
  }
  /* Previous / Next, the main thing to press: a bare pair. */
  .find-steps {
    display: flex;
    gap: 1px;
  }
  .find-steps .find-icon {
    height: 24px;
    border-radius: 7px;
    color: var(--fg);
  }
  .find-steps .find-icon:hover {
    color: var(--accent);
  }
  .find-steps .find-icon:disabled {
    color: var(--fg-faint);
    background: transparent;
  }
  .findbar button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
</style>
