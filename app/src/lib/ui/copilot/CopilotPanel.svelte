<script lang="ts">
  // The copilot's panel in the right sidebar: which agent and its state, the
  // chat (or the saved chats), and the composer. The agent starts when the
  // panel first shows.
  import { onMount, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { foldSteps, type Item, lastReplies, stepsLabel, type ToolItem, toolShown, turnFiles } from "../../agent/transcript";
  import type { Copilot } from "../../state/copilot.svelte";
  import { type CodeSnippet, errorOf, snippetLabel } from "../../state/copilotHelpers";
  import type { Orchid } from "../../app.svelte";
  import { Copied, writeClipboard } from "../copied.svelte";
  import { fileLink, inVault, isHiddenPdfPath, isImage, isNote, isPage, isVirtualTab } from "../../paths";
  import { errorMessage } from "../../primitives/errorMessage";
  import { startersFor } from "../../agent/starters";
  import Icon from "../Icon.svelte";
  import PathIcon from "../PathIcon.svelte";
  import ChatHistory from "./ChatHistory.svelte";
  import Composer from "./Composer.svelte";
  import CopilotPreview from "./CopilotPreview.svelte";
  import { tidyBlankLines } from "../../editor/format";
  import { followPointer } from "../../primitives/drag";
  import Markdown from "../../primitives/Markdown.svelte";
  import ToolCall from "./ToolCall.svelte";
  import TurnEdits from "./TurnEdits.svelte";

  let { app, copilot: copilotProp, inTab = false }: { app: Orchid; copilot?: Copilot; inTab?: boolean } = $props();
  const copilot = $derived(copilotProp ?? app.copilot!);
  const shown = $derived(inTab || app.copilotPlace.open);
  let scroller = $state<HTMLDivElement | null>(null);
  /** Keep to the bottom as the reply streams, unless the user scrolled up. */
  let pinned = true;
  /** On the way to the bottom for a message just sent or a chat just shown:
   *  a scroll from before it, whose event comes only now, doesn't unpin. */
  let returning = false;
  /** Scrolled away from the bottom (offers a jump-to-bottom button). */
  let away = $state(false);

  onMount(() => {
    if (shown) {
      copilot.unseen = false;
      void copilot.start();
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    }
    return () => {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
    };
  });

  let scrollFrame = 0;
  function toEnd(smooth = false, frames = 4) {
    if (smooth) {
      pinned = true;
      away = false;
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroller?.scrollTo({ top: scroller.scrollHeight, behavior: reduced ? "auto" : "smooth" });
      return;
    }
    if (scrollFrame && frames === 1) return;
    cancelAnimationFrame(scrollFrame);
    // For a few frames on chat open: replies out of view have guessed heights
    // (content-visibility), and take their own once scrolled to, moving the end.
    // Streaming only appends to the visible tail, so 1 frame suffices.
    let left = frames;
    const step = () => {
      scrollFrame = 0;
      returning = false;
      if (!scroller || !pinned) return;
      scroller.scrollTop = scroller.scrollHeight;
      // Our own scroll, not the user going up (a chat shown afresh is shorter
      // than where the last one was left).
      lastTop = scroller.scrollTop;
      away = false;
      if (--left) scrollFrame = requestAnimationFrame(step);
    };
    scrollFrame = requestAnimationFrame(step);
  }

  // Follow the end of the chat while it grows; a message just sent brings
  // it back to the end.
  $effect(() => {
    void copilot.items.length;
    const last = copilot.items[copilot.items.length - 1];
    if (last && "text" in last) void last.text.length;
    if (last?.kind === "user" || copilot.queued) pinned = returning = true;
    // Settling a reply restores earlier blocks and applies Markdown spacing.
    settlingUntil = performance.now() + SETTLE_MS;
    if (pinned) toEnd(false, copilot.status === "busy" ? 1 : 4);
  });

  // A reply's maths and diagrams draw after its text, making it taller: the
  // end is kept in view through that, but not once the user presses something
  // (a row opened at the end grows the chat too, and must stay put).
  const SETTLE_MS = 2000;
  let settlingUntil = 0;
  $effect(() => {
    const content = scroller?.firstElementChild;
    if (!content) return;
    const resized = new ResizeObserver(() => {
      if (pinned && performance.now() < settlingUntil) toEnd(false, 1);
    });
    resized.observe(content);
    return () => resized.disconnect();
  });

  // A chat shown afresh (back from the history, or another chat opened)
  // starts at its end.
  $effect(() => {
    void copilot.chatId;
    if (copilot.showHistory) return;
    pinned = returning = true;
    toEnd();
  });

  let wasOpen = untrack(() => shown);
  $effect(() => {
    const open = shown;
    if (open && !wasOpen) {
      copilot.unseen = false;
      void copilot.start();
      pinned = true;
      away = false;
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      else toEnd();
    }
    wasOpen = open;
  });

  let lastTop = 0;
  const scrolledUp = (top: number) => top < lastTop - 1;
  function onscroll() {
    if (!scroller) return;
    const top = scroller.scrollTop;
    const dist = scroller.scrollHeight - top - scroller.clientHeight;
    const atEnd = dist < 40;
    pinned = atEnd || returning || (pinned && !scrolledUp(top));
    away = dist > 80;
    lastTop = top;
  }

  /** Open a vault file from chat: in tab mode, HTML/SVG pages show live beside
   *  the chat; other files open as a normal tab. */
  async function openFile(path: string, place?: { page?: number; line?: number }) {
    if (isHiddenPdfPath(path) && !(await app.vault.canOpen(path))) {
      app.notify(`“${path}” isn't in the vault`);
      return;
    }
    if (inTab && isPage(path)) {
      app.previewInCopilot(path, copilot);
      return;
    }
    app.open(path, { ...place, reuse: true });
  }

  /** Save an HTML or SVG code block from chat into the vault and run it live. */
  function runHtml(code: string, lang: string) {
    app.saveAndRunHtml(code, lang, copilot).catch((e) => app.notify(errorMessage(e)));
  }

  /** A link in a reply or a file in a tool row: vault files open here. */
  function openLink(href: string) {
    if (/^(https?|mailto):/i.test(href)) {
      void app.backend.openExternal(href);
      return;
    }
    const { file, page, line } = fileLink(href);
    // A long PDF's saved text maps back to the PDF.
    const path = source(file).replace(/^\.?\//, "");
    if (app.vault.has(path) || isHiddenPdfPath(path)) void openFile(path, { page, line });
    else app.notify(`“${path}” isn't in the vault`);
  }

  /** A path a tool worked on as a vault path: a long PDF's saved text
   *  stands for the PDF. */
  function source(path: string) {
    return copilot.pdfOf(path) ?? inVault(app.vault.info?.root, path);
  }

  /** Whether a vault path a tool worked on opens: a file, not a folder. */
  function opens(rel: string) {
    return app.vault.has(rel) ? app.vault.kind(rel) !== "folder" : isNote(rel) || isHiddenPdfPath(rel);
  }

  /** Thinking shows open while it is the newest thing the agent is doing. */
  function live(item: Item) {
    return copilot.status === "busy" && copilot.items[copilot.items.length - 1] === item;
  }

  /** A [[wikilink]] in a reply: followed as the editor follows it, from the active note. */
  function openWikilink(target: string) {
    void app.follow({ kind: "wiki", target }, app.workspace.activePath ?? "");
  }

  function resolves(target: string) {
    void app.vault.linksVersion;
    return app.vault.resolves(app.workspace.activePath ?? "", target, false);
  }

  /** Steps still under way: the chat's newest, while the agent works. */
  function going(steps: readonly Item[]) {
    return copilot.status === "busy" && steps.at(-1) === copilot.items.at(-1);
  }

  const DOING: Record<string, string> = {
    read: "Reading",
    edit: "Editing",
    delete: "Deleting",
    move: "Moving",
    search: "Searching",
    execute: "Running",
    fetch: "Fetching",
    think: "Thinking",
  };

  /** What the agent is doing now, for the live status line. */
  const doing = $derived.by(() => {
    if (copilot.status === "starting") return `Starting ${copilot.shownName || "the agent"}`;
    const items = copilot.items;
    let running: ToolItem | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "user") break;
      if (item.kind === "tool" && (item.status === "pending" || item.status === "in_progress")) {
        running = item;
        break;
      }
    }
    if (running) {
      const shown = toolShown(running);
      const verb = DOING[shown.kind];
      const what = running.command ?? (running.locations[0] ? app.vault.name(source(running.locations[0])) : null);
      return verb && what ? `${verb} ${what}` : shown.title;
    }
    const last = items[items.length - 1];
    if (last?.kind === "thought") return "Thinking";
    if (last?.kind === "agent") return "Writing";
    return "Working";
  });

  /** Seconds since the turn started, ticking while busy. */
  let now = $state(Date.now());
  $effect(() => {
    if (copilot.status !== "busy") return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const elapsed = $derived.by(() => {
    if (copilot.turnStarted === null) return "";
    const s = Math.max(0, Math.floor((now - copilot.turnStarted) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  });

  const busy = $derived(copilot.working);

  /** The chat as it shows, each run of steps one line. */
  const rows = $derived(foldSteps(copilot.items));

  /** Replies that offer Retry: each turn's last. */
  const retryable = $derived(lastReplies(copilot.items));
  /** The newest reply: its changes and buttons show without pointing at it. */
  const lastReply = $derived([...lastReplies(copilot.items).keys()].at(-1) ?? null);
  /** How long each turn took, by its last reply. */
  const took = $derived.by(() => {
    const map = new Map<number, string>();
    let ms: number | undefined;
    for (const item of copilot.items) {
      if (item.kind === "user") ms = item.took;
      else if (item.kind === "agent" && ms !== undefined && retryable.has(item.id)) map.set(item.id, duration(ms));
    }
    return map;
  });
  /** 900 → "1 s", 74000 → "1 min 14 s". */
  function duration(ms: number): string {
    const s = Math.max(1, Math.round(ms / 1000));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
  }
  /** The selected text sent with each turn, by its last reply. */
  const selections = $derived.by(() => {
    const map = new Map<number, CodeSnippet>();
    const items = copilot.items;
    let asked: CodeSnippet | null = null;
    let lastAgent: number | null = null;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "user") {
        if (lastAgent !== null && asked) map.set(lastAgent, asked);
        asked = copilot.sentSelection(item.id);
        lastAgent = null;
      } else if (item.kind === "agent") {
        lastAgent = item.id;
      }
    }
    if (lastAgent !== null && asked) map.set(lastAgent, asked);
    return map;
  });
  /** Files changed per finished turn, keyed by the turn's last agent reply id. */
  const turnEdits = $derived.by(() => {
    const map = new Map<number, { userId: number; files: string[]; checkpointed: boolean }>();
    const items = copilot.items;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind !== "user" || item.undone) continue;
      const files = turnFiles(items, i);
      if (!files.length) continue;
      let lastAgent: number | null = null;
      for (let j = i + 1; j < items.length && items[j].kind !== "user"; j++) {
        if (items[j].kind === "agent") lastAgent = items[j].id;
      }
      if (lastAgent !== null) map.set(lastAgent, { userId: item.id, files, checkpointed: !!item.changed });
    }
    return map;
  });
  const copied = new Copied<number>();
  function copy(item: Item & { text: string }) {
    void copied.copy(() => writeClipboard(tidyBlankLines(item.text)), item.id);
  }

  function saveReply(text: string) {
    const title = copilot.title ?? "";
    app.saveReply(text, title).catch((e) => app.notify(`Couldn't save the reply: ${errorMessage(e)}`));
  }

  const starters = $derived.by(() => {
    const path = app.workspace.activePath;
    return startersFor(path && !isVirtualTab(path) ? path : null, app.pdfBeside !== null);
  });

  /** Thoughts and step lines opened by hand (item ids are unique across
   *  kinds); the rest stay one closed line, even a thought being written. */
  const opened = new SvelteSet<number>();
  /** Sent images the webview could not load (gone from the cache): not shown. */
  const unloadable = new SvelteSet<string>();
  const toggle = (id: number) => {
    if (!opened.delete(id)) opened.add(id);
  };

  const readable = $derived(app.settings.values.readableLineLength);
  const wrapCodeLines = $derived(app.settings.values.wrapCodeLines);
  const previewPath = $derived(inTab ? copilot.preview.path : null);
  let rootEl = $state<HTMLDivElement | null>(null);
  let splitShare = $state(0.42);
  let draggingSplit = $state(false);
  let previewExpanded = $state(false);
  $effect(() => {
    if (!previewPath) previewExpanded = false;
  });

  function startSplitDrag(e: PointerEvent) {
    if (e.button !== 0) return;
    draggingSplit = true;
    followPointer(
      e,
      (ev) => {
        const box = rootEl?.getBoundingClientRect();
        if (box && box.width > 0) splitShare = Math.min(0.7, Math.max(0.24, (ev.clientX - box.left) / box.width));
      },
      () => (draggingSplit = false),
    );
  }
</script>

<!-- A shimmer's bright bands: `text` again, over the muted text, seen through
     each moving band (see .sheen). -->
{#snippet sheen(text: string)}<span class="sheen" aria-hidden="true"><span data-text={text}></span></span><span class="sheen behind" aria-hidden="true"><span data-text={text}></span></span>{/snippet}

{#snippet chatItem(item: Item)}
      {#if item.kind === "user"}
        <div class="turn" class:being-edited={copilot.editing?.id === item.id}>
          {#each item.context as path (path)}
            {#if isImage(path) && !unloadable.has(path)}
              <button class="sent-image" aria-label="View {app.vault.name(path)}" onclick={() => (app.ui.viewImage = path)}>
                <img src={app.fileUrl(path)} alt={app.vault.name(path)} draggable="false" onerror={() => unloadable.add(path)} />
              </button>
            {/if}
          {/each}
          {#each item.pasted ?? [] as _, i (i)}
            <span class="sent-paste"><Icon name="clipboard" />Pasted text</span>
          {/each}
          {#if item.blocks?.length || item.context.some((path) => !isImage(path))}
            <div class="went" aria-label="Sent with it">
              {#each item.context.filter((path) => !isImage(path)) as path (path)}
                {@const name = app.vault.name(path) || app.tabName(path)}
                <button class="went-file" disabled={!app.vault.has(path)} onclick={() => openFile(path)}><PathIcon {app} {path} /><span>{name}</span></button>
              {/each}
              {#each item.blocks ?? [] as block, i (i)}
                <button class="went-file" disabled={!app.vault.has(block.path)} onclick={() => openFile(block.path, { line: block.from })}><Icon name={block.quote ? "text-quote" : "code"} /><span>{block.quote ?? snippetLabel(block, app.vault.name(block.path))}</span></button>
              {/each}
            </div>
          {/if}
          <div class="said">
            {#if !busy}
              <button class="icon-button edit" aria-label="Edit message" onclick={() => void copilot.edit(item.id)}><Icon name="pencil" /></button>
            {/if}
            {#if item.text || item.error}
              <div class="user" class:has-error={!!item.error}>
                {#if item.text}<div class="user-text">{item.text}</div>{/if}
                {#if item.error}<pre class="user-error"><code>{item.error}</code></pre>{/if}
              </div>
            {/if}
          </div>
        </div>
      {:else if item.kind === "agent"}
        <div class="agent-text" class:live={live(item)}>
          <Markdown text={item.text} streaming={live(item)} {wrapCodeLines} onlink={openLink} onwikilink={openWikilink} {resolves} onrun={runHtml} />
          {#if !live(item)}
            {@const asked = selections.get(item.id) ?? null}
            {@const edited = !busy ? turnEdits.get(item.id) : undefined}
            {#if edited}
              <TurnEdits {app} {copilot} userId={edited.userId} count={edited.files.length} paths={edited.checkpointed ? edited.files : undefined} latest={item.id === lastReply} />
            {/if}
            <div class="reply-actions" class:latest={item.id === lastReply}>
              {#if asked}
                <button
                  class="icon-button" aria-label="Replace selection"
                  onpointerenter={() => app.previewReplace(asked, item.text)} onpointerleave={() => app.previewReplace(asked, null)}
                  onfocus={() => app.previewReplace(asked, item.text)} onblur={() => app.previewReplace(asked, null)}
                  onclick={() => {
                    app.previewReplace(asked, null);
                    app.replaceSelection(asked, item.text);
                  }}><Icon name="replace" /></button>
              {/if}
              <button class="icon-button" class:copied={copied.is(item.id)} aria-label={copied.is(item.id) ? "Copied" : "Copy reply"} onclick={() => copy(item)}><Icon name={copied.is(item.id) ? "check" : "copy"} /></button>
              <button class="icon-button" aria-label="Insert into note" onclick={() => app.insertReply(item.text)}><Icon name="text-cursor-input" /></button>
              <button class="icon-button" aria-label="Save as note" onclick={() => saveReply(item.text)}><Icon name="file-plus" /></button>
              {#if !busy && retryable.has(item.id)}
                <button class="icon-button" aria-label="Retry reply" onclick={() => void copilot.regenerate(item.id)}><Icon name="rotate-ccw" /></button>
              {/if}
              {#if took.has(item.id)}<span class="took">{took.get(item.id)}</span>{/if}
            </div>
          {/if}
        </div>
      {:else if item.kind === "thought"}
        {@const open = opened.has(item.id)}
        <div class="thought">
          <button class="thought-row" aria-expanded={open} onclick={() => toggle(item.id)}>
            <span class="kind"><Icon name="sparkles" /></span>
            <span class="thought-label">Thought</span>
            <span class="chev" class:open><Icon name="chevron-right" /></span>
          </button>
          {#if open}
            <div class="thought-text">
              <Markdown text={item.text} streaming={live(item)} onlink={openLink} onwikilink={openWikilink} {resolves} />
            </div>
          {/if}
        </div>
      {:else if item.kind === "tool"}
        <ToolCall {app} tool={item} {source} {opens} onopen={openFile} />
      {:else if item.kind === "plan"}
        <div class="plan">
          <div class="plan-head"><Icon name="outline" /><span>Plan</span></div>
          <ol aria-label="Plan">
            {#each item.entries as entry, i (i)}
              <li class={entry.status}><span class="mark" aria-hidden="true">{#if entry.status === "completed"}<Icon name="check" />{/if}</span>{entry.content}</li>
            {/each}
          </ol>
        </div>
      {:else if item.kind === "notice"}
        <div class="notice {item.tone}">
          <Markdown text={item.text} onlink={openLink} onwikilink={openWikilink} {resolves} />
          {#if copilot.retries(item.id)}
            <button class="retry" disabled={copilot.working} onclick={() => void copilot.retry()}><Icon name="rotate-ccw" />Retry</button>
          {/if}
        </div>
      {/if}
{/snippet}

<div
  class="copilot"
  class:full={inTab}
  class:wide={!readable}
  class:has-preview={!!previewPath}
  class:preview-expanded={previewExpanded}
  class:dragging-split={draggingSplit}
  style:--measure={readable ? `${app.settings.values.lineLength}rem` : undefined}
  data-copilot
  data-keeps-focus
  bind:this={rootEl}
>
  <div class="chat-col" style:flex={previewPath && !previewExpanded ? `0 0 ${splitShare * 100}%` : undefined}>
  {#if copilot.showHistory}
  <ChatHistory {app} {copilot} />
  {:else}
  <div class="chat" class:streaming={copilot.status === "busy"} bind:this={scroller} {onscroll} onpointerdown={() => (settlingUntil = 0)} role="log" aria-label="Chat" aria-live="polite">
    <div class="chat-content">
    {#if copilot.items.length === 0 && copilot.status !== "busy" && !copilot.queued && starters.length && !copilot.draft.trim() && !copilot.snippets.length}
      <div class="starters">
        {#each starters as starter (starter.label)}
          <button class="starter" onclick={() => void copilot.send(starter.prompt)}><Icon name={starter.icon} /><span>{starter.label}</span></button>
        {/each}
      </div>
    {:else if copilot.items.length === 0 && !copilot.working && !copilot.queued}
      <div class="empty" aria-hidden="true"><Icon name="sparkles" /></div>
    {/if}
    {#each rows as row (row.id)}
      {#if row.kind === "steps"}
        {@const open = opened.has(row.id)}
        <div class="steps">
          <button class="thought-row" aria-expanded={open} onclick={() => toggle(row.id)}>
            <span class="kind" class:done={!going(row.items)}><Icon name={going(row.items) ? "wrench" : "check"} /></span>
            <span class="thought-label">{stepsLabel(row.items)}</span>
            <span class="chev" class:open><Icon name="chevron-right" /></span>
          </button>
          {#if open}{#each row.items as step (step.id)}{@render chatItem(step)}{/each}{/if}
        </div>
      {:else}
        {@render chatItem(row)}
      {/if}
    {/each}
    {#if copilot.status === "busy" || (copilot.status === "starting" && copilot.items.length === 0 && (!copilot.waking || copilot.queued))}
      <div class="working" role="status" aria-label={doing}>
        <span class="pulse" aria-hidden="true"><i></i></span>
        <span class="shimmer">{doing}…{@render sheen(`${doing}…`)}</span>
        {#if copilot.status === "busy" && elapsed}<span class="timer">{elapsed}</span>{/if}
      </div>
    {/if}
    {#if copilot.queued}
      {@const queuedError = errorOf(copilot.queued.snippets)}
      <div class="turn queued">
        <div class="said">
          <button class="icon-button edit" aria-label="Edit waiting message" onclick={() => copilot.unqueue()}><Icon name="pencil" /></button>
          <div class="user" class:has-error={!!queuedError}>
            {#if copilot.queued.message}<div class="user-text">{copilot.queued.message}</div>{/if}
            {#if queuedError}<pre class="user-error"><code>{queuedError}</code></pre>{/if}
          </div>
        </div>
      </div>
    {/if}
    {#if copilot.error}
      <div class="agent-error" role="alert">
        <div class="agent-error-title"><Icon name="circle-alert" /> {copilot.error.title}</div>
        {#if copilot.error.hint}<Markdown text={copilot.error.hint} onlink={openLink} />{/if}
        {#if copilot.error.detail}<pre>{copilot.error.detail}</pre>{/if}
        <button onclick={() => void copilot.reconnect()}>Try again</button>
      </div>
    {/if}
    </div>
  </div>
  {#if away}
    <!-- No height of its own: the button stands on whatever is under the chat,
         however tall the composer is. -->
    <div class="jump-at">
      <button class="jump" aria-label="Scroll to bottom" onclick={() => toEnd(true)}><Icon name="chevron-down" /></button>
    </div>
  {/if}
  {/if}

  <Composer {app} {copilot} {inTab} />
  </div>
  {#if previewPath}
    {#if !previewExpanded}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div class="stage-divider" role="separator" aria-orientation="vertical" aria-label="Resize preview" onpointerdown={startSplitDrag} ondblclick={() => (splitShare = 0.42)}></div>
    {/if}
    <div class="preview-col">
      <CopilotPreview {app} {copilot} path={previewPath} expanded={previewExpanded} onToggleExpand={() => (previewExpanded = !previewExpanded)} />
    </div>
  {/if}
</div>

<style>
  .copilot {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .chat-col {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .copilot.wide {
    --measure: 100%;
  }
  .copilot.full.has-preview {
    flex-direction: row;
  }
  .copilot.full.has-preview .chat-col {
    min-width: 280px;
  }
  .copilot.preview-expanded .chat-col {
    display: none;
  }
  .stage-divider {
    position: relative;
    flex: 0 0 1px;
    background: var(--border);
    --resize-cursor: col-resize;
    touch-action: none;
    z-index: 6;
  }
  .stage-divider::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: -4px;
    right: -4px;
    background: transparent;
    transition: background 0.12s;
  }
  .stage-divider:hover::after,
  .dragging-split .stage-divider::after {
    background: color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .preview-col {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
  }
  .dragging-split {
    --resize-cursor: col-resize;
    user-select: none;
    -webkit-user-select: none;
  }
  .dragging-split .preview-col {
    pointer-events: none;
  }
  /* Sized and set with the notes' text, as .cm-scroller / .cm-content are, so
     the font, text size and readable line length match Markdown files. */
  .chat {
    --ui-scale: var(--text-scale);
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    scrollbar-width: thin;
    display: flex;
    flex-direction: column;
    padding: 4px 16px 10px;
    font-family: var(--font-text);
    font-size: calc(14px * var(--text-scale));
    --h1-size: 1.2em;
    --h2-size: 1.2em;
    --h3-size: 1.08em;
    --h4-size: 1.08em;
    --h5-size: 1em;
    --h6-size: 1em;
    user-select: text;
  }
  /* Every button the size of the bar's, whatever the text size. */
  .chat :global(.icon-button) {
    width: var(--icon-box);
    height: var(--icon-box);
  }
  .chat-content {
    flex: 1 0 auto;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .copilot.full:not(.has-preview) .chat {
    padding: 2rem 3rem;
  }
  .copilot.full:not(.has-preview) .chat-content {
    max-width: var(--measure, 56rem);
    margin: 0 auto;
  }
  /* A new chat: the copilot's mark, faint in the middle, so the panel reads
     as ready rather than blank. */
  .empty {
    flex: 1;
    display: grid;
    place-items: center;
    color: var(--fg-faint);
    opacity: 0.7;
  }
  .starters {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    padding-bottom: 4px;
  }
  .starter {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    font-size: calc(var(--type-md) * var(--ui-scale));
    text-align: left;
    cursor: pointer;
  }
  .starter:hover,
  .starter:focus-visible {
    color: var(--fg);
  }
  /* A long chat scrolls; its items never squash (wrapped text would overlap). */
  .chat-content > :global(*) {
    flex-shrink: 0;
  }
  /* What you asked: a bubble on the right, like a sent message. */
  .turn {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 5px;
    margin: 14px 0 8px;
  }
  .turn:first-child {
    margin-top: 2px;
  }
  .said {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    width: 100%;
  }
  .said .edit {
    flex-shrink: 0;
    opacity: 0;
  }
  .turn:hover .edit,
  .edit:focus-visible {
    opacity: 1;
  }
  /* What sending the edit replaces. */
  .being-edited,
  .being-edited ~ :global(div) {
    opacity: 0.35;
  }
  .queued .user {
    opacity: 0.55;
  }
  .user {
    min-width: 0;
    max-width: 85%;
    padding: 7px 12px;
    border-radius: var(--radius-xl) var(--radius-xl) 4px var(--radius-xl);
    background: var(--accent-soft);
    color: var(--fg);
    line-height: 1.5;
  }
  .user-text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .user.has-error {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: 92%;
    padding: 8px 10px 10px;
  }
  .user.has-error .user-text {
    padding: 0 2px;
  }
  .user-error {
    margin: 0;
    padding: 8px 10px;
    border-radius: var(--radius-md);
    background: var(--output-bg);
    color: var(--danger);
    font: calc(var(--code-size) - 1px)/1.45 var(--font-mono);
    font-variant-ligatures: none;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: calc(10 * 1.45em);
    overflow: auto;
  }
  .user-error code {
    font: inherit;
    background: none;
  }
  /* The files that went with it, under its bubble. */
  .went {
    order: 1;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 2px 4px;
    max-width: 100%;
  }
  .went-file {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    max-width: calc(220px * var(--ui-scale));
    padding: 1px 5px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    font-family: var(--font-ui);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    cursor: pointer;
  }
  .went-file:disabled {
    cursor: default;
  }
  .went-file:enabled:hover {
    color: var(--fg);
  }
  .went-file > span:last-child {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .sent-paste {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--fg-muted);
    font-family: var(--font-ui);
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  /* A sent image: the picture in a square, opening big when clicked. */
  .sent-image {
    width: calc(var(--row-lg) * 1.5 * var(--ui-scale));
    height: calc(var(--row-lg) * 1.5 * var(--ui-scale));
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl);
    overflow: hidden;
    background: var(--bg);
    cursor: zoom-in;
  }
  .sent-image img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .agent-text {
    position: relative;
    margin: 4px 0 12px;
    padding: 0 2px;
    line-height: 1.65;
  }
  /* While a reply streams in, replies out of view aren't laid out or drawn
     again: in a long chat that took longer than a frame, so the text
     juddered in. Each keeps the height it was last drawn at, so nothing moves. */
  .agent-text > :global(.md) {
    contain-intrinsic-size: auto 200px;
  }
  .chat.streaming .agent-text:not(.live) > :global(.md),
  :global(html.sizing-font) .agent-text > :global(.md) {
    content-visibility: auto;
  }
  .agent-text:not(.live) {
    content-visibility: auto;
    contain-intrinsic-size: auto 96px;
  }
  .reply-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-top: 6px;
    opacity: 0;
    transition: opacity 120ms;
  }
  .reply-actions.latest,
  .agent-text:hover .reply-actions,
  .reply-actions:focus-within {
    opacity: 1;
  }
  .took {
    margin-left: 6px;
    color: var(--fg-faint);
    font-family: var(--font-ui);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
  }
  .reply-actions .icon-button {
    color: var(--fg-muted);
  }
  .reply-actions .icon-button:hover {
    color: var(--fg);
  }
  .reply-actions .copied {
    color: var(--success);
  }
  .jump-at {
    position: relative;
    flex-shrink: 0;
  }
  .jump {
    position: absolute;
    left: 50%;
    bottom: 8px;
    transform: translateX(-50%);
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0;
    border-radius: 50%;
    background: var(--bg-raised);
    color: var(--fg-muted);
    box-shadow: var(--shadow-float);
    cursor: pointer;
  }
  .jump:hover {
    color: var(--fg);
  }
  .jump:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .thought {
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  .thought-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 4px 8px;
    margin-left: -8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .thought-row:hover {
    color: var(--fg);
  }
  .kind {
    display: flex;
    width: var(--icon-size);
    justify-content: center;
    color: var(--fg-faint);
  }
  .kind.done {
    color: var(--success);
  }
  .chev {
    display: flex;
    color: var(--fg-faint);
    transition: transform 0.15s;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .steps .thought-label {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .thought-text {
    margin: 2px 0 6px 24px;
    padding: 2px 0 2px 12px;
    border-left: 2px solid var(--border);
    color: var(--fg-muted);
    font-style: italic;
    line-height: 1.55;
    overflow-wrap: anywhere;
    max-height: 240px;
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .thought-text > :global(.md) {
    font-family: inherit;
    line-height: inherit;
    color: inherit;
  }
  .thought-text :global(p) {
    margin-bottom: 4px;
  }
  .thought-text :global(strong) {
    font-weight: 600;
  }
  .plan {
    margin: 8px 0;
    padding: 14px 16px;
    border-radius: var(--radius-xl);
    background: var(--soft);
    font-size: calc(var(--type-md) * var(--ui-scale));
    line-height: 1.45;
  }
  .plan-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-weight: 600;
    color: var(--fg-muted);
  }
  .plan ol {
    display: flex;
    flex-direction: column;
    gap: 10px;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .plan li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .plan .mark {
    flex-shrink: 0;
    display: grid;
    place-items: center;
    /* An 11px check inside a 16px ring, aligned with the first line of text. */
    width: calc(16px * var(--ui-scale));
    height: calc(16px * var(--ui-scale));
    margin-top: calc(1px * var(--ui-scale));
    border: 1.5px solid var(--border);
    border-radius: 50%;
  }
  .plan li.completed {
    color: var(--fg-muted);
  }
  .plan li.completed .mark {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--bg);
  }
  .plan li.in_progress {
    font-weight: 600;
  }
  .plan li.in_progress .mark {
    border-color: var(--mark);
    border-top-color: var(--accent);
    border-right-color: var(--accent);
    /* The shared `spin` (app.css), slower for a plan step. */
    animation: spin 1.1s linear infinite;
  }
  .notice {
    align-self: center;
    margin: 4px 0;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    color: var(--fg-muted);
  }
  .notice.error {
    color: var(--danger);
    align-self: stretch;
    overflow-wrap: anywhere;
  }
  .retry {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 6px;
    color: var(--fg);
  }
  .retry:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .working {
    display: flex;
    align-items: center;
    gap: 8px;
    /* Flush left, in line with the rows above it. */
    padding: 6px 8px 2px 0;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
  .pulse {
    display: grid;
    place-items: center;
    width: 16px;
    height: 16px;
    flex-shrink: 0;
  }
  .pulse i {
    width: 13px;
    height: 13px;
    border: 1.75px solid var(--mark);
    border-top-color: var(--accent);
    border-right-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  /* Bright bands sweep left to right across muted text, every 2.2 s: each a
     quarter of the text's width either side of its middle, the second 2.5
     widths behind the first. Only transforms animate, which the compositor
     runs: a sweep of background-position restyled and repainted every frame
     the agent was busy. Each band (.sheen, masked to it) moves one way and
     its copy of the text the other, so the text stays put. */
  .shimmer {
    position: relative;
    color: var(--fg-muted);
  }
  .sheen {
    position: absolute;
    inset: 0;
    -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 25%, transparent 50%);
    mask-image: linear-gradient(90deg, transparent 0%, #000 25%, transparent 50%);
    pointer-events: none;
    animation: sheen 2.2s linear infinite;
  }
  .sheen > span {
    position: absolute;
    inset: 0;
    color: var(--fg);
    animation: sheen-text 2.2s linear infinite;
  }
  .sheen > span::after {
    content: attr(data-text);
  }
  @keyframes sheen {
    from {
      transform: translateX(-50%);
    }
    to {
      transform: translateX(325%);
    }
  }
  .sheen.behind {
    animation-name: sheen-behind;
  }
  .sheen.behind > span {
    animation-name: sheen-text-behind;
  }
  @keyframes sheen-text {
    from {
      transform: translateX(50%);
    }
    to {
      transform: translateX(-325%);
    }
  }
  @keyframes sheen-behind {
    from {
      transform: translateX(-300%);
    }
    to {
      transform: translateX(75%);
    }
  }
  @keyframes sheen-text-behind {
    from {
      transform: translateX(300%);
    }
    to {
      transform: translateX(-75%);
    }
  }
  .timer {
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
    color: var(--fg-muted);
  }
  .agent-error {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--danger) 10%, var(--bg));
    font-size: calc(var(--type-sm) * var(--ui-scale));
  }
  .agent-error-title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    color: var(--danger);
  }
  .agent-error pre {
    margin: 0;
    max-height: 140px;
    overflow: auto;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: var(--bg-alt);
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: calc(var(--type-xs) * var(--ui-scale));
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--fg-muted);
  }
  .agent-error button,
  .retry {
    align-self: flex-start;
    padding: 3px 12px;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    cursor: pointer;
  }
  @media (prefers-reduced-motion: reduce) {
    .sheen {
      display: none;
    }
  }
</style>
