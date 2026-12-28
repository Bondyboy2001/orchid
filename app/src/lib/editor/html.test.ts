import { expect, test } from "vitest";
import type { EditorView } from "@codemirror/view";
import { closesDetails, HtmlWidget, mathPieces, onlyStyleOrScript, opensDetails, sanitize, typesetMaths } from "./html";

const shown = (html: string) => {
  const box = document.createElement("div");
  box.append(sanitize(html));
  return box.innerHTML;
};

test("HTML shows without scripts, frames, forms, handlers or script links", () => {
  expect(shown('<p align="center"><b>Hi</b> <script>alert(1)</script></p>')).toBe('<p align="center"><b>Hi</b> </p>');
  expect(shown('<img src="x.png" onerror="alert(1)">')).toBe('<img src="x.png">');
  expect(shown('<a href="javascript:alert(1)">x</a> <a href=" JaVaScRiPt:alert(1)">y</a>')).toBe("<a>x</a> <a>y</a>");
  expect(shown('<iframe src="https://example.com"></iframe><form><input></form><style>p{}</style>ok')).toBe("ok");
  expect(shown('<a href="https://example.com">fine</a>')).toBe('<a href="https://example.com">fine</a>');
});

test("an opening <details> is told from one that closes itself", () => {
  expect(opensDetails("<details><summary>Answer</summary>")).toBe(true);
  expect(opensDetails('<details open>\n<summary>A</summary>')).toBe(true);
  expect(opensDetails("<details><summary>A</summary>B</details>")).toBe(false);
  expect(opensDetails("<div>x</div>")).toBe(false);
  expect(closesDetails("</details>")).toBe(true);
  expect(closesDetails("text\n</details>  ")).toBe(true);
});

test("<style> stays only when asked for", () => {
  const box = document.createElement("div");
  box.append(sanitize("<style>p{}</style><p>ok</p><script>x</script>", true));
  expect(box.innerHTML).toBe("<style>p{}</style><p>ok</p>");
});

test("a block that is only a <style> or <script> is told apart", () => {
  expect(onlyStyleOrScript("<style>\na{}\n</style>")).toBe(true);
  expect(onlyStyleOrScript("<style>a{}</style><p>x</p>")).toBe(false);
});

test("maths in HTML text is read as the editor reads it in a line", () => {
  expect(mathPieces("Let $s = \\sigma + it$ be")).toEqual(["Let ", { tex: "s = \\sigma + it", display: false }, " be"]);
  expect(mathPieces("$$x^2$$")).toEqual([{ tex: "x^2", display: true }]);
  expect(mathPieces("costs $5 and $10")).toBe(null);
  expect(mathPieces("\\$ and $x$")).toEqual(["$ and ", { tex: "x", display: false }]);
  expect(mathPieces("no maths")).toBe(null);
});

test("maths typesets in HTML text and SVG labels, never in code", () => {
  const box = document.createElement("div");
  box.innerHTML = '<p>Zero $\\rho$</p><code>$x$</code><svg><text x="200" y="430" text-anchor="middle" font-size="14" fill="#555">$\\sigma$</text><text x="1" y="2">plain</text></svg>';
  expect(typesetMaths(box)).toBe(true);
  expect(box.querySelector("p .cm-math")).not.toBe(null);
  expect(box.querySelector("code")!.textContent).toBe("$x$");
  const object = box.querySelector("svg foreignObject")!;
  expect(object.getAttribute("x")).toBe("200");
  expect(object.querySelector("div")!.style.cssText).toContain("font-size: 14px");
  expect(object.querySelector(".cm-math")).not.toBe(null);
  expect(box.querySelectorAll("svg text").length).toBe(1); // "plain" stays SVG text
  const none = document.createElement("div");
  none.innerHTML = "<p>$5 each</p>";
  expect(typesetMaths(none)).toBe(false);
});

test("HTML with <script> renders inside a sandboxed iframe without allow-same-origin", () => {
  const view = { contentDOM: document.createElement("div") } as unknown as EditorView;
  const widget = new HtmlWidget("<div><button>Play</button></div><script>window.x = 1</script>", null, null);
  const dom = widget.toDOM(view);
  const frame = dom.querySelector("iframe.cm-html-frame");
  expect(frame).not.toBe(null);
  expect(frame!.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  widget.destroy(dom);
});
