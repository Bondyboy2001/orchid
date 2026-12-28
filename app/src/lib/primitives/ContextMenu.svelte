<script lang="ts">
  // A menu at the pointer (or a button), its items its children. Whoever opens
  // it holds its state; it asks to be closed by a click anywhere (an item's
  // too), Escape, or focus going elsewhere, and leaves focus where it was.
  import { untrack, type Snippet } from "svelte";
  import { giveFocusBack } from "../editor/active";
  import { placeMenu } from "./menu";
  import { focusMenu, menuFocusIn, menuKeys } from "./menuKeys";

  let {
    x,
    y,
    label,
    onclose,
    ondismiss = onclose,
    back = document.activeElement instanceof HTMLElement ? document.activeElement : null,
    keyboard = false,
    children,
  }: {
    x: number;
    y: number;
    label: string;
    onclose: () => void;
    /** Shut with Escape or Tab, if that does more than close it. */
    ondismiss?: () => void;
    /** What has focus while the menu shows, and again after. */
    back?: HTMLElement | null;
    /** Opened from the keyboard: its checked or first item takes focus. */
    keyboard?: boolean;
    children: Snippet;
  } = $props();

  const returnTo = untrack(() => back);
  const byKeys = $derived(keyboard);
  let el: HTMLElement;

  $effect(() => {
    if (byKeys) focusMenu(el);
  });

  function returnFocus() {
    if (returnTo && el.contains(document.activeElement)) giveFocusBack(returnTo);
  }
</script>

<svelte:window
  onclick={onclose}
  onkeydowncapture={(e) => menuKeys(e, el, ondismiss, returnTo)}
  onfocusin={(e) => menuFocusIn(e, el, onclose, returnTo)}
/>

<!-- mousedown is cancelled so what's right-clicked keeps its focus and
     selection; an item the arrow keys were on gives focus back before it acts. -->
<div class="context-menu" role="menu" aria-label={label} tabindex="-1" bind:this={el} {@attach placeMenu(x, y)} onmousedown={(e) => e.preventDefault()} onclickcapture={returnFocus}>
  {@render children()}
</div>
