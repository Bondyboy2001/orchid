import { describe, expect, test } from "vitest";
import { definitionsOf, splitGiven, takeDefinitions, withDefinitions } from "./definitions";

describe("a note's own commands", () => {
  test("each way of defining one, with the last definition kept", () => {
    expect(
      definitionsOf([
        { tex: "\\newcommand{\\Spec}{\\operatorname{Spec}}\n\\newcommand\\pair[2]{(#1, #2)}" },
        { tex: "\\DeclareMathOperator*{\\colim}{colim} \\def\\R{\\mathbb{R}} \\renewcommand{\\R}{\\mathbf{R}} \\providecommand{\\R}{r}" },
      ]),
    ).toEqual({ "\\Spec": "\\operatorname{Spec}", "\\pair": "(#1, #2)", "\\colim": "\\operatorname*{colim}", "\\R": "\\mathbf{R}" });
  });

  test("an argument the body doesn't use is still taken", () => {
    expect(definitionsOf([{ tex: "\\newcommand{\\first}[2]{#1}" }])["\\first"]).toBe("\\@firstoftwo{#1}{#1#2}");
  });

  test("they leave the formula they are in, and its lines stay", () => {
    const macros = {};
    expect(takeDefinitions("\\newcommand{\\a}{x\ny}\n\\a + 1", macros)).toBe("\n\n\\a + 1");
    // Unfinished, or beside a \let, it's for Temml to read.
    expect(takeDefinitions("\\newcommand{\\a}{x", {})).toBe("\\newcommand{\\a}{x");
    expect(takeDefinitions("\\let\\b\\phi \\def\\phi{\\b}", {})).toBe("\\let\\b\\phi \\def\\phi{\\b}");
  });

  test("a formula is given those it uses, and what those use", () => {
    const macros = { "\\A": "\\B x", "\\B": "b", "\\C": "c" };
    expect(splitGiven(withDefinitions("\\A + 1", macros))).toEqual({ macros: { "\\A": "\\B x", "\\B": "b" }, tex: "\\A + 1" });
    expect(withDefinitions("\\Alpha", macros)).toBe("\\Alpha");
  });
});
