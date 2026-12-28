import { describe, expect, test } from "vitest";
import { type Formula, numberFormulasWithKey } from "./numbering";

/** Each formula's TeX after numbering, `$…$` inline and `$$…$$` display. */
function numbered(...sources: string[]): string[] {
  const formulas: Formula[] = sources.map((s, from) => {
    const display = s.startsWith("$$");
    return { from, display, tex: s.slice(display ? 2 : 1, display ? -2 : -1) };
  });
  const out = numberFormulasWithKey(formulas).tex;
  return formulas.map((f) => out.get(f.from) ?? f.tex);
}

describe("equation numbers", () => {
  test("a labelled formula is numbered and \\eqref / \\ref show its number", () => {
    expect(numbered("$hello \\label{h}$", "$\\eqref{h}$", "$\\ref{h}$")).toEqual(["hello \\label{h}", "\\text{(1)}", "\\text{1}"]);
  });

  test("display math shows its number; references may come first", () => {
    expect(numbered("$see \\eqref{b}$", "$$a\\label{a}$$", "$$b\\label{b}$$", "$$c$$")).toEqual([
      "see \\text{(2)}", "a\\label{a}\\tag{1}", "b\\label{b}\\tag{2}", "c",
    ]);
  });

  test("an unknown label is ??", () => {
    expect(numbered("$\\eqref{nope} \\ref{nope}$")).toEqual(["\\text{(??)} \\text{??}"]);
  });

  test("equation and align number as LaTeX does: each row, not starred or \\notag", () => {
    expect(
      numbered(
        "$$\\begin{equation}x\\end{equation}$$",
        "$$\\begin{align}a&=b\\label{r}\\\\c&=d\\notag\\\\e&=f\\end{align}$$",
        "$$\\begin{align*}g\\end{align*}$$",
        "$\\eqref{r}$",
      ),
    ).toEqual([
      "\\begin{equation}x\\tag{1}\\end{equation}",
      "\\begin{align}a&=b\\label{r}\\tag{2}\\\\c&=d\\notag\\\\e&=f\\tag{3}\\end{align}",
      "\\begin{align*}g\\end{align*}",
      "\\text{(2)}",
    ]);
  });

  test("rows of a matrix or split inside don't count; their labels are the row's", () => {
    expect(numbered("$$\\begin{equation}\\begin{split}a\\\\b\\label{s}\\end{split}\\end{equation}$$", "$\\eqref{s}$")).toEqual([
      "\\begin{equation}\\begin{split}a\\\\b\\label{s}\\end{split}\\tag{1}\\end{equation}",
      "\\text{(1)}",
    ]);
  });

  test("\\tag gives its own text and takes no number", () => {
    expect(numbered("$$x\\tag{*}\\label{star}$$", "$$y\\label{y}$$", "$\\eqref{star} \\eqref{y}$")).toEqual([
      "x\\tag{*}\\label{star}", "y\\label{y}\\tag{1}", "\\text{(*)} \\text{(1)}",
    ]);
  });

  test("multline is numbered once, on its last row", () => {
    expect(numbered("$$\\begin{multline}a\\label{m}\\\\b\\end{multline}$$")).toEqual([
      "\\begin{multline}a\\label{m}\\notag\\\\b\\tag{1}\\end{multline}",
    ]);
  });

  test("formulas without labels, references or numbered environments are left alone", () => {
    expect(numberFormulasWithKey([{ from: 0, tex: "\\frac{a}{b}", display: true }]).tex.size).toBe(0);
  });
});
