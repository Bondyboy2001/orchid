<script lang="ts">
  // The card for a word clicked in a note: what it means, there and in its
  // sentence, how it sounds, and a button to add it to the words to learn.
  // A correction in the reader's own writing shows here too, with why.
  // Escape, a click elsewhere or scrolling closes it.
  import { onMount } from "svelte";
  import { on } from "svelte/events";
  import { dialogBox, notifyLayers } from "../primitives/layers";
  import type { Languages, WordCard } from "../state/languages.svelte";
  import Icon from "../ui/Icon.svelte";
  import { placePreview } from "../ui/linkPreview";

  let { languages, card }: { languages: Languages; card: WordCard } = $props();
  const code = $derived(card.language.code);
  const name = $derived(card.language.name);
  const added = $derived(languages.has(card));

  let box = $state<HTMLDivElement>();
  let width = $state(0);
  let height = $state(0);
  const place = $derived(placePreview(card.rect, width || 320, height || 180, innerWidth, innerHeight));
  $effect(() => {
    void place;
    notifyLayers();
  });

  onMount(() => {
    const close = () => languages.closeCard();
    const outside = (e: Event) => {
      if (!(e.target instanceof Node && box?.contains(e.target))) close();
    };
    const off = [
      on(window, "keydown", (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }, { capture: true }),
      on(window, "pointerdown", outside, { capture: true }),
      on(window, "wheel", outside, { capture: true, passive: true }),
      on(window, "resize", close),
    ];
    return () => off.forEach((f) => f());
  });

  function settle(how: "take" | "ignore") {
    const { fix } = card; // gone with the card
    languages.closeCard();
    fix?.[how]();
  }

  function keys(e: KeyboardEvent & { currentTarget: HTMLInputElement }) {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    if (added) e.currentTarget.blur();
    else void languages.add(card);
  }
</script>

<div
  bind:this={box}
  bind:offsetWidth={width}
  bind:offsetHeight={height}
  class="word-card"
  data-hue="language"
  role="dialog"
  aria-label={card.word || card.fix?.wrong}
  style:left="{place.left}px"
  style:top="{place.top}px"
  {@attach dialogBox}
>
  <div class="top">
    <strong lang={code} dir="auto">{#if card.word}{card.word}{:else}<s>{card.fix?.wrong}</s>{/if}</strong>
    {#if card.word && languages.hasVoice(code)}
      <button class="icon-button" aria-label="Listen to {card.word}" onclick={() => languages.say(card.word, code)}><Icon name="volume" /></button>
    {/if}
    <button class="icon-button" aria-label="Close" onclick={() => languages.closeCard()}><Icon name="x" /></button>
  </div>
  {#if card.word}
    <input class="meaning" aria-label="Translation" autocomplete="off" spellcheck="false" bind:value={card.meaning} onkeydown={keys} onchange={() => added && void languages.reword(card)} />
  {/if}
  <p class="meant" class:brief={card.fix && !card.fix.why} aria-live="polite">{card.fix ? card.fix.why : card.error || card.meant}</p>
  <div class="buttons">
    {#if card.fix}
      <button class="button primary" onclick={() => settle("take")}>Correct</button>
      <button class="button" onclick={() => settle("ignore")}>Ignore</button>
    {/if}
    <!-- Nothing to learn in words that only go. -->
    {#if card.word && added}
      <button class="button deletes" onclick={() => void languages.remove(card)}>Remove from {name}</button>
    {:else if card.word}
      <button class="button" class:primary={!card.fix} onclick={() => void languages.add(card)}><Icon name="plus" />Add to {name}</button>
    {/if}
  </div>
</div>

<style>
  .word-card {
    position: fixed;
    z-index: 35;
    box-sizing: border-box;
    width: min(calc(330px * var(--ui-scale)), calc(100vw - 24px));
    padding: 12px 16px 16px;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    font: calc(var(--type-md) * var(--ui-scale)) / 1.5 var(--font-ui);
    color: var(--fg);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-right: -6px;
  }
  /* A correction that came without its reason: no gap for one. */
  .brief {
    min-height: 0;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  strong {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--hue);
    font-size: 1.3em;
    font-weight: 600;
  }
  /* Read as text; typed over where a word means something else. */
  .meaning {
    box-sizing: border-box;
    width: calc(100% + 16px);
    margin: 2px -8px 0;
    padding: 3px 8px;
    border: 0;
    border-radius: var(--radius-md);
    outline: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: 1.1em;
  }
  .meaning:hover,
  .meaning:focus {
    background: var(--soft);
  }
  /* Room for two lines from the start: the button stays put as they come. */
  .meant {
    min-height: 3em;
    max-height: 9em;
    overflow: auto;
    margin: 6px 0 12px;
    color: var(--fg-muted);
    user-select: text;
  }
</style>
