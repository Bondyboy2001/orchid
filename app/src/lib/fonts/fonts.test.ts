import { describe, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Orchid } from "../app.svelte";
import { CODE_FONTS, DEFAULT_FONTS, defaultFonts, FONTS, fontStack } from "./fonts";
import { loadBundledFont, loadBundledMonoFor } from "./bundledFonts";
import { memoryStorage } from "../test-utils";
import { THEMES } from "../themes";

describe("fonts", () => {
  test("a text font's stack leads with it and ends in a generic family", () => {
    expect(fontStack("file", "computer-modern")).toMatch(/^"CMU Serif",/);
    // So a missing face still reads.
    for (const font of FONTS) expect(font.stack).toMatch(/(serif|sans-serif|monospace)$/);
  });

  test("code fonts are monospaced", () => {
    for (const font of CODE_FONTS) expect(font.stack).toMatch(/monospace$/);
    expect(fontStack("code", "jetbrains-mono")).toMatch(/^"JetBrains Mono Variable",/);
    // A text font's id is not a code font: fall back to the system one.
    expect(fontStack("code", "literata")).toBe(CODE_FONTS[0].stack);
  });

  test("the interface, markdown and code fonts are separate; each comes back for every vault", async () => {
    const storage = memoryStorage();
    const app = new Orchid(new MockBackend({ "a.md": "" }), { storage });
    expect(app.fonts).toEqual(DEFAULT_FONTS);
    app.setFont("file", "computer-modern");
    app.setFont("interface", "atkinson");
    app.setFont("code", "fira-code");
    expect(app.fonts).toEqual({ interface: "atkinson", file: "computer-modern", code: "fira-code" });
    expect(storage.getItem("orchid:obsidian:font")).toBe("computer-modern");
    expect(storage.getItem("orchid:obsidian:interface-font")).toBe("atkinson");
    expect(storage.getItem("orchid:obsidian:code-font")).toBe("fira-code");
    expect(new Orchid(new MockBackend({}), { storage }).fonts).toEqual({ interface: "atkinson", file: "computer-modern", code: "fira-code" });
  });

  test("the defaults are Avenir Next and the system code font on a Mac, Inter and JetBrains Mono elsewhere", () => {
    expect(defaultFonts(true)).toEqual({ interface: "avenir-next", file: "avenir-next", code: "system" });
    expect(defaultFonts(false)).toEqual({ interface: "inter", file: "inter", code: "jetbrains-mono" });
  });

  test("a damaged value falls back to the default", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:obsidian:font", "comic-sans");
    storage.setItem("orchid:obsidian:interface-font", "papyrus");
    storage.setItem("orchid:obsidian:code-font", "literata");
    expect(new Orchid(new MockBackend({}), { storage }).fonts).toEqual(DEFAULT_FONTS);
  });

  test("a command per font opens its picker", async () => {
    const app = new Orchid(new MockBackend({}), { storage: memoryStorage() });
    const titles = app.commands().map((c) => c.title);
    expect(titles).toContain("Change interface font");
    expect(titles).toContain("Change text font");
    expect(titles).toContain("Change code font");
    await app.runCommand("change-file-font");
    expect(app.ui.overlay?.kind).toBe("file-font");
    await app.runCommand("change-interface-font");
    expect(app.ui.overlay?.kind).toBe("interface-font");
    await app.runCommand("change-code-font");
    expect(app.ui.overlay?.kind).toBe("code-font");
  });

  test("one command opens the size sliders", async () => {
    const app = new Orchid(new MockBackend({}), { storage: memoryStorage() });
    const titles = app.commands().map((c) => c.title).filter((t) => /font size/i.test(t));
    expect(titles).toEqual(["Change font size"]);
    await app.runCommand("change-font-size");
    expect(app.ui.overlay?.kind).toBe("font-sizes");
  });

  test("interface size is remembered independently while code follows text", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:text-size", "16");
    storage.setItem("orchid:interface-size", "99");
    const app = new Orchid(new MockBackend({}), { storage });
    expect(app.fontSizes).toEqual({ interface: 13, file: 16, code: 14 });
    app.setInterfaceFontSize(20);
    app.setInterfaceFontSize(25);
    app.setFontSize(24);
    expect(app.fontSizes).toEqual({ interface: 20, file: 24, code: 21 });
    expect(storage.getItem("orchid:text-size")).toBe("24");
    expect(new Orchid(new MockBackend({}), { storage }).fontSizes).toEqual({ interface: 20, file: 24, code: 21 });
    app.setFontSize(99);
    expect(app.fontSizes.file).toBe(24);
  });

  test("no theme changes the sizes", () => {
    const app = new Orchid(new MockBackend({}), { storage: memoryStorage() });
    for (const { id } of THEMES) {
      app.setTheme(id);
      expect(app.fontSizes, id).toEqual({ interface: 13, file: 16, code: 14 });
    }
    app.setFontSize(20);
    app.setInterfaceFontSize(15);
    for (const { id } of THEMES) {
      app.setTheme(id);
      expect(app.fontSizes, id).toEqual({ interface: 15, file: 20, code: 18 });
    }
  });

  test("a size picked when each theme had its own carries over to them all", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:theme", "latex");
    storage.setItem("orchid:obsidian:text-size", "17");
    storage.setItem("orchid:latex:text-size", "21");
    storage.setItem("orchid:obsidian:interface-size", "14");
    new Orchid(new MockBackend({}), { storage }).setTheme("obsidian");
    expect(new Orchid(new MockBackend({}), { storage }).fontSizes).toEqual({ interface: 14, file: 21, code: 18 });
  });

  test("each theme keeps its own font picks", () => {
    const app = new Orchid(new MockBackend({}), { storage: memoryStorage() });
    app.setTheme("neovim");
    app.setFont("file", "literata");
    app.setTheme("obsidian");
    expect(app.fonts.file).toBe("avenir-next");
    app.setTheme("neovim");
    expect(app.fonts.file).toBe("literata");
  });

  test("a theme opens in its own fonts, until others are picked for it", () => {
    const app = new Orchid(new MockBackend({}), { storage: memoryStorage() });
    app.setTheme("latex");
    expect(app.fonts).toEqual({ ...DEFAULT_FONTS, file: "computer-modern", code: "cmu-typewriter" });
    app.setFont("file", "source-serif");
    app.setTheme("obsidian");
    expect(app.fonts).toEqual(DEFAULT_FONTS);
    app.setTheme("latex");
    expect(app.fonts.file).toBe("source-serif");
  });

  test("bundled font loaders resolve cleanly for system, bundled and mono partner fonts", async () => {
    for (const { id } of [...FONTS, ...CODE_FONTS]) await expect(loadBundledFont(id)).resolves.toBeUndefined();
    await expect(loadBundledMonoFor("atkinson")).resolves.toBeUndefined();
    await expect(loadBundledMonoFor("system")).resolves.toBeUndefined();
  });
});
