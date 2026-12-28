import { describe, expect, test } from "vitest";
import { minimalChange } from "./textChange";

describe("minimalChange", () => {
  test.each([
    ["abc", "abc", null],
    ["hello world", "hello brave world", { from: 6, to: 6, insert: "brave " }],
    ["abcdef", "abXef", { from: 2, to: 4, insert: "X" }],
    ["", "new", { from: 0, to: 0, insert: "new" }],
    ["aaa", "aa", { from: 2, to: 3, insert: "" }],
  ])("%s -> %s", (a, b, change) => {
    expect(minimalChange(a, b)).toEqual(change);
  });

  test.each([
    ["a 😀 b", "a 😁 b"], // same high surrogate, different low
    ["a \u{1F600} b", "a \u{1F700} b"], // different high, same low
    ["😀", "😀😀"],
    ["x😀", "y😀"],
    ["😀x", "😀"],
  ])("never splits a surrogate pair: %s → %s", (a, b) => {
    const change = minimalChange(a, b)!;
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(change.insert)).toBe(false);
    expect(lone.test(a.slice(0, change.from)) || lone.test(a.slice(change.to))).toBe(false);
    expect(a.slice(0, change.from) + change.insert + a.slice(change.to)).toBe(b);
  });
});
