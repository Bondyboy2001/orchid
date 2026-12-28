import { describe, expect, test } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import { leanOutline, outlineOf, outlineOfState, typesetOutline } from "./outline";

const outline = (text: string) => outlineOf(text).map((h) => [h.level, h.text, h.line]);

// The same cases the core's parser is checked against (`outline_fixtures` in
// crates/orchid-core/tests/fixtures/outline.json): the live outline must agree with it.
import raw from "../../../../crates/orchid-core/tests/fixtures/outline.json?raw";
const fixtures = JSON.parse(raw) as { name: string; text: string; headings: [number, string, number][] }[];

describe("outlineOf matches the core on the shared fixtures", () => {
  test.each(fixtures.map((f) => [f.name, f] as const))("%s", (_name, f) => {
    expect(outline(f.text)).toEqual(f.headings);
  });
});

describe("outlineOfState matches outlineOf on the shared fixtures", () => {
  test.each(fixtures.map((f) => [f.name, f] as const))("%s", (_name, f) => {
    const state = EditorState.create({ doc: f.text, extensions: [markdown({ extensions: [GFM] })] });
    ensureSyntaxTree(state, state.doc.length, 5000);
    const got = outlineOfState(state);
    expect(got).not.toBeNull();
    expect(got!.map((h) => [h.level, h.text, h.line])).toEqual(f.headings);
  });
});

describe("typesetOutline", () => {
  const heads = (path: string, text: string) => typesetOutline(path, text).map((h) => [h.level, h.text, h.line]);
  test("Typst headings by their = count, labels dropped, none in raw blocks or comments", () => {
    expect(heads("a.typ", "= Intro\ntext\n== Proof <thm>\n```\n= not this\n```\n// = nor this\n=== Deep")).toEqual([
      [1, "Intro", 0],
      [2, "Proof", 2],
      [3, "Deep", 7],
    ]);
  });
  test("LaTeX sections with stars, short titles and nested braces; not in comments or verbatim", () => {
    const text = [
      "\\documentclass{article}",
      "\\section{The \\emph{Riemann} hypothesis}",
      "% \\section{Commented}",
      "\\subsection*[Short]{Zeros of $\\zeta$}",
      "\\begin{verbatim}", "\\section{Code}", "\\end{verbatim}",
      "\\chapter{Two}",
    ].join("\n");
    expect(heads("p.tex", text)).toEqual([
      [3, "The Riemann hypothesis", 1],
      [4, "Zeros of $\\zeta$", 3],
      [2, "Two", 7],
    ]);
  });
});

test("a Lean file's outline has the declarations with attributes", () => {
  const lean = "@[simp] theorem foo : x = x := rfl\ntheorem bar : y := z\n@[ext] structure P where\n@[simp, norm_cast] @[inline] private def q := 1\n";
  expect(leanOutline(lean).map((h) => h.text)).toEqual(["theorem foo", "theorem bar", "structure P", "def q"]);
});
