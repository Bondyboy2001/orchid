import { markdown } from "@codemirror/lang-markdown";
import { highlightTree } from "@lezer/highlight";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import { highlightNow, loadLanguage } from "../agent/highlight";
import { namedMarks, sourceBuiltins } from "./builtins";
import { rust } from "./rust";
import { codeHighlight } from "./theme";
import { parsed, stubLayout } from "./testing";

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
    "    println!(\"{}\", 1); best.len(); HashMap::new();",
    "    macro_rules! twice { ($x:expr) => { $x * 2 } }",
    "    unsafe { move || 1 }",
    "}",
  ].join("\n");
  const c = coloured(text);
  for (const name of ["pub", "mut", "unsafe", "move"]) expect(c.get(name), name).toBe("var(--code-keyword)");
  const type = "var(--code-type, var(--code-property))";
  for (const name of ["i32", "Option", "Vec", "String", "'a"]) expect(c.get(name), name).toBe(type);
  for (const name of ["vec", "println", "longest", "len", "new", "twice", "macro_rules"]) expect(c.get(name), name).toBe("var(--code-function)");
});

test("an escape in a string and a `!` that means not have their own colours", () => {
  expect(coloured('fn f() { g("a\\n") }').get("\\n")).toBe("var(--code-escape)");
  expect(coloured("fn f() { !ok }").get("!")).toBe("var(--code-operator)");
});

const NAMES = [
  "#[derive(Debug, Clone)]",
  "fn main() {",
  "    let m = HashMap::new();",
  "    let s = std::mem::swap(MAX_SIZE, i32::MAX);",
  "    let str = Some(Shape::Unit);",
  "    assert_eq!(x as u8, None, f(1));",
  "    m % n",
  "}",
].join("\n");
const TYPES = ["Debug", "Clone", "HashMap", "MAX_SIZE", "MAX", "Some", "Shape", "Unit", "u8", "None"];

test("types, variants and primitives are coloured wherever they stand, in a note", () => {
  const doc = `\`\`\`rust\n${NAMES}\n\`\`\`\n`;
  const state = parsed(EditorState.create({ doc, extensions: markdown({ codeLanguages: () => rust().language }) }));
  const marks = namedMarks(state, syntaxTree(state).topNode.firstChild!, 0, doc.length);
  const seen = marks.map((r) => state.sliceDoc(r.from, r.to));
  expect(seen).toEqual([...TYPES, "f"]);
});

test("and in a source file, and in a chat", async () => {
  stubLayout();
  const view = new EditorView({
    state: parsed(EditorState.create({ doc: NAMES, extensions: [rust(), sourceBuiltins(() => "rs")] })),
    parent: document.body,
  });
  try {
    expect([...view.dom.querySelectorAll(".cm-type, .cm-builtin")].map((el) => el.textContent)).toEqual([...TYPES, "f"]);
  } finally {
    view.destroy();
  }
  await loadLanguage("rust");
  const spans = highlightNow(NAMES, "rust")!.flat();
  expect(spans.filter((s) => /cm-(type|builtin)/.test(s.cls)).map((s) => s.text)).toEqual([...TYPES, "f"]);
});
