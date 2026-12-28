<script module lang="ts">
  import type { LogoSvg } from "./fileLogos";

  let extraLogos = $state.raw<Record<string, LogoSvg> | null>(null);
  let loadingExtra = false;

  function ensureExtraLogos() {
    if (extraLogos || loadingExtra) return;
    loadingExtra = true;
    void import("./fileLogoSvgs").then(
      (m) => {
        extraLogos = m.EXTRA_LOGOS;
      },
      () => {
        loadingExtra = false;
      },
    );
  }
</script>

<script lang="ts">
  // A file tree row's icon: the one picked for it (right-click → Change icon),
  // else the format's logo or a line icon.
  import Icon, { type IconName } from "./Icon.svelte";
  import { CORE_LOGOS } from "./fileLogos";
  import type { FileIcon } from "../icons/fileIcons";

  let { icon, custom = null }: { icon: FileIcon; custom?: IconName | null } = $props();

  const logo = $derived.by((): LogoSvg | null => {
    if (custom || !("logo" in icon)) return null;
    if (icon.logo in CORE_LOGOS) return CORE_LOGOS[icon.logo as keyof typeof CORE_LOGOS];
    if (!extraLogos) {
      ensureExtraLogos();
      return null;
    }
    return extraLogos[icon.logo] ?? null;
  });
</script>

{#if custom}
  <Icon name={custom} />
{:else if logo}
  <!-- The line icons' size (Icon.svelte). -->
  <svg class="logo" data-icon={"logo" in icon ? icon.logo : ""} viewBox={logo.viewBox} width="16" height="16" aria-hidden="true">{@html logo.body}</svg>
{:else if "logo" in icon}
  <Icon name="file" />
{:else}
  <Icon name={icon.icon} />
{/if}

<style>
  .logo {
    display: block;
    width: var(--icon-size, 16px);
    height: var(--icon-size, 16px);
    flex-shrink: 0;
  }
</style>
