<script lang="ts">
  // TeX maths in a reply, typeset as the editor typesets it. Display maths
  // centres on its own line, scrolls sideways when wide, and offers its LaTeX
  // to copy.
  import { renderMath } from "../math/render";
  import Icon from "../ui/Icon.svelte";
  import { Copied, writeClipboard } from "../ui/copied.svelte";
  import { onResize } from "./onResize";

  let { tex, display = false }: { tex: string; display?: boolean } = $props();
  let el = $state<HTMLElement>();
  let fadeRight = $state(false);
  const copied = new Copied();

  function checkOverflow() {
    if (!el || !display) return;
    fadeRight = el.scrollWidth > el.clientWidth + 1 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
  }

  $effect(() => {
    if (!el) return;
    renderMath(tex, el, display);
    if (!display) return;
    checkOverflow();
    return onResize(el, checkOverflow);
  });
</script>

{#if display}
  <div class="math-block">
    <div class="scroll" class:fade-right={fadeRight} bind:this={el} onscroll={checkOverflow}></div>
    <button class="copy" class:copied={copied.on} aria-label={copied.on ? "Copied" : "Copy LaTeX"} onclick={() => void copied.copy(() => writeClipboard(tex))}><Icon name={copied.on ? "check" : "copy"} /></button>
  </div>
{:else}
  <span class="math" bind:this={el}></span>
{/if}

<style>
  .math-block {
    position: relative;
    margin: 0.2em 0 0.75em;
    border-radius: var(--radius-lg);
    transition: background-color 120ms;
  }
  .math-block:hover,
  .math-block:focus-within {
    background-color: color-mix(in srgb, var(--fg) 3%, transparent);
  }
  .scroll {
    overflow-x: auto;
    overflow-y: hidden;
    padding: 0.5em 0;
    text-align: center;
    scrollbar-width: thin;
  }
  .scroll.fade-right {
    mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
  }
  /* As a code block's Copy (CodeBlock.svelte's tools). */
  .copy {
    position: absolute;
    top: 4px;
    right: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(22px * var(--ui-scale));
    height: calc(22px * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    opacity: 0;
    transition: opacity 120ms;
  }
  .math-block:hover .copy,
  .copy:focus-visible,
  .copy.copied {
    opacity: 1;
  }
  .copy:hover {
    color: var(--fg);
  }
  .copy.copied {
    color: var(--success);
  }
</style>
