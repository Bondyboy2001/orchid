<script lang="ts" module>
  // Line icons in the Lucide style (24×24, stroked), as SVG markup (icons.ts).
  import { ICONS, type IconName } from "../icons/icons";

  export type { IconName };

  let pickerIcons = $state.raw<Record<string, string> | null>(null);
  let loadingPicker = false;

  function ensurePickerIcons() {
    if (pickerIcons || loadingPicker) return;
    loadingPicker = true;
    void import("./pickerIcons").then(
      (m) => {
        pickerIcons = m.PICKER_ICONS;
      },
      () => {
        loadingPicker = false;
      },
    );
  }
</script>

<script lang="ts">
  let { name }: { name: IconName } = $props();

  const body = $derived.by(() => {
    if (name in ICONS) return ICONS[name as keyof typeof ICONS];
    if (!pickerIcons) {
      ensurePickerIcons();
      return ICONS.file;
    }
    return pickerIcons[name] ?? ICONS.file;
  });
</script>

<!-- One size everywhere (app.css `--icon-size`). -->
<svg class="icon" data-icon={name} viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{@html body}</svg>

<style>
  .icon {
    display: block;
    width: var(--icon-size, 16px);
    height: var(--icon-size, 16px);
    flex-shrink: 0;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
