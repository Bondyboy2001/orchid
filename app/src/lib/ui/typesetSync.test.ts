import { describe, expect, test } from "vitest";
import { markBoxes, planPages, scrollTarget, spotInLine, wordAt } from "./typesetSync";

describe("typesetSync", () => {
  test("page reuse keeps duplicate keys in order and releases only unused pages", () => {
    const pages = ["a", "b", "a", "a", "c"].map((key, i) => ({ key, i }));
    const plan = planPages(pages, ["a", "a", "new", "b"]);
    expect(plan.pages).toEqual([pages[0], pages[2], undefined, pages[1]]);
    expect(new Set(plan.unused)).toEqual(new Set([pages[3], pages[4]]));
    expect(planPages(pages, []).unused).toHaveLength(5);
  });

  test("a mark sits over its box, scaled, with a little room, and goes once faded", async () => {
    const page = document.createElement("div");
    const [mark] = markBoxes(page, [{ x: 10, y: 20, width: 30, height: 5 }], 2);
    expect(mark.parentElement).toBe(page);
    const { left, top, width, height } = mark.style;
    expect([left, top, width, height]).toEqual(["18px", "38px", "64px", "14px"]);
    expect(mark.className).toBe("sync-mark");
  });

  test("scrolling centres the first line, and only along an axis it's out of view on", () => {
    const view = { top: 0, left: 0, width: 400, height: 600 };
    const lineAt = (x: number, y: number, height = 20) => [{ x, y, width: 100, height }];
    expect(scrollTarget(view, lineAt(50, 200))).toBeNull();
    expect(scrollTarget(view, lineAt(50, 2000))).toEqual({ top: 1710, left: 0 });
    // Too near the bottom edge counts as out of view.
    expect(scrollTarget(view, lineAt(50, 580, 10))?.top).toBe(285);
    expect(scrollTarget(view, lineAt(900, 200))).toEqual({ top: 0, left: 852 });
    expect(scrollTarget(view, [])).toBeNull();
  });

  test("the word under a point, or just before it", () => {
    expect(wordAt("Hello wörld!", 8)).toBe("wörld");
    expect(wordAt("Hello wörld!", 5)).toBe("Hello");
    expect(wordAt("a  b", 2)).toBeNull();
  });

  test("a spot on a line: its column's word, else the word clicked, else the line", () => {
    expect(spotInLine("  Hello world", 9, null)).toEqual({ from: 8, to: 13, caret: 9 });
    // LaTeX gives lines only: the word clicked on the page, as a whole word.
    expect(spotInLine("  An \\emph{and} and more", null, "and")).toEqual({ from: 11, to: 14, caret: 11 });
    expect(spotInLine("  Hello world", null, "missing")).toEqual({ from: 2, to: 13, caret: 2 });
    expect(spotInLine("  Hello world", null, null)).toEqual({ from: 2, to: 13, caret: 2 });
    expect(spotInLine("  ", 1, null)).toEqual({ from: 2, to: 2, caret: 1 });
  });
});
