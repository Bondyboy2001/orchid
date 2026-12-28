import { describe, expect, it } from "vitest";
import { isPage, isTypeset } from "../paths";
import { runKind } from "./run";

describe("runKind", () => {
  it("runs known languages; HTML and SVG aren't run: their page is always shown", () => {
    for (const path of ["site/Index.HTML", "a.htm", "art/Logo.SVG"]) {
      expect(runKind(path)).toBeNull();
      expect(isPage(path)).toBe(true);
    }
    expect(isPage("x/main.py")).toBe(false);
    expect(runKind("x/main.py")).toBe("program");
    expect(runKind("Main.RS")).toBe("program");
    expect(runKind("note.md")).toBeNull();
    expect(runKind("data.json")).toBeNull();
    expect(runKind("Makefile")).toBeNull();
  });

  it("doesn't run Typst or LaTeX: their pages are always shown", () => {
    expect(runKind("thesis/Main.TYP")).toBeNull();
    expect(runKind("thesis/main.tex")).toBeNull();
    expect(isTypeset("thesis/Main.TYP")).toBe(true);
    expect(isTypeset("thesis/main.tex")).toBe(true);
    expect(isTypeset("note.md")).toBe(false);
  });
});
