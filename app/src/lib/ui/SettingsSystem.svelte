<script lang="ts">
  import type { DiagnosticsReport } from "../ipc/backend";

  let { diag, loading }: { diag: DiagnosticsReport | null; loading: boolean } = $props();

  const kernels = $derived(diag?.kernels ?? []);
  const kernelsFound = $derived(kernels.filter((k) => k.found).length);

  const compilers = $derived(diag?.tools.filter((t) => t.category === "compiler") ?? []);
  const compilersFound = $derived(compilers.filter((t) => t.found).length);

  const scripting = $derived(diag?.tools.filter((t) => t.category === "scripting") ?? []);
  const scriptingFound = $derived(scripting.filter((t) => t.found).length);

  /** A name that only repeats the one before it isn't shown twice. */
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
</script>

{#if loading && !diag}
  <p class="diag-empty">Checking installed toolchains and kernels…</p>
{:else if diag}
  <p class="diag-ver">Orchid {diag.version} · {diag.os}/{diag.arch}</p>

  <div class="diag-section">
    <div class="diag-section-head">
      <h3 class="diag-section-title">Notebook Kernels</h3>
      <span class="diag-count">{kernelsFound}/{kernels.length} installed</span>
    </div>
    <ul class="tool-list" aria-label="Notebook kernels">
      {#each kernels as kernel (kernel.language)}
        <li class="tool-row">
          <span class="tool-dot" class:found={kernel.found} aria-hidden="true"></span>
          <div class="tool-info">
            <div class="tool-name-row">
              <span class="tool-name">{kernel.name}</span>
              {#if kernel.found && kernel.kernelName && !same(kernel.name, kernel.kernelName)}
                <code class="tool-cmd">{kernel.kernelName}</code>
              {/if}
            </div>
            {#if kernel.found && kernel.path}
              <code class="tool-sub">{kernel.path}</code>
            {:else}
              <code class="tool-sub missing">Not found · install: {kernel.installHint}</code>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </div>

  <div class="diag-section">
    <div class="diag-section-head">
      <h3 class="diag-section-title">Compiled &amp; Export</h3>
      <span class="diag-count">{compilersFound}/{compilers.length} installed</span>
    </div>
    <ul class="tool-list" aria-label="Compiled and export toolchains">
      {#each compilers as tool (tool.name)}
        <li class="tool-row">
          <span class="tool-dot" class:found={tool.found} aria-hidden="true"></span>
          <div class="tool-info">
            <div class="tool-name-row">
              <span class="tool-name">{tool.name}</span>
              {#if !same(tool.name, tool.command)}<code class="tool-cmd">{tool.command}</code>{/if}
            </div>
            {#if tool.found && tool.path}
              <code class="tool-sub">{tool.path}</code>
            {:else}
              <code class="tool-sub missing">Not found · install: {tool.installHint}</code>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </div>

  <div class="diag-section">
    <div class="diag-section-head">
      <h3 class="diag-section-title">Scripting &amp; Documents</h3>
      <span class="diag-count">{scriptingFound}/{scripting.length} installed</span>
    </div>
    <ul class="tool-list" aria-label="Scripting and document tools">
      {#each scripting as tool (tool.name)}
        <li class="tool-row">
          <span class="tool-dot" class:found={tool.found} aria-hidden="true"></span>
          <div class="tool-info">
            <div class="tool-name-row">
              <span class="tool-name">{tool.name}</span>
              {#if !same(tool.name, tool.command)}<code class="tool-cmd">{tool.command}</code>{/if}
            </div>
            {#if tool.found && tool.path}
              <code class="tool-sub">{tool.path}</code>
            {:else}
              <code class="tool-sub missing">Not found · install: {tool.installHint}</code>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </div>
{:else}
  <p class="diag-empty">Diagnostics are unavailable in this environment.</p>
{/if}

<style>
  .diag-empty {
    margin: 12px 0 0;
    font-size: 13.5px;
    color: var(--fg-muted);
  }
  .diag-ver {
    margin: 0 0 14px;
    font-size: 13px;
    color: var(--fg-muted);
    font-family: var(--font-mono);
  }
  .diag-section + .diag-section {
    margin-top: 18px;
  }
  .diag-section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .diag-section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--fg-muted);
    letter-spacing: 0.01em;
  }
  .diag-count {
    font-size: 12px;
    color: var(--fg-faint);
    font-family: var(--font-mono);
  }
  .tool-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tool-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 8px 10px;
    border-radius: var(--radius-lg);
    background: var(--soft);
  }
  .tool-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-top: 6px;
    flex-shrink: 0;
    background: var(--fg-faint);
  }
  .tool-dot.found {
    background: var(--success);
  }
  .tool-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .tool-name-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .tool-name {
    font-size: 13.5px;
    font-weight: 560;
  }
  .tool-cmd {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--fg-faint);
  }
  .tool-sub {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool-sub.missing {
    color: var(--fg-faint);
  }
</style>
