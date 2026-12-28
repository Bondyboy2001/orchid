import { describe, expect, test } from "vitest";
import { BoundedMap } from "./boundedMap";

describe("BoundedMap", () => {
  test("forgets the oldest entry past its size", () => {
    const m = new BoundedMap<string, number>(2);
    m.set("a", 1).set("b", 2).set("c", 3);
    expect([...m.keys()]).toEqual(["b", "c"]);
  });

  test("setting a key again makes it the newest", () => {
    const m = new BoundedMap<string, number>(2);
    m.set("a", 1).set("b", 2).set("a", 3).set("c", 4);
    expect([...m]).toEqual([["a", 3], ["c", 4]]);
  });
});
