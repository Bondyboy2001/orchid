import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { TextPlaces } from "./textPlaces";

const at = (line: number) => ({ line, offset: 12, anchor: 400, head: 410 });

describe("TextPlaces", () => {
  test("a place is kept per vault and read back next launch", () => {
    const storage = memoryStorage();
    TextPlaces.load(storage, "/V").set("notes/a.md", at(80));
    expect(TextPlaces.load(storage, "/V").get("notes/a.md")).toEqual(at(80));
    expect(TextPlaces.load(storage, "/Other").get("notes/a.md")).toBeNull();
  });

  test("the folded lines are kept with the place; unreadable ones are dropped", () => {
    const storage = memoryStorage();
    TextPlaces.load(storage, "/V").set("a.md", { ...at(5), folds: [1, 7] });
    expect(TextPlaces.load(storage, "/V").get("a.md")).toEqual({ ...at(5), folds: [1, 7] });
    storage.setItem("orchid:text-places:/V", JSON.stringify({ "b.md": { ...at(2), folds: [0, 3, "x", 4.5] } }));
    expect(TextPlaces.load(storage, "/V").get("b.md")).toEqual({ ...at(2), folds: [3] });
  });

  test("follows renames and moves, forgets deletions", () => {
    const storage = memoryStorage();
    const places = TextPlaces.load(storage, "/V");
    places.set("notes/a.md", at(80));
    places.set("src/main.py", at(3));
    places.applyBatch([{ type: "renamed", from: "notes", to: "journal" }]);
    places.applyBatch([{ type: "removed", path: "src/main.py" }]);
    const again = TextPlaces.load(storage, "/V");
    expect(again.get("journal/a.md")).toEqual(at(80));
    expect(again.get("notes/a.md")).toBeNull();
    expect(again.get("src/main.py")).toBeNull();
  });

  test("unreadable entries are left out", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:text-places:/V", JSON.stringify({ "a.md": { line: 0 }, "b.md": at(3), "c.md": { ...at(2), anchor: -1 } }));
    const places = TextPlaces.load(storage, "/V");
    expect(places.get("a.md")).toBeNull();
    expect(places.get("c.md")).toBeNull();
    expect(places.get("b.md")).toEqual(at(3));
  });

  test("only the 300 most recently visited files survive a restart", () => {
    const storage = memoryStorage();
    const places = TextPlaces.load(storage, "/V");
    for (let i = 0; i < 300; i++) places.setSoon(`n${i}.md`, at(i + 1));
    places.setSoon("n0.md", at(1));
    places.setSoon("n300.md", at(301));
    places.flush();
    const saved = TextPlaces.load(storage, "/V");
    expect(saved.get("n0.md")).toEqual(at(1));
    expect(saved.get("n1.md")).toBeNull();
    expect(saved.get("n2.md")).toEqual(at(3));
    expect(saved.get("n300.md")).toEqual(at(301));
  });
});
