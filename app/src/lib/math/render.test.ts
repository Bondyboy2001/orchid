import { beforeAll, describe, expect, test, vi } from "vitest";
import { withDefinitions } from "./definitions";
import { renderMath } from "./render";

// jsdom gives MathML elements no `style`, which Temml writes to.
beforeAll(() => {
  Object.defineProperty(Element.prototype, "style", {
    configurable: true,
    get() {
      return ((this as { __style?: object }).__style ??= {});
    },
  });
});

describe("renderMath", () => {
  test("the first formula shows its source until Temml loads; the TeX an element was last asked for wins", async () => {
    const el = document.createElement("span");
    renderMath("a", el, false);
    expect(el.textContent).toBe("a");
    renderMath("b", el, false);
    await vi.waitFor(() => expect(el.querySelector("math")).not.toBeNull());
    expect(el.querySelectorAll("math")).toHaveLength(1);
    expect(el.textContent).toBe("b");
  });

  test("once loaded, a formula renders at once; display maths is marked", () => {
    const el = document.createElement("div");
    renderMath("x^2", el, true);
    expect(el.querySelector("math.tml-display")).not.toBeNull();
    expect(el.textContent).toBe("x2");
  });

  test("a diagram stands where it was written, its entries and labels typeset", () => {
    const el = document.createElement("div");
    renderMath("\\begin{aligned} x &= \\xymatrix{A \\ar[r]^f & B^2} \\end{aligned}", el, true);
    const diagram = el.querySelector("math mtable orchid-xymatrix")!;
    expect(Array.from(diagram.querySelectorAll(".xy-entry"), (entry) => entry.textContent)).toEqual(["A", "B2"]);
    expect(diagram.querySelector(".xy-label")!.textContent).toBe("f");
  });

  test("a formula's own commands, and those it's given, hold in it and in its diagrams", () => {
    const el = document.createElement("div");
    renderMath(withDefinitions("\\def\\y{Y}\\xymatrix{\\x \\ar[r]^\\y & \\y}", { "\\x": "X" }), el, true);
    expect(Array.from(el.querySelectorAll(".xy-entry, .xy-label"), (part) => part.textContent)).toEqual(["X", "Y", "Y"]);
    renderMath(withDefinitions("\\x + \\foo", { "\\x": "X" }), el, true);
    expect(el.querySelector(".temml-error")!.textContent).toBe("\\x + \\foo");
  });

  test.each([
    ["\\begin{array}{l*{2}{c}} a & b & c \\end{array}", "abc"],
    ["\\begin{array}{*{20}c} a & b \\end{array}", "ab"],
    ["x^\\bar y + C^\\dot,", "xy‾+C,˙"],
    ["x^\\frac12", "x12"],
    ["a \\text{ 5% of }% a comment\n b", "a 5% of b"],
  ])("reads %j as LaTeX or MathJax does", (tex, text) => {
    const el = document.createElement("div");
    renderMath(tex, el, true);
    expect(el.querySelector(".temml-error")).toBeNull();
    expect(el.textContent!.replace(/\u00a0/g, " ")).toBe(text);
  });

  test.each([
    ["\\frac{1}{", "Missing '}'"],
    ["{a}}", "Unexpected '}'"],
    ["\\left( x", "Missing '\\right'"],
    ["a_1_2", "Double subscript"],
    ["x^", "Nothing after '^'"],
    ["a +\n\\foo{x} +\nb", "Line 2: unknown command \\foo"],
    ["\\xymatrix{\nA \\ar[r] \\\\\n\\foo\n}", "Line 2: an arrow out of the diagram"],
    ["\\xymatrix{\nA \\ar[r]^\\foo & B}", "Line 2: unknown command \\foo"],
    ["\\xymatrix{A \\\\\n\\foo}", "Line 2: unknown command \\foo"],
  ])("display maths %j that doesn't parse says why: %s", (tex, reason) => {
    const el = document.createElement("div");
    renderMath(tex, el, true);
    expect(el.querySelector(".render-error")?.textContent).toBe(reason);
  });

  test("TeX that doesn't parse shows as its source in red, with no error message in the line", () => {
    const el = document.createElement("span");
    renderMath("\\frac{", el, false);
    const error = el.querySelector<HTMLElement>(".temml-error")!;
    expect(error.textContent).toBe("\\frac{");
    expect(el.textContent).not.toContain("ParseError");
  });

  test("TeX that crashes Temml renders in red too, without throwing", () => {
    const el = document.createElement("span");
    expect(() => renderMath("x^", el, false)).not.toThrow();
    const error = el.querySelector<HTMLElement>(".temml-error")!;
    expect(error.textContent).toBe("x^");
    expect(el.querySelector("math")).toBeNull();
  });

  test("renders common MathJax and LaTeXML compatibility macros without error", () => {
    for (const tex of ["\\mbox{where } x > 0", "x_1 + \\hdots + x_n", "\\Gamma(\\NVar{z})", "V = \\mathbbmss{R}^n", "a \\* b",
      // LaTeX's own.
      "\\lambda_\\min \\le \\bar \\mathbf{B}^2 + \\widetilde \\widetilde {a_{b}}", "\\begin{array}{r@{\\ }l|p{2cm}} a & b & c \\end{array}", "\\text{a\\dots b}",
      "\\begin{eqnarray*} a &=& b \\\\ c &\\le& \\{d\\} \\end{eqnarray*}", "\\begin{flalign} a &= b \\end{flalign}"]) {
      const el = document.createElement("span");
      renderMath(tex, el, tex.includes("align") || tex.includes("eqn"));
      expect(el.querySelector(".temml-error"), tex).toBeNull();
      expect(el.querySelector("math"), tex).not.toBeNull();
    }
  });
});
