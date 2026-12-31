import { history, undo } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { cells, reactiveRunner, runCellAt } from "./cells";
import { cellHooks, cellsShown } from "./cellsShown";
import { codeBlocks } from "./codeBlocks";
import { CONFIG_TTL_MS, FORMAT_TIMEOUT, failureAt, formatBlocks, formatSource, formatterFor, textEdits } from "./codeFormat";
import { notebookMode } from "./notebookMode";
import { runReactive } from "./reactiveRun";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramLink: () => {}, diagramFails: () => false, diagramError: () => null }));

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

const apply = (a: string, b: string) => {
  let out = a;
  for (const e of [...textEdits(a, b)].reverse()) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
};

describe("textEdits", () => {
  test("turn one text into the other", () => {
    for (const [a, b] of [
      ["x=3*4", "x = 3 * 4"],
      ["a\nb\nc\n", "a\nB\nc\n"],
      ["a\nb\n", "a\nb\nc\n"],
      ["a\nb\nc", "c"],
      ["", "x\n"],
      ["x\n", ""],
      ["if x:\n  y=1\nz=2", "if x:\n    y = 1\nz = 2"],
    ]) expect(apply(a, b)).toBe(b);
  });

  test("leave the lines both have alone", () => {
    const edits = textEdits("a=1\nkeep\nb=2\n", "a = 1\nkeep\nb = 2\n");
    expect(edits).toEqual([
      { from: 1, to: 2, insert: " = " },
      { from: 10, to: 11, insert: " = " },
    ]);
  });
});

describe("failureAt", () => {
  test("names the document's line, not the formatter's file", () => {
    expect(failureAt("error: Failed to parse notebook.py:2:26: Simple statements must be separated by newlines or semicolons", 122)).toBe(
      "line 123: Simple statements must be separated by newlines or semicolons",
    );
    expect(failureAt("error: Failed to parse My Notes.py:1:3: unexpected EOF while parsing", 7)).toBe("line 7: unexpected EOF while parsing");
    expect(failureAt("<standard input>:4:6: expected operand", 12)).toBe("line 15: expected operand");
    expect(failureAt("error: Line 3, column 8: unexpected token", 5)).toBe("line 7: unexpected token");
    expect(failureAt("error: SyntaxError: Expression expected", 4)).toBe("line 4: SyntaxError: Expression expected");
    expect(failureAt("Failed to parse cell:3:11: expected expression, found `;`", 10)).toBe("line 12: expected expression, found `;`");
    expect(failureAt("ERROR Failed to format stdin: Failed to parse due to syntax errors.", 4)).toBe("line 4: Failed to format stdin: Failed to parse due to syntax errors.");
  });
});

describe("an exercise's blanks", () => {
  const failing = (at: string) => async () => {
    throw new Error(`Failed to parse cell:${at}: expected expression`);
  };
  const format = async (code: string, at: string, language = "rust") => formatBlocks((await editor(`\`\`\`${language}\n${code}\n\`\`\`\n`)).view, failing(at));

  test("aren't reported as code that couldn't be formatted", async () => {
    expect(await format("match l {\n  Cons(head, __ tail) => {},\n}", "2:17")).toBeNull();
    expect(await format("fn print_array<__>(__) {}", "1:22")).toBeNull();
    expect(await format("impl ...\n\nfn main() {}", "1:6")).toBeNull();
    // A sketch, and a function asked for.
    expect(await format("let a = &mut u; // --+\nuse(a);         //   |\n...             //   |", "2:4")).toBeNull();
    expect(await format("/* Implement `call_me` to make it work */\nfn call_me {\n}", "2:11")).toBeNull();
  });

  test("don't hide a mistake on another line, or in another language", async () => {
    expect(await format("let a = __;\nlet b = ;", "2:9")).toBe("line 3: expected expression");
    expect(await format("let my__name = ; // __", "1:16")).toBe("line 2: expected expression");
    expect(await format("// Implement it\nfn a() {}\n\n\nlet b = ;", "5:9")).toBe("line 6: expected expression");
    expect(await format("let a = 0..;\nlet b = ;", "2:9")).toBe("line 3: expected expression");
    expect(await format("x = __ y", "1:8", "python")).toBe("line 2: expected expression");
  });
});

const fence = (code: string) => `\`\`\`python\n${code}\n\`\`\`\n\n`;
const head = "---\nlanguage: python\n---\n\n";

async function editor(doc: string, path = "s.notebook") {
  const backend = new MockBackend({ [path]: doc });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const hooks = {
    notebook: () => books.get(path),
    runs: (f: string) => books.runs(f),
    run: (lang: string, code: string, at: number, id?: number, opts?: Parameters<Notebooks["run"]>[5]) => books.run(path, lang, code, at, id, opts),
    stop: (id: number) => books.stop(path, id),
    clear: (id?: number) => books.clear(path, id),
    mediaUrl: (p: string) => books.mediaUrl(p),
    reactive: () => path.endsWith(".notebook"),
    analyze: (language: string, codes: string[]) => books.analyze(language, codes),
    forget: (language: string, names: string[]) => books.forget(path, language, names),
    reformatted: (id: number, from: string, to: string) => books.reformatted(path, id, from, to),
  };
  const format = formatterFor(backend, () => path);
  const state = parsed(EditorState.create({
    doc,
    extensions: [
      markdown({ extensions: [GFM, obsidian] }),
      history(),
      cellHooks.of(hooks),
      cellsShown.of(true),
      cells,
      reactiveRunner.of((view, targets) => void runReactive(view, targets)),
      notebookMode,
    ],
  }));
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return { view, books, backend, format, book: books.get(path) };
}

describe("formatting code blocks", () => {
  test("whole-note lint includes the final fences without a complete editor parse", async () => {
    const prose = "A paragraph.\n\n".repeat(5000);
    const view = new EditorView({ doc: prose + fence("x=1") + fence("y=2"), parent: document.body });
    views.push(view);
    await formatBlocks(view, async (_, code) => code.replace("=", " = "));
    expect(view.state.doc.sliceString(prose.length)).toBe(fence("x = 1") + fence("y = 2"));
  });

  test("every block a formatter takes, as one undo step", async () => {
    const doc = `# A\n\n\`\`\`python\nx=3*4\n\`\`\`\n\n\`\`\`mermaid\na-->b=c\n\`\`\`\n\n\`\`\`js\nlet y=1+2\n\`\`\`\n`;
    const { view, format } = await editor(doc, "a.md");
    expect(await formatBlocks(view, format)).toBeNull();
    expect(view.state.doc.toString()).toBe(doc.replace("x=3*4", "x = 3 * 4").replace("let y=1+2", "let y = 1 + 2"));
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("blocks in lists and quotes are left", async () => {
    const doc = "- item\n\n  ```python\n  x=1\n  ```\n\n> ```python\n> y=2\n> ```\n";
    const { view, format, backend } = await editor(doc, "a.md");
    await formatBlocks(view, format);
    expect(view.state.doc.toString()).toBe(doc);
    expect(backend.formatted).toEqual([]);
  });

  test("a block typed into meanwhile is left as typed", async () => {
    const { view, format, backend } = await editor(`${fence("x=1")}`, "a.md");
    backend.formatDelay = 20;
    const done = formatBlocks(view, format);
    const at = view.state.doc.toString().indexOf("x=1") + 3;
    view.dispatch({ changes: { from: at, insert: "0" } });
    await done;
    expect(view.state.doc.toString()).toBe(fence("x=10"));
  });

  test("a corrected block drops its stale error while the next error follows edits", async () => {
    const doc = fence("print((x)") + fence("print((y)");
    const { view, format } = await editor(doc, "a.md");
    const result = formatBlocks(view, format);
    view.dispatch({ changes: [
      { from: 0, insert: "# Notes\n\n" },
      { from: doc.indexOf("x)") + 2, insert: ")" },
    ] });
    expect(await result).toBe("line 8: Expected ')'");
  });

  test("an error follows lines inserted by formatting an earlier cell", async () => {
    const { view } = await editor(fence("a") + fence("b"), "a.md");
    const result = await formatBlocks(view, async (_, code) => {
      if (code === "b") throw new Error("bad cell");
      return "a\na";
    });
    expect(result).toBe("line 7: bad cell");
  });

  test("the caret keeps its place in the line it was on", async () => {
    const doc = fence("a=1\nkeep_here\nb=2");
    const { view, format } = await editor(doc, "a.md");
    const at = doc.indexOf("keep_here") + 4;
    view.dispatch({ selection: EditorSelection.cursor(at) });
    await formatBlocks(view, format);
    const text = view.state.doc.toString();
    expect(text.slice(view.state.selection.main.head - 4, view.state.selection.main.head + 5)).toBe("keep_here");
  });

  test("a note's blocks go to the backend in one ask per language", async () => {
    const js = "```js\nlet y=1+2\n```\n\n";
    const { view, format, backend } = await editor(Array.from({ length: 10 }, (_, i) => fence(`x${i}=1`)).join("") + js + js.replace("y", "z"), "a.md");
    await formatBlocks(view, format);
    expect(backend.formattedCells).toEqual([Array.from({ length: 10 }, (_, i) => `x${i}=1`), ["let y=1+2", "let z=1+2"]]);
    expect(view.state.doc.toString()).toBe(Array.from({ length: 10 }, (_, i) => fence(`x${i} = 1`)).join("") + js.replace("y=1+2", "y = 1 + 2") + js.replace("y=1+2", "z = 1 + 2"));
  });

  test("one block of a note's that doesn't parse leaves the rest formatted", async () => {
    const { view, format } = await editor(`${fence("a=1")}${fence("print((x)")}${fence("b=2")}`, "a.md");
    expect(await formatBlocks(view, format)).toBe("line 6: Expected ')'");
    expect(view.state.doc.toString()).toBe(`${fence("a = 1")}${fence("print((x)")}${fence("b = 2")}`);
  });

  test("a block whose language changed meanwhile is left", async () => {
    const { view, format, backend } = await editor(fence("x=1"), "a.md");
    backend.formatDelay = 20;
    const done = formatBlocks(view, format);
    view.dispatch({ changes: { from: 3, to: 9, insert: "rust" } });
    await done;
    expect(view.state.doc.toString()).toBe(fence("x=1").replace("python", "rust"));
  });

  test("the same code is formatted once", async () => {
    const { view, format, backend } = await editor(`${fence("x=1")}${fence("x=1")}`, "a.md");
    await formatBlocks(view, format);
    await formatBlocks(view, format);
    expect(backend.formatted.map((f) => f.code)).toEqual(["x=1"]);
    expect(view.state.doc.toString()).toBe(`${fence("x = 1")}${fence("x = 1")}`);
  });
});

describe("only when asked", () => {
  for (const path of ["s.notebook", "a.md"]) test(`editing, leaving and running code formats nothing (${path})`, async () => {
    const { view, backend, books } = await editor(`${head}# Title\ntext\n${fence("x=1")}${fence("print(x)")}`, path);
    const [first, second] = codeBlocks(view.state);
    view.dispatch({ changes: { from: first.from + 13, insert: "0" }, selection: { anchor: first.from + 14 }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: second.from + 13 } });
    view.dispatch({ changes: { from: head.length, insert: "• a\n" }, selection: { anchor: head.length + 3 }, userEvent: "input.type" });
    const typed = view.state.doc.toString();
    runCellAt(view, codeBlocks(view.state)[0].from + 12, false);
    await vi.waitFor(() => expect(backend.cellsRun.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(Object.values(books.get(path).cells).every((c) => c.status === "ok")).toBe(true));
    expect(view.state.doc.toString()).toBe(typed);
    expect(backend.formatted).toEqual([]);
  });

  test("a cell formatted after it ran keeps its run", async () => {
    const { view, backend, format, book } = await editor(`${head}${fence("x=1")}${fence("print(x)")}`);
    runCellAt(view, codeBlocks(view.state)[0].from + 12, false);
    const cells = () => Object.values(book.cells);
    await vi.waitFor(() => expect(cells().length > 0 && cells().every((c) => c.status === "ok")).toBe(true));
    await formatBlocks(view, format);
    expect(cells().find((c) => c.code.startsWith("x"))?.code).toBe("x = 1");
    // Running what uses it doesn't run it again: it's as it was.
    const runs = backend.cellsRun.length;
    runCellAt(view, codeBlocks(view.state)[1].from + 12, false);
    await vi.waitFor(() => expect(backend.cellsRun.length).toBeGreaterThan(runs));
    expect(backend.cellsRun.slice(runs)).toEqual(["print(x)"]);
  });
});

describe("formatterFor", () => {
  test("a batch larger than the result cache still shares each pending request", async () => {
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "large.md");
    const codes = Array.from({ length: 600 }, (_, i) => `x${i}=1`);
    await Promise.all([...codes, ...codes].map((code) => format("rust", code, true)));
    expect(backend.formattedCells).toEqual([codes]);
  });

  test("a second pass over a large formatted notebook does no backend work", async () => {
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "large.md");
    const codes = Array.from({ length: 2048 }, (_, i) => `x${i}=1`);
    const results = await Promise.all(codes.map((code) => format("python", code, true)));
    await Promise.all([...results, "new_cell=1"].map((code) => format("python", code!, true)));
    expect(backend.formatted).toHaveLength(codes.length + 1);
  });

  test("repeat lint reuses cell parse failures at their new document lines", async () => {
    const { backend, view, format } = await editor(fence("x=") + fence("y=1"), "a.md");
    const batch = vi.spyOn(backend, "formatCells").mockResolvedValueOnce([
      { Err: "Failed to parse cell:1:3: expected expression" },
      { Ok: "y = 1" },
    ]);
    expect(await formatBlocks(view, format)).toBe("line 2: expected expression");
    view.dispatch({ changes: { from: 0, insert: "# Heading\n\n" } });
    expect(await formatBlocks(view, format)).toBe("line 4: expected expression");
    expect(batch).toHaveBeenCalledTimes(1);
    expect(backend.formatted).toHaveLength(0);
  });

  test("only unchanged cells under the same formatter config reuse parse errors", async () => {
    vi.useFakeTimers();
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "proj/a.md");
    const error = new Error("error: Failed to parse a.py:1:2: unexpected EOF");
    const spy = vi.spyOn(backend, "formatCode").mockRejectedValueOnce(error);
    await expect(format("python", "x=", true)).rejects.toThrow("unexpected EOF");
    await expect(format("python", "x=", true)).rejects.toThrow("unexpected EOF");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await format("python", "x=1", true)).toBe("x = 1");
    expect(await format("rust", "x=", true)).toBe("x=");
    backend.formatConfigs.proj = "ruff.toml 2";
    vi.advanceTimersByTime(CONFIG_TTL_MS + 1);
    expect(await format("python", "x=", true)).toBe("x=");
    expect(spy).toHaveBeenCalledTimes(4);
  });

  test.each([
    ["go", "<standard input>:1:18: expected ')', found 'EOF'"],
    ["json", "error: Line 1, column 1: Unterminated object"],
    ["r", "ERROR Failed to format stdin: Failed to parse due to syntax errors."],
  ])("reuses %s syntax diagnostics", async (language, message) => {
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "a.md");
    const spy = vi.spyOn(backend, "formatCode").mockRejectedValueOnce(new Error(message));
    await expect(format(language, "{", true)).rejects.toThrow(message);
    await expect(format(language, "{", true)).rejects.toThrow(message);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("an internal formatter error with a source location is retried", async () => {
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "a.md");
    const error = new Error("Failed to parse cell:1:2: error[internal]: trailing whitespace");
    vi.spyOn(backend, "formatCode").mockRejectedValueOnce(error);
    await expect(format("rust", "x=1", true)).rejects.toThrow("internal");
    expect(await format("rust", "x=1", true)).toBe("x = 1");
  });

  test("a format that failed is asked for again", async () => {
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "a.md");
    const real = backend.formatCode.bind(backend);
    const spy = vi.spyOn(backend, "formatCode").mockRejectedValueOnce(new Error("Install Deno to format JavaScript"));
    await expect(format("js", "let y=1", true)).rejects.toThrow("Install Deno");
    spy.mockImplementation(real);
    expect(await format("js", "let y=1", true)).toBe("let y = 1");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("a format that doesn't finish is given up on, and asked for again", async () => {
    vi.useFakeTimers();
    const backend = new MockBackend({});
    const format = formatterFor(backend, () => "a.md");
    const spy = vi.spyOn(backend, "formatCode").mockReturnValueOnce(new Promise(() => {}));
    const first = format("js", "let y=1", true);
    const failed = expect(first).rejects.toThrow("The formatter took too long");
    await vi.advanceTimersByTimeAsync(FORMAT_TIMEOUT);
    await failed;
    vi.useRealTimers();
    expect(await format("js", "let y=1", true)).toBe("let y = 1");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("one not waiting for an install doesn't share one that is", async () => {
    const backend = new MockBackend({});
    backend.formatDelay = 20;
    const lint = formatterFor(backend, () => "a.py")("py", "x=1", false);
    await vi.waitFor(() => expect(backend.formatted).toHaveLength(1), { interval: 1 });
    // Still installing.
    backend.formatterInstalled = false;
    await expect(formatterFor(backend, () => "a.py", false)("py", "x=1", false)).rejects.toThrow("Installing ruff");
    expect(await lint).toBe("x = 1");
  });

  test("one waiting for an install doesn't share the rejection of one that isn't", async () => {
    const backend = new MockBackend({});
    backend.formatterInstalled = false;
    const run = formatterFor(backend, () => "a.py", false)("py", "x=1", false);
    const lint = formatterFor(backend, () => "a.py")("py", "x=1", false);
    await expect(run).rejects.toThrow("Installing ruff");
    expect(await lint).toBe("x = 1");
  });

  test("one done is shared whether waiting or not", async () => {
    const backend = new MockBackend({});
    expect(await formatterFor(backend, () => "a.py")("py", "x=1", false)).toBe("x = 1");
    expect(await formatterFor(backend, () => "a.py", false)("py", "x=1", false)).toBe("x = 1");
    expect(await formatterFor(backend, () => "a.py", false)("py", "y=2", false)).toBe("y = 2");
    expect(await formatterFor(backend, () => "a.py")("py", "y=2", false)).toBe("y = 2");
    expect(backend.formatted.map((f) => f.code)).toEqual(["x=1", "y=2"]);
  });
});

describe("a formatter's config", () => {
  test.each([
    { first: "proj/a.py", second: "proj/skip.py", language: "py", cell: false },
    { first: "proj/a.md", second: "proj/skip.md", language: "python", cell: true },
  ])("honors filename-specific rules for $second", async ({ first, second, language, cell }) => {
    const backend = new MockBackend({});
    const formatCode = backend.formatCode.bind(backend);
    backend.formatCode = (path, lang, code, isCell, wait) =>
      path === second ? Promise.resolve(code) : formatCode(path, lang, code, isCell, wait);

    expect(await formatterFor(backend, () => first)(language, "x=1", cell)).toBe("x = 1");
    expect(await formatterFor(backend, () => second)(language, "x=1", cell)).toBe("x=1");
  });

  test("changed, code formatted before is formatted again after config TTL", async () => {
    vi.useFakeTimers();
    try {
      const backend = new MockBackend({});
      const format = formatterFor(backend, () => "proj/a.py");
      expect(await format("py", "x=1", false)).toBe("x = 1");
      expect(await format("py", "x = 1", false)).toBe("x = 1");
      expect(backend.formatted).toHaveLength(1); // its own output isn't asked about
      // ruff.toml is edited: once the short config TTL expires, what it made before no longer stands.
      backend.formatConfigs["proj"] = "ruff.toml 2";
      vi.advanceTimersByTime(CONFIG_TTL_MS + 1);
      expect(await format("py", "x = 1", false)).toBe("x = 1");
      expect(await format("py", "x=1", false)).toBe("x = 1");
      expect(backend.formatted).toHaveLength(3);
      // Unchanged since, it's asked about once more only.
      expect(await format("py", "x=1", false)).toBe("x = 1");
      expect(backend.formatted).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("is looked up once for a note's blocks formatted together", async () => {
    const backend = new MockBackend({});
    const spy = vi.spyOn(backend, "formatConfig");
    const format = formatterFor(backend, () => "proj/a.md");
    await Promise.all([format("py", "x=1", true), format("Python", "y=2", true), format("js", "z=3", true), format("ipython", "x=1", true)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(backend.formattedCells).toEqual([["x=1", "y=2"]]);
  });
});

describe("a source file", () => {
  test("isn't held up by its formatter's first install", async () => {
    const backend = new MockBackend({ "a.py": "x=1\n" });
    await backend.openVault("/mock/V");
    backend.formatterInstalled = false;
    const view = new EditorView({ state: EditorState.create({ doc: "x=1\n" }), parent: document.body });
    views.push(view);
    expect(await formatSource(view, formatterFor(backend, () => "a.py", false), "a.py")).toBe("line 1: Installing ruff");
    expect(view.state.doc.toString()).toBe("x=1\n");
    expect(await formatSource(view, formatterFor(backend, () => "a.py", false), "a.py")).toBeNull();
    expect(view.state.doc.toString()).toBe("x = 1\n");
  });

  test("is formatted whole, by its extension", async () => {
    const backend = new MockBackend({ "a.py": "x=1\n" });
    await backend.openVault("/mock/V");
    const view = new EditorView({ state: EditorState.create({ doc: "x=1\ny=2*3\n" }), parent: document.body });
    views.push(view);
    expect(await formatSource(view, formatterFor(backend, () => "a.py"), "a.py")).toBeNull();
    expect(view.state.doc.toString()).toBe("x = 1\ny = 2 * 3\n");
    expect(backend.formatted).toEqual([{ path: "a.py", language: "py", code: "x=1\ny=2*3\n", cell: false }]);
  });

  test("of a language with no formatter is left, and not asked about again", async () => {
    const backend = new MockBackend({});
    const view = new EditorView({ state: EditorState.create({ doc: "a=1" }), parent: document.body });
    views.push(view);
    const format = formatterFor(backend, () => "a.toml");
    expect(await formatSource(view, format, "a.toml")).toBeNull();
    view.dispatch({ changes: { from: 0, insert: "b=2\n" } });
    expect(await formatSource(view, format, "a.toml")).toBeNull();
    expect(view.state.doc.toString()).toBe("b=2\na=1");
    expect(backend.formatted.map((f) => f.code)).toEqual(["a=1"]);
  });
});
