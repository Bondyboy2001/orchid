<script lang="ts">
  // Text with its matched parts marked. Parts are rendered as text, so note
  // content can never inject markup.
  let { parts }: { parts: { text: string; hit: boolean }[] } = $props();
</script>

{#each parts as part, i (i)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}

<style>
  /* Matched letters, the same in every picker, list and snippet: a tint as
     well as the accent, so they stand out. No padding: a match ending
     inside a word ("Martingale|s") must not open a gap in it. */
  mark {
    background: var(--mark);
    border-radius: 2px;
    color: var(--h2);
    font-weight: 650;
  }
</style>
