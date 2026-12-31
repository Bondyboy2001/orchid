<script lang="ts">
  // The vault's trash: what was deleted this past week, by day, and for the
  // one picked its text. ↑↓ pick, ↵ restores, ⌘⌫ deletes for good, Escape
  // closes.
  import { primaryKey } from "../platform";
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import PathIcon from "./PathIcon.svelte";
  import type { Orchid } from "../app.svelte";
  import type { Trashed, TreeEntry } from "../ipc/backend";
  import { byDay } from "../noteHistory";
  import { displayName, fileName, iconName, isHiddenPath, isText } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import { keepVisible } from "./keepVisible";
  import { listKeys } from "../state/palette.svelte";
  import Modal from "./Modal.svelte";

  let { app }: { app: Orchid } = $props();

  let items = $state<Trashed[] | null>(null);
  let selected = $state(0);
  const texts = $state<Record<string, string>>({});
  const contents = $state<Record<string, TreeEntry[]>>({});
  let list: HTMLElement;

  const item = $derived(items?.[selected] ?? null);
  const name = (t: Trashed) => iconName(t.path, t.kind === "folder");
  /** The picked one's path, a file's as the list names it. */
  const pathLabel = (t: Trashed) => t.path.slice(0, t.path.lastIndexOf("/") + 1) + name(t);
  const groups = $derived(byDay(items ?? [], (t) => t.at));
  const text = $derived(item ? texts[item.id] : undefined);
  const inside = $derived(item ? contents[item.id] : undefined);
  /** A row's level below the picked folder. */
  const depth = (t: Trashed, e: TreeEntry) => e.path.slice(t.path.length + 1).split("/").length - 1;

  async function load() {
    try {
      items = await app.backend.trash();
      selected = Math.max(0, Math.min(selected, items.length - 1));
    } catch (e) {
      app.notify(`Couldn't read the trash: ${errorMessage(e)}`);
      app.closeOverlay();
    }
  }

  onMount(() => {
    list.focus();
    void load();
  });

  // The picked file's text, or the picked folder's files, once (picking it
  // again retries a failed read).
  const reading = new Set<string>();
  $effect(() => {
    const t = item;
    if (!t || reading.has(t.id)) return;
    if (t.kind === "folder") {
      if (contents[t.id] !== undefined) return;
      reading.add(t.id);
      app.backend.trashedFolder(t.id).then(
        (list) => (contents[t.id] = list),
        () => {},
      ).finally(() => reading.delete(t.id));
      return;
    }
    if (!isText(t.path) || texts[t.id] !== undefined) return;
    reading.add(t.id);
    app.backend.trashedText(t.id).then(
      (s) => (texts[t.id] = s),
      () => {},
    ).finally(() => reading.delete(t.id));
  });

  async function restore() {
    const t = item;
    if (!t) return;
    // No question first: a restore never overwrites (a taken name gets a number).
    let path: string;
    try {
      path = await app.backend.restoreTrashed(t.id);
    } catch (e) {
      app.notify(`Couldn't restore it: ${errorMessage(e)}`);
      await load();
      list.focus();
      return;
    }
    app.notify(`Restored “${displayName(path)}”`);
    app.closeOverlay();
    if (isHiddenPath(path)) await app.vault.hiddenRestored(path).catch(() => {});
    if (t.kind === "folder") app.showInFiles(path);
    else if (!fileName(path).startsWith(".")) app.open(path);
  }

  const FOLDER_PREVIEW_CAP = 500;
  let emptying = $state(false);

  async function emptyAll() {
    if (!items?.length || emptying) return;
    const count = items.length;
    const label = count === 1 ? "1 item" : `${count} items`;
    if (!(await app.confirm({ title: `Empty Trash (${label})?`, okLabel: "Empty Trash" }))) {
      return list.focus();
    }
    emptying = true;
    try {
      await app.backend.emptyTrash();
      app.notify("Emptied Trash");
    } catch (e) {
      app.notify(`Couldn't empty Trash: ${errorMessage(e)}`);
    } finally {
      emptying = false;
    }
    await load();
    list.focus();
  }

  async function remove() {
    const t = item;
    if (!t) return;
    if (!(await app.confirm({ title: "Delete forever?", items: [t.path], okLabel: "Delete" }))) return list.focus();
    try {
      await app.backend.deleteTrashed(t.id);
    } catch (e) {
      app.notify(`Couldn't delete it: ${errorMessage(e)}`);
    }
    await load();
    list.focus();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Backspace" && primaryKey(e)) {
      e.preventDefault();
      void remove();
    } else if (e.key !== "Enter" || e.target === list) {
      // ↵ on a button is that button's.
      listKeys(e, {
        move: (d) => (selected = Math.max(0, Math.min((items?.length ?? 1) - 1, selected + d))),
        choose: () => void restore(),
        close: () => app.closeOverlay(),
      });
    }
    // The dialog answers its own keys; shortcuts behind it wait.
    e.stopPropagation();
  }
</script>

<Modal class="modal rail-dialog" aria-label="Trash" tabindex={-1} onkeydown={onKey} onclose={() => app.closeOverlay()}>
  <nav class="rail">
    <ul bind:this={list} class="modal-list" role="listbox" aria-label="Deleted files" tabindex="0" aria-activedescendant={item ? `trashed-${item.id}` : undefined}>
      {#each groups as group (group.items[0].item.id)}
        <li class="day" role="presentation">{group.day}</li>
        {#each group.items as { item: t, i } (t.id)}
          <li id="trashed-{t.id}" role="option" aria-selected={i === selected} aria-label={name(t)} {@attach keepVisible(i === selected)}>
            <button tabindex="-1" class:selected={i === selected} onclick={() => (selected = i)} ondblclick={() => void restore()}>
              <PathIcon {app} path={t.path} kind={t.kind} />
              <span class="name">{name(t)}</span>
            </button>
          </li>
        {/each}
      {/each}
    </ul>
    {#if items?.length}
      <footer class="rail-footer">
        <button class="empty-trash" disabled={emptying} onclick={() => void emptyAll()}>
          <Icon name="trash" />
          <span>{emptying ? "Emptying…" : "Empty Trash"}</span>
        </button>
      </footer>
    {/if}
  </nav>
  <button class="icon-button close" aria-label="Close" onclick={() => app.closeOverlay()}><Icon name="x" /></button>
  <section class="pane" aria-label="Deleted file">
    {#if items && !item}
      <p class="none">Trash is empty</p>
    {:else if item}
      <header>
        <h2>{pathLabel(item)}</h2>
        <button class="icon-button" aria-label="Delete" onclick={() => void remove()}><Icon name="trash" /></button>
        <button class="icon-button" aria-label="Restore" onclick={() => void restore()}><Icon name="rotate-ccw" /></button>
      </header>
      {#if item.kind === "folder" && inside !== undefined}
        {#if inside.length}
          <ul class="contents" aria-label="In this folder">
            {#each inside as e (e.path)}
              <li style:padding-left="calc({depth(item, e)} * 16px * var(--ui-scale) + 24px)">
                <PathIcon {app} path={e.path} kind={e.kind} />
                <span class="name">{iconName(e.path, e.kind === "folder")}</span>
              </li>
            {/each}
            {#if inside.length >= FOLDER_PREVIEW_CAP}
              <li class="capped">Showing first {FOLDER_PREVIEW_CAP} items…</li>
            {/if}
          </ul>
        {:else}
          <p class="none">Empty folder</p>
        {/if}
      {:else if text !== undefined}
        <div class="pane-text">{text}</div>
      {/if}
    {/if}
  </section>
</Modal>

<style>
  nav.rail {
    width: calc(15rem * var(--ui-scale));
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* A deleted folder's files, as the file tree draws them. */
  .contents {
    flex: 1;
    overflow-y: auto;
    list-style: none;
    margin: 0;
    padding: 0 24px 24px 0;
    scrollbar-width: thin;
  }
  .contents li {
    display: flex;
    align-items: center;
    gap: var(--gap);
    min-height: calc(var(--row) * var(--ui-scale));
  }
  /* In line with the version diff's text in Note history. */
  .pane .pane-text {
    padding-inline: 32px;
  }
  .rail-footer {
    padding: 8px;
    flex-shrink: 0;
  }
  .empty-trash {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--gap);
    box-sizing: border-box;
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    cursor: pointer;
  }
  .empty-trash:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .capped {
    padding-left: 24px;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-style: italic;
  }
</style>
