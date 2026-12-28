import { markdown } from "@codemirror/lang-markdown";
import { history, undo } from "@codemirror/commands";
import { codeFolding, unfoldEffect } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension, StateEffect } from "@codemirror/state";
import { type DecorationSet, EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { minimalChange } from "../textChange";
import { Notebooks } from "../state/notebooks.svelte";
import { catchUp } from "./catchUp";
import { blockAt, cellNumberAt, cells, runAllCells, runCellAt, seeds } from "./cells";
import { cellHooks, cellsShown } from "./cellsShown";
import { codeBlocks } from "./codeBlocks";
import { appEdit } from "./editOrigins";
import { errorRuler } from "./errorRuler";
import { foldToggleAt, folding } from "./folding";
import { editorExtensions, loadNotebookBundle } from "./setup";
import { drawnAs } from "./codeBlocks";
import { previewHooks, rendering } from "./livePreview";
import { codeWindow, codeWindows } from "./codeWindow";
import { SHOWN } from "./codeGeometry";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

// No Pele here: Mermaid "can't draw" an arrow to nothing.
vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramLink: () => {}, diagramSize: () => null, diagramFails: (source: string) => /-->\s*$/.test(source) }));

// jsdom has no layout; block widgets make the view measure.
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const DOC = "# Note\n\n```python\nx = 41\n```\n\ntext\n\n```Py\nprint(x + 1)\n```\n\n```mermaid\ngraph\n```\n";

async function editor(doc = DOC, shown = true, extra: Extension[] = []) {
  const backend = new MockBackend({ "a.md": doc });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const hooks = {
    notebook: () => books.get("a.md"),
    runs: (f: string) => books.runs(f),
    run: (lang: string, code: string, at: number, id?: number) => books.run("a.md", lang, code, at, id),
    stop: (id: number) => books.stop("a.md", id),
    clear: (id?: number) => books.clear("a.md", id),
    mediaUrl: (path: string) => books.mediaUrl(path),
    dropWrittenFiles: (lang: string, code: string, kept?: string[]) => books.dropWrittenFiles("a.md", lang, code, kept),
  };
  const state = parsed(EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(shown), cells, ...extra],
  }));
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return { view, books, backend };
}

describe("code blocks", () => {
  test("are found with their language and code", () => {
    const state = parsed(EditorState.create({ doc: DOC, extensions: [markdown({ extensions: [GFM, obsidian] })] }));
    expect(codeBlocks(state).map((b) => [b.language, b.code])).toEqual([
      ["python", "x = 41"],
      ["py", "print(x + 1)"],
      ["mermaid", "graph"],
    ]);
    expect(blockAt(state, DOC.indexOf("x = 41"))?.language).toBe("python");
    expect(blockAt(state, DOC.indexOf("text"))).toBeNull();
  });

  test("are found inside lists and quotes too", () => {
    const doc = "- item\n\n  ```python\n  a = 1\n  ```\n\n> [!note]\n> ```r\n> b <- 2\n> ```\n\n1. x\n   - y\n\n     ```julia\n     c = 3\n     ```\n";
    const state = parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] })] }));
    expect(codeBlocks(state).map((b) => b.language)).toEqual(["python", "r", "julia"]);
  });
});

describe("cells in the editor", () => {
  test("a closed Mermaid block that can't be drawn is marked Error beside Copy, until it's fixed", async () => {
    const doc = "```mermaid\ngraph\nA -->\n```\n\n```mermaid\ngraph\nA --> B\n```\n\n```mermaid\nA -->\n";
    const { view } = await editor(doc);
    const marks = () => [...view.dom.querySelectorAll(".cm-cell-button")].map((b) => b.querySelector(".render-error")?.textContent ?? "");
    expect(marks()).toEqual(["Error", "", ""]); // the last is still being typed
    // Typing in it (an edit that stays in the block) redoes the mark.
    const at = view.state.doc.toString().indexOf("A -->") + "A -->".length;
    view.dispatch({ changes: { from: at, insert: " B" } });
    expect(marks()).toEqual(["", "", ""]);
  });

  test("every code block gets a copy button, runnable ones a run button as well", async () => {
    const { view } = await editor();
    // python, Py and mermaid: all carry a copy button, only the first two run.
    expect(view.dom.querySelectorAll(".cell-copy")).toHaveLength(3);
    expect(view.dom.querySelectorAll(".cell-run")).toHaveLength(2);
    const raw = await editor(DOC, false);
    expect(raw.view.dom.querySelectorAll(".cell-copy")).toHaveLength(0);
  });

  test("a long block gets a button that makes it scrollable, and back", async () => {
    const long = Array.from({ length: SHOWN }, (_, i) => `x${i} = 1`).join("\n");
    const { view } = await editor("```python\n" + long + "\n```\n\n```python\ny = 1\n```\n", true, [codeWindow]);
    const button = () => view.dom.querySelector<HTMLElement>(".cell-scroll");
    expect(button()).toBeNull();
    // One line more, and it has the button.
    view.dispatch({ changes: { from: 10, insert: "a = 1\n" } });
    expect(view.dom.querySelectorAll(".cell-scroll")).toHaveLength(1);
    expect(codeWindows(view.state)).toHaveLength(0);
    button()!.click();
    expect(codeWindows(view.state)).toHaveLength(1);
    expect(button()!.getAttribute("aria-label")).toBe("Show all code");
    button()!.click();
    expect(codeWindows(view.state)).toHaveLength(0);
    expect(button()!.getAttribute("aria-label")).toBe("Make scrollable");
  });

  test("cellNumberAt numbers notebook cells 1..N", async () => {
    const backend = new MockBackend({ "nb.md": DOC });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    const hooks = {
      notebook: () => books.get("nb.md"),
      runs: (f: string) => books.runs(f),
      run: (lang: string, code: string, at: number, id?: number) => books.run("nb.md", lang, code, at, id),
      stop: (id: number) => books.stop("nb.md", id),
      clear: (id?: number) => books.clear("nb.md", id),
      mediaUrl: (path: string) => books.mediaUrl(path),
      reactive: () => true,
    };
    const state = parsed(EditorState.create({
      doc: DOC,
      extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells],
    }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    const blocks = codeBlocks(view.state);
    expect(cellNumberAt(view.state, blocks[0].from)).toBe(1);
    expect(cellNumberAt(view.state, blocks[1].from)).toBe(2);
    expect(cellNumberAt(view.state, blocks[2].from)).toBeUndefined();
    // Deleting cell 1 renumbers the remaining cell to 1.
    view.dom.querySelectorAll<HTMLElement>(".cell-delete")[0].click();
    const remaining = codeBlocks(view.state);
    expect(cellNumberAt(view.state, remaining[0].from)).toBe(1);
  });

  test("a block's delete button removes it, fences and the blank line before it; undo puts it back", async () => {
    const { view } = await editor(DOC, true, [history()]);
    expect(view.dom.querySelectorAll(".cell-delete")).toHaveLength(3);
    (view.dom.querySelectorAll<HTMLElement>(".cell-delete")[1] as HTMLElement).click();
    expect(view.state.doc.toString()).toBe("# Note\n\n```python\nx = 41\n```\n\ntext\n\n```mermaid\ngraph\n```\n");
    // The last block, at the end of the note.
    (view.dom.querySelectorAll<HTMLElement>(".cell-delete")[1] as HTMLElement).click();
    expect(view.state.doc.toString()).toBe("# Note\n\n```python\nx = 41\n```\n\ntext\n");
    undo(view);
    undo(view);
    expect(view.state.doc.toString()).toBe(DOC);
  });

  test("reopened after the file changed, cells keep their own outputs", async () => {
    const three = "```python\nprint(1)\n```\n\n```python\nprint(2)\n```\n\n```python\nprint(3)\n```\n";
    const { view, books } = await editor(three);
    runAllCells(view);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(3));
    const hooks = view.state.facet(cellHooks)!;
    view.destroy();
    // The first cell deleted on disk while no editor showed the note.
    const doc = three.slice(three.indexOf("```python\nprint(2)"));
    const again = new EditorView({
      state: parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] })),
      parent: document.body,
    });
    views.push(again);
    await vi.waitFor(() => expect([...again.dom.querySelectorAll(".cell-output pre")].map((p) => p.textContent)).toEqual(["2\n", "3\n"]));
    expect(Object.keys(books.get("a.md").cells)).toHaveLength(3);
  });

  test("reopened unchanged, a cell edited since its run keeps its output", async () => {
    const { view } = await editor("```python\nprint(1)\n```\n");
    runAllCells(view);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    view.dispatch({ changes: { from: view.state.doc.toString().indexOf("1)"), insert: "4" }, userEvent: "input.type" });
    const hooks = view.state.facet(cellHooks)!;
    const doc = view.state.doc.toString();
    view.destroy();
    const again = new EditorView({
      state: parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] })),
      parent: document.body,
    });
    views.push(again);
    await vi.waitFor(() => expect([...again.dom.querySelectorAll(".cell-output pre")].map((p) => p.textContent)).toEqual(["1\n"]));
  });

  test("undoing a block's delete brings its output back", async () => {
    const { view } = await editor(DOC, true, [history()]);
    const block = codeBlocks(view.state)[1];
    runCellAt(view, block.from + 6);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    (view.dom.querySelectorAll<HTMLElement>(".cell-delete")[1] as HTMLElement).click();
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0);
    undo(view);
    expect(view.state.doc.toString()).toBe(DOC);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
  });

  test("a block's copy button puts its code on the clipboard", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const { view } = await editor();
      (view.dom.querySelectorAll<HTMLElement>(".cell-copy")[1] as HTMLElement).click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("print(x + 1)"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a quoted block's copy button puts all its code, indentation kept", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const doc = "> ```python\n> if x:\n>     print(1)\n> ```\n";
      const { view } = await editor(doc);
      (view.dom.querySelectorAll<HTMLElement>(".cell-copy")[0] as HTMLElement).click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("if x:\n    print(1)"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a block with no code gets an empty line to type on, and one already there is left alone", async () => {
    const empty = await editor("```python\n```\n");
    await vi.waitFor(() => expect(empty.view.state.doc.toString()).toBe("```python\n\n```\n"));
    const spaced = await editor("```python\n\n```\n");
    await Promise.resolve();
    expect(spaced.view.state.doc.toString()).toBe("```python\n\n```\n");
  });

  test("the line it adds is quoted as the closing fence is", async () => {
    const { view } = await editor("> ```python\n> ```\n");
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("> ```python\n> \n> ```\n"));
  });

  test("the line isn't in the undo history, so undo gets past the block instead of restoring it", async () => {
    const { view } = await editor("x\n", true, [history()]);
    view.dispatch({ changes: { from: 2, insert: "```python\n```" }, userEvent: "input" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("x\n```python\n\n```"));
    expect(undo(view)).toBe(true);
    // The typed block goes (the line it brought is left, and tidied later).
    expect(view.state.doc.toString()).toBe("x\n\n");
    expect(undo(view)).toBe(false);
  });

  test("folding a heading folds its code block's output away with it, and unfolding brings it back", async () => {
    const doc = "# Head\n\n```python\nx = 41\n```\n\n# Two\n";
    const { view } = await editor(doc, true, [codeFolding({ placeholderText: "…" }), folding]);
    runCellAt(view, doc.indexOf("x = 41"));
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    // The block's last position is exactly where the fold ends, so the output
    // has to be taken away by the cells, not by CodeMirror's folding.
    const fold = foldToggleAt(view.state, 0)!;
    view.dispatch({ effects: fold });
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0);
    view.dispatch({ effects: unfoldEffect.of(fold.value as { from: number; to: number }) });
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1);
  });

  test("the raw view doesn't run cells, where their output can't show", async () => {
    const { view, backend } = await editor(DOC, false);
    expect(runCellAt(view, DOC.indexOf("x = 41"))).toBe(false);
    expect(runAllCells(view)).toBe(false);
    await Promise.resolve();
    expect(backend.cellsRun).toEqual([]);
  });

  test("buttons appear once the languages arrive, without an edit", async () => {
    const backend = new MockBackend({ "a.md": DOC });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    const hooks = {
      notebook: () => books.get("a.md"),
      runs: (f: string) => books.runs(f),
      run: (lang: string, code: string, at: number, id?: number) => books.run("a.md", lang, code, at, id),
      stop: (id: number) => books.stop("a.md", id),
      clear: (id?: number) => books.clear("a.md", id),
      mediaUrl: (path: string) => books.mediaUrl(path),
    };
    const state = parsed(EditorState.create({ doc: DOC, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    expect(view.dom.querySelectorAll(".cell-run")).toHaveLength(0);
    await books.load();
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-run")).toHaveLength(2));
  });

  test("output shows colours, keeps only the last write of a redrawn line, and scrolls as one box", async () => {
    const { view, books } = await editor();
    runCellAt(view, DOC.indexOf("x = 41"));
    const cell = Object.values(books.get("a.md").cells)[0];
    await vi.waitFor(() => expect(cell.status).toBe("ok"));
    cell.add({
      type: "stream",
      stderr: false,
      text: "\u001b[31mred\u001b[0m\n10%\r50%\r100%\n",
      lines: [
        [
          { text: "red", cls: "ansi-red" },
          { text: "\n100%\n", cls: null },
        ],
      ],
      tail: [],
    });
    cell.add({ type: "value", text: "\u001b[32m42\u001b[0m", parts: [{ text: "42", cls: "ansi-green" }] });
    await vi.waitFor(() => expect(view.dom.querySelector(".cell-output .ansi-red")?.textContent).toBe("red"));
    const body = view.dom.querySelector(".cell-output .body")!;
    expect(body.textContent).toContain("100%");
    expect(body.textContent).not.toContain("10%");
    expect(body.querySelector(".ansi-green")?.textContent).toBe("42");
    expect(body.querySelectorAll("pre").length).toBeGreaterThan(1); // one box around every part
  });

  test("a multi-line input() prompt puts earlier lines above the last line and its field", async () => {
    const { view, books } = await editor();
    runCellAt(view, DOC.indexOf("x = 41"));
    const cell = Object.values(books.get("a.md").cells)[0];
    await vi.waitFor(() => expect(cell.status).toBe("ok"));

    cell.add({ type: "input", prompt: "What pizza topping do you want?\nEnter 'quit' to exit the program: ", password: false });
    await vi.waitFor(() => expect(view.dom.querySelector(".cell-output .ask")).not.toBeNull());
    const prompts = [...view.dom.querySelectorAll(".cell-output .ask .prompt")];
    expect(prompts.map((p) => [p.classList.contains("before"), p.textContent])).toEqual([
      [true, "What pizza topping do you want?"],
      [false, "Enter 'quit' to exit the program:"],
    ]);

    cell.add({ type: "input", prompt: "Name: ", password: false });
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output .ask .prompt")).toHaveLength(1));
    expect(view.dom.querySelector(".cell-output .ask .prompt.before")).toBeNull();
    expect(view.dom.querySelector(".cell-output .ask .prompt")?.textContent).toBe("Name:");
  });

  test("a note's manim scene runs with manim; its output goes once the block shows the run's videos in place", async () => {
    const doc = "x\n\n```python\nfrom manim import *\n\nclass A(Scene):\n    pass\n```\n\nend\n";
    // It failed to render first (a missing image, since put back).
    const renderScene = vi.fn(() => Promise.reject(new Error("missing image")));
    const hooks = previewHooks.of({ embedUrl: async () => null, notePath: () => "scene/a.md", renderScene });
    const { view, books, backend } = await editor(doc, true, [hooks, rendering]);
    const run = backend.runCell.bind(backend);
    backend.runCell = async (note, language, code, id, onOutput, ahead) => {
      const exit = await run(note, language, code, id, onOutput, ahead);
      onOutput({ type: "media", path: "/cache/run/media/A.png", mime: "image/png" });
      return exit;
    };
    await vi.waitFor(() => expect(view.dom.querySelector(".render-error")).not.toBeNull());
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("class")) });
    runCellAt(view, doc.indexOf("class"), false);
    await vi.waitFor(() => expect(Object.values(books.get("a.md").cells).map((c) => [c.language, c.status])).toEqual([["manim", "ok"]]));
    expect(backend.cellsRun).toHaveLength(1);
    // Under the cursor the block is its code: the run's output shows the videos.
    await vi.waitFor(() => expect(view.dom.querySelector(".cell-output img")).not.toBeNull());
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("end")) });
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-scene img")?.getAttribute("src")).toBe(books.mediaUrl("/cache/run/media/A.png")));
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0);
    expect(view.dom.querySelector(".render-error")).toBeNull();
    expect(renderScene).toHaveBeenCalledTimes(1);
  });

  test("a note's scene run that worked but drew nothing keeps its output", async () => {
    const doc = "x\n\n```python\nfrom manim import *\nclass A(Scene):\n    pass\n```\n\nend\n";
    const hooks = previewHooks.of({ embedUrl: async () => null, notePath: () => "noscene/a.md", renderScene: () => Promise.reject(new Error("no scenes")) });
    const { view, books } = await editor(doc, true, [hooks, rendering]);
    await vi.waitFor(() => expect(view.dom.querySelector(".render-error")).not.toBeNull());
    runCellAt(view, doc.indexOf("class"), false);
    await vi.waitFor(() => expect(Object.values(books.get("a.md").cells).map((c) => c.status)).toEqual(["ok"]));
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    expect(view.dom.querySelector(".cm-scene")).toBeNull();
  });

  test("a note's Python that imports manim but defines no scene runs in its kernel", async () => {
    expect(drawnAs("python", () => "from manim import *\ndef helper():\n    return 1", "a.md")).toBe("python");
    for (const base of ["Scene", "ThreeDScene", "MovingCameraScene", "manim.Scene", "VoiceoverScene, Mixin"]) {
      expect(drawnAs("python", () => `from manim import *\nclass A(${base}):\n    pass`, "a.md"), base).toBe("manim");
    }
    expect(drawnAs("python", () => "class A(Scene):\n    pass", "a.md")).toBe("python");
    expect(drawnAs("python", () => "from manim import *\nclass A(Scene):\n    pass", "a.notebook")).toBe("python");
    expect(drawnAs("manim", () => "print(1)", "a.md")).toBe("manim");
    const doc = "```python\nfrom manim import *\ndef helper():\n    return 1\n```\n";
    const { view, books } = await editor(doc, true, [previewHooks.of({ embedUrl: async () => null, notePath: () => "a.md" })]);
    runCellAt(view, doc.indexOf("def"), false);
    await vi.waitFor(() => expect(Object.values(books.get("a.md").cells).map((c) => c.language)).toEqual(["python"]));
  });

  test.each(["a.md", "a.notebook"])("%s warms the right visible kernels while typing", async (path) => {
    // CodeMirror watches with its own observers too: only the one on the editor's box is told.
    const observers: { callback: (entries: { isIntersecting: boolean }[]) => void; targets: Element[] }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      targets: Element[] = [];
      constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {
        observers.push(this);
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    });
    vi.useFakeTimers();
    try {
      const show = vi.fn();
      const doc = "```python\nfrom manim import *\nclass A(Scene):\n    pass\n```\n\n```r\n1\n```\n";
      const books = new Notebooks(new MockBackend({}));
      const hooks = { notebook: () => books.get(path), runs: () => true, run: () => 0, stop() {}, clear() {}, mediaUrl: (p: string) => p, show, hide() {} };
      const view = new EditorView({
        state: parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), previewHooks.of({ embedUrl: async () => null, notePath: () => path }), cells] })),
        parent: document.body,
      });
      views.push(view);
      for (const o of observers) if (o.targets.includes(view.dom)) o.callback([{ isIntersecting: true }]);
      vi.advanceTimersByTime(80);
      view.dispatch({ changes: { from: doc.indexOf("pass") + 4, insert: " " } });
      vi.advanceTimersByTime(50);
      expect(show).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(show).toHaveBeenCalledTimes(1);
      expect(show).toHaveBeenCalledWith(view, [path === "a.md" ? "manim" : "python", "r"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  test("⇧↵ runs the block under the cursor, shows its output and moves to the next block", async () => {
    const { view, books } = await editor();
    view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf("x = 41")) });
    expect(runCellAt(view, view.state.selection.main.head)).toBe(true);
    const next = DOC.indexOf("print(x + 1)");
    expect(view.state.selection.main.head).toBe(next);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    runCellAt(view, next);
    await vi.waitFor(() => expect(view.dom.textContent).toContain("42"));
    expect(Object.keys(books.get("a.md").cells)).toHaveLength(2);
  });

  test("typing moves the cells' buttons and output just as a rebuild places them", async () => {
    const { view } = await editor();
    runAllCells(view);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(2));
    const shown = (state: EditorState) =>
      state.facet(EditorView.decorations).filter((d): d is DecorationSet => typeof d !== "function").flatMap((set) => {
        const out: string[] = [];
        set.between(0, 1e9, (from, to, d) => void out.push(`${from}-${to} ${d.spec.widget?.constructor.name ?? d.spec.class} ${d.spec.widget?.id ?? d.spec.widget?.cell?.id ?? ""}`));
        return out;
      });
    let seed = 3;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    const chars = ["a", " ", "`", "\n", "x", "#", "~"];
    for (let i = 0; i < 300; i++) {
      const pos = random(view.state.doc.length + 1);
      view.dispatch({ changes: { from: pos, insert: chars[random(chars.length)] } });
      // A reconfiguration rebuilds the cells from scratch.
      const rebuilt = view.state.update({ effects: StateEffect.appendConfig.of([]) }).state;
      expect(shown(view.state), `edit ${i}`).toEqual(shown(rebuilt));
    }
  });

  test("outside a code block ⇧↵ does nothing here", async () => {
    const { view } = await editor();
    expect(runCellAt(view, DOC.indexOf("text"))).toBe(false);
  });

  test("output follows its block when text is inserted above; deleting the block drops it", async () => {
    const { view, books } = await editor();
    const at = DOC.indexOf("```python");
    runCellAt(view, at + 4);
    const id = Number(Object.keys(books.get("a.md").cells)[0]);
    view.dispatch({ changes: { from: 0, insert: "added line\n" } });
    expect(books.get("a.md").anchors.get(id)).toBe(at + "added line\n".length);
    const start = at + "added line\n".length;
    const end = view.state.doc.toString().indexOf("```\n", start + 3) + 4;
    view.dispatch({ changes: { from: start, to: end } });
    expect(books.get("a.md").anchors.has(id)).toBe(false);
    // A block typed in the same place later starts without output.
    view.dispatch({ changes: { from: start, insert: "```python\nnew\n```\n" } });
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0));
  });

  test("one change spanning text above and below a block keeps its output, unless its code changed", async () => {
    const doc = "# Note\n\n```python\nx = 41\n```\n\ntext\n";
    for (const [code, kept] of [["x = 41", true], ["x = 42", false]] as const) {
      const { view, books } = await editor(doc);
      runCellAt(view, doc.indexOf("x = 41"));
      const id = Number(Object.keys(books.get("a.md").cells)[0]);
      // What a link rewrite or a reload does: one minimal replacement.
      const next = `# Renamed note\n\n\`\`\`python\n${code}\n\`\`\`\n\nother text\n`;
      view.dispatch({ changes: minimalChange(view.state.doc.toString(), next)!, annotations: appEdit.of(true) });
      expect(books.get("a.md").anchors.get(id)).toBe(kept ? next.indexOf("```python") : undefined);
      await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(kept ? 1 : 0));
    }
  });

  test("deleting a run block drops and stops its output, even if another block has the same code", async () => {
    const doc = "```python\nwait\n```\n\n```python\nwait\n```\n";
    const { view, books, backend } = await editor(doc);
    const stopCell = vi.spyOn(backend, "stopCell");
    runCellAt(view, doc.indexOf("wait"));
    const cell = Object.values(books.get("a.md").cells)[0];
    await vi.waitFor(() => expect(cell.status).toBe("running"));
    view.dispatch({ changes: { from: 0, to: doc.indexOf("```", 10) + 5 }, userEvent: "delete" });
    expect(books.get("a.md").anchors.has(cell.id)).toBe(false);
    expect(stopCell).toHaveBeenCalledWith(cell.run);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0));
  });

  test("a view opened after the note changed elsewhere finds the cell's block by its code", async () => {
    const doc = "# Note\n\nnew text above\n\n```python\nx = 41\n```\n";
    const backend = new MockBackend({ "a.md": doc });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    // The anchor where the block was before text was added above it.
    const id = books.run("a.md", "python", "x = 41", 8);
    const hooks = {
      notebook: () => books.get("a.md"),
      runs: (f: string) => books.runs(f),
      run: (lang: string, code: string, at: number, cellId?: number) => books.run("a.md", lang, code, at, cellId),
      stop: (cellId: number) => books.stop("a.md", cellId),
      clear: (cellId?: number) => books.clear("a.md", cellId),
      mediaUrl: (path: string) => books.mediaUrl(path),
    };
    const state = EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] });
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    expect(books.get("a.md").anchors.get(id)).toBe(doc.indexOf("```python"));
  });

  test("saved outputs anchored past the end of a notebook since made shorter are dropped, and typing works", async () => {
    // A bigger notebook of that name ran these; it was deleted and a new, empty one made.
    const doc = "---\nlanguage: python\n---\n\n```python\n\n```\n";
    const backend = new MockBackend({ "s.notebook": doc });
    await backend.openVault("/mock/V");
    const at = (n: number) => ({ code: `x = ${n}`, language: "python", status: "ok", count: n, millis: 1, error: null, outputs: [], at: n });
    // An empty cell's run isn't put on the new empty cell either.
    backend.outputs.set("s.notebook", JSON.stringify({ version: 1, cells: [at(83), at(145), { ...at(160), code: "\n" }] }));
    const books = new Notebooks(backend);
    await books.load();
    await vi.waitFor(() => expect(Object.keys(books.get("s.notebook").cells)).toHaveLength(3));
    const hooks = {
      notebook: () => books.get("s.notebook"),
      runs: (f: string) => books.runs(f),
      run: (lang: string, code: string, pos: number, cellId?: number) => books.run("s.notebook", lang, code, pos, cellId),
      stop: (cellId: number) => books.stop("s.notebook", cellId),
      clear: (cellId?: number) => books.clear("s.notebook", cellId),
      mediaUrl: (path: string) => books.mediaUrl(path),
    };
    const state = parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    const code = doc.indexOf("\n```\n");
    view.dispatch({ changes: { from: code, insert: "print" }, selection: { anchor: code + 5 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toContain("```python\nprint\n```");
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(0);
  });

  test("a notebook cell's output stays joined to its last line after Enter there", async () => {
    const doc = "---\nlanguage: python\n---\n\n```python\nx = 1\n```\n";
    const backend = new MockBackend({ "s.notebook": doc });
    await backend.openVault("/mock/V");
    const at = doc.indexOf("```python");
    backend.outputs.set("s.notebook", JSON.stringify({ version: 1, cells: [{ code: "x = 1", language: "python", status: "ok", count: 1, millis: 1, error: null, outputs: [], at }] }));
    const books = new Notebooks(backend);
    await books.load();
    await vi.waitFor(() => expect(Object.keys(books.get("s.notebook").cells)).toHaveLength(1));
    const hooks = {
      notebook: () => books.get("s.notebook"),
      runs: (f: string) => books.runs(f),
      run: () => 0,
      stop: () => {},
      clear: () => {},
      mediaUrl: (path: string) => path,
      reactive: () => true,
    };
    const state = parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    const joined = () => [...view.contentDOM.querySelectorAll(".cm-cell-has-output")].map((l) => l.textContent);
    await vi.waitFor(() => expect(joined()).toEqual(["x = 1"]));
    const end = doc.indexOf("x = 1") + 5;
    view.dispatch({ changes: { from: end, insert: "\ny = 2" }, selection: { anchor: end + 6 }, userEvent: "input" });
    expect(joined()).toEqual(["y = 2"]);
  });

  test("an editor caught up with a change made while hidden keeps the output with its block", async () => {
    const doc = "# Note\n\n```python\nx = 41\n```\n";
    const { view, books } = await editor(doc);
    runCellAt(view, doc.indexOf("x = 41"));
    const id = Number(Object.keys(books.get("a.md").cells)[0]);
    const cached = view.state; // the editor closes; its state is kept
    view.destroy();
    // Meanwhile a new block is put exactly where the run one started.
    const at = doc.indexOf("```python");
    const next = `${doc.slice(0, at)}~~~python\nnew = 1\n~~~\n\n${doc.slice(at)}`;
    const state = catchUp(cached, next)!.state;
    const moved = next.indexOf("```python\nx = 41");
    expect(books.get("a.md").anchors.get(id)).toBe(moved);
    const again = new EditorView({ state, parent: document.body });
    views.push(again);
    await vi.waitFor(() => expect(again.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    await Promise.resolve(); // the re-seed from the store
    expect(books.get("a.md").anchors.get(id)).toBe(moved);
    const output = again.dom.querySelector(".cell-output")!;
    expect(again.state.doc.lineAt(again.posAtDOM(output)).text).not.toBe("new = 1");
    expect(again.posAtDOM(output)).toBeGreaterThan(moved);
  });

  test("running a block again shows the new run's output, not the stopped one", async () => {
    const doc = "```python\nwait\n```\n";
    const { view, books } = await editor(doc);
    runCellAt(view, 3);
    const status = () => view.dom.querySelector(".cell-output")?.getAttribute("data-status");
    await vi.waitFor(() => expect(status()).toBe("running"));
    const first = Object.values(books.get("a.md").cells)[0];
    runCellAt(view, 3);
    await vi.waitFor(() => expect(first.status).toBe("stopped"));
    await vi.waitFor(() => expect(Object.values(books.get("a.md").cells)[0].status).toBe("running"));
    await vi.waitFor(() => expect(status()).toBe("running"));
    expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1);
    books.stopAll("a.md");
  });

  test("Run all cells runs every runnable block in order", async () => {
    const { view, backend } = await editor();
    runAllCells(view);
    await vi.waitFor(() => expect(backend.cellsRun).toEqual(["x = 41", "print(x + 1)"]));
  });

  test("a cell finishing redraws nothing when no cell came or went and it isn't a scene", async () => {
    let seeded = 0;
    const { view, books } = await editor(DOC, true, [EditorView.updateListener.of((u) => void (seeded += u.transactions.filter(seeds).length))]);
    runCellAt(view, DOC.indexOf("x = 41"));
    runCellAt(view, DOC.indexOf("print(x + 1)"));
    await vi.waitFor(() => expect(view.dom.textContent).toContain("42"));
    const book = books.get("a.md");
    const cell = Object.values(book.cells)[1];
    await Promise.resolve();
    const before = seeded;
    book.changed(cell);
    await Promise.resolve();
    expect(seeded).toBe(before);
    expect(view.dom.textContent).toContain("42");
    book.changed();
    await Promise.resolve();
    expect(seeded).toBe(before + 1);
  });

  test("a second view of the note shows the same output", async () => {
    const { view, books } = await editor();
    runCellAt(view, DOC.indexOf("x = 41"));
    const hooks = view.state.facet(cellHooks)!;
    const twin = new EditorView({
      state: EditorState.create({ doc: DOC, extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells] }),
      parent: document.body,
    });
    views.push(twin);
    await vi.waitFor(() => expect(twin.dom.querySelectorAll(".cell-output")).toHaveLength(1));
    expect(Object.keys(books.get("a.md").cells)).toHaveLength(1);
  });

  test("an editor's cells follow its note's path when it is renamed", async () => {
    await loadNotebookBundle();
    const backend = new MockBackend({ "a.md": DOC });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    let path = "a.md";
    const state = parsed(EditorState.create({
      doc: DOC,
      extensions: editorExtensions({ backend, notes: () => [], path: () => path, onFollow: () => {}, cells: books }),
    }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    runCellAt(view, DOC.indexOf("x = 41"));
    books.renamed("a.md", "b.md");
    path = "b.md";
    const first = Object.values(books.get("b.md").cells)[0];
    runCellAt(view, DOC.indexOf("x = 41"));
    expect(Object.values(books.get("b.md").cells)).toHaveLength(1);
    expect(Object.values(books.get("b.md").cells)[0]).not.toBe(first); // ran again, in place
    expect(Object.keys(books.get("a.md").cells)).toHaveLength(0);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cell-output")).toHaveLength(1));
  });

  test("failing cell registers a red scrollbar mark that jumps to the cell and clears when reset", async () => {
    const doc = "# Top\n\n```python\nok = 1\n```\n\n```python\nbad = 1 / 0\n```\n";
    const { view, books } = await editor(doc, true, [errorRuler]);
    const badPos = doc.indexOf("bad = 1 / 0");
    runCellAt(view, badPos);
    const cell = await vi.waitFor(() => {
      const c = Object.values(books.get("a.md").cells)[0];
      expect(c).toBeTruthy();
      return c;
    });
    cell.status = "error";
    cell.outputs = [{ type: "error", name: "ZeroDivisionError", message: "division by zero", traceback: ["Traceback...", `  Cell In[1], line 1\n    bad = 1 / 0`, "ZeroDivisionError: division by zero"] }];
    books.get("a.md").changed(cell);

    const mark = await vi.waitFor(() => {
      const m = view.dom.querySelector<HTMLButtonElement>(".cm-error-ruler-mark");
      expect(m).toBeTruthy();
      return m!;
    });
    expect(mark.title).toContain("ZeroDivisionError");

    view.dispatch({ selection: { anchor: 0 } });
    mark.click();
    expect(view.state.selection.main.head).toBe(badPos);

    books.clear("a.md", cell.id);
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cm-error-ruler-mark")).toHaveLength(0));
  });

  test("deleting a %%writefile cell drops the file it wrote, unless another cell still writes it", async () => {
    const code1 = "%%writefile siddhartha.txt\n\nhttps://www.gutenberg.org/cache/epub/2500/pg2500.txt";
    const code2 = "%%writefile other.txt\nhello";
    const doc = `# Book\n\n\`\`\`python\n${code1}\n\`\`\`\n\n\`\`\`python\n${code2}\n\`\`\`\n`;
    const { view, backend } = await editor(doc);
    const spy = vi.spyOn(backend, "dropWrittenFiles");

    // Normal typing/backspacing inside the cell body does not drop files.
    const urlEnd = doc.indexOf("pg2500.txt") + "pg2500.txt".length;
    view.dispatch({ changes: { from: urlEnd - 1, to: urlEnd } });
    expect(spy).not.toHaveBeenCalled();

    // Deleting the first %%writefile block passes the remaining cell in `kept`.
    view.dom.querySelectorAll<HTMLElement>(".cell-delete")[0].click();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("a.md", "python", code1.slice(0, -1), [code2]);

    // Deleting the last %%writefile block passes empty `kept`.
    view.dom.querySelectorAll<HTMLElement>(".cell-delete")[0].click();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith("a.md", "python", code2, []);

    // Programmatic appEdit replacements do not drop files.
    const freshCode = "%%writefile kept.txt\nhi";
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: `\`\`\`python\n${freshCode}\n\`\`\`\n` },
      annotations: appEdit.of(true),
    });
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "" },
      annotations: appEdit.of(true),
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("emptying the only %%writefile cell in a notebook drops the file it wrote", async () => {
    const code = "%%writefile siddhartha.txt\n\nhttps://www.gutenberg.org/cache/epub/2500/pg2500.txt";
    const doc = `\`\`\`python\n${code}\n\`\`\`\n`;
    const backend = new MockBackend({ "a.notebook": doc });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    const spy = vi.spyOn(backend, "dropWrittenFiles");
    const hooks = {
      notebook: () => books.get("a.notebook"),
      runs: (f: string) => books.runs(f),
      run: (lang: string, c: string, at: number, id?: number) => books.run("a.notebook", lang, c, at, id),
      stop: (id: number) => books.stop("a.notebook", id),
      clear: (id?: number) => books.clear("a.notebook", id),
      mediaUrl: (path: string) => books.mediaUrl(path),
      reactive: () => true,
      dropWrittenFiles: (lang: string, c: string, kept?: string[]) => books.dropWrittenFiles("a.notebook", lang, c, kept),
    };
    const state = parsed(EditorState.create({
      doc,
      extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks), cellsShown.of(true), cells],
    }));
    const view = new EditorView({ state, parent: document.body });
    views.push(view);

    view.dom.querySelector<HTMLElement>(".cell-delete")!.click();
    expect(codeBlocks(view.state)).toHaveLength(1);
    expect(codeBlocks(view.state)[0].code.trim()).toBe("");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("a.notebook", "python", code, []);
  });
});
