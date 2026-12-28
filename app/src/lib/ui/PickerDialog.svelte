<script lang="ts" generics="T">
  // A dialog that narrows a list as you type: the arrows or the pointer select,
  // Enter or a click chooses, Escape closes.
  import type { Snippet } from "svelte";
  import { listKeys, type MatchList } from "../state/palette.svelte";
  import { keepVisible } from "./keepVisible";
  import Modal from "./Modal.svelte";
  import ModalSearch from "./ModalSearch.svelte";
  import { pointerMoved } from "./pointerMoved";

  let {
    list,
    key,
    label,
    searchLabel,
    placeholder,
    emptyText,
    onchoose,
    onclose,
    row,
  }: {
    list: MatchList<T>;
    key: (item: T, index: number) => string;
    label: string;
    searchLabel: string;
    placeholder: string;
    emptyText: string;
    /** The item chosen, and the key or click that chose it. */
    onchoose: (item: T, e: KeyboardEvent | MouseEvent) => void;
    onclose: () => void;
    row: Snippet<[item: T]>;
  } = $props();

  /** Rows drawn at first, and added each time the end comes near. */
  const PAGE = 150;
  let limit = $state(PAGE);
  let listEl: HTMLUListElement;
  $effect(() => {
    void list.query;
    limit = PAGE;
  });
  $effect(() => {
    if (list.selected >= limit - 20 && limit < list.items.length) limit = Math.min(list.items.length, list.selected + PAGE);
  });
  const drawn = $derived(list.items.length > limit ? list.items.slice(0, limit) : list.items);

  function onscroll() {
    if (limit < list.items.length && listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 240) {
      limit = Math.min(list.items.length, limit + PAGE);
    }
  }

  const moved = pointerMoved();

  function choose(e: KeyboardEvent | MouseEvent) {
    const item = list.current();
    if (item !== null) onchoose(item, e);
  }

  const onkeydown = (e: KeyboardEvent) => listKeys(e, { move: (d) => list.move(d), choose: () => choose(e), close: onclose });
</script>

<Modal aria-label={label} {onclose}>
  <ModalSearch value={list.query} {placeholder} label={searchLabel} oninput={(q) => list.setQuery(q)} {onkeydown} />
  <ul class="modal-list" role="listbox" bind:this={listEl} {onscroll}>
    {#each drawn as item, i (key(item, i))}
      <li role="option" aria-selected={i === list.selected} {@attach keepVisible(i === list.selected)}>
        <button tabindex="-1" class:selected={i === list.selected} onpointermove={(e) => moved(e) && (list.selected = i)} onclick={(e) => { list.selected = i; choose(e); }}>
          {@render row(item)}
        </button>
      </li>
    {:else}
      <li class="hint">{emptyText}</li>
    {/each}
  </ul>
</Modal>
