<script lang="ts">
  // Terminal session started in the active file's folder, looking as the user's own
  // terminal does. Hidden, it keeps running.
  import { onMount, untrack } from "svelte";
  import type { Orchid } from "../../app.svelte";
  import { loadBundledMonoFor } from "../../fonts/bundledFonts";
  import { monoFor } from "../../fonts/fonts";
  import { parentOf } from "../../paths";
  import { terminalOf } from "./sessions.svelte";

  let { app }: { app: Orchid } = $props();
  let host: HTMLDivElement;
  const term = $derived(terminalOf(app));

  $effect(() => {
    const shown = term;
    const root = app.vault.info?.root;
    // Not before the saved tabs are back, or it starts at the vault's top.
    if (!root || !app.restored) return;
    untrack(() => shown.show(host, root, parentOf(app.workspace.filePath ?? "")));
    return () => shown.hide();
  });

  $effect(() => void term.setTheme(app.theme));

  // In the interface's font and size, as they're changed (deferred while
  // browsing the theme picker so arrowing doesn't resize the PTY).
  $effect(() => {
    if (app.ui.overlay?.kind === "theme") return;
    const iface = app.fonts.interface;
    const size = app.fontSizes.interface;
    void loadBundledMonoFor(iface).then(() => term.setFont(monoFor(iface), size));
  });

  onMount(() => {
    let raf = 0;
    const observer = new ResizeObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        term.fit();
      });
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  });
</script>

<div class="terminal-panel" bind:this={host}></div>

<style>
  .terminal-panel {
    height: 100%;
    display: flex;
  }
  .terminal-panel :global(.shell-terminal) {
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  /* Its text kept off the pane's edges, on the terminal's own background
     (padding here, where the fit takes it off the size). */
  .terminal-panel :global(.xterm) {
    height: 100%;
    padding: 10px 12px;
  }
  .terminal-panel :global(.xterm-viewport) {
    background: transparent !important;
  }
</style>
