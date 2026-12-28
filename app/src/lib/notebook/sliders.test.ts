import { describe, expect, test } from "vitest";
import { parseSlider, sentCode, snap, withSliderValues } from "./sliders";

describe("sliders", () => {
  test("a comment line declares one", () => {
    expect(parseSlider("#| slider: n 1..200")).toEqual({ name: "n", min: 1, max: 200, step: 1, value: 1, int: true });
    expect(parseSlider("  //| slider: rate 0..1 step 0.05 = 0.5")).toEqual({ name: "rate", min: 0, max: 1, step: 0.05, value: 0.5, int: false });
    expect(parseSlider("#| slider: t -1.5..1.5")).toEqual({ name: "t", min: -1.5, max: 1.5, step: 0.03, value: -1.5, int: false });
    expect(parseSlider("#| slider: k 10..0 = 99")).toEqual({ name: "k", min: 0, max: 10, step: 1, value: 10, int: true });
  });

  test("anything else isn't one", () => {
    expect(parseSlider("# slider: n 1..2")).toBeNull();
    expect(parseSlider("#| slider: n 1..1")).toBeNull();
    expect(parseSlider("#| slider: 2n 1..5")).toBeNull();
    expect(parseSlider("n = 1  #| slider: n 1..5")).toBeNull();
  });

  test("each language assigns its own way", () => {
    expect(sentCode("#| slider: n 0..10 step 0.5 = 1", "python", { n: 5 })).toBe("n = 5");
    expect(sentCode("#| slider: n 0..10 step 0.5 = 1", "julia", { n: 0.5 })).toBe("n = 0.5");
    expect(sentCode("#| slider: n 0..10 step 0.5 = 1", "r", { n: 5 })).toBe("n <- 5");
    expect(sentCode("#| slider: n 0..10 step 0.5 = 1", "rust", { n: 5 })).toBe("let n = 5;");
    expect(sentCode("#| slider: x 0..10 step 0.5 = 1", "rust", { x: 0.5 })).toBe("let x = 0.5_f64;");
    expect(sentCode("#| slider: n 0..10 step 0.5 = 1", "typescript", { n: 5 })).toBe("var n = 5;");
  });

  test("the kernel runs the slider's value in its line's place", () => {
    const code = "#| slider: n 1..200 = 10\n  #| slider: m 0..1 step 0.1\nprint(n * m)";
    expect(withSliderValues(code, "python", { n: 42 })).toBe("n = 42\n  m = 0\nprint(n * m)");
    expect(withSliderValues("print(1)", "python", {})).toBe("print(1)");
  });

  test("a file a cell writes keeps its slider line as written", () => {
    const code = "%%writefile a.py\n#| slider: n 1..9 = 3\nprint(n)";
    expect(sentCode(code, "python", { n: 5 })).toBe(code);
    expect(sentCode(code.slice(code.indexOf("\n") + 1), "python", { n: 5 })).toBe("n = 5\nprint(n)");
  });

  test("values snap to the steps", () => {
    const s = parseSlider("#| slider: x 0..1 step 0.1")!;
    expect(snap(s, 0.34)).toBe(0.3);
    expect(snap(s, 7)).toBe(1);
    expect(snap(parseSlider("#| slider: n 1..9 step 2")!, 4)).toBe(5);
  });
});
