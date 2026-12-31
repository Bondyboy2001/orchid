import { describe, expect, test } from "vitest";
import { errorLabel, errorOnLine, htmlSvgFails, svgFails } from "./renderError";

describe("render errors", () => {
  test("an SVG that parses doesn't fail", () => {
    expect(svgFails('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>')).toBe(false);
    expect(svgFails('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBe(false);
  });

  test("an SVG with a mistake fails", () => {
    expect(svgFails('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10"></svg>')).toBe(true);
    expect(svgFails('<svg xmlns="http://www.w3.org/2000/svg"><circle r=5/></svg>')).toBe(true);
    expect(svgFails("not an image")).toBe(true);
    expect(svgFails('<html xmlns="http://www.w3.org/1999/xhtml"></html>')).toBe(true);
  });

  test("only HTML that is an SVG is checked", () => {
    expect(htmlSvgFails("<div><b>unclosed</div>")).toBe(false);
    expect(htmlSvgFails('<svg width="20"><rect></svg>')).toBe(true);
    expect(htmlSvgFails('<svg width="20"><rect/></svg>\n')).toBe(false);
    expect(htmlSvgFails('<svg width="20"><rect/></svg> <svg width="20"><circle r="5"/></svg>')).toBe(false);
    expect(htmlSvgFails('<svg width="20"><rect/></svg> <svg width="20"><rect></svg>')).toBe(true);
  });
});

test("an error says its line only where there are several", () => {
  expect(errorOnLine("a\nb", 2, "Tag mismatch.")).toBe("Line 2: tag mismatch");
  expect(errorOnLine("a", 1, "tag mismatch")).toBe("Tag mismatch");
  expect(errorOnLine("a\nb", null, "tag mismatch")).toBe("Tag mismatch");
  expect(errorLabel().textContent).toBe("Error");
});
