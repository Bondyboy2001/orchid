<script lang="ts">
  // Run file's panel: a program's output as it arrives, under the editor, or a
  // manim file's scenes played beside it (rendered again when it changes).
  import type { Orchid } from "../app.svelte";
  import { displayName, fileName, inVault, parentOf } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import { followPointer } from "../primitives/drag";
  import Icon from "./Icon.svelte";
  import { OUTPUT_LIMIT, runTime } from "../notebook/run";
  import type { Run } from "../state/runs.svelte";
  import { Copied, writeClipboard } from "./copied.svelte";
  import RenderedMedia from "./RenderedMedia.svelte";

  let { app, path, run, saved }: { app: Orchid; path: string; run: Run; saved: string } = $props();
  const compile = $derived(run.kind === "compile");
  const scene = $derived(run.kind === "scene");
  const height = $derived(app.runs.height);

  const status = $derived.by(() => {
    if (run.running) return compile ? "Compiling…" : "Running…";
    if (run.error) return compile ? "Couldn't compile" : "Couldn't run";
    const exit = run.exit;
    if (!exit) return "";
    if (exit.stopped) return `Stopped · ${runTime(exit.millis)}`;
    if (exit.code === 0) return `Finished · ${runTime(exit.millis)}`;
    if (exit.code === null) return `Ended by a signal · ${runTime(exit.millis)}`;
    return `Exited with code ${exit.code} · ${runTime(exit.millis)}`;
  });
  /** Green for a clean exit, red for an error; a stop is neither. */
  const outcome = $derived.by(() => {
    if (run.running || run.exit?.stopped) return null;
    if (run.error || (run.exit && run.exit.code !== 0)) return "failed";
    return run.exit ? "ok" : null;
  });

  function again() {
    app.runFile(path, compile).catch((e) => app.notify(errorMessage(e)));
  }

  // A scene renders again when the file changes on disk. A change while it
  // renders waits for the render to end.
  $effect(() => {
    if (scene && app.runs.stale(path, saved)) again();
  });

  /** Keep the newest output in view, unless the user scrolled up to read. */
  let outputEl = $state<HTMLElement | null>(null);
  let stick = true;
  function onOutputScroll(e: Event) {
    const node = e.currentTarget as HTMLElement;
    stick = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
  }
  $effect(() => {
    run.output.length;
    run.error;
    const node = outputEl;
    if (!node || !stick) return;
    const raf = requestAnimationFrame(() => {
      if (stick && outputEl === node) node.scrollTop = node.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  });

  const copied = new Copied();
  function copyOutput() {
    const parts: string[] = [];
    for (const part of run.output) {
      if (part.kind === "command") parts.push(`${parts.length ? "\n" : ""}$ ${part.text}\n`);
      else if (part.kind === "truncated") parts.push(`\n… output past ${OUTPUT_LIMIT} was left out\n`);
      else parts.push(part.text);
    }
    if (run.error) parts.push(run.error);
    const text = parts.join("");
    if (text) void copied.copy(() => writeClipboard(text));
  }
  $effect(() => () => copied.clear());

  /** Resolve a `file` path printed in output to a vault-relative path, if it
   *  belongs to the open vault. */
  function resolveOutputFile(rawFile: string): string | null {
    const normalized = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized) return null;
    const rel = inVault(app.vault.info?.root, normalized);
    if (app.vault.has(rel)) return rel;
    // Resolve relative to the current file's folder (supporting `../`).
    const baseParts = parentOf(path) ? parentOf(path).split("/") : [];
    const relParts = normalized.split("/");
    const joined = [...baseParts];
    for (const seg of relParts) {
      if (!seg || seg === ".") continue;
      if (seg === "..") joined.pop();
      else joined.push(seg);
    }
    const relative = joined.join("/");
    if (relative && app.vault.has(relative)) return relative;
    const currentName = fileName(path);
    if (normalized === currentName || normalized.endsWith(`/${currentName}`)) return path;
    const suffix = normalized.includes("/") ? `/${normalized}` : null;
    for (const f of app.vault.files()) {
      if (suffix ? f.endsWith(suffix) : fileName(f) === normalized) return f;
    }
    return null;
  }

  /** Jump to `line` (1-based) in any vault-relative `file:line` reference when
   *  the user clicks it in the output. */
  function jumpFromClick(e: MouseEvent) {
    if (window.getSelection()?.toString()) return;
    const node = e.currentTarget as HTMLElement;
    const range = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const text = range?.startContainer.textContent;
    if (!text) return;
    const offset = range.startOffset;
    const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = text.indexOf("\n", offset);
    const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    const m =
      /File "([^"]+)", line (\d+)/.exec(line)
      ?? /([^\s"'<>():]+?\.[A-Za-z0-9_]+):(\d+)(?::(\d+))?/.exec(line);
    if (!m) return;
    const target = resolveOutputFile(m[1]!);
    if (!target) return;
    const lineNo = Math.max(0, Number(m[2]) - 1);
    const tab = app.workspace.activeTab;
    if (target === path && tab?.path === path) {
      app.workspace.reveal(tab, lineNo);
    } else {
      app.open(target, { newTab: !app.workspace.openPaths.includes(target), line: lineNo });
    }
    node.blur();
  }

  let dragging = $state(false);
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    // Start from the height shown, which the pane may have capped.
    const y = e.clientY;
    const from = (e.currentTarget as HTMLElement).parentElement!.offsetHeight;
    dragging = true;
    followPointer(e, (ev) => app.runs.resize(from - (ev.clientY - y)), () => (dragging = false));
  }
  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? 40 : 10;
    if (e.key === "ArrowUp") app.runs.resize(height + step);
    else if (e.key === "ArrowDown") app.runs.resize(height - step);
    else return;
    e.preventDefault();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
{#snippet log()}<pre class="output" tabindex="-1" bind:this={outputEl} onscroll={onOutputScroll} onclick={jumpFromClick}>{#each run.output as part, i (i)}{#if part.kind === "command"}<span class="command">{i > 0 ? "\n" : ""}$ {part.text}{"\n"}</span>{:else if part.kind === "truncated"}<span class="command">{"\n"}… output past {OUTPUT_LIMIT} was left out{"\n"}</span>{:else if part.kind === "stderr"}<span class="stderr">{part.text}</span>{:else}{part.text}{/if}{/each}{#if run.error}<span class="error">{run.error}</span>{/if}</pre>{/snippet}

<!-- A scene fills the preview side (SplitView); a program's output sits under the file. -->
<section class="run-panel" class:preview={scene} style:height={scene ? null : `${height}px`} aria-label={scene ? "Preview" : "Output"}>
  {#if scene}
    <!-- It fills its side; Stop and Close sit in the file's bar. -->
    {#if run.running}<div class="busy" role="status" aria-label="Rendering"><span class="orbit"></span></div>{/if}
    {#if run.media.length}
      <div class="scene" class:stale={run.running}>
        {#each run.media as m, i (m.path)}
          <RenderedMedia src={app.backend.mediaUrl(m.path)} mime={m.mime} alt="Scene {i + 1} of {displayName(path)}" />
        {/each}
      </div>
    {/if}
    {#if outcome === "failed" || (!run.running && !run.media.length)}{@render log()}{/if}
  {:else}
    <!-- A focusable separator is the ARIA pattern for a resizable splitter. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="edge"
      class:dragging
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize output"
      aria-valuenow={height}
      tabindex="0"
      onpointerdown={down}
      onkeydown={key}
    ></div>
    <header>
      <span class="label">{compile ? "Build" : "Output"}</span>
      <span class="status" class:ok={outcome === "ok"} class:failed={outcome === "failed"}>{status}</span>
      {#if run.running}
        <button class="icon-button" aria-label="Stop" onclick={() => app.runs.stop(path)}><Icon name="square" /></button>
      {/if}
      <button
        class="icon-button"
        class:copied={copied.on}
        aria-label={copied.on ? "Copied" : "Copy output"}
        onclick={copyOutput}
        disabled={!run.output.length && !run.error}
      >
        <Icon name={copied.on ? "check" : "copy"} />
      </button>
      <button class="icon-button" aria-label={compile ? "Compile again" : "Run again"} onclick={again}>
        <Icon name="rotate-ccw" />
      </button>
      <button class="icon-button" aria-label="Close output" onclick={() => app.runs.close(path)}>
        <Icon name="x" />
      </button>
    </header>
    {@render log()}
    {#if run.media.length}
      <div class="program-media">
        {#each run.media as m, i (m.path)}
          <RenderedMedia src={app.backend.mediaUrl(m.path)} mime={m.mime} alt="Output {i + 1} of {displayName(path)}" />
        {/each}
      </div>
    {/if}
  {/if}
</section>

<style>
  /* Sized with the file's text, as a cell's output in a note is. */
  .run-panel {
    --ui-scale: var(--text-scale);
    position: relative;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    /* The note keeps some room however tall the panel was made. */
    max-height: calc(100% - 120px);
    min-height: 80px;
  }
  .run-panel.preview {
    flex: 1;
    max-height: none;
  }
  .edge {
    position: absolute;
    top: -4px;
    left: 0;
    right: 0;
    height: 7px;
    z-index: 5;
    --resize-cursor: row-resize;
  }
  .edge::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 2px;
    height: 2px;
    background: transparent;
    transition: background 0.12s;
  }
  .edge:hover::after,
  .edge:focus-visible::after,
  .edge.dragging::after {
    background: var(--accent);
  }
  .edge:focus {
    outline: none;
  }
  header {
    display: flex;
    align-items: center;
    gap: 2px;
    height: calc(32px * var(--ui-scale));
    flex-shrink: 0;
    padding: 0 6px 0 16px;
    background: var(--bg-alt);
  }
  .label {
    font-weight: 600;
  }
  .status.ok,
  header .copied {
    color: var(--success);
  }
  .status.failed {
    color: var(--danger);
  }
  .status {
    flex: 1;
    min-width: 0;
    margin-left: 10px;
    color: var(--fg-muted);
    font-size: calc(var(--type-sm) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .output {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 8px 16px 16px;
    overflow: auto;
    font: var(--code-size)/1.55 var(--font-mono);
    font-variant-ligatures: none;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
    outline: none;
  }
  .command {
    color: var(--fg-muted);
  }
  .error {
    color: var(--danger);
  }
  .scene {
    container-type: size;
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--page-gap);
    /* Edge to edge: the scene fills the pane, centred. */
    justify-content: safe center;
    /* Manim's own black, so the bars beside the video read as part of it. */
    background: #000;
  }
  /* Rendering: a turning ring in the middle of the pane, over the last
     render (faded) if there is one. */
  .busy {
    position: absolute;
    inset: 0;
    z-index: 5;
    display: grid;
    place-items: center;
    pointer-events: none;
  }
  /* A teal comet round a soft track: the tail fades out behind a round
     head, in the app's accent. */
  .orbit {
    --size: calc(64px * var(--ui-scale));
    --ring: calc(5px * var(--ui-scale));
    position: relative;
    width: var(--size);
    height: var(--size);
    border-radius: 50%;
    background:
      conic-gradient(from 0deg, transparent 0deg, color-mix(in srgb, var(--accent) 10%, transparent) 60deg, var(--accent) 300deg, transparent 300.5deg),
      var(--accent-soft);
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - var(--ring)), #000 calc(100% - var(--ring) + 0.5px));
    mask: radial-gradient(farthest-side, transparent calc(100% - var(--ring)), #000 calc(100% - var(--ring) + 0.5px));
    animation: orbit 1.1s cubic-bezier(0.55, 0.15, 0.45, 0.85) infinite;
  }
  /* The head, where the tail is brightest. */
  .orbit::after {
    content: "";
    position: absolute;
    top: 0;
    left: 50%;
    width: var(--ring);
    height: var(--ring);
    border-radius: 50%;
    background: var(--accent);
    transform: translateX(-50%) rotate(-60deg);
    transform-origin: 50% calc(var(--size) / 2);
  }
  @keyframes orbit {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .orbit {
      animation: none;
    }
  }
  .scene.stale {
    opacity: 0.35;
    transition: opacity 0.15s;
  }
  .preview .output {
    padding-top: 16px;
  }
  /* Each scene fits the pane. */
  .scene :global(img) {
    display: block;
    max-width: 100%;
    max-height: 100cqh;
    flex-shrink: 0;
    background: #000;
  }
  .scene :global(.player) {
    flex-shrink: 0;
    --player-max-height: 100cqh;
    --player-radius: 0;
  }
  .program-media {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 0 16px 12px;
    overflow: auto;
    max-height: 60%;
    flex-shrink: 0;
  }
  .program-media :global(img),
  .program-media :global(.player) {
    display: block;
    max-width: 100%;
    max-height: 220px;
    border-radius: var(--radius-sm);
  }
</style>
