import { describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { VaultStore } from "./vault.svelte";

const files = {
  "b.md": "", "A.md": "", "zeta/x.md": "", "Alpha/one.md": "", "Alpha/deep/two.md": "",
};

async function opened() {
  const backend = new MockBackend(files);
  const store = new VaultStore(backend);
  await store.open("/mock/V");
  return { backend, store };
}

const names = (store: VaultStore) => store.rows.map((r) => `${"  ".repeat(r.depth)}${r.name}`);

describe("VaultStore", () => {
  test("rows: folders first, names case-insensitively, collapsed by default", async () => {
    const { store } = await opened();
    expect(store.info?.name).toBe("V");
    expect(store.ready).toBe(true);
    expect(names(store)).toEqual(["Alpha", "zeta", "A", "b"]);
  });

  test("the initial sort and later inserts keep equally named rows in insertion order", () => {
    const store = new VaultStore(new MockBackend({}));
    store.apply({ type: "added", path: "Résumé.md", kind: "note" });
    store.apply({ type: "added", path: "resume.notebook", kind: "note" });
    store.apply({ type: "added", path: "z folder", kind: "folder" });
    expect(store.rows.map((row) => row.path)).toEqual(["z folder", "Résumé.md", "resume.notebook"]);
    store.apply({ type: "added", path: "RESUME.qmd", kind: "note" });
    expect(store.rows.map((row) => row.path)).toEqual(["z folder", "Résumé.md", "resume.notebook", "RESUME.qmd"]);
  });

  test("notes() and files() follow files coming and going", async () => {
    const backend = new MockBackend({ "a.md": "", "pic.png": "", "F/b.md": "" });
    const store = new VaultStore(backend);
    await store.open("/mock/V");
    expect([...store.notes()].sort()).toEqual(["F/b.md", "a.md"]);
    expect([...store.files()].sort()).toEqual(["F/b.md", "a.md", "pic.png"]);
    store.apply({ type: "added", path: "c.md", kind: "note" });
    store.apply({ type: "removed", path: "pic.png" });
    expect([...store.notes()].sort()).toEqual(["F/b.md", "a.md", "c.md"]);
    expect([...store.files()].sort()).toEqual(["F/b.md", "a.md", "c.md"]);
  });

  test("a folder's file count takes in its subfolders and follows changes", async () => {
    const { store } = await opened();
    expect(store.fileCount("Alpha")).toBe(2);
    expect(store.fileCount("Alpha/deep")).toBe(1);
    store.apply({ type: "added", path: "Alpha/deep/pic.png", kind: "attachment" });
    expect(store.fileCount("Alpha")).toBe(3);
    store.apply({ type: "removed", path: "Alpha/one.md" });
    expect(store.fileCount("Alpha")).toBe(2);
    store.apply({ type: "added", path: "Empty", kind: "folder" });
    expect(store.fileCount("Empty")).toBe(0);
  });

  test("expanding shows children with depth", async () => {
    const { store } = await opened();
    store.toggle("Alpha");
    store.toggle("Alpha/deep");
    expect(names(store)).toEqual(["Alpha", "  deep", "    two", "  one", "zeta", "A", "b"]);
    store.toggle("Alpha");
    expect(names(store)).toEqual(["Alpha", "zeta", "A", "b"]);
  });

  test("after files come, go and are renamed, folders list as sorting them afresh would", async () => {
    const kept = { "F/keep.md": "", "F/Sub/keep.md": "", "keep.md": "" };
    const store = new VaultStore(new MockBackend(kept));
    await store.open("/mock/V");
    store.expandAll();
    void store.rows; // sorted now: later changes update the sorted lists
    const paths = new Set<string>();
    const files = ["a.md", "b 2.md", "b 10.md", "Café.md", "d.png", "E.md", "f.md"];
    const pool = [...files, ...files.map((n) => `F/${n}`), "F/Sub/g.md", "F/Sub/H.md"];
    const dir = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
    let seed = 3;
    const random = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
    for (let i = 0; i < 300; i++) {
      const path = pool[random(pool.length)];
      if (!paths.has(path)) {
        store.apply({ type: "added", path, kind: path.endsWith(".md") ? "note" : "attachment" });
        paths.add(path);
      } else if (random(2)) {
        store.apply({ type: "removed", path });
        paths.delete(path);
      } else {
        const to = pool.find((p) => !paths.has(p) && dir(p) === dir(path));
        if (!to) continue;
        store.apply({ type: "renamed", from: path, to });
        paths.delete(path);
        paths.add(to);
      }
      if (i % 30) continue;
      const fresh = new VaultStore(new MockBackend({ ...kept, ...Object.fromEntries([...paths].map((p) => [p, ""])) }));
      await fresh.open("/mock/V");
      fresh.expandAll();
      expect(names(store)).toEqual(names(fresh));
    }
  });

  test("labels lead with the folder only when another file has the same name", async () => {
    const backend = new MockBackend({ "Admiral/Job advert.md": "", "Bentley/job advert.md": "", "Bentley/CV.pdf": "", "Notes.md": "" });
    const store = new VaultStore(backend);
    await store.open("/mock/V");
    expect(store.label("Admiral/Job advert.md")).toBe("Admiral / Job advert");
    expect(store.label("Bentley/job advert.md")).toBe("Bentley / job advert");
    expect(store.label("Bentley/CV.pdf")).toBe("CV");
    expect(store.label("Notes.md")).toBe("Notes");
    backend.externalDelete("Bentley/job advert.md");
    expect(store.label("Admiral/Job advert.md")).toBe("Job advert");
    backend.externalRename("Admiral/Job advert.md", "Admiral/Notes.md");
    expect(store.label("Admiral/Notes.md")).toBe("Admiral / Notes");
    expect(store.label("Notes.md")).toBe("Notes");
  });

  test("expand all and collapse all", async () => {
    const { store } = await opened();
    expect(store.anyExpanded).toBe(false);
    store.expandAll();
    expect(store.anyExpanded).toBe(true);
    expect(names(store)).toEqual(["Alpha", "  deep", "    two", "  one", "zeta", "  x", "A", "b"]);
    store.collapseAll();
    expect(store.anyExpanded).toBe(false);
    expect(names(store)).toEqual(["Alpha", "zeta", "A", "b"]);
  });

  test("applies added, removed and renamed events (idempotently)", async () => {
    const { backend, store } = await opened();
    store.toggle("Alpha");
    await backend.createNote("Alpha/new.md", "");
    expect(names(store)).toContain("  new");
    store.apply({ type: "added", path: "Alpha/new.md", kind: "note" }); // duplicate is harmless
    expect(names(store).filter((n) => n === "  new")).toHaveLength(1);
    await backend.renamePath("Alpha/new.md", "zeta/moved.md", false);
    expect(store.has("Alpha/new.md")).toBe(false);
    expect(store.has("zeta/moved.md")).toBe(true);
    await backend.deletePath("Alpha");
    expect(store.has("Alpha/deep/two.md")).toBe(false);
    store.apply({ type: "removed", path: "does/not/exist" });
    expect(names(store)).toEqual(["zeta", "A", "b"]);
  });

  test("folder rename moves descendants and keeps them expanded", async () => {
    const { store } = await opened();
    store.toggle("Alpha");
    store.toggle("Alpha/deep");
    store.apply({ type: "renamed", from: "Alpha", to: "Beta" });
    expect(store.has("Beta/deep/two.md")).toBe(true);
    expect(names(store)).toEqual(["Beta", "  deep", "    two", "  one", "zeta", "A", "b"]);
  });

  test("link resolution follows files being added, removed and renamed", async () => {
    const { backend, store } = await opened();
    const resolves = (target: string, markdown = false) => store.resolves("A.md", target, markdown);
    expect(resolves("one")).toBe(true);
    expect(resolves("alpha/deep/TWO")).toBe(true);
    expect(resolves("Alpha")).toBe(false); // folders aren't link targets
    expect(resolves("later")).toBe(false);
    const version = store.linksVersion;
    await backend.createNote("Later.md", "");
    expect(resolves("later")).toBe(true);
    expect(store.linksVersion).toBeGreaterThan(version);
    await backend.renamePath("Later.md", "zeta/Renamed.md", false);
    expect(resolves("later")).toBe(false);
    expect(resolves("Renamed#Heading")).toBe(true);
    store.apply({ type: "renamed", from: "zeta", to: "omega" });
    expect(resolves("omega/x")).toBe(true);
    expect(resolves("zeta/x")).toBe(false);
    await backend.deletePath("Alpha");
    expect(resolves("one")).toBe(false);
    // Saving a note changes no file's existence.
    const before = store.linksVersion;
    backend.externalWrite("A.md", "edited");
    expect(store.linksVersion).toBe(before);
  });

  test("file versions change during indexing; link-restyle versions wait for it", () => {
    const store = new VaultStore(new MockBackend({}));
    const files = store.filesVersion;
    const links = store.linksVersion;
    store.apply({ type: "added", path: "new.md", kind: "note" });
    expect(store.filesVersion).toBeGreaterThan(files);
    expect(store.linksVersion).toBe(links);
    store.apply({ type: "indexReady" });
    expect(store.linksVersion).toBeGreaterThan(links);
    const readyLinks = store.linksVersion;
    store.apply({ type: "added", path: "later.md", kind: "note" });
    expect(store.linksVersion).toBeGreaterThan(readyLinks);
  });

  test("links all count as resolved until the first index is done", async () => {
    const backend = new MockBackend(files);
    backend.firstIndex = { batch: 100, everyMs: 1 };
    const store = new VaultStore(backend);
    await store.open("/mock/V");
    expect(store.ready).toBe(false);
    expect(store.resolves("A.md", "missing", false)).toBe(true);
    await vi.waitFor(() => expect(store.ready).toBe(true));
    expect(store.resolves("A.md", "missing", false)).toBe(false);
  });

  test("attach shows an already-open vault without reopening it", async () => {
    const backend = new MockBackend(files);
    const info = await backend.openVault("/mock/V");
    const store = new VaultStore(backend);
    await store.attach(info);
    expect(backend.opens).toBe(1);
    expect(names(store)).toEqual(["Alpha", "zeta", "A", "b"]);
  });

  test("close forgets the vault and stops listening", async () => {
    const { backend, store } = await opened();
    await store.close();
    expect(store.info).toBeNull();
    expect(store.rows).toEqual([]);
    backend.externalWrite("late.md", "x");
    expect(store.has("late.md")).toBe(false);
  });

  test("a companion PDF opens without exposing hidden files in the tree", async () => {
    const { backend, store } = await opened();
    const path = "Alpha/.pdf/book.pdf";
    backend.hiddenEntries.set("Alpha/.pdf", [{ path, kind: "attachment" }]);
    await store.loadCompanionPdf(path);
    expect(store.kind(path)).toBe("attachment");
    expect(store.showsHidden("Alpha")).toBe(false);
    expect(store.rows.map(r => r.path)).not.toContain(path);
    await expect(store.loadCompanionPdf("Alpha/.pdf/missing.pdf")).rejects.toThrow("no longer available");
  });

  test("toggleHidden shows and hides hidden folders and files on demand", async () => {
    const { backend, store } = await opened();
    backend.hiddenEntries.set("Alpha", [
      { path: "Alpha/.pdf", kind: "folder" },
      { path: "Alpha/.env", kind: "attachment" },
    ]);
    backend.hiddenEntries.set("Alpha/.pdf", [
      { path: "Alpha/.pdf/book.pdf", kind: "attachment" },
    ]);

    expect(store.showsHidden("Alpha")).toBe(false);
    await store.toggleHidden("Alpha");
    expect(store.showsHidden("Alpha")).toBe(true);
    // Turning on Show hidden expands the folder and displays its hidden children.
    expect(store.rows.map((r) => r.path)).toContain("Alpha/.pdf");
    expect(store.rows.map((r) => r.path)).toContain("Alpha/.env");
    expect(store.kind("Alpha/.pdf")).toBe("folder");

    // Expanding a hidden folder loads its children.
    store.toggle("Alpha/.pdf");
    await vi.waitFor(() => {
      expect(store.rows.map((r) => r.path)).toContain("Alpha/.pdf/book.pdf");
    });

    store.apply({ type: "removed", path: "Alpha/.pdf/book.pdf" });
    expect(store.rows.map((r) => r.path)).not.toContain("Alpha/.pdf/book.pdf");
    expect(store.kind("Alpha/.pdf/book.pdf")).toBeUndefined();

    // A hidden folder deleted takes what was listed in it along, and is listed again once restored.
    await store.loadCompanionPdf("Alpha/.pdf/book.pdf");
    store.apply({ type: "removed", path: "Alpha/.pdf" });
    expect(store.rows.map((r) => r.path)).not.toContain("Alpha/.pdf");
    expect(store.kind("Alpha/.pdf/book.pdf")).toBeUndefined();
    expect(store.expandedFolders).not.toContain("Alpha/.pdf");
    await store.hiddenRestored("Alpha/.pdf");
    expect(store.rows.map((r) => r.path)).toContain("Alpha/.pdf");

    // Toggling off hides them again.
    await store.toggleHidden("Alpha");
    expect(store.showsHidden("Alpha")).toBe(false);
    expect(store.rows.map((r) => r.path)).not.toContain("Alpha/.pdf");
    expect(store.rows.map((r) => r.path)).not.toContain("Alpha/.env");
    expect(store.rows.map((r) => r.path)).not.toContain("Alpha/.pdf/book.pdf");
  });
});
