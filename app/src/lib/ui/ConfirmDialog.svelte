<script lang="ts">
  // Orchid's own yes/no dialog (`app.confirm`), in place of the system one so
  // it follows the theme: a small card in the middle, the question, the files
  // as in the tree, and two outlined buttons side by side. ↵ goes ahead
  // wherever focus is (unless it's on Cancel), esc or a click outside
  // cancels. Focus returns to where it was.
  import { onMount } from "svelte";
  import PathIcon from "./PathIcon.svelte";
  import type { Orchid } from "../app.svelte";
  import type { ConfirmQuestion } from "../appCommands";
  import Modal from "./Modal.svelte";

  let { app, question }: { app: Orchid; question: ConfirmQuestion } = $props();
  let ok: HTMLButtonElement;
  let cancel = $state<HTMLButtonElement>();

  onMount(() => ok.focus());

  // On the window, before anything else sees the key: whatever opened the
  // dialog (a menu, the editor) may have taken focus back.
  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      app.answerConfirm(false);
    } else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      app.answerConfirm(!cancel || document.activeElement !== cancel);
    } else if (e.key === "Tab" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      // Keep focus on the two buttons.
      e.preventDefault();
      (document.activeElement === ok ? (cancel ?? ok) : ok).focus();
    }
    // The dialog answers its own keys; shortcuts behind it wait.
    e.stopPropagation();
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<Modal
  class="modal confirm"
  role="alertdialog"
  aria-labelledby={question.items?.length ? "confirm-title confirm-items" : "confirm-title"}
  aria-describedby={question.message ? "confirm-message" : undefined}
  tabindex={-1}
  returnsFocus
  onclose={() => app.answerConfirm(false)}
>
  <h2 id="confirm-title">{question.title}</h2>
  {#if question.items?.length}
    <ul class="items" id="confirm-items">
      {#each question.items as path (path)}
        <li>
          <PathIcon {app} {path} />
          <span class="name">{app.vault.label(path)}</span>
        </li>
      {/each}
    </ul>
  {/if}
  {#if question.message}<p id="confirm-message">{question.message}</p>{/if}
  <div class="actions">
    {#if !question.notice}<button class="button" bind:this={cancel} onclick={() => app.answerConfirm(false)}>Cancel</button>{/if}
    <button class="button {question.restores ? 'primary' : 'danger'}" bind:this={ok} onclick={() => app.answerConfirm(true)}>{question.okLabel}</button>
  </div>
</Modal>

<style>
  :global(.modal.confirm) {
    top: 50%;
    transform: translate(-50%, -50%);
    width: min(calc(22rem * var(--ui-scale)), 92vw);
    padding: 18px;
    gap: var(--gap);
    outline: none;
  }
  h2 {
    margin: 0;
    font-size: calc(var(--type-xl) * var(--ui-scale));
    font-weight: 700;
    line-height: 1.35;
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .items {
    max-height: calc(var(--row) * var(--ui-scale) * 5.5);
    overflow-y: auto;
    scrollbar-width: thin;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .items li {
    display: flex;
    align-items: flex-start;
    gap: var(--gap);
    min-width: 0;
    padding: calc((var(--row) * var(--ui-scale) - 1.35em) / 2) 0;
    line-height: 1.35;
    color: var(--fg-faint);
  }
  .items li > :global(.kind) {
    align-items: center;
    height: 1.35em;
  }
  /* Whole names, wrapped onto more lines when long. */
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--fg);
  }
  p {
    margin: 0;
    line-height: 1.45;
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--gap);
    margin-top: 8px;
  }
</style>
