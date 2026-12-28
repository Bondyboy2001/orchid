import { describe, expect, test } from "vitest";
import { splitTagQuery } from "./tags";

describe("tags", () => {
  test("search filters", () => {
    expect(splitTagQuery("#a tag:B/c tag:#d words #1 x")).toEqual({ tags: ["a", "b/c", "d"], words: "words #1 x" });
  });
});
