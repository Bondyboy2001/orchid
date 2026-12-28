import { highlightTree } from "@lezer/highlight";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { rust } from "./rust";
import { codeHighlight } from "./theme";
import { parsed } from "./testing";

/** Each piece of `text` with the colour the code style gives it ("" for none). */
function coloured(text: string): Map<string, string> {
  const tree = syntaxTree(parsed(EditorState.create({ doc: text, extensions: [rust()] })));
  const rules = new Map<string, string>();
  for (const rule of codeHighlight.module?.getRules().split("\n") ?? []) {
    const m = /^\.(\S+) \{color: ([^;]+)/.exec(rule);
    if (m) rules.set(m[1], m[2]);
  }
  const out = new Map<string, string>();
  highlightTree(tree, codeHighlight, (from, to, classes) => {
    const colour = classes.split(" ").map((c) => rules.get(c)).find(Boolean) ?? "";
    out.set(text.slice(from, to), colour);
  });
  return out;
}

test("Rust's modifiers, types, macros and lifetimes are all coloured", () => {
  const text = [
    "pub fn longest<'a>(xs: &'a [i32]) -> Option<&'a i32> {",
    "    let mut best: Vec<String> = vec![];",
    "    println!(\"{}\", best.len());",
    "    macro_rules! twice { ($x:expr) => { $x * 2 } }",
    "    unsafe { move || 1 }",
    "}",
  ].join("\n");
  const c = coloured(text);
  const keyword = "var(--code-keyword)";
  expect(c.get("pub")).toBe(keyword);
  expect(c.get("mut")).toBe(keyword);
  expect(c.get("unsafe")).toBe(keyword);
  expect(c.get("move")).toBe(keyword);
  const type = "var(--code-type, var(--code-property))";
  for (const name of ["i32", "Option", "Vec", "String"]) expect(c.get(name), name).toBe(type);
  expect(c.get("vec")).toBe("var(--code-meta)");
  expect(c.get("println")).toBe("var(--code-meta)");
  expect(c.get("'a")).toBe("var(--code-meta)");
  expect(c.get("$x")).toBe("var(--code-meta)");
  expect(c.get("longest")).toBe("var(--code-function)");
});
