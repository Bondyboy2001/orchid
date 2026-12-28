import { describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { firstSorted } from "../firstSorted";
import { CommandPalette, localSwitchItems, MatchList, matchScore, pathParts, QuickSwitcher, matchParts } from "./palette.svelte";

describe("firstSorted", () => {
  test("gives what sorting everything and slicing would, ties in their order", () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ key: (i * 7919) % 37, i }));
    const order = (a: { key: number }, b: { key: number }) => a.key - b.key;
    for (const n of [0, 1, 5, 20, 499, 500, 600]) expect(firstSorted(items, n, order)).toEqual([...items].sort(order).slice(0, Math.max(0, n)));
    const names = ["b", "A", "a", "c", "B", "ä"];
    expect(firstSorted(names, 4, (a, b) => a.localeCompare(b))).toEqual([...names].sort((a, b) => a.localeCompare(b)).slice(0, 4));
  });
});

describe("matchScore", () => {
  test("each word of the query must appear as written, case-insensitively", () => {
    expect(matchScore("th", "Change theme")).not.toBeNull();
    expect(matchScore("th", "Split right")).toBeNull();
    expect(matchScore("nn", "New Note")).toBeNull();
    expect(matchScore("ch th", "Change theme")).not.toBeNull();
    expect(matchScore("th ch", "Change theme")).not.toBeNull();
    expect(matchScore("ch xy", "Change theme")).toBeNull();
    expect(matchScore("", "anything")).toBe(0);
  });
  test("prefers word starts, then earlier matches", () => {
    expect(matchScore("ta", "Close tab")!).toBeGreaterThan(matchScore("ta", "Go to start")!);
    expect(matchScore("new", "New Note")!).toBeGreaterThan(matchScore("new", "Open Vault New")!);
    expect(matchScore("in", "Zoom in")!).toBeGreaterThan(matchScore("in", "Find next")!);
  });
});

describe("pathParts", () => {
  test("splits a path into its name (no extension) and folder, marking the ranges", () => {
    expect(pathParts("job stuff/scripts/README.md", [[7, 9]])).toEqual({
      name: [{ text: "README", hit: false }],
      folder: [
        { text: "job stu", hit: false },
        { text: "ff", hit: true },
        { text: "/scripts", hit: false },
      ],
    });
    // Ranges touching merge; a root file has no folder.
    expect(pathParts("Diff.md", [[1, 2], [2, 3], [3, 4]])).toEqual({
      name: [{ text: "D", hit: false }, { text: "iff", hit: true }],
      folder: [],
    });
    expect(pathParts("a/b.png")).toEqual({ name: [{ text: "b", hit: false }], folder: [{ text: "a", hit: false }] });
  });
});

describe("QuickSwitcher", () => {
  async function switcher(recent: string[] = []) {
    const backend = new MockBackend({ "Ideas.md": "", "Projects/Idea Board.md": "", "Daily/2026-10-09.md": "" });
    await backend.openVault("/v");
    return new QuickSwitcher(backend, () => recent, () => []);
  }

  test("rows show the folder, with the matched letters marked", async () => {
    const qs = await switcher(["Projects/Idea Board.md"]);
    await qs.setQuery("");
    expect(qs.items[0].folder).toEqual([{ text: "Projects", hit: false }]);
    await qs.setQuery("board");
    expect(qs.items[0].name).toEqual([{ text: "Idea ", hit: false }, { text: "Board", hit: true }]);
    expect(qs.items[0].folder).toEqual([{ text: "Projects", hit: false }]);
    // A name that doesn't match is found by its folder, marked there.
    await qs.setQuery("proj");
    expect(qs.items[0].folder).toEqual([{ text: "Proj", hit: true }, { text: "ects", hit: false }]);
    await qs.setQuery("jects/");
    expect(qs.items[0].folder).toEqual([{ text: "Pro", hit: false }, { text: "jects", hit: true }]);
  });

  test("empty query lists recent notes", async () => {
    const qs = await switcher(["Daily/2026-10-09.md", "Ideas.md"]);
    await qs.setQuery("");
    expect(qs.items.map((i) => i.label)).toEqual(["2026-10-09", "Ideas"]);
  });

  test("typing searches; arrows move; choose opens or creates", async () => {
    const qs = await switcher();
    await qs.setQuery("idea");
    expect(qs.items.map((i) => i.path)).toEqual(["Ideas.md", "Projects/Idea Board.md"]);
    qs.move(1);
    expect(qs.choose()).toEqual({ open: "Projects/Idea Board.md" });
    qs.move(5); // clamps at the last row: Create "idea"
    expect(qs.selected).toBe(2);
    expect(qs.choose()).toEqual({ create: "idea.md" });
    // With nothing found ↵ creates nothing (a typo or a folder name would
    // leave a stray note); ⇧↵ does.
    await qs.setQuery("Brand new thought");
    expect(qs.items).toEqual([]);
    expect(qs.createName).toBe("Brand new thought");
    expect(qs.choose()).toBeNull();
    expect(qs.chooseCreate()).toEqual({ create: "Brand new thought.md" });
  });

  test("a query with partial matches can still create: a last Create row, and ⇧↵", async () => {
    const backend = new MockBackend({ "Projects/Orchid Plan.md": "", "Ideas.md": "" });
    await backend.openVault("/v");
    const qs = new QuickSwitcher(backend, () => [], () => []);
    await qs.setQuery("Plan");
    expect(qs.items.map((i) => i.path)).toEqual(["Projects/Orchid Plan.md"]);
    expect(qs.createName).toBe("Plan");
    expect(qs.rowCount).toBe(2);
    expect(qs.choose()).toEqual({ open: "Projects/Orchid Plan.md" });
    expect(qs.chooseCreate()).toEqual({ create: "Plan.md" });
    qs.move(1);
    expect(qs.selected).toBe(1);
    expect(qs.choose()).toEqual({ create: "Plan.md" });
    qs.move(1); // clamps to the Create row
    expect(qs.selected).toBe(1);
  });

  test("⇧↵ opens a note with exactly that name (any case, or its path); no Create row then", async () => {
    const backend = new MockBackend({ "Projects/Orchid Plan.md": "", "Ideas.md": "", "Garden.md": "---\naliases: [Plants]\n---\n" });
    await backend.openVault("/v");
    const qs = new QuickSwitcher(backend, () => [], () => []);
    await qs.setQuery("ideas");
    expect(qs.createName).toBeNull();
    expect(qs.rowCount).toBe(1);
    expect(qs.chooseCreate()).toEqual({ open: "Ideas.md" });
    await qs.setQuery("projects/orchid plan");
    expect(qs.chooseCreate()).toEqual({ open: "Projects/Orchid Plan.md" });
    await qs.setQuery("Plants");
    expect(qs.chooseCreate()).toEqual({ open: "Garden.md" });
    await qs.setQuery("  ");
    expect(qs.createName).toBeNull();
    expect(qs.chooseCreate()).toBeNull();
  });

  test("headings and callout titles come after the best files, and open at their line", async () => {
    const files: Record<string, string> = { "Notes/MLE.md": "# MLE\n\n> [!definition] Maximum likelihood estimator\n> x\n\n## Likelihood ratio\n" };
    for (let i = 0; i < 9; i++) files[`Likelihood ${i}.md`] = `# Likelihood ${i}\n`;
    const backend = new MockBackend(files);
    await backend.openVault("/v");
    const qs = new QuickSwitcher(backend, () => [], () => Object.keys(files));
    await qs.setQuery("likelihood");
    // A title that only repeats its note's name isn't one more thing to find.
    expect(qs.rows.map((r) => r.kind).join(" ")).toBe("file file file file file file heading heading file file file create");
    expect(qs.headings.map((h) => h.text)).toEqual(["Likelihood ratio", "Maximum likelihood estimator"]);
    qs.move(7);
    expect(qs.choose()).toEqual({ open: "Notes/MLE.md", line: 2 });
    // Kept while typing on, for as long as it matches.
    const asked = qs.setQuery("likelihood ra");
    expect(qs.headings.map((h) => h.text)).toEqual(["Likelihood ratio"]);
    await asked;
    expect(qs.choose()).toEqual({ open: "Notes/MLE.md", line: 5 });
    await qs.setQuery("l");
    expect(qs.headings).toEqual([]);
  });

  test("a slow earlier query cannot overwrite a later one", async () => {
    const backend = new MockBackend({ "Ideas.md": "", "Projects/Idea Board.md": "", "Daily/2026-10-09.md": "" });
    await backend.openVault("/v");
    const qs = new QuickSwitcher(backend, () => [], () => []);
    backend.latency = 30;
    const asked = vi.spyOn(backend, "quickSwitch");
    const first = qs.setQuery("idea");
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    backend.latency = 0;
    await qs.setQuery("2026");
    await first;
    expect(qs.items.map((i) => i.path)).toEqual(["Daily/2026-10-09.md"]);
  });
});

describe("rows shown before the core answers", () => {
  const files = ["Projects/Orchid Plan.md", "Plan.excalidraw", "plan/list.md", "media/jellyfin.md", "Sums.jl", "a/Café.md"];
  const paths = (query: string, limit = 50) => localSwitchItems(query, files, limit).map((i) => i.path);

  test("a word matches with its letters together, words in any order", () => {
    expect(paths("jellyin")).toEqual([]);
    expect(paths("jelly")).toEqual(["media/jellyfin.md"]);
    expect(paths("pl or")).toEqual(["Projects/Orchid Plan.md"]);
  });
  test("an exact name, then names, then folders", () => {
    expect(paths("plan")).toEqual(["Plan.excalidraw", "Projects/Orchid Plan.md", "plan/list.md"]);
    expect(paths("plan", 1)).toEqual(["Plan.excalidraw"]);
    expect(paths("projects/")).toEqual(["Projects/Orchid Plan.md"]);
  });
  test("a capital matches as spelled; an extension only after a dot", () => {
    expect(paths("Plan")).toEqual(["Plan.excalidraw", "Projects/Orchid Plan.md"]);
    expect(paths("jl")).toEqual([]);
    expect(paths(".jl")).toEqual(["Sums.jl"]);
  });
  test("every word is marked, overlapping ones once", () => {
    expect(localSwitchItems("orc chid", files, 5)[0].name).toEqual([{ text: "Orchid", hit: true }, { text: " Plan", hit: false }]);
  });
  test("each file it lists, the core lists too", async () => {
    const backend = new MockBackend(Object.fromEntries(files.map((f) => [f, ""])));
    await backend.openVault("/v");
    for (const query of ["plan", "Plan", "pl or", "a", "li pl", "café", "media/j", ".jl", "e.md"]) {
      const core = (await backend.quickSwitch(query, 50)).map((m) => m.path);
      for (const path of paths(query)) expect(core, query).toContain(path);
    }
  });
});

describe("CommandPalette", () => {
  test("filters and ranks commands; the first is highlighted", () => {
    const p = new CommandPalette([
      { id: "new-note", title: "New note", shortcut: "⌘N" },
      { id: "split-right", title: "Split right", shortcut: "⌘\\" },
      { id: "close-tab", title: "Close tab", shortcut: "⌘W" },
    ]);
    expect(p.items.map((c) => c.id)).toEqual(["new-note", "split-right", "close-tab"]);
    p.setQuery("sp");
    expect(p.items.map((c) => c.id)).toEqual(["split-right"]);
    expect(p.current()?.id).toBe("split-right");
    p.setQuery("t");
    expect(p.items.map((c) => c.id)).toEqual(["close-tab", "split-right", "new-note"]);
    p.setQuery("th");
    expect(p.items).toEqual([]);
    p.setQuery("zzz");
    expect(p.current()).toBeNull();
  });
});

describe("recently used commands", () => {
  const commands = ["a", "b", "c", "d"].map((id) => ({ id, title: `Do ${id}` }));
  const ids = (p: CommandPalette) => p.items.map((c) => c.id);

  test("come first, most recent first; the rest keep their order", () => {
    expect(ids(new CommandPalette(commands, () => ["c", "gone", "a"]))).toEqual(["c", "a", "b", "d"]);
    expect(ids(new CommandPalette(commands))).toEqual(["a", "b", "c", "d"]);
  });

  test("lead commands that match a query equally well", () => {
    const p = new CommandPalette(commands, () => ["d"]);
    p.setQuery("do");
    expect(p.current()?.id).toBe("d");
  });
});

describe("MatchList", () => {
  test("filters any items by their label and follows the source", () => {
    let source = [{ n: "Daily" }, { n: "Meeting" }];
    const list = new MatchList(() => source, (x) => x.n);
    list.setQuery("meet");
    expect(list.items).toEqual([{ n: "Meeting" }]);
    expect(list.current()).toEqual({ n: "Meeting" });
    list.setQuery("");
    list.move(5);
    expect(list.current()).toEqual({ n: "Meeting" });
    source = [];
    list.setQuery("x");
    expect(list.current()).toBeNull();
  });
});

describe("matchParts", () => {
  test("marks each query word where it matched", () => {
    expect(matchParts("run", "Run file")).toEqual([
      { text: "Run", hit: true },
      { text: " file", hit: false },
    ]);
    expect(matchParts("th", "Change theme")).toEqual([
      { text: "Change ", hit: false },
      { text: "th", hit: true },
      { text: "eme", hit: false },
    ]);
    expect(matchParts("th ch", "Change theme")).toEqual([
      { text: "Ch", hit: true },
      { text: "ange ", hit: false },
      { text: "th", hit: true },
      { text: "eme", hit: false },
    ]);
  });

  test("is the whole text unmarked for no query or no match", () => {
    expect(matchParts("", "Zoom in")).toEqual([{ text: "Zoom in", hit: false }]);
    expect(matchParts("th", "Split right")).toEqual([{ text: "Split right", hit: false }]);
    expect(matchParts("xyz", "Zoom in")).toEqual([{ text: "Zoom in", hit: false }]);
  });
});
