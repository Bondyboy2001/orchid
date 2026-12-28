<script lang="ts">
  import Icon from "./Icon.svelte";
</script>

<div class="sample" data-hue="note" aria-hidden="true">
  <div class="sample-side">
    {#each ["Welcome", "Ideas", "Journal"] as file, i (file)}
      <span class="sample-file" class:on={i === 0}><Icon name="file-text" />{file}</span>
    {/each}
  </div>
  <div class="sample-page">
    <p class="sample-heading">Heading</p>
    <p>The quick brown fox jumps over the lazy dog.</p>
    <pre class="sample-code"><code><span class="kw">def</span> <span class="fn">show</span>(n<span class="op">=</span><span class="num">3</span>):
    <span class="bi">print</span>(n)</code></pre>
  </div>
</div>

<style>
  .sample {
    display: flex;
    margin: 6px 0 14px;
    padding: 0 var(--desk-gap) var(--desk-gap) 0;
    background: var(--bg-sidebar);
    border-radius: var(--radius-lg);
    overflow: hidden;
  }
  .sample-side {
    width: 9.5rem;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 6px;
    background: var(--bg-sidebar);
    font: 13px/1.4 var(--font-ui);
  }
  .sample-file {
    display: flex;
    align-items: center;
    gap: var(--gap);
    height: var(--row);
    padding: 0 var(--row-pad);
    border-radius: var(--radius-md);
    color: var(--fg-muted);
  }
  .sample-file.on {
    background: var(--accent-soft);
    color: var(--h1);
    font-weight: 600;
  }
  .sample-page {
    flex: 1;
    min-width: 0;
    margin-top: var(--desk-gap);
    padding: 16px 18px;
    border-radius: var(--radius-card);
    background: var(--bg);
    font: var(--text-size) / 1.5 var(--font-text);
  }
  .sample-page p {
    margin: 0;
  }
  .sample-heading {
    color: var(--h1);
    font-size: 1.5em;
    font-weight: 600;
  }
  .sample-code {
    margin: 10px 0 0;
    padding: 10px 14px;
    border-radius: var(--code-block-radius);
    background: var(--code-block-bg);
    box-shadow: var(--code-block-drop);
    font: var(--code-size) / 1.5 var(--font-mono);
    font-variant-ligatures: none;
    overflow-x: auto;
  }
  .sample-code .kw {
    color: var(--code-keyword);
    font-weight: var(--code-keyword-weight);
  }
  .sample-code .bi {
    color: var(--code-keyword);
  }
  .sample-code .op {
    color: var(--code-operator);
    font-weight: var(--code-operator-weight);
  }
  .sample-code .fn {
    color: var(--code-function);
  }
  .sample-code .num {
    color: var(--code-number);
  }
  @container (max-width: 640px) {
    .sample {
      flex-direction: column;
    }
    .sample-side {
      width: auto;
      flex-direction: row;
      overflow-x: auto;
      padding: 6px;
    }
    .sample-file {
      white-space: nowrap;
      flex-shrink: 0;
    }
  }
</style>
