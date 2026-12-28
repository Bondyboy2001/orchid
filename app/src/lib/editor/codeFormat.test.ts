import { history, undo } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { cells, emptyCell, reactiveRunner, runCellAt } from "./cells";
import { cellHooks, cellsShown } from "./cellsShown";
import { codeBlocks } from "./codeBlocks";
import { codeFormatter, CONFIG_TTL_MS, FORMAT_TIMEOUT, failureAt, formatBlocks, formatNoteText, formatOnLeave, formatSource, formatterFor, runAndFormat, textEdits } from "./codeFormat";
import { tidyView } from "./format";
import { notebookMode } from "./notebookMode";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramLink: () => {}, diagramFails: () => false }));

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
      reactiveRunner.of(runAndFormat),
      notebookMode,
      codeFormatter.of(format),
      formatOnLeave,
    ],
  }));
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return { view, books, backend, format, book: books.get(path) };
}

describe("formatting code blocks", () => {
  test("vault snapshots match Format file for mixed fences, aliases and unsupported blocks", async () => {
    const langs = "python py manim pyi julia r rust c h cpp hpp hh hxx go javascript mjs cjs jsx typescript mts cts tsx xml sql svelte vue astro json jsonc css scss less html htm svg yaml yml".split(" ");
    const blocks = langs.map((lang, i) => `~~~${lang}\nvalue=${i}\n~~~`);
    const doc = ["# Demo", "Text", ...blocks, "> ~~~py\n> x=1\n> ~~~", "~~~\ny=2\n~~~", "~~~python\nx=3"].join("\n");
    const { view, backend, format } = await editor(doc, "Demo.md");
    const render = async (_path: string, language: string, code: string) => language + "\n" + code.replace("=", " = ");
    vi.spyOn(backend, "formatCode").mockImplementation(render);
    tidyView(view, "Demo");
    await formatBlocks(view, format);
    const other = new MockBackend({});
    const calls = vi.spyOn(other, "formatCode").mockImplementation(render);
    const result = await formatNoteText(doc, "Demo", other, "Demo.md");
    expect(calls).toHaveBeenCalledTimes(langs.length);
    expect(result.failed).toBe(false);
    expect(result.text).toBe(view.state.doc.toString());
  });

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

describe("a notebook's cells", () => {
  test("a cell is formatted as the caret leaves it, not while it's in it", async () => {
    const doc = `${head}${fence("x=1")}${fence("y=2")}`;
    const { view, backend } = await editor(doc);
    const [first, second] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: first.from + 12 } });
    view.dispatch({ changes: { from: first.from + 13, insert: "0" }, selection: { anchor: first.from + 14 }, userEvent: "input.type" });
    await Promise.resolve();
    expect(backend.formatted).toEqual([]);
    view.dispatch({ selection: { anchor: second.from + 12 } });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`${head}${fence("x = 10")}${fence("y=2")}`));
  });

  test("an edited code block in a plain note is also formatted when the caret leaves it", async () => {
    const doc = `Intro\n\n${fence("x=1")}After\n`;
    const { view } = await editor(doc, "a.md");
    const [block] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: block.from + 12 } });
    view.dispatch({ changes: { from: block.from + 13, insert: "0" }, selection: { anchor: block.from + 14 }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: 0 } });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`Intro\n\n${fence("x = 10")}After\n`));
  });

  test("going through cells without editing them leaves them", async () => {
    const doc = `${head}${fence("x=1")}${fence("y=2")}${fence("z=3")}`;
    const { view, backend } = await editor(doc);
    const blocks = codeBlocks(view.state);
    for (const b of [...blocks, ...[...blocks].reverse()]) {
      view.dispatch({ selection: { anchor: b.from + 12 } });
      await Promise.resolve();
    }
    // Then one edited: all that was going to be formatted has been once it is.
    view.dispatch({ changes: { from: blocks[0].from + 13, insert: "0" }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: 0 } });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`${head}${fence("x = 10")}${fence("y=2")}${fence("z=3")}`));
    expect(backend.formatted.map((f) => f.code.trim())).toEqual(["x=10"]);
  });

  test("an edited last cell is formatted when ⇧↵'s new cell takes the caret under it", async () => {
    const { view } = await editor(`${head}${fence("x=1")}`);
    const [cell] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: cell.from + 12 } });
    view.dispatch({ changes: { from: cell.from + 13, insert: "0" }, userEvent: "input.type" });
    const added = emptyCell(view.state, codeBlocks(view.state)[0], true, "python")!;
    view.dispatch({ changes: added.changes, selection: { anchor: added.anchor }, userEvent: "input.cell" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`${head}${fence("x = 10")}\`\`\`python\n\n\`\`\`\n\n`));
  });

  test("a cell run is formatted after, and keeps its run", async () => {
    const doc = `${head}${fence("x=1")}${fence("print(x)")}`;
    const { view, backend, book } = await editor(doc);
    const [first] = codeBlocks(view.state);
    runCellAt(view, first.from + 12, false);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("x = 1"));
    await vi.waitFor(() => expect(Object.values(book.cells).every((c) => c.status !== "running" && c.status !== "queued")).toBe(true));
    const ran = Object.values(book.cells).find((c) => c.code.startsWith("x"));
    expect(ran?.code).toBe("x = 1");
    expect(ran?.status).toBe("ok");
    // Running what uses it doesn't run it again: it's as it was.
    const runs = backend.cellsRun.length;
    runCellAt(view, codeBlocks(view.state)[1].from + 12, false);
    await vi.waitFor(() => expect(backend.cellsRun.length).toBe(runs + 1));
    expect(backend.cellsRun.at(-1)).toBe("print(x)");
  });

  test("edited prose outside code cells is tidied as the caret leaves it, not while typing in it", async () => {
    const doc = `---\nlanguage: python\n---\n# Title\n${fence("x=1")}# Untouched\nstill raw\n`;
    const { view, backend } = await editor(doc);
    const titleEnd = doc.indexOf("# Title") + "# Title".length;
    view.dispatch({ selection: { anchor: titleEnd } });
    view.dispatch({
      changes: { from: titleEnd, insert: "\nIntro\n- • item" },
      selection: { anchor: titleEnd + "\nIntro\n- • item".length },
      userEvent: "input.type",
    });
    // Still inside that prose span: nothing moves while editing.
    await Promise.resolve();
    expect(view.state.doc.toString()).toContain("# Title\nIntro\n- • item\n```python");
    // Move caret into the code cell: the left prose span tidies, leaving the cell and other prose untouched.
    const [cell] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: cell.from + 12 }, userEvent: "select" });
    await vi.waitFor(() =>
      expect(view.state.doc.toString()).toBe(
        `---\nlanguage: python\n---\n# Title\n\nIntro\n- item\n\n${fence("x=1")}# Untouched\nstill raw\n`,
      ),
    );
    expect(backend.formatted).toEqual([]);
  });

  test("edited prose between cells and at the end of a notebook tidies on leave", async () => {
    const doc = `${head}${fence("x = 1").trimEnd()}\n\n${fence("y = 2").trimEnd()}\n`;
    const { view } = await editor(doc);
    // Type prose between the two cells without surrounding blank lines.
    const between = doc.indexOf("```\n\n```") + 4;
    view.dispatch({ selection: { anchor: between } });
    view.dispatch({
      changes: { from: between, insert: "## Middle\n• bullet" },
      selection: { anchor: between + "## Middle\n• bullet".length },
      userEvent: "input.type",
    });
    // Move caret into the second cell.
    const [, second] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: second.from + 12 }, userEvent: "select" });
    await vi.waitFor(() =>
      expect(view.state.doc.toString()).toBe(
        `${head}\`\`\`python\nx = 1\n\`\`\`\n\n## Middle\n\n- bullet\n\n\`\`\`python\ny = 2\n\`\`\`\n`,
      ),
    );

    // Edit prose after the last cell, then move back into the second cell.
    const end = view.state.doc.length;
    view.dispatch({ selection: { anchor: end }, userEvent: "select" });
    view.dispatch({
      changes: { from: end, insert: "### Summary\ntext\n1. one\n2. two\n\n" },
      selection: { anchor: end + "### Summary\ntext\n1. one\n2. two\n\n".length },
      userEvent: "input.type",
    });
    const [, secondNow] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: secondNow.from + 12 }, userEvent: "select" });
    await vi.waitFor(() =>
      expect(view.state.doc.toString()).toBe(
        `${head}\`\`\`python\nx = 1\n\`\`\`\n\n## Middle\n\n- bullet\n\n\`\`\`python\ny = 2\n\`\`\`\n\n### Summary\n\ntext\n\n1. one\n2. two\n`,
      ),
    );
  });

  test("moving through unedited notebook prose leaves it as written", async () => {
    const prose = "---\nlanguage: python\n---\n# Title\nno blank\n";
    const { view } = await editor(prose + fence("x=1"));
    view.dispatch({ selection: { anchor: prose.indexOf("# Title") + 2 }, userEvent: "select" });
    const [cell] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: cell.from + 12 }, userEvent: "select" });
    // The cell, edited, is formatted after the prose would have been.
    view.dispatch({ changes: { from: cell.from + 13, insert: "0" }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: prose.indexOf("# Title") }, userEvent: "select" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(prose + fence("x = 10")));
  });

  test("typing redirected off hidden frontmatter tidies when leaving that prose span", async () => {
    const doc = `---\nlanguage: python\n---\n# Sums\n\n${fence("x = 1")}`;
    const { view } = await editor(doc);
    view.dispatch({ selection: { anchor: 0 } });
    view.dispatch({ changes: { from: 0, insert: "Intro" }, selection: { anchor: 5 }, userEvent: "input.type" });
    const [cell] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: cell.from + 12 }, userEvent: "select" });
    await vi.waitFor(() =>
      expect(view.state.doc.toString()).toBe(`---\nlanguage: python\n---\nIntro\n\n# Sums\n\n${fence("x = 1")}`),
    );
  });

  test("plain markdown notes do not auto-tidy prose when moving into a code block", async () => {
    const doc = `# Title\nno blank\n${fence("x=1")}`;
    const { view } = await editor(doc, "a.md");
    const end = doc.indexOf("no blank") + "no blank".length;
    view.dispatch({ selection: { anchor: end } });
    view.dispatch({ changes: { from: end, insert: "!" }, selection: { anchor: end + 1 }, userEvent: "input.type" });
    const [block] = codeBlocks(view.state);
    view.dispatch({ selection: { anchor: block.from + 12 }, userEvent: "select" });
    // The block, edited, is formatted after the prose would have been.
    view.dispatch({ changes: { from: block.from + 13, insert: "0" }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: 0 }, userEvent: "select" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`# Title\nno blank!\n${fence("x = 10")}`));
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
