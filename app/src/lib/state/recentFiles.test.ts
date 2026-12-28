import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { RecentFiles, RecentList } from "./recentFiles.svelte";

describe("RecentFiles", () => {
  test("newest first, each file once, remembered per vault", () => {
    const storage = memoryStorage();
    const a = RecentFiles.load(storage, "/a");
    for (const path of ["One.md", "Two.md", "paper.pdf", "One.md"]) a.visit(path);
    expect(a.paths).toEqual(["One.md", "paper.pdf", "Two.md"]);
    expect(RecentFiles.load(storage, "/a").paths).toEqual(["One.md", "paper.pdf", "Two.md"]);
    expect(RecentFiles.load(storage, "/b").paths).toEqual([]);
  });

  test("only the latest 50 are kept", () => {
    const recent = RecentFiles.load(memoryStorage(), "/v");
    for (let i = 0; i < 60; i++) recent.visit(`Note ${i}.md`);
    expect(recent.paths).toHaveLength(50);
    expect(recent.paths[0]).toBe("Note 59.md");
    expect(recent.paths.at(-1)).toBe("Note 10.md");
  });

  test("follow renames and moves, a renamed folder's files too, and forget deleted files", () => {
    const recent = RecentFiles.load(memoryStorage(), "/v");
    for (const path of ["Workshop.md", "Work/Plan.md", "Ideas.md", "Work/Notes/a.md"]) recent.visit(path);
    recent.applyBatch([{ type: "renamed", from: "Work", to: "Archive/Job" }]);
    expect(recent.paths).toEqual(["Archive/Job/Notes/a.md", "Ideas.md", "Archive/Job/Plan.md", "Workshop.md"]);
    recent.applyBatch([{ type: "removed", path: "Ideas.md" }]);
    expect(recent.paths).toEqual(["Archive/Job/Notes/a.md", "Archive/Job/Plan.md", "Workshop.md"]);
    // Renamed onto a file listed further down: once, where the renamed one was.
    recent.applyBatch([{ type: "renamed", from: "Archive/Job/Plan.md", to: "Workshop.md" }]);
    expect(recent.paths).toEqual(["Archive/Job/Notes/a.md", "Workshop.md"]);
  });

  test("a damaged save is an empty list", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:recent-files:/v", "{not json");
    expect(RecentFiles.load(storage, "/v").paths).toEqual([]);
    storage.setItem("orchid:recent-files:/v", JSON.stringify(["a.md", 3, null, "b.md", "a.md"]));
    expect(RecentFiles.load(storage, "/v").paths).toEqual(["a.md", "b.md"]);
  });
});

describe("RecentList", () => {
  test("keeps its own key and limit", () => {
    const storage = memoryStorage();
    const list = new RecentList(storage, "orchid:recent-commands", 2);
    for (const id of ["a", "b", "c", "b"]) list.visit(id);
    expect(list.items).toEqual(["b", "c"]);
    expect(new RecentList(storage, "orchid:recent-commands", 2).items).toEqual(["b", "c"]);
  });
});
