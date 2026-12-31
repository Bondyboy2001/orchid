import { MAC } from "../platform";

// The fonts "Change interface font", "Change text font" and "Change code
// font" offer, in the order shown. All but System, SF Mono, Avenir Next, New
// York, Charter and Anthropic's are bundled (`bundledFonts.ts`), so they work offline.

// `mono` is each one's monospaced partner, which the terminal takes (it
// needs every letter the same width).
const JETBRAINS_MONO = { id: "jetbrains-mono", name: "JetBrains Mono", stack: '"JetBrains Mono Variable", "JetBrains Mono", monospace' } as const;

const COURIER_PRIME = { id: "courier-prime", name: "Courier Prime", stack: '"Courier Prime", "Courier New", monospace' } as const;

// Only macOS has it; elsewhere, the system's sans.
const AVENIR_NEXT = { id: "avenir-next", name: "Avenir Next", stack: '"Avenir Next", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif' } as const;

export const FONTS = [
  { id: "system", name: "System", stack: '-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif', mono: 'ui-monospace, Menlo, monospace' },
  { ...AVENIR_NEXT, mono: 'ui-monospace, Menlo, monospace' },
  { id: "atkinson", name: "Atkinson Hyperlegible", stack: '"Atkinson Hyperlegible Next Variable", "Atkinson Hyperlegible Next", sans-serif', mono: '"Atkinson Hyperlegible Mono Variable", ui-monospace, monospace' },
  { id: "computer-modern", name: "Computer Modern", stack: '"CMU Serif", "Latin Modern Roman", serif', mono: '"CMU Typewriter Text", "Latin Modern Mono", ui-monospace, monospace' },
  { id: "source-serif", name: "Source Serif", stack: '"Source Serif 4 Variable", "Source Serif 4", serif', mono: '"Source Code Pro Variable", ui-monospace, monospace' },
  { id: "literata", name: "Literata", stack: '"Literata Variable", Literata, serif', mono: '"IBM Plex Mono", ui-monospace, monospace' },
  // Apple's book faces; elsewhere, Source Serif where it is installed.
  { id: "new-york", name: "New York", stack: 'ui-serif, "New York", "Source Serif 4", serif', mono: 'ui-monospace, Menlo, monospace' },
  { id: "charter", name: "Charter", stack: 'Charter, "Source Serif 4", serif', mono: 'ui-monospace, Menlo, monospace' },
  { ...COURIER_PRIME, mono: COURIER_PRIME.stack },
  { id: "quattro", name: "iA Writer Quattro", stack: '"iA Writer Quattro", sans-serif', mono: '"iA Writer Mono", ui-monospace, monospace' },
  // Claude's own faces, read from the installed Claude app (`app.css`); without
  // it, the system's sans and Source Serif.
  { id: "anthropic-sans", name: "Anthropic Sans", stack: '"Anthropic Sans", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif', mono: 'ui-monospace, Menlo, monospace' },
  { id: "anthropic-serif", name: "Anthropic Serif", stack: '"Anthropic Serif", "Source Serif 4 Variable", Georgia, serif', mono: 'ui-monospace, Menlo, monospace' },
  // Adwaita Sans, GNOME's own cut of Inter, stands in while it loads.
  { id: "inter", name: "Inter", stack: '"Inter Variable", Inter, "Adwaita Sans", sans-serif', mono: JETBRAINS_MONO.stack },
  { ...JETBRAINS_MONO, mono: JETBRAINS_MONO.stack },
] as const;

/** Code blocks, inline code and every other monospaced text. */
export const CODE_FONTS = [
  { id: "system", name: "System", stack: 'Menlo, "SF Mono", ui-monospace, monospace' },
  JETBRAINS_MONO,
  { id: "fira-code", name: "Fira Code", stack: '"Fira Code Variable", "Fira Code", monospace' },
  { id: "source-code-pro", name: "Source Code Pro", stack: '"Source Code Pro Variable", "Source Code Pro", monospace' },
  { id: "ibm-plex-mono", name: "IBM Plex Mono", stack: '"IBM Plex Mono", monospace' },
  { id: "ia-writer-mono", name: "iA Writer Mono", stack: '"iA Writer Mono", monospace' },
  { id: "sf-mono", name: "SF Mono", stack: 'ui-monospace, "SF Mono", Menlo, monospace' },
  COURIER_PRIME,
  { id: "cmu-typewriter", name: "Computer Modern Typewriter", stack: '"CMU Typewriter Text", "Latin Modern Mono", monospace' },
] as const;

export type FontId = (typeof FONTS)[number]["id"] | (typeof CODE_FONTS)[number]["id"];

/** Which font: the app's own (sidebar, tabs, menus, dialogs), notes', or code's. */
export type FontKind = "interface" | "file" | "code";

export const FONT_KINDS: Record<FontKind, { name: string; cssVar: string }> = {
  interface: { name: "Interface font", cssVar: "--font-ui" },
  file: { name: "Text font", cssVar: "--font-text" },
  code: { name: "Code font", cssVar: "--font-mono" },
};

export const FONT_KIND_LIST = Object.keys(FONT_KINDS) as FontKind[];

/** A stack's first family when it is a named face the page loads (quoted),
 *  not a system one: the face worth fetching ahead of the text using it. */
export const loadedFamily = (stack: string) => {
  const first = stack.split(",")[0].trim();
  return first.startsWith('"') ? first : null;
};

/** Linux has neither Avenir Next nor Menlo, and what stands in for them has no
 *  medium weight, so text came out thin: there, bundled fonts that have one. */
export const defaultFonts = (mac: boolean): Record<FontKind, FontId> =>
  mac ? { interface: "avenir-next", file: "avenir-next", code: "system" } : { interface: "inter", file: "inter", code: "jetbrains-mono" };
export const DEFAULT_FONTS = defaultFonts(MAC);

/** In pixels. */
export const FONT_SIZES: Record<FontKind, { min: number; max: number; default: number }> = {
  interface: { min: 11, max: 24, default: 13 },
  file: { min: 10, max: 30, default: 16 },
  code: { min: 10, max: 30, default: 14 },
};

export const isFontSize = (kind: FontKind, size: unknown): size is number =>
  typeof size === "number" && Number.isInteger(size) && size >= FONT_SIZES[kind].min && size <= FONT_SIZES[kind].max;

/** Code's size beside text at `file` px: in step, within code's range. */
export const codeSizeFor = (file: number) => {
  const { min, max, default: code } = FONT_SIZES.code;
  return Math.min(max, Math.max(min, Math.round((file * code) / FONT_SIZES.file.default)));
};

export const fontsFor = (kind: FontKind): readonly { id: FontId; name: string; stack: string }[] =>
  kind === "code" ? CODE_FONTS : FONTS;

export const isFontId = (kind: FontKind, id: unknown): id is FontId => fontsFor(kind).some((f) => f.id === id);

export const fontStack = (kind: FontKind, id: FontId) => {
  const fonts = fontsFor(kind);
  return (fonts.find((f) => f.id === id) ?? fonts[0]).stack;
};

/** The interface font `id`'s monospaced partner (the terminal's font). */
export const monoFor = (id: FontId) => (FONTS.find((f) => f.id === id) ?? FONTS[0]).mono;
