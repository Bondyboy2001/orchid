<script lang="ts">
  // The search field at the top of an overlay: icon and input, focused as the
  // overlay opens, with any text it starts with selected (typing replaces it).
  import Icon, { type IconName } from "./Icon.svelte";

  let {
    value,
    placeholder,
    label,
    oninput,
    onkeydown,
    icon = "search",
  }: { value: string; placeholder: string; label: string; oninput: (value: string) => void; onkeydown: (e: KeyboardEvent) => void; icon?: IconName } = $props();
</script>

<label class="modal-search">
  <Icon name={icon} />
  <input
    {placeholder}
    aria-label={label}
    spellcheck="false"
    autocomplete="off"
    autocorrect="off"
    autocapitalize="off"
    {value}
    oninput={(e) => oninput(e.currentTarget.value)}
    {onkeydown}
    {@attach (el: HTMLInputElement) => (el.focus(), el.select())}
  />
</label>

<style>
  .modal-search {
    display: flex;
    align-items: center;
    gap: 10px;
    height: calc(54px * var(--ui-scale));
    flex-shrink: 0;
    padding: 0 18px;
    color: var(--fg-muted);
  }
  .modal-search:focus-within {
    color: var(--accent);
  }
  input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: calc(var(--type-lg) * var(--ui-scale));
    outline: none;
  }
  input::placeholder {
    color: var(--fg-muted);
  }
</style>
