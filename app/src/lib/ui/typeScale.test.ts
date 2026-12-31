// The interface's text comes in one set of sizes (`--type-…`, app.css), so
// pages can't drift a half pixel apart from each other.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const SRC = join(import.meta.dirname, "../..");
/** Sizes of a page's own: the app's name, Settings' titles, the slider's big A. */
const OWN = ["VaultPicker.svelte: 32px", "Settings.svelte: 22px", "FontSizeSlider.svelte: 17px"];

test("components take their text sizes from the shared scale", () => {
  const found: string[] = [];
  for (const path of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!path.endsWith(".svelte")) continue;
    const css = readFileSync(join(SRC, path), "utf8").split("<style>")[1] ?? "";
    for (const [, value] of css.matchAll(/\bfont(?:-size)?:([^;}]*)/g)) {
      // The notes' own text, sized by Text size and Code size.
      if (/--(text|code)-(size|scale)/.test(value!)) continue;
      const px = value!.match(/[\d.]+px/);
      if (px) found.push(`${path.split("/").at(-1)}: ${px[0]}`);
    }
  }
  expect(found.filter((f) => !OWN.includes(f))).toEqual([]);
});
