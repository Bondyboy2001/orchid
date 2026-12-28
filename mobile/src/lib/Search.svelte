<script lang="ts">
  // One box for both: note names first (the quick switcher's fuzzy match),
  // then the notes' text (tantivy full-text search), as you type.
  import type { SearchHit } from "@orchid/shared/gen/SearchHit";
  import type { SwitchMatch } from "@orchid/shared/gen/SwitchMatch";
  import { stem } from "@orchid/shared/paths";
  import { snippetParts } from "@orchid/shared/snippet";
  import * as ipc from "./ipc";

  let { onopen, onclose }: { onopen: (path: string, line?: number) => void; onclose: () => void } = $props();

  let query = $state("");
  let names = $state<SwitchMatch[]>([]);
  let hits = $state<SearchHit[]>([]);
  let seq = 0;

  $effect(() => {
    const q = query.trim();
    const n = ++seq;
    if (!q) { names = []; hits = []; return; }
    ipc.quickSwitch(q).then((r) => { if (n === seq) names = r.slice(0, 8); });
    const t = setTimeout(() => ipc.search(q).then((r) => { if (n === seq) hits = r; }).catch(() => {}), 120);
    return () => clearTimeout(t);
  });

  const focus = (el: HTMLInputElement) => { setTimeout(() => el.focus(), 50); };
</script>

<div class="sheet">
  <div class="bar">
    <input use:focus type="search" placeholder="Search notes" bind:value={query} autocapitalize="off" autocorrect="off" enterkeyhint="search" />
    <button onclick={onclose}>Cancel</button>
  </div>
  <div class="results">
    {#each names as m (m.path)}
      <button class="result" onclick={() => onopen(m.path)}>
        <strong>{m.alias ?? stem(m.path)}</strong>
        <small>{m.path}</small>
      </button>
    {/each}
    {#if hits.length}<h3>In notes</h3>{/if}
    {#each hits as h, i (h.path + i)}
      <button class="result" onclick={() => onopen(h.path, h.line)}>
        <strong>{stem(h.path)}</strong>
        <span class="snippet">{#each snippetParts(h.snippet) as p, j (j)}{#if p.hit}<mark>{p.text}</mark>{:else}{p.text}{/if}{/each}</span>
      </button>
    {/each}
  </div>
</div>

<style>
  .sheet { position: fixed; inset: 0; z-index: 30; background: var(--bg); display: flex; flex-direction: column; padding-top: env(safe-area-inset-top); }
  .bar { display: flex; gap: 8px; padding: 8px 12px; align-items: center; }
  input { flex: 1; font: inherit; font-size: 1rem; padding: 9px 12px; border-radius: 10px; border: 0; background: var(--raised); color: var(--text); outline: none; }
  .bar button { background: none; border: 0; color: var(--accent); font: inherit; font-size: 1rem; }
  .results { overflow-y: auto; flex: 1; padding-bottom: env(safe-area-inset-bottom); }
  h3 { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin: 14px 16px 4px; font-weight: 600; }
  .result { display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left; padding: 10px 16px; background: none; border: 0; border-bottom: 1px solid var(--border); color: var(--text); font: inherit; }
  small, .snippet { color: var(--muted); font-size: 0.86rem; }
  .snippet { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  mark { background: color-mix(in srgb, var(--accent) 25%, transparent); color: inherit; border-radius: 2px; }
</style>
