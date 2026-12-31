import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { cells, reactiveRunner, runAllCells, runCellAt } from "./cells";
import { cellHooks, cellsShown } from "./cellsShown";
import { codeBlocks } from "./codeBlocks";
import { formatBlocks, formatterFor } from "./codeFormat";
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
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const fence = (code: string) => `\`\`\`python\n${code}\n\`\`\`\n\n`;
const DOC = `---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("y = x + 1\nprint(y)")}${fence("print(5)")}`;

async function editor(doc = DOC) {
  const backend = new MockBackend({ "s.notebook": doc });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const path = "s.notebook";
  const hooks = {
    notebook: () => books.get(path),
    runs: (f: string) => books.runs(f),
    run: (lang: string, code: string, at: number, id?: number, opts?: Parameters<Notebooks["run"]>[5]) => books.run(path, lang, code, at, id, opts),
    stop: (id: number) => books.stop(path, id),
    clear: (id?: number) => books.clear(path, id),
    mediaUrl: (p: string) => books.mediaUrl(p),
    reactive: () => true,
    analyze: (language: string, codes: string[]) => books.analyze(language, codes),
    forget: (language: string, names: string[]) => books.forget(path, language, names),
    reformatted: (id: number, from: string, to: string) => books.reformatted(path, id, from, to),
  };
  const state = parsed(EditorState.create({
    doc,
    extensions: [
      markdown({ extensions: [GFM, obsidian] }),
      cellHooks.of(hooks),
      cellsShown.of(true),
      cells,
      reactiveRunner.of((view, targets) => void runReactive(view, targets)),
      notebookMode,
    ],
  }));
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return { view, books, backend, hooks, book: books.get(path) };
}

/** Every cell has run (once there are cells). */
const settled = (books: Notebooks) => () => {
  const all = Object.values(books.get("s.notebook").cells);
  expect(all.length > 0 && all.every((c) => c.status !== "running" && c.status !== "queued")).toBe(true);
};

describe("reactive runs", () => {
  test("file contents and expected failures don't shadow earlier definitions", async () => {
    const body = [ "x = 1", "%%writefile helpers.py\nx = 2", "%%error\nx = 3\nfail()", "print(x)" ];
    const { view, backend } = await editor(body.map(fence).join(""));
    runCellAt(view, codeBlocks(view.state)[3].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "print(x)"]));
  });

  test("aliases of the notebook kernel share their dependencies", async () => {
    const { view, backend } = await editor(DOC.replace("```python", "```py"));
    runCellAt(view, codeBlocks(view.state)[1].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "y = x + 1\nprint(y)"]));
  });

  test("running a cell runs the cells that use it, and nothing else", async () => {
    const { view, books, backend } = await editor();
    const [first] = codeBlocks(view.state);
    runCellAt(view, first.from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "y = x + 1\nprint(y)"]));
    await vi.waitFor(settled(books));
  });

  test("a cell below one still running waits for it rather than starting it again", async () => {
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1\nwait")}${fence("print(5)")}${fence("print(x)")}`);
    const [first, , third] = codeBlocks(view.state);
    runCellAt(view, first.from + 4, false);
    const book = books.get("s.notebook");
    await vi.waitFor(() => expect(Object.values(book.cells).some((c) => c.status === "running")).toBe(true));
    const running = Object.values(book.cells)[0];
    runCellAt(view, third.from + 4, false);
    await vi.waitFor(() => expect(Object.values(book.cells).find((c) => c.code === "print(x)")?.status).toBe("queued"));
    expect(running.status).toBe("running");
    expect(book.cells[running.id]).toBe(running);
    expect(backend.cellsRun).toEqual(["x = 1\nwait"]);
  });

  test("running several cells installs what they all import in one go, with the first", async () => {
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("import numpy\nx = 1")}${fence("import scipy\ny = x")}${fence("import pandas\nprint(y)")}`);
    const runCell = vi.spyOn(backend, "runCell");
    runAllCells(view);
    await vi.waitFor(settled(books));
    // The first run is handed the queued cells' code, so it installs for them too.
    expect(runCell.mock.calls[0][5]).toEqual(["import scipy\ny = x", "import pandas\nprint(y)"]);
    expect([...backend.installed]).toEqual(["s.notebook\nnumpy", "s.notebook\nscipy", "s.notebook\npandas"]);
  });

  test("a cell whose inputs haven't run yet runs them first", async () => {
    const { view, books, backend } = await editor();
    const second = codeBlocks(view.state)[1];
    runCellAt(view, second.from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "y = x + 1\nprint(y)"]));
    await vi.waitFor(settled(books));
    // Now they have: only the cell itself runs again.
    runCellAt(view, codeBlocks(view.state)[1].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(3));
    expect(backend.cellsRun[2]).toBe("y = x + 1\nprint(y)");
  });

  test("outputs show on the cells that ran", async () => {
    const { view, books } = await editor();
    runAllCells(view);
    await vi.waitFor(settled(books));
    await vi.waitFor(() => expect([...view.dom.querySelectorAll(".cm-cell-output pre")].map((p) => p.textContent)).toEqual(["2\n", "5\n"]));
  });

  test("a name defined in two cells is overwritten, as in Jupyter", async () => {
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("x = 2")}${fence("print(x)")}`);
    runAllCells(view);
    await vi.waitFor(settled(books));
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "x = 2", "print(x)"]));
    const errors = Object.values(books.get("s.notebook").cells).map((c) => c.error).filter(Boolean);
    expect(errors).toEqual([]);
  });

  test("cells flow top to bottom: a cell after a failed one still runs", async () => {
    // Python Crash Course's typo: each cell uses the other's name.
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("message = 1\nprint(mesage)")}${fence("mesage = 1\nprint(message)")}`);
    runCellAt(view, codeBlocks(view.state)[1].from + 4, false);
    await vi.waitFor(settled(books));
    expect(backend.cellsRun).toEqual(["message = 1\nprint(mesage)", "mesage = 1\nprint(message)"]);
    const cells = Object.values(books.get("s.notebook").cells);
    expect(cells.map((c) => c.status)).toEqual(["error", "ok"]);
    expect(cells[1].outputs).toEqual([{ type: "stream", stderr: false, text: "1\n" }]);
  });

  test("a name no cell defines any more leaves the session silently", async () => {
    const { view, books, backend } = await editor();
    runAllCells(view);
    await vi.waitFor(settled(books));
    const ranBefore = backend.cellsRun.length;
    const first = codeBlocks(view.state)[0];
    view.dispatch({ changes: { from: first.from, to: first.to, insert: "```python\nz = 1\n```" } });
    runCellAt(view, codeBlocks(view.state)[0].from + 4, false);
    await vi.waitFor(() => expect(backend.forgotten).toEqual([{ note: "s.notebook", language: "python", names: ["x"] }]));
    expect(backend.cellsRun.slice(ranBefore)).toEqual(["z = 1"]);
  });

  test("a slider's value is what the cell runs", async () => {
    const { view, books, backend, book } = await editor(`---\nlanguage: python\n---\n\n${fence("#| slider: n 1..9 = 3\nprint(n)")}`);
    book.sliders.n = 6;
    runAllCells(view);
    await vi.waitFor(settled(books));
    expect(backend.cellsRun).toEqual(["n = 6\nprint(n)"]);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-slider input")).not.toBeNull());
  });

  test("⇧↵ in the last cell adds an empty cell under it, the caret in it", async () => {
    const { view, backend } = await editor();
    const last = codeBlocks(view.state).at(-1)!;
    expect(runCellAt(view, last.from + 10)).toBe(true);
    expect(view.state.doc.toString()).toBe(`${DOC}\`\`\`python\n\n\`\`\`\n\n`);
    expect(view.state.selection.main.head).toBe(DOC.length + "```python\n".length);
    await vi.waitFor(() => expect(backend.cellsRun).toContain("print(5)"));
    // Not past the others: there, it moves on.
    runCellAt(view, codeBlocks(view.state)[0].from + 4);
    expect(codeBlocks(view.state)).toHaveLength(4);
  });

  test("▶ on the last cell adds an empty cell under it too, but not on the others", async () => {
    const { view, backend } = await editor();
    const run = (i: number) => view.dom.querySelectorAll<HTMLElement>(".cell-run")[i].click();
    run(0);
    expect(codeBlocks(view.state)).toHaveLength(3);
    run(2);
    expect(view.state.doc.toString()).toBe(`${DOC}\`\`\`python\n\n\`\`\`\n\n`);
    await vi.waitFor(() => expect(backend.cellsRun).toContain("print(5)"));
  });

  test("⇧↵ in the last cell gathers the cells once: the new cell doesn't send it round again", async () => {
    const { view, books, backend, hooks } = await editor();
    const analyze = vi.spyOn(hooks, "analyze");
    runCellAt(view, codeBlocks(view.state).at(-1)!.from + 4);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["print(5)"]));
    await vi.waitFor(settled(books));
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  test("⇧↵ in the last cell runs it, not an earlier cell with the same code", async () => {
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("print(x)")}${fence("x = 2")}${fence("print(x)")}`);
    runAllCells(view);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(4));
    await vi.waitFor(settled(books));
    runCellAt(view, codeBlocks(view.state).at(-1)!.from + 4);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(5));
    await vi.waitFor(settled(books));
    expect(backend.cellsRun.slice(4)).toEqual(["print(x)"]);
  });

  test("⇧↵ in an empty last cell doesn't run the cell it adds", async () => {
    const { view, books, backend } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("")}`);
    runCellAt(view, codeBlocks(view.state).at(-1)!.from + 10);
    expect(codeBlocks(view.state)).toHaveLength(3);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(1));
    await vi.waitFor(settled(books));
    expect(backend.cellsRun).toHaveLength(1);
    expect(Object.keys(books.get("s.notebook").cells)).toHaveLength(1);
  });

  test("typing in the new cell while each gathering is analysed doesn't drop the run", async () => {
    const { view, books, backend, hooks } = await editor();
    const analyze = hooks.analyze;
    let keys = 6;
    hooks.analyze = async (language, codes) => {
      const out = await analyze(language, codes);
      if (keys-- > 0) view.dispatch({ changes: { from: view.state.selection.main.head, insert: "a" }, selection: { anchor: view.state.selection.main.head + 1 } });
      return out;
    };
    runCellAt(view, codeBlocks(view.state).at(-1)!.from + 4);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["print(5)"]));
    await vi.waitFor(settled(books));
    expect(codeBlocks(view.state).at(-1)!.code).toMatch(/^a+$/);
  });

  test("an edit to a cell above the one run, while it's analysed, is gathered again", async () => {
    const { view, books, backend, hooks } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("print(x)")}`);
    const analyze = hooks.analyze;
    let once = true;
    hooks.analyze = async (language, codes) => {
      const out = await analyze(language, codes);
      if (once) {
        once = false;
        const first = codeBlocks(view.state)[0];
        view.dispatch({ changes: { from: first.from, to: first.to, insert: "```python\nz = 1\n```" } });
      }
      return out;
    };
    runCellAt(view, codeBlocks(view.state)[1].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["print(x)"]));
    await vi.waitFor(settled(books));
    expect(backend.cellsRun).toEqual(["print(x)"]);
  });

  test("⇧↵ runs the cell though it's formatted while it's analysed", async () => {
    const { view, books, backend, hooks } = await editor(`---\nlanguage: python\n---\n\n${fence("x=")}${fence("print(x)")}`);
    const analyze = hooks.analyze;
    hooks.analyze = async (language, codes) => {
      await vi.waitFor(() => expect(view.state.doc.toString()).toContain("x = 1"));
      return analyze(language, codes);
    };
    const at = codeBlocks(view.state)[0].from + 12;
    view.dispatch({ selection: { anchor: at } });
    view.dispatch({ changes: { from: at, insert: "1" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    runCellAt(view, view.state.selection.main.head);
    await formatBlocks(view, formatterFor(backend, () => "s.notebook"));
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 1", "print(x)"]));
    await vi.waitFor(settled(books));
    expect(Object.values(books.get("s.notebook").cells).map((c) => c.code)).toEqual(["x = 1", "print(x)"]);
  });

  test("▶ on the last cell leaves the caret in the cell it adds; on the others the editor lets go", async () => {
    const { view } = await editor();
    const run = (i: number) => view.dom.querySelectorAll<HTMLElement>(".cell-run")[i].click();
    view.focus();
    run(0);
    expect(document.activeElement).not.toBe(view.contentDOM);
    run(2);
    expect(document.activeElement).toBe(view.contentDOM);
    expect(view.state.selection.main.head).toBe(DOC.length + "```python\n".length);
  });

  test("the notebook's language reaches its Notebook", async () => {
    const { view, book } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}`);
    expect(book.language).toBe("python");
    const at = view.state.doc.toString().indexOf("python");
    view.dispatch({ changes: { from: at, to: at + 6, insert: "julia" } });
    expect(book.language).toBe("julia");
  });

  test("exhausting analysis retries skips forget() so live variables stay intact", async () => {
    const { view, book, hooks } = await editor(`---\nlanguage: python\n---\n\n${fence("x = 1")}${fence("print(x)")}`);
    book.defined.set("python", new Set(["x", "kept"]));
    const forget = vi.spyOn(hooks, "forget");
    const analyze = hooks.analyze;
    let edits = 0;
    hooks.analyze = async (language, codes) => {
      const out = await analyze(language, codes);
      edits++;
      const last = codeBlocks(view.state).at(-1)!;
      view.dispatch({ changes: { from: last.from, to: last.to, insert: `\`\`\`python\nprint(x + ${edits})\n\`\`\`` } });
      return out;
    };
    runCellAt(view, codeBlocks(view.state).at(-1)!.from + 4, false);
    await vi.waitFor(() => expect(edits).toBeGreaterThanOrEqual(3));
    await vi.waitFor(() => expect(Object.values(book.cells).some((c) => c.status === "ok")).toBe(true));
    expect(forget).not.toHaveBeenCalled();
    expect(book.defined.get("python")).toEqual(new Set(["x", "kept"]));
  });

  test("slider values apply to non-primary blocks and invalidate stale slider cells", async () => {
    const doc = `---\nlanguage: python\n---\n\n${fence("#| slider: n 1..10 = 1\nprint(n)")}${fence("print(n + 1)")}\`\`\`julia\n#| slider: k 1..5 = 2\nprintln(k)\n\`\`\`\n\n`;
    const { view, book, backend, books } = await editor(doc);
    const blocks = codeBlocks(view.state);
    // Non-primary julia block receives substituted slider value.
    runCellAt(view, blocks[2].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["k = 2\nprintln(k)"]));
    await vi.waitFor(settled(books));
    // Run python slider cell and dependent cell.
    runCellAt(view, blocks[0].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["k = 2\nprintln(k)", "n = 1\nprint(n)", "print(n + 1)"]));
    await vi.waitFor(settled(books));
    // Changing slider value marks the slider cell stale via cell.ran.
    book.sliders.n = 7;
    runCellAt(view, codeBlocks(view.state)[1].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun.slice(3)).toEqual(["n = 7\nprint(n)", "print(n + 1)"]));
  });

  test("editing a %%package cell re-runs the cells that use its crate", async () => {
    const rust = (code: string) => `\`\`\`rust\n${code}\n\`\`\`\n\n`;
    const [lib, main, uses] = ["%%package a-b\npub fn x() {}", "%%package a-b\nfn main() {}", "use a_b::x;"];
    const doc = `---\nlanguage: rust\n---\n\n${rust(lib)}${rust("a_c::y();")}${rust(main)}${rust(uses)}`;
    const { view, backend, books } = await editor(doc);
    vi.spyOn(backend, "analyzeCells").mockImplementation(async (_, codes) => codes.map(() => ({ defines: [], uses: [], builtins: [], imports: false }) as never));
    // What it uses runs first.
    runCellAt(view, codeBlocks(view.state)[3].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual([lib, main, uses]));
    await vi.waitFor(settled(books));
    const at = view.state.doc.toString().indexOf("fn x()");
    view.dispatch({ changes: { from: at, to: at + 4, insert: "fn z" } });
    runCellAt(view, codeBlocks(view.state)[0].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun.slice(3)).toEqual([lib.replace("x", "z"), main, uses]));
  });

  test("editing a %%writefile cell re-runs cells that import its module", async () => {
    const doc = `---\nlanguage: python\n---\n\n${fence("%%writefile helpers.py\ndef add(a, b): return a + b")}${fence("import helpers\nprint(helpers.add(1, 2))")}${fence("print(99)")}`;
    const { view, backend, books } = await editor(doc);
    const blocks = codeBlocks(view.state);
    runAllCells(view);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(3));
    await vi.waitFor(settled(books));
    const first = blocks[0];
    view.dispatch({ changes: { from: first.from, to: first.to, insert: "```python\n%%writefile helpers.py\ndef add(a, b): return a + b + 1\n```" } });
    runCellAt(view, codeBlocks(view.state)[0].from + 4, false);
    await vi.waitFor(() => expect(backend.cellsRun).toHaveLength(5));
    expect(backend.cellsRun.slice(3)).toEqual([
      "%%writefile helpers.py\ndef add(a, b): return a + b + 1",
      "import helpers\nprint(helpers.add(1, 2))",
    ]);
  });
});
