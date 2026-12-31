<script lang="ts">
  import { onMount, untrack } from "svelte";
  import type { Orchid } from "../../app.svelte";
  import { readPastedImages } from "../../editor/paste";
  import { byName, isImage } from "../../paths";
  import { errorMessage } from "../../primitives/errorMessage";
  import type { Copilot } from "../../state/copilot.svelte";
  import { quoteOf, snippetLabel } from "../../state/copilotHelpers";
  import { rankMentions } from "../../state/palette.svelte";
  import type { IconName } from "../../icons/icons";
  import Icon from "../Icon.svelte";
  import { keepVisible } from "../keepVisible";
  import PathIcon from "../PathIcon.svelte";

  let { app, copilot: copilotProp, inTab = false }: { app: Orchid; copilot?: Copilot; inTab?: boolean } = $props();
  const copilot = $derived(copilotProp ?? app.copilot!);
  const shown = $derived(inTab || app.copilotPlace.open);
  let input: HTMLTextAreaElement;
  let composer: HTMLDivElement;
  let attaching = $state(false);
  /** Attached images the webview couldn't load: shown as file cards. */
  let unloadable = $state<string[]>([]);

  /** Pick files in Finder to go with the next message. */
  async function attach() {
    if (attaching) return;
    attaching = true;
    try {
      copilot.attach(await app.backend.pickFiles(app.vault.info?.root));
    } catch (e) {
      app.notify(errorMessage(e));
    } finally {
      attaching = false;
      input.focus();
    }
  }
  /** Files from Finder are being dragged over the composer. */
  const dropping = $derived.by(() => {
    const at = app.ui.fileDrag;
    return !!at && !!composer && document.elementFromPoint(at.x, at.y)?.closest(".composer") === composer;
  });

  const busy = $derived(copilot.status === "busy");
  const model = $derived(copilot.modelOption);

  /** How full the model's context is, as the agent last said. */
  const context = $derived.by(() => {
    const usage = copilot.usage;
    if (!usage) return null;
    const share = Math.min(1, usage.used / usage.size);
    return { share, label: `${tokens(usage.used)} of ${tokens(usage.size)} tokens used (${Math.round(share * 100)}%)` };
  });

  /** 5157 → "5.2k", 262144 → "262k", 1048576 → "1M". */
  function tokens(n: number): string {
    if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${+(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
    return `${n}`;
  }

  onMount(() => {
    if (shown) {
      input.focus();
      copilot.warm();
    }
  });
  let wasOpen = untrack(() => shown);
  $effect(() => {
    const open = shown;
    if (open && !wasOpen) {
      input.focus();
      copilot.warm();
    }
    wasOpen = open;
  });

  // Ask Copilot puts the caret here, after what it wrote (the panel may have
  // been open already).
  $effect(() => {
    if (!copilot.focusAsked) return;
    input.focus();
    untrack(() => placeCaret(copilot.draft.length));
  });

  /** The "@" menu's highlighted row. */
  let picked = $state(0);

  /** Where the caret is in the draft, for the "@" menu. */
  let caret = $state(0);
  /** The "@" or "/" menu was closed (esc) until the next keystroke. */
  let menuShut = $state(false);
  const MENTIONS = 20;
  interface Suggestion {
    key: string;
    text: string;
    /** The file it is; a command has an icon and a hint. */
    path?: string;
    icon?: IconName;
    hint?: string;
    /** Enter or a click. */
    pick: () => void;
    /** Tab. */
    complete: () => void;
  }

  /** The "@name" being typed at the caret, if any. */
  const mention = $derived.by(() => {
    if (menuShut) return null;
    const typed = /(^|\s)@([^\s@]*)$/.exec(copilot.draft.slice(0, caret));
    return typed ? { from: typed.index + typed[1].length, query: typed[2] } : null;
  });
  const mentions = $derived.by((): Suggestion[] => {
    if (!mention) return [];
    return rankMentions(app.vault.files(), mention.query, mention.query ? [] : app.recentPaths(), MENTIONS, byName.compare).map((path) => ({
      key: path,
      text: app.vault.name(path),
      path,
      pick: () => mentionFile(path),
      complete: () => mentionFile(path),
    }));
  });

  /** Typed in place of a message: a fresh chat, the saved chats (again to
   *  go back), or the latest turn's edits undone. */
  const COMMANDS = [
    { name: "new", icon: "message-plus", description: "Start a new chat" },
    { name: "history", icon: "history", description: "Toggle saved chats" },
    { name: "undo", icon: "undo-2", description: "Undo the last turn's edits" },
    { name: "compact", icon: "fold-vertical", description: "Shorten a long chat to a summary for the agent" },
  ] as const;
  type Command = (typeof COMMANDS)[number]["name"];

  /** The command the whole draft names ("/undo"), if any. */
  function commandIn(draft: string): Command | null {
    const typed = /^\/(\w+)$/.exec(draft.trim())?.[1].toLowerCase();
    return COMMANDS.find((c) => c.name === typed)?.name ?? null;
  }

  /** The "/name" being typed at the caret (start of draft or after whitespace). */
  const slash = $derived.by(() => {
    if (menuShut) return null;
    const typed = /(^|\s)\/([\w-]*)$/.exec(copilot.draft.slice(0, caret));
    if (!typed) return null;
    const from = typed.index + typed[1].length;
    return { from, query: typed[2].toLowerCase(), atStart: from === 0 && copilot.draft.slice(caret).trim() === "" };
  });

  /** Commands at the start of an empty draft, or skills anywhere after whitespace. */
  const commands = $derived.by((): Suggestion[] => {
    if (!slash) return [];
    const skills = copilot.skills.map(({ name, description }) => ({ name, icon: "sparkles" as const, description }));
    const pool = slash.atStart ? [...COMMANDS, ...skills] : skills;
    return pool.filter((c) => c.name.startsWith(slash.query)).map(({ name, icon, description }) => ({
      key: name,
      text: `/${name}`,
      icon,
      hint: description,
      pick: () => void run(name),
      complete: () => {
        if (copilot.skills.some((s) => s.name === name)) return insertSkill(name);
        copilot.draft = `/${name}`;
        placeCaret(copilot.draft.length);
      },
    }));
  });

  /** The list over the box: files after "@", or commands after "/". */
  const suggestions = $derived(mentions.length ? mentions : commands);

  /** Open files that go along unasked; those left out stay offered. */
  const openFiles = $derived(copilot.openFiles);

  /** Insert a picked skill at the current `/…` token without disturbing surrounding text. */
  function insertSkill(command: string) {
    if (slash) {
      const end = slash.from + 1 + slash.query.length;
      const before = copilot.draft.slice(0, slash.from);
      const after = copilot.draft.slice(end);
      const pad = after.startsWith(" ") ? "" : " ";
      copilot.draft = `${before}/${command}${pad}${after}`;
      const at = before.length + 1 + command.length + pad.length;
      picked = 0;
      input.focus();
      placeCaret(at);
      return;
    }
    copilot.draft = `/${command} `;
    picked = 0;
    input.focus();
    placeCaret(copilot.draft.length);
  }

  async function run(command: string) {
    if (copilot.skills.some((s) => s.name === command)) {
      insertSkill(command);
      return;
    }
    copilot.draft = "";
    picked = 0;
    placeCaret(0);
    if (command === "new") {
      await copilot.newChat().catch((e) => app.notify(errorMessage(e)));
    } else if (command === "history") {
      copilot.showHistory = !copilot.showHistory;
    } else if (command === "undo") {
      if (busy) app.notify("Undo once the reply ends");
      else if (!(await copilot.undoLast())) app.notify("Nothing to undo");
    } else if (command === "compact") {
      if (busy) app.notify("Shorten the chat once the reply ends");
      else if (!(await copilot.compact())) app.notify("Nothing to shorten");
    }
  }

  /** Attach the file picked, in place of the "@…" typed. */
  function mentionFile(path: string) {
    if (!mention) return;
    const end = mention.from + 1 + mention.query.length;
    const before = copilot.draft.slice(0, mention.from);
    let after = copilot.draft.slice(end);
    // No double space where it was.
    if (after.startsWith(" ") && (!before || /\s$/.test(before))) after = after.slice(1);
    copilot.draft = before + after;
    copilot.attach([path]);
    const at = before.length;
    picked = 0;
    input.focus();
    placeCaret(at);
  }

  /** Show the draft and put the caret at `at` now, not on a later frame,
   *  which would move it back behind a letter typed meanwhile. */
  function placeCaret(at: number) {
    input.value = copilot.draft;
    input.setSelectionRange(at, at);
    caret = at;
  }

  /** Past these, a paste is held as "Pasted text" so the box stays small. */
  const LONG_PASTE = { lines: 10, chars: 1000 };

  /** A screenshot or other image pasted goes with the message, as a file;
   *  a very long text beside it. */
  function onpaste(e: ClipboardEvent) {
    const images = readPastedImages(e);
    if (images) {
      void images.then((found) => copilot.pasteImages(found)).catch((err: unknown) => app.notify(errorMessage(err)));
      return;
    }
    const text = e.clipboardData?.getData("text/plain").replace(/\r\n?/g, "\n") ?? "";
    if (text.length <= LONG_PASTE.chars && text.split("\n").length <= LONG_PASTE.lines) return;
    e.preventDefault();
    copilot.paste(text);
  }

  function oninput() {
    copilot.draft = input.value;
    copilot.wake();
    picked = 0;
    menuShut = false;
    caret = input.selectionStart;
  }

  /** Sending now, or once the reply ends or the agent is ready. */
  const sendable = $derived(!!copilot.draft.trim() || copilot.snippets.some((s) => s.pasted));

  function send() {
    const command = commandIn(copilot.draft);
    if (command) return void run(command);
    if (!sendable) return;
    void copilot.submit();
  }

  function onkey(e: KeyboardEvent) {
    if (suggestions.length && !e.isComposing) {
      const by = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? suggestions.length - 1 : 0;
      const at = suggestions[Math.min(picked, suggestions.length - 1)];
      if (by) picked = (picked + by) % suggestions.length;
      else if (e.key === "Enter" && !e.shiftKey) at.pick();
      else if (e.key === "Tab") at.complete();
      else if (e.key === "Escape") menuShut = true;
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && copilot.editing) {
      e.preventDefault();
      copilot.cancelEdit();
    } else if (e.key === "Escape" && busy) {
      e.preventDefault();
      copilot.cancel();
    } else if (e.key === "Escape" && copilot.showHistory) {
      e.preventDefault();
      copilot.showHistory = false;
    } else if (e.key === "Escape" && !copilot.working) {
      e.preventDefault();
      app.focusEditor();
    } else if (e.key === "ArrowUp" && !e.shiftKey && !copilot.draft.trim() && !copilot.showHistory) {
      // ↑ in an empty box: the message waiting, else the last one sent, to edit.
      if (copilot.queued) copilot.unqueue();
      else {
        const last = copilot.working ? undefined : copilot.items.filter((i) => i.kind === "user").at(-1);
        if (!last) return;
        void copilot.edit(last.id);
      }
      e.preventDefault();
    }
  }
</script>

{#snippet chip(path: string | null, label: string, onremove: () => void, icon: "code" | "text-quote" = "code")}
  <span class="context attachment">
    {#if path}<PathIcon {app} {path} />{:else}<Icon name={icon} />{/if}
    <span class="name">{label}</span>
    <button class="remove" aria-label="Remove {label}" onclick={onremove}><Icon name="x" /></button>
  </span>
{/snippet}

<div class="composer" data-copilot bind:this={composer}>
  <div class="composer-inner">
  <div class="box" class:busy class:dropping>
    {#if suggestions.length}
      <ul class="commands" role="listbox" aria-label={mentions.length ? "Files" : "Commands"}>
        {#each suggestions as item, i (item.key)}
          <li {@attach keepVisible(i === picked)}>
            <button
              role="option"
              aria-selected={i === picked}
              class:selected={i === picked}
              onpointermove={() => (picked = i)}
              onpointerdown={(e) => e.preventDefault()}
              onclick={item.pick}
            >
              {#if item.path}<PathIcon {app} path={item.path} />{:else if item.icon}<Icon name={item.icon} />{/if}
              <span class="file">{item.text}</span>
              {#if item.hint}<span class="hint">{item.hint}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if openFiles.length || copilot.attachments.length || copilot.snippets.length}
      <div class="context-row">
        {#each openFiles as { file, sent } (file.path)}
          {@const name = app.vault.name(file.path) || app.tabName(file.path)}
          {#if sent}
            <span class="context attachment implicit">
              <PathIcon {app} path={file.path} />
              <span class="name">{name}</span>
              {#if file.page}<span class="page">p. {file.page}</span>{/if}
              <button class="remove" aria-label="Leave out {name}" onclick={() => copilot.exclude(file.path)}><Icon name="x" /></button>
            </span>
          {:else}
            <button class="context left-out" aria-label="Send {name} again" onclick={() => copilot.include(file.path)}>
              <Icon name="plus" /><span class="name">{name}</span>
            </button>
          {/if}
        {/each}
        {#each copilot.attachments as path (path)}
          {#if isImage(path) && !unloadable.includes(path)}
            <span class="context attachment image">
              <button class="thumb" aria-label="View {app.vault.name(path)}" onclick={() => (app.ui.viewImage = path)}>
                <img src={app.fileUrl(path)} alt={app.vault.name(path)} draggable="false" onerror={() => (unloadable = [...unloadable, path])} />
              </button>
              <button class="remove" aria-label="Remove {app.vault.name(path)}" onclick={() => copilot.detach(path)}><Icon name="x" /></button>
            </span>
          {:else}
            {@render chip(path, app.vault.name(path), () => copilot.detach(path))}
          {/if}
        {/each}
        {#each copilot.snippets as snippet (`${snippet.path}:${snippet.from}`)}
          {#if snippet.pasted}
            <span class="context attachment">
              <button class="unfold" onclick={() => copilot.unfold(snippet)}><Icon name="clipboard" /><span class="name">Pasted text</span></button>
              <button class="remove" aria-label="Remove pasted text" onclick={() => copilot.removeSnippet(snippet)}><Icon name="x" /></button>
            </span>
          {:else if snippet.selection}
            {@render chip(null, quoteOf(snippet.code), () => copilot.removeSnippet(snippet), "text-quote")}
          {:else}
            {@render chip(null, snippetLabel(snippet, app.vault.name(snippet.path)), () => copilot.removeSnippet(snippet))}
          {/if}
        {/each}
      </div>
    {/if}
    <textarea
      bind:this={input}
      value={copilot.draft}
      {oninput}
      {onpaste}
      onkeydown={onkey}
      onfocus={() => copilot.warm()}
      onkeyup={(e) => !e.key.startsWith("Arrow") || !mentions.length ? (caret = input.selectionStart) : undefined}
      onclick={() => (caret = input.selectionStart)}
      rows="1"
      placeholder="Ask Copilot…"
      aria-label="Message to the agent"
    ></textarea>
    <div class="foot">
      <button
        class="icon-button attach"
        class:on={attaching}
        aria-label="Attach files"
        onclick={attach}
      ><Icon name="plus" /></button>
      <span class="grow"></span>
      <!-- Only once the chat is nearly too long for the agent. -->
      {#if model && context && context.share >= 0.8}
        <button class="usage" title={context.label} aria-label="{context.label}. Shorten the chat" disabled={busy} onclick={() => void run("compact")}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="8" cy="8" r="6" class="track" />
            <circle cx="8" cy="8" r="6" class="used" pathLength="100" stroke-dasharray="{context.share * 100} 100" transform="rotate(-90 8 8)" />
          </svg>
          {Math.round(context.share * 100)}%
        </button>
      {/if}
      {#if copilot.editing}
        <button class="icon-button cancel" onclick={() => copilot.cancelEdit()}>Cancel</button>
      {/if}
      {#if busy}
        <button class="icon-button stop" aria-label="Stop" onclick={() => copilot.cancel()}><span class="square"></span></button>
      {/if}
      {#if !busy || sendable}
        <button class="icon-button send" aria-label="Send" disabled={!sendable} onclick={send}><Icon name="arrow-up" /></button>
      {/if}
    </div>
  </div>
  </div>
</div>

<style>
  .composer {
    --ui-scale: var(--text-scale);
    font-size: calc(var(--type-md) * var(--ui-scale));
    flex-shrink: 0;
    padding: 4px 10px 6px;
  }
  .composer-inner {
    width: 100%;
  }
  :global(.copilot.full:not(.has-preview)) .composer {
    padding: 4px 3rem 8px;
  }
  :global(.copilot.full:not(.has-preview)) .composer-inner {
    max-width: var(--measure, 56rem);
    margin: 0 auto;
  }
  /* A slip to type on, lighter than the window: what goes with the message,
     the message, then attach and send at its foot. */
  .box {
    position: relative;
    display: flex;
    flex-direction: column;
    padding: 8px;
    border-radius: var(--radius-xl);
    background: var(--soft);
    transition: box-shadow 120ms;
  }
  .box:focus-within,
  .box.dropping {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  .foot {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .context-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-bottom: 6px;
    min-width: 0;
  }
  .unfold {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .context {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: min(100%, calc(240px * var(--ui-scale)));
    height: calc(26px * var(--ui-scale));
    padding: 0 4px 0 8px;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg);
    font-family: var(--font-ui);
  }
  /* An open file left out: offered to be sent again. */
  .context.left-out {
    padding-right: 8px;
    border: 1px dashed var(--border);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    cursor: pointer;
  }
  .context.left-out:hover {
    color: var(--fg);
  }
  .page {
    flex-shrink: 0;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
  }
  .context .name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  /* An image: the picture itself, in a square. */
  .context.image {
    width: calc(var(--row-lg) * 1.5 * var(--ui-scale));
    height: calc(var(--row-lg) * 1.5 * var(--ui-scale));
    padding: 0;
    border-radius: var(--radius-xl);
  }
  .thumb {
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    border-radius: calc(var(--radius-xl) - 1px);
    overflow: hidden;
    background: none;
    cursor: zoom-in;
  }
  .thumb img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .thumb:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  /* A picture's, on its top-left corner. */
  .context.image .remove {
    position: absolute;
    top: -8px;
    left: -8px;
    margin: 0;
    /* A 16px icon inside its 1px ring. */
    width: calc(var(--icon-size) + 2px);
    height: calc(var(--icon-size) + 2px);
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--bg);
  }
  .remove {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: calc(20px * var(--ui-scale));
    height: calc(20px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: inherit;
    opacity: 0.7;
    cursor: pointer;
  }
  .remove:hover,
  .remove:focus-visible {
    opacity: 1;
  }
  .attach,
  .send,
  .stop {
    flex-shrink: 0;
    width: var(--icon-box);
    height: var(--icon-box);
  }
  .attach.on {
    background: var(--soft-hover);
    color: var(--fg);
  }
  textarea {
    width: 100%;
    min-width: 0;
    resize: none;
    border: 0;
    outline: none;
    background: none;
    color: var(--fg);
    font: inherit;
    font-family: var(--font-text);
    font-size: calc(14px * var(--text-scale));
    line-height: 1.55;
    padding: 3px 4px;
    margin-bottom: 4px;
    min-height: calc(var(--icon-button) * var(--ui-scale));
    /* Grows with the text, up to a limit (then it scrolls): sized by the
       engine, where measuring it in script laid it out twice a key. */
    field-sizing: content;
    max-height: 220px;
    scrollbar-width: thin;
  }
  textarea::placeholder {
    color: var(--fg-faint);
  }
  .grow {
    flex: 1 0 0;
  }
  .send,
  .stop {
    border-radius: 50%;
  }
  .send:enabled {
    background: var(--accent);
    color: var(--on-accent, var(--bg));
  }
  .cancel {
    flex-shrink: 0;
    width: auto;
    padding: 0 var(--row-pad);
    font: inherit;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  .usage {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--danger);
    font: inherit;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    cursor: pointer;
  }
  .usage:enabled:hover {
    color: var(--fg);
  }
  .usage:disabled {
    cursor: default;
  }
  .usage svg {
    width: var(--icon-size);
    height: var(--icon-size);
  }
  .usage circle {
    fill: none;
    stroke-width: 2.5;
  }
  .usage .track {
    stroke: currentColor;
    opacity: 0.25;
  }
  .usage .used {
    stroke: currentColor;
    stroke-linecap: round;
  }
  .square {
    width: calc(9px * var(--ui-scale));
    height: calc(9px * var(--ui-scale));
    border-radius: calc(var(--radius-sm) / 2);
    background: currentColor;
  }
  .remove:focus-visible,
  .context:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .commands {
    position: absolute;
    z-index: 20;
    bottom: calc(100% + 4px);
    left: 0;
    right: 0;
    list-style: none;
    margin: 0;
    padding: var(--list-pad);
    max-height: 240px;
    overflow-y: auto;
    scrollbar-width: thin;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
  }
  .commands button {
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
    text-align: left;
    cursor: pointer;
  }
  .commands button.selected {
    background: var(--accent-soft);
  }
  .commands .file {
    flex-shrink: 0;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .commands .hint {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--fg-faint);
    font-size: calc(var(--type-sm) * var(--ui-scale));
  }
</style>
