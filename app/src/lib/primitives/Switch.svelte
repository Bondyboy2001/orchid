<script lang="ts">
  // An on/off switch, named by the element `labelledby`.
  let { on, labelledby, disabled = false, onclick }: {
    on: boolean;
    labelledby: string;
    disabled?: boolean;
    onclick: () => void;
  } = $props();
</script>

<button class="switch" role="switch" aria-checked={on} aria-labelledby={labelledby} {disabled} {onclick}></button>

<style>
  .switch {
    position: relative;
    width: 40px;
    height: 24px;
    flex-shrink: 0;
    padding: 0;
    border: 0;
    border-radius: 12px;
    background: var(--soft-hover);
    cursor: pointer;
    transition: background 0.12s;
  }
  .switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.12s;
  }
  .switch[aria-checked="true"] {
    background: var(--accent);
  }
  .switch[aria-checked="true"]::after {
    transform: translateX(16px);
  }
  .switch:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .switch:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
</style>
