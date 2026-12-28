// The themes "Change theme" offers, in the order shown. A theme is a palette
// in app.css (`html[data-theme="…"]`; File colours is the bare `:root`). Each
// keeps its own font and size picks, so switching back finds them as left.
import type { FontKind } from "./fonts/fonts";

export type ThemeId = "hues" | "hues-dark" | "obsidian" | "neovim";

interface Theme {
  id: ThemeId;
  name: string;
  /** Initial window background RGB before CSS styles render. */
  bgRgb: [number, number, number];
  /** Drawn light on dark: app.css's `html[data-dark]` defaults apply. */
  dark: boolean;
}

export const THEMES: readonly Theme[] = [
  { id: "hues", name: "File colours", bgRgb: [255, 255, 255], dark: false },
  { id: "hues-dark", name: "File colours dark", bgRgb: [29, 32, 39], dark: true },
  { id: "obsidian", name: "Obsidian", bgRgb: [30, 30, 30], dark: true },
  { id: "neovim", name: "Neovim", bgRgb: [44, 48, 60], dark: true },
];

export const DEFAULT_THEME: ThemeId = "hues";

export const isThemeId = (id: unknown): id is ThemeId => THEMES.some((t) => t.id === id);

export const isDark = (id: ThemeId) => themeFor(id).dark;

/** The themes shown while macOS is light and while it's dark, with "Match system" on. */
export type SystemThemes = Record<"light" | "dark", ThemeId>;
export const DEFAULT_SYSTEM_THEMES: SystemThemes = { light: DEFAULT_THEME, dark: "hues-dark" };

export const themeFor = (id: ThemeId): Theme => THEMES.find((t) => t.id === id) ?? THEMES[0];

/** Where a theme's picks are kept. */
export const fontKey = (theme: ThemeId, kind: FontKind) =>
  `orchid:${theme}:${kind === "interface" ? "interface-font" : kind === "file" ? "font" : "code-font"}`;
export const sizeKey = (theme: ThemeId, kind: FontKind) =>
  `orchid:${theme}:${kind === "interface" ? "interface-size" : kind === "file" ? "text-size" : "code-size"}`;
