import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { CustomIcons } from "./customIcons.svelte";

describe("CustomIcons", () => {
  test("set, cleared and remembered per vault", () => {
    const storage = memoryStorage();
    const a = CustomIcons.load(storage, "/a");
    a.set("Projects", "rocket");
    a.set("Ideas.md", "lightbulb");
    a.set("Ideas.md", null);
    expect(a.get("Projects")).toBe("rocket");
    expect(a.get("Ideas.md")).toBeNull();
    expect(CustomIcons.load(storage, "/a").get("Projects")).toBe("rocket");
    expect(CustomIcons.load(storage, "/b").get("Projects")).toBeNull();
  });

  test("follow renames and moves, the contents of a renamed folder too", () => {
    const icons = CustomIcons.load(memoryStorage(), "/v");
    icons.set("Work", "briefcase");
    icons.set("Work/Plan.md", "target");
    icons.set("Workshop.md", "flame");
    icons.applyBatch([{ type: "renamed", from: "Work", to: "Archive/Job" }]);
    expect(icons.get("Archive/Job")).toBe("briefcase");
    expect(icons.get("Archive/Job/Plan.md")).toBe("target");
    expect(icons.get("Work")).toBeNull();
    // Only the folder and what's in it: a sibling sharing the prefix stays.
    expect(icons.get("Workshop.md")).toBe("flame");
  });

  test("go with what is deleted", () => {
    const icons = CustomIcons.load(memoryStorage(), "/v");
    icons.set("Old", "archive");
    icons.set("Old/a.md", "star");
    icons.set("Keep.md", "heart");
    icons.applyBatch([{ type: "removed", path: "Old" }]);
    expect([icons.get("Old"), icons.get("Old/a.md"), icons.get("Keep.md")]).toEqual([null, null, "heart"]);
  });

  test("a colour, with or without an icon, moves along too", () => {
    const icons = CustomIcons.load(memoryStorage(), "/v");
    icons.set("Work", "briefcase", "blue");
    icons.set("Notes", null, "green");
    expect([icons.get("Work"), icons.color("Work")]).toEqual(["briefcase", "blue"]);
    expect([icons.get("Notes"), icons.color("Notes"), icons.has("Notes")]).toEqual([null, "green", true]);
    icons.applyBatch([{ type: "renamed", from: "Work", to: "Job" }]);
    expect(icons.color("Job")).toBe("blue");
    icons.set("Notes", null, null);
    expect(icons.has("Notes")).toBe(false);
  });

  test("unknown or broken saved data is ignored", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:icons:/v", JSON.stringify({ "a.md": "star", "b.md": "no-such-icon", "c.md": 3, "d.md": { icon: "heart", color: "mauve" }, "e.md": { color: "red" } }));
    const icons = CustomIcons.load(storage, "/v");
    expect([icons.get("a.md"), icons.get("b.md"), icons.get("c.md")]).toEqual(["star", null, null]);
    expect([icons.get("d.md"), icons.color("d.md"), icons.color("e.md")]).toEqual(["heart", null, "red"]);
    storage.setItem("orchid:icons:/v", "{not json");
    expect(CustomIcons.load(storage, "/v").get("a.md")).toBeNull();
  });
});
