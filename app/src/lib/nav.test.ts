import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Orchid } from "./app.svelte";
import { MockBackend } from "./ipc/mock";
import { subpathLine } from "./state/navigation";
import { answerConfirm, memoryStorage, openApp, showBeside } from "./test-utils";

const FILES = {
  "Home.md": "[[Plan#Next Steps]] and [[Plan#^key]] and [[#Local]]\n## Local",
  "Plan.md": "# Plan\n\nIntro\n\n## Next  Steps ##\nbody\n\nA key sentence. ^key\n",
  "Folder/Note.md": "x",
};

describe("subpathLine", () => {
  test.each([
    ["Next Steps", 4],
    ["next steps", 4],
    ["^key", 7],
    ["Missing", null],
    ["^nope", null],
  ])("%s -> %s", (sub, line) => {
    expect(subpathLine(FILES["Plan.md"], sub)).toBe(line);
  });
});

const started = (storage = memoryStorage()) => openApp(FILES, { storage });

describe("navigation", () => {
  test("following a heading or block link reveals its line", async () => {
    const { app } = await started();
    app.open("Home.md");
    await app.follow({ kind: "wiki", target: "Plan#Next Steps" }, "Home.md");
    expect(app.workspace.activeTab).toMatchObject({ path: "Plan.md", reveal: { line: 4 } });
    await app.follow({ kind: "wiki", target: "Plan#^key" }, "Home.md");
    expect(app.workspace.activeTab?.reveal?.line).toBe(7);
    await app.follow({ kind: "wiki", target: "#Local" }, "Home.md");
    expect(app.workspace.activeTab).toMatchObject({ path: "Home.md", reveal: { line: 1 } });
  });

  test("revealing the same line twice still triggers (new sequence number)", async () => {
    const { app } = await started();
    app.open("Plan.md", { line: 4 });
    const first = app.workspace.activeTab!.reveal!.seq;
    app.open("Plan.md", { line: 4 });
    expect(app.workspace.activeTab!.reveal!.seq).toBeGreaterThan(first);
  });
});

describe("back and forward", () => {
  test("go back and forward through followed links", async () => {
    const { app } = await started();
    app.open("Home.md");
    await app.follow({ kind: "wiki", target: "Plan#Next Steps" }, "Home.md");
    await app.follow({ kind: "wiki", target: "Folder/Note" }, "Plan.md");
    expect(await app.runCommand("go-back")).toBe(true);
    expect(app.workspace.activePath).toBe("Plan.md");
    expect(app.workspace.activeTab?.reveal).toBeUndefined(); // no jump back to the old heading
    await app.runCommand("go-back");
    expect(app.workspace.activePath).toBe("Home.md");
    await app.runCommand("go-back"); // nothing further: stays
    expect(app.workspace.activePath).toBe("Home.md");
    await app.runCommand("go-forward");
    expect(app.workspace.activePath).toBe("Plan.md");
    expect(app.commands().find((c) => c.id === "go-back")?.shortcut).toBe("⌘[");
    expect(app.commands().find((c) => c.id === "go-forward")?.shortcut).toBe("⌘]");
  });

  test("history follows renames and forgets deleted notes, however they went", async () => {
    const { backend, app } = await started();
    app.open("Home.md");
    app.open("Plan.md");
    app.open("Folder/Note.md");
    await app.rename("Plan.md", "Roadmap");
    await app.runCommand("go-back");
    expect(app.workspace.activePath).toBe("Roadmap.md");
    await app.runCommand("go-forward");
    backend.externalDelete("Roadmap.md");
    await app.runCommand("go-back");
    expect(app.workspace.activePath).toBe("Home.md");
    await app.runCommand("go-forward");
    void answerConfirm(app, true);
    expect(await app.remove("Home.md")).toBe(true);
    expect(app.workspace.activeTab!.back).toEqual([]);
  });
});

describe("workspace restore", () => {
  test("tabs come back when the vault is reopened, minus deleted files", async () => {
    const { backend, app, storage } = await started();
    app.open("Home.md");
    app.open("Plan.md", { newTab: true });
    showBeside(app.workspace);
    app.open("Folder/Note.md");
    app.saveWorkspace();
    void backend;
    // Relaunch on the same folder after Plan.md was deleted elsewhere.
    const { ["Plan.md"]: _gone, ...rest } = FILES;
    const again = new Orchid(new MockBackend(rest), { storage });
    await again.openVault("/mock/V");
    expect(again.workspace.panes.map((p) => p.tabs.map((t) => t.path))).toEqual([["Home.md"], ["Folder/Note.md"]]);
    expect(again.workspace.activePath).toBe("Folder/Note.md");
  });

  test("a locked note stays in reading view until unlocked, across relaunches", async () => {
    const { app, storage } = await started();
    app.open("Plan.md");
    expect(app.commands().find((c) => c.id === "toggle-lock")?.title).toBe("Lock file");
    await app.runCommand("toggle-lock");
    const tab = app.workspace.activeTab!;
    expect(app.workspace.viewOf(tab)).toBe("read");
    await app.runCommand("editing-view");
    await app.runCommand("toggle-split-view");
    expect([app.workspace.viewOf(tab), app.workspace.splitOf(tab)]).toEqual(["read", false]);
    expect(app.commands().find((c) => c.id === "toggle-lock")?.title).toBe("Unlock file");
    app.saveWorkspace();
    const again = new Orchid(new MockBackend(FILES), { storage });
    await again.openVault("/mock/V");
    expect(again.workspace.viewOf(again.workspace.activeTab!)).toBe("read");
    again.toggleLock("Plan.md");
    await again.runCommand("editing-view");
    expect(again.workspace.viewOf(again.workspace.activeTab!)).toBe("edit");
  });

  test("expanded folders come back, minus deleted ones", async () => {
    const { app, storage } = await started();
    app.vault.toggle("Folder");
    app.saveExpanded();
    const again = new Orchid(new MockBackend(FILES), { storage });
    await again.openVault("/mock/V");
    expect(again.vault.expandedFolders).toEqual(["Folder"]);
    const { ["Folder/Note.md"]: _gone, ...rest } = FILES;
    const gone = new Orchid(new MockBackend(rest), { storage });
    await gone.openVault("/mock/V");
    expect(gone.vault.expandedFolders).toEqual([]);
  });

  test("broken saved data is ignored", async () => {
    const storage = memoryStorage();
    storage.setItem("orchid:workspace:/mock/V", "{not json");
    const { app } = await started(storage);
    expect(app.workspace.openPaths).toEqual([]);
  });
});

describe("file operations", () => {
  test("rename keeps the folder and extension and updates links", async () => {
    const { backend, app } = await started();
    app.open("Plan.md");
    await app.rename("Plan.md", "Roadmap");
    expect(app.workspace.activePath).toBe("Roadmap.md");
    expect((await backend.readNote("Home.md")).text).toContain("[[Roadmap#Next Steps]]");
    await app.rename("Folder", "Renamed");
    expect(app.vault.has("Renamed/Note.md")).toBe(true);
  });

  test("rename refuses names that can't work and explains a clash", async () => {
    const { app } = await started();
    for (const bad of ["", "  ", "a/b", "a\\b", "a:b", "a#b", "a^b", "a[b]", "a|b", ".hidden"]) {
      await expect(app.rename("Plan.md", bad), bad).rejects.toThrow(/can't/);
    }
    await expect(app.rename("Plan.md", "Home")).rejects.toThrow("“Home” already exists");
    expect(app.vault.has("Plan.md")).toBe(true);
  });

  test("rename can change only the case", async () => {
    const { app } = await started();
    app.open("Plan.md");
    await app.rename("Plan.md", "plan");
    expect(app.workspace.activePath).toBe("plan.md");
    expect(app.vault.has("plan.md")).toBe(true);
  });

  test("move into a folder; refuses moving a folder into itself", async () => {
    const { app } = await started();
    await app.move("Plan.md", "Folder");
    expect(app.vault.has("Folder/Plan.md")).toBe(true);
    await expect(app.move("Folder", "Folder")).rejects.toThrow(/into itself/);
  });

  test("a deleted file leaves the tree at once, without waiting for the vault's event", async () => {
    const { backend, app } = await started();
    backend.eventDelayMs = 30;
    void answerConfirm(app, true);
    expect(await app.remove("Folder")).toBe(true);
    expect(app.vault.has("Folder")).toBe(false);
    expect(app.vault.has("Folder/Note.md")).toBe(false);
    await new Promise((r) => setTimeout(r, 40)); // the late event is harmless
    expect(app.vault.has("Folder")).toBe(false);
    expect(app.vault.has("Home.md")).toBe(true);
  });

  test("new folders get unique names", async () => {
    const { app } = await started();
    await app.newFolder();
    await app.newFolder();
    expect(app.vault.has("Untitled folder")).toBe(true);
    expect(app.vault.has("Untitled folder 1")).toBe(true);
  });

  test("folder locks prevent single and bulk deletion and follow moves and renames", async () => {
    const { backend, app } = await started();
    await backend.createFolder("books/Reading");
    expect(await app.newFolder("books")).toBe("books/Untitled folder");
    expect(await backend.folderLock("books/Reading")).toBe(false);

    await app.setFolderLocked("books/Reading", true);
    await expect(app.remove("books/Reading")).rejects.toThrow("Unlock “books/Reading”");
    await expect(app.removeAll(["Home.md", "books"])).rejects.toThrow("Unlock “books/Reading”");
    expect(app.ui.confirm).toBeNull();
    expect(app.vault.has("Home.md")).toBe(true);

    await app.rename("books", "Library");
    expect(await backend.folderLock("Library/Reading")).toBe(true);
    await app.move("Library/Reading", "Folder");
    expect(await backend.folderLock("Folder/Reading")).toBe(true);
    await expect(backend.deletePath("Folder")).rejects.toThrow("Unlock “Folder/Reading”");
    await app.setFolderLocked("Folder/Reading", false);
    void answerConfirm(app, true);
    expect(await app.remove("Folder/Reading")).toBe(true);
  });
});

describe("panels and overlays", () => {
  test("commands open the switcher, palette and search; toggle the sidebar", async () => {
    const { app } = await started();
    expect(app.ui.overlay).toBeNull();
    await app.runCommand("quick-open");
    expect(app.ui.overlay?.kind).toBe("switcher");
    await app.runCommand("command-palette");
    expect(app.ui.overlay?.kind).toBe("palette");
    app.closeOverlay();
    expect(app.ui.overlay).toBeNull();
    await app.runCommand("search");
    expect(app.left.tab).toBe("search");
    expect(app.left.open).toBe(true);
    await app.runCommand("toggle-left-sidebar");
    expect(app.left.open).toBe(false);
    await app.runCommand("search");
    expect(app.left.open).toBe(true);
    app.open("Home.md");
    await app.runCommand("new-tab");
    expect(app.workspace.activePath).toBeNull();
    expect(app.workspace.pane.tabs.map((t) => t.path)).toEqual(["Home.md"]);
    expect(app.ui.overlay?.kind).toBe("switcher");
    app.closeOverlay();
    await app.runCommand("new-folder");
    expect(app.vault.has("Untitled folder")).toBe(true);
  });

  test("every command runs, whatever shows", async () => {
    const { app } = await started();
    for (const c of app.commands()) {
      app.closeOverlay(); // as the palette does before running a command
      const asked = c.id === "delete-note" ? answerConfirm(app, false) : null;
      expect(await app.runCommand(c.id), c.id).toBe(true);
      await asked;
    }
  });
});

describe("recent notes", () => {
  test("most recently opened first, existing files only, no duplicates", async () => {
    const { backend, app } = await started();
    app.open("Home.md");
    app.open("Plan.md", { newTab: true });
    app.open("Home.md");
    expect(app.recentPaths()).toEqual(["Home.md", "Plan.md"]);
    await backend.deletePath("Plan.md");
    expect(app.recentPaths()).toEqual(["Home.md"]);
  });
});

describe("tab restore timing", () => {
  test("a save triggered while the vault is still opening does not wipe the saved tabs", async () => {
    const storage = memoryStorage();
    const first = await started(storage);
    first.app.open("Home.md");
    first.app.open("Plan.md", { newTab: true });
    first.app.saveWorkspace();

    // The UI saves tabs from an effect, which can run during any await while
    // a vault opens — before the saved tabs have been restored.
    let app!: Orchid;
    class EagerSaver extends MockBackend {
      async onVaultEvent(listener: Parameters<MockBackend["onVaultEvent"]>[0]) {
        app.saveWorkspace();
        return super.onVaultEvent(listener);
      }
    }
    app = new Orchid(new EagerSaver(FILES), { storage });
    await app.openVault("/mock/V");
    expect(app.workspace.openPaths).toEqual(["Home.md", "Plan.md"]);
  });
});

async function startedWith(files: Record<string, string>) {
  const backend = new MockBackend(files);
  const app = new Orchid(backend, { storage: memoryStorage() });
  await app.openVault("/mock/V");
  return { backend, app };
}

describe("review fixes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function edit(app: Orchid, path: string) {
    const doc = app.docs.get(path);
    let text = "";
    const loaded = doc.load().then(() => {
      text = doc.loadedText;
    });
    app.docs.attach(path, { getText: () => text, replace: (t) => { text = t; } });
    return {
      doc,
      loaded,
      get text() { return text; },
      type(more: string) {
        text += more;
        app.docs.changed(path);
      },
    };
  }

  test("while the vault folder is missing, nothing is written and file actions are refused", async () => {
    const { backend, app } = await started();
    const e = edit(app, "Plan.md");
    await e.loaded;
    backend.available = false;
    backend.emit({ type: "error", message: "folder missing" });
    await vi.advanceTimersByTimeAsync(0);
    expect(app.vault.unavailable).toBe(true);
    e.type(" offline edit");
    await vi.advanceTimersByTimeAsync(5000);
    expect(backend.writes).toBe(0);
    expect(e.doc.dirty).toBe(true);
    await expect(app.newNote()).rejects.toThrow(/unavailable/);
    await expect(app.rename("Plan.md", "X")).rejects.toThrow(/unavailable/);
    backend.available = true;
    await vi.advanceTimersByTimeAsync(2100);
    expect(app.vault.unavailable).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect((await backend.readNote("Plan.md")).text).toContain("offline edit");
  });

  test("a save failing because the folder is gone shows the unavailable state", async () => {
    const { backend, app } = await started();
    const e = edit(app, "Plan.md");
    await e.loaded;
    backend.available = false;
    e.type("!");
    await vi.advanceTimersByTimeAsync(600);
    expect(app.vault.unavailable).toBe(true);
  });

  test("a burst of errors starts one poll", async () => {
    const { backend, app } = await started();
    backend.available = false;
    backend.emit({ type: "error", message: "a" });
    backend.emit({ type: "error", message: "b" });
    await vi.advanceTimersByTimeAsync(0);
    backend.available = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(app.vault.unavailable).toBe(false);
    expect(backend.rescans).toBe(1);
  });

  test("renames reload the renamed note itself even when events arrive late", async () => {
    const { backend, app } = await startedWith({ ...FILES, "Self.md": "see [[Self]]" });
    backend.eventDelayMs = 30;
    const e = edit(app, "Self.md");
    await e.loaded;
    app.open("Self.md");
    await app.rename("Self.md", "Me");
    expect(e.doc.path).toBe("Me.md");
    expect(e.text).toBe("see [[Me]]");
    await vi.advanceTimersByTimeAsync(100);
    expect(app.workspace.activePath).toBe("Me.md");
  });

  test("renaming and quickly renaming back isn't undone by the first rename's late event", async () => {
    const { backend, app } = await startedWith({ ...FILES, "Self.md": "text" });
    backend.eventDelayMs = 30;
    const e = edit(app, "Self.md");
    await e.loaded;
    app.open("Self.md");
    await app.rename("Self.md", "Me");
    await vi.advanceTimersByTimeAsync(10);
    await app.rename("Me.md", "Self");
    e.type(" more");
    await vi.advanceTimersByTimeAsync(25); // the first rename's event has come, the second's not yet
    expect(app.workspace.activePath).toBe("Self.md");
    expect(app.vault.has("Me.md")).toBe(false);
    await vi.advanceTimersByTimeAsync(2000); // the rest, then autosave
    expect(app.workspace.activePath).toBe("Self.md");
    expect(e.doc.path).toBe("Self.md");
    expect(app.vault.has("Self.md")).toBe(true);
    expect(app.vault.has("Me.md")).toBe(false);
    await expect(backend.readNote("Me.md")).rejects.toMatchObject({ kind: "notFound" });
    expect((await backend.readNote("Self.md")).text).toBe("text more");
    // Someone else's rename (not ours) still moves things.
    backend.externalRename("Self.md", "Elsewhere.md");
    await vi.advanceTimersByTimeAsync(100);
    expect(app.workspace.activePath).toBe("Elsewhere.md");
  });

  test("deleting a note with unsaved edits does not bring it back", async () => {
    const { backend, app } = await started();
    const e = edit(app, "Plan.md");
    await e.loaded;
    app.open("Plan.md");
    e.type(" pending");
    void answerConfirm(app, true);
    expect(await app.remove("Plan.md")).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.vault.has("Plan.md")).toBe(false);
    await expect(backend.readNote("Plan.md")).rejects.toMatchObject({ kind: "notFound" });
  });
});
