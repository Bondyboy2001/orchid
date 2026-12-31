import { describe, expect, test, vi } from "vitest";
import { BackendError } from "../ipc";
import { MockBackend } from "../ipc/mock";
import { Cell, cellErrorText, cellOutputText, KEEP_ALIVE_MS, Notebooks } from "./notebooks.svelte";
import { openApp } from "../test-utils";

async function setup() {
  const backend = new MockBackend({ "a.md": "", "dir/b.md": "", "n.notebook": "" });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  return { backend, books };
}

describe("Notebooks", () => {
  test.each([
    ["Error", "Error: error[E0499]: borrow", "error[E0499]: borrow"],
    ["Error", "SyntaxError: invalid", "SyntaxError: invalid"],
    ["TypeError", "TypeError: invalid", "TypeError: invalid"],
    ["TypeError", "invalid", "TypeError: invalid"],
    ["Error", "", "Error"],
  ])("formats %s / %s consistently for copy and diagnostics", (name, message, expected) => {
    const cell = new Cell(1, "python", "");
    cell.add({ type: "error", name, message, traceback: [] });
    expect(cellOutputText(cell)).toBe(expected);
    expect(cellErrorText(cell)).toBe(expected);
  });

  test("only still-visible notebooks warm when language discovery finishes late", async () => {
    const backend = new MockBackend({});
    const books = new Notebooks(backend);
    const hidden = {};
    books.show("n.notebook", {}, ["python"]);
    books.show("a.md", hidden, ["r"]);
    books.hide(hidden);
    expect(backend.warmed).toEqual([]);
    await books.load();
    expect(backend.warmed).toEqual(["n.notebook\npython"]);
  });

  test("the first print is immediate and the remaining burst drains in order at exit", async () => {
    const { backend, books } = await setup();
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    let sent!: () => void;
    const started = new Promise<void>((resolve) => { sent = resolve; });
    vi.spyOn(backend, "runCell").mockImplementation(async (_note, _lang, _code, _id, emit) => {
      for (const text of ["first", " second", " third"]) emit({ type: "stream", stderr: false, text });
      sent();
      await done;
      return { count: 1, millis: 1, status: "ok" };
    });
    const id = books.run("a.md", "python", "x", 0);
    await started;
    const cell = books.get("a.md").cells[id];
    expect(cell.outputs[0]).toMatchObject({ text: "first" });
    release();
    await vi.waitFor(() => expect(cell.status).toBe("ok"));
    expect(cell.outputs).toEqual([{ type: "stream", stderr: false, text: "first second third" }]);
  });

  test("a note on screen warms its runnable languages once, and cools when nothing shows it", async () => {
    const { backend, books } = await setup();
    const [left, right] = [{}, {}];
    books.show("a.md", left, ["Python", "mermaid", "py", "python3", "python", "r"]);
    books.show("a.md", right, ["python"]);
    await Promise.resolve();
    expect(backend.warmed).toEqual(["a.md\npython", "a.md\nr"]);
    books.hide(left);
    expect(backend.cooled).toEqual([]);
    books.hide(right);
    expect(backend.cooled).toEqual(["a.md"]);
  });

  test("flush saves a notebook's outputs at once, not a second later (quit)", async () => {
    const { backend, books } = await setup();
    const id = books.run("n.notebook", "python", "print(1)", 0);
    await vi.waitFor(() => expect(books.get("n.notebook").cells[id].status).toBe("ok"));
    expect(backend.outputs.has("n.notebook")).toBe(false);
    await books.flush();
    expect(JSON.parse(backend.outputs.get("n.notebook")!).cells[0].code).toBe("print(1)");
  });

  test("a view that moves to another note leaves the first", async () => {
    const { backend, books } = await setup();
    const view = {};
    books.show("a.md", view, ["python"]);
    books.show("dir/b.md", view, ["python"]);
    expect(backend.cooled).toEqual(["a.md"]);
    expect(backend.warmed).toEqual(["a.md\npython", "dir/b.md\npython"]);
  });

  test("a long stream is kept as parsed lines and an unfinished tail", async () => {
    const { books } = await setup();
    const id = books.run("a.md", "python", "x", 0);
    const cell = books.get("a.md").cells[id];
    cell.add({
      type: "stream",
      stderr: false,
      text: "\u001b[31mone\ntw",
      lines: [[{ text: "one\n", cls: "ansi-red" }]],
      tail: [{ text: "tw", cls: "ansi-red" }],
    });
    cell.add({
      type: "stream",
      stderr: false,
      text: "o\u001b[0m\nthr",
      lines: [[{ text: "two", cls: "ansi-red" }, { text: "\n", cls: null }]],
      tail: [{ text: "thr", cls: null }],
    });
    expect(cell.outputs[0]).toMatchObject({ type: "stream", stderr: false, text: "\u001b[31mone\ntwo\u001b[0m\nthr" });
    const view = cell.stream(0);
    expect(view.pages.flat()).toEqual([{ text: "one\ntwo", cls: "ansi-red" }, { text: "\n", cls: null }]);
    expect(view.tail).toEqual([{ text: "thr", cls: null }]);
  });

  test("an update to a display replaces it where it is", async () => {
    const { books } = await setup();
    const id = books.run("a.md", "python", "x", 0);
    const cell = books.get("a.md").cells[id];
    const value = (text: string) => ({ type: "value" as const, text });
    cell.add({ type: "display", id: "d1", update: false, output: value("0%") });
    cell.add({ type: "stream", stderr: false, text: "working\n" });
    cell.add({ type: "display", id: "d1", update: true, output: value("50%") });
    cell.add({ type: "display", id: "d1", update: true, output: value("100%") });
    expect(cell.outputs).toEqual([value("100%"), { type: "stream", stderr: false, text: "working\n" }]);
    // One this cell never showed is shown as new.
    cell.add({ type: "display", id: "d2", update: true, output: value("x") });
    expect(cell.outputs).toHaveLength(3);
  });

  test("a run creates a cell anchored at its block, fills it, and tells the views", async () => {
    const { books } = await setup();
    const book = books.get("a.md");
    const heard = vi.fn();
    book.listen(heard);
    const id = books.run("a.md", "python", "x = 41\nprint(x + 1)", 10);
    expect(book.anchors.get(id)).toBe(10);
    expect(heard).toHaveBeenCalled();
    const cell = book.cells[id];
    await vi.waitFor(() => expect(cell.status).toBe("ok"));
    expect(cell.kernel).toBe("Python (mock)");
    expect(cell.outputs).toEqual([{ type: "stream", stderr: false, text: "42\n" }]);
    expect(cell.count).toBe(1);
  });

  test("re-running a cell keeps its id and replaces its output", async () => {
    const { books } = await setup();
    const id = books.run("a.md", "python", "print(1)", 0);
    await vi.waitFor(() => expect(books.get("a.md").cells[id].status).toBe("ok"));
    expect(books.run("a.md", "python", "print(2)", 0, id)).toBe(id);
    const cell = books.get("a.md").cells[id];
    await vi.waitFor(() => expect(cell.outputs).toEqual([{ type: "stream", stderr: false, text: "2\n" }]));
  });

  test("cells of one language queue; stopping the running one cancels those behind it", async () => {
    const { books, backend } = await setup();
    const a = books.run("a.md", "python", "wait", 0);
    const b = books.run("a.md", "python", "print(1)", 20);
    const other = books.run("a.md", "bash", "echo hi", 40);
    const book = books.get("a.md");
    await vi.waitFor(() => expect(book.cells[a].status).toBe("running"));
    expect(book.cells[b].status).toBe("queued");
    await vi.waitFor(() => expect(book.cells[other].status).toBe("ok")); // bash isn't behind python
    books.stop("a.md", a);
    await vi.waitFor(() => expect(book.cells[a].status).toBe("stopped"));
    expect(book.cells[b].status).toBe("stopped");
    expect(backend.cellsRun).not.toContain("print(1)");
  });

  test("a cell waiting for input is set aside so the cells behind it run, and runs again answered", async () => {
    const { books } = await setup();
    const book = books.get("a.md");
    const asks = books.run("a.md", "python", 'n = input("N: ")\nprint(n + 1)', 0);
    const after = books.run("a.md", "python", "print(2)", 40);
    await vi.waitFor(() => expect(book.cells[after].status).toBe("ok"));
    expect(book.cells[after].outputs).toEqual([{ type: "stream", stderr: false, text: "2\n" }]);
    const parked = book.cells[asks];
    expect(parked.status).toBe("asking");
    expect(parked.asking).toEqual({ prompt: "N: ", password: false });
    // Answered, it is to run again (the editor runs it), the line given without asking.
    expect(books.answer("a.md", asks, "41")).toBe(true);
    expect(parked.asking).toBeNull();
    books.run("a.md", "python", 'n = input("N: ")\nprint(n + 1)', 0, asks);
    const again = book.cells[asks];
    await vi.waitFor(() => expect(again.status).toBe("ok"));
    expect(again.asking).toBeNull();
    expect(again.outputs).toEqual([{ type: "stream", stderr: false, text: "N: 41\n42\n" }]);
  });

  test("a cell asking alone keeps the kernel; a cell run after it sets it aside", async () => {
    const { books } = await setup();
    const book = books.get("a.md");
    const asks = books.run("a.md", "python", 'n = input("N: ")\nprint(n + 1)', 0);
    await vi.waitFor(() => expect(book.cells[asks].asking).not.toBeNull());
    expect(book.cells[asks].status).toBe("running");
    const next = books.run("a.md", "python", "print(3)", 40);
    await vi.waitFor(() => expect(book.cells[next].status).toBe("ok"));
    expect(book.cells[asks].status).toBe("asking");
    // A cell answered while it runs takes the line at once, and isn't run again.
    const live = books.run("a.md", "python", 'm = input("M: ")\nprint(m + 1)', 80);
    await vi.waitFor(() => expect(book.cells[live].asking).not.toBeNull());
    expect(books.answer("a.md", live, "1")).toBe(false);
    await vi.waitFor(() => expect(book.cells[live].status).toBe("ok"));
    expect(book.cells[live].outputs).toEqual([{ type: "stream", stderr: false, text: "M: 1\n2\n" }]);
  });

  test("re-running a cell that is still running stops the old run first", async () => {
    const { books } = await setup();
    const book = books.get("a.md");
    const id = books.run("a.md", "python", "wait", 0);
    await vi.waitFor(() => expect(book.cells[id].status).toBe("running"));
    const old = book.cells[id];
    expect(books.run("a.md", "python", "print(1)", 0, id)).toBe(id);
    await vi.waitFor(() => expect(old.status).toBe("stopped"));
    const cell = book.cells[id];
    expect(cell).not.toBe(old);
    await vi.waitFor(() => expect(cell.status).toBe("ok"));
    expect(cell.outputs).toEqual([{ type: "stream", stderr: false, text: "1\n" }]);
  });

  test("streams merge, clear empties, and failures are kept", async () => {
    const { books } = await setup();
    const id = books.run("a.md", "python", "print(1)\nprint(2)\nfail", 0);
    const cell = books.get("a.md").cells[id];
    await vi.waitFor(() => expect(cell.status).toBe("error"));
    expect(cell.outputs[0]).toEqual({ type: "stream", stderr: false, text: "1\n2\n" });
    expect(cell.outputs[1]).toMatchObject({ type: "error", name: "NameError" });
    cell.add({ type: "clear" });
    expect(cell.outputs).toEqual([]);
  });

  test("clear removes outputs and anchors; restart ends sessions but keeps outputs", async () => {
    const { books, backend } = await setup();
    const id = books.run("a.md", "python", "x = 1", 0);
    await vi.waitFor(() => expect(books.get("a.md").cells[id].status).toBe("ok"));
    await books.restart("a.md");
    expect(backend.sessionsClosed).toEqual(["a.md"]);
    expect(books.get("a.md").cells[id]).toBeDefined();
    books.clear("a.md");
    expect(books.get("a.md").cells).toEqual({});
    expect(books.get("a.md").anchors.size).toBe(0);
  });

  test("clearing a running or queued cell stops it first, so later runs aren't stuck behind it", async () => {
    const { books, backend } = await setup();
    const stopCell = vi.spyOn(backend, "stopCell");
    const book = books.get("a.md");
    const id = books.run("a.md", "python", "wait", 0);
    const queued = books.run("a.md", "python", "print(1)", 20);
    await vi.waitFor(() => expect(book.cells[id].status).toBe("running"));
    const cleared = [book.cells[id], book.cells[queued]];
    books.clear("a.md");
    expect(stopCell).toHaveBeenCalledWith(cleared[0].run);
    expect(cleared.map((c) => c.status)).toEqual(["running", "stopped"]);
    const later = books.run("a.md", "python", "print(2)", 0);
    await vi.waitFor(() => expect(book.cells[later].status).toBe("ok"));
    expect(backend.cellsRun).not.toContain("print(1)");
  });

  test("a cell that can't run shows the backend's own message", async () => {
    const { books, backend } = await setup();
    backend.runCell = async () => {
      throw new BackendError({ kind: "cantRun", message: "Couldn't start the Julia 1.13 kernel: no reply" });
    };
    const id = books.run("a.md", "julia", "1", 0);
    const cell = books.get("a.md").cells[id];
    await vi.waitFor(() => expect(cell.status).toBe("failed"));
    expect(cell.error).toBe("Couldn't start the Julia 1.13 kernel: no reply");
  });

  test("re-running a running cell leaves the cells queued with it queued", async () => {
    const { books, backend } = await setup();
    const book = books.get("a.md");
    const x = books.run("a.md", "python", "x = 1", 0);
    await vi.waitFor(() => expect(book.cells[x].status).toBe("ok"));
    const y = books.run("a.md", "python", "wait", 20);
    await vi.waitFor(() => expect(book.cells[y].status).toBe("running"));
    // A reactive run of the first cell again: it, then the running one.
    books.run("a.md", "python", "x = 2", 0, x);
    books.run("a.md", "python", "print(x)", 20, y);
    await vi.waitFor(() => expect(book.cells[y].status).toBe("ok"));
    expect(book.cells[x].status).toBe("ok");
    expect(backend.cellsRun).toEqual(["x = 1", "wait", "x = 2", "print(x)"]);
  });

  test("cells queued when a notebook is renamed run in its session under the new name", async () => {
    const backend = new MockBackend({ "s.notebook": "" });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    const a = books.run("s.notebook", "python", "wait", 0);
    const b = books.run("s.notebook", "python", "x = 5", 20);
    await vi.waitFor(() => expect(books.get("s.notebook").cells[a].status).toBe("running"));
    books.renamed("s.notebook", "u.notebook");
    const book = books.get("u.notebook");
    const c = books.run("u.notebook", "python", "print(x)", 40);
    expect(book.cells[c].status).toBe("queued"); // behind the two from before
    books.stop("u.notebook", a, { behind: false });
    await vi.waitFor(() => expect(book.cells[c].status).toBe("ok"));
    expect(book.cells[b].status).toBe("ok");
    expect(book.cells[c].outputs).toEqual([{ type: "stream", stderr: false, text: "5\n" }]);
  });

  test("renaming a notebook waiting to close leaves the other notes' sessions alone", async () => {
    vi.useFakeTimers();
    try {
      const backend = new MockBackend({ "a.md": "", "s.notebook": "" });
      await backend.openVault("/mock/V");
      const books = new Notebooks(backend);
      await books.load();
      books.run("a.md", "python", "x = 1", 0);
      books.run("s.notebook", "python", "x = 1", 0);
      books.release(new Set(["a.md"]));
      books.renamed("s.notebook", "u.notebook");
      expect(backend.sessionsClosed).toEqual([]);
      expect(Object.keys(books.get("a.md").cells)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      expect(backend.sessionsClosed).toEqual(["u.notebook"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("closing a note's tabs ends its sessions; renames carry notebooks along", async () => {
    const { books, backend } = await setup();
    books.run("dir/b.md", "python", "x = 1", 0);
    books.renamed("dir", "new");
    expect(Object.keys(books.get("new/b.md").cells)).toHaveLength(1);
    books.release(new Set());
    expect(backend.sessionsClosed).toContain("new/b.md");
  });
});

test("a printed line leaves the full pages of output before it alone", () => {
  const cell = new Cell(1, "python", "");
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i} of what the cell printed\n`);
  cell.add({ type: "stream", stderr: false, text: lines.slice(0, 399).join("") });
  cell.add({ type: "stream", stderr: false, text: lines[399] });
  const [first] = cell.stream(0).pages;
  cell.add({ type: "stream", stderr: false, text: "more\n" });
  const { pages } = cell.stream(0);
  expect(pages.length).toBe(2);
  expect(pages[0]).toBe(first);
  expect(pages.flat().map((p) => p.text).join("")).toBe(`${lines.join("")}more\n`);
});

test("the app ends a note's sessions when its last tab closes", async () => {
  const { app, backend } = await openApp({ "a.md": "```python\nx = 1\n```\n" });
  app.open("a.md");
  app.notebooks.run("a.md", "python", "x = 1", 0);
  await app.closeTab(app.workspace.activeTab!.id);
  expect(backend.sessionsClosed).toContain("a.md");
});

describe("Notebooks for .notebook files", () => {
  async function notebookSetup() {
    const backend = new MockBackend({ "s.notebook": "", "a.md": "" });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    return { backend, books };
  }

  test("a cell runs what it's sent, keeping its own code", async () => {
    const { books, backend } = await notebookSetup();
    const id = books.run("s.notebook", "python", "#| slider: n 1..9\nprint(n)", 0, undefined, { send: "n = 4\nprint(n)" });
    const cell = books.get("s.notebook").cells[id];
    await vi.waitFor(() => expect(cell.status).toBe("ok"));
    expect(cell.code).toBe("#| slider: n 1..9\nprint(n)");
    expect(backend.cellsRun.at(-1)).toBe("n = 4\nprint(n)");
    expect(cell.outputs).toEqual([{ type: "stream", stderr: false, text: "4\n" }]);
  });

  test("cells remember their session; a restart starts another", async () => {
    const { books } = await notebookSetup();
    const book = books.get("s.notebook");
    const id = books.run("s.notebook", "python", "x = 1", 0);
    expect(book.cells[id].epoch).toBe(0);
    await books.restart("s.notebook");
    expect(book.epoch).toBe(1);
  });

  test("each cell's code is analysed once", async () => {
    const { books, backend } = await notebookSetup();
    const spy = vi.spyOn(backend, "analyzeCells");
    expect(await books.analyze("python", ["x = 1", "y = x"])).toEqual([
      { defines: ["x"], uses: [], imports: false },
      { defines: ["y"], uses: ["x"], imports: false },
    ]);
    await books.analyze("python", ["y = x", "z = y"]);
    expect(spy.mock.calls.map((c) => c[1])).toEqual([["x = 1", "y = x"], ["z = y"]]);
  });

  test("forget silently deletes names from a live Python session without adding a cell run", async () => {
    const { books, backend } = await notebookSetup();
    const id = books.run("s.notebook", "python", "x = 1", 0);
    await vi.waitFor(() => expect(books.get("s.notebook").cells[id].status).toBe("ok"));
    books.forget("s.notebook", "python", ["x", "y"]);
    books.forget("s.notebook", "julia", ["x"]);
    books.forget("s.notebook", "typescript", ["x"]);
    await vi.waitFor(() => expect(backend.forgotten).toEqual([{ note: "s.notebook", language: "python", names: ["x", "y"] }]));
    expect(backend.cellsRun).toEqual(["x = 1"]);
  });

  test("a crashed kernel clears tracked defined symbols along with epoch", async () => {
    const { books } = await notebookSetup();
    const book = books.get("s.notebook");
    book.defined.set("python", new Set(["x"]));
    const id = books.run("s.notebook", "python", "crash", 0);
    await vi.waitFor(() => expect(book.cells[id].status).toBe("died"));
    expect(book.epoch).toBeGreaterThan(0);
    expect(book.defined.size).toBe(0);
  });

  test("a notebook's outputs are saved, and shown again when it next opens", async () => {
    vi.useFakeTimers();
    try {
      const { books, backend } = await notebookSetup();
      const id = books.run("s.notebook", "python", "print(5)", 7);
      await vi.waitFor(() => expect(books.get("s.notebook").cells[id].status).toBe("ok"));
      await vi.advanceTimersByTimeAsync(1100);
      const saved = JSON.parse(backend.outputs.get("s.notebook")!);
      expect(saved.cells).toEqual([expect.objectContaining({ code: "print(5)", status: "ok", at: 7, outputs: [{ type: "stream", stderr: false, text: "5\n" }] })]);
      // Notes' outputs aren't kept.
      books.run("a.md", "python", "print(1)", 0);
      await vi.advanceTimersByTimeAsync(1100);
      expect(backend.outputs.has("a.md")).toBe(false);

      const later = new Notebooks(backend);
      await later.load();
      const book = later.get("s.notebook");
      await vi.waitFor(() => expect(Object.values(book.cells)).toHaveLength(1));
      const cell = Object.values(book.cells)[0];
      expect([cell.code, cell.status, cell.restored, cell.epoch]).toEqual(["print(5)", "ok", true, -1]);
      expect(cell.stream(0).tail).toEqual([]);
      expect(book.anchors.get(cell.id)).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a notebook's kernels outlive its last tab for a while; a note's don't", async () => {
    vi.useFakeTimers();
    try {
      const { books, backend } = await notebookSetup();
      books.run("s.notebook", "python", "x = 1", 0);
      books.run("a.md", "python", "x = 1", 0);
      books.release(new Set());
      expect(backend.sessionsClosed).toEqual(["a.md"]);
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS - 1000);
      // Opened again in time: it stays.
      books.get("s.notebook");
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      expect(backend.sessionsClosed).toEqual(["a.md"]);
      books.release(new Set());
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      expect(backend.sessionsClosed).toEqual(["a.md", "s.notebook"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an install isn't the cell's output", async () => {
    const { backend, books } = await setup();
    const book = books.get("n.notebook");
    const id = books.run("n.notebook", "python", "import numpy\nx = 1", 0);
    await vi.waitFor(() => expect(book.cells[id].status).toBe("ok"));
    expect(book.cells[id].outputs).toEqual([]);
    expect(backend.installed.has("n.notebook\nnumpy")).toBe(true);
  });

  test("a run batch counts the cells run since the notebook was last idle", async () => {
    const { books } = await setup();
    const book = books.get("a.md");
    const a = books.run("a.md", "python", "x = 1", 0);
    const b = books.run("a.md", "python", "y = 2", 10);
    expect(book.batch).toEqual([a, b]);
    await vi.waitFor(() => expect(book.cells[b].status).toBe("ok"));
    const c = books.run("a.md", "python", "z = 3", 20);
    expect(book.batch).toEqual([c]);
  });

  test("a shown notebook warms its kernel, and a restart warms it again", async () => {
    const { backend: mock, books } = await setup();
    books.show("n.notebook", {}, ["python"]);
    expect(mock.warmed.length).toBe(1);
    // A restart starts the kernel again at once, as Jupyter's does.
    await books.restart("n.notebook");
    expect(mock.warmed.length).toBe(2);
    // Not when the notebook's language is changing.
    await books.restart("n.notebook", { warm: false });
    expect(mock.warmed.length).toBe(2);
  });
});

test("incremental saves omit unchanged cells, remove cleared ones and restore in order", async () => {
  const { books, backend } = await setup();
  const save = vi.spyOn(backend, "saveOutputs");
  const path = "n.notebook";
  const first = books.run(path, "python", "print(1)", 0);
  const second = books.run(path, "python", "print(2)", 32);
  await vi.waitFor(() => expect(books.get(path).cells[second].status).toBe("ok"));
  await books.flush();
  expect(JSON.parse(save.mock.calls[0][1]).cells).toHaveLength(2);
  books.reformatted(path, first, "print(1)", "print( 1 )");
  await books.flush();
  const patch = JSON.parse(save.mock.calls[1][1]);
  expect(patch.base).toBeTruthy();
  expect(patch.cells).toEqual([[first, expect.objectContaining({ code: "print( 1 )" })]]);
  expect(JSON.parse(backend.outputs.get(path)!).cells.map((c: { code: string }) => c.code)).toEqual(["print( 1 )", "print(2)"]);
  books.clear(path, first);
  await books.flush();
  expect(JSON.parse(save.mock.calls[2][1])).toMatchObject({ remove: [first], cells: [] });
  const reopened = new Notebooks(backend);
  await reopened.ensureRestored(path);
  expect(await reopened.outputsOf(path)).toEqual([expect.objectContaining({ code: "print(2)", at: 32 })]);
  books.clear(path);
  await books.flush();
  expect(backend.outputs.has(path)).toBe(false);
});

test("flush waits for queued saves and recovers from an expired revision", async () => {
  const { books, backend } = await setup();
  const path = "n.notebook";
  const id = books.run(path, "python", "print(1)", 0);
  await vi.waitFor(() => expect(books.get(path).cells[id].status).toBe("ok"));
  const commit = backend.saveOutputs.bind(backend);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const save = vi.spyOn(backend, "saveOutputs").mockImplementationOnce(async (name, json) => {
    await gate;
    return commit(name, json);
  }).mockResolvedValueOnce(null);
  const first = books.flush();
  books.reformatted(path, id, "print(1)", "print( 1 )");
  const second = books.flush();
  expect(save).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, second]);
  expect(save).toHaveBeenCalledTimes(3);
  expect(JSON.parse(save.mock.calls[2][1]).base).toBeNull();
  expect(JSON.parse(backend.outputs.get(path)!).cells[0].code).toBe("print( 1 )");
  books.renamed(path, "new.notebook");
  await books.flush();
  expect(JSON.parse(save.mock.calls[3][1]).base).toBeNull();
  expect(backend.outputs.get("new.notebook")).toBe(backend.outputs.get(path));
});

test("runBatch resolves Rust cells in one IPC and falls back to runCell for null entries", async () => {
  const { books, backend } = await setup();
  const path = "n.notebook";
  const runRustBatch = vi.fn(async () => [
    {
      outputs: [
        { type: "started" as const, kernel: "Rust" },
        { type: "stream" as const, stderr: false, text: "one\n" },
      ],
      exit: { count: 1, millis: 2, status: "ok" as const },
    },
    null,
    {
      outputs: [
        { type: "started" as const, kernel: "Rust" },
        { type: "error" as const, name: "Error", message: "bad", traceback: [] },
      ],
      exit: { count: 2, millis: 3, status: "error" as const },
    },
  ]);
  Object.assign(backend, { runRustBatch });
  const runCell = vi.spyOn(backend, "runCell");
  const ids = books.runBatch(path, "rust", [
    { language: "rust", code: "fn main() { println!(\"one\"); }", at: 0 },
    { language: "rust", code: "1 + 2", at: 40 },
    { language: "rust", code: "fn main() { let x: i32 = \"bad\"; }", at: 60 },
  ]);
  const book = books.get(path);
  await vi.waitFor(() => expect(ids.every((id) => book.cells[id].status !== "running" && book.cells[id].status !== "queued")).toBe(true));
  expect(runRustBatch).toHaveBeenCalledTimes(1);
  expect(runCell).toHaveBeenCalledTimes(1);
  expect(runCell.mock.calls[0][2]).toBe("1 + 2");
  expect(book.cells[ids[0]].status).toBe("ok");
  expect(book.cells[ids[0]].outputs).toEqual([{ type: "stream", stderr: false, text: "one\n" }]);
  expect(book.cells[ids[1]].status).toBe("ok");
  expect(book.cells[ids[2]].status).toBe("error");
});

test("stopAll cancels an in-flight runBatch with one stopCell IPC", async () => {
  const { books, backend } = await setup();
  const path = "n.notebook";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runRustBatch = vi.fn(async () => {
    await gate;
    return [
      { outputs: [], exit: { count: 1, millis: 1, status: "ok" as const } },
      { outputs: [], exit: { count: 2, millis: 1, status: "ok" as const } },
    ];
  });
  Object.assign(backend, { runRustBatch });
  const stopCell = vi.spyOn(backend, "stopCell");
  const ids = books.runBatch(path, "rust", [
    { language: "rust", code: "fn main() {}", at: 0 },
    { language: "rust", code: "fn main() { println!(\"2\"); }", at: 20 },
  ]);
  const book = books.get(path);
  await vi.waitFor(() => expect(book.cells[ids[0]].status).toBe("running"));
  books.stopAll(path);
  expect(stopCell).toHaveBeenCalledTimes(1);
  expect(book.cells[ids[1]].status).toBe("stopped");
  release();
  await Promise.resolve();
  await Promise.resolve();
  expect(book.cells[ids[1]].status).toBe("stopped");
});

test("restored outputs stay separated when identical code exists in different languages", async () => {
  const path = "mix.notebook";
  const saved = [
    { code: "x = 1", language: "python", status: "ok", count: 1, millis: 1, outputs: [{ type: "value", text: "py" }], error: null, at: 0 },
    { code: "x = 1", language: "julia", status: "ok", count: 2, millis: 1, outputs: [{ type: "value", text: "jl" }], error: null, at: 40 },
  ];
  const backend = new MockBackend({ [path]: "```python\nx = 1\n```\n\n```julia\nx = 1\n```\n" });
  backend.outputs.set(path, JSON.stringify({ version: 1, cells: saved }));
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const book = books.get(path);
  await vi.waitFor(() => expect(Object.values(book.cells)).toHaveLength(2));
  const byLang = new Map(Object.values(book.cells).map((c) => [c.language, c.outputs]));
  expect(byLang.get("python")).toEqual([{ type: "value", text: "py" }]);
  expect(byLang.get("julia")).toEqual([{ type: "value", text: "jl" }]);
});

test("a queued cell stamps the current epoch when it begins running", async () => {
  const { books, backend } = await setup();
  const path = "n.notebook";
  const book = books.get(path);
  let finishFirst!: () => void;
  const realRun = backend.runCell.bind(backend);
  const spy = vi.spyOn(backend, "runCell").mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { finishFirst = resolve; });
    return { count: 1, millis: 1, status: "ok" as const };
  }).mockImplementation(realRun);
  book.epoch = 1;
  const first = books.run(path, "python", "x = 1", 0);
  const second = books.run(path, "python", "y = 2", 10);
  await vi.waitFor(() => expect(book.cells[first].status).toBe("running"));
  expect(book.cells[second].status).toBe("queued");
  book.epoch = 2;
  finishFirst();
  await vi.waitFor(() => expect(book.cells[second].status).toBe("ok"));
  expect(book.cells[second].epoch).toBe(2);
  spy.mockRestore();
});
