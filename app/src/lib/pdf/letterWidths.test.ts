import { describe, expect, test } from "vitest";
import { fontWidths, printedAt, type TextItem } from "./letterWidths";

const ops = { setFont: 1, showText: 2 };
const glyph = (unicode: string, width: number) => ({ unicode, width });
const item = (str: string, width: number, more: Partial<TextItem> = {}): TextItem => ({ str, dir: "ltr", width, height: 10, fontName: "f1", ...more });
// Wide m, narrow i.
const fonts = fontWidths(
  { fnArray: [1, 2, 9, 1, 2], argsArray: [["f1", 10], [[glyph("m", 900), -20, glyph("i", 300), glyph(" ", 250)]], null, ["f2", 10], [[glyph("ffi", 900), glyph("f", 350)]]] },
  ops,
);

describe("where letters are printed", () => {
  test("letters' widths come from each font's own glyphs, a ligature's shared out", () => {
    expect(Object.fromEntries(fonts.get("f1")!)).toEqual({ m: 0.9, i: 0.3, " ": 0.25 });
    expect(Object.fromEntries(fonts.get("f2")!)).toEqual({ f: 0.35, i: 0.3 });
  });

  test("a match is where its letters are printed, not where a stand-in font has them", () => {
    // "mm" 18, a space 4, "ii" 6.
    const [from, to] = printedAt(item("mm ii", 28), fonts, 3, 5)!;
    expect(from).toBeCloseTo(22 / 28);
    expect(to).toBeCloseTo(1);
    expect(printedAt(item("mm ii", 28), fonts, 0, 2)![1]).toBeCloseTo(18 / 28);
  });

  test("a line whose letters can't be placed is left to pdf.js", () => {
    expect(printedAt(item("mx", 18), fonts, 0, 1)).toBeNull(); // no width for x
    expect(printedAt(item("m", 9), fonts, 0, 1)).toBeNull();
    expect(printedAt(item("mi", 12, { dir: "rtl" }), fonts, 0, 1)).toBeNull();
    expect(printedAt(item("mi", 12, { fontName: "f9" }), fonts, 0, 1)).toBeNull();
  });
});
