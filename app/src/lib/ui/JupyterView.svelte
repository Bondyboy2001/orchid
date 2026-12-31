<script lang="ts">
  // A Jupyter notebook as it reads: its Markdown as a note's, its code as the
  // editor draws a block, each cell's saved outputs under it as a notebook's
  // are. Raw view shows its JSON; Open as notebook makes it an Orchid notebook.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { JupyterNotebook } from "../ipc";
  import type { Doc } from "../state/documents.svelte";
  import { Cell } from "../state/notebooks.svelte";
  import { fileName, hrefLink } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import Markdown from "../primitives/Markdown.svelte";
  import CodeBlock from "../primitives/CodeBlock.svelte";
  import CellOutput from "./CellOutput.svelte";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { CLIPBOARD_FAILED, runMenuItem } from "../primitives/menu";

  let { app, path, doc }: { app: Orchid; path: string; doc: Doc } = $props();

  let menu = $state<{ x: number; y: number; selection: string } | null>(null);

  function openMenu(e: MouseEvent) {
    e.preventDefault();
    const selection = window.getSelection()?.toString();
    if (selection) menu = { x: e.clientX, y: e.clientY, selection };
  }

  const closeMenu = () => (menu = null);

  function run(action: () => unknown) {
    runMenuItem(closeMenu, action, () => app.notify(CLIPBOARD_FAILED));
  }

  $effect(() => void doc.load());

  const CELL_BATCH = 24;
  let notebook = $state.raw<JupyterNotebook | "unreadable" | null>(null);
  let shown = $state(CELL_BATCH);
  let scrollerEl = $state<HTMLElement | null>(null);
  let sentinelEl = $state<HTMLElement | null>(null);
  let lastDoc: Doc | null = null;

  $effect(() => {
    const current = doc;
    current.status;
    current.revision;
    const immediate = current !== lastDoc || untrack(() => notebook === null);
    lastDoc = current;
    let cancelled = false;
    const parse = () => {
      const text = current.text();
      if (!text.trim()) {
        notebook = null;
        return;
      }
      void app.backend.parseJupyter(text).then(
        (nb) => {
          if (!cancelled) {
            notebook = nb;
            shown = CELL_BATCH;
          }
        },
        () => { if (!cancelled) notebook = "unreadable"; },
      );
    };
    if (immediate) {
      parse();
      return () => { cancelled = true; };
    }
    const timer = setTimeout(parse, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  $effect(() => {
    const root = scrollerEl;
    const target = sentinelEl;
    const nb = notebook;
    if (!root || !target || !nb || nb === "unreadable") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          shown = Math.min(nb.cells.length, shown + CELL_BATCH);
        }
      },
      { root, rootMargin: "600px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });

  const visibleCells = $derived(notebook && notebook !== "unreadable" ? notebook.cells.slice(0, shown) : []);

  let cachedNotebook: JupyterNotebook | null = null;
  let cachedOutputs: (Cell | null)[] = [];

  /** Each visible code cell's outputs as a notebook cell, built incrementally
   *  so scrolling through a large notebook never rebuilds earlier cells. */
  const outputs = $derived.by(() => {
    const nb = notebook;
    if (!nb || nb === "unreadable") return [];
    if (cachedNotebook !== nb) {
      cachedNotebook = nb;
      cachedOutputs = [];
    }
    const end = Math.min(nb.cells.length, shown);
    for (let i = cachedOutputs.length; i < end; i++) {
      const c = nb.cells[i];
      if (c.kind !== "code" || !c.outputs.length) {
        cachedOutputs.push(null);
        continue;
      }
      const cell = new Cell(i, nb.language, c.source);
      cell.restoreOutputs(c.outputs);
      cell.status = c.outputs.some((o) => o.type === "error") ? "error" : "ok";
      cell.count = c.count;
      cachedOutputs.push(cell);
    }
    return cachedOutputs.slice(0, end);
  });

  const openLink = (href: string) => void app.follow(hrefLink(href), path);
  const noop = () => {};
</script>

<div class="jupyter" bind:this={scrollerEl} role="presentation" oncontextmenu={openMenu} style:--measure={app.settings.values.readableLineLength ? `${app.settings.values.lineLength}rem` : undefined}>
  {#if notebook === "unreadable"}
    <p class="notice">{fileName(path)} isn't a notebook Orchid can read.</p>
  {:else if notebook}
    <article>
      <div class="convert-bar">
        <span>Read-only Jupyter notebook</span>
        <button class="button" onclick={() => void app.importJupyter(path).catch((e: unknown) => app.notify(`Couldn't import notebook: ${errorMessage(e)}`))}>Open as Orchid notebook</button>
      </div>
      {#each visibleCells as cell, i (i)}
        {#if cell.kind === "markdown"}
          <div class="prose"><Markdown text={cell.source} onlink={openLink} /></div>
        {:else if cell.kind === "code"}
          <div class="cell">
            <CodeBlock code={cell.source} lang={notebook.language} />
            {#if outputs[i]}
              <CellOutput cell={outputs[i]} onStop={noop} onAnswer={noop} mediaUrl={(p) => app.backend.assetUrl(p)} onLink={openLink} />
            {/if}
          </div>
        {:else if cell.source}
          <pre class="raw">{cell.source}</pre>
        {/if}
      {/each}
      {#if shown < notebook.cells.length}
        <div class="more-sentinel" bind:this={sentinelEl} aria-hidden="true"></div>
      {/if}
    </article>
  {/if}
</div>

{#if menu}
  {@const selection = menu.selection}
  <ContextMenu x={menu.x} y={menu.y} label="Notebook" onclose={closeMenu}>
    <button role="menuitem" tabindex="-1" onclick={() => run(() => navigator.clipboard.writeText(selection))}>Copy</button>
  </ContextMenu>
{/if}

<style>
  .jupyter {
    height: 100%;
    overflow: auto;
    padding: 32px 40px 30vh;
    font-family: var(--font-text);
    font-size: var(--text-size);
    color: var(--fg);
  }
  article {
    max-width: var(--measure, none);
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 0.9em;
  }
  .prose {
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
  }
  .cell {
    display: flex;
    flex-direction: column;
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
  }
  .more-sentinel {
    height: 1px;
  }
  /* The output joins its block, as in a notebook: the block's bottom edge
     is the line between them. */
  .cell :global(> .code) {
    margin: 0;
  }
  .cell:has(:global(.cell-output)) :global(> .code) {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .cell :global(.cell-output) {
    margin: 0;
  }
  .raw {
    margin: 0;
    white-space: pre-wrap;
    font-family: var(--font-mono);
    font-size: var(--code-size);
    color: var(--fg-muted);
  }
  .notice {
    color: var(--fg-faint);
    text-align: center;
    margin-top: 20vh;
    font-family: var(--font-ui);
  }
  .convert-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-radius: var(--radius-lg);
    background: var(--soft);
    font: calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
    color: var(--fg-muted);
  }
</style>
