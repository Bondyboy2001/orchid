<script lang="ts">
  import type { Orchid } from "../app.svelte";
  import type { VaultInfo } from "../ipc/backend";
  import { errorMessage } from "../primitives/errorMessage";
  import { matchParts } from "../state/palette.svelte";
  import Icon from "./Icon.svelte";
  import Marked from "./Marked.svelte";

  let { app, vaults, query }: { app: Orchid; vaults: readonly VaultInfo[]; query: string } = $props();
  let busy = $state(false);

  async function runAction(action: () => Promise<unknown>) {
    busy = true;
    try {
      await action();
    } catch (e) {
      app.notify(errorMessage(e));
    } finally {
      busy = false;
    }
  }

  async function switchVault(root: string) {
    await runAction(async () => {
      if (await app.openVault(root)) app.closeOverlay();
    });
  }

  async function addVault() {
    await runAction(async () => {
      const before = app.vault.info?.root;
      await app.pickAndOpen();
      if (app.vault.info?.root && app.vault.info.root !== before) app.closeOverlay();
    });
  }
</script>

{#if vaults.length}
  <ul class="vault-list" aria-label="Vaults">
    {#each vaults as v (v.root)}
      {@const isCurrent = app.vault.info?.root === v.root}
      <li class:current={isCurrent}>
        <button
          class="vault-open"
          disabled={busy || isCurrent}
          onclick={() => switchVault(v.root)}
        >
          <span class="vault-glyph"><Icon name="files" /></span>
          <span class="vault-meta">
            <span class="vault-name"><Marked parts={matchParts(query, v.name)} /></span>
            <span class="vault-path"><Marked parts={matchParts(query, v.root)} /></span>
          </span>
        </button>
        <button
          class="icon-button vault-remove"
          aria-label={`Remove ${v.name} from the list`}
          disabled={busy}
          onclick={() => runAction(() => app.forgetVault(v.root))}
        >
          <Icon name="x" />
        </button>
      </li>
    {/each}
  </ul>
{:else}
  <p class="vault-empty">No saved vaults.</p>
{/if}
<div class="vault-actions">
  <button class="button" disabled={busy} onclick={addVault}>
    <Icon name="plus" />
    Open another vault…
  </button>
</div>

<style>
  .vault-list {
    list-style: none;
    margin: 8px 0 0;
    padding: var(--list-pad);
    border-radius: var(--radius-lg);
    background: var(--soft);
  }
  .vault-list li {
    display: flex;
    align-items: center;
    gap: 4px;
    padding-right: 4px;
    border-radius: var(--radius-md);
  }
  .vault-list li + li {
    margin-top: 2px;
  }
  .vault-open:enabled:hover {
    color: var(--accent);
  }
  .vault-list li:focus-within {
    background: var(--bg-hover);
  }
  .vault-open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .vault-open:disabled {
    cursor: default;
  }
  .vault-glyph {
    display: flex;
    flex: none;
    color: var(--fg-muted);
  }
  .vault-meta {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .vault-name {
    font-size: 13.5px;
    font-weight: 560;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vault-path {
    font-size: 12px;
    color: var(--fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vault-remove {
    color: var(--fg-faint);
  }
  .vault-list li:hover .vault-remove,
  .vault-list li:focus-within .vault-remove {
    color: var(--fg-muted);
  }
  .vault-remove:hover {
    color: var(--danger);
  }
  .vault-empty {
    margin: 12px 0 0;
    font-size: 13.5px;
    color: var(--fg-muted);
  }
  .vault-actions {
    margin-top: 12px;
  }
  .vault-open:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
</style>
