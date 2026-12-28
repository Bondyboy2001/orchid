import { describe, expect, test } from "vitest";
import { countLabel, countText } from "./wordCount";

describe("word count", () => {
  test("words are runs with a letter or digit; characters are every one", () => {
    expect(countText("I applied — twice — in 2026.\n- Second line")).toEqual({ words: 7, characters: 42 });
    expect(countText("")).toEqual({ words: 0, characters: 0 });
    expect(countText("naïve café 😀")).toEqual({ words: 2, characters: 12 });
  });

  test("the label says it in full, with thousands separated", () => {
    expect(countLabel({ words: 1, characters: 1 })).toBe("1 word · 1 character");
    expect(countLabel({ words: 1234, characters: 7890 })).toBe("1,234 words · 7,890 characters");
  });
});
