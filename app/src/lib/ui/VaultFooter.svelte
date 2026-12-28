<script lang="ts">
  // The bottom of the left sidebar: the vault's name (click to switch vaults)
  // and the settings button.
  import type { Orchid } from "../app.svelte";
  import type { VaultInfo } from "../ipc";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  let { app }: { app: Orchid } = $props();
  let menu = $state<{ x: number; y: number; keyboard: boolean } | null>(null);
  let recent = $state<VaultInfo[]>([]);
  const info = $derived(app.vault.info);

  async function openMenu(e: MouseEvent) {
    e.stopPropagation();
    if (menu) {
      menu = null;
      return;
    }
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu = { x: box.left, y: box.top - 4, keyboard: false };
    recent = await app.backend.recentVaults().catch(() => []);
    // Opened from the keyboard (a click with no count): its first item once
    // the recent vaults are in it.
    if (menu && e.detail === 0) menu.keyboard = true;
  }

  function run(action: () => Promise<unknown>) {
    menu = null;
    void action();
  }
</script>

{#if info}
  <div class="footer">
    <button class="vault" aria-label="Switch vault: {info.name}" aria-haspopup="menu" aria-expanded={menu !== null} onclick={openMenu}>
      <Icon name="expand-all" />
      <span class="name">{info.name}</span>
    </button>
    <button class="icon-button" aria-label="Settings" onclick={() => app.runCommand("settings")}><Icon name="settings" /></button>
  </div>
{/if}

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} label="Vaults" keyboard={menu.keyboard} onclose={() => (menu = null)}>
    {#each recent as v (v.root)}
      {@const current = v.root === info?.root}
      <button role="menuitemradio" aria-checked={current} tabindex="-1" onclick={() => (current ? (menu = null) : run(() => app.openVault(v.root)))}>{v.name}</button>
    {/each}
    {#if recent.length > 0}<div class="menu-sep" role="separator"></div>{/if}
    <button role="menuitem" tabindex="-1" onclick={() => run(() => app.runCommand("open-vault"))}>Open another vault…</button>
    <button role="menuitem" tabindex="-1" onclick={() => run(() => app.runCommand("close-vault"))}>Close vault</button>
  </ContextMenu>
{/if}

<style>
  .footer {
    display: flex;
    align-items: center;
    gap: 4px;
    /* At the foot, even while the panel over it is still loading. */
    margin-top: auto;
    padding: var(--list-pad) var(--list-pad) 10px;
    flex-shrink: 0;
  }
  .vault {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--gap);
    min-height: calc(var(--row) * var(--ui-scale));
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    padding: 0 var(--row-pad);
    cursor: pointer;
    font-weight: 600;
    text-align: left;
  }
  .vault :global(.icon) {
    color: var(--fg-muted);
  }
  .vault:hover,
  .vault[aria-expanded="true"] {
    color: var(--accent);
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .footer ~ :global(.context-menu) {
    min-width: 14rem;
  }
</style>
