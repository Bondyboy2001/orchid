<script lang="ts">
  // At a file's top right: a language's words, their review and its writing
  // (a note of its own), with a button to correct that; or a button to read a
  // note in a language being learned aloud.
  import type { Orchid } from "../app.svelte";
  import { isLanguage } from "../paths";
  import Icon from "../ui/Icon.svelte";

  let { app, path, reading = false, editing = !reading }: { app: Orchid; path: string; reading?: boolean; editing?: boolean } = $props();
  const languages = $derived(app.languages);
  const review = $derived(languages?.reviewing(path) ? languages.review(path) : null);
  const spoken = $derived(reading && !isLanguage(path) ? languages?.languageOf(path) : undefined);
  const written = $derived(languages?.writing.languageOf(path));
  const language = $derived(written ?? languages?.at(path));
  const correcting = $derived(languages?.writing.correcting.has(path) ?? false);

  function words(review: boolean) {
    if (!language || !languages) return;
    languages.show(language.path, review);
    if (written) app.open(language.path);
  }
</script>

{#if languages && spoken && languages.hasVoice(spoken.code)}
  {@const speaking = languages.speaking === path}
  <button class="icon-button" aria-label={speaking ? "Stop reading aloud" : "Read aloud"} onclick={() => languages.sayNote(path)}><Icon name={speaking ? "square" : "volume"} /></button>
{/if}
{#if languages && written && editing}
  <button class="button correct" aria-busy={correcting} onclick={(e) => e.detail < 2 && languages.writing.correct(path)}>
    {#if correcting}<span class="spinner"></span>Stop{:else}<Icon name="sparkles" />Correct{/if}
  </button>
{/if}
{#if languages && (written || isLanguage(path))}
  {#if review?.word !== undefined}<span class="progress">{review.at + 1} of {review.queue.length}</span>{/if}
  <div class="segmented" role="radiogroup" aria-label="View">
    <button role="radio" aria-checked={!written && !review} onclick={() => words(false)}>Words</button>
    <button role="radio" aria-checked={!!review} onclick={() => words(true)}>Review</button>
    {#if language}<button role="radio" aria-checked={!!written} onclick={() => written || languages.writing.open(language)}>Write</button>{/if}
  </div>
{/if}

<style>
  .progress {
    padding: 0 6px;
    color: var(--fg-muted);
    font: calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .correct {
    font: 600 calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
  }
  .correct :global(svg) {
    color: var(--hue-copilot);
  }
</style>
