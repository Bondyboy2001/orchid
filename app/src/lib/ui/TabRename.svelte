<script lang="ts">
  // A tab's name, edited in place of its label: Enter or leaving it renames
  // the file (links follow), Escape keeps the old name. The extension stays,
  // as in the file tree's rename, so only the name before it is shown.
  import { onDestroy, onMount } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { editorFor, whenEditor } from "../editor/active";
  import { isText, stem } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";

  let { app, path, done }: { app: Orchid; path: string; done: () => void } = $props();
  const name = $derived(stem(path));
  let input: HTMLInputElement;
  /** What's been typed, if anything (read again on the way out, when the
   *  box may be gone already). */
  let typed: string | null = null;
  let finished = false;
  let wantFocus = false;

  onMount(() => {
    input.focus();
    input.select();
  });

  /** Closes the box, then renames if the name changed. */
  async function commit() {
    if (finished) return;
    finished = true;
    const [from, to, focusEditor] = [path, typed ?? name, wantFocus];
    done();
    let target = from;
    if (to.trim() !== name) {
      try {
        const next = app.renamedPath(from, to);
        await app.rename(from, to);
        target = next;
      } catch (e) {
        app.notify(errorMessage(e));
      }
    }
    if (focusEditor && isText(target)) {
      const current = editorFor(target) ?? (await whenEditor(target, 2000));
      if (current && !current.hasFocus && (!document.activeElement || document.activeElement === document.body)) {
        current.focus();
      }
    }
  }

  /** Leaving the box commits it, but not when the whole window lost focus
   *  (⌘Tab mid-word): the box gets focus back when the window does. */
  function onBlur() {
    if (!document.hasFocus()) return;
    void commit();
  }

  // Removed while being typed in (tab closed): WebKit sends no blur for a
  // removed element, so commit here.
  onDestroy(() => {
    if (typed !== null) void commit();
  });

  /** On to the text, if the file has an editor showing; leaving the box commits it. */
  function toText() {
    wantFocus = true;
    const editor = editorFor(path);
    if (editor) editor.focus();
    else input.blur();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Enter") toText();
    else if (e.key === "Escape") {
      input.value = name;
      typed = null;
      toText();
    } else return;
    e.preventDefault();
  }
</script>

<input
  bind:this={input}
  class="tab-rename"
  aria-label="File name"
  data-keeps-focus
  spellcheck="false"
  autocomplete="off"
  autocorrect="off"
  autocapitalize="off"
  value={name}
  oninput={() => (typed = input.value)}
  onblur={onBlur}
  onkeydown={onKey}
/>

<style>
  /* Plain text with a caret, where the label was: no box around it. */
  .tab-rename {
    flex: 1;
    min-width: 0;
    height: 100%;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    font: inherit;
    color: var(--fg);
    caret-color: var(--accent);
    text-overflow: ellipsis;
    user-select: text;
    -webkit-user-select: text;
  }
</style>
