import { highlightTree, tags as t, tagHighlighter } from "@lezer/highlight";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { typst } from "./typst";

/** Each styled stretch of `text` with the classes its tags give. */
function styled(text: string): [string, string][] {
  const state = EditorState.create({ doc: text, extensions: [typst()] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  const highlighter = tagHighlighter([
    { tag: t.heading1, class: "h1" },
    { tag: t.heading2, class: "h2" },
    { tag: t.strong, class: "strong" },
    { tag: t.emphasis, class: "em" },
    { tag: t.keyword, class: "kw" },
    { tag: t.function(t.variableName), class: "fn" },
    { tag: t.definition(t.variableName), class: "def" },
    { tag: t.propertyName, class: "prop" },
    { tag: t.string, class: "str" },
    { tag: t.special(t.string), class: "math" },
    { tag: t.number, class: "num" },
    { tag: t.comment, class: "comment" },
    { tag: t.labelName, class: "label" },
    { tag: t.monospace, class: "raw" },
    { tag: t.meta, class: "meta" },
    { tag: t.link, class: "link" },
  ]);
  const out: [string, string][] = [];
  highlightTree(tree, highlighter, (from, to, classes) => out.push([text.slice(from, to), classes]));
  return out;
}

/** The classes of the stretch holding `piece` (neighbours styled alike merge). */
const classOf = (text: string, piece: string) => styled(text).find(([s]) => s.includes(piece))?.[1].split(" ")[0];

test("markup: headings by level, strong, emphasis, labels, raw, comments", () => {
  const text = "= Title\n== Part\nSome *bold* and _slanted_ text <intro> see @intro.\n`code` // note\nsnake_case stays";
  expect(classOf(text, "= Title")).toBe("h1");
  expect(classOf(text, "Part")).toBe("h2");
  expect(classOf(text, "bold")).toBe("strong");
  expect(classOf(text, "slanted")).toBe("em");
  expect(classOf(text, "<intro>")).toBe("label");
  expect(classOf(text, "@intro")).toBe("label");
  expect(classOf(text, "`code`")).toBe("raw");
  expect(classOf(text, "// note")).toBe("comment");
  // An underscore inside a word starts no emphasis.
  expect(styled(text).some(([s, c]) => s.includes("stays") && c === "em")).toBe(false);
});

test("code after #: statements run to the line's end, expressions to their end", () => {
  const text = '#set text(size: 11pt, font: "Libertinus")\n#let total = 3\nSum: #calc.max(1, total) done';
  expect(classOf(text, "set")).toBe("kw");
  expect(classOf(text, "text")).toBe("fn");
  expect(classOf(text, "size")).toBe("prop");
  expect(classOf(text, "11pt")).toBe("num");
  expect(classOf(text, '"Libertinus"')).toBe("str");
  expect(classOf(text, "total")).toBe("def");
  expect(classOf(text, "max")).toBe("fn");
  // Back in markup after the call.
  expect(styled(text).some(([s]) => s.includes("done"))).toBe(false);
});

test("content blocks are markup again, maths is maths", () => {
  const text = "#figure(caption: [A *big* one])[x]\n$ sum_(i=1)^n i $ after";
  expect(classOf(text, "big")).toBe("strong");
  expect(classOf(text, "sum")).toBe("fn");
  expect(classOf(text, "1")).toBe("num");
  expect(styled(text).some(([s]) => s.includes("after"))).toBe(false);
});

test("a raw block keeps its contents raw across lines", () => {
  const text = "```rust\nlet x = *y*;\n```\n*after*";
  expect(classOf(text, "let x = *y*;")).toBe("raw");
  expect(classOf(text, "after")).toBe("strong");
});
