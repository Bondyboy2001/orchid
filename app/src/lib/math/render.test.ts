import { beforeAll, describe, expect, test, vi } from "vitest";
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

  test("TeX that doesn't parse shows as its source in red, with no error message", () => {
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
    for (const tex of ["\\mbox{where } x > 0", "x_1 + \\hdots + x_n", "\\Gamma(\\NVar{z})", "V = \\mathbbmss{R}^n"]) {
      const el = document.createElement("span");
      renderMath(tex, el, false);
      expect(el.querySelector(".temml-error"), tex).toBeNull();
      expect(el.querySelector("math"), tex).not.toBeNull();
    }
  });
});
