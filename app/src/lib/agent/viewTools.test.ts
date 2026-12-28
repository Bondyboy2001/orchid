import { describe, expect, test } from "vitest";
import { cellTitles, openTool, type OpenToolDeps, outlineTool, type OutlineToolDeps } from "./viewTools";

const NOTEBOOK = [
  "---",
  "language: python",
  "---",
  "",
  "# Chapter 4",
  "",
  "```python",
  "%%error",
  "# 4-1. Pizzas",
  "pizzas = []",
  "```",
  "",
  "```python",
  "x = 1",
  "```",
  "",
  "## Slices",
  "",
  "```python",
  "",
  "// not python, still a title",
  "```",
].join("\n");

function deps(files: Record<string, string> = {}, opened: unknown[] = []): OutlineToolDeps & OpenToolDeps {
  return {
    vaultPath: (p) => {
      if (!(p in files)) throw new Error("missing");
      return p;
    },
    textOf: async (p) => files[p],
    pdfOutline: async () => [
      { level: 1, text: "Chapter 4", page: 45, dest: null, url: null },
      { level: 2, text: "Slicing", page: 52, dest: null, url: null },
    ],
    open: (path, place) => void opened.push([path, place]),
  };
}

describe("cellTitles", () => {
  test("a code block's first comment, past magics and blank lines; none for a block without one", () => {
    expect(cellTitles(NOTEBOOK)).toEqual([
      { level: 7, text: "4-1. Pizzas", line: 6 },
      { level: 7, text: "not python, still a title", line: 18 },
    ]);
  });
});

describe("outline", () => {
  test("a notebook's headings and its cells, each under the heading before it, with 1-based lines", async () => {
    const reply = await outlineTool(deps({ "ex.notebook": NOTEBOOK }), { path: "ex.notebook" });
    expect(reply.text).toBe(
      "Headings (line: heading) of “ex.notebook”:\n5: Chapter 4\n7:   cell: 4-1. Pizzas\n17:   Slices\n19:     cell: not python, still a title",
    );
  });

  test("a PDF's bookmarks with their pages", async () => {
    const reply = await outlineTool(deps({ "book.pdf": "" }), { path: "book.pdf" });
    expect(reply.text).toBe("Bookmarks of “book.pdf”:\np. 45: Chapter 4\n  p. 52: Slicing");
  });

  test("a long book keeps every chapter, its deepest entries left out first", async () => {
    const pdf = Array.from({ length: 40 }, (_, c) => [
      { level: 1, text: `Chapter ${c + 1}`, page: c * 10 + 1, dest: null, url: null },
      ...Array.from({ length: 9 }, (_, s) => ({ level: 2 + (s % 2), text: `Part ${s}`, page: c * 10 + s + 1, dest: null, url: null })),
    ]).flat();
    const { text } = await outlineTool({ ...deps({ "book.pdf": "" }), pdfOutline: async () => pdf }, { path: "book.pdf" });
    expect(text.match(/Chapter \d+/g)).toHaveLength(40);
    expect(text).toContain("(160 deeper entries left out.)");
  });

  test("a flat list past the limit is cut at its end, and says so", async () => {
    const flat = Array.from({ length: 310 }, (_, i) => `# H${i}\n`).join("\n");
    const { text } = await outlineTool(deps({ "a.md": flat }), { path: "a.md" });
    expect(text).toMatch(/H299\n… 10 more after these$/);
  });

  test("a Lean file's module doc sections and declarations with 1-based lines", async () => {
    const lean = [
      "/-! # Number Theory -/",
      "namespace Demo",
      "/-! ## Sums -/",
      "def tri : Nat → Nat | 0 => 0 | n + 1 => tri n + (n + 1)",
      "theorem tri_zero : tri 0 = 0 := rfl",
      "end Demo",
    ].join("\n");
    const reply = await outlineTool(deps({ "Demo.lean": lean }), { path: "Demo.lean" });
    expect(reply.text).toBe(
      "Headings (line: heading) of “Demo.lean”:\n1: Number Theory\n2:   namespace Demo\n3:   Sums\n4:     def tri\n5:     theorem tri_zero",
    );
  });

  test("refuses what isn't in the vault", async () => {
    expect((await outlineTool(deps(), { path: "nope.md" })).isError).toBe(true);
  });
});

describe("open_in_orchid", () => {
  test("a PDF at its page, a text file at its line (0-based for Orchid), else just the file", async () => {
    const opened: unknown[] = [];
    const d = deps({ "book.pdf": "", "a.md": "" }, opened);
    expect((await openTool(d, { path: "book.pdf", page: 52 })).text).toBe("Showing “book.pdf” at page 52.");
    expect((await openTool(d, { path: "a.md", line: 3 })).text).toBe("Showing “a.md” at line 3.");
    await openTool(d, { path: "a.md", page: 2 });
    expect(opened).toEqual([["book.pdf", { page: 52 }], ["a.md", { line: 2 }], ["a.md", {}]]);
  });
});
