<script lang="ts">
  import dockIcon from "../../../src-tauri/icons/128x128@2x.png";
  import type { Orchid } from "../app.svelte";
  import { errorMessage } from "../primitives/errorMessage";
  import { MAC } from "../platform";
  import { shownLabel } from "../state/hotkeys.svelte";
  import Icon from "./Icon.svelte";
  let { app }: { app: Orchid } = $props();
  let busy = $state(false);
  let error = $state<string | null>(null);

  async function run(action: () => Promise<unknown>) {
    busy = true;
    error = null;
    try {
      await action();
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<div class="drag" data-tauri-drag-region></div>
<main class="stage">
  <header class="welcome">
    <div class="brand">
      <img class="mark" src={dockIcon} width="64" height="64" alt="" />
      <h1>Orchid</h1>
    </div>
    <div class="actions">
      <button
        class="action primary"
        disabled={busy}
        aria-keyshortcuts={MAC ? "Meta+Shift+O" : "Control+Shift+O"}
        onclick={() => run(() => app.pickAndOpen())}
      >
        <Icon name="files" />
        <span>Open folder…</span>
        <kbd aria-hidden="true">{shownLabel(app.shortcut("open-vault") ?? "⇧⌘O")}</kbd>
      </button>
      <button class="action secondary" disabled={busy} onclick={() => run(() => app.openSampleVault())}>
        <Icon name="book-open" />
        <span>Explore sample vault</span>
      </button>
    </div>
  </header>

  <section class="recent" aria-labelledby="recent-label">
    <h2 id="recent-label">Recent vaults</h2>

    {#if error}<p class="error" role="alert">{error}</p>{/if}

    {#if app.recent.length}
      <ul aria-labelledby="recent-label" role="list">
        {#each app.recent as v (v.root)}
          <li>
            <button class="open" disabled={busy} onclick={() => run(() => app.openVault(v.root))}>
              <span class="glyph"><Icon name="files" /></span>
              <span class="vault">
                <span class="name">{v.name}</span>
                <span class="path">{v.root}</span>
              </span>
            </button>
            <button
              class="remove"
              aria-label={`Remove ${v.name} from the list`}
              disabled={busy}
              onclick={() => run(() => app.forgetVault(v.root))}
            >
              <Icon name="x" />
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <div class="empty">
        <span class="glyph"><Icon name="files" /></span>
        <div>
          <h3>No recent vaults</h3>
          <p>Open a folder to get started. Existing Obsidian vaults work too.</p>
        </div>
      </div>
    {/if}
  </section>
</main>

<style>
  .drag {
    position: fixed;
    z-index: 1;
    inset: 0 0 auto 0;
    height: var(--bar-height);
  }
  .stage {
    width: min(100%, calc(36rem * var(--ui-scale)));
    margin-inline: auto;
    padding: calc(var(--bar-height) + clamp(16px, 8vh, 72px)) clamp(16px, 4vw, 32px) 32px;
    font-size: calc(14px * var(--ui-scale));
    line-height: 1.4;
  }
  .welcome {
    text-align: center;
  }
  .brand {
    display: grid;
    justify-items: center;
    gap: var(--gap-lg);
    margin-block-end: 24px;
  }
  .mark {
    display: block;
    width: calc(64px * var(--ui-scale));
    height: auto;
  }
  h1,
  h2,
  h3 {
    margin: 0;
    font-weight: 700;
    line-height: 1.15;
    letter-spacing: -0.025em;
  }
  h1 {
    font-size: calc(32px * var(--ui-scale));
  }
  h2 {
    font-size: calc(16px * var(--ui-scale));
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 4px var(--gap);
  }
  button {
    border: 0;
    background: none;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .action {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 4px var(--gap);
    min-height: calc(var(--row-lg) * var(--ui-scale));
    padding: 6px var(--row-pad);
    border-radius: var(--radius-lg);
    text-align: start;
    font-weight: 600;
  }
  .primary {
    background: var(--accent);
    color: var(--on-accent);
  }
  .primary kbd {
    color: inherit;
  }
  .secondary {
    background: var(--soft);
    color: var(--fg-muted);
  }
  .secondary:hover:not(:disabled) {
    color: var(--fg);
  }
  kbd {
    color: var(--fg-muted);
    font: 500 calc(11px * var(--ui-scale))/1.4 var(--font-ui);
    white-space: nowrap;
  }
  .recent {
    margin-block-start: clamp(22px, 5vh, 40px);
  }
  .empty {
    display: flex;
    align-items: flex-start;
    gap: var(--gap-lg);
    padding: 18px var(--row-pad);
    color: var(--fg-muted);
  }
  .empty h3 {
    color: var(--fg);
    font-size: inherit;
    letter-spacing: normal;
  }
  .empty p {
    margin: 5px 0 0;
    max-width: 46ch;
  }
  .error {
    margin: 12px 0 0;
    color: var(--danger);
    overflow-wrap: anywhere;
  }
  .empty,
  ul {
    margin-block-start: 16px;
  }
  ul {
    list-style: none;
    padding: 0;
    margin-block-end: 0;
  }
  li {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    border-radius: var(--radius-md);
  }
  li:hover .name {
    color: var(--accent);
  }
  li:focus-within {
    background: var(--bg-hover);
  }
  .open {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--gap-lg);
    min-width: 0;
    min-height: calc(56px * var(--ui-scale));
    padding: 8px var(--row-pad);
    border-radius: var(--radius-md);
    text-align: start;
  }
  .glyph {
    color: var(--accent);
  }
  .vault {
    min-width: 0;
  }
  .name,
  .path {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name {
    font-weight: 600;
  }
  .path {
    color: var(--fg-muted);
    font-size: calc(12px * var(--ui-scale));
  }
  .remove {
    display: grid;
    flex: none;
    place-items: center;
    width: calc(40px * var(--ui-scale));
    height: calc(40px * var(--ui-scale));
    padding: 0;
    border-radius: var(--radius-md);
    color: var(--fg-muted);
  }
  .remove:hover:not(:disabled) {
    color: var(--danger);
  }
</style>
