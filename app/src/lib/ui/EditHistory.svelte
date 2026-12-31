<script lang="ts">
  // A file's Undo and Redo, at its header's left (a notebook has no keys for
  // them). `readOnly`: in reading view, where nothing is edited.
  import { redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
  import { editorFor, watchHistory } from "../editor/active";
  import Icon from "./Icon.svelte";

  let { path, readOnly = false }: { path: string; readOnly?: boolean } = $props();
  let canUndo = $state(false);
  let canRedo = $state(false);

  function syncDepth() {
    const view = editorFor(path);
    canUndo = !!view && undoDepth(view.state) > 0;
    canRedo = !!view && redoDepth(view.state) > 0;
  }

  $effect(() => watchHistory(path, syncDepth));

  function history(command: typeof undo) {
    const view = editorFor(path);
    if (view) command(view);
  }
</script>

<!-- Pressed without taking the focus, so the caret stays in the editor. -->
<button class="icon-button" aria-label="Undo" disabled={readOnly || !canUndo} onmousedown={(e) => e.preventDefault()} onclick={() => history(undo)}><Icon name="undo-2" /></button>
<button class="icon-button" aria-label="Redo" disabled={readOnly || !canRedo} onmousedown={(e) => e.preventDefault()} onclick={() => history(redo)}><Icon name="redo-2" /></button>
