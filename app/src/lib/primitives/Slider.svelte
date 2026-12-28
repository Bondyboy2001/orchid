<script lang="ts">
  // The app's one slider: a thin track filled in the accent up to a white
  // thumb (the switch's), which grows a little under the pointer. Dragged, the
  // thumb follows the pointer rather than jumping from step to step, and
  // `onchange` hears each step it crosses; let go, it glides to the step.
  let {
    value,
    min,
    max,
    step = 1,
    disabled = false,
    label,
    labelledby,
    valuetext,
    input = $bindable(),
    onchange,
    ongrab,
    onrelease,
  }: {
    value: number;
    min: number;
    max: number;
    step?: number;
    disabled?: boolean;
    label?: string;
    labelledby?: string;
    valuetext?: string;
    input?: HTMLInputElement;
    onchange: (value: number) => void;
    ongrab?: () => void;
    onrelease?: () => void;
  } = $props();

  /** Where the thumb is while it's dragged or gliding home; null at rest. */
  let loose = $state<number | null>(null);
  const shown = $derived(loose ?? value);
  const span = $derived(max - min || 1);
  /** How far along the thumb is, 0 to 1. */
  const fill = $derived((Math.min(max, Math.max(min, shown)) - min) / span);

  /** The step nearest `v`, without float dust (0.1 + 0.2). */
  function snap(v: number) {
    const places = (String(step).split(".")[1] ?? "").length;
    const n = min + Math.round((v - min) / step) * step;
    return Number(Math.min(max, Math.max(min, n)).toFixed(places));
  }

  let glide = 0;
  function grab(e: PointerEvent) {
    if (disabled) return;
    cancelAnimationFrame(glide);
    // At once, so the very first move already follows the pointer.
    e.currentTarget instanceof HTMLInputElement && (e.currentTarget.step = "any");
    loose = value;
    ongrab?.();
    window.addEventListener("pointerup", letGo, { once: true });
    window.addEventListener("pointercancel", letGo, { once: true });
  }

  function onInput(e: Event & { currentTarget: HTMLInputElement }) {
    const v = e.currentTarget.valueAsNumber;
    if (loose !== null) loose = v;
    const next = snap(v);
    if (next !== value) onchange(next);
  }

  /** Ease the thumb from where it was let go to the step it settled on. */
  function letGo() {
    window.removeEventListener("pointerup", letGo);
    window.removeEventListener("pointercancel", letGo);
    if (loose === null) return;
    onrelease?.();
    const [from, start] = [loose, performance.now()];
    const frame = (now: number) => {
      const t = Math.min(1, (now - start) / 140);
      const eased = 1 - (1 - t) ** 3;
      loose = from + (value - from) * eased;
      if (t < 1) glide = requestAnimationFrame(frame);
      else loose = null;
    };
    glide = requestAnimationFrame(frame);
  }

  $effect(() => () => {
    cancelAnimationFrame(glide);
    window.removeEventListener("pointerup", letGo);
    window.removeEventListener("pointercancel", letGo);
  });
</script>

<span class="slider" class:disabled style:--fill={fill}>
  <span class="track" aria-hidden="true"></span>
  <input
    bind:this={input}
    type="range"
    {min}
    {max}
    step={loose === null ? step : "any"}
    value={shown}
    {disabled}
    aria-label={label}
    aria-labelledby={labelledby}
    aria-valuetext={valuetext}
    onpointerdown={grab}
    oninput={onInput}
  />
</span>

<style>
  .slider {
    --thumb: 16px;
    position: relative;
    display: inline-flex;
    align-items: center;
    width: 100%;
    min-width: 0;
    height: 22px;
    vertical-align: middle;
  }
  .slider.disabled {
    opacity: 0.4;
  }
  input {
    position: relative;
    width: 100%;
    height: 100%;
    margin: 0;
    background: none;
    cursor: pointer;
    appearance: none;
    -webkit-appearance: none;
    touch-action: none;
  }
  input:disabled {
    cursor: default;
  }
  /* The track is drawn behind the input (whose own is clear), filled up to
     the thumb's centre. */
  .track {
    position: absolute;
    inset: auto 0;
    height: 4px;
    border-radius: 2px;
    background:
      linear-gradient(var(--accent), var(--accent)) 0 / calc(var(--thumb) / 2 + (100% - var(--thumb)) * var(--fill)) 100% no-repeat,
      var(--bg-active);
  }
  input::-webkit-slider-runnable-track {
    height: 4px;
    background: none;
  }
  input::-webkit-slider-thumb {
    width: var(--thumb);
    height: var(--thumb);
    margin-top: calc((4px - var(--thumb)) / 2);
    border-radius: 50%;
    background: #fff;
    box-shadow:
      0 1px 3px rgba(0, 0, 0, 0.28),
      0 0 0 0.5px rgba(0, 0, 0, 0.12);
    transition:
      transform 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
      box-shadow 0.15s;
    -webkit-appearance: none;
  }
  input:hover:not(:disabled)::-webkit-slider-thumb {
    transform: scale(1.08);
  }
  input:active:not(:disabled)::-webkit-slider-thumb {
    transform: scale(1.18);
    box-shadow:
      0 2px 6px rgba(0, 0, 0, 0.3),
      0 0 0 0.5px rgba(0, 0, 0, 0.12);
  }
  input:focus-visible {
    outline: none;
  }
  input:focus-visible::-webkit-slider-thumb {
    box-shadow:
      0 1px 3px rgba(0, 0, 0, 0.28),
      0 0 0 3px var(--accent-soft),
      0 0 0 1px var(--accent);
  }
</style>
