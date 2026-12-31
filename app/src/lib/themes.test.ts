// Every theme is a whole palette in app.css, and one that can be read.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { isFontId } from "./fonts/fonts";
import { THEMES } from "./themes";

const css = readFileSync("src/app.css", "utf8");

/** The hex colours `id`'s own block sets (Obsidian's is `:root`). */
function palette(id: string) {
  const blocks = id === "obsidian" ? css.matchAll(/^:root \{([^}]*)\}/gm) : css.matchAll(new RegExp(`^html\\[data-theme="${id}"\\] \\{([^}]*)\\}`, "gm"));
  return Object.fromEntries([...blocks].flatMap(([, body]) => [...body.matchAll(/--([\w-]+): (#[\da-f]{6});/g)].map((m) => [m[1], m[2]])));
}
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex: string) => {
  const [r, g, b] = rgb(hex).map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const HUES = ["note", "notebook", "language", "pdf", "data", "code", "copilot"].map((h) => `hue-${h}`);

for (const { id, bgRgb, fonts = {} } of THEMES) {
  test(`${id}: its colours are all set, read on its page, and agree with the window's`, () => {
    const p = palette(id);
    // The window is painted `bgRgb` before app.css is there.
    expect(rgb(p.bg)).toEqual(bgRgb);
    expect(contrast(p.fg, p.bg)).toBeGreaterThan(9);
    for (const name of ["fg-muted", "fg-faint", "md-bold", "md-italic", "icon-yellow", ...HUES]) {
      for (const under of ["bg", "bg-alt"]) expect(contrast(p[name], p[under]), `${name} on ${under}`).toBeGreaterThan(4.5);
    }
    expect(new Set(HUES.map((h) => p[h])).size).toBe(HUES.length);
    for (const [kind, font] of Object.entries(fonts)) expect(isFontId(kind as keyof typeof fonts, font), `${kind}: ${font}`).toBe(true);
  });
}
