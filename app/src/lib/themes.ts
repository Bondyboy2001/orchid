// The themes "Change theme" offers, in the order shown. A theme is a palette
// in app.css (`html[data-theme="…"]`; Obsidian is the bare `:root`). Each
// keeps its own font picks, so switching back finds them as left. Sizes are
// the same in every theme.
import type { FontId, FontKind } from "./fonts/fonts";
import { MAC } from "./platform";

export type ThemeId =
  | "obsidian" | "neovim"
  | "nocturne" | "pine" | "graphite" | "dusk" | "cursor" | "notion" | "github" | "latex" | "typewriter";

interface Theme {
  id: ThemeId;
  name: string;
  /** Initial window background RGB before CSS styles render. */
  bgRgb: [number, number, number];
  /** Its own fonts, where not the app's defaults. */
  fonts?: Partial<Record<FontKind, FontId>>;
}

/** The system's sans, for looks that use it; Linux's comes out thin. */
const SANS: FontId = MAC ? "system" : "inter";

export const THEMES: readonly Theme[] = [
  { id: "obsidian", name: "Obsidian", bgRgb: [30, 30, 30] },
  { id: "neovim", name: "Neovim", bgRgb: [44, 48, 60] },
  { id: "nocturne", name: "Nocturne", bgRgb: [23, 28, 38], fonts: { file: "source-serif" } },
  { id: "pine", name: "Pine", bgRgb: [24, 33, 30], fonts: { file: MAC ? "new-york" : "source-serif" } },
  { id: "graphite", name: "Graphite", bgRgb: [28, 29, 31], fonts: { file: "atkinson" } },
  { id: "dusk", name: "Dusk", bgRgb: [33, 28, 40], fonts: { file: MAC ? "charter" : "source-serif" } },
  { id: "cursor", name: "Cursor", bgRgb: [24, 24, 24], fonts: { interface: "inter", file: "inter", code: "jetbrains-mono" } },
  { id: "notion", name: "Notion", bgRgb: [25, 25, 25], fonts: { interface: SANS, file: SANS } },
  { id: "github", name: "GitHub", bgRgb: [13, 17, 23], fonts: { interface: SANS, file: SANS } },
  { id: "latex", name: "LaTeX", bgRgb: [20, 20, 20], fonts: { file: "computer-modern", code: "cmu-typewriter" } },
  { id: "typewriter", name: "Typewriter", bgRgb: [29, 30, 29], fonts: { file: "courier-prime", code: "courier-prime" } },
];

export const DEFAULT_THEME: ThemeId = "obsidian";

export const isThemeId = (id: unknown): id is ThemeId => THEMES.some((t) => t.id === id);

export const themeFor = (id: ThemeId): Theme => THEMES.find((t) => t.id === id) ?? THEMES[0];

/** Where a theme's font picks are kept. */
export const fontKey = (theme: ThemeId, kind: FontKind) =>
  `orchid:${theme}:${kind === "interface" ? "interface-font" : kind === "file" ? "font" : "code-font"}`;
/** Where the sizes are kept; code's follows the text's. */
export const SIZE_KEYS = { interface: "orchid:interface-size", file: "orchid:text-size" } as const;
/** Where each theme kept a size of its own before they shared one, `current`'s first. */
export const oldSizeKeys = (current: ThemeId, kind: keyof typeof SIZE_KEYS) =>
  [current, ...THEMES.map((t) => t.id)].map((id) => SIZE_KEYS[kind].replace("orchid:", `orchid:${id}:`));
