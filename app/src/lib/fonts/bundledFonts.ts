// Bundled note, UI and code fonts (`fonts.ts`), loaded per family on demand
// so launch only fetches and parses the faces the active theme uses.
import type { FontId } from "./fonts";

type BundledKey =
  | "atkinson"
  | "atkinson-mono"
  | "anthropic-sans"
  | "anthropic-serif"
  | "computer-modern"
  | "source-serif"
  | "literata"
  | "courier-prime"
  | "quattro"
  | "inter"
  | "jetbrains-mono"
  | "fira-code"
  | "source-code-pro"
  | "ibm-plex-mono"
  | "ia-writer-mono"
  | "cmu-typewriter";

let anthropicFonts: Promise<unknown[]> | null = null;
const loadAnthropicFonts = () => (anthropicFonts ??= Promise.all([import("./anthropicFonts.css")]));

const LOADERS: Record<BundledKey, () => Promise<unknown[]>> = {
  atkinson: () => Promise.all([
    import("@fontsource-variable/atkinson-hyperlegible-next/wght.css"),
    import("@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css"),
  ]),
  "atkinson-mono": () => Promise.all([
    import("@fontsource-variable/atkinson-hyperlegible-mono/wght.css"),
  ]),
  "anthropic-sans": loadAnthropicFonts,
  "anthropic-serif": loadAnthropicFonts,
  "computer-modern": () => Promise.all([import("./computer-modern/cmu-serif.css")]),
  "source-serif": () => Promise.all([
    import("@fontsource-variable/source-serif-4/opsz.css"),
    import("@fontsource-variable/source-serif-4/opsz-italic.css"),
  ]),
  literata: () => Promise.all([
    import("@fontsource-variable/literata/opsz.css"),
    import("@fontsource-variable/literata/opsz-italic.css"),
  ]),
  "courier-prime": () => Promise.all([
    import("@fontsource/courier-prime/400.css"),
    import("@fontsource/courier-prime/400-italic.css"),
    import("@fontsource/courier-prime/700.css"),
    import("@fontsource/courier-prime/700-italic.css"),
  ]),
  quattro: () => Promise.all([
    import("@fontsource/ia-writer-quattro/400.css"),
    import("@fontsource/ia-writer-quattro/400-italic.css"),
    import("@fontsource/ia-writer-quattro/700.css"),
    import("@fontsource/ia-writer-quattro/700-italic.css"),
  ]),
  inter: () => Promise.all([
    import("@fontsource-variable/inter/opsz.css"),
    import("@fontsource-variable/inter/opsz-italic.css"),
  ]),
  "jetbrains-mono": () => Promise.all([
    import("@fontsource-variable/jetbrains-mono/wght.css"),
    import("@fontsource-variable/jetbrains-mono/wght-italic.css"),
  ]),
  "fira-code": () => Promise.all([import("@fontsource-variable/fira-code/wght.css")]),
  "source-code-pro": () => Promise.all([
    import("@fontsource-variable/source-code-pro/wght.css"),
    import("@fontsource-variable/source-code-pro/wght-italic.css"),
  ]),
  "ibm-plex-mono": () => Promise.all([
    import("@fontsource/ibm-plex-mono/400.css"),
    import("@fontsource/ibm-plex-mono/400-italic.css"),
    import("@fontsource/ibm-plex-mono/700.css"),
  ]),
  "ia-writer-mono": () => Promise.all([
    import("@fontsource/ia-writer-mono/400.css"),
    import("@fontsource/ia-writer-mono/400-italic.css"),
    import("@fontsource/ia-writer-mono/700.css"),
  ]),
  "cmu-typewriter": () => Promise.all([import("./computer-modern/cmu-typewriter-text.css")]),
};

const MONO_PARTNERS: Partial<Record<FontId, BundledKey>> = {
  atkinson: "atkinson-mono",
  "computer-modern": "cmu-typewriter",
  "source-serif": "source-code-pro",
  literata: "ibm-plex-mono",
  quattro: "ia-writer-mono",
  inter: "jetbrains-mono",
};

const loaded = new Map<BundledKey, Promise<void>>();

function loadKey(key: BundledKey): Promise<void> {
  let pending = loaded.get(key);
  if (!pending) {
    pending = LOADERS[key]().then(() => {});
    loaded.set(key, pending);
  }
  return pending;
}

/** Load the bundled stylesheet(s) for `id`, if it is a bundled font. */
export function loadBundledFont(id: FontId): Promise<void> {
  return id in LOADERS ? loadKey(id as BundledKey) : Promise.resolve();
}

/** Load the bundled monospaced partner stylesheet(s) for interface font `id`. */
export function loadBundledMonoFor(id: FontId): Promise<void> {
  const partner = MONO_PARTNERS[id];
  return partner ? loadKey(partner) : Promise.resolve();
}
