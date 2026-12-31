<script lang="ts">
  // The changed lines of one file, with a little context.
  import type { FileDiff } from "../../agent/transcript";
  import { fileName } from "../../paths";

  let { diff }: { diff: FileDiff } = $props();
</script>

<div class="diff" role="group" aria-label="Changes to {fileName(diff.path)}">
  {#each diff.hunks as hunk, i (i)}
    {#if "skipped" in hunk}
      <div class="skip">⋯ {hunk.skipped} unchanged {hunk.skipped === 1 ? "line" : "lines"}</div>
    {:else}
      {#each hunk as line, j (j)}<div class="line {line.op === '+' ? 'add' : line.op === '-' ? 'del' : ''}"><span class="op">{line.op}</span><span class="text">{line.text}</span></div>{/each}
    {/if}
  {/each}
</div>

<style>
  .diff {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: calc(var(--type-sm) * var(--ui-scale));
    line-height: 1.6;
    padding: 6px 0;
  }
  .line {
    display: grid;
    grid-template-columns: 22px minmax(0, 1fr);
    padding: 0 10px 0 0;
    color: var(--fg-muted);
  }
  .line .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .line.add {
    background: color-mix(in srgb, var(--success) 10%, transparent);
    color: var(--fg);
  }
  .line.del {
    background: color-mix(in srgb, var(--danger) 9%, transparent);
    color: var(--fg);
  }
  .line.add .op {
    color: var(--success);
  }
  .line.del .op {
    color: var(--danger);
  }
  .op {
    display: inline-block;
    width: 22px;
    text-align: center;
    color: var(--fg-muted);
    user-select: none;
  }
  .skip {
    padding: 1px 10px;
    color: var(--fg-muted);
    font-size: calc(var(--type-xs) * var(--ui-scale));
  }
</style>
