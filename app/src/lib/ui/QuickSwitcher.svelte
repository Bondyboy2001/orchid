<script lang="ts">
  // Go to file (⌘O): files by name, headings and definitions in notes, and
  // beside them what the selected one says, drawn as a hovered link's card is.
  import { Burst } from "../burst";
  import { primaryKey } from "../platform";
  import { untrack } from "svelte";
  import { keepVisible } from "./keepVisible";
  import type { Orchid } from "../app.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import { markedRuns } from "@orchid/shared/snippet";
  import { listKeys, matchParts, QuickSwitcher, type SwitchChoice, type SwitchRow } from "../state/palette.svelte";
  import type { HeadingMatch } from "../ipc";
  import { displayName } from "../paths";
  import { preloadFile } from "../views";
  import { type FilePreview, loadFilePreview } from "./filePreview";
  import FilePreviewBody from "./FilePreviewBody.svelte";
  import Icon from "./Icon.svelte";
  import Snippet from "./Snippet.svelte";
  import Marked from "./Marked.svelte";
  import { fileHue } from "../icons/fileIcons";
  import PathIcon from "./PathIcon.svelte";
  import Modal from "./Modal.svelte";
  import { pointerMoved } from "./pointerMoved";
  import ModalSearch from "./ModalSearch.svelte";

  const moved = pointerMoved();
  let { app, query }: { app: Orchid; query: string } = $props();
  const switcher = $derived(new QuickSwitcher(app.backend, () => app.recentPaths(), () => app.vault.files()));

  // Opened from a link to a missing note, its name is typed (and selected, so
  // typing replaces it), ready for ⇧↵. Set before the field is drawn.
  untrack(() => void switcher.setQuery(query));

  let error = $state<string | null>(null);

  async function run(choice: SwitchChoice, newTab: boolean) {
    if (!choice) return;
    if ("open" in choice) {
      app.closeOverlay();
      app.open(choice.open, { newTab, line: choice.line });
      return;
    }
    try {
      await app.createAndOpen(choice.create, { newTab: true });
      app.closeOverlay();
    } catch (e) {
      error = errorMessage(e); // keep the switcher open
    }
  }

  // ↵ opens the selection (⌘↵ in a new tab), or creates from the Create row
  // moved to; ⇧↵ always creates.
  const onKey = (e: KeyboardEvent) =>
    listKeys(e, {
      move: (d) => switcher.move(d),
      choose: () => void run(e.shiftKey ? switcher.chooseCreate() : switcher.choose(), primaryKey(e)),
      close: () => app.closeOverlay(),
    });

  function pick(e: MouseEvent, row: number) {
    switcher.selected = row;
    void run(switcher.rows[row]?.kind === "create" ? switcher.chooseCreate() : switcher.choose(), primaryKey(e));
  }

  /** What a group of rows is headed by, over its first row. */
  function groupOver(row: number): string | null {
    const kind = switcher.rows[row].kind;
    const before = switcher.rows[row - 1]?.kind;
    if (kind === "heading" && before !== "heading") return "Headings and definitions";
    return kind === "file" && before === "heading" ? "More files" : null;
  }

  const rowKey = (row: SwitchRow) =>
    row.kind === "file" ? row.item.path + (row.item.alias ?? "") : row.kind === "heading" ? `${row.heading.path}\n${row.heading.line}` : "create";

  const headingRuns = (h: HeadingMatch) =>
    markedRuns(matchParts(switcher.query, h.text).map((p) => (p.hit ? `\u0002${p.text}\u0003` : p.text)).join(""));

  // ---- the preview -------------------------------------------------------
  /** The most of a note that's drawn: enough to scroll through, and quick. */
  const PREVIEW_CHARS = 4000;
  /** The rows gone past with a held arrow key aren't read. */
  const previews = new Burst(60);
  let innerWidth = $state(window.innerWidth);
  const roomy = $derived(innerWidth >= 720);
  let preview = $state.raw<FilePreview | null>(null);
  let previewEl = $state<HTMLDivElement>();
  /** Nothing found: the Create row has the whole width. */
  const onlyCreate = $derived(switcher.rows.every((r) => r.kind === "create"));
  const target = $derived.by(() => {
    const row = switcher.rows[switcher.selected];
    if (!roomy || !row || row.kind === "create") return null;
    return row.kind === "file" ? JSON.stringify([row.item.path]) : JSON.stringify([row.heading.path, row.heading.line]);
  });
  $effect(() => {
    if (target === null) {
      preview = null;
      return;
    }
    const [path, line] = JSON.parse(target) as [string, number?];
    let live = true;
    previews.run(async () => {
      preloadFile(path, app.settings.values.defaultView);
      const loaded = await loadFilePreview(app, path, { line, maxChars: PREVIEW_CHARS });
      if (!live) return;
      preview = loaded;
      if (previewEl) previewEl.scrollTop = 0;
    });
    return () => {
      live = false;
      previews.cancel();
    };
  });
</script>

<svelte:window bind:innerWidth />

<Modal aria-label="Quick switcher" class={roomy ? "modal switcher" : "modal"} onclose={() => app.closeOverlay()}>
  <ModalSearch
    value={switcher.query}
    placeholder="Find or create a note…"
    label="Note name"
    oninput={(q) => {
      error = null;
      void switcher.setQuery(q);
    }}
    onkeydown={onKey}
  />
  <div class="columns">
    <ul class="modal-list" role="listbox">
      {#each switcher.rows as row, i (rowKey(row))}
        {@const selected = i === switcher.selected}
        {@const group = groupOver(i)}
        {#if group}<li class="group" role="presentation">{group}</li>{/if}
        {#if row.kind === "file"}
          {@const item = row.item}
          <li role="option" aria-selected={selected} {@attach keepVisible(selected)}>
            <button class="file" data-hue={fileHue(item.path)} tabindex="-1" class:selected onmousemove={(e) => moved(e) && (switcher.selected = i)} onclick={(e) => pick(e, i)}>
              <span class="name"><PathIcon {app} path={item.path} /><span class="text"><Marked parts={item.name} /></span></span>
              {#if item.folder.length}
                <!-- Cut from the left, so the deepest folders stay in view (the
                     marks keep the path's own left-to-right order). -->
                <span class="folder">&lrm;<Marked parts={item.folder} />&lrm;</span>
              {/if}
            </button>
          </li>
        {:else if row.kind === "heading"}
          {@const heading = row.heading}
          <li role="option" aria-selected={selected} {@attach keepVisible(selected)}>
            <button class="file heading" tabindex="-1" class:selected onmousemove={(e) => moved(e) && (switcher.selected = i)} onclick={(e) => pick(e, i)}>
              <span class="name"><Icon name={heading.level ? "hash" : "text-quote"} /><span class="text"><Snippet runs={headingRuns(heading)} /></span></span>
              <span class="folder">&lrm;{displayName(heading.path)}&lrm;</span>
            </button>
          </li>
        {:else}
          <li role="option" aria-selected={switcher.createSelected} {@attach keepVisible(switcher.createSelected)}>
            <button class="create" tabindex="-1" class:selected={switcher.createSelected} onmousemove={(e) => moved(e) && (switcher.selected = i)} onclick={(e) => pick(e, i)}>
              <span>Create “{switcher.createName}”</span><span class="keys"><kbd class="key">⇧</kbd><kbd class="key">↵</kbd></span>
            </button>
          </li>
        {/if}
      {/each}
      {#if error}
        <li class="hint" role="alert">{error}</li>
      {/if}
    </ul>
    {#if roomy && !onlyCreate}
      <!-- The keys stay with the field: a press here only scrolls or follows a link. -->
      <div class="preview" class:none={!preview} role="presentation" data-preview bind:this={previewEl} onmousedown={(e) => e.preventDefault()}>
        {#if preview}<FilePreviewBody {app} {preview} onfollow={(link, from) => (app.closeOverlay(), void app.follow(link, from))} />{/if}
      </div>
    {/if}
  </div>
</Modal>

<style>
  :global(.modal.switcher) {
    top: 11vh;
    width: min(calc(66rem * var(--ui-scale)), 94vw);
    max-height: 76vh;
  }
  .columns {
    display: flex;
    min-height: 0;
  }
  .modal-list {
    flex: 1 1 0;
    min-width: 0;
  }
  /* One height, however little is found: the preview stays put. */
  :global(.switcher) .columns {
    height: min(calc(30rem * var(--ui-scale)), 60vh);
  }
  .preview {
    flex: 1 1 0;
    min-width: 0;
    margin: 0 var(--list-pad) var(--list-pad) 0;
    padding: 14px 18px;
    overflow-y: auto;
    border-radius: var(--radius-lg);
    background: var(--bg);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--border) 45%, transparent);
    font-family: var(--font-text);
    font-size: calc(var(--type-md) * var(--ui-scale));
    line-height: 1.55;
  }
  .preview.none {
    visibility: hidden;
  }
  .group {
    padding: 12px var(--row-pad-lg) 4px;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
  }
  .heading .text :global(.snippet) {
    color: inherit;
    white-space: nowrap;
  }
  .file {
    min-width: 0;
  }
  .name {
    flex-shrink: 0;
    max-width: 70%;
    display: flex;
    align-items: center;
    gap: var(--gap);
  }
  .text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .folder {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    direction: rtl;
    text-align: right;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: var(--text-weight);
  }
  .selected .folder {
    color: var(--fg-muted);
  }
  .create span {
    color: var(--fg-muted);
  }
  .create.selected span {
    color: var(--fg);
  }
  /* Alone, the Create row isn't ↵'s pick; it still answers the pointer. */
  .create:not(.selected):hover span {
    color: var(--fg);
  }
</style>
