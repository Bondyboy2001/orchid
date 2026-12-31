// A code block's language as its files' icon, for the editor's own (not
// Svelte) controls. Most logos load when first used.
import { extensionFor } from "../notebook/blockLanguages";
import { CORE_LOGOS, type LogoSvg } from "../ui/fileLogos";
import { fileIcon, loadExtraFileLogos } from "./fileIcons";
import { ICONS } from "./icons";

let extra: Record<string, LogoSvg> | null = null;
let loading: Promise<unknown> | null = null;
const loadLogos = () =>
  (loading ??= Promise.all([loadExtraFileLogos(), import("../ui/fileLogoSvgs").then((m) => (extra = m.EXTRA_LOGOS))]).catch(() => (loading = null)));

const svg = (viewBox: string, body: string, line: boolean) =>
  `<svg class="${line ? "icon" : "logo"}" viewBox="${viewBox}" width="16" height="16" aria-hidden="true">${body}</svg>`;

/** Draw the icon of a fence's `language` in `host`: at once if its logo is
 *  here, else when it is (nothing until then, rather than another icon). */
export function drawLanguageIcon(host: HTMLElement, language: string) {
  const icon = fileIcon(`file.${extensionFor(language)}`, "attachment", false);
  const logo = "logo" in icon ? ((CORE_LOGOS as Record<string, LogoSvg>)[icon.logo] ?? extra?.[icon.logo]) : undefined;
  if (logo) host.innerHTML = svg(logo.viewBox, logo.body, false);
  else if (extra) host.innerHTML = svg("0 0 24 24", ICONS.file, true);
  else void loadLogos().then(() => extra && drawLanguageIcon(host, language));
}
