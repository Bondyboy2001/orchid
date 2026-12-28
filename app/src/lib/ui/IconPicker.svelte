<script lang="ts">
  // Right-click → Change icon in the file tree: a searchable grid of icons for
  // one file or folder, in a colour picked above the grid first. Arrows move,
  // ⇥ and ⇧⇥ change the colour, ↵ picks, esc closes; the first cell keeps the
  // usual icon (in the colour picked).
  import { onMount } from "svelte";
  import FileKindIcon from "./FileKindIcon.svelte";
  import { keepVisible } from "./keepVisible";
  import ModalSearch from "./ModalSearch.svelte";
  import { pointerMoved } from "./pointerMoved";
  import type { Orchid } from "../app.svelte";
  import { fileIcon } from "../icons/fileIcons";
  import { displayName } from "../paths";
  import { MatchList } from "../state/palette.svelte";
  import { ICON_COLORS, iconColorVar, iconLabel, PICKER_ICON_NAMES, type IconColor, type PickerIconName } from "../icons/iconMeta";
  import Modal from "./Modal.svelte";

  let { app, path }: { app: Orchid; path: string } = $props();
  const COLUMNS = 8;
  const moved = pointerMoved();
  type Choice = { icon: PickerIconName | null; label: string };
  const choices: Choice[] = [{ icon: null, label: "Default" }, ...PICKER_ICON_NAMES.map((icon) => ({ icon, label: iconLabel(icon) }))];
  const list = new MatchList(() => choices, (c) => c.label);
  const current = $derived(app.icons.get(path));
  const colors: (IconColor | null)[] = [null, ...ICON_COLORS];
  let color = $state<IconColor | null>(null);
  const usual = $derived(fileIcon(path, app.vault.kind(path) === "folder" ? "folder" : "note", false));
  // Start on the icon and colour it has now.
  onMount(() => {
    color = app.icons.color(path);
    list.selected = Math.max(0, choices.findIndex((c) => c.icon === app.icons.get(path)));
  });

  function choose(choice: Choice | null) {
    if (choice) app.icons.set(path, choice.icon, color);
    app.closeOverlay();
  }

  function onKey(e: KeyboardEvent) {
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS };
    if (e.key in step) list.move(step[e.key]);
    else if (e.key === "Tab") color = colors[(colors.indexOf(color) + (e.shiftKey ? -1 : 1) + colors.length) % colors.length];
    else if (e.key === "Enter") choose(list.current());
    else if (e.key === "Escape") app.closeOverlay();
    else return;
    e.preventDefault();
  }
</script>

<Modal aria-label="Change icon" onclose={() => app.closeOverlay()}>
  <ModalSearch value={list.query} placeholder="Icon for “{displayName(path)}”…" label="Search icons" oninput={(q) => list.setQuery(q)} onkeydown={onKey} />
  <div class="colors" role="radiogroup" aria-label="Colour">
    {#each colors as c (c)}
      <button
        role="radio"
        aria-checked={c === color}
        aria-label={c ? iconLabel(c) : "Default"}
        class="swatch"
        class:default={!c}
        style:--swatch={iconColorVar(c)}
        onmousedown={(e) => e.preventDefault()}
        onclick={() => (color = c)}
      ></button>
    {/each}
  </div>
  {#if list.items.length}
    <div class="grid" role="listbox" aria-label="Icons" style:--columns={COLUMNS} style:--tint={iconColorVar(color)}>
      {#each list.items as choice, i (choice.label)}
        <button
          role="option"
          aria-selected={i === list.selected}
          aria-label={choice.label}
          class:selected={i === list.selected}
          class:current={choice.icon === current}
          onmousemove={(e) => moved(e) && (list.selected = i)}
          onclick={() => choose(choice)}
          {@attach keepVisible(i === list.selected)}
        >
          <FileKindIcon icon={usual} custom={choice.icon} />
        </button>
      {/each}
    </div>
  {:else}
    <p class="empty">No matching icons</p>
  {/if}
</Modal>

<style>
  .colors {
    display: flex;
    gap: 6px;
    padding: 12px 14px 2px;
  }
  .swatch {
    width: 22px;
    height: 22px;
    padding: 0;
    border: 2px solid var(--bg);
    border-radius: 50%;
    background: var(--swatch);
    box-shadow: 0 0 0 1px transparent;
    cursor: pointer;
  }
  /* No colour of its own: the theme's, shown as an empty ring. */
  .swatch.default {
    background: none;
    border: 1.5px solid var(--fg-faint);
  }
  .swatch:hover {
    box-shadow: 0 0 0 1px var(--border);
  }
  .swatch[aria-checked="true"] {
    box-shadow: 0 0 0 2px var(--swatch, var(--fg-muted));
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(var(--columns), 1fr);
    gap: 4px;
    padding: 10px;
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .grid button {
    display: flex;
    align-items: center;
    justify-content: center;
    aspect-ratio: 1;
    border: 1px solid transparent;
    border-radius: var(--radius-lg);
    background: none;
    color: var(--tint, var(--fg-muted));
    cursor: pointer;
  }
  .grid button.current {
    color: var(--tint, var(--accent));
    border-color: color-mix(in srgb, var(--tint, var(--accent)) 40%, transparent);
  }
  .grid button.selected {
    background: var(--bg-active);
    color: var(--tint, var(--fg));
  }
  .empty {
    margin: 0;
    padding: 24px;
    text-align: center;
    color: var(--fg-muted);
  }
</style>
