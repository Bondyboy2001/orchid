<script lang="ts" generics="Id extends string">
  import { Burst } from "../burst";
  import { untrack } from "svelte";
  import PickerDialog from "./PickerDialog.svelte";
  import { measureEditors } from "../editor/active";
  import { MatchList } from "../state/palette.svelte";

  interface PickerItem<Id extends string> {
    id: Id;
    name: string;
    /** Its name's face, for a font. */
    stack?: string;
  }

  let {
    items,
    initial,
    current,
    dialogLabel,
    searchLabel,
    placeholder,
    emptyText,
    onPreview,
    onCommit,
    onClose,
  }: {
    items: readonly PickerItem<Id>[];
    initial: Id;
    current: () => Id;
    dialogLabel: string;
    searchLabel: string;
    placeholder: string;
    emptyText: string;
    onPreview: (id: Id) => void;
    onCommit: (id: Id) => void;
    onClose: () => void;
  } = $props();

  const original = untrack(() => initial);
  const list = new MatchList(() => [...items], (item) => item.name);
  list.selected = untrack(() => items.findIndex((item) => item.id === original));

  /** Going fast down the list restyles the whole app only for the item it stops at. */
  const previews = new Burst(100);
  let frame = 0;
  let previewed = false;

  function cancelPreview() {
    previews.cancel();
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function show(id: Id) {
    cancelPreview();
    if (id === current()) return;
    previews.run(() => {
      frame = requestAnimationFrame(() => {
        frame = 0;
        previewed = true;
        onPreview(id);
      });
    });
  }

  $effect(() => {
    const item = list.current();
    if (item) untrack(() => show(item.id));
    return cancelPreview;
  });

  // Suppress editor ResizeObserver/re-measurement and off-screen Copilot
  // reflow while previewing; measure once on settle.
  let settled = false;
  $effect(() => {
    document.documentElement.classList.add("sizing-font");
    return () => {
      cancelPreview();
      if (!settled) onCommit(current());
      document.documentElement.classList.remove("sizing-font");
      if (previewed || current() !== original) {
        requestAnimationFrame(() => measureEditors());
      }
    };
  });

  function choose(id: Id) {
    settled = true;
    cancelPreview();
    onCommit(id);
    onClose();
  }

  function cancel() {
    settled = true;
    cancelPreview();
    onPreview(original);
    onClose();
  }
</script>

<PickerDialog {list} key={(item) => item.id} label={dialogLabel} {searchLabel} {placeholder} {emptyText} onchoose={(item) => choose(item.id)} onclose={cancel}>
  {#snippet row(item)}
    <span class="name" style:font-family={item.stack}>{item.name}</span>
  {/snippet}
</PickerDialog>

<style>
  .name {
    flex: 1;
    font-size: calc(var(--type-lg) * var(--ui-scale));
  }
</style>
