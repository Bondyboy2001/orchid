import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, test, vi } from "vitest";
import { trackEditor } from "./editor/active";
import { MockBackend } from "./ipc/mock";
import { CommandPalette } from "./state/palette.svelte";
import { Orchid } from "./app.svelte";
import { FONT_SIZES } from "./fonts/fonts";
import { COPILOT_PATH, TERMINAL_PATH } from "./paths";
import { answerConfirm, memoryStorage, openApp } from "./test-utils";
import type { PdfHandle } from "./pdf/host";
import { trackPdf } from "./state/pdfPanes";

const started = (files: Record<string, string> = { "Home.md": "[[Ideas]] [[Missing]]", "Ideas.md": "" }) => openApp(files);

describe("Orchid controller", () => {
  test("start shows recent vaults when none is open", async () => {
    const app = new Orchid(new MockBackend({ "a.md": "" }), { storage: memoryStorage() });
    await app.start();
    expect(app.vault.info).toBeNull();
  });

  test("a relaunch opens the last vault that was open", async () => {
    const backend = new MockBackend({ "a.md": "" });
    const app = new Orchid(backend, { storage: memoryStorage() });
    await app.start();
    await app.openVault("/mock/A");
    await app.openVault("/mock/B");
    await backend.relaunch();
    const again = new Orchid(backend, { storage: memoryStorage() });
    await again.start();
    expect(again.vault.info?.name).toBe("B");
    await again.openVault("/mock/A");
    await backend.relaunch();
    const third = new Orchid(backend, { storage: memoryStorage() });
    await third.start();
    expect(third.vault.info?.name).toBe("A");
  });

  test("forgetting a recent vault removes it", async () => {
    const backend = new MockBackend({ "a.md": "" });
    const app = new Orchid(backend, { storage: memoryStorage() });
    await app.openVault("/mock/A");
    expect(app.recent.map((v) => v.name)).toEqual(["A"]);
    await app.openVault("/mock/B");
    expect(app.recent.map((v) => v.name)).toEqual(["B", "A"]);
    await app.closeVault();
    expect(app.recent.map((v) => v.name)).toEqual(["B", "A"]);
    await app.forgetVault("/mock/B");
    expect(app.recent.map((v) => v.name)).toEqual(["A"]);
    await backend.relaunch();
    const again = new Orchid(backend, { storage: memoryStorage() });
    await again.start();
    expect(again.vault.info?.name).toBe("A");
  });

  test("following links: existing, missing (says so, creates nothing), url, self", async () => {
    const { backend, app } = await started();
    app.open("Home.md");
    await app.follow({ kind: "wiki", target: "Ideas#Top" }, "Home.md");
    expect(app.workspace.activePath).toBe("Ideas.md");
    await app.follow({ kind: "wiki", target: "Missing" }, "Home.md");
    await app.follow({ kind: "markdown", target: "Later.md" }, "Home.md");
    expect(app.workspace.activePath).toBe("Ideas.md");
    expect(app.vault.has("Missing.md")).toBe(false);
    expect(await backend.resolveLink("Home.md", "Later.md", true)).toBeNull();
    // A followed link opens its note in a new tab, which can go back.
    expect(app.workspace.openPaths).toEqual(["Home.md", "Ideas.md"]);
    expect(app.workspace.activeTab!.back.length).toBeGreaterThan(0);
    await app.follow({ kind: "url", target: "https://example.com" }, "Home.md");
    expect(app.webTab(app.workspace.activePath!)?.url).toBe("https://example.com");
    await app.follow({ kind: "url", target: "mailto:me@example.com" }, "Home.md");
    expect(backend.opened).toEqual(["mailto:me@example.com"]);
    app.open("Ideas.md");
    await app.follow({ kind: "wiki", target: "#Heading" }, "Ideas.md");
    expect(app.workspace.activePath).toBe("Ideas.md");
  });

  test("a link to a PDF page opens the PDF at that page", async () => {
    const { app } = await started({ "Home.md": "", "Docs/Paper.pdf": "%PDF" });
    await app.follow({ kind: "wiki", target: "Paper.pdf#page=14" }, "Home.md");
    expect(app.workspace.activeTab?.path).toBe("Docs/Paper.pdf");
    expect(app.workspace.activeTab?.page).toBe(14);
    await app.follow({ kind: "wiki", target: "Paper.pdf#page=61" }, "Home.md");
    expect(app.workspace.activeTab?.page).toBe(61);
    await app.follow({ kind: "wiki", target: "Paper.pdf" }, "Home.md");
    expect(app.workspace.activeTab?.page).toBeUndefined();
  });

  test("clicking a PDF link from an open note opens the PDF split left beside it", async () => {
    const { app } = await started({ "Books/Book.md": "", "Books/Book.pdf": "%PDF" });
    app.open("Books/Book.md");
    await app.follow({ kind: "markdown", target: "Book.pdf" }, "Books/Book.md");
    expect(app.workspace.panes).toHaveLength(2);
    expect(app.workspace.panes[0].tabs[0].path).toBe("Books/Book.pdf");
    expect(app.workspace.panes[1].tabs[0].path).toBe("Books/Book.md");
    // Following a page link reuses the existing left PDF pane without creating a third pane.
    await app.follow({ kind: "markdown", target: "Book.pdf#page=12" }, "Books/Book.md");
    expect(app.workspace.panes).toHaveLength(2);
    expect(app.workspace.panes[0].tabs[0].page).toBe(12);
  });

  test("⌘+ and ⌘− zoom the whole window in 10% steps, ⌘0 resets it, and it's remembered", async () => {
    const { backend, app, storage } = await started();
    await app.runCommand("zoom-in");
    await app.runCommand("zoom-in");
    expect(backend.zoom).toBe(1.2);
    expect(app.zoomPercent).toBe("120%");
    await app.runCommand("zoom-out");
    expect(backend.zoom).toBe(1.1);
    expect(app.zoomPercent).toBe("110%");
    for (let i = 0; i < 20; i++) await app.runCommand("zoom-out");
    expect(backend.zoom).toBe(0.6); // 60%, the least
    expect(app.zoomPercent).toBe("60%");
    for (let i = 0; i < 20; i++) await app.runCommand("zoom-in");
    expect(backend.zoom).toBe(1.8); // 180%, the most
    expect(app.zoomPercent).toBe("180%");
    await app.runCommand("zoom-reset");
    expect(backend.zoom).toBe(1);
    await app.runCommand("zoom-in");
    // The text keeps its own size.
    expect(app.fontSizes.file).toBe(FONT_SIZES.file.default);
    backend.zoom = 1;
    const again = new Orchid(backend, { storage });
    await again.start();
    expect(backend.zoom).toBe(1.1);
  });

  test("the default zoom starts at 100%, sets the window's zoom, is where ⌘0 goes, and is remembered", async () => {
    const { backend, app, storage } = await started();
    expect(app.defaultZoom).toBe(1);
    await app.stepDefaultZoom(1);
    expect(backend.zoom).toBe(1.1);
    await app.runCommand("zoom-in");
    await app.runCommand("zoom-reset");
    expect(backend.zoom).toBe(1.1);
    const again = new Orchid(backend, { storage });
    await again.start();
    expect(again.defaultZoom).toBe(1.1);
    await again.stepDefaultZoom(0);
    expect([again.defaultZoom, backend.zoom]).toEqual([1, 1]);
  });

  test("legacy exponential zoom values snap to the nearest 10% step on restore", async () => {
    const { backend, storage } = await started();
    storage.setItem("orchid:zoom", String(1.2 ** 3)); // legacy 173%
    storage.setItem("orchid:default-zoom", String(1.2 ** 0.5)); // legacy 110%
    const again = new Orchid(backend, { storage });
    await again.start();
    expect(again.zoom).toBe(1.7);
    expect(again.zoomPercent).toBe("170%");
    expect(again.defaultZoom).toBe(1.1);
  });

  test("the sidebar's width clamps and is remembered", async () => {
    const { backend, app, storage } = await started();
    app.viewport = 2000;
    app.left.resize(2000);
    expect(app.left.width).toBe(600);
    app.left.resize(50);
    expect(app.left.width).toBe(180);
    app.left.resize(320);
    const again = new Orchid(backend, { storage });
    expect(again.left.width).toBe(320);
  });

  test("a sidebar leaves the panes room, however wide it's dragged or small the window", async () => {
    const { app } = await started();
    app.viewport = 1400;
    app.left.resize(300);
    app.copilotPlace.setMode("side");
    app.copilotPlace.sidebar.resize(760);
    expect(app.copilotPlace.sidebar.width).toBe(680);
    app.copilotPlace.sidebar.resize(600);
    app.viewport = 1100;
    expect(app.copilotPlace.sidebar.shownWidth).toBe(380);
    expect(app.copilotPlace.sidebar.width).toBe(600);
    app.left.resize(600);
    expect(app.left.width).toBe(400);
    expect(app.copilotPlace.sidebar.shownWidth).toBe(280);
  });

  test("dragging a sidebar's edge holds the PDFs showing, at each step that moves it", async () => {
    const { app } = await started();
    app.viewport = 2000;
    const held: number[] = [];
    const untrack = trackPdf("Paper.pdf", { ...fakePdf([]), hold: (ms) => void held.push(ms) });
    app.copilotPlace.show();
    app.copilotPlace.sidebar.resize(400);
    app.copilotPlace.sidebar.resize(400);
    app.left.resize(300);
    expect(held).toEqual([150, 150]);
    untrack();
  });

  test("Show outline opens the Outline tab of the left sidebar; ⌘L opens the copilot sidebar, remembered", async () => {
    const { backend, app, storage } = await started();
    const commands = app.commands().map((c) => c.id);
    expect(commands).toContain("show-outline");
    expect(commands).toContain("toggle-copilot");
    await app.runCommand("toggle-left-sidebar");
    await app.runCommand("show-outline");
    expect(app.left).toMatchObject({ open: true, tab: "outline" });
    expect(new Orchid(backend, { storage }).left.tab).toBe("outline");
    expect(app.copilotPlace.open).toBe(false);
    await app.runCommand("toggle-copilot");
    expect(app.copilotPlace.open).toBe(true);
    expect(new Orchid(backend, { storage }).copilotPlace.open).toBe(true);
  });

  test("a link to a missing note opens ⌘O with its name typed, to create with ⇧↵; other files only say so", async () => {
    const { app, backend } = await started({ "apps/Tracker.md": "" });
    app.open("apps/Tracker.md");
    const cases: [kind: "wiki" | "markdown", target: string, query: string][] = [
      ["wiki", "v1.0 notes", "v1.0 notes"],
      // A dot that isn't before a known file kind is part of the name.
      ["wiki", "Python 3.12", "Python 3.12"],
      ["wiki", "Meeting 2026.10.29", "Meeting 2026.10.29"],
      ["wiki", "Plan.MD", "Plan"],
      ["wiki", "Q3: plan#Goals", "Q3: plan"],
      // A wikilink written as a path from its note is relative too.
      ["wiki", "../Plan", "Plan"],
      // A Markdown link is relative to the note it's in.
      ["markdown", "<Admiral Money (2026-09-22)/Notes.md>", "apps/Admiral Money (2026-09-22)/Notes"],
      ["markdown", "../Read%20me.md", "Read me"],
    ];
    for (const [kind, target, query] of cases) {
      app.closeOverlay();
      await app.follow({ kind, target }, "apps/Tracker.md");
      expect(app.ui.overlay).toEqual({ kind: "switcher", query });
    }
    for (const other of ["diagram.png", "talk.mp4", "plot.py"]) {
      app.closeOverlay();
      await app.follow({ kind: "wiki", target: other }, "apps/Tracker.md");
      expect(app.ui.overlay).toBeNull();
      expect(app.ui.notice?.text).toBe(`“${other}” doesn't exist`);
    }
    expect(app.workspace.activePath).toBe("apps/Tracker.md");
    expect(backend.writes).toBe(0);
  });

  test("creating a note that exists after all opens it", async () => {
    const { app } = await started();
    await app.createAndOpen("Ideas.md");
    expect(app.workspace.activePath).toBe("Ideas.md");
  });

  test("names a note can't be renamed to can't be created either (switcher Create)", async () => {
    const { app, backend } = await started();
    for (const bad of ["Q3: plan.md", "a#b.md", "Folder/x|y.md", ".hidden.md"]) {
      await expect(app.createAndOpen(bad), bad).rejects.toThrow(/Names can't/);
    }
    expect(backend.writes).toBe(0);
    await app.createAndOpen("Projects/Q3 plan.md"); // folders are fine
    expect(app.workspace.activePath).toBe("Projects/Q3 plan.md");
  });

  test("new notes get unique names and open in a new tab", async () => {
    const { app } = await started({ "Untitled.md": "" });
    await app.newNote();
    await app.newNote();
    expect(app.workspace.openPaths).toEqual(["Untitled 1.md", "Untitled 2.md"]);
    expect(app.vault.has("Untitled 2.md")).toBe(true);
  });

  test("closing an untitled note preserves typed delimiters", async () => {
    const { app } = await started({});
    await app.newNote();
    const path = "Untitled.md";
    await app.docs.get(path).load();
    const detach = app.docs.attach(path, { getText: () => "---\n---\n", replace: () => {} });
    app.docs.changed(path);
    detach();
    await app.closeTab(app.workspace.panes[0].tabs.find((tab) => tab.path === path)!.id);
    expect(app.vault.has(path)).toBe(true);
  });

  test("a new Untitled note closed empty goes to the trash; one with text, or an old one, stays", async () => {
    const { app } = await started({ "Untitled.md": "" });
    await app.newNote();
    const tab = app.workspace.panes[0].tabs.find((t) => t.path === "Untitled 1.md")!;
    await app.docs.get("Untitled 1.md").load();
    await app.closeTab(tab.id);
    await vi.waitFor(() => expect(app.vault.has("Untitled 1.md")).toBe(false));
    // One typed into stays.
    await app.newNote();
    const typed = app.workspace.panes[0].tabs.find((t) => t.path === "Untitled 1.md")!;
    const doc = app.docs.get("Untitled 1.md");
    await doc.load();
    const detach = app.docs.attach("Untitled 1.md", { getText: () => "hello", replace: () => {} });
    app.docs.changed("Untitled 1.md");
    detach();
    await app.closeTab(typed.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(app.vault.has("Untitled 1.md")).toBe(true);
    // An existing empty one the user opened is left alone.
    app.open("Untitled.md", { newTab: true });
    await app.docs.get("Untitled.md").load();
    await app.closeTab(app.workspace.panes[0].tabs.find((t) => t.path === "Untitled.md")!.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(app.vault.has("Untitled.md")).toBe(true);
  });

  test("a new source file gets a unique name, and naming it can change its kind", async () => {
    const { app } = await started({ "src/untitled.txt": "" });
    const path = await app.newSourceFile("src");
    expect(path).toBe("src/untitled 1.txt");
    expect(app.vault.has(path)).toBe(true);
    await app.rename(path, "main.py");
    expect(app.vault.has("src/main.py")).toBe(true);
    expect(app.vault.has(path)).toBe(false);
  });

  test("a new LaTeX file starts as a document that compiles, caret in its body", async () => {
    const { app, backend } = await started({});
    const path = await app.newSourceFile("", "tex");
    const { text } = await backend.readNote(path);
    expect(text).toContain("\\documentclass{article}");
    expect(text).toContain("\\end{document}");
    app.openNew(path);
    const line = app.workspace.activeTab?.reveal?.line;
    expect(text.split("\n")[line! - 1]).toBe("\\begin{document}");
    expect(text.split("\n")[line!]).toBe("");
    expect((await backend.readNote(await app.newSourceFile("", "py"))).text).toBe("");
  });

  test("files dropped on a tab bar open there in order, folders passed over", async () => {
    const { app } = await started({ "a.md": "", "b.md": "", "c.md": "", "Folder/d.md": "" });
    app.open("a.md");
    const pane = app.workspace.panes[0].id;
    app.openInPane(pane, ["b.md", "Folder", "c.md"], 0);
    expect(app.workspace.openPaths).toEqual(["b.md", "c.md", "a.md"]);
    expect(app.workspace.activePath).toBe("c.md");
  });

  test("a request to name a note is dropped once another note is active", async () => {
    const { app } = await started();
    await app.newNote();
    app.dropStaleTitleRequest("Untitled.md");
    expect(app.ui.editTitle).toMatchObject({ path: "Untitled.md" });
    app.open("Ideas.md");
    app.dropStaleTitleRequest(app.workspace.activePath);
    expect(app.ui.editTitle).toBeNull();
  });

  test("palette: rename note edits the tab's name; delete note asks, then trashes it", async () => {
    const { app } = await started();
    const titles = app.commands().map((c) => c.title);
    expect(titles).toEqual(expect.arrayContaining(["Rename file…", "Delete file"]));
    await app.runCommand("rename-note");
    expect(app.ui.notice?.text).toBe("Open a file to rename it");
    app.open("Ideas.md");
    await app.runCommand("rename-note");
    expect(app.ui.editTitle).toMatchObject({ path: "Ideas.md" });
    const kept = answerConfirm(app, false);
    await app.runCommand("delete-note");
    expect(await kept).toContain("Ideas");
    expect(app.vault.has("Ideas.md")).toBe(true);
    const deleted = answerConfirm(app, true);
    await app.runCommand("delete-note");
    expect(await deleted).toContain("Ideas");
    expect(app.vault.has("Ideas.md")).toBe(false);
    expect(app.workspace.openPaths).toEqual([]);
  });

  test("renames from disk retarget open tabs", async () => {
    const { backend, app } = await started();
    app.open("Ideas.md");
    await backend.renamePath("Ideas.md", "Thoughts.md", false);
    expect(app.workspace.activePath).toBe("Thoughts.md");
  });

  test("closing a tab saves and forgets its document", async () => {
    const { backend, app } = await started();
    app.open("Ideas.md");
    const doc = app.docs.get("Ideas.md");
    await doc.load();
    let text = doc.loadedText;
    const detach = app.docs.attach("Ideas.md", { getText: () => text, replace: (t) => { text = t; } });
    text = "edited";
    app.docs.changed("Ideas.md");
    detach();
    await app.closeTab(app.workspace.activeTab!.id);
    expect((await backend.readNote("Ideas.md")).text).toBe("edited");
    expect(app.docs.get("Ideas.md")).not.toBe(doc);
  });

  test("switching vaults resets tabs and search", async () => {
    const { app } = await started();
    app.open("Ideas.md");
    await app.search.run("Ideas");
    await app.openVault("/mock/Other");
    expect(app.workspace.openPaths).toEqual([]);
    expect(app.vault.info?.name).toBe("Other");
    expect(app.search.query).toBe("");
    expect(app.search.hits).toEqual([]);
  });

  test("a link from another app opens its note, switching to its vault if another is open", async () => {
    const { backend, app } = await started();
    await app.listenForLinks(Promise.resolve());
    backend.requestOpen({ vault: "/mock/V", path: "ideas.md", clip: null });
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("Ideas.md"));
    expect(backend.opens).toBe(1);
    backend.requestOpen({ vault: "/mock/Other", path: "Home.md", clip: null });
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("Home.md"));
    expect(app.vault.info?.name).toBe("Other");
  });

  test("a link that launched Orchid waits for the launch vault; one that can't be opened says why", async () => {
    const backend = new MockBackend({ "a.md": "" });
    await backend.openVault("/mock/V");
    backend.requestOpen({ vault: "/mock/V", path: "a.md", clip: null });
    const app = new Orchid(backend, { storage: memoryStorage() });
    const start = app.start();
    await app.listenForLinks(start);
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("a.md"));
    expect(backend.opens).toBe(1); // attached, not reopened
    backend.requestOpen({ kind: "notFound", message: "/x/gone.md" });
    await vi.waitFor(() => expect(app.ui.notice?.text).toBe("Couldn't open the link: Not found: /x/gone.md"));
    expect(app.workspace.activePath).toBe("a.md");
  });

  test("notes the clipper wrote or added to open as they are, then are finished", async () => {
    const loose = "# Clip\n\nA rule(old) .\n```js\nf( x )\n```\n";
    const { backend, app } = await started({ "Clip.md": loose, "Log.md": loose });
    const finish = vi.spyOn(backend, "websiteClipFinish").mockReturnValue(new Promise(() => {})); // pictures still coming
    const write = vi.spyOn(backend, "writeNote");
    // Both came before the window was ready for them.
    backend.requestOpen({ vault: "/mock/V", path: "Clip.md", clip: "whole" });
    backend.requestOpen({ vault: "/mock/V", path: "Log.md", clip: "part" });
    await app.listenForLinks(Promise.resolve());
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("Log.md"));
    expect(write).not.toHaveBeenCalled();
    expect(finish.mock.calls).toEqual([["Clip.md"], ["Log.md"]]);
  });

  test("a page clipped by its address opens as it was saved", async () => {
    const { backend, app } = await started();
    vi.spyOn(backend, "websiteClipUrl").mockImplementation((folder) => backend.websiteClipSave(folder, "Page", "One(two)"));
    await app.clipUrl("Clippings", "https://e.com");
    expect((await backend.readNote("Clippings/Page.md")).text).toBe("One(two)");
    expect(app.workspace.activePath).toBe("Clippings/Page.md");
  });

  test("running a source file runs it as it is written", async () => {
    const { backend, app } = await started({ "a.py": "x=1\n" });
    const format = vi.spyOn(backend, "formatCode");
    await app.runFile("a.py");
    expect(format).not.toHaveBeenCalled();
    expect((await backend.readNote("a.py")).text).toBe("x=1\n");
  });

  test("a PDF another window saved is shown anew here", async () => {
    const { backend, app } = await started({ "a.pdf": "%PDF" });
    await app.listenForPdfs();
    const fileChanged = vi.fn();
    const stop = trackPdf("a.pdf", { fileChanged } as unknown as PdfHandle);
    for (const hear of backend.pdfWritten) hear("a.pdf");
    await vi.waitFor(() => expect(fileChanged).toHaveBeenCalledOnce());
    stop();
  });

  test("menu commands run the matching actions", async () => {
    const { backend, app } = await started();
    await app.listenForMenu();
    backend.menu("new-note");
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("Untitled.md"));
    backend.menu("split-right");
    expect(app.workspace.panes).toHaveLength(2);
    backend.menu("close-tab");
    await vi.waitFor(() => expect(app.workspace.panes).toHaveLength(1));
    expect(await app.runCommand("unknown")).toBe(false);
  });

  test("view commands switch the active note between editing, reading and raw views", async () => {
    const { app } = await started({ "Ideas.md": "", "pic.png": "" });
    const shortcuts = Object.fromEntries(app.commands().map((c) => [c.id, c.shortcut]));
    expect(shortcuts).toMatchObject({ "toggle-reading": "⌘E", "toggle-raw": "⇧⌘E" });
    expect(await app.runCommand("toggle-reading")).toBe(true); // no tab: nothing to do
    app.open("Ideas.md");
    const tab = app.workspace.activeTab!;
    await app.runCommand("toggle-raw");
    expect(tab.mode).toBe("raw");
    await app.runCommand("toggle-reading");
    expect(tab.mode).toBe("read");
    await app.runCommand("toggle-reading");
    expect(tab.mode).toBe("raw");
    await app.runCommand("toggle-raw");
    expect(tab.mode).toBe("edit");
    await app.runCommand("toggle-raw");
    expect(tab.mode).toBe("raw");
    await app.runCommand("editing-view");
    expect(tab.mode).toBe("edit");
    await app.runCommand("editing-view"); // already there: stays
    expect(tab.mode).toBe("edit");
    await app.runCommand("toggle-raw");
    app.open("pic.png");
    await app.runCommand("toggle-reading"); // only notes have views
    expect(tab.mode).toBe("raw");
    expect(app.ui.notice).toBeNull();
  });

  test("split view shows a note's editing (or raw) view beside its reading view; reading view alone ends it", async () => {
    const { app } = await started({ "Ideas.md": "", "Calc.notebook": "" });
    expect(Object.fromEntries(app.commands().map((c) => [c.id, c.shortcut]))).toMatchObject({ "toggle-split-view": "⌥⌘E" });
    app.open("Ideas.md");
    const tab = app.workspace.activeTab!;
    await app.runCommand("toggle-reading");
    await app.runCommand("toggle-split-view");
    expect([tab.split, tab.mode]).toEqual([true, "edit"]);
    await app.runCommand("toggle-raw");
    expect([tab.split, tab.mode]).toEqual([true, "raw"]);
    await app.runCommand("toggle-split-view");
    expect([tab.split, tab.mode]).toEqual([false, "raw"]);
    await app.runCommand("toggle-split-view");
    await app.runCommand("toggle-reading");
    expect([tab.split, tab.mode]).toEqual([false, "read"]);
    app.open("Calc.notebook");
    expect(app.paletteCommands().map((c) => c.id)).not.toContain("toggle-split-view");
    await app.runCommand("toggle-split-view"); // no views in a notebook
    expect(app.workspace.activeTab!.split).toBeFalsy();
  });

  test("the menu ticks the view a table or a page shows", async () => {
    const { app } = await started({ "data.csv": "a,b", "page.html": "", "pic.png": "" });
    app.settings.values.defaultView = "read"; // a table has no reading view: it shows as one
    const ticked = () => Object.entries(app.menuState()).filter(([id, s]) => /view|reading|raw/.test(id) && s.checked).map(([id]) => id);
    app.open("data.csv");
    expect(ticked()).toEqual(["editing-view"]);
    await app.runCommand("toggle-raw");
    expect(ticked()).toEqual(["toggle-raw"]);
    app.open("page.html", { newTab: true });
    expect(ticked()).toEqual([]);
    await app.runCommand("toggle-raw");
    expect(ticked()).toEqual(["toggle-raw"]);
    app.open("pic.png");
    expect(ticked()).toEqual([]);
  });

  test("Reopen closed tab brings back closed tabs, latest first, skipping files gone since", async () => {
    const { app, backend } = await started({ "A.md": "", "B.md": "", "C.md": "" });
    app.open("A.md");
    app.open("B.md", { newTab: true });
    app.open("C.md", { newTab: true });
    await app.runCommand("close-tab"); // C
    await app.runCommand("close-tab"); // B
    expect(app.workspace.activePath).toBe("A.md");
    await app.runCommand("reopen-closed-tab");
    expect(app.workspace.activePath).toBe("B.md");
    await app.runCommand("close-tab"); // B again
    backend.externalDelete("B.md");
    await vi.waitFor(() => expect(app.vault.has("B.md")).toBe(false));
    await app.runCommand("reopen-closed-tab");
    expect(app.workspace.activePath).toBe("C.md");
    expect(app.workspace.pane.tabs.map((t) => t.path)).toEqual(["A.md", "C.md"]);
  });

  test("palette searches UI font and scopes file actions to the current tab", async () => {
    const { app } = await started();
    const ids = () => app.paletteCommands().map((c) => c.id);
    expect(ids()).not.toContain("copy-file-path");
    expect(ids()).not.toContain("reopen-closed-tab");
    app.open("Ideas.md");
    for (const id of ["stop-cell", "clear-outputs", "restart-sessions"]) expect(ids()).not.toContain(id);
    expect(ids().indexOf("show-in-files")).toBeLessThan(ids().indexOf("new-note"));
    await app.runCommand("show-in-files");
    expect(app.ui.showInFiles).toBe("Ideas.md");
    const copy = vi.spyOn(app, "copyPath").mockResolvedValue(undefined);
    await app.runCommand("copy-file-path");
    expect(copy).toHaveBeenCalledWith("Ideas.md");
    const palette = new CommandPalette(app.paletteCommands());
    palette.setQuery("ui font");
    expect(palette.current()?.id).toBe("change-interface-font");
  });

  test("Duplicate copies any file beside itself under a free name and opens the copy", async () => {
    const { app, backend } = await started();
    await app.docs.get("Ideas.md").load();
    app.docs.edit("Ideas.md", () => "typed just now");
    await app.duplicate("Ideas.md");
    expect(app.workspace.activePath).toBe("Ideas 1.md");
    expect((await backend.readNote("Ideas 1.md")).text).toBe("typed just now");
    const pdf = await backend.createAttachment("papers/x.pdf", Uint8Array.of(37, 80, 255));
    app.open(pdf);
    await app.runCommand("duplicate-file");
    expect(app.workspace.activePath).toBe("papers/x 1.pdf");
    expect([...backend.bytesOf("papers/x 1.pdf")]).toEqual([37, 80, 255]);
  });

  test("the palette offers only the commands for the file showing", async () => {
    const { app } = await started({ "Ideas.md": "", "Calc.notebook": "", "main.py": "", "paper.pdf": "" });
    const offered = () => app.paletteCommands().map((c) => c.id);
    const views = ["editing-view", "toggle-reading", "toggle-raw", "toggle-split-view"];
    expect(offered()).not.toContain("find");
    expect(offered()).toContain("new-note");
    app.open("Ideas.md");
    expect(offered()).toEqual(expect.arrayContaining([...views, "insert-code-block", "fold-all-headings", "unfold-all-headings", "run-all-cells", "lint-note"]));
    expect(offered()).not.toContain("export-pluto");
    app.open("Calc.notebook");
    expect(offered()).toEqual(expect.arrayContaining(["run-all-cells", "export-pluto", "find", "lint-note", "fold-all-headings", "unfold-all-headings"]));
    for (const id of [...views, "insert-code-block", "run-file"]) expect(offered()).not.toContain(id);
    const tab = app.workspace.activeTab!;
    await app.runCommand("toggle-raw"); // no views in a notebook
    expect(tab.mode).toBe("edit");
    app.open("main.py");
    expect(offered()).toEqual(expect.arrayContaining(["run-file", "lint-note", "reveal-in-finder", "find", "find-replace"]));
    for (const id of [...views, "run-all-cells"]) expect(offered()).not.toContain(id);
    app.open("paper.pdf");
    expect(offered()).toEqual(expect.arrayContaining(["find", "show-outline", "clear-annotations", "rename-note"]));
    for (const id of [...views, "find-replace", "lint-note"]) expect(offered()).not.toContain(id);
    app.open("Ideas.md");
    expect(offered()).not.toContain("clear-annotations");
  });

  test("a tabular file keeps its table and raw views", async () => {
    const { app } = await started({ "data.tsv": "a\tb\n", "data.csv": "a,b\n" });
    const offered = () => app.paletteCommands().map((c) => c.id);
    app.open("data.tsv");
    const tab = app.workspace.activeTab!;
    expect(offered()).toEqual(expect.arrayContaining(["editing-view", "toggle-raw"]));
    await app.runCommand("toggle-raw");
    expect(tab.mode).toBe("raw");
    app.open("data.csv");
    expect(offered()).toEqual(expect.arrayContaining(["editing-view", "toggle-raw"]));
  });

  test("confirm asks in Orchid's dialog; a new question dismisses an unanswered one", async () => {
    const { app } = await started();
    const first = app.confirm({ title: "One?", okLabel: "Yes" });
    expect(app.ui.confirm?.title).toBe("One?");
    const second = app.confirm({ title: "Two?", okLabel: "Yes" });
    expect(await first).toBe(false);
    expect(app.ui.confirm?.title).toBe("Two?");
    app.answerConfirm(true);
    expect(await second).toBe(true);
    expect(app.ui.confirm).toBeNull();
  });

  test("Settings (⌘,) opens over a vault, and is in the palette", async () => {
    const { app } = await started();
    expect(app.commands().find((c) => c.id === "settings")).toMatchObject({ title: "Settings", shortcut: "⌘," });
    await app.runCommand("settings");
    expect(app.ui.overlay?.kind).toBe("settings");
    app.closeOverlay();
    expect(app.ui.overlay).toBeNull();
  });

  test("new tabs open in the default view from settings", async () => {
    const { app } = await started();
    app.saveSettings({ ...app.settings.values, defaultView: "read" });
    app.open("Ideas.md");
    expect(app.workspace.activeTab?.mode).toBe("read");
  });

  test("find commands are offered and do nothing without an editor", async () => {
    const { app } = await started();
    const shortcuts = Object.fromEntries(app.commands().map((c) => [c.id, c.shortcut]));
    expect(shortcuts).toMatchObject({ find: "⌘F", "find-replace": "⌥⌘F", "find-next": "⌘G", "find-previous": "⇧⌘G" });
    app.open("Ideas.md");
    for (const id of ["find", "find-replace", "find-next", "find-previous"]) expect(await app.runCommand(id)).toBe(true);
    expect(app.ui.notice).toBeNull();
  });
});


describe("saving before leaving", () => {
  test("switching vaults is cancelled if a note can't be saved and the user says no", async () => {
    const { backend, app } = await started();
    app.open("Ideas.md");
    const doc = app.docs.get("Ideas.md");
    await doc.load();
    let text = doc.loadedText;
    app.docs.attach("Ideas.md", { getText: () => text, replace: (t) => { text = t; } });
    text = "unsaved";
    app.docs.changed("Ideas.md");
    backend.failWrites = true;
    const asked = answerConfirm(app, false);
    expect(await app.openVault("/mock/Other")).toBe(false);
    expect(app.vault.info?.name).toBe("V");
    expect(await asked).toMatch(/Ideas/);
  });

  test("⇧⌘V is a command that pastes only the clipboard's text", async () => {
    const { backend, app } = await started();
    expect(app.commands().find((c) => c.id === "paste-plain")?.shortcut).toBe("⇧⌘V");
    expect(await app.runCommand("paste-plain")).toBe(true);
    expect(backend.plainPastes).toBe(1);
  });

  test("text that can't be saved is kept in the note's history before it can be discarded", async () => {
    const { backend, app } = await started();
    const doc = app.docs.get("Ideas.md");
    await doc.load();
    let text = doc.loadedText;
    app.docs.attach("Ideas.md", { getText: () => text, replace: (t) => { text = t; } });
    text = "couldn't be saved";
    app.docs.changed("Ideas.md");
    backend.failWrites = true;
    const asked = answerConfirm(app, true);
    await app.quit();
    await asked;
    const versions = await backend.noteHistory("Ideas.md");
    expect(await Promise.all(versions.map((v) => backend.noteVersion("Ideas.md", v.id)))).toContain("couldn't be saved");
  });

  test("a source file that can't be saved is kept too, and its history can be opened", async () => {
    const { backend, app } = await started({ "code/hello.py": "print(1)" });
    app.open("code/hello.py");
    await app.docs.get("code/hello.py").load();
    app.docs.edit("code/hello.py", () => "couldn't be saved");
    backend.failWrites = true;
    const asked = answerConfirm(app, true);
    await app.quit();
    await asked;
    const versions = await backend.noteHistory("code/hello.py");
    expect(await Promise.all(versions.map((v) => backend.noteVersion("code/hello.py", v.id)))).toContain("couldn't be saved");
    expect(app.paletteCommands().map((c) => c.id)).toContain("note-history");
  });

  test("quit saves everything, then exits", async () => {
    const { backend, app } = await started();
    await app.listenForQuit();
    const doc = app.docs.get("Ideas.md");
    await doc.load();
    let text = doc.loadedText;
    app.docs.attach("Ideas.md", { getText: () => text, replace: (t) => { text = t; } });
    text = "typed just before quitting";
    app.docs.changed("Ideas.md");
    backend.quitRequested();
    await vi.waitFor(() => expect(backend.exited).toBe(true));
    expect((await backend.readNote("Ideas.md")).text).toBe("typed just before quitting");
  });

  test("quit saves a notebook's outputs from a cell that just finished", async () => {
    const { backend, app } = await started();
    await app.listenForQuit();
    await backend.createNote("q.notebook", "");
    const id = app.notebooks.run("q.notebook", "python", "print(1)", 0);
    await vi.waitFor(() => expect(app.notebooks.get("q.notebook").cells[id].status).toBe("ok"));
    backend.quitRequested();
    await vi.waitFor(() => expect(backend.exited).toBe(true));
    expect(backend.outputs.has("q.notebook")).toBe(true);
  });

  test("a cancelled quit tells the shell", async () => {
    const { backend, app } = await started();
    const doc = app.docs.get("Ideas.md");
    await doc.load();
    app.docs.attach("Ideas.md", { getText: () => "x", replace: () => {} });
    app.docs.changed("Ideas.md");
    backend.failWrites = true;
    void answerConfirm(app, false);
    await app.quit();
    expect(backend.exited).toBe(false);
    expect(backend.quitCancels).toBe(1);
  });

  test("start attaches to the vault the shell has open (no reopen, no reindex)", async () => {
    const backend = new MockBackend({ "a.md": "" });
    await backend.openVault("/mock/V");
    const app = new Orchid(backend, { storage: memoryStorage() });
    await app.start();
    expect(app.vault.info?.name).toBe("V");
    expect(backend.opens).toBe(1);
  });
});

describe("markdown links", () => {
  test("resolve relative to the note; missing targets open nothing", async () => {
    const { backend, app } = await started({ "sub/A.md": "", "sub/Other.md": "", "Other.md": "" });
    await app.follow({ kind: "markdown", target: "Other.md" }, "sub/A.md");
    expect(app.workspace.activePath).toBe("sub/Other.md");
    await app.follow({ kind: "markdown", target: "../Other.md" }, "sub/A.md");
    expect(app.workspace.activePath).toBe("Other.md");
    await app.follow({ kind: "markdown", target: "new/Fresh.md" }, "sub/A.md");
    await app.follow({ kind: "markdown", target: "../../x.md" }, "sub/A.md");
    expect(app.workspace.activePath).toBe("Other.md");
    expect(backend.writes).toBe(0);
  });

  test("an encoded `#` is part of the name; a literal one starts the subpath", async () => {
    const { app } = await started({ "A.md": "", "C# notes.md": "", "Note.md": "x\n# Heading\n" });
    await app.follow({ kind: "markdown", target: "C%23%20notes.md" }, "A.md");
    expect(app.workspace.activePath).toBe("C# notes.md");
    await app.follow({ kind: "markdown", target: "Note.md#Heading" }, "A.md");
    expect(app.workspace.activeTab).toMatchObject({ path: "Note.md", reveal: { line: 1 } });
  });

  test("only they look beside the note first: ![[embeds]] go by vault path, like [[wikilinks]] (as in Obsidian)", async () => {
    // notes/img/pic.png is in the note's folder, which would win a match by name
    const { app } = await started({ "notes/img/Day.md": "", "notes/img/pic.png": "", "img/pic.png": "" });
    await app.follow({ kind: "markdown", target: "pic.png" }, "notes/img/Day.md");
    expect(app.workspace.activePath).toBe("notes/img/pic.png");
    await app.follow({ kind: "embed", target: "img/pic.png" }, "notes/img/Day.md");
    expect(app.workspace.activePath).toBe("img/pic.png");
    await app.follow({ kind: "wiki", target: "./pic.png" }, "notes/img/Day.md");
    expect(app.workspace.activePath).toBe("notes/img/pic.png");
    await app.follow({ kind: "wiki", target: "img/pic.png" }, "notes/img/Day.md");
    expect(app.workspace.activePath).toBe("img/pic.png");
  });
});

/** An open note with an editor whose text is `text`; `type` edits it. */
async function editing(app: Orchid, path: string) {
  const doc = app.docs.get(path);
  await doc.load();
  const editor = { text: doc.loadedText };
  app.docs.attach(path, { getText: () => editor.text, replace: (t) => (editor.text = t) });
  return {
    doc,
    editor,
    type(more: string) {
      editor.text += more;
      app.docs.changed(path);
    },
  };
}

/** A PDF on screen, as `PdfView` tracks it; `log` records what is asked of it. */
function fakePdf(log: string[], annotations = 0): PdfHandle {
  return {
    open: () => {},
    step: () => {},
    flush: async () => void log.push("flush"),
    discard: async () => void log.push("discard"),
    keep: () => void log.push("keep"),
    fileChanged: () => {},
    hold: () => {},
    page: () => 5,
    goTo: (n) => void log.push(`goTo ${n}`),
    pageTexts: async () => [],
    selection: () => null,
    text: async () => "",
    annotationCount: async () => annotations,
    clearAnnotations: async () => void log.push("clear"),
  };
}

describe("Clear all annotations", () => {
  test("asks first, naming how many, then clears the active PDF's", async () => {
    const { app } = await started({ "Paper.pdf": "%PDF" });
    app.open("Paper.pdf");
    const log: string[] = [];
    const untrack = trackPdf("Paper.pdf", fakePdf(log, 3));
    const kept = answerConfirm(app, false);
    await app.runCommand("clear-annotations");
    expect(await kept).toBe("Clear all 3 annotations? Paper.pdf ");
    expect(log).toEqual([]);
    const cleared = answerConfirm(app, true);
    await app.runCommand("clear-annotations");
    await cleared;
    expect(log).toEqual(["clear"]);
    untrack();
  });

  test("with none, says so without asking", async () => {
    const { app } = await started({ "Paper.pdf": "%PDF" });
    app.open("Paper.pdf");
    const log: string[] = [];
    const untrack = trackPdf("Paper.pdf", fakePdf(log));
    await app.runCommand("clear-annotations");
    expect(app.ui.confirm).toBeNull();
    expect(app.ui.notice?.text).toBe("No annotations to clear");
    expect(log).toEqual([]);
    untrack();
  });
});

describe("move clashes", () => {
  test("moving onto a file of the same name is refused, saying where", async () => {
    const { app } = await started({ "plan.md": "mine", "Projects/Plan.md": "theirs" });
    await expect(app.move("plan.md", "Projects")).rejects.toThrow("“Plan” already exists in Projects.");
    await expect(app.move("Projects/Plan.md", "")).rejects.toThrow("“plan” already exists at the top of the vault.");
    expect(app.vault.has("plan.md")).toBe(true);
  });

  test("moving several moves all it can, then says what didn't", async () => {
    const { app } = await started({ "a.md": "", "b.md": "", "c.md": "", "Projects/B.md": "" });
    await expect(app.moveAll(["a.md", "b.md", "c.md"], "Projects")).rejects.toThrow(
      "Moved 2 of 3. “B” already exists in Projects.",
    );
    expect(app.vault.has("Projects/a.md")).toBe(true);
    expect(app.vault.has("Projects/c.md")).toBe(true);
    expect(app.vault.has("b.md")).toBe(true);
  });
});

describe("renames save first", () => {
  test("a note with unsaved edits whose links a rename rewrites keeps both, without a conflict", async () => {
    const { backend, app } = await started();
    app.open("Home.md");
    const home = await editing(app, "Home.md");
    home.type(" typed just now"); // the autosave hasn't fired yet
    await app.rename("Ideas.md", "Thoughts");
    expect(home.doc.status).toBe("ready");
    expect(home.editor.text).toBe("[[Thoughts]] [[Missing]] typed just now");
    expect((await backend.readNote("Home.md")).text).toBe("[[Thoughts]] [[Missing]] typed just now");
  });

  test("notes whose links a rename couldn't update are named in a notice", async () => {
    const { backend, app } = await started();
    const renamePath = backend.renamePath.bind(backend);
    backend.renamePath = async (...args) => ({ ...(await renamePath(...args)), skipped: ["Home.md"] });
    await app.rename("Ideas.md", "Thoughts");
    expect(app.ui.notice?.text).toBe("Couldn't update the links in “Home”");
  });

  test("PDF highlights waiting to be saved are written before a rename or move", async () => {
    const { backend, app } = await started({ "Paper.pdf": "%PDF", "Folder/x.md": "" });
    const log: string[] = [];
    const untrack = trackPdf("Paper.pdf", fakePdf(log));
    const renamePath = backend.renamePath.bind(backend);
    backend.renamePath = async (...args) => {
      log.push("rename");
      return renamePath(...args);
    };
    await app.rename("Paper.pdf", "Article");
    await app.move("Article.pdf", "Folder");
    expect(log).toEqual(["flush", "rename", "flush", "rename"]);
    untrack();
  });

  test("deleting a PDF drops its unsaved highlights instead of saving them", async () => {
    const { backend, app } = await started({ "Paper.pdf": "%PDF", "Other.pdf": "%PDF" });
    const log: string[] = [];
    const others: string[] = [];
    const untrack = [trackPdf("Paper.pdf", fakePdf(log)), trackPdf("Other.pdf", fakePdf(others))];
    const deletePath = backend.deletePath.bind(backend);
    backend.deletePath = async (path) => {
      log.push("delete");
      return deletePath(path);
    };
    void answerConfirm(app, true);
    expect(await app.remove("Paper.pdf")).toBe(true);
    expect(log).toEqual(["discard", "delete"]);
    expect(others).toEqual([]);
    expect(app.ui.notice).toBeNull();
    for (const u of untrack) u();
  });

  test("a PDF whose delete fails saves its highlights again", async () => {
    const { backend, app } = await started({ "Paper.pdf": "%PDF" });
    const log: string[] = [];
    const untrack = trackPdf("Paper.pdf", fakePdf(log));
    backend.deletePath = async () => Promise.reject(new Error("no permission"));
    void answerConfirm(app, true);
    await expect(app.remove("Paper.pdf")).rejects.toThrow("no permission");
    expect(log).toEqual(["discard", "keep"]);
    untrack();
  });
});

describe("working beside a PDF", () => {
  const NOTEBOOK = "---\nlanguage: python\n---\n\n# Chapter 9\n\n```python\nx = 1\n```\n";
  /** The notebook in the active pane with the PDF in a pane beside it. */
  async function beside() {
    const { app } = await started({ "Book.pdf": "%PDF", "nb.notebook": NOTEBOOK, "Other.md": "o" });
    app.open("Book.pdf");
    app.workspace.splitNewTab(app.workspace.activePane, "right");
    app.open("nb.notebook");
    return app;
  }

  test("following a link to a PDF showing in another pane turns that one, and leaves the notebook tab alone", async () => {
    const app = await beside();
    const log: string[] = [];
    const untrack = trackPdf("Book.pdf", fakePdf(log));
    await app.follow({ kind: "wiki", target: "Book.pdf#page=3" }, "nb.notebook");
    expect(app.workspace.activePath).toBe("nb.notebook");
    expect(app.workspace.panes.flatMap((p) => p.tabs).filter((t) => t.path === "Book.pdf")).toHaveLength(1);
    expect(app.workspace.panes.flatMap((p) => p.tabs).find((t) => t.path === "Book.pdf")?.page).toBe(3);
    expect(log).toEqual(["goTo 3"]);
    app.open("Book.pdf", { page: 9, reuse: true });
    expect(log).toEqual(["goTo 3", "goTo 9"]);
    untrack();
  });

  test("a citation to a PDF showing nowhere opens a new tab rather than replacing the notebook", async () => {
    const app = await beside();
    app.open("Other.md", { reuse: true });
    expect(app.workspace.panes.flatMap((p) => p.tabs).map((t) => t.path).sort()).toEqual(["Book.pdf", "Other.md", "nb.notebook"]);
  });

  test("next and previous page in the PDF beside need a PDF showing in another pane", async () => {
    const app = await beside();
    const log: string[] = [];
    const untrack = trackPdf("Book.pdf", fakePdf(log));
    expect(app.paletteCommands().map((c) => c.id)).toEqual(expect.arrayContaining(["pdf-next-page-beside", "pdf-previous-page-beside", "show-in-pdf-beside"]));
    expect(app.shortcut("pdf-next-page-beside")).toBe("⌥⇧⌘↓");
    await app.runCommand("pdf-next-page-beside");
    await app.runCommand("pdf-previous-page-beside");
    expect(log).toEqual(["goTo 6", "goTo 4"]);
    expect(app.workspace.activePath).toBe("nb.notebook");
    untrack();
    // Alone in one pane, there is nothing beside.
    const { app: alone } = await started({ "Book.pdf": "%PDF", "nb.notebook": NOTEBOOK });
    alone.open("nb.notebook");
    expect(alone.paletteCommands().map((c) => c.id)).not.toContain("pdf-next-page-beside");
    expect(alone.paletteCommands().map((c) => c.id)).not.toContain("show-in-pdf-beside");
  });

  test("Show in PDF beside says so when the heading isn't in the book", async () => {
    const app = await beside();
    const untrack = trackPdf("Book.pdf", fakePdf([]));
    await app.showInPdfBeside("Nothing like it");
    expect(app.ui.notice?.text).toBe("Not found in the PDF");
    untrack();
  });

  test("the notebook beside is found only from another pane", async () => {
    const app = await beside();
    expect(app.notebookBeside).toBeNull();
    app.workspace.activePane = app.workspace.panes.find((p) => p.tabs.some((t) => t.path === "Book.pdf"))!.id;
    expect(app.notebookBeside).toBe("nb.notebook");
  });
});

describe("shortcuts behind dialogs", () => {
  test("while an overlay is open, ⌘W closes it and other commands leave the tabs alone", async () => {
    const { app } = await started();
    app.open("Home.md");
    await app.runCommand("quick-open");
    await app.runCommand("new-note");
    await app.runCommand("new-tab");
    await app.runCommand("split-right");
    expect(app.workspace.panes.map((p) => p.tabs.map((t) => t.path))).toEqual([["Home.md"]]);
    expect(app.vault.has("Untitled.md")).toBe(false);
    expect(app.ui.overlay?.kind).toBe("switcher");
    await app.runCommand("command-palette"); // opening an overlay replaces it
    expect(app.ui.overlay?.kind).toBe("palette");
    await app.runCommand("close-tab");
    expect(app.ui.overlay).toBeNull();
    expect(app.workspace.openPaths).toEqual(["Home.md"]);
  });

  test("while Orchid asks a question, commands wait (a second question would answer the first)", async () => {
    const { app } = await started();
    app.open("Home.md");
    const asked = app.confirm({ title: "Delete note?", items: ["Home.md"], okLabel: "Delete" });
    await app.runCommand("close-tab");
    await app.runCommand("new-note");
    await app.runCommand("quick-open");
    await app.runCommand("delete-note");
    expect(app.ui.confirm?.title).toBe("Delete note?");
    expect(app.ui.overlay).toBeNull();
    expect(app.workspace.openPaths).toEqual(["Home.md"]);
    expect(app.vault.has("Untitled.md")).toBe(false);
    app.answerConfirm(true);
    expect(await asked).toBe(true);
  });

  test("quitting still works behind a question", async () => {
    const { backend, app } = await started();
    void app.confirm({ title: "Delete note?", items: ["Home.md"], okLabel: "Delete" });
    await app.runCommand("quit");
    expect(backend.exited).toBe(true);
  });
});

describe("letting go of what no tab can show", () => {
  test("a note that falls out of every tab's history is released, with its sessions", async () => {
    const { backend, app } = await started({ "A.md": "", "B.md": "", "C.md": "" });
    app.open("A.md");
    app.open("B.md");
    await app.docs.get("B.md").load();
    app.notebooks.run("B.md", "python", "x = 1", 0);
    app.navigate(-1); // showing A, B ahead
    await Promise.resolve();
    expect(app.docs.loaded()).toContain("B.md"); // can still go forward to it
    expect(backend.sessionsClosed).not.toContain("B.md");
    app.open("C.md"); // a new step drops B
    await vi.waitFor(() => expect(app.docs.loaded()).not.toContain("B.md"));
    expect(backend.sessionsClosed).toContain("B.md");
  });

  test("closing a tab keeps what other tabs can go back to", async () => {
    const { backend, app } = await started({ "A.md": "", "B.md": "", "C.md": "" });
    app.open("A.md");
    app.notebooks.run("A.md", "python", "x = 1", 0);
    const a = app.docs.get("A.md");
    await a.load();
    app.open("B.md"); // A is behind B
    app.open("C.md", { newTab: true });
    await app.closeTab(app.workspace.activeTab!.id);
    expect(app.docs.get("A.md")).toBe(a);
    expect(backend.sessionsClosed).not.toContain("A.md");
  });

  test("deleting a note ends its sessions, also when only a tab's history had it", async () => {
    const { backend, app } = await started({ "A.md": "", "B.md": "", "C.md": "" });
    app.open("A.md");
    app.notebooks.run("A.md", "python", "x = 1", 0);
    app.open("B.md"); // A is behind B
    app.open("C.md", { newTab: true });
    app.notebooks.run("C.md", "python", "x = 1", 0);
    void answerConfirm(app, true);
    await app.remove("A.md");
    expect(backend.sessionsClosed).toContain("A.md");
    void answerConfirm(app, true);
    await app.remove("C.md");
    expect(backend.sessionsClosed).toContain("C.md");
  });

  test("unsaved edits of a released note are saved first", async () => {
    const { backend, app } = await started({ "A.md": "", "B.md": "", "C.md": "" });
    app.open("A.md");
    app.open("B.md");
    const b = app.docs.get("B.md");
    await b.load();
    const detach = app.docs.attach("B.md", { getText: () => "edited", replace: () => {} });
    app.docs.changed("B.md");
    detach();
    app.navigate(-1);
    app.open("C.md");
    await vi.waitFor(() => expect(app.docs.loaded()).not.toContain("B.md"));
    expect((await backend.readNote("B.md")).text).toBe("edited");
  });

});

describe("the terminal tab", () => {
    test("the Terminal command opens the terminal tab and goes back", async () => {
      const { app } = await started({ "a.md": "A" });
      app.open("a.md");
      await app.runCommand("toggle-terminal");
      expect(app.workspace.activePath).toBe(TERMINAL_PATH);
      await app.runCommand("toggle-terminal");
      expect(app.workspace.activePath).toBe("a.md");
    });

    test("the terminal tab is restored with the workspace", async () => {
      const { app, backend, storage } = await started({ "a.md": "A" });
      app.open("a.md");
      await app.runCommand("toggle-terminal");
      app.saveWorkspace();
      const again = new Orchid(backend, { storage });
      await again.openVault("/mock/V");
      expect(again.workspace.openPaths).toContain(TERMINAL_PATH);
    });

    test("the terminal tab is never a recent file or copilot context", async () => {
      const { app } = await started({ "a.md": "A" });
      app.open("a.md");
      await app.runCommand("toggle-terminal");
      expect(app.recentPaths()).not.toContain(TERMINAL_PATH);
      expect(app.copilot.activeContext).toBeNull();
    });

    test("the Terminal command is in the palette for a note, a PDF and no file", async () => {
      const { app } = await started({ "a.md": "A", "b.pdf": "" });
      expect(app.paletteCommands().map((c) => c.id)).toContain("toggle-terminal");
      for (const p of ["a.md", "b.pdf"]) {
        app.open(p);
        expect(app.paletteCommands().map((c) => c.id)).toContain("toggle-terminal");
      }
      await app.runCommand("toggle-terminal");
      const ids = app.paletteCommands().map((c) => c.id);
      expect(ids).toContain("toggle-terminal");
      expect(ids).not.toContain("rename-note");
    });

  test("⌘L opens the copilot sidebar, focuses its box when the caret is elsewhere, and closes it from the box", async () => {
    const { app } = await started();
    await app.runCommand("toggle-copilot");
    expect(app.copilotPlace.open).toBe(true);
    const asked = app.copilot.focusAsked;
    await app.runCommand("toggle-copilot");
    expect([app.copilotPlace.open, app.copilot.focusAsked]).toEqual([true, asked + 1]);
    const box = document.body.appendChild(Object.assign(document.createElement("div"), { tabIndex: 0 }));
    box.dataset.copilot = "";
    box.focus();
    await app.runCommand("toggle-copilot");
    expect(app.copilotPlace.open).toBe(false);
    box.remove();
  });

  test("the copilot floats by default and docks again, opening it either way, and remembers its corner and size", async () => {
    const storage = memoryStorage();
    const { app } = await openApp({ "a.md": "A" }, { storage });
    expect(app.copilotPlace.mode).toBe("float");
    await app.runCommand("float-copilot");
    expect([app.copilotPlace.mode, app.copilotPlace.open]).toEqual(["side", true]);
    await app.runCommand("float-copilot");
    expect(app.copilotPlace.mode).toBe("float");
    app.copilotPlace.window.place("tl");
    app.copilotPlace.window.resize(10, 5000, true);
    expect([app.copilotPlace.window.width, app.copilotPlace.window.height]).toEqual([300, 1600]);
    const again = await openApp({ "a.md": "A" }, { storage });
    expect([again.app.copilotPlace.mode, again.app.copilotPlace.window.corner, again.app.copilotPlace.window.width]).toEqual(["float", "tl", 300]);
    await again.app.runCommand("float-copilot");
    expect([again.app.copilotPlace.mode, again.app.copilotPlace.open]).toEqual(["side", true]);
  });

  test("the copilot opens as a tab, remembers it, and saves/runs HTML blocks live", async () => {
    const storage = memoryStorage();
    const { app } = await openApp({ "a.md": "A" }, { storage });
    expect(app.copilotPlace.mode).toBe("float");
    await app.runCommand("fullscreen-copilot");
    expect([app.copilotPlace.mode, app.copilotPlace.open]).toEqual(["tab", true]);
    expect(app.workspace.activePath).toBe(COPILOT_PATH);
    expect(app.recentPaths()).not.toContain(COPILOT_PATH);

    const again = await openApp({ "a.md": "A" }, { storage });
    expect(again.app.copilotPlace.mode).toBe("tab");
    expect(again.app.workspace.openPaths).toContain(COPILOT_PATH);

    // Docking closes the Copilot tab and exits tab mode cleanly.
    again.app.moveCopilot("side");
    expect(again.app.copilotPlace.mode).toBe("side");
    expect(again.app.workspace.openPaths).not.toContain(COPILOT_PATH);

    // Closing the Copilot tab directly closes Copilot.
    await again.app.runCommand("fullscreen-copilot");
    const copilotTab = again.app.workspace.panes.flatMap((p) => p.tabs).find((t) => t.path === COPILOT_PATH)!;
    await again.app.closeTab(copilotTab.id);
    expect([again.app.copilotPlace.mode, again.app.copilotPlace.open]).toEqual(["side", false]);

    // Saving and running an HTML block creates the file, opens it, and sets the live preview.
    const path = await again.app.saveAndRunHtml("<!doctype html><html><head><title>3D Car</title></head><body></body></html>", "html");
    expect(path).toBe("3D Car.html");
    expect(again.app.vault.has("3D Car.html")).toBe(true);
    expect(again.app.copilotPlace.preview.path).toBe("3D Car.html");
    expect(again.app.workspace.activePath).toBe("3D Car.html");

    // Renaming or removing the file updates or clears the live preview.
    await again.app.rename("3D Car.html", "Sports Car");
    expect(again.app.copilotPlace.preview.path).toBe("Sports Car.html");
    await again.backend.deletePath("Sports Car.html");
    expect(again.app.copilotPlace.preview.path).toBeNull();
  });

  test("multiple independent copilot tabs can run concurrently and close independently", async () => {
    const storage = memoryStorage();
    const { app } = await openApp({ "a.md": "A" }, { storage });
    await app.runCommand("new-copilot-tab");
    const firstPath = app.workspace.activePath!;
    await app.runCommand("new-copilot-tab");
    const secondPath = app.workspace.activePath!;

    expect(firstPath).not.toBe(secondPath);
    expect(app.workspace.copilotTabPaths).toEqual([firstPath, secondPath]);

    const c1 = app.copilotFor(firstPath)!;
    const c2 = app.copilotFor(secondPath)!;
    expect(c1).toBeTruthy();
    expect(c2).toBeTruthy();
    expect(c1).not.toBe(c2);

    // Each tab has independent draft state.
    c1.draft = "First question";
    c2.draft = "Second question";
    expect(c1.draft).toBe("First question");
    expect(c2.draft).toBe("Second question");

    // Closing one extra copilot tab disposes only that tab; the other stays open.
    const tab1 = app.workspace.panes.flatMap((p) => p.tabs).find((t) => t.path === firstPath)!;
    await app.closeTab(tab1.id);
    expect(app.copilotFor(firstPath)).toBeNull();
    expect(app.copilotFor(secondPath)).toBe(c2);
    expect(app.workspace.copilotTabPaths).toEqual([secondPath]);
  });

  test("a layout saved with the copilot sidebar open opens it", async () => {
    const storage = memoryStorage();
    storage.setItem("orchid:layout", JSON.stringify({ leftWidth: 260, leftOpen: true, leftTab: "files", rightWidth: 380, rightOpen: true, rightTab: "copilot" }));
    const { app } = await openApp({ "a.md": "A" }, { storage });
    expect(app.copilotPlace.open).toBe(true);
  });

  test("Ask Copilot and New chat open the copilot sidebar", async () => {
    const { app } = await started();
    await app.runCommand("new-copilot-chat");
    expect(app.copilotPlace.open).toBe(true);
    app.copilotPlace.hide();
    app.askCopilot();
    expect(app.copilotPlace.open).toBe(true);
  });

  test("Save (⌘S) lints and formats the active editable note before flushing to disk", async () => {
    const { backend, app } = await started({ "Plan.md": "Goals\n## Next\nmore" });
    app.open("Plan.md");
    const doc = app.docs.get("Plan.md");
    await doc.load();
    const view = new EditorView({
      state: EditorState.create({ doc: doc.text() }),
      dispatch: (tr) => {
        view.update([tr]);
        if (tr.docChanged) app.docs.changed("Plan.md");
      },
    });
    const untrack = trackEditor(view, () => "Plan.md");
    const detach = app.docs.attach("Plan.md", {
      getText: () => view.state.doc.toString(),
      replace: () => {},
    });
    try {
      await app.runCommand("save");
      expect(view.state.doc.toString()).toBe("Goals\n\n## Next\n\nmore");
      expect((await backend.readNote("Plan.md")).text).toBe("Goals\n\n## Next\n\nmore");
    } finally {
      untrack();
      detach();
      view.destroy();
    }
  });
});

describe("updating Orchid", () => {
  test("a newer release is installed and offered as Restart to update; restarting saves first", async () => {
    const { backend, app } = await openApp({ "a.md": "" });
    const offered = () => app.paletteCommands().some((c) => c.id === "restart-to-update");
    expect(offered()).toBe(false);
    await app.runCommand("check-for-updates");
    expect(app.ui.notice?.text).toBe("Orchid is up to date");

    backend.update = "0.2.0";
    await app.updateOrchid(true);
    expect(backend.installedUpdate).toBe("0.2.0");
    expect(app.ui.notice?.text).toBe("Orchid 0.2.0 is ready: restart to use it");
    expect(offered()).toBe(true);
    await app.runCommand("restart-to-update");
    expect(backend.restarted).toBe(true);
  });

  test("the quiet check after launch says nothing when there's no update or it fails", async () => {
    const { backend, app } = await openApp({ "a.md": "" });
    const notice = () => app.ui.notice?.text ?? null;
    app.ui.notice = null;
    await app.updateOrchid(true);
    backend.installUpdate = async () => {
      throw new Error("offline");
    };
    await app.updateOrchid(true);
    expect(notice()).toBeNull();
    await app.updateOrchid();
    expect(notice()).toBe("Couldn't check for updates: offline");
  });
});

test("Jupyter import keeps outputs and export uses live text without replacing the source", async () => {
  const source = JSON.stringify({ cells: [{
    cell_type: "code", source: "plot()", execution_count: 2,
    outputs: [{ output_type: "display_data", data: { "image/png": "YWJj" } }],
  }] });
  const { app, backend } = await started({ "Plot.ipynb": source });
  await app.importJupyter("Plot.ipynb");
  const path = "Plot.notebook";
  expect(app.workspace.activePath).toBe(path);
  expect(JSON.parse((await backend.loadOutputs(path))!).cells[0].count).toBe(2);
  await app.docs.get(path).load();
  const text = "Unsaved heading\n\n" + (await backend.readNote(path)).text;
  const detach = app.docs.attach(path, { getText: () => text, replace: () => {} });
  try {
    await app.exportJupyter();
    expect((await backend.readNote("Plot.ipynb")).text).toBe(source);
    const { cells } = JSON.parse((await backend.readNote("Plot 1.ipynb")).text);
    expect(cells[0].source.join("")).toContain("Unsaved heading");
    expect(cells[1].outputs[0].data["image/png"]).toBe("YWJj");
  } finally {
    detach();
  }
});
