<script lang="ts">
  // A cell's `#| slider:` line, drawn as the slider it declares: its name,
  // the slider, and its value. Moving it runs the cell (notebookMode.ts).
  import { snap, type Slider } from "../notebook/sliders";
  import Range from "../primitives/Slider.svelte";

  let { slider, value, onInput }: { slider: Slider; value: () => number; onInput: (v: number) => void } = $props();
  const current = $derived(value());
</script>

<span class="slider">
  <span class="name">{slider.name}</span>
  <span class="track">
    <Range min={slider.min} max={slider.max} step={slider.step} value={current} label={slider.name} onchange={(v) => onInput(snap(slider, v))} />
  </span>
  <span class="value">{current}</span>
</span>

<style>
  .slider {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    vertical-align: middle;
    font-family: var(--font-mono);
  }
  .name {
    color: var(--fg);
  }
  .track {
    display: inline-flex;
    width: min(320px, calc(var(--pane, 100%) / 2));
  }
  .value {
    min-width: 4ch;
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
</style>
