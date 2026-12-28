import { describe, expect, test } from "vitest";
import type { MockBackend } from "./ipc/mock";
import { memoryStorage, openApp } from "./test-utils";
import { DEFAULT_SETTINGS } from "./state/settings.svelte";

// Thursday 5 March 2026, 09:30.
const NOW = new Date(2026, 2, 5, 9, 30);

const started = (files: Record<string, string>, storage = memoryStorage()) => openApp(files, { storage, now: () => NOW });
const text = async (backend: MockBackend, path: string) => (await backend.readNote(path)).text;

describe("daily notes", () => {
  test("today is created with a checklist, then reopened rather than recreated", async () => {
    const { backend, app } = await started({ "Ideas.md": "" });
    await app.openToday();
    expect(app.workspace.activePath).toBe("daily notes/2026-03-05.md");
    expect(await text(backend, "daily notes/2026-03-05.md")).toBe("- [ ] \n- [ ] \n- [ ] \n");
    const writes = backend.writes;
    app.open("Ideas.md");
    await app.runCommand("daily-today");
    expect(app.workspace.activePath).toBe("daily notes/2026-03-05.md");
    expect(backend.writes).toBe(writes);
  });

  test("the vault root works too", async () => {
    const { app } = await started({});
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "" });
    await app.openToday();
    expect(app.workspace.activePath).toBe("2026-03-05.md");
  });

  test("nested formats create their folders", async () => {
    const { app } = await started({});
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "Journal", dailyFormat: "YYYY/MM/YYYY-MM-DD" });
    await app.openToday();
    expect(app.workspace.activePath).toBe("Journal/2026/03/2026-03-05.md");
    expect(app.vault.kind("Journal/2026/03")).toBe("folder");
  });

  test("a note created elsewhere meanwhile is opened, not overwritten", async () => {
    const { backend, app } = await started({});
    backend.quietWrite("daily notes/2026-03-05.md", "already here");
    await app.openToday();
    expect(app.workspace.activePath).toBe("daily notes/2026-03-05.md");
    expect(await text(backend, "daily notes/2026-03-05.md")).toBe("already here");
    expect(app.ui.notice).toBeNull();
  });

  test("it opens in a new tab when asked", async () => {
    const { app } = await started({ "Ideas.md": "" });
    app.open("Ideas.md");
    await app.openToday(true);
    expect(app.workspace.activePath).toBe("daily notes/2026-03-05.md");
    expect(app.workspace.panes[0].tabs.map((t) => t.path)).toEqual(["Ideas.md", "daily notes/2026-03-05.md"]);
  });

  test("the daily notes folder is found as the vault spells it, nested or not", async () => {
    const { app } = await started({ "Journal/Daily/2026-03-01.md": "", "Journal/plan.md": "", "Other/x.md": "" });
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "journal/daily" });
    expect(app.todayPath()).toBe("Journal/Daily/2026-03-05.md");
  });

  test("Open web viewer command opens the link popup", async () => {
    const { app } = await started({ "a.md": "" });
    expect(app.commands().map((c) => c.id)).toContain("open-web-viewer");
    await app.runCommand("open-web-viewer");
    expect(app.ui.overlay?.kind).toBe("open-web-viewer");
  });

  test("openWeb creates a virtual Web Viewer tab without creating vault files", async () => {
    const { app } = await started({ "a.md": "" });
    const tab = app.openWeb("example.com/demo");
    expect(tab.startsWith("\0web/")).toBe(true);
    expect(app.workspace.activePath).toBe(tab);
    expect(app.webTab(tab)?.url).toBe("https://example.com/demo");
    expect(app.vault.has(tab)).toBe(false);
  });
});

describe("settings and notices", () => {
  test("settings are remembered per vault", async () => {
    const storage = memoryStorage();
    const { app } = await started({}, storage);
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "Daily/" });
    await app.openVault("/mock/Other");
    expect(app.settings.values).toEqual(DEFAULT_SETTINGS);
    await app.openVault("/mock/V");
    expect(app.settings.values.dailyFolder).toBe("Daily");
  });

  test("command errors become notices", async () => {
    const { backend, app } = await started({});
    backend.failWrites = true;
    expect(await app.runCommand("daily-today")).toBe(true);
    expect(app.ui.notice?.text).toMatch(/disk full/);
    const first = app.ui.notice!.seq;
    app.notify("again");
    expect(app.ui.notice).toEqual({ text: "again", seq: first + 1 });
  });

});

describe("files outside Orchid", () => {
  test("the open file can be shown in Finder", async () => {
    const { backend, app } = await started({ "books/prob.pdf": "", "Ideas.md": "" });
    await app.runCommand("reveal-in-finder");
    expect(app.ui.notice?.text).toMatch(/Open a file/);
    app.open("books/prob.pdf");
    await app.runCommand("reveal-in-finder");
    expect(backend.revealed).toEqual(["books/prob.pdf"]);
  });
});

describe("review fixes", () => {
  test("today finds an existing note whose name differs only in case", async () => {
    const { backend, app } = await started({ "Daily/2026-03-05.md": "mine" });
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "DAILY" });
    const writes = backend.writes;
    await app.openToday();
    expect(app.workspace.activePath).toBe("Daily/2026-03-05.md");
    expect(backend.writes).toBe(writes);
  });

  test("closing the vault forgets its settings and any notice", async () => {
    const { app } = await started({});
    app.saveSettings({ ...DEFAULT_SETTINGS, dailyFolder: "Daily" });
    app.notify("old news");
    await app.closeVault();
    expect(app.settings.values).toEqual(DEFAULT_SETTINGS);
    expect(app.ui.notice).toBeNull();
  });

});

