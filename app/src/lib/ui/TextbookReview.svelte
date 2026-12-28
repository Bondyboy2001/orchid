<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { TextbookPreview } from "../ipc";
  import { isMarkdownBook } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { app }: {app: Orchid} = $props();
  const path = untrack(() => app.workspace.activePath ?? "");
  const doc = isMarkdownBook(path) ? untrack(() => app.docs.peek(path)) : null;
  const original = doc ? untrack(() => app.docs.openText(path)) : null;
  let report = $state.raw<TextbookPreview>();
  let error = $state("");
  let busy = $state(false);
  let applied = $state(false);
  let tab = $state<"Review" | "Chapters" | "Changes" | "PDF evidence">("Review");
  let limit = $state(50);
  let close: HTMLButtonElement;
  const rows = $derived(report ? {
    Review: report.findings,
    Chapters: report.chapters,
    Changes: report.changes,
    "PDF evidence": report.evidence ?? [],
  } : null);

  let keepOutputs = $state(false);
  let previewSeq = 0;
  let destroyed = false;
  function preview() {
    const seq = ++previewSeq;
    report = undefined;
    error = "";
    limit = 50;
    if (original === null) {error = "Open a Markdown book first."; return;}
    void app.backend.textbookPreview(path, original, !keepOutputs).then(result => {
      if (destroyed || seq !== previewSeq) return;
      report = result;
      if (!result.findings.length && tab === "Review") tab = "Changes";
    }).catch(e => {
      if (destroyed || seq !== previewSeq) return;
      error = errorMessage(e);
    });
  }

  onDestroy(() => {
    destroyed = true;
  });

  onMount(() => {
    close.focus();
    preview();
  });

  async function jump(line?: number, page?: number) {
    const pdf = page && report?.pdf?.path;
    if (pdf) {
      try {
        await app.vault.loadCompanionPdf(pdf);
      } catch (e) {
        app.notify(errorMessage(e));
        return;
      }
      if (app.ui.overlay?.kind !== "textbook-review" || app.workspace.activePath !== path) return;
    }
    app.closeOverlay();
    if (pdf) app.open(pdf, { newTab: true, page });
    else app.open(path, { line });
  }

  async function apply() {
    if (!report || !report.stable || original === null || busy) return;
    const expected = applied ? report.candidate : original;
    const next = applied ? original : report.candidate;
    const unchanged = () => app.workspace.activePath === path && app.docs.peek(path) === doc && app.docs.openText(path) === expected &&
      !app.locked.has(path) && app.ui.overlay?.kind === "textbook-review";
    busy = true;
    try {
      if (!unchanged()) throw Error("The note changed or is locked. Reopen the review.");
      await app.docs.flush(path);
      await app.backend.keepNoteVersion(path);
      if (!unchanged() || !app.docs.edit(path, () => next)) throw Error("The note changed. Reopen the review.");
      applied = !applied;
    } catch(e) { error = errorMessage(e); }
    finally { busy = false; }
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      app.closeOverlay();
    }
    event.stopPropagation();
  }
</script>

<Modal class="modal textbook" aria-label="Review textbook cleanup" tabindex={-1} onkeydown={onKey} onclose={() => app.closeOverlay()}>
  <header>
    <h2>Textbook cleanup</h2>
    <button class="icon-button" aria-label="Close" bind:this={close} onclick={() => app.closeOverlay()}><Icon name="x" /></button>
  </header>
  {#if error}<p class="alert" role="alert">{error}</p>{/if}
  {#if original !== null}
    <label class="toggle-row">
      <span>Keep generated output blocks</span>
      <input
        class="switch"
        type="checkbox"
        checked={keepOutputs}
        disabled={busy || applied || (!report && !error)}
        onchange={(event) => { keepOutputs = event.currentTarget.checked; preview(); }}
      />
    </label>
  {/if}
  {#if report && rows}
    <div class="meta">
      <p>{[...new Set(report.sections.flatMap(s => s.profiles))].join(" · ")} · {report.math?.total ?? 0} formulas checked</p>
      <p>{report.preservation.bodyRetention.toFixed(3)}% normalized body words retained · {report.preservation.captionChecks} caption checks</p>
      {#if report.preservation.removedOutputs}<p>{report.preservation.removedOutputs} generated output blocks removed after the retention check.</p>{/if}
      {#if !report.stable}<p class="alert" role="alert">A second pass would make more changes. Saving is disabled.</p>{/if}
      {#if report.unavailable || report.math?.unavailable}<p>{[report.unavailable, report.math?.unavailable].filter(Boolean).join(" · ")}</p>{/if}
      {#if !report.pdf}<p>No companion PDF found. Source comparisons unavailable.</p>{/if}
    </div>
    <nav aria-label="Review sections">
      <div class="segmented" role="radiogroup" aria-label="Review sections">
        {#each ["Review", "Chapters", "Changes", "PDF evidence"] as name}
          {@const key = name as keyof typeof rows}
          <button type="button" role="radio" aria-checked={tab === key} onclick={() => { tab = key; limit = 50; }}>
            <span>{key}</span>
            <span class="count">{rows[key].length}</span>
          </button>
        {/each}
      </div>
    </nav>
    {#key tab}
      <section>
        {#each rows[tab].slice(0, limit) as entry}
          <article>
            {#if Array.isArray(entry)}
              <div class="entry-head"><button class="chip-btn" type="button" onclick={() => jump(undefined, entry[2])}>PDF page {entry[2]}</button></div>
              <pre class="old">{entry[0]}</pre><pre class="new">{entry[1]}</pre>
            {:else if "structural" in entry}
              <div class="entry-head">
                <button class="chip-btn" type="button" onclick={() => jump(applied ? entry.line : entry.originalLine)}>{entry.title}</button>
                <span class="muted">{entry.structural} structural flags · {entry.quality} validation flags</span>
              </div>
            {:else}
              <div class="entry-head">
                {#if entry.line && !applied}<button class="chip-btn" type="button" onclick={() => jump(entry.line)}>Line {entry.line}</button>{/if}
                {#if "message" in entry && entry.page}<button class="chip-btn" type="button" onclick={() => jump(undefined, entry.page)}>PDF page {entry.page}</button>{/if}
              </div>
              {#if "message" in entry}
                <div class="message">{#if entry.priority}<strong class="priority">{entry.priority}</strong> {/if}{entry.message}</div>
              {:else}
                {#if entry.before}<pre class="old">{entry.before}</pre>{/if}
                {#if entry.after}<pre class="new">{entry.after}</pre>{/if}
              {/if}
            {/if}
          </article>
        {:else}
          <p class="empty">No entries in this view.</p>
        {/each}
        {#if rows[tab].length > limit}
          <div class="more"><button class="button" type="button" onclick={() => (limit += 50)}>Show more</button></div>
        {/if}
      </section>
    {/key}
    <footer>
      <span class="muted">{applied ? "Applied. A version was saved." : "Preview only. Review flags stay unchanged."}</span>
      <button class="button primary" type="button" disabled={busy || !report.stable || !report.changes.length || app.locked.has(path) || !!error} onclick={apply}>
        {applied ? "Undo cleanup" : "Apply changes"}
      </button>
    </footer>
  {:else if !error}
    <p class="empty" role="status">Checking the note, examples and PDF…</p>
  {/if}
</Modal>

<style>
  :global(.modal.textbook) {
    width: min(calc(48rem * var(--ui-scale)), 92vw);
    max-height: 82vh;
    top: 9vh;
    padding: 18px;
    gap: 12px;
    outline: none;
  }
  header,
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--gap);
    flex-wrap: wrap;
  }
  h2 {
    margin: 0;
    font-size: calc(16px * var(--ui-scale));
    font-weight: 700;
    line-height: 1.35;
    color: var(--fg);
  }
  .toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    color: var(--fg-muted);
    font-size: calc(13px * var(--ui-scale));
  }
  .switch {
    appearance: none;
    -webkit-appearance: none;
    position: relative;
    width: 40px;
    height: 24px;
    flex-shrink: 0;
    margin: 0;
    border: 0;
    border-radius: 12px;
    background: var(--soft-hover);
    cursor: pointer;
    transition: background 0.12s;
  }
  .switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.12s;
  }
  .switch:checked {
    background: var(--accent);
  }
  .switch:checked::after {
    transform: translateX(16px);
  }
  .switch:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .meta {
    display: grid;
    gap: 4px;
    padding: 10px 12px;
    border-radius: var(--radius-lg);
    background: var(--soft);
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
  }
  .meta p,
  .empty,
  .alert {
    margin: 0;
    line-height: 1.45;
  }
  .alert {
    color: var(--danger);
  }
  nav .segmented {
    display: flex;
    width: 100%;
  }
  nav .segmented > button {
    flex: 1 1 0;
    min-width: 0;
  }
  .count {
    font-size: calc(11.5px * var(--ui-scale));
    color: var(--fg-faint);
    font-variant-numeric: tabular-nums;
  }
  nav .segmented > button[aria-checked="true"] .count {
    color: inherit;
    opacity: 0.8;
  }
  section {
    display: grid;
    gap: 8px;
    overflow-y: auto;
    scrollbar-width: thin;
    min-height: 5rem;
  }
  article {
    display: grid;
    gap: 6px;
    padding: 10px 12px;
    border-radius: var(--radius-lg);
    background: var(--soft);
    overflow-wrap: anywhere;
  }
  .entry-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip-btn {
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--chip);
    box-shadow: var(--chip-shadow);
    color: var(--fg);
    font-size: calc(12px * var(--ui-scale));
    font-weight: 560;
    cursor: pointer;
  }
  .muted {
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
  }
  .message {
    line-height: 1.45;
  }
  .priority {
    color: var(--warn);
  }
  .empty {
    padding: 20px 0;
    text-align: center;
    color: var(--fg-muted);
  }
  .more {
    display: flex;
    justify-content: center;
    padding: 4px 0;
  }
  pre {
    margin: 0;
    padding: 6px 10px;
    border-radius: var(--radius-md);
    font-family: var(--font-mono);
    font-size: calc(12px * var(--ui-scale));
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .old {
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    border-left: 3px solid var(--danger);
  }
  .new {
    background: color-mix(in srgb, var(--success) 12%, transparent);
    border-left: 3px solid var(--success);
  }
</style>
