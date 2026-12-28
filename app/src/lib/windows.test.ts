import { describe, expect, test } from "vitest";
import { Orchid } from "./app.svelte";
import { openApp } from "./test-utils";

/** Type `text` into `path`'s open editor, unsaved. */
async function edit(app: Orchid, path: string, text: string) {
  const doc = app.docs.get(path);
  await doc.load();
  app.docs.attach(path, { getText: () => text, replace: () => {} });
  app.docs.changed(path);
}

describe("other windows", () => {
  test("open a file in a new window, saved first", async () => {
    const { backend, app } = await openApp({ "Ideas.md": "old" });
    app.open("Ideas.md");
    await edit(app, "Ideas.md", "new");
    await app.openInNewWindow("Ideas.md");
    expect(backend.windows).toEqual(["Ideas.md"]);
    expect((await backend.readNote("Ideas.md")).text).toBe("new");
  });

  test("a tab dragged out of the window opens its own, saved first, and closes here once let go", async () => {
    const { backend, app } = await openApp({ "Ideas.md": "old", "Plan.md": "" });
    app.open("Ideas.md");
    app.open("Plan.md", { newTab: true });
    await edit(app, "Ideas.md", "new");
    const tab = app.workspace.pane.tabs.find((t) => t.path === "Ideas.md")!;
    const label = await app.detach("Ideas.md", { at: { x: 300, y: 200 } });
    expect(backend.windows).toEqual(["Ideas.md"]);
    expect(backend.windowsAt).toEqual([{ x: 300, y: 200 }]);
    expect((await backend.readNote("Ideas.md")).text).toBe("new");
    // Still here while it's dragged; gone once let go, its window in front.
    expect(app.workspace.openPaths).toEqual(["Ideas.md", "Plan.md"]);
    await app.landDetached(label, { tabId: tab.id });
    expect(backend.focusedWindow).toBe(label);
    expect(app.workspace.openPaths).toEqual(["Plan.md"]);
    // The main window stays open with its last tab gone.
    await app.landDetached(await app.detach("Plan.md", { at: { x: 0, y: 0 } }), { tabId: app.workspace.activeTab!.id });
    expect(app.workspace.openPaths).toEqual([]);
    expect(backend.closed).toBe(false);
  });

  test("an empty tab dragged out opens an empty window", async () => {
    const { backend, app, storage } = await openApp({ "Ideas.md": "" });
    app.open("Ideas.md");
    app.workspace.newTab();
    const paneId = app.workspace.pane.id;
    await app.landDetached(await app.detach("", { at: { x: 0, y: 0 } }), { paneId });
    expect(app.workspace.pane.newTabAt).toBeNull();
    expect(app.workspace.openPaths).toEqual(["Ideas.md"]);
    const other = new Orchid(backend, { storage, window: { number: 1, open: "" } });
    await other.start();
    expect(other.workspace.openPaths).toEqual([]);
  });

  test("another window closes once its last tab is dragged out", async () => {
    const { backend, storage } = await openApp({ "Plan.md": "" });
    const other = new Orchid(backend, { storage, window: { number: 1, open: "Plan.md" } });
    await other.start();
    await other.landDetached(await other.detach("Plan.md", { at: { x: 10, y: 10 } }), { tabId: other.workspace.activeTab!.id });
    expect(backend.windows).toEqual(["Plan.md"]);
    expect(backend.closed).toBe(true);
  });

  test("⌘W on an empty window's New tab closes the window; the main window's only one stays", async () => {
    const { backend, app, storage } = await openApp({ "Plan.md": "" });
    expect(app.canCloseNewTab(app.workspace.pane.id)).toBe(false);
    await app.runCommand("close-tab");
    expect(backend.closed).toBe(false);
    expect(app.workspace.panes).toHaveLength(1);
    const other = new Orchid(backend, { storage, window: { number: 1, open: "" } });
    await other.start();
    expect(other.canCloseNewTab(other.workspace.pane.id)).toBe(true);
    await other.runCommand("close-tab");
    expect(backend.closed).toBe(true);
  });

  test("start on their file, leaving the main window's saved tabs and the vault alone", async () => {
    const { backend, app: main, storage } = await openApp({ "Ideas.md": "", "Plan.md": "" });
    main.open("Ideas.md");
    main.saveWorkspace();
    const saved = storage.getItem("orchid:workspace:/mock/V");
    const other = new Orchid(backend, { storage, window: { number: 1, open: "Plan.md" } });
    await other.start();
    expect(other.workspace.activePath).toBe("Plan.md");
    expect(other.workspace.snapshot().panes.flatMap((p) => p.tabs)).toEqual(["Plan.md"]);
    other.saveWorkspace();
    expect(storage.getItem("orchid:workspace:/mock/V")).toBe(saved);
    expect(await other.openVault("/mock/Other")).toBe(false);
    expect(other.ui.notice?.text).toBe("Switch vaults in the main window.");
  });

  test("the main window switches vaults only once the others have closed", async () => {
    const { backend, app } = await openApp({ "Ideas.md": "" });
    backend.closeOtherWindows = async () => false;
    expect(await app.openVault("/mock/Other")).toBe(false);
    expect(app.vault.info?.root).toBe("/mock/V");
  });

  test("close after saving", async () => {
    const { backend, app } = await openApp({ "Ideas.md": "old" });
    app.open("Ideas.md");
    await edit(app, "Ideas.md", "new");
    await app.closeWindow();
    expect(backend.closed).toBe(true);
    expect((await backend.readNote("Ideas.md")).text).toBe("new");
  });
});
