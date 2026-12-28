import { describe, expect, test } from "vitest";
import { fenceWords } from "./codeBlocks";
import { isMarkdown, isNote, isSource } from "../paths";

describe("fence info", () => {
  test("Quarto and R Markdown chunks name their language", () => {
    expect(fenceWords("{r}")).toEqual(["r"]);
    expect(fenceWords("{python, echo=FALSE}")).toEqual(["python", "echo=FALSE"]);
    expect(fenceWords(" {r setup, include=FALSE} ")).toEqual(["r", "setup", "include=FALSE"]);
    expect(fenceWords("python disabled")).toEqual(["python", "disabled"]);
    expect(fenceWords("")).toEqual([""]);
  });

  test(".qmd and .Rmd are notes", () => {
    for (const p of ["a.qmd", "b.Rmd", "c.md"]) {
      expect(isMarkdown(p)).toBe(true);
      expect(isNote(p)).toBe(true);
      expect(isSource(p)).toBe(false);
    }
  });
});
