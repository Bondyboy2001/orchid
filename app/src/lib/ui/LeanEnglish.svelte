<script lang="ts">
  // A Lean file in English, beside its text: a note of what each definition
  // and theorem says and how each proof goes, read again whenever the file
  // is saved.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import Markdown from "../primitives/Markdown.svelte";
  import type { Reading } from "../state/english.svelte";

  let { app, path, reading, saved, onLine }: { app: Orchid; path: string; reading: Reading; saved: string; onLine?: (line: number) => void } = $props();

  $effect(() => {
    const [file, hash] = [path, saved];
    untrack(() => app.runs.english.read(file, hash));
  });
</script>

<div class="english-wrap">
  {#if reading.running && !reading.error}
    <div class="busy" class:delayed={reading.old} role="status" aria-label="Translating"><span class="orbit"></span></div>
  {/if}
  <section class="english" class:stale={reading.running && reading.old} aria-label="In English" aria-busy={reading.running}>
    {#if reading.error && /“?lean”? isn't installed/.test(reading.error)}
      <p class="notice">Reading a file in English needs Lean, which isn't installed.</p>
    {:else if reading.error}
      <p class="notice">Couldn't read this file.</p>
      <pre>{reading.error}</pre>
    {:else if !reading.text}
      <!-- Centered orbit spinner above shows progress. -->
    {:else if reading.text.errors.length}
      <p class="notice">Lean found errors. Fix them to read this file in English.</p>
      {#each reading.text.errors as error, i (i)}
        {#if onLine}
          <p class="line"><button type="button" class="line-link" onclick={() => onLine(error.line)}>Line {error.line}</button></p>
        {:else}
          <p class="line">Line {error.line}</p>
        {/if}
        <pre>{error.text}</pre>
      {/each}
    {:else if reading.text.text.trim()}
      <Markdown text={reading.text.text} onlink={() => {}} />
    {:else}
      <p class="notice">Nothing to read yet.</p>
    {/if}
  </section>
</div>

<style>
  .english-wrap {
    --ui-scale: var(--text-scale);
    position: relative;
    height: 100%;
  }
  /* Text to read: at the size of a note's. */
  .english {
    height: 100%;
    overflow: auto;
    padding: 28px 28px 48px;
    font: var(--text-size)/1.65 var(--font-text);
    user-select: text;
    -webkit-user-select: text;
  }
  .stale {
    opacity: 0.35;
    transition: opacity 0.15s;
  }
  /* Centered turning ring matching Manim's preview loader (RunPanel.svelte). */
  .busy {
    position: absolute;
    inset: 0;
    z-index: 5;
    display: grid;
    place-items: center;
    pointer-events: none;
  }
  /* Avoid flashing the spinner during sub-200ms incremental saves. */
  .busy.delayed {
    opacity: 0;
    animation: show-busy 0.15s ease 0.2s forwards;
  }
  @keyframes show-busy {
    to {
      opacity: 1;
    }
  }
  .orbit {
    --size: calc(64px * var(--ui-scale));
    --ring: calc(5px * var(--ui-scale));
    position: relative;
    width: var(--size);
    height: var(--size);
    border-radius: 50%;
    background:
      conic-gradient(from 0deg, transparent 0deg, color-mix(in srgb, var(--accent) 10%, transparent) 60deg, var(--accent) 300deg, transparent 300.5deg),
      var(--accent-soft);
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - var(--ring)), #000 calc(100% - var(--ring) + 0.5px));
    mask: radial-gradient(farthest-side, transparent calc(100% - var(--ring)), #000 calc(100% - var(--ring) + 0.5px));
    animation: orbit 1.1s cubic-bezier(0.55, 0.15, 0.45, 0.85) infinite;
  }
  .orbit::after {
    content: "";
    position: absolute;
    top: 0;
    left: 50%;
    width: var(--ring);
    height: var(--ring);
    border-radius: 50%;
    background: var(--accent);
    transform: translateX(-50%) rotate(-60deg);
    transform-origin: 50% calc(var(--size) / 2);
  }
  @keyframes orbit {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .orbit {
      animation: none;
    }
  }
  p {
    margin: 0 0 6px;
  }
  .line {
    font-weight: 600;
  }
  .line-link {
    all: unset;
    cursor: pointer;
    color: var(--accent);
  }
  .line-link:hover {
    text-decoration: underline;
  }
  .line-link:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: 3px;
  }
  .notice {
    color: var(--fg-muted);
  }
  pre {
    margin: 0 0 12px;
    font: var(--code-size)/1.55 var(--font-mono);
    font-variant-ligatures: none;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
