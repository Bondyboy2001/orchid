import { describe, expect, test } from "vitest";
import { SOURCE_KINDS, starter } from "./sourceKinds";

describe("starters", () => {
  test("the kinds that can't run or show empty have one; its caret is on the body line", () => {
    const withStarter = SOURCE_KINDS.filter((kind) => starter(`a.${kind.ext}`));
    expect(withStarter.map((kind) => kind.ext)).toEqual([
      "html", "rs", "c", "cpp", "go", "java", "kt", "scala", "zig", "hs", "stan", "php", "tex", "typ",
    ]);
    expect(starter("a.rs")).toEqual({ text: "fn main() {\n    \n}\n", line: 1 });
    expect(starter("a.c")!.line).toBe(3);
  });

  test("aliases and case find the same starter", () => {
    expect(starter("a.cc")).toEqual(starter("a.cpp"));
    expect(starter("a.ltx")).toEqual(starter("a.tex"));
    expect(starter("Main.JAVA")).toEqual(starter("x.java"));
    expect(starter("a.py")).toBeNull();
  });
});
