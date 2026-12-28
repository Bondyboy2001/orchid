<script lang="ts">
  // The model and effort, at the left of the copilot's bar: one button, opening
  // every agent's models (the lately used first, then by agent) with the
  // effort at the foot. It opens over the chat, as wide as the bar allows.
  import { choices, type ConfigChoice } from "../../agent/acp";
  import type { Copilot } from "../../state/copilot.svelte";
  import Icon from "../Icon.svelte";
  import { ListPopup } from "../listPopup.svelte";

  let { copilot }: { copilot: Copilot } = $props();

  const picker = new ListPopup();
  let query = $state("");
  /** The room between the bar and the panel's foot. */
  let tallest = $state<number>();

  const groups = $derived(copilot.modelGroups);
  const value = $derived(copilot.modelPicker?.currentValue ?? "");
  const models = $derived(groups.flatMap((g) => g.models.map((m) => ({ ...m, agent: g.name }))));
  const label = $derived(models.find((m) => m.value === value)?.name ?? (copilot.shownName || "Model"));
  const effort = $derived(copilot.otherOptions[0]);
  const effortName = $derived(effort && choices(effort).find((c) => c.value === effort.currentValue)?.name);

  type Row = ConfigChoice & { note?: string };
  /** The list, under headings; typing leaves the matches only. */
  const sections = $derived.by(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
      const rows: Row[] = models.filter((m) => words.every((w) => `${m.agent} ${m.name}`.toLowerCase().includes(w))).map((m) => ({ ...m, note: m.agent }));
      return rows.length ? [{ title: "", rows }] : [];
    }
    const recent: Row[] = models.length > 8
      ? (copilot.settings.recentModels ?? []).flatMap((key) => models.filter((m) => m.value === key).map((m) => ({ ...m, note: m.agent })))
      : [];
    return [
      ...(recent.length ? [{ title: "Recent", rows: recent }] : []),
      ...groups.map((g) => ({ title: g.name, rows: g.signIn ? [{ value: g.signIn, name: "Sign in…" }] : (g.models as Row[]) })),
    ];
  });
  const rows = $derived(sections.flatMap((s) => s.rows));

  async function toggle() {
    if (picker.open) return void (picker.open = false);
    void copilot.surveyModels();
    query = "";
    const at = picker.root?.getBoundingClientRect();
    const panel = picker.root?.closest(".frame, .float, .pane")?.getBoundingClientRect();
    tallest = at && panel ? Math.max(160, panel.bottom - at.bottom - 16) : undefined;
    await picker.show(rows.findIndex((r) => r.value === value));
    picker.focus();
  }

  function choose(key: string) {
    if (key !== value) void copilot.chooseModel(key);
    picker.close();
  }
</script>

<svelte:window onpointerdown={picker.onpointerdown} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="model-picker" data-keeps-focus bind:this={picker.root} onkeydown={picker.onkeydown}>
  <button class="current" aria-haspopup="dialog" aria-expanded={picker.open} disabled={!models.length && !groups.length} onclick={toggle}>
    <span class="text">
      <span class="label">{label}</span>
      {#if effortName}<span class="effort">{effortName}</span>{/if}
    </span>
    <Icon name="chevron-down" />
  </button>
  {#if picker.open}
    <div class="popup" role="dialog" aria-label="Model" style:max-height={tallest ? `${tallest}px` : null}>
      {#if models.length > 8}
        <label class="search">
          <Icon name="search" />
          <input bind:this={picker.input} bind:value={query} placeholder="Find a model" aria-label="Find a model" oninput={() => (picker.selected = 0)} />
        </label>
      {/if}
      <ul bind:this={picker.list} role="listbox" aria-label="Model">
        {#each sections as section, s (section.title)}
          {@const before = sections.slice(0, s).reduce((n, x) => n + x.rows.length, 0)}
          {#if section.title}<li class="title" role="presentation">{section.title}</li>{/if}
          {#each section.rows as row, i (row.value)}
            <li>
              <button
                role="option" aria-selected={row.value === value} class:selected={before + i === picker.selected}
                onclick={() => choose(row.value)} onpointermove={() => (picker.selected = before + i)}
              >
                <span class="name">{row.name}</span>
                {#if row.note}<span class="note">{row.note}</span>{/if}
                {#if row.value === value}<span class="check"><Icon name="check" /></span>{/if}
              </button>
            </li>
          {/each}
        {:else}
          <li class="none">No matches</li>
        {/each}
      </ul>
      {#if effort}
        <div class="efforts">
          <span>Effort</span>
          <div class="segmented" role="radiogroup" aria-label={effort.name}>
            {#each choices(effort) as level (level.value)}
              <button role="radio" aria-checked={level.value === effort.currentValue} onclick={() => void copilot.setOption(effort.id, level.value)}>{level.name}</button>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  /* The popup is placed on the bar this sits in, not on the button. */
  .model-picker {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
  }
  .current {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    cursor: pointer;
  }
  .current:disabled {
    cursor: default;
  }
  .current:enabled:hover,
  .current[aria-expanded="true"] {
    color: var(--accent);
  }
  /* One line: with no room for both, the effort drops out of sight whole. */
  .text {
    display: flex;
    flex-wrap: wrap;
    gap: 0 6px;
    min-width: 0;
    height: 1lh;
    overflow: hidden;
  }
  .label {
    max-width: 100%;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-weight: 600;
  }
  .effort {
    color: var(--fg-muted);
  }
  .current :global(svg) {
    width: 14px;
    height: 14px;
  }
  .popup {
    position: absolute;
    z-index: 30;
    top: calc(100% + 2px);
    left: 6px;
    width: calc(100% - 12px);
    max-width: calc(340px * var(--ui-scale));
    display: flex;
    flex-direction: column;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    overflow: hidden;
    cursor: default;
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--gap);
    flex-shrink: 0;
    height: calc(var(--field) * var(--ui-scale));
    margin: var(--list-pad) var(--list-pad) 0;
    padding: 0 var(--row-pad);
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg-muted);
  }
  .search:focus-within {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: none;
    background: none;
    color: var(--fg);
    font: inherit;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: var(--list-pad);
    min-height: 0;
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .title {
    padding: 8px var(--row-pad) 3px;
    font-size: calc(11.5px * var(--ui-scale));
    font-weight: 600;
    color: var(--fg-muted);
  }
  .title:first-child {
    padding-top: 4px;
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
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  li button.selected,
  li button:focus-visible {
    background: var(--accent-soft);
    outline: none;
  }
  li button[aria-selected="true"] {
    font-weight: 600;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .note {
    flex-shrink: 0;
    color: var(--fg-muted);
    font-weight: 400;
    font-size: calc(12px * var(--ui-scale));
  }
  .check {
    display: flex;
    color: var(--accent);
  }
  .none {
    padding: 6px var(--row-pad);
    color: var(--fg-muted);
  }
  .efforts {
    display: flex;
    align-items: center;
    gap: var(--gap-lg);
    flex-shrink: 0;
    padding: 8px var(--list-pad) 8px calc(var(--list-pad) + var(--row-pad));
    border-top: 1px solid var(--border);
    font-weight: 500;
  }
  .efforts .segmented {
    flex: 1;
    min-width: 0;
    /* Room for the focus ring, which scrolling would cut off. */
    padding: 3px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .efforts .segmented > button {
    flex: 1 0 auto;
    min-height: calc(26px * var(--ui-scale));
    padding: 0 8px;
  }
</style>
