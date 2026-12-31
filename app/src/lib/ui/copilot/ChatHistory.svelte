<script lang="ts">
  import type { Orchid } from "../../app.svelte";
  import type { Copilot } from "../../state/copilot.svelte";
  import { type ChatMeta, groupChats, searchChats } from "../../agent/history";
  import { errorMessage } from "../../primitives/errorMessage";
  import Icon from "../Icon.svelte";
  import PathIcon from "../PathIcon.svelte";
  import { fileHue } from "../../icons/fileIcons";
  import { keepVisible } from "../keepVisible";

  let { app, copilot: copilotProp }: { app: Orchid; copilot?: Copilot } = $props();
  const copilot = $derived(copilotProp ?? app.copilot!);
  let query = $state("");
  let picked = $state(0);
  let navigated = $state(false);
  /** Matching chat ids from Rust search (or local `bodies` fallback when no Rust search). */
  let rustMatches = $state.raw<Set<string> | null>(null);
  let bodies = $state.raw<Map<string, string> | undefined>();
  let searchTicket = 0;
  $effect(() => {
    const q = query.trim();
    if (!q) {
      searchTicket++;
      rustMatches = null;
      return;
    }
    const ticket = ++searchTicket;
    void copilot.searchSavedChats(q).then((ids) => {
      if (ticket !== searchTicket) return;
      if (ids) {
        rustMatches = ids;
      } else if (!bodies) {
        void copilot.chatBodies().then((b) => (bodies = b));
      }
    });
  });
  /** The file in view: its chats come first, listed. */
  const about = $derived(copilot.openFiles[0]?.file.path ?? null);
  const found = $derived.by(() => {
    const q = query.trim();
    if (!q) return copilot.chats;
    if (rustMatches) {
      const titleMatches = new Set(searchChats(copilot.chats, q).map((c) => c.id));
      return copilot.chats.filter((c) => rustMatches!.has(c.id) || titleMatches.has(c.id));
    }
    return searchChats(copilot.chats, q, bodies);
  });
  /** Files whose chats were folded away or listed by a click. */
  let toggled = $state.raw<ReadonlyMap<string | null, boolean>>(new Map());
  // By file, one listed and the rest folded; a search looks through them all.
  const groups = $derived.by(() => {
    const all = groupChats(found, about);
    const files = all.flatMap((g) => (g.key === "pinned" ? [] : [g.key.file]));
    const first = files.includes(about) ? about : files[0];
    let index = 0;
    return all.map(({ key, chats }) => {
      const file = key === "pinned" ? null : key.file;
      const listed = key === "pinned" || query.trim().length > 0 || (toggled.get(file) ?? file === first);
      return { id: key === "pinned" ? "pinned" : `file:${file ?? ""}`, pinned: key === "pinned", file, listed, all: chats, chats: listed ? chats.map((chat) => ({ chat, index: index++ })) : [], running: !listed && chats.some((c) => running(c.id)) };
    });
  });
  const shown = $derived(groups.flatMap((g) => g.chats.map((c) => c.chat)));
  $effect(() => {
    void query;
    picked = 0;
    navigated = false;
  });
  const pickedId = $derived(shown[Math.min(picked, Math.max(0, shown.length - 1))]?.id ?? null);
  const showPicked = $derived(query.trim().length > 0 || navigated);
  /** A reply is under way in chat `id`. */
  const running = (id: string) => copilot.runningChats.includes(id) || (id === copilot.chatId && copilot.status === "busy");

  /** ↑↓ move the highlight, ↵ opens it, esc clears the search then goes back to the chat. */
  function onkey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!shown.length) return;
      e.preventDefault();
      navigated = true;
      picked = (picked + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
      return;
    }
    if (e.key === "Enter" && pickedId) {
      e.preventDefault();
      void copilot.openChat(pickedId);
      return;
    }
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (query) query = "";
    else {
      copilot.showHistory = false;
      copilot.focusAsked++;
    }
  }

  /** The chat being renamed in place. */
  let renaming = $state<{ id: string; title: string } | null>(null);
  async function change(save: Promise<void>, what: string) {
    try {
      await save;
    } catch (e) {
      app.notify(`Couldn't ${what} the chat: ${errorMessage(e)}`);
    }
  }
  function finishRename() {
    const { id, title } = renaming ?? {};
    renaming = null;
    if (id && title?.trim() && title !== copilot.chats.find((c) => c.id === id)?.title) void change(copilot.renameChat(id, title), "rename");
  }
  function onrename(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape") renaming = null;
    else if (e.key === "Enter") finishRename();
    else return;
    e.preventDefault();
  }

  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
  /** When a chat was last used: the time today, else the day. */
  const when = (chat: ChatMeta) => (new Date(chat.updated).toDateString() === new Date().toDateString() ? clock : date).format(chat.updated);

  /** Delete `chats` once it's agreed to; `file`: the one they're all listed under. */
  async function remove(chats: readonly ChatMeta[], file: string | null = null) {
    const title = chats.length === 1 ? "Delete this chat?" : `Delete ${chats.length} chats?`;
    // The dialog lists each item once, and chats can share a title.
    const items = file && chats.length > 1 ? [file] : [...new Set(chats.map((c) => c.title))];
    if (!(await app.confirm({ title, items, okLabel: "Delete" }))) return;
    try {
      for (const chat of chats) await copilot.deleteChat(chat.id);
    } catch (e) {
      app.notify(`Couldn't delete the chat: ${errorMessage(e)}`);
    }
  }
</script>

<div class="history" role="region" aria-label="Chat history">
  <div class="history-inner">
  {#if copilot.chats.length}
    <label class="search">
      <Icon name="search" />
      <!-- svelte-ignore a11y_autofocus -->
      <input
        type="search"
        bind:value={query}
        placeholder="Search chats"
        aria-label="Search chats"
        autofocus
        onkeydown={onkey}
      />
    </label>
  {/if}
  {#each groups as group (group.id)}
    {#if group.pinned}
      <div class="pinned">Pinned</div>
    {:else}
      {@const name = group.file ? app.tabName(group.file) : "Other chats"}
      <div class="file-row">
      <button
        class="file"
        data-hue={group.file ? fileHue(group.file) : undefined}
        aria-expanded={group.listed}
        disabled={query.trim().length > 0}
        onclick={() => (toggled = new Map(toggled).set(group.file, !group.listed))}
      >
        {#if group.file}<PathIcon {app} path={group.file} />{:else}<Icon name="sparkles" />{/if}
        <span class="name">{name}</span>
        {#if group.running}<span class="spinner" role="status" aria-label="Running"></span>{/if}
        <span class="chevron" class:listed={group.listed}><Icon name="chevron-right" /></span>
      </button>
      {#if !query.trim()}
        <button class="icon-button delete-all" aria-label="Delete chats under {name}" onclick={() => void remove(group.all, group.file)}><Icon name="trash" /></button>
      {/if}
      </div>
    {/if}
    <ul>
      {#each group.chats as { chat, index } (chat.id)}
        {@const isPicked = showPicked && chat.id === pickedId}
        <li
          class:current={chat.id === copilot.chatId}
          class:picked={isPicked}
          onpointermove={() => (picked = index)}
          {@attach keepVisible(isPicked)}
        >
          {#if renaming?.id === chat.id}
            <!-- svelte-ignore a11y_autofocus -->
            <input class="rename" bind:value={renaming.title} aria-label="Chat name" autofocus onfocus={(e) => e.currentTarget.select()} onkeydown={onrename} onblur={finishRename} />
          {:else}
          <button
            class="open"
            onclick={() => void copilot.openChat(chat.id)}
          >
            <span class="title">{chat.title}</span>
            <span class="when">{when(chat)}</span>
          </button>
          {#if running(chat.id)}<span class="spinner" role="status" aria-label="Running"></span>{/if}
          <span class="actions">
          <button class="icon-button" class:pressed={chat.pinned} aria-label={chat.pinned ? "Unpin chat" : "Pin chat"} onclick={() => void change(copilot.pinChat(chat.id, !chat.pinned), chat.pinned ? "unpin" : "pin")}>
            <Icon name="pin" />
          </button>
          <button class="icon-button" aria-label="Rename chat" onclick={() => (renaming = { id: chat.id, title: chat.title })}>
            <Icon name="pencil" />
          </button>
          <button
            class="icon-button"
            aria-label="Open in new tab"
            onclick={() => {
              copilot.showHistory = false;
              void app.openNewCopilotTab(chat.id);
            }}
          >
            <Icon name="pop-out" />
          </button>
          <button class="icon-button" aria-label="Delete chat" onclick={() => void remove([chat])}>
            <Icon name="trash" />
          </button>
          </span>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <div class="none">{query.trim() ? "No matches" : "No saved chats yet"}</div>
  {/each}
  </div>
</div>

<style>
  .history {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--list-pad) var(--list-pad) 12px;
    scrollbar-width: thin;
  }
  .history-inner {
    width: 100%;
  }
  :global(.copilot.full:not(.has-preview)) .history {
    padding: 1rem 3rem 2rem;
  }
  :global(.copilot.full:not(.has-preview)) .history-inner {
    max-width: var(--measure, 56rem);
    margin: 0 auto;
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--gap);
    margin: 0 0 8px;
    padding: 0 var(--row-pad);
    height: calc(var(--field) * var(--ui-scale));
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
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  .search input::-webkit-search-cancel-button {
    display: none;
  }
  .pinned {
    padding: 10px var(--row-pad) 4px;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
    color: var(--fg-muted);
  }
  .file-row {
    display: flex;
    align-items: center;
    border-radius: var(--radius-md);
  }
  .file:enabled:hover {
    color: var(--accent);
  }
  .delete-all {
    flex-shrink: 0;
    margin-right: 4px;
  }
  .file-row:not(:hover, :focus-within) .delete-all {
    width: 0;
    margin: 0;
    padding: 0;
    overflow: hidden;
  }
  .file {
    display: flex;
    align-items: center;
    gap: var(--gap);
    flex: 1;
    min-width: 0;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: calc(var(--type-md) * var(--ui-scale));
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }
  .file:disabled {
    cursor: default;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .chevron {
    display: grid;
    color: var(--fg-muted);
  }
  .chevron.listed {
    transform: rotate(90deg);
  }
  .file:disabled .chevron {
    display: none;
  }
  /* Under its file's name, not its icon. */
  .file-row + ul .open,
  .file-row + ul .rename {
    padding-left: calc(var(--row-pad) + var(--icon-size) + var(--gap));
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: flex;
    align-items: center;
    border-radius: var(--radius-md);
  }
  li.picked {
    background: var(--bg-hover);
  }
  li.current {
    background: var(--accent-soft);
  }
  .open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--gap);
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    background: none;
    color: var(--fg);
    font-size: calc(var(--type-md) * var(--ui-scale));
    text-align: left;
    cursor: pointer;
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .when {
    flex-shrink: 0;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
  }
  li:is(:hover, :focus-within) .when {
    display: none;
  }
  .rename {
    flex: 1;
    min-width: 0;
    height: calc(var(--field) * var(--ui-scale));
    margin: 0;
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    outline: none;
    background: var(--bg);
    box-shadow: inset 0 0 0 2px var(--accent);
    color: var(--fg);
    font: inherit;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  li .spinner {
    flex-shrink: 0;
    margin-right: var(--row-pad);
  }
  /* Out of the way of the title until the chat is pointed at. */
  .actions {
    display: flex;
    flex-shrink: 0;
    padding-right: 4px;
  }
  li:not(:hover, :focus-within) .actions {
    width: 0;
    padding: 0;
    overflow: hidden;
  }
  /* Empty states are centred, as everywhere in Orchid. */
  .none {
    padding: 16px 12px;
    color: var(--fg-muted);
    text-align: center;
  }
</style>
