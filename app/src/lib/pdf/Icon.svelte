<script lang="ts" module>
  // The PDF viewer's line icons, in the Lucide style (24×24, stroked), as
  // SVG markup: its own, so the module needs nothing from the app it's in.
  // The strings are ours, never the PDF's, so rendering them as HTML is safe.
  const ICONS = {
    "chevron-left": '<path d="m15 18-6-6 6-6"/>',
    "chevron-right": '<path d="m9 18 6-6-6-6"/>',
    "chevron-down": '<path d="m6 9 6 6 6-6"/>',
    minus: '<path d="M5 12h14"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    "line-weight": '<path d="M5 5h14" stroke-width="1"/><path d="M5 11h14" stroke-width="2.5"/><path d="M5 18.5h14" stroke-width="4.5"/>',
    "match-up": '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
    "match-down": '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
    ellipsis: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    pointer: '<path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.13 1.58a2 2 0 0 0-1.43 1.43l-1.58 6.13a.5.5 0 0 1-.95.06z"/>',
    highlighter: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
    scribble: '<path d="M3 16c2-5 4.2-8 6-8 2.6 0-.4 9 2.6 9 2.6 0 3.4-8 6.2-8 1.6 0 2.2 1.6 2.2 3.5"/>',
    pen: '<path d="M12 20h8"/><path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7.7 18.3 3.5 19.5l1.2-4.2z"/>',
    eraser: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
    redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13"/>',
    "collapse-all": '<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>',
    "expand-all": '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  };
  export type PdfIconName = keyof typeof ICONS;
</script>

<script lang="ts">
  let { name }: { name: PdfIconName } = $props();
</script>

<!-- One size, the host's if it sets one (`--icon-size`). -->
<svg class="icon" data-icon={name} viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">{@html ICONS[name]}</svg>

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
