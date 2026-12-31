<script lang="ts">
  // The words due, one at a time: the meaning, and the sentence the word was
  // met in with a gap to type it in.
  import { untrack } from "svelte";
  import type { Languages } from "../state/languages.svelte";
  import Icon from "../ui/Icon.svelte";
  import { focusKeptElsewhere } from "../ui/keepsFocus";
  import type { Grade } from "./schedule";
  import { around, sameWord } from "./text";
  import type { WordList } from "./words";

  let { languages, path, list, code, focused }: { languages: Languages; path: string; list: WordList; code: string; focused: boolean } = $props();
  const review = $derived(languages.review(path));
  // Begun, or begun again once done: words may have come due since.
  $effect.pre(() => {
    void review;
    untrack(() => {
      if (review.word === undefined) review.start(list);
    });
  });

  const row = $derived(review.word === undefined ? undefined : list.byWord().get(review.word));
  // Taken out of the table meanwhile.
  $effect(() => {
    if (review.word !== undefined && row === undefined) review.next(null);
  });
  const word = $derived(row ? list.get(row, "Word") : "");
  const example = $derived(row ? list.get(row, "Example") : "");
  const gap = $derived(around(example, word, code) ?? ["", ""]);
  const spoken = $derived(gap[0] || gap[1] ? example : word);

  let typed = $state("");
  let meant = $state("");
  $effect(() => {
    const sentence = spoken;
    void review.at;
    typed = "";
    meant = "";
    if (!sentence || sentence === word) return;
    let gone = false;
    void languages.translate(code, sentence, null).then(({ text }) => {
      if (!gone) meant = text;
    }, () => {});
    return () => {
      gone = true;
    };
  });

  /** Takes the keys as it shows, unless they're being typed elsewhere. */
  const takeFocus = (el: HTMLElement) => {
    if (untrack(() => focused) && !focusKeptElsewhere()) el.focus({ preventScroll: true });
  };
  const check = () => (review.known = sameWord(typed, word, code));
  function keys(e: KeyboardEvent) {
    // An Enter that ends typing Japanese or Chinese isn't an answer yet.
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    check();
  }
</script>

{#snippet grade(name: Grade, label: string, first: boolean)}
  {#if first}
    <button class="button primary" onclick={() => languages.grade(path, name)} {@attach takeFocus}>{label}</button>
  {:else}
    <button class="button" onclick={() => languages.grade(path, name)}>{label}</button>
  {/if}
{/snippet}

<div class="review" data-hue="language">
  {#if row}
    {#key review.at}
      <div class="asked">
        <p class="meaning">{list.get(row, "Translation")}</p>
        <p class="sentence" lang={code} dir="auto">
          {gap[0]}{#if review.known === null}<input
              aria-label="Missing word"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              dir="auto"
              bind:value={typed}
              onkeydown={keys}
              {@attach takeFocus}
            />{:else}<b class:missed={!review.known}>{word}</b>{/if}{gap[1]}
        </p>
        <p class="meant">{review.known === null ? "" : meant}</p>
        <div class="actions">
          {#if review.known === null}
            <button class="button primary" onclick={check}>Show answer</button>
          {:else}
            {#if languages.hasVoice(code)}
              <button class="icon-button" aria-label="Listen" onclick={() => languages.say(spoken, code)}><Icon name="volume" /></button>
            {/if}
            {@render grade("again", "Again", !review.known)}
            {@render grade("good", "Good", review.known)}
          {/if}
        </div>
      </div>
    {/key}
  {:else}
    <p class="done">{list.size ? "Done for today" : "No words yet"}</p>
    <div class="actions">
      {#if review.more}<button class="button" onclick={() => review.start(list, true)}>More words</button>{/if}
      <button class="button primary" onclick={() => languages.show(path, false)} {@attach takeFocus}>Words</button>
    </div>
  {/if}
</div>

<style>
  .review {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: clamp(32px, 16vh, 140px) 28px 40px;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-ui);
    font-size: calc(var(--type-xl) * var(--ui-scale));
    text-align: center;
  }
  .review > *,
  .asked > * {
    max-width: 36em;
    margin-inline: auto;
  }
  p {
    margin-block: 0;
  }
  .meaning {
    margin-bottom: 18px;
    color: var(--hue);
    font-size: 1.1em;
    font-weight: 600;
  }
  .sentence,
  .done {
    font-size: 1.45em;
    line-height: 1.7;
    overflow-wrap: anywhere;
    user-select: text;
  }
  input {
    width: 7em;
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    outline: 0;
    background: var(--soft);
    color: var(--fg);
    font: inherit;
    text-align: center;
  }
  input:focus {
    background: var(--soft-hover);
  }
  b {
    color: var(--hue-data);
    font-weight: 700;
  }
  b.missed {
    color: var(--danger);
  }
  /* Its room is there before it is: the buttons don't move. */
  .meant {
    min-height: 3.2em;
    margin-top: 12px;
    line-height: 1.6;
    color: var(--fg-muted);
    user-select: text;
  }
  .actions {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 8px;
    margin-top: 16px;
    font-size: calc(var(--type-md) * var(--ui-scale));
  }
</style>
