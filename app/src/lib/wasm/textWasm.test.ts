import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseTable } from "../editor/blocks";
import { ReferenceCollector, scanLines, scanWithWasm } from "../editor/crossReferences";
import { linkMentionInText } from "../ui/mentions";
import { subpathLine } from "../state/navigation";
import { beforeAll, describe, expect, test, vi } from "vitest";
import rawOutlineFixtures from "../../../../crates/orchid-core/tests/fixtures/outline.json?raw";
import { outlineOf } from "../state/outline";
import { preloadTextWasm, scanText, vaultOrder } from "./textWasm";

const fixtures = JSON.parse(rawOutlineFixtures) as { name: string; text: string; headings: [number, string, number][] }[];

describe("orchid-text-wasm outline", () => {
  beforeAll(async () => {
    expect(await preloadTextWasm()).toBe(true);
  });

  test("matches shared core fixtures via outlineOf", () => {
    for (const f of fixtures) {
      expect(outlineOf(f.text).map((h) => [h.level, h.text, h.line])).toEqual(f.headings);
    }
  });

  test("handles empty notes, headings with emojis, and large notes", () => {
    expect(outlineOf("")).toEqual([]);
    expect(outlineOf("No headings here\nJust prose\n")).toEqual([]);
    expect(outlineOf("# 🚀 Launch ^h-emoji")).toEqual([{ level: 1, text: "🚀 Launch", line: 0 }]);
  });
});

test("link labels respect indentation, block quotes, brackets and line boundaries", async () => {
  await preloadTextWasm();
  const md = "[first]: dest\n> > [next]: another\ninline [no]:\n[]: nope\n[a[b]: x\r\n[bad]\n";
  const spans = scanText(md, "links_wasm")!;
  const labels = [];
  for (let i = 0; i < spans.length; i += 2) labels.push(md.slice(spans[i], spans[i + 1]));
  expect(labels).toEqual(["first", "next", "a[b"]);
  expect(scanText("é [label]: value", "links_wasm")).toBeNull();
});

test("English vault sort agrees with numeric collation and keeps ties stable", async () => {
  await preloadTextWasm();
  const en = new Intl.Collator("en", { sensitivity: "base", numeric: true });
  const names = ["File 02", "file 2", "file 10", "file_2", "a-b", "A.b", "a b", "a_b", "2", "10", "Alpha"];
  const entries = names.flatMap(name => [0, 1].map(folder => ({ name, folder })));
  const order = vaultOrder(entries, en)!;
  expect(Array.from(order, i => entries[i])).toEqual(entries.slice().sort((a, b) => b.folder - a.folder || en.compare(a.name, b.name)));
  expect(vaultOrder([{ name: "Résumé", folder: 0 }], en)).toBeNull();
  expect(vaultOrder(entries, new Intl.Collator("es"))).toBeNull();
});

test("block jumps preserve line endings, ID boundaries and standalone targets", async () => {
  const { blockLineWasm } = await import("./textWasm");
  await preloadTextWasm();
  const prefix = "🌿".repeat(5000) + "\r\nword^id\r^id-more\n\nbody\r\n";
  const text = prefix + "\u00a0^id\t\nnext ^id";
  expect(blockLineWasm(text, "id")).toEqual({ line: 5, standalone: true });
  expect(subpathLine(text, "^id")).toBe(5);
  expect(subpathLine(text, "^id", true)).toBe(4);
  expect(subpathLine(prefix + "inline ^id", "^id", true)).toBe(5);
  expect(subpathLine(prefix, "^id")).toBeNull();
});

test("table body spans preserve optional pipes, whitespace and uneven rows", async () => {
  expect(await preloadTextWasm()).toBe(true);
  expect(Array.from(scanText(" | a | b |", "table_wasm")!)).toEqual([2, 3, 4, 7, 8]);
  for (const row of [" | | ", "|", "a||", "|x|y|z|extra|", "a||b", "a|", "  ", "|\\|", "[[a|b]]", "é"]) {
    const table = "a|b|c\n-|-|-\n" + (row + "\n").repeat(128);
    expect(parseTable(table, true)).toEqual(parseTable(table, false));
  }
});

test("equation numbering WASM matches TS across environments, tags, duplicates and Unicode", async () => {
  // Fresh modules: until text.wasm loads, numbering runs in TypeScript.
  vi.resetModules();
  const { numberFormulasWithKey } = await import("../math/numbering");
  const { preloadTextWasm, tryNumberFormulasWasm } = await import("./textWasm");
  const formulas = [
    { from: 0, tex: "\\begin{equation}x\\label{e1}\\end{equation}", display: true },
    { from: 50, tex: "\\begin{align}a&=b\\label{dup}\\\\c&=d\\notag\\\\e&=f\\nonumber\\\\g&=h\\tag*{★}\\end{align}", display: true },
    { from: 200, tex: "\\begin{multline}u\\label{m}\\\\v\\end{multline}", display: true },
    { from: 300, tex: "\\begin{align*}ignored\\end{align*}", display: true },
    { from: 400, tex: "🚀 \\label{dup} \\notagx \\\\label{esc}", display: true },
    { from: 500, tex: "\\eqref{e1} \\ref{dup} \\eqref{m} \\eqref{missing}", display: false },
  ];
  const ts = numberFormulasWithKey(formulas);
  expect(await preloadTextWasm()).toBe(true);
  const wasm = tryNumberFormulasWasm(formulas)!;
  expect(wasm).not.toBeNull();
  expect(ts).toEqual(wasm);
  expect(wasm.tex.get(0)).toBe("\\begin{equation}x\\label{e1}\\tag{1}\\end{equation}");
  expect(wasm.tex.get(200)).toBe("\\begin{multline}u\\label{m}\\notag\\\\v\\tag{3}\\end{multline}");
  expect(wasm.tex.get(500)).toBe("\\text{(1)} \\text{4} \\text{(3)} \\text{(??)}");
});

test("cross-references are read the same by both scanners", async () => {
  await preloadTextWasm();
  const kinds = new Set<string>();
  for (const note of CROSS_REFERENCES) {
    const [ts, rust] = [new ReferenceCollector(), new ReferenceCollector()];
    scanLines(note.split("\n"), ts);
    expect(scanWithWasm(note, rust)).toBe(true);
    expect(rust, note).toEqual(ts);
    for (const key of ts.targets.keys()) kinds.add("target " + key.slice(0, 1));
    for (const { key } of ts.mentions) kinds.add("mention " + key.slice(0, 1));
  }
  expect([...kinds].sort()).toEqual(["B", "E", "F", "L", "S", "T"].flatMap((k) => [`mention ${k}`, `target ${k}`]).sort());
});

// `text.wasm` takes over for longer text, so a rule's result must not change
// when the note grows.
const padding = "\n" + "filler ".repeat(1500);

test("block ids are found the same in short and long notes", () => {
  for (const note of ["a ^id", "a\n^id\nb", "a^id\nb ^id ", "\tx ^id-2\ny\t^id", "para\n\n^id", "$$\nx\n$$\n\n^id", "é ^id\n🌿 ^other"]) {
    for (const reveal of [false, true]) {
      expect(subpathLine(note + padding, "^id", reveal), note).toBe(subpathLine(note, "^id", reveal));
    }
  }
});

test("mentions are linked the same in short and long notes", () => {
  for (const note of [
    "see Term here",
    "---\ntitle: Term\n---\nA term.",
    "---\ntitle: Term\n... \nA term.",
    "---\nTerm, never closed",
    "```\nTerm\n```\n~~~\nTerm\n```\n~~~\nTerm",
    "> ```\n> Term\n> ```\n> Term",
    "[[Term]] and `Term` and Term",
    "terminal\nTerm-like",
  ]) {
    for (const line of [1, 2, 4]) {
      expect(linkMentionInText(note + padding, line, "Term"), note).toBe(linkMentionInText(note, line, "Term") + padding);
    }
  }
});

test("text.wasm is built from the Rust sources beside it", () => {
  // Otherwise: sh scripts/build-wasm.sh text
  const now = execFileSync("sh", ["../scripts/text-wasm-hash.sh"], { encoding: "utf8" });
  expect(readFileSync("src/lib/wasm/text.wasm.source-hash", "utf8")).toBe(now);
});

const CROSS_REFERENCES = [
  "# 1.2 Limits and more\n## Chapter 3: Maps\n### Section 4.1 — Paths\n# 5\nSee Section 1.2, Chapter 3 and section 4.1.",
  "**Figure 2.1:** A plot\nFigure 2.2. Another\n> [!figure] Figure 3 caption\n> [!table] **Table 1.1** Values\nTable A.1: x\nFigures 2.1, 2.2 and 3; Tables 1.1–1.2, Figure [2.1a] (left) and 2.2, Fig 2.1.",
  "> [!theorem] Theorem 2a Name\n**Definition 1.1.** A map\nLemma 4: x\nProposition 5.\nCorollary 6 \nExample 7:\nBy Theorem 2a, Definition 1.1, lemma 4 and Example 7. The theorem 9 is missing.",
  "$$\nx = 1 \\tag{1.2}\n\\label{eq:one}\n$$\n$$ y \\tag*{E.3} \\label{eq:two} $$\n$$\nz (\\text{E1.4})\n$$\nSee (1.2), Eq. (1.2), Equation (3), (E.3), \\eqref{eq:one} and $\\eqref{eq:two}$; `\\eqref{eq:no}`.",
  "$$\nunclosed \\tag{9.9}\n\\label{eq:open}",
  "```\nFigure 1.1: code\nSee Figure 1.1\n```\n~~~\nTable 1.1: x\n```\n~~~\n> ````\n> Figure 1.2: y\n> ````\nFigure 1.3: real",
  "See `Figure 1.1`, ``Figure ` 1.1``, $Figure 1.1$, [Figure 1.1](x.md), [Figure 1.1](#), [[Figure 1.1]] and Figure 1.1.\nFigure 1.1: here",
  "🌿 Figure 1.1: naïve 🌿\né See figure 1.1 — Table 2.3, 𝒳 (1.2) and Section 1.1\n# 1.1 Überblick 🌿\n$$ 🌿 \\label{π} \\tag{1.2} $$\n\\eqref{π}",
  "\tFigure 1.1: tab\n    > Table 1.2: nested\nFigure\u00a01.1 and Figure\u00851.1\nFigures 1.1a, 1.1b, and 1.1c\nFigure 1.1.\n",
];

test("footnotes, superscripts, citations and codeOutline WASM match TS", async () => {
  const { Text } = await import("@codemirror/state");

  const fnNote = [
    "Intro 🌿 with [^a] and `[^code]` and [^b] and [^a] again.",
    "```",
    "[^fenced]: not a def",
    "[^fenced]",
    "```",
    "[^a]: First **note**",
    "continued on line 2 with [^c].",
    "",
    "[^b]: Second",
    "[^unused]: Never referenced",
    "Text with <sup>1</sup> and \\<sup>2</sup> and `<sup>3</sup>` and <sup>1</sup>.",
    "<sup>1</sup> https://example.com",
    "Text 🌿 <sup>2</sup>.",
    "<sup>2</sup> <https://orchid.example>.",
    "",
    "See [Knuth84, Vaswani17; Foo<sup>+</sup>] and [Bar⁺] and ![img](x.png) and [link](x.md) and [anchor](#).",
    "## References",
    "[Knuth84] Donald Knuth, *The TeXbook*.",
    "- [Vaswani17] Attention is all you need.",
    "1. [Foo+] Extra entry.",
    "[Bar+] Unicode plus.",
    "## After",
    "[NotBib] Ignored after heading.",
  ].join("\n");

  const doc = Text.of(fnNote.split("\n"));

  // Run TS (fresh modules before WASM loads) vs WASM (after preloadTextWasm).
  vi.resetModules();
  const fnTs = (await import("../editor/footnotes")).footnotesOf(doc);
  const supTs = (await import("../editor/footnotes")).superscriptNote(doc, fnNote.indexOf("<sup>1</sup>"));
  const citTs = (await import("../editor/citations")).citationMarks(doc, fnNote.indexOf("[Knuth84"), fnNote.indexOf("]") + 1);
  const pyCode = '"""doc\ndef nope():\n"""\nclass A:\n    async def go(self):\n        pass\ndef main():\n    pass\n';
  const rsCode = "pub struct P<T> {}\nimpl<T> Display for P<T> where T: Copy {\n    pub(crate) async fn go(&self) {}\n}\n/* fn no() {} */\nfn main() {}\n";
  const outlineTsPy = (await import("../state/codeOutline")).codeOutline("a.py", pyCode);
  const outlineTsRs = (await import("../state/codeOutline")).codeOutline("a.rs", rsCode);

  const wasmMod = await import("./textWasm");
  expect(await wasmMod.preloadTextWasm()).toBe(true);

  const doc2 = Text.of(fnNote.split("\n"));
  const fnWasm = (await import("../editor/footnotes")).footnotesOf(doc2);
  const supWasm = (await import("../editor/footnotes")).superscriptNote(doc2, fnNote.indexOf("<sup>1</sup>"));
  const citWasm = (await import("../editor/citations")).citationMarks(doc2, fnNote.indexOf("[Knuth84"), fnNote.indexOf("]") + 1);
  expect(fnWasm.numbers).toEqual(fnTs.numbers);
  expect(fnWasm.refs).toEqual(fnTs.refs);
  expect(fnWasm.defs).toEqual(fnTs.defs);
  expect(supWasm?.label).toBe(supTs?.label);
  expect(supWasm?.preview).toBe(supTs?.preview);
  expect(citWasm.map((m) => [m.from, m.to])).toEqual(citTs.map((m) => [m.from, m.to]));

  expect((await import("../state/codeOutline")).codeOutline("a.py", pyCode)).toEqual(outlineTsPy);
  expect((await import("../state/codeOutline")).codeOutline("a.rs", rsCode)).toEqual(outlineTsRs);
});

test("all 18 codeOutline languages match TS vs WASM", async () => {
  const samples: [string, string][] = [
    ["a.ts", [
      "/* class Ignored {} */",
      "export default async function* genFn(x: number) {}",
      "export abstract class Base {",
      "  private static async #fetch<T>(url: string): Promise<T> {",
      "    if (x) {",
      "    }",
      "  }",
      "  get value() {",
      "  }",
      "}",
      "export type Alias<T> = Record<string, T>;",
      "export const arrow = async (x: number): Promise<void> => {};",
      "const fnExpr = function() {};",
      "const multiline = (",
    ].join("\n")],
    ["a.jl", [
      "@inline function solve!(x)",
      "  return x",
      "end",
      "macro dbg(ex) end",
      "mutable struct Point{T}",
      "  x::T",
      "end",
      "abstract type Shape end",
      "f(x, y)::Float64 where T = x + y",
      "g(x) == 1",
    ].join("\n")],
    ["a.cpp", [
      "/* int commented(int x) */",
      "template<typename T> class Box {",
      "  virtual std::vector<int>* compute(int n) const {",
      "    return nullptr;",
      "  }",
      "};",
      "enum class Color { Red };",
      "static inline void helper(int a, int b)",
      "#define MACRO(x) x",
      "return foo(1);",
    ].join("\n")],
    ["a.java", [
      "@Deprecated",
      "public final class App {",
      "  @Override",
      "  public static <T> List<T> build(String name) {",
      "  }",
      "  public App(int x) {",
      "  }",
      "}",
    ].join("\n")],
    ["a.kt", [
      "data class User(val id: Int)",
      "override suspend fun <T> Repository.load(id: T) {}",
      "func swiftFn() {}",
      "def scalaFn(x: Int) = x",
    ].join("\n")],
    ["a.rb", "module Net\n  class Client\n    def fetch!(url)\n    end\n    def valid?\n    end\n  end\nend\n"],
    ["a.php", "abstract class Base {\n  public static function &create($x) {}\n}\ninterface Run {}\n"],
    ["a.lua", "local function init()\nend\nM.step = function(dt)\nend\n"],
    ["a.m", "classdef Solver\n  function [x, y] = run(a)\n  end\n  function simple(b)\n  end\nend\n"],
    ["a.sql", "CREATE OR REPLACE MATERIALIZED VIEW IF NOT EXISTS \"public.stats\" AS SELECT 1;\ncreate temp table foo (id int);\n"],
    ["a.lean", "@[simp] private noncomputable theorem add_comm' : True := trivial\nnamespace «My.Space»\ndef helper := 1\n"],
  ];

  vi.resetModules();
  const tsOutline = (await import("../state/codeOutline")).codeOutline;
  const tsResults = samples.map(([path, code]) => tsOutline(path, code));

  const wasmMod = await import("./textWasm");
  expect(await wasmMod.preloadTextWasm()).toBe(true);
  const wasmOutline = (await import("../state/codeOutline")).codeOutline;
  samples.forEach(([path, code], idx) => {
    expect(wasmOutline(path, code), path).toEqual(tsResults[idx]);
  });
});

test("table_wasm handles escapes, inline code, wikilinks, Unicode, and columnWidths parity", async () => {
  await preloadTextWasm();
  const { columnWidths } = await import("../editor/tableWindow");
  const richRows = [
    "| `a|b` | [[Note\\|Alias]] | x \\| y | 🌿 café |",
    "| ``c|d`` | `e\\|f` | [[Plain|Pipe]] | unclosed ` a | b |",
    "| a [[unclosed | b \\| c | d | e |",
  ];
  const richTable = "| Col1 | Col2 | Col3 | Col4 |\n|---|---|---|---|\n" + richRows.join("\n").repeat(60);
  expect(parseTable(richTable, true)).toEqual(parseTable(richTable, false));

  const bigBody = Array.from({ length: 520 }, (_, i) => `| ${i} | Group ${i % 10} | 3.14 |`).join("\n");
  const bigTable = "| Count | Group | Val |\n|---|---|---|\n" + bigBody;
  const parsedWasm = parseTable(bigTable, true);
  const parsedJs = parseTable(bigTable, false);
  expect(parsedWasm).toEqual(parsedJs);
  expect(columnWidths(parsedWasm)).toEqual(columnWidths(parsedJs));
  expect(columnWidths(parsedWasm)).not.toBeNull();
});

test("lint_passes_wasm matches JS lintNote across bullets, wide bullets, inline code, and blank lines", async () => {
  const cases = [
    "- • Cargo\n- • Rust\n  - ◦ nested\n1. •\xa0one\n\n> - •quoted",
    "• one\n  ◦ sub\n• two",
    "-  Chapter 7\n- Chapter 13\n",
    "- a\n  -   b\n  - c\n",
    "-   [ ] task\n",
    ">-  quoted\n> on\n",
    "-   a\n    - nested\n",
    "-   a\n\n    more of a\n",
    "-   a\n  - b\n",
    "-   a\n\n  after\n",
    "```\n- • x\n• y\n-  code\n`a `b\n```",
    "$$\n• x\n`a `b\n$$",
    "---\na: |\n  • x\n---\n# Title\ntext",
    "to use `Vec::with_capacity `whenever",
    "use` a` or, ` b `.",
    "# The `a `type\n\n- [ ] a `'static `bound\n\n| `a ` |\n| --- |\n| `b `c |",
    "the method `next`to use, if`T`implements it",
    "two `Vec`s, `map`ped and non`Copy` and 用`foo`函数",
    "joined by `, ` here and `` `a` `` and ` ` space",
    "the \\`*` (not multiplication) by `Deref` in\n\n`a `b",
    "🌿 café `foo `bar\n## Next\n• item 🌿\n",
    // Orchid's own blocks and links, which CommonMark reads otherwise.
    "<div>\n\n• point\n-  wide\n\nuse `a`then\n\n</div>",
    "[[`a`b]] and [[N|`a`b]]\n\n%% `a`b %%\n\n`c`d",
    "- a\n   -  b\n",
    "-  a\n\n$$\nx\n$$",
    "-  a\n  $$\n  x\n  $$",
    "- $$\n  `a`b\n  $$\n-  c",
    "[^1]: `a`b\ntext\n\n10. `c`d",
    "> ```\n\n$$\n`a`b\n$$\n\n`c`d",
    "- a\n2. b",
    "> q\n10) c",
    "text\n2. b\n[^1]: note",
    "![[a.png]]\n[^1]: note\n![[b.png]]",
    "- b\n![[a.png]]\n| a | b |\n|---|---|",
  ];

  vi.resetModules();
  const tsLint = (await import("../editor/format")).lintNote;
  const tsResults = cases.map((c) => tsLint(c));

  const wasmMod = await import("./textWasm");
  expect(await wasmMod.preloadTextWasm()).toBe(true);
  const wasmLint = (await import("../editor/format")).lintNote;
  cases.forEach((c, idx) => {
    expect(wasmLint(c), c).toBe(tsResults[idx]);
  });
});
