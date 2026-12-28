import { expect, test } from "vitest";
import { PathStacks } from "./pathStacks.svelte";

test("the newest (or last raised) answers; taking one off finds the one under it", () => {
  const stacks = new PathStacks<string>();
  const offFirst = stacks.push("a.pdf", "first");
  const offSecond = stacks.push("a.pdf", "second");
  stacks.push("b.pdf", "other");
  expect(stacks.top("a.pdf")).toBe("second");
  stacks.raise("a.pdf", "first");
  expect(stacks.top("a.pdf")).toBe("first");
  stacks.raise("a.pdf", "stranger"); // never pushed: nothing changes
  expect(stacks.of("a.pdf")).toEqual(["second", "first"]);
  offFirst();
  expect(stacks.top("a.pdf")).toBe("second");
  offFirst(); // twice is harmless
  expect(stacks.entries()).toEqual([["a.pdf", "second"], ["b.pdf", "other"]]);
  stacks.push("a.pdf", "under", false); // goes under what is there
  expect(stacks.top("a.pdf")).toBe("second");
  expect(stacks.of("a.pdf")).toEqual(["under", "second"]);
  offSecond();
  expect(stacks.top("a.pdf")).toBe("under");
  expect(stacks.of("b.pdf")).toEqual(["other"]);
});
