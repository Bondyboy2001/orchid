<script lang="ts">
  // Live preview stage beside full-screen Copilot: runs an HTML or SVG file
  // from the vault, with its runtime errors a click from the copilot, and its
  // source in a Code tab.
  import type { Orchid } from "../../app.svelte";
  import type { Copilot } from "../../state/copilot.svelte";
  import { displayName, extensionOf } from "../../paths";
  import { errorMessage } from "../../primitives/errorMessage";
  import Icon from "../Icon.svelte";
  import PathIcon from "../PathIcon.svelte";
  import PageFrames from "../PageFrames.svelte";
  import CodeBlock from "../../primitives/CodeBlock.svelte";

  let {
    app,
    copilot,
    path,
    expanded = false,
    onToggleExpand,
  }: {
    app: Orchid;
    copilot: Copilot;
    path: string;
    expanded?: boolean;
    onToggleExpand?: () => void;
  } = $props();

  let mode = $state<"preview" | "code">("preview");
  let loading = $state(false);
  let codeText = $state<string | null>(null);
  let errors = $state<string[]>([]);
  let pageFrames = $state<PageFrames>();
  /** Goes up each time the copilot shows a page. */
  const seq = $derived(copilot.preview.seq);

  const lang = $derived(extensionOf(path).slice(1).toLowerCase() || "html");

  async function refreshCode(target: string) {
    const open = app.docs.openText(target);
    if (open !== null) {
      codeText = open;
      return;
    }
    try {
      const res = await app.backend.readNote(target);
      if (path === target) codeText = res.text;
    } catch {
      if (path === target) codeText = null;
    }
  }

  $effect(() => {
    void path;
    errors = [];
  });

  $effect(() => {
    void seq;
    void app.changedFiles.seq;
    if (mode === "code") void refreshCode(path);
  });

  function onError(message: string) {
    if (!errors.includes(message)) errors = [...errors.slice(-4), message];
  }

  function askToFix() {
    if (!errors.length) return;
    if (expanded) onToggleExpand?.();
    const list = errors.map((e) => `- ${e}`).join("\n");
    void copilot.send(`Fix the runtime error(s) in \`${path}\`:\n${list}`);
  }

  function openInTab() {
    app.open(path);
    app.leaveCopilotTab();
  }

  async function openInBrowser() {
    try {
      await app.backend.openInBrowser({ page: path });
    } catch (e) {
      app.notify(errorMessage(e));
    }
  }
</script>

<section class="stage" aria-label="Live preview of {displayName(path)}">
  <header class="stage-bar">
    <div class="stage-file">
      <PathIcon {app} {path} />
      <span class="stage-name">{displayName(path)}</span>
    </div>
    <div class="stage-toggle" role="tablist" aria-label="Preview mode">
      <button role="tab" aria-selected={mode === "preview"} onclick={() => (mode = "preview")}>Preview</button>
      <button role="tab" aria-selected={mode === "code"} onclick={() => (mode = "code")}>Code</button>
    </div>
    <span class="stage-sep" aria-hidden="true"></span>
    <div class="stage-actions">
      <button class="icon-button" aria-label="Reload preview" onclick={() => { mode = "preview"; errors = []; pageFrames?.draw(); }}><Icon name="rotate-cw" /></button>
      {#if onToggleExpand}
        <button class="icon-button" aria-label={expanded ? "Show chat" : "Expand preview"} onclick={onToggleExpand}><Icon name={expanded ? "minimize" : "maximize"} /></button>
      {/if}
      <button class="icon-button" aria-label="Open in editor" onclick={openInTab}><Icon name="file-text" /></button>
      <button class="icon-button" aria-label="Open in browser" onclick={() => void openInBrowser()}><Icon name="external-link" /></button>
      <button class="icon-button" aria-label="Close preview" onclick={() => copilot.preview.close()}><Icon name="x" /></button>
    </div>
  </header>
  <div class="stage-body">
    {#if loading && mode === "preview"}
      <div class="progress" aria-hidden="true"></div>
    {/if}
    <div class="viewport" class:hidden={mode !== "preview"}>
      {#key path}
        <PageFrames
          bind:this={pageFrames}
          bind:loading
          {app}
          {path}
          title="Live preview of {displayName(path)}"
          version={seq ?? 0}
          settle={90}
          onloaded={() => (errors = [])}
          onerror={onError}
        />
      {/key}
    </div>
    {#if mode === "preview" && errors.length}
      <div class="error-bar" role="alert">
        <span class="error-icon"><Icon name="circle-alert" /></span>
        <span class="error-msg" title={errors.join("\n")}>{errors[errors.length - 1]}{errors.length > 1 ? ` (+${errors.length - 1} more)` : ""}</span>
        <button class="fix-btn" disabled={copilot.working} onclick={askToFix}>Fix with Copilot</button>
        <button class="icon-button" aria-label="Dismiss error" onclick={() => (errors = [])}><Icon name="x" /></button>
      </div>
    {/if}
    {#if mode === "code"}
      <div class="code-view">
        {#if codeText !== null}
          <CodeBlock code={codeText} {lang} />
        {:else}
          <div class="loading">Loading…</div>
        {/if}
      </div>
    {/if}
  </div>
</section>

<style>
  .stage {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .stage-bar {
    height: calc(38px * var(--ui-scale));
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 8px 0 12px;
    background: var(--bg-alt);
  }
  .stage-file {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
    font-size: calc(12.5px * var(--ui-scale));
    color: var(--fg);
  }
  .stage-name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .stage-toggle {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .stage-toggle button {
    display: flex;
    align-items: center;
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 9px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    font: inherit;
    font-size: calc(12.5px * var(--ui-scale));
    cursor: pointer;
  }
  .stage-toggle button:hover {
    color: var(--fg);
  }
  .stage-toggle button[aria-selected="true"] {
    color: var(--accent);
  }
  .stage-sep {
    width: 1px;
    height: calc(16px * var(--ui-scale));
    background: var(--border);
    opacity: 0.6;
    flex-shrink: 0;
  }
  .stage-actions {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .stage-body {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .progress {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2px;
    z-index: 5;
    background: linear-gradient(90deg, transparent, var(--accent), transparent);
    animation: stage-load 1s ease-in-out infinite;
  }
  @keyframes stage-load {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
  }
  .viewport {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--page-canvas);
  }
  .viewport.hidden {
    display: none;
  }
  .error-bar {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 12px;
    z-index: 6;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 10px;
    border: 1px solid color-mix(in srgb, var(--danger) 45%, var(--border));
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--bg) 94%, transparent);
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
    box-shadow: var(--shadow-float);
    font-size: calc(12px * var(--ui-scale));
  }
  .error-icon {
    display: flex;
    flex-shrink: 0;
    color: var(--danger);
  }
  .error-msg {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-family: var(--font-mono);
    font-size: calc(11.5px * var(--ui-scale));
    color: var(--fg);
  }
  .fix-btn {
    flex-shrink: 0;
    padding: 3px 9px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--bg);
    font: inherit;
    font-size: calc(11.5px * var(--ui-scale));
    font-weight: 550;
    cursor: pointer;
  }
  .fix-btn:hover:not(:disabled) {
    opacity: 0.9;
  }
  .fix-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .code-view {
    height: 100%;
    overflow: auto;
    padding: 12px 16px;
    scrollbar-width: thin;
  }
  .loading {
    color: var(--fg-muted);
    font-size: calc(12.5px * var(--ui-scale));
  }
  @media (prefers-reduced-motion: reduce) {
    .progress { animation: none; }
  }
</style>
