<script module lang="ts">
  import { lazyComponent } from "../lazy.svelte";

  const cellMarkup = lazyComponent(() => import("./CellMarkup.svelte"));
</script>

<script lang="ts">
  // A cell's output under its code block, boxed as the block is: a slim header
  // (how the run ended and how long it took, then copy and clear) and what
  // the cell printed, showed or raised.
  import type { AnsiPart } from "../ipc";

  import { type Cell, cellOutputText, formatErrorOutput } from "../state/notebooks.svelte";
  import type { CodeAsk } from "../state/copilotHelpers";
  import Icon from "./Icon.svelte";
  import { Copied, writeClipboard } from "./copied.svelte";
  import RenderedMedia from "./RenderedMedia.svelte";
  import { OUTPUT_LIMIT } from "../notebook/run";
  import { canCopyOutput, hasFailed, outputHead, trimmedPlain } from "../state/cellOutputView";
  import { svgError } from "../renderError";
  import { markFrames } from "../notebook/traceback";

  let { cell, hold = 0, onClear, onStop, onAnswer, mediaUrl, onAsk, onLink, onLine }: {
    cell: Cell;
    /** The height (px, margin and all) the cell's last run's output was
     *  drawn at: kept by the wrapper while this run waits or runs, so the page
     *  doesn't jump without stretching an empty output box. */
    hold?: number;
    /** Left out where there's nothing to clear (a Jupyter notebook's saved output). */
    onClear?: () => void;
    onStop: () => void;
    /** The line typed for the cell's `input()`. */
    onAnswer: (value: string) => void;
    /** URL a rendered video or picture loads from. */
    mediaUrl: (path: string) => string;
    /** Send the cell to the copilot, to have its error fixed or explained;
     *  left out where it can't (a Jupyter notebook). */
    onAsk?: (ask?: CodeAsk) => void;
    /** A link in Markdown or HTML output was clicked. */
    onLink?: (href: string) => void;
    /** The "line N" of a traceback frame in this cell was clicked: move to
     *  that line of the code. Left out where there's no editor to move in. */
    onLine?: (line: number) => void;
  } = $props();

  let now = $state(Date.now());
  $effect(() => {
    if (cell.status !== "running") return;
    const timer = setInterval(() => (now = Date.now()), 100);
    return () => clearInterval(timer);
  });

  const head = $derived(outputHead(cell, now));
  /** Each error output's parts, with a traceback's "line N" frames marked
   *  (when a click can go to them); redone only when the outputs change. */
  const errorParts = $derived(
    cell.outputs.map((o) => {
      if (o.type !== "error") return [];
      const parts = o.parts ?? trimmedPlain(formatErrorOutput(o));
      return onLine ? markFrames(parts, cell.count, cell.code.split("\n").length) : parts;
    }),
  );
  const held = $derived(hold > 0 && (cell.status === "queued" || cell.status === "running") ? hold : 0);
  const copyable = $derived(canCopyOutput(cell));
  const fixable = $derived(hasFailed(cell));
  /** A tick stands in for the copy icon for a moment after a copy. */
  const copied = new Copied();
  /** The line being typed for `input()`; focused as the cell asks, without
   *  moving the page. */
  let typed = $state("");
  const prompt = $derived.by(() => {
    const raw = cell.asking?.prompt;
    if (!raw) return null;
    const nl = raw.lastIndexOf("\n");
    if (nl < 0) return { before: "", last: raw.trimEnd() };
    return {
      before: raw.slice(0, nl).replace(/\r$/, ""),
      last: raw.slice(nl + 1).trimEnd(),
    };
  });
  /** Focused and typed into without moving the page: WebKit scrolls a field
   *  below the screen into view at the first key, which runs never do. */
  const focusQuietly = (el: HTMLTextAreaElement) => {
    el.focus({ preventScroll: true });
    const s = el.closest<HTMLElement>(".cm-scroller");
    if (!s) return;
    // WebKit reveals the caret a frame or so after the key: any scroll in
    // that moment is put back.
    let top = 0, left = 0, until = 0;
    const hold = () => {
      if (performance.now() > until) { top = s.scrollTop; left = s.scrollLeft; }
      until = performance.now() + 200;
    };
    const back = () => {
      if (performance.now() > until) return;
      if (s.scrollTop !== top) s.scrollTop = top;
      if (s.scrollLeft !== left) s.scrollLeft = left;
    };
    el.addEventListener("beforeinput", hold);
    el.addEventListener("input", back);
    el.addEventListener("keyup", back);
    s.addEventListener("scroll", back);
    return {
      destroy() {
        el.removeEventListener("beforeinput", hold);
        el.removeEventListener("input", back);
        el.removeEventListener("keyup", back);
        s.removeEventListener("scroll", back);
      },
    };
  };
  function answerKey(e: KeyboardEvent) {
    if (e.key !== "Enter" || e.isComposing) return; // ⇧↵ too: one line only
    e.preventDefault();
    e.stopPropagation();
    onAnswer(typed.replace(/\r?\n/g, " ")); // a pasted line break isn't Enter
    typed = "";
  }
  const src = (mime: string, data: string) =>
    mime === "image/svg+xml" ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data)}` : `data:${mime};base64,${data}`;
</script>

<div class="cell-output-hold" class:held={held} style:--held={held ? `${held}px` : null}>
<div class="cell-output" data-status={cell.status}>
  <div class="head">
    <!-- One run of text, so the dot has a space either side, not the row's gap. -->
    <span class="ran"><span class="status" class:ok={head.tone === "ok"} class:bad={head.tone === "bad"}>{head.text}</span>{#if head.time}{" "}<span class="time">· {head.time}</span>{/if}</span>
    <span class="spacer"></span>
    {#if cell.status === "running"}
      <button class="icon-button" aria-label="Stop cell" onclick={onStop}><Icon name="square" /></button>
    {/if}
    {#if onAsk}
      {#if fixable}<button class="icon-button" aria-label="Explain error" onclick={() => onAsk("explain")}><Icon name="help" /></button>{/if}
      <button class="icon-button" aria-label={fixable ? "Fix with Copilot" : "Ask Copilot"} onclick={() => onAsk(fixable ? "fix" : undefined)}><Icon name="sparkles" /></button>
    {/if}
    {#if copyable}
      <button class="icon-button" class:copied={copied.on} aria-label={copied.on ? "Copied" : "Copy output"} onclick={() => void copied.copy(() => writeClipboard(cellOutputText(cell)))}>
        <Icon name={copied.on ? "check" : "copy"} />
      </button>
    {/if}
    {#if onClear}<button class="icon-button" aria-label="Clear output" onclick={onClear}><Icon name="x" /></button>{/if}
  </div>
  {#snippet spans(parts: AnsiPart[])}{#each parts as p, j (j)}{#if p.cls}<span class={p.cls}>{p.text}</span>{:else}{p.text}{/if}{/each}{/snippet}
  {#snippet failed(parts: (AnsiPart & { line?: number })[])}
    {#each parts as p, j (j)}
      {#if p.line !== undefined}
        {@const line = p.line}
        <button type="button" class="tb-line {p.cls ?? ''}" onclick={() => onLine?.(line)}>{p.text}</button>
      {:else}
        {@render spans([p])}
      {/if}
    {/each}
  {/snippet}
  {#snippet coloured(text: string)}{@render spans(trimmedPlain(text))}{/snippet}
  {#if cell.error || cell.outputs.length || cell.asking}
    <!-- All of it, as tall as it is; with Expand cell output off, one scroll
         box that stays about 24 lines tall. -->
    <div class="body">
      {#if cell.error}<p class="note error-note">{cell.error}</p>{/if}
      {#each cell.outputs as o, i (i)}
        {#if o.type === "stream"}
          {@const view = cell.stream(i)}
          {#if view.pages.length || view.tail.length}
            <pre>{#each view.pages as page, p (p)}<span class="output-page">{@render spans(page)}</span>{/each}{@render spans(view.tail)}</pre>
          {/if}
        {:else if o.type === "value"}
          <pre class="value">{#if o.parts}{@render spans(o.parts)}{:else}{@render coloured(o.text)}{/if}</pre>
        {:else if o.type === "markup"}
          {#if cellMarkup.value}
            {@const CellMarkup = cellMarkup.value}
            <CellMarkup mime={o.mime} text={o.text} {onLink} />
          {/if}
        {:else if o.type === "image" && o.mime === "image/svg+xml" && svgError(o.data)}
          <!-- An SVG that can't show: its source, marked Error. -->
          <div class="svg-error"><span class="render-error">{svgError(o.data)}</span><pre>{o.data}</pre></div>
        {:else if o.type === "image"}
          <img src={src(o.mime, o.data)} alt="Cell output" loading="lazy" decoding="async" />
        {:else if o.type === "media"}
          <RenderedMedia src={mediaUrl(o.path)} mime={o.mime} alt="Cell output" />
        {:else if o.type === "error"}
          <pre class="error">{@render failed(errorParts[i])}</pre>
        {:else if o.type === "note"}
          <p class="note">{o.text}</p>
        {:else if o.type === "truncated"}
          <p class="note">Output past {OUTPUT_LIMIT} was dropped.</p>
        {/if}
      {/each}
      {#if cell.asking}
        <label class="ask">
          {#if prompt?.before}<span class="prompt before">{prompt.before}</span>{/if}
          {#if prompt?.last}<span class="prompt">{prompt.last}</span>{/if}
          <!-- A one-line textarea, not an input: macOS offers AutoFill (codes
               from Messages, passwords) on inputs, never on a textarea. -->
          <span class="field"><textarea rows="1" class:secret={cell.asking.password} bind:value={typed} onkeydown={answerKey} use:focusQuietly autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Input"></textarea></span>
        </label>
      {/if}
    </div>
  {/if}
</div>
</div>

<style>
  /* Global: finished text is plain DOM (cells.ts). */
  :global {
    .cell-output {
      margin: 0 0 8px;
      /* A well under its block, joined to it: the code's slip sits in it, the
         well shading its own top where the slip would cast. */
      border-radius: 0 0 var(--code-block-radius, var(--radius-md)) var(--code-block-radius, var(--radius-md));
      background: var(--output-bg);
      box-shadow: var(--output-shade);
      /* All of it is sized with the code, as its block's buttons are: the
         head's text and icons, and what was printed. */
      --ui-scale: var(--code-scale);
      font: calc(var(--code-size) - 1px)/1.45 var(--font-mono);
      font-variant-ligatures: none;
      color: var(--fg);
      overflow: hidden;
    }
    .cell-output .head {
      display: flex;
      align-items: center;
      /* The block's buttons' gap and inset, so the icons line up under them. */
      gap: 4px;
      padding: 8px 6px 2px 10px;
      font: calc(var(--type-sm) * var(--ui-scale)) var(--font-ui);
      color: var(--fg-muted);
    }
    /* A head with no output under it keeps as much room below as above. */
    .cell-output .head:last-child { padding-bottom: 8px; }
    .cell-output .status.ok { color: var(--success); }
    .cell-output .status.bad { color: var(--danger); }
    .cell-output .ran { font-variant-numeric: tabular-nums; }
    .cell-output .spacer { flex: 1; }
    /* The block's buttons' size, so a cell's icons are all one. */
    .cell-output .head .icon-button { --icon-button: 22px; }
    .cell-output .head .copied { color: var(--success); }
    .capped-output .cell-output .body {
      max-height: calc(24 * 1.45em);
      overflow: auto;
    }
    .cell-output > .body > pre, .cell-output .svg-error pre, .cm-cell-output .cell-output .body pre, .cell-output .note {
      display: block;
      margin: 0;
      padding: 6px 10px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    /* Laid out by itself: a line printed doesn't lay out those before again. */
    .cell-output .output-page { display: block; }
    .cell-output .stderr { background: color-mix(in srgb, var(--danger) 7%, transparent); }
    .cell-output .note { font: calc(var(--type-sm) * var(--ui-scale)) var(--font-ui); color: var(--fg-muted); }
    .cell-output .error-note { color: var(--danger); }
    .cell-output .ansi-red { color: var(--danger); }
    .cell-output .ansi-green { color: var(--success); }
    .cell-output .ansi-yellow { color: var(--warn); }
    .cell-output .ansi-magenta { color: var(--code-number); }
    .cell-output .ansi-blue, .cell-output .ansi-cyan { color: var(--code-type); }
    .cell-output .ansi-bold { font-weight: 700; }
  }
  .cell-output-hold {
    display: flow-root;
  }
  /* Its last run's height, kept outside the box so the page doesn't jump
     while waiting or running without stretching an empty output box. */
  .cell-output-hold.held {
    box-sizing: border-box;
    min-height: var(--held);
  }
  .body :global(img) { display: block; max-width: calc(100% - 20px); margin: 8px 10px; }
  .body :global(.player) { margin: 8px 10px; max-width: calc(100% - 20px); }
  .ask {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    padding: 6px 10px 8px;
  }
  .prompt { white-space: pre-wrap; word-break: break-word; }
  .prompt.before { flex-basis: 100%; }
  .field {
    flex: 1 1 16ch;
    display: flex;
    align-items: center;
    height: calc(var(--field) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border-radius: var(--radius-md);
    background: var(--soft);
  }
  .field:focus-within { background: var(--bg); box-shadow: 0 0 0 2px var(--accent); }
  .field textarea {
    flex: 1;
    min-width: 0;
    height: 1.45em;
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: var(--fg);
    outline: none;
    resize: none;
    overflow: hidden;
    white-space: pre;
  }
  .field textarea.secret { -webkit-text-security: disc; }
  .error { color: var(--danger); }
  /* The frame's "line N": a link that moves to that line, drawn as the text around it. */
  .tb-line { display: inline; margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
  .tb-line:hover { color: var(--accent); }
  .svg-error { position: relative; }
  .svg-error .render-error { position: absolute; top: 6px; right: 10px; }
</style>
