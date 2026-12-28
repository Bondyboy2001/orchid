import { expect, test } from "vitest";
import { shownMode, viewerOf, viewsOf } from "./views";

test("each kind of file has its own views", () => {
  const modes = (path: string) => viewsOf(path).map((v) => v.mode);
  expect(modes("a.md")).toEqual(["edit", "read", "raw"]);
  expect(modes("a.csv")).toEqual(["edit", "raw"]);
  expect(modes("a.ipynb")).toEqual(["edit", "raw"]);
  expect(modes("a.html")).toEqual(["raw"]);
  for (const path of ["a.notebook", "a.py", "a.pdf", "a.png"]) expect(modes(path)).toEqual([]);
});

test("reading view shows a table as its table", () => {
  expect(shownMode("a.csv", "read")).toBe("edit");
  expect(shownMode("a.csv", "raw")).toBe("raw");
  expect(shownMode("a.md", "read")).toBe("read");
});

test("what draws a file follows its kind, and raw view its text", () => {
  expect(viewerOf("a.csv", "edit")).toBe("table");
  expect(viewerOf("a.csv", "raw")).toBe("editor");
  expect(viewerOf("a.ipynb", "read")).toBe("jupyter");
  expect(viewerOf("a.notebook", "edit")).toBe("notebook");
  expect(viewerOf("a.typ", "edit")).toBe("editor");
  expect(viewerOf("a.pdf", "edit")).toBe("pdf");
  expect(viewerOf("a.png", "edit")).toBeNull();
});
