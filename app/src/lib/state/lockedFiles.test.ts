import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { LockedFiles } from "./lockedFiles.svelte";

describe("LockedFiles", () => {
  test("locked, unlocked and remembered per vault", () => {
    const storage = memoryStorage();
    const a = LockedFiles.load(storage, "/a");
    a.set("Plan.md", true);
    a.set("Ideas.md", true);
    a.set("Ideas.md", false);
    expect([a.has("Plan.md"), a.has("Ideas.md")]).toEqual([true, false]);
    expect(LockedFiles.load(storage, "/a").has("Plan.md")).toBe(true);
    expect(LockedFiles.load(storage, "/b").has("Plan.md")).toBe(false);
  });

  test("broken saved data locks nothing", () => {
    const storage = memoryStorage();
    storage.setItem("orchid:locked:/v", "{not json");
    expect(LockedFiles.load(storage, "/v").has("Plan.md")).toBe(false);
  });
});
