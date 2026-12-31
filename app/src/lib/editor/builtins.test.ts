import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import { builtinMarks, cachedBuiltinMarks, magicRanges, sourceBuiltins } from "./builtins";
import { isPython } from "../notebook/notebook";
import { parsed, stubLayout } from "./testing";

const marked = (created: EditorState) => {
  const state = parsed(created);
  return builtinMarks(state, 0, state.doc.length).map((r) => state.sliceDoc(r.from, r.to));
};

test("Python's built-in names are picked out in a note's code blocks, however indented", () => {
  const doc = "x\n\n```python\nprint(range(3))\nx = len(y)\n\nz = abs(1)\n```\n\n- item\n\n  ```python\n  a = max(1)\n  b = min(2)\n  ```\n";
  const state = EditorState.create({ doc, extensions: markdown({ codeLanguages: () => python().language }) });
  expect(marked(state)).toEqual(["print", "range", "len", "abs", "max", "min"]);
});

test("and in a Python file, names that only look alike left alone", () => {
  const state = EditorState.create({ doc: "def f(lens):\n    return sorted(lens), printer, obj.len\n", extensions: python() });
  expect(marked(state)).toEqual(["sorted"]);
});

test("Python's built-in names are picked out in blockquoted code blocks", () => {
  const doc = "> ```python\n> print(range(3))\n> x = len(y)\n> ```\n";
  const state = EditorState.create({ doc, extensions: markdown({ codeLanguages: () => python().language }) });
  expect(marked(state)).toEqual(["print", "range", "len"]);
});

test("Python is named by its info string or extension", () => {
  for (const name of ["python", "Python3", "py", "pyi", "ipython", "manim"]) expect(isPython(name), name).toBe(true);
  for (const name of ["js", "pythonic", ""]) expect(isPython(name), name).toBe(false);
});

test("magicRanges picks out chained %% cell magics on one line, skipping quoted ones", () => {
  const picks = (src: string) => magicRanges(src).map(([a, b]) => src.slice(a, b));
  expect(picks("%%error %%pytest\ndef test_a(): pass")).toEqual(["%%error", "%%pytest"]);
  expect(picks("%%error AssertionError %%pytest -v")).toEqual(["%%error", "%%pytest"]);
  expect(picks("> %%capture out %%time %%pytest")).toEqual(["%%capture", "%%time", "%%pytest"]);
  expect(picks('%%bash echo "%%notmagic" 100%%')).toEqual(["%%bash"]);
  expect(picks("%time %%notchained")).toEqual(["%time"]);
});

test("builtinMarks with rootNode matches full-tree scan on fenced and blockquoted blocks", () => {
  const doc = "x\n\n```python\nprint(range(3))\n```\n\n> ```python\n> len(abs(-1))\n> ```\n";
  const state = parsed(EditorState.create({ doc, extensions: markdown({ codeLanguages: () => python().language }) }));
  const byRoot: string[] = [];
  syntaxTree(state).iterate({
    enter: (ref) => {
      if (ref.name !== "FencedCode") return;
      const marks = builtinMarks(state, ref.from, ref.to, ref.node);
      for (const m of marks) byRoot.push(state.sliceDoc(m.from, m.to));
      return false;
    },
  });
  expect(byRoot).toEqual(["print", "range", "len", "abs"]);
});

test("sourceBuiltins updates incrementally on inline edits and falls back on quotes/comments/newlines", () => {
  stubLayout();
  const doc = "prin(1)\nlen(x)\n";
  const view = new EditorView({
    state: parsed(EditorState.create({ doc, extensions: [python(), sourceBuiltins(() => "py")] })),
    parent: document.body,
  });
  try {
    const builtins = () => [...view.dom.querySelectorAll(".cm-builtin")].map((el) => el.textContent);
    expect(builtins()).toEqual(["len"]);
    // Inline edit turning `prin` -> `print`
    view.dispatch({ changes: { from: 4, insert: "t" } });
    expect(builtins()).toEqual(["print", "len"]);
    // Inline edit turning `print` -> `printx`
    view.dispatch({ changes: { from: 5, insert: "x" } });
    expect(builtins()).toEqual(["len"]);
    // Fallback edit: commenting out `len(x)`
    const lenStart = view.state.doc.line(2).from;
    view.dispatch({ changes: { from: lenStart, insert: "# " } });
    expect(builtins()).toEqual([]);
    // Fallback edit: newline restoring `len(x)` on next line
    view.dispatch({ changes: { from: lenStart + 2, insert: "\n" } });
    expect(builtins()).toEqual(["len"]);
  } finally {
    view.destroy();
  }
});

test("cachedBuiltinMarks matches builtinMarks while scrolling up and down a large (>4KB) Python block", () => {
  const lines = Array.from({ length: 180 }, (_, i) => `value_${i} = sum(range(len([${i}, ${i + 1}, ${i + 2}]))) + abs(-${i})`);
  const doc = "```python\n" + lines.join("\n") + "\n```\n";
  expect(doc.length).toBeGreaterThan(4096);
  const state = parsed(EditorState.create({ doc, extensions: markdown({ codeLanguages: () => python().language }) }));
  const fence = syntaxTree(state).topNode.firstChild!;
  const codeText = fence.getChild("CodeText")!;

  const sliceText = (from: number, to: number) =>
    cachedBuiltinMarks(state, fence, codeText.from, codeText.to, from, to).map((r) => `${r.from}:${state.sliceDoc(r.from, r.to)}`);
  const expectedText = (from: number, to: number) =>
    builtinMarks(state, from, to, fence)
      .sort((a, b) => a.from - b.from || a.to - b.to)
      .map((r) => `${r.from}:${state.sliceDoc(r.from, r.to)}`);

  // Simulate scrolling down line-by-line, back up, and jumping far down.
  for (const top of [2, 3, 4, 10, 5, 2, 120, 121, 118]) {
    const from = state.doc.line(top).from;
    const to = state.doc.line(top + 24).to;
    expect(sliceText(from, to)).toEqual(expectedText(from, to));
  }
});
