import { type Completion, CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { sourceExtensions } from "./sourceSetup";
import rawBibliographies from "../../../../crates/orchid-core/tests/fixtures/bibliography.json?raw";
import { bibKeys, typesetCompletion } from "./typesetCompletion";
import { inTexMath, inTypstMath, openEnvironments, typesetKind } from "./typesetScan";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));
afterAll(() => vi.dynamicImportSettled());

/** A source editor for `path` showing `doc`, `|` marking the cursor. */
function editor(path: string, doc: string) {
  const cursor = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.replace("|", ""), selection: { anchor: cursor }, extensions: sourceExtensions(() => path) });
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return view;
}

const FILES: Record<string, string> = {
  "paper/refs.bib": "@article{knuth84,\n title={TeX}\n}\n@book{lamport94, title={LaTeX}}",
  "paper/fig/plot.png": "png",
  "paper/intro.tex": "",
  "paper/intro.typ": "",
  "other/far.png": "png",
};

async function vault() {
  const backend = new MockBackend(FILES);
  await backend.openVault("/v");
  return backend;
}

async function complete(path: string, doc: string, backend?: MockBackend, explicit = false) {
  const view = editor(path, doc);
  const source = typesetCompletion(typesetKind(path)!, () => path, { backend, files: backend && (() => Object.keys(FILES)) });
  const result = (await source(new CompletionContext(view.state, view.state.selection.main.head, explicit))) as CompletionResult | null;
  return { view, result };
}

/** A state holding `doc`. */
const stateOf = (doc: string) => EditorState.create({ doc });

const labels = (r: CompletionResult | null) => r?.options.map((o) => o.label) ?? null;

function choose(view: EditorView, r: CompletionResult, label: string) {
  const option: Completion = r.options.find((o) => o.label === label)!;
  const to = r.to ?? view.state.selection.main.head;
  if (typeof option.apply === "function") option.apply(view, option, r.from, to);
  else {
    const insert = option.apply ?? option.label;
    view.dispatch({ changes: { from: r.from, to, insert }, selection: { anchor: r.from + insert.length } });
  }
}

function shown(view: EditorView) {
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return doc.slice(0, head) + "|" + doc.slice(head);
}

/** Type `text` through the editor's input handlers, as the keyboard would. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert));
    if (!handled) view.dispatch(insert());
  }
}

const press = (view: EditorView, key: string) => runScopeHandlers(view, new KeyboardEvent("keydown", { key }), "editor");

describe("TeX file completion", () => {
  test("commands from the first letter, text ones first outside maths", async () => {
    const { result } = await complete("a.tex", "\\secti|");
    expect(labels(result)![0]).toBe("\\section");
    expect(result!.options[0].type).toBe("function");
    expect((await complete("a.tex", "\\|")).result).toBeNull();
    expect((await complete("a.tex", "% \\sec|")).result).toBeNull();
  });

  test("maths commands first inside maths", async () => {
    expect(labels((await complete("a.tex", "$\\subs|$")).result)![0]).toBe("\\subset");
    expect(labels((await complete("a.tex", "\\subs|")).result)![0]).toBe("\\subsection");
    expect(labels((await complete("a.tex", "\\begin{equation}\n\\al|")).result)![0]).toBe("\\alpha");
  });

  test("\\begin{ lays out the body and its \\end", async () => {
    const { view, result } = await complete("a.tex", "\\begin{ite|}");
    expect(labels(result)![0]).toBe("itemize");
    choose(view, result!, "itemize");
    expect(shown(view)).toBe("\\begin{itemize}\n    \\item |\n\\end{itemize}");
  });

  test("\\end{ offers the innermost open environment first", async () => {
    const { result } = await complete("a.tex", "\\begin{figure}\n\\begin{center}\n\\end{|}");
    expect(labels(result)!.slice(0, 2)).toEqual(["center", "figure"]);
  });

  test("\\ref{ and \\cref{ list the file's labels", async () => {
    const { view, result } = await complete("a.tex", "\\label{fig:a} \\label{eq:b}\nsee \\cref{fi|}");
    expect(labels(result)).toEqual(["fig:a"]);
    choose(view, result!, "fig:a");
    expect(shown(view)).toBe("\\label{fig:a} \\label{eq:b}\nsee \\cref{fig:a}|");
  });

  test("\\cite{ lists the .bib keys beside the file, and \\bibitems", async () => {
    const backend = await vault();
    const doc = "\\bibitem{own}\n\\cite{|}";
    expect(labels((await complete("paper/main.tex", doc, backend)).result)).toEqual(["own", "knuth84", "lamport94"]);
    expect(labels((await complete("paper/main.tex", "\\cite{knuth84, la|}", backend)).result)).toEqual(["lamport94"]);
  });

  test("desktop citation requests share a key list while typing", async () => {
    const backend = await vault();
    const paths: string[] = [];
    Object.assign(backend, { bibliographyKeys: async (path: string) => {
      paths.push(path);
      return ["alpha", "beta"];
    } });
    expect(labels((await complete("paper/main.tex", "\\cite{|}", backend)).result)).toEqual(["alpha", "beta"]);
    expect(labels((await complete("paper/main.tex", "\\cite{al|}", backend)).result)).toEqual(["alpha"]);
    expect(paths).toEqual(["paper/refs.bib"]);
  });

  test("paths, packages and classes", async () => {
    const backend = await vault();
    expect(labels((await complete("paper/main.tex", "\\includegraphics[width=3cm]{|}", backend)).result)).toEqual(["fig/plot.png"]);
    expect(labels((await complete("paper/main.tex", "\\input{|}", backend)).result)).toEqual(["intro"]);
    expect(labels((await complete("a.tex", "\\usepackage{amss|}")).result)).toEqual(["amssymb"]);
    expect(labels((await complete("a.tex", "\\documentclass{art|}")).result)![0]).toBe("article");
  });

  test("maths and environments are found where they are", () => {
    expect(inTexMath(stateOf("a $x"), 4)).toBe(true);
    expect(inTexMath(stateOf("a $x$ b"), 7)).toBe(false);
    expect(inTexMath(stateOf("\\$ a"), 4)).toBe(false);
    expect(inTexMath(stateOf("\\[ x"), 4)).toBe(true);
    expect(inTexMath(stateOf("% $\nx"), 5)).toBe(false);
    expect(openEnvironments("\\begin{a}\\begin{b}\\end{b}x", 26)).toEqual(["a"]);
    expect(openEnvironments("\\begin{center}\\begin{tabular}{c}")).toEqual(["tabular", "center"]);
    for (const { name, text, keys } of JSON.parse(rawBibliographies)) expect(bibKeys(text), name).toEqual(keys);
  });
});

describe("Typst file completion", () => {
  test("#functions and keywords", async () => {
    const { view, result } = await complete("a.typ", "#fig|");
    expect(labels(result)![0]).toBe("figure");
    choose(view, result!, "figure");
    expect(shown(view)).toBe("#figure(|)");
    expect(labels((await complete("a.typ", "#le|")).result)).toContain("let");
    expect((await complete("a.typ", "// #fig|")).result).toBeNull();
  });

  test("#set offers elements, then their settings", async () => {
    expect(labels((await complete("a.typ", "#set te|")).result)![0]).toBe("text");
    const { view, result } = await complete("a.typ", "#set text(fill: red, si|)");
    expect(labels(result)).toEqual(["size"]);
    choose(view, result!, "size");
    expect(shown(view)).toBe("#set text(fill: red, size: |)");
  });

  test("maths names from the second letter", async () => {
    expect(labels((await complete("a.typ", "$ alp| $")).result)).toEqual(["alpha"]);
    expect(labels((await complete("a.typ", "$ arrow.r| $")).result)![0]).toBe("arrow.r");
    expect((await complete("a.typ", "$ a| $")).result).toBeNull();
    expect((await complete("a.typ", "alp|")).result).toBeNull();
  });

  test("@ lists labels and bibliography keys, not after a word", async () => {
    const backend = await vault();
    const doc = '= Intro <intro>\n#bibliography("refs.bib")\nsee @|';
    expect(labels((await complete("paper/main.typ", doc, backend)).result)).toEqual(["intro", "knuth84", "lamport94"]);
    expect((await complete("a.typ", "me@ex|")).result).toBeNull();
  });

  test("paths in #image(\" and #include \"", async () => {
    const backend = await vault();
    const { view, result } = await complete("paper/main.typ", '#image("|")', backend);
    expect(labels(result)).toEqual(["fig/plot.png"]);
    choose(view, result!, "fig/plot.png");
    expect(shown(view)).toBe('#image("fig/plot.png"|)');
    expect(labels((await complete("paper/main.typ", '#include "|', backend)).result)).toEqual(["intro.typ"]);
  });

  test("maths is found past comments, raw text and escapes", () => {
    expect(inTypstMath(stateOf("a $x"), 4)).toBe(true);
    expect(inTypstMath(stateOf("`$` x"), 5)).toBe(false);
    expect(inTypstMath(stateOf("// $\nx"), 6)).toBe(false);
    expect(inTypstMath(stateOf("\\$ x"), 4)).toBe(false);
  });
});

describe("TeX file typing", () => {
  test("dollars pair, and a second gives display maths", () => {
    const view = editor("a.tex", "so |");
    type(view, "$");
    expect(shown(view)).toBe("so $|$");
    type(view, "$");
    expect(shown(view)).toBe("so $$|$$");
    expect(press(view, "Backspace")).toBe(true);
    expect(shown(view)).toBe("so $|$");
  });

  test("\\( \\[ \\{ and \\left( close, and Backspace takes both sides", () => {
    for (const [typed, result] of [["\\(", "\\(|\\)"], ["\\[", "\\[|\\]"], ["\\{", "\\{|\\}"], ["\\left(", "\\left(|\\right)"], ["\\left\\{", "\\left\\{|\\right\\}"], ["\\left|", "\\left||\\right|"]]) {
      const view = editor("a.tex", "|");
      type(view, typed);
      expect(shown(view)).toBe(result);
      press(view, "Backspace");
      expect(shown(view)).toBe("|");
    }
  });

  test("Enter after \\begin adds its \\end, unless it has one", () => {
    const view = editor("a.tex", "\\begin{itemize}|");
    press(view, "Enter");
    expect(shown(view)).toBe("\\begin{itemize}\n    \\item |\n\\end{itemize}");
    const closed = editor("a.tex", "\\begin{proof}|\n\\end{proof}");
    press(closed, "Enter");
    expect(closed.state.doc.toString().match(/\\end\{proof\}/g)).toHaveLength(1);
  });

  test("Enter on an \\item starts the next; on an empty one ends the list", () => {
    const view = editor("a.tex", "\\begin{itemize}\n  \\item one|\n\\end{itemize}");
    press(view, "Enter");
    expect(shown(view)).toBe("\\begin{itemize}\n  \\item one\n  \\item |\n\\end{itemize}");
    press(view, "Enter");
    expect(shown(view)).toBe("\\begin{itemize}\n  \\item one\n  |\n\\end{itemize}");
  });

  test("Enter in \\[|\\] puts the maths on its own line", () => {
    const view = editor("a.tex", "\\[|\\]");
    press(view, "Enter");
    expect(shown(view)).toBe("\\[\n    |\n\\]");
  });
});

describe("Typst file typing", () => {
  test("$ pairs, and a second gives display maths; Backspace takes it back", () => {
    const view = editor("a.typ", "|");
    type(view, "$");
    expect(shown(view)).toBe("$|$");
    type(view, "$");
    expect(shown(view)).toBe("$ | $");
    press(view, "Backspace");
    expect(shown(view)).toBe("$|$");
  });

  test("a selection is wrapped in * _ or `", () => {
    const view = editor("a.typ", "|a word");
    view.dispatch({ selection: { anchor: 2, head: 6 } });
    type(view, "*");
    expect(view.state.doc.toString()).toBe("a *word*");
  });

  test("Enter continues a list; on an empty item ends it", () => {
    const view = editor("a.typ", "+ one|");
    press(view, "Enter");
    expect(shown(view)).toBe("+ one\n+ |");
    press(view, "Enter");
    expect(shown(view)).toBe("+ one\n|");
  });
});
