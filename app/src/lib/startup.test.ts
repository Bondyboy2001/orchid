import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { savedStartupTabs, saveStartupTabs, saveStartupTheme, startupTabs } from "./startup";

const pane = (tabs: string[], active: number, modes?: ("edit" | "read" | "raw")[]) => ({ tabs, active, modes });
const workspace = (activePane: number, ...panes: ReturnType<typeof pane>[]) => ({ activePane, panes }) as unknown as Parameters<typeof startupTabs>[0];

test("the tabs showing are what a launch shows first, each file once", () => {
  const tabs = startupTabs(workspace(1, pane(["a.md", "data.csv"], 1, ["edit", "raw"]), pane(["b.pdf"], 0), pane(["b.pdf"], 0), pane(["\0terminal"], 0), pane([], 0)));
  expect(tabs).toEqual([
    { path: "data.csv", viewer: "editor", text: true, focused: false },
    { path: "b.pdf", viewer: "pdf", text: false, focused: true },
  ]);
  saveStartupTabs(localStorage, "/v", tabs);
  expect(savedStartupTabs(localStorage)).toEqual(tabs);
  localStorage.setItem("orchid:startup-tabs", "{broken");
  expect(savedStartupTabs(localStorage)).toEqual([]);
});

describe("prepaint.js", () => {
  const run = () => new Function(readFileSync("public/prepaint.js", "utf8"))();
  const root = document.documentElement;
  const page = window as unknown as Record<string, unknown> & { __orchidPrefetch?: { root: string; vault: Promise<unknown>; notes: object; outputs: object } };
  const invoke = vi.fn<(command: string, args: object) => Promise<unknown>>();
  let systemDark = false;

  beforeEach(() => {
    localStorage.clear();
    invoke.mockReset().mockImplementation(async (command) => (command === "current_vault" ? { root: "/v" } : null));
    page.__TAURI_INTERNALS__ = { invoke };
    vi.stubGlobal("matchMedia", () => ({ matches: systemDark }));
    saveStartupTabs(localStorage, "/v", startupTabs(workspace(0, pane(["a.notebook"], 0), pane(["b.pdf"], 0))));
    localStorage.setItem("orchid:startup-vars", JSON.stringify({ "--text-size": "19px" }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of ["__TAURI_INTERNALS__", "__ORCHID_WINDOW__", "__orchidPrefetch"]) delete page[key];
    delete root.dataset.theme;
    delete root.dataset.dark;
    root.removeAttribute("style");
  });

  test("the main window reads its tabs' files ahead, and paints with the last sizes", () => {
    run();
    expect(Object.keys(page.__orchidPrefetch!.notes)).toEqual(["a.notebook"]);
    expect(Object.keys(page.__orchidPrefetch!.outputs)).toEqual(["a.notebook"]);
    expect(root.style.getPropertyValue("--text-size")).toBe("19px");
  });

  test("another window reads none of the main window's", () => {
    page.__ORCHID_WINDOW__ = { number: 2, open: "c.md" };
    run();
    expect(page.__orchidPrefetch!.notes).toEqual({});
    expect(invoke.mock.calls.map(([command]) => command)).not.toContain("read_note");
    expect(root.style.getPropertyValue("--text-size")).toBe("");
  });

  test("files read for another vault than the one opened are dropped", async () => {
    invoke.mockImplementation(async (command) => (command === "current_vault" ? { root: "/other" } : null));
    run();
    await page.__orchidPrefetch!.vault;
    await Promise.resolve();
    expect(page.__orchidPrefetch).toMatchObject({ root: "/other", notes: {}, outputs: {} });
  });

  test("the theme painted is the one last shown, or the one for how macOS looks now", () => {
    const system = { light: "hues", dark: "neovim" } as const;
    saveStartupTheme(localStorage, "hues", false, system);
    run();
    expect([root.dataset.theme, root.dataset.dark]).toEqual(["hues", undefined]);
    systemDark = true;
    saveStartupTheme(localStorage, "hues", true, system);
    run();
    expect([root.dataset.theme, root.dataset.dark]).toEqual(["neovim", ""]);
  });
});
