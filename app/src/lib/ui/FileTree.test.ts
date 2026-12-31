import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Orchid } from "../app.svelte";
import FileTree from "./FileTree.svelte";
import { liveVault } from "./FileTree.fixture.svelte";
import { loadPdfPane, openPdfAhead } from "./pdfLoader";
import { loadEditor, loadNotebook } from "../editor/loader";
import { trackEditor } from "../editor/active";
import type { EditorView } from "@codemirror/view";

vi.mock("./pdfLoader", () => ({ loadPdfPane: vi.fn(async () => ({})), openPdfAhead: vi.fn() }));
vi.mock("../editor/loader", () => ({ loadEditor: vi.fn(async () => ({})), loadNotebook: vi.fn(async () => {}) }));

const row = (path: string, kind: string, depth: number, expanded = false, pos = 1, size = 1) => ({ path, name: path.split("/").pop()!, kind, depth, expanded, pos, size });
const ROWS = [
  row("Projects", "folder", 0, true),
  row("Projects/plan.md", "note", 1),
  row("Archive", "folder", 0),
  row("readme.md", "note", 0),
];

// A test that mounts the component first pays for the cold start (Svelte's
// runtime, jsdom's style lookups on focus): about 130 ms alone, but seconds
// under a busy full-suite run, past vitest's 5 s default. More time, same checks.
const MOUNTING = { timeout: 30_000 };

let view: ReturnType<typeof mount> | null = null;

beforeAll(() => {
  // bind:clientHeight needs it; jsdom has none.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

function setup(activePath: string | null = null, rows = ROWS) {
  const vault = liveVault(rows);
  const app = {
    docs: { get: vi.fn(() => ({ load: vi.fn() })) },
    vault: Object.assign(vault, {
      kind: (p: string) => vault.rows.find((r) => r.path === p)?.kind,
      has: (p: string) => vault.rows.some((r) => r.path === p),
      toggle: vi.fn(),
      fileCount: (p: string) => (p === "Empty" ? 0 : 3),
      showsHidden: vi.fn(() => false),
      toggleHidden: vi.fn(async () => {}),
    }),
    workspace: { activePath },
    icons: { color: () => null, get: () => null, has: () => false },
    locked: { has: () => false },
    ui: { fileDrag: null },
    fontSizes: { interface: 13, file: 15, code: 15 },
    settings: { values: { defaultView: "edit" } },
    open: vi.fn(),
    notify: vi.fn(),
    backend: { folderLock: vi.fn(async () => false) },
    setFolderLocked: vi.fn(async () => {}),
    chooseWebsiteUrl: vi.fn(),
    newNote: vi.fn(async () => {}),
    renamedPath: (path: string, name: string) => (vault.rows.find((r) => r.path === path)?.kind === "folder" ? name : `${name}.md`),
    // As the app does: the tree has the new name before the rename resolves.
    rename: vi.fn(async (path: string, name: string) => {
      vault.rows = vault.rows.map((r) => (r.path === path ? { ...r, path: r.kind === "folder" ? name : `${name}.md`, name } : r));
    }),
  };
  view = mount(FileTree, { target: document.body, props: { app: app as unknown as Orchid } });
  flushSync();
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button.row")].find((b) => b.getAttribute("aria-label") === name)!;
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    flushSync();
    await tick();
  };
  const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim();
  return { app, button, press, focused };
}

afterEach(() => {
  if (view) unmount(view);
  view = null;
  document.body.innerHTML = "";
});

describe("FileTree keys", MOUNTING, () => {
  it("is one tab stop: the open file's row", () => {
    const { button } = setup("readme.md");
    const stops = [...document.querySelectorAll<HTMLButtonElement>("button.row")].filter((b) => b.tabIndex === 0);
    expect(stops).toEqual([button("readme.md")]);
  });

  it("keeps the keyboard's row in the DOM when it's out of view", () => {
    const many = Array.from({ length: 200 }, (_, i) => row(`note ${i}.md`, "note", 0));
    const { button } = setup("note 150.md", many);
    expect(button("note 150.md")?.tabIndex).toBe(0);
    expect(button("note 100.md")).toBeUndefined();
  });

  it("moves between rows with the arrows", async () => {
    const { button, press, focused } = setup();
    button("Projects").focus();
    await press("ArrowDown");
    expect(focused()).toBe("plan.md");
    await press("ArrowDown");
    expect(focused()).toBe("Archive");
    await press("ArrowUp");
    expect(focused()).toBe("plan.md");
    expect(button("plan.md").tabIndex).toBe(0);
    expect(button("Projects").tabIndex).toBe(-1);
  });

  it("goes up to the folder on ArrowLeft and opens a closed one on ArrowRight", async () => {
    const { app, button, press, focused } = setup();
    button("plan.md").focus();
    await press("ArrowLeft");
    expect(focused()).toBe("Projects");
    await press("ArrowLeft");
    expect(app.vault.toggle).toHaveBeenLastCalledWith("Projects");
    button("Archive").focus();
    await press("ArrowRight");
    expect(app.vault.toggle).toHaveBeenLastCalledWith("Archive");
  });

  it("opens a file, or a folder, on Enter", async () => {
    const { app, button, press } = setup();
    button("readme.md").focus();
    await press("Enter");
    expect(app.open).toHaveBeenCalledWith("readme.md", { newTab: false });
    await press("Enter", { metaKey: true });
    expect(app.open).toHaveBeenLastCalledWith("readme.md", { newTab: true });
    button("Archive").focus();
    await press("Enter");
    expect(app.vault.toggle).toHaveBeenCalledWith("Archive");
  });

  it("opens the row's menu from the keyboard, with focus on its first item", async () => {
    const { button, press, focused } = setup();
    button("Archive").focus();
    await press("F10", { shiftKey: true });
    expect(focused()).toBe("New note");
    await press("Escape");
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(focused()).toBe("Archive");
  });

  it("offers new notes and folders on folders only, not on files", async () => {
    const { button, press, focused } = setup();
    button("readme.md").focus();
    await press("F10", { shiftKey: true });
    expect(focused()).toBe("Rename");
    const items = [...document.querySelectorAll("[role=menuitem]")].map((b) => b.textContent);
    expect(items).not.toContain("New note");
    expect(items).not.toContain("New folder");
    expect(items).not.toContain("New source file");
    expect(items).toContain("Open in new window");
  });

  const createItems = ["New note", "New source file", "New drawing", "New notebook", "New language", "New website", "New folder"];

  it("offers group deletion when daily notes is picked with another row", async () => {
    const rows = [row("daily notes", "folder", 0), row("readme.md", "note", 0)];
    const { button } = setup(null, rows);
    button("readme.md").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button("daily notes").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
    flushSync();
    button("daily notes").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    await tick();
    await vi.waitFor(() => {
      const items = [...document.querySelectorAll("[role=menuitem]")].map((b) => b.textContent);
      expect(items).toEqual([...createItems, "Delete 2 items"]);
    });
  });

  it("offers Show hidden on folder right-click and root right-click", async () => {
    const { app, button } = setup(null, [row("Books", "folder", 0), row("Books/.pdf", "folder", 1), row(".git", "folder", 0)]);
    button("Books").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await tick();
    const folderItems = [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    const showHidden = folderItems.find((b) => b.textContent === "Show hidden");
    expect(showHidden).toBeDefined();
    showHidden!.click();
    expect(app.vault.toggleHidden).toHaveBeenCalledWith("Books");

    // Empty tree right-click offers Show hidden for the vault root.
    document.querySelector("nav.tree")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await tick();
    const rootItems = [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    const rootShowHidden = rootItems.find((b) => b.textContent === "Show hidden");
    expect(rootShowHidden).toBeDefined();
    rootShowHidden!.click();
    expect(app.vault.toggleHidden).toHaveBeenCalledWith("");

    // Right-clicking a hidden folder skips folderLock, and it can be deleted.
    app.backend.folderLock.mockClear();
    button(".pdf").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await tick();
    expect(app.backend.folderLock).not.toHaveBeenCalled();
    const hiddenItems = [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].map((b) => b.textContent);
    expect(hiddenItems).toContain("Copy path");
    expect(hiddenItems).toContain("Delete");

    // What Orchid or version control keeps can't be.
    button(".git").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await tick();
    const gitItems = [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].map((b) => b.textContent);
    expect(gitItems).toContain("Copy path");
    expect(gitItems).not.toContain("Delete");
  });
});

describe("FileTree", MOUNTING, () => {
  it("rings the right-clicked row until its menu closes", async () => {
    const { button } = setup();
    const ringed = () => [...document.querySelectorAll(".row.menu-open")].map((r) => r.getAttribute("aria-label"));
    for (const name of ["Archive", "readme.md"]) {
      button(name).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await tick();
      expect(ringed()).toEqual([name]);
    }
    window.dispatchEvent(new MouseEvent("click"));
    await tick();
    expect(ringed()).toEqual([]);
  });

  it("shows file names without their extension, keeping it in the accessible name", () => {
    const { button } = setup(null, [row("brief.pdf", "file", 0)]);
    expect(button("brief.pdf").querySelector(".name")?.textContent).toBe("brief");
  });

  it("focuses a clicked folder, so the keys go on from it", async () => {
    const { button, press, focused } = setup();
    button("Archive").click();
    expect(focused()).toBe("Archive");
    await press("ArrowDown");
    expect(focused()).toBe("readme.md");
  });

  it("⌘-click picks rows without opening them, ⌘-clicking again unpicks one", async () => {
    const { app, button } = setup();
    const picked = (name: string) => button(name).classList.contains("picked");
    const cmdClick = (name: string) => {
      button(name).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      flushSync();
    };

    cmdClick("plan.md");
    cmdClick("Archive");
    // Neither opened: the file wasn't opened, nor the folder toggled.
    expect(app.open).not.toHaveBeenCalled();
    expect(app.vault.toggle).not.toHaveBeenCalled();
    expect(picked("plan.md")).toBe(true);
    expect(picked("Archive")).toBe(true);
    expect(picked("Projects")).toBe(false);

    // ⌘-clicking Archive again unpicks it, leaving the other two picked.
    cmdClick("Archive");
    cmdClick("readme.md");
    expect(app.open).not.toHaveBeenCalled();
    expect(picked("Archive")).toBe(false);
    expect(picked("plan.md")).toBe(true);
    expect(picked("readme.md")).toBe(true);

    // The picked rows delete together from their menu.
    button("plan.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    await tick();
    const items = [...document.querySelectorAll("[role=menuitem]")].map((b) => b.textContent);
    expect(items).toContain("Delete 2 items");
  });

  it("⌘-shift-click adds a range to the picked rows", () => {
    const { button } = setup();
    const picked = (name: string) => button(name).classList.contains("picked");
    button("plan.md").click();
    button("readme.md").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true, shiftKey: true }));
    flushSync();
    expect(picked("plan.md")).toBe(true);
    expect(picked("Archive")).toBe(true);
    expect(picked("readme.md")).toBe(true);
    expect(picked("Projects")).toBe(false);
  });

  it("leaves focus to the editor when a file is clicked", () => {
    const { button } = setup("readme.md");
    const dom = document.body.appendChild(document.createElement("div"));
    const editor = { dom, focus: vi.fn() };
    const untrack = trackEditor(editor as unknown as EditorView, () => "readme.md");
    try {
      const field = document.body.appendChild(document.createElement("input"));
      field.focus();
      // Not the open one: its editor, made anew, takes focus itself.
      button("plan.md").click();
      expect(document.activeElement).toBe(field);
      expect(editor.focus).not.toHaveBeenCalled();
      // The open one: its editor isn't made again, so it's given focus.
      button("readme.md").click();
      expect(document.activeElement).not.toBe(button("readme.md"));
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      untrack();
    }
  });

  it("tells screen readers where each row is, though only some are drawn", () => {
    const many = Array.from({ length: 200 }, (_, i) => row(`note ${i}.md`, "note", 0, false, i + 2, 201));
    setup(null, [row("Projects", "folder", 0, true, 1, 201), row("Projects/a.md", "note", 1), ...many]);
    const items = [...document.querySelectorAll("[role=tree] > [role=treeitem]")];
    expect(items.length).toBeLessThan(202);
    const attrs = (el: Element) => ["aria-level", "aria-posinset", "aria-setsize"].map((a) => el.getAttribute(a));
    expect(attrs(items[0])).toEqual(["1", "1", "201"]);
    expect(items[0].getAttribute("aria-expanded")).toBe("true");
    expect(attrs(items[1])).toEqual(["2", "1", "1"]);
    expect(attrs(items[2])).toEqual(["1", "2", "201"]);
  });

  it("focuses the row under its new name after a rename with Enter", async () => {
    const { app, button, press, focused } = setup();
    button("readme.md").focus();
    await press("F10", { shiftKey: true });
    expect(focused()).toBe("Rename");
    await press("Enter");
    const input = document.querySelector<HTMLInputElement>("input.rename")!;
    expect(document.activeElement).toBe(input);
    input.value = "notes";
    await press("Enter");
    await vi.waitFor(() => expect(focused()).toBe("notes"));
    expect(app.rename).toHaveBeenCalledWith("readme.md", "notes");
  });

  it("pastes into the name being edited from its right-click menu, one line, still renaming", async () => {
    const { app, button, press, focused } = setup();
    vi.stubGlobal("navigator", { clipboard: { readText: async () => "Pasted\nname" } });
    button("readme.md").focus();
    await press("F10", { shiftKey: true });
    expect(focused()).toBe("Rename");
    await press("Enter");
    const input = document.querySelector<HTMLInputElement>("input.rename")!;
    input.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    const paste = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Edit name"] button')].find((b) => b.textContent === "Paste")!;
    paste.click();
    await vi.waitFor(() => expect(input.value).toBe("Pasted name"));
    expect(document.activeElement).toBe(input);
    expect(app.rename).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("focuses a renamed folder whose name has a dot, under its new name", async () => {
    const { button, press, focused } = setup(null, [row("v1.2", "folder", 0), row("readme.md", "note", 0)]);
    button("v1.2").focus();
    await press("F10", { shiftKey: true });
    for (let i = 0; i < 7; i++) await press("ArrowDown");
    expect(focused()).toBe("Rename");
    await press("Enter");
    const input = document.querySelector<HTMLInputElement>("input.rename")!;
    input.value = "v2.0";
    await press("Enter");
    await vi.waitFor(() => expect(focused()).toBe("v2.0"));
  });
});

it("starts the relevant viewer on primary press without opening the file", MOUNTING, () => {
  const { app, button } = setup(null, [
    row("Paper.pdf", "attachment", 0),
    row("Notes.md", "note", 0),
    row("Lab.notebook", "note", 0),
    row("Folder.md", "folder", 0),
  ]);
  const down = (name: string, buttonNumber = 0) =>
    button(name).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: buttonNumber }));
  down("Paper.pdf", 2);
  down("Folder.md");
  expect(loadPdfPane).not.toHaveBeenCalled();
  expect(loadEditor).not.toHaveBeenCalled();
  down("Paper.pdf");
  expect(loadPdfPane).toHaveBeenCalledTimes(1);
  expect(openPdfAhead).toHaveBeenCalledTimes(1);
  expect(app.docs.get).not.toHaveBeenCalled();
  down("Notes.md");
  expect(loadEditor).toHaveBeenCalledTimes(1);
  down("Lab.notebook");
  expect(loadNotebook).toHaveBeenCalledTimes(1);
  expect(app.open).not.toHaveBeenCalled();
});

it("loads what a file needs once the pointer rests on it, not as it passes over", MOUNTING, () => {
  vi.useFakeTimers();
  try {
    const { app, button } = setup(null, [row("Paper.pdf", "attachment", 0), row("Notes.md", "note", 0)]);
    vi.mocked(loadPdfPane).mockClear();
    vi.mocked(loadEditor).mockClear();
    const point = (name: string, type: string) => button(name).dispatchEvent(new PointerEvent(type));
    point("Paper.pdf", "pointerenter");
    vi.advanceTimersByTime(20);
    point("Paper.pdf", "pointerleave");
    point("Notes.md", "pointerenter");
    vi.advanceTimersByTime(100);
    expect(loadPdfPane).not.toHaveBeenCalled();
    expect(loadEditor).toHaveBeenCalledTimes(1);
    expect(openPdfAhead).not.toHaveBeenCalled();
    expect(app.docs.get).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

describe("FileTree folder rows", MOUNTING, () => {
  it("has no tooltips", () => {
    setup();
    expect(document.querySelector("[title]")).toBeNull();
  });

  it("counts a folder's files, and has no count on a file", () => {
    const { button } = setup();
    expect(button("Archive").querySelector(".count")!.textContent).toBe("3");
    expect(button("readme.md").querySelector(".count")).toBeNull();
  });

  it("opens a folder's menu whole, so it doesn't grow under the pointer", () => {
    const { button } = setup();
    button("Archive").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    const items = [...document.querySelectorAll("[role=menuitem]")].map((m) => m.textContent);
    expect(items).toContain("Lock folder");
    expect(items.at(-1)).toBe("Delete");
  });

  it("has no count on an empty folder", () => {
    const { button } = setup(null, [row("Empty", "folder", 0)]);
    expect(button("Empty").querySelector(".count")).toBeNull();
  });

  it("has no count on a hidden folder", () => {
    const { button } = setup(null, [row(".git", "folder", 0)]);
    expect(button(".git").querySelector(".count")).toBeNull();
  });
});
