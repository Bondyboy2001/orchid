<script lang="ts">
  // A dialog over the dimmed window; a click outside closes it. Its keys are
  // its owner's. `App` gives focus back when its overlays close; a dialog that
  // isn't one of those `returnsFocus` itself. (Class names are global, as the
  // dialog's element is this component's.)
  import { onMount, untrack, type Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { giveFocusBack } from "../editor/active";
  import { dialogBox, dimWindow } from "../primitives/layers";

  let {
    onclose,
    returnsFocus = false,
    fills = false,
    el = $bindable(),
    class: name = "modal",
    role = "dialog",
    children,
    ...rest
  }: {
    onclose: () => void;
    returnsFocus?: boolean;
    /** It fills the window, clear but for a `dialogBox` of its own in it. */
    fills?: boolean;
    el?: HTMLDivElement;
    children: Snippet;
  } & Omit<HTMLAttributes<HTMLDivElement>, "children"> = $props();

  // Before the dialog's own controls take it.
  const before = untrack(() => returnsFocus) && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  onMount(() => () => before?.isConnected && giveFocusBack(before));
</script>

<div class="modal-backdrop" role="presentation" onclick={onclose} {@attach dimWindow}></div>
<div {...rest} class={name} {role} aria-modal="true" bind:this={el} {@attach fills ? null : dialogBox}>
  {@render children()}
</div>
