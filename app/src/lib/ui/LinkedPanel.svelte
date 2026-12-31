<script lang="ts">
  // The notes that link to (or embed) the file showing, with the sentence each
  // link is in; the files it links to; and unlinked mentions that name it
  // without linking yet. Asked at once for a new file, and again
  // (once per burst of saves) when another file changes or files come and go.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { SearchHit } from "../ipc/backend";
  import { otherKey, primaryKey } from "../platform";
  import { fileHue } from "../icons/fileIcons";
  import { linkMentionInText } from "./mentions";
  import Icon from "./Icon.svelte";
  import PathIcon from "./PathIcon.svelte";
  import Snippet from "./Snippet.svelte";

  let { app }: { app: Orchid } = $props();
  let linked = $state.raw<readonly SearchHit[]>([]);
  let links = $state.raw<readonly string[]>([]);
  /** The file the lists are about, once they've come. */
  let shownFor = $state<string | null>(null);
  let mentions = $state.raw<readonly SearchHit[]>([]);
  let mentionsPath = $state<string | null>(null);
  let requestedMentionsPath: string | null = null;
  let showMentions = $state(false);
  let linking = $state<string | null>(null);

  async function askLinks(path: string, live: () => boolean) {
    const [from, to] = await Promise.all([
      app.backend.linkContexts(path).catch(() => []),
      app.backend.linksFrom(path).catch(() => []), // a PDF, say
    ]);
    if (!live()) return;
    if (JSON.stringify(from) !== JSON.stringify(linked)) linked = from;
    if (to.join("\n") !== links.join("\n")) links = to;
    shownFor = path;
  }

  function askMentions(path: string, live: () => boolean) {
    requestedMentionsPath = path;
    app.backend.unlinkedMentions(path, 50).then(
      (found) => {
        if (live()) {
          mentions = found;
          mentionsPath = path;
        }
      },
      () => {
        if (live()) {
          mentions = [];
          mentionsPath = path;
        }
      },
    );
  }

  function ask(path: string, live: () => boolean) {
    void askLinks(path, live);
    if (showMentions) {
      askMentions(path, live);
    } else if (mentionsPath !== null || requestedMentionsPath !== null) {
      mentions = [];
      mentionsPath = null;
      requestedMentionsPath = null;
    }
  }

  // Shown only with a file open (App.svelte).
  const path = $derived(app.workspace.activePath!);
  const stem = $derived((path.split("/").pop() ?? path).replace(/\.md$/i, ""));

  /** Listed at once; asked for again once the note is saved. */
  function nowLinked(hit: SearchHit) {
    if (!linked.some((l) => l.path === hit.path)) linked = [...linked, { ...hit, more: [] }].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** The sentences shown of a note that links here more than once. */
  const FEW = 3;

  let lists: HTMLDivElement;
  /** Arrows go between the rows of both lists. */
  function rowKey(e: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
    if (e.isComposing || otherKey(e) || primaryKey(e) || e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const rows = [...lists.querySelectorAll<HTMLButtonElement>("button")];
    rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    e.preventDefault();
    e.stopPropagation();
  }

  async function linkMention(hit: SearchHit) {
    if (linking) return;
    linking = hit.path;
    try {
      const openText = app.docs.openText(hit.path);
      if (openText !== null) {
        const next = linkMentionInText(openText, hit.line, stem);
        if (next !== openText) {
          app.docs.edit(hit.path, () => next);
          mentions = mentions.filter((m) => m.path !== hit.path);
          nowLinked(hit);
        }
        return;
      }
      const note = await app.backend.readNote(hit.path);
      const next = linkMentionInText(note.text, hit.line, stem);
      if (next !== note.text) {
        const res = await app.backend.writeNote(hit.path, next, note.hash);
        if (res.status === "written") {
          mentions = mentions.filter((m) => m.path !== hit.path);
          nowLinked(hit);
        } else {
          app.notify(`Couldn't link mention in ${app.vault.label(hit.path)}: file changed on disk`);
        }
      }
    } catch {
      app.notify(`Couldn't link mention in ${app.vault.label(hit.path)}`);
    } finally {
      linking = null;
    }
  }

  $effect(() => {
    const p = path;
    let live = true;
    untrack(() => ask(p, () => live));
    return () => (live = false);
  });

  $effect(() => {
    const p = path;
    if (!showMentions) return;
    if (untrack(() => mentionsPath === p || requestedMentionsPath === p)) return;
    let live = true;
    untrack(() => askMentions(p, () => live));
    return () => (live = false);
  });

  let watching = false;
  $effect(() => {
    void app.vault.linksVersion;
    const changed = app.vault.lastModified;
    if (!watching) return void (watching = true); // the first ask is the one above
    const p = untrack(() => path);
    if (changed?.path === p) return;
    let live = true;
    const timer = setTimeout(() => ask(p, () => live), 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });
</script>

<div class="linked-panel">
  <div class="lists" bind:this={lists}>
    <section aria-label="Linked from">
      <h2>Linked from{#if linked.length}<span class="count">{linked.length}</span>{/if}</h2>
      {#if linked.length}
        <ul>
          {#each linked as hit (hit.path)}
            {@const lines = [{ snippet: hit.snippet, line: hit.line }, ...hit.more].slice(0, FEW)}
            <li>
              <button class="row" data-hue={fileHue(hit.path)} onclick={(e) => app.open(hit.path, { newTab: primaryKey(e), line: hit.line })} onkeydown={rowKey}>
                <span class="mention-head"><PathIcon {app} path={hit.path} /><span class="name">{app.vault.label(hit.path)}</span></span>
              </button>
              {#each lines as at (at.line)}
                {#if at.snippet}
                  <button class="sentence" onclick={(e) => app.open(hit.path, { newTab: primaryKey(e), line: at.line })} onkeydown={rowKey}><Snippet text={at.snippet} /></button>
                {/if}
              {/each}
            </li>
          {/each}
        </ul>
      {:else if shownFor === path}
        <p class="mentions-empty">No notes link here yet</p>
      {/if}
    </section>
    {#if links.length && shownFor === path}
      <section aria-label="Links from this note">
        <h2>Links from this note<span class="count">{links.length}</span></h2>
        <ul>
          {#each links as to (to)}
            <li>
              <button class="row" data-hue={fileHue(to)} onclick={(e) => app.open(to, { newTab: primaryKey(e) })} onkeydown={rowKey}>
                <span class="mention-head"><PathIcon {app} path={to} /><span class="name">{app.vault.label(to)}</span></span>
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>

  <!-- Under the lists, so with them: else it moves down as they come. -->
  {#if shownFor !== null}<section class="mentions" aria-label="Unlinked mentions">
    <button class="mentions-toggle" onclick={() => (showMentions = !showMentions)} aria-expanded={showMentions}>
      <span class="chev" class:open={showMentions}><Icon name="chevron-right" /></span>
      <span>Unlinked mentions</span>
      {#if mentionsPath === path && mentions.length > 0}<span class="count">{mentions.length}</span>{/if}
    </button>
    {#if showMentions}
      {#if mentionsPath === path && mentions.length === 0}
        <p class="mentions-empty">No unlinked mentions</p>
      {:else if mentions.length > 0}
        <ul class="mention-list">
          {#each mentions as hit (hit.path)}
            <li class="mention-row">
              <button
                class="mention-open"
                onclick={(e) => app.open(hit.path, { newTab: primaryKey(e), line: hit.line })}
              >
                <span class="mention-head">
                  <PathIcon {app} path={hit.path} />
                  <span class="name">{app.vault.label(hit.path)}</span>
                </span>
                <span class="mention-snippet"><Snippet text={hit.snippet} /></span>
              </button>
              <button
                class="link-btn"
                disabled={linking === hit.path}
                onclick={() => void linkMention(hit)}
              >Link</button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>{/if}
</div>

<style>
  .linked-panel {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .lists {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--list-pad);
  }
  .lists section + section {
    margin-top: 14px;
  }
  h2 {
    display: flex;
    margin: 0;
    padding: 4px var(--row-pad);
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
  }
  .lists ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row,
  .sentence {
    display: flex;
    align-items: center;
    width: 100%;
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .row {
    min-height: calc(var(--row) * var(--ui-scale));
  }
  .row .mention-head {
    min-width: 0;
  }
  .sentence {
    padding-block: 3px;
    /* The link in its sentence is a link, not a match. */
    --mark: transparent;
  }
  .sentence + .sentence {
    margin-top: 2px;
  }
  li:has(.sentence) {
    margin-bottom: 8px;
  }
  .row:hover,
  .sentence:hover {
    color: var(--accent);
  }
  .row:focus-visible,
  .sentence:focus-visible {
    background: var(--bg-hover);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .mentions {
    display: flex;
    flex-direction: column;
    min-height: 0;
    max-height: 45%;
  }
  .mentions-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    background: none;
    color: var(--fg-muted);
    font: inherit;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
    cursor: pointer;
    text-align: left;
  }
  .mentions-toggle:hover {
    color: var(--fg);
  }
  .chev {
    display: flex;
    transition: transform 120ms ease;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .count {
    margin-left: auto;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  .mention-list {
    list-style: none;
    margin: 0;
    padding: 0 var(--list-pad) var(--list-pad);
    overflow-y: auto;
  }
  .mention-row {
    display: flex;
    align-items: flex-start;
    gap: 4px;
    border-radius: var(--radius-md);
  }
  .mention-row:hover {
    color: var(--accent);
  }
  .mention-open {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 5px var(--row-pad);
    border: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .mention-head {
    display: flex;
    align-items: center;
    gap: var(--gap);
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mention-snippet {
    font-size: calc(var(--type-sm) * var(--ui-scale));
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .link-btn {
    flex-shrink: 0;
    margin: 5px 6px 0 0;
    padding: 2px 7px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--soft-hover);
    color: var(--fg-muted);
    font: inherit;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    cursor: pointer;
    opacity: 0;
    transition: opacity 100ms ease;
  }
  .mention-row:hover .link-btn,
  .link-btn:focus-visible {
    opacity: 1;
  }
  .link-btn:hover {
    color: var(--accent);
  }
  .link-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .mentions-empty {
    margin: 0;
    padding: 4px var(--row-pad) 8px;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    color: var(--fg-faint);
  }
</style>
