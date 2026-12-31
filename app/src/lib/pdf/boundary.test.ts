// @vitest-environment node
// Checks on the PDF module: its theme CSS tokens, and the patches to the pinned
// pdfjs-dist.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { pdfjsPatches } from "./vite";

// The test runs in a browser-like environment: its own folder from the cwd.
const appRoot = process.cwd();
const here = join(appRoot, "src/lib/pdf");
const files = readdirSync(here).filter((f) => /\.(ts|svelte)$/.test(f));
const svelteFiles = files.filter((f) => f.endsWith(".svelte"));

describe("the PDF module", () => {
  test("uses only declared theme CSS tokens, local variables, or pdf.js viewer variables", () => {
    const appCss = readFileSync(join(appRoot, "src/app.css"), "utf8");
    const themeVars = new Set([...appCss.matchAll(/--([a-zA-Z0-9_-]+)\s*:/g)].map((m) => `--${m[1]}`));
    const pdfjsVars = new Set(["--outline-width", "--outline-around-width"]);
    const localVars = new Set<string>();
    const usedVars = new Set<string>();

    for (const file of svelteFiles) {
      const text = readFileSync(join(here, file), "utf8");
      for (const m of text.matchAll(/(?:^|[\s;{:.,])(--[a-zA-Z0-9_-]+)\s*[:=]/gm)) localVars.add(m[1]);
      for (const m of text.matchAll(/style:(--[a-zA-Z0-9_-]+)\s*=/g)) localVars.add(m[1]);
      for (const m of text.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) usedVars.add(m[1]);
    }

    const unknown = [...usedVars].filter((v) => !themeVars.has(v) && !localVars.has(v) && !pdfjsVars.has(v));
    expect(unknown).toEqual([]);
  });

  test("pins pdfjs-dist exactly, and the Vite patches apply to it cleanly", () => {
    const pkg = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8"));
    const pdfjsVersion = pkg.dependencies?.["pdfjs-dist"];
    expect(pdfjsVersion).toMatch(/^\d+\.\d+\.\d+$/);

    const plugin = pdfjsPatches();
    const transform = typeof plugin.transform === "function" ? plugin.transform : plugin.transform?.handler;
    expect(transform).toBeTypeOf("function");

    const nm = join(appRoot, "node_modules/pdfjs-dist");
    for (const rel of ["web/pdf_viewer.css", "web/pdf_viewer.mjs", "build/pdf.mjs"]) {
      const full = join(nm, rel);
      const code = readFileSync(full, "utf8");
      const out = (transform as (this: unknown, code: string, id: string) => unknown).call({}, code, full);
      expect(typeof out === "string" || (out && typeof out === "object")).toBe(true);
    }
  });

  test("the faster autolinker preserves PDF.js matches, offsets and email domains", () => {
    const file = join(appRoot, "node_modules/pdfjs-dist/web/pdf_viewer.mjs");
    const source = readFileSync(file, "utf8");
    const { transform } = pdfjsPatches();
    const patch = typeof transform === "function" ? transform : transform?.handler;
    const patched = (patch as (code: string, id: string) => string)(source, file);
    const matches = (code: string, text: string) => {
      const [, pattern, flags] = code.match(/this\.#regex \?\?= \/(.+)\/([a-z]+);/)!;
      return Array.from(text.matchAll(new RegExp(pattern, flags)), (m) => [m.index, ...m]);
    };
    for (const text of [
      "See (https://example.org/a?q=2&x=1), www.example.org/path/ or http://[::1]/a.",
      "jane+tag@my-site.example mailto:δοκιμή@παράδειγμα.ελ 年@例子.中国",
      "📄 https://例子.中国/📚。 <a@b> a@no_dot.example (abc@foo.bar).",
      "user@" + "a".repeat(63) + ".com user@" + "b".repeat(64) + ".com",
    ]) {
      const expected = matches(source, text);
      expect(expected.length).toBeGreaterThan(0);
      expect(matches(patched, text)).toEqual(expected);
    }
  });
});
