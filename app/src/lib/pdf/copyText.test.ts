import { describe, expect, test } from "vitest";
import { linesText, type CopiedLine } from "./copyText";

// Python Crash Course p. 181: monospace at 4.25 px a character, 10.5 px a line.
const code = (text: string, left: number, top: number): CopiedLine => ({ text, left, top, mono: { charWidth: 4.25, height: 9 } });

describe("copying code from a PDF", () => {
  test("indentation and blank lines come back from where lines sit", () => {
    const lines = [
      code("completed_models = []", 123, 0),
      code("while unprinted_designs:", 123, 21),
      code("current_design = unprinted_designs.pop()", 140, 31.5),
      code('print(f"Printing model: {current_design}")', 140.2, 42),
    ];
    expect(linesText(lines)).toBe(
      'completed_models = []\n\nwhile unprinted_designs:\n    current_design = unprinted_designs.pop()\n    print(f"Printing model: {current_design}")',
    );
  });

  test("indentation is relative to the leftmost selected line", () => {
    expect(linesText([code("a()", 140, 0), code("b()", 157, 10.5)])).toBe("a()\n    b()");
  });

  test("prose, and code with nothing to add, copy as usual", () => {
    const prose = { text: "When you pass a list", left: 123, top: 0, mono: null };
    expect(linesText([prose, { ...prose, left: 141, top: 12 }])).toBeNull();
    expect(linesText([code("a = 1", 123, 0), code("b = 2", 123, 10.5)])).toBeNull();
  });

  test("prose around code stays as it is", () => {
    const prose = (text: string, top: number) => ({ text, left: 141, top, mono: null });
    expect(linesText([prose("Then:", 0), code("for x in y:", 123, 20), code("f(x)", 140, 30.5), prose("Done.", 50)])).toBe(
      "Then:\nfor x in y:\n    f(x)\nDone.",
    );
  });
});
