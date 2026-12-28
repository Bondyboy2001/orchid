<script lang="ts" module>
  import type { LinkTarget } from "./linkTarget";

  export interface PropertiesActions {
    /** Edit the note's text. */
    change(edit: Change): void;
    follow?(link: LinkTarget, newTab: boolean): void;
    /** Give the note its focus back. */
    leave(): void;
  }
</script>

<script lang="ts">
  // A note's tags and properties, as chips over its text in place of its
  // YAML: a tag finds the notes that have it, a property's value is edited in
  // the chip (⌘-click opens one that is a link), × takes either away and Add takes `tag` or `name: value`.
  import { tick } from "svelte";
  import Icon from "../ui/Icon.svelte";
  import { primaryKey } from "../platform";
  import { addEntry, type Change, listText, type Property, readList, readProperties, removeProperty, setValues } from "./properties";

  let { header, readOnly, actions, adding: addFirst }: { header: string; readOnly: boolean; actions: PropertiesActions; adding: boolean } = $props();
  let text = $state.raw((() => header)());
  let locked = $state((() => readOnly)());
  const properties = $derived(readProperties(text));

  /** Show the note's new frontmatter. */
  export function show(header: string, readOnly: boolean) {
    text = header;
    locked = readOnly;
  }
  export function add() {
    adding = true;
  }

  /** The property being edited, by name, and whether something's being added. */
  let editing = $state<string | null>(null);
  let adding = $state((() => addFirst)());
  let wrong = $state(false);

  const asText = (p: Property) => (p.kind === "list" ? listText(p.values) : p.values.join(", "));
  const isLink = (p: Property) => p.kind === "value" && /^https?:\/\/\S+$/i.test(asText(p));

  function press(e: MouseEvent, p: Property) {
    if (isLink(p) && (locked || primaryKey(e))) actions.follow?.({ kind: "url", target: asText(p) }, true);
    else editing = p.name;
  }

  function commit(p: Property, value: string, leave: boolean) {
    if (editing !== p.name) return;
    editing = null;
    const values = p.kind === "list" ? readList(value) : [value];
    if (value.trim() !== asText(p)) actions.change(setValues(text, p, values));
    if (leave) actions.leave();
  }

  /** Add what was typed; ↵ leaves the box open for the next one. */
  async function addTyped(input: HTMLInputElement, again: boolean) {
    if (!adding) return;
    const typed = input.value;
    const edit = addEntry(text, typed);
    if (!edit) {
      if (again && typed.trim()) return void (wrong = true);
      closeAdd();
      if (again) actions.leave();
      return;
    }
    input.value = "";
    adding = again;
    actions.change(edit);
    await tick();
    if (again) input.focus({ preventScroll: true });
  }

  function closeAdd() {
    adding = wrong = false;
    // Nothing was put in it.
    if (!properties.length) actions.change({ from: 0, to: text.length, insert: "" });
  }

  function stop(e: KeyboardEvent) {
    e.preventDefault();
    editing = null;
    if (adding) closeAdd();
    actions.leave();
  }

  const focused = (el: HTMLInputElement) => {
    el.focus({ preventScroll: true });
    el.select();
  };
</script>

<div class="properties" class:locked role="group" aria-label="Properties">
  {#each properties as p, i (`${p.name}\n${i}`)}
    {#if p.kind === "tags"}
      {#each p.values as tag, j (`${tag}\n${j}`)}
        <span class="chip tag">
          <button class="main" onclick={(e) => actions.follow?.({ kind: "tag", target: tag }, primaryKey(e))}>#{tag}</button>
          {#if !locked}<button class="remove" aria-label="Remove tag {tag}" onclick={() => actions.change(setValues(text, p, p.values.filter((_, k) => k !== j)))}><Icon name="x" /></button>{/if}
        </span>
      {/each}
    {:else if editing === p.name}
      <label class="chip editing">
        <span class="name">{p.name}</span>
        <!-- Sized by the text behind it. -->
        <span class="field" data-value={asText(p)}>
          <input
            value={asText(p)}
            aria-label={p.name}
            spellcheck="false"
            autocomplete="off"
            size="1"
            {@attach focused}
            oninput={(e) => (e.currentTarget.parentElement!.dataset.value = e.currentTarget.value)}
            onblur={(e) => commit(p, e.currentTarget.value, false)}
            onkeydown={(e) => {
              if (e.isComposing) return;
              if (e.key === "Enter") (e.preventDefault(), commit(p, e.currentTarget.value, true));
              else if (e.key === "Escape") stop(e);
            }}
          />
        </span>
      </label>
    {:else}
      <span class="chip">
        <button
          class="main"
          disabled={(locked && !isLink(p)) || p.kind === "other"}
          onclick={(e) => press(e, p)}><span class="name">{p.name}</span>{#if p.kind === "other"}<span class="value">…</span>{:else if p.values.length}<span class="value">{asText(p)}</span>{/if}</button>
        {#if !locked && p.kind !== "other"}<button class="remove" aria-label="Remove {p.name}" onclick={() => actions.change(removeProperty(text, p))}><Icon name="x" /></button>{/if}
      </span>
    {/if}
  {/each}
  {#if !locked}
    {#if adding}
      <label class="chip editing" class:wrong>
        <input
          class="add-field"
          placeholder="tag, or name: value"
          aria-label="Add a tag or property"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          {@attach focused}
          oninput={() => (wrong = false)}
          onblur={(e) => void addTyped(e.currentTarget, false)}
          onkeydown={(e) => {
            if (e.isComposing) return;
            if (e.key === "Enter") (e.preventDefault(), void addTyped(e.currentTarget, true));
            else if (e.key === "Escape") stop(e);
          }}
        />
      </label>
    {:else}
      <button class="add" onclick={() => (adding = true)}>+ Add</button>
    {/if}
  {/if}
</div>

<style>
  /* Its height is the block's, so the space under it is padding (as every
     block over the text). */
  .properties {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: calc(4px * var(--ui-scale)) 0 calc(20px * var(--ui-scale));
    font-family: var(--font-ui);
    font-size: calc(12.5px * var(--ui-scale));
    line-height: 1.4;
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
  }
  .chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    max-width: 100%;
    min-height: calc(24px * var(--ui-scale));
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg);
  }
  .chip.tag {
    background: var(--accent-soft);
    color: var(--h1);
  }
  .main {
    display: flex;
    gap: 8px;
    min-width: 0;
    padding: 2px 10px;
    border: 0;
    border-radius: inherit;
    background: none;
    color: inherit;
    font: inherit;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
  }
  .main:disabled {
    cursor: default;
  }
  .main:not(:disabled):hover {
    color: var(--accent);
  }
  .tag .main:not(:disabled):hover {
    color: var(--fg);
  }
  .name {
    flex-shrink: 0;
    color: var(--fg-muted);
    font-weight: 400;
  }
  .value {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Over the chip's end, so nothing moves as it shows. */
  /* On the chip's corner, clear of its words: a short value stays easy to click. */
  .remove {
    position: absolute;
    top: calc(-7px * var(--ui-scale));
    right: calc(-7px * var(--ui-scale));
    z-index: 1;
    display: grid;
    place-items: center;
    width: calc(16px * var(--ui-scale));
    height: calc(16px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--bg-raised);
    box-shadow: 0 0 0 1px var(--border);
    color: var(--fg-muted);
    cursor: pointer;
    opacity: 0;
    --icon-size: calc(10px * var(--ui-scale));
  }
  .chip:hover .remove,
  .remove:focus-visible {
    opacity: 1;
  }
  .editing {
    gap: 8px;
    padding: 2px 10px;
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  .editing.wrong {
    box-shadow: 0 0 0 2px var(--danger);
  }
  .field {
    display: inline-grid;
    min-width: 2ch;
    max-width: 40ch;
  }
  .field::after {
    content: attr(data-value) " ";
    visibility: hidden;
    white-space: pre;
    overflow: hidden;
    font-weight: 600;
  }
  .field > input,
  .field::after {
    grid-area: 1 / 1;
  }
  input {
    width: 100%;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    font-weight: 600;
    outline: none;
    user-select: text;
    -webkit-user-select: text;
  }
  .add-field {
    width: 18ch;
    font-weight: 400;
  }
  .add {
    padding: 2px 6px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    cursor: pointer;
  }
  /* Its room is kept, so nothing moves as it shows. */
  .properties:not(:hover, :focus-within) .add {
    opacity: 0;
  }
  .add:hover {
    color: var(--fg);
  }
</style>
