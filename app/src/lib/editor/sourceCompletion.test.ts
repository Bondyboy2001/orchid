import { closeCompletion, completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Backend } from "../ipc/backend";
import { cellDocs, cellNames, fromSnippet, resetLanguageServers, warmCellServer } from "./languageServer";
import { openParen, splitTop } from "./signatureLine";
import { sourceCompletion } from "./sourceCompletion";
import { stubLayout } from "./testing";

stubLayout();

const views: EditorView[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

interface Item {
  label: string;
  detail?: string;
  kind?: number;
  additionalTextEdits?: unknown[];
  labelDetails?: { detail?: string };
  sortText?: string;
  filterText?: string;
  textEdit?: { newText: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
  insertText?: string;
  insertTextFormat?: number;
  data?: unknown;
  tags?: number[];
  deprecated?: boolean;
}

/** A backend whose language server (one per test: its root is new) answers
 *  every completion with `items`, and resolves `import` items with an
 *  import at the top. `sent` is what the editor sent it. */
function serverBackend(items: Item[], root: string, delay: (method?: string) => number = () => -1) {
  const sent: { method?: string; params?: unknown }[] = [];
  const stopped: number[] = [];
  let reply: (message: string) => void = () => {};
  const backend = {
    lspServer: async (path: string) => ({ server: "python", root, file: `${root}/${path}`, languageId: "python", key: root, settings: null }),
    lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    },
    lspStop: async (id: number) => {
      stopped.push(id);
    },
    lspSend: async (_id: number, message: string) => {
      const m = JSON.parse(message) as { id?: number; method?: string; params?: { label?: string } };
      // Each IPC call may run on its own thread: some take longer than others.
      const wait = delay(m.method);
      if (wait >= 0) await new Promise((r) => setTimeout(r, wait));
      sent.push(m);
      const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 1, completionProvider: { triggerCharacters: ["."], resolveProvider: true }, signatureHelpProvider: { triggerCharacters: ["("] } } });
      else if (m.method === "textDocument/signatureHelp") answer(signatureReply);
      else if (m.method === "textDocument/completion") answer({ isIncomplete: false, items });
      else if (m.method === "completionItem/resolve")
        answer({ ...m.params, additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import os\n" }] });
    },
  } as unknown as Backend;
  return { backend, sent, stopped };
}

let roots = 0;
/** What the fake server answers a signature help with (ty's, for `dict.get`). */
const signatureReply = {
  activeSignature: 0,
  signatures: [{ label: "(key: object, default: None = None, /) -> int | None", parameters: [{ label: [1, 12] }, { label: [14, 34] }] }],
};

/** An editor on `doc` (`|` the caret) whose server answers with `items`,
 *  once the server is attached. */
async function editor(doc: string, items: Item[], path = "a.py", delay?: (method?: string) => number) {
  const { backend, sent, stopped } = serverBackend(items, `/vault${++roots}`, delay);
  const cursor = doc.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({ doc: doc.replace("|", ""), selection: { anchor: cursor }, extensions: sourceCompletion(() => path, { backend, enabled: () => true }) }),
    parent: document.body,
  });
  views.push(view);
  const server = await import("./languageServer");
  // R has none.
  if (!path.endsWith(".R")) await vi.waitUntil(() => server.attached(view), { interval: 3 });
  return { view, sent, stopped };
}

async function listAt(view: EditorView) {
  startCompletion(view);
  await vi.advanceTimersByTimeAsync(100);
  expect(currentCompletions(view.state).length).toBeGreaterThan(0);
  return currentCompletions(view.state).map((c) => c.displayLabel ?? c.label);
}

/** Tab, as typed: the highlighted name is taken (CodeMirror's delay waited out). */
async function tab(view: EditorView) {
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(100);
}

describe("source file completion", () => {
  test("lists the server's names matching what's typed, contiguously, in its order", async () => {
    const items = [
      { label: "property", sortText: "b" },
      { label: "print", sortText: "a" },
      { label: "sprint", sortText: "c" },
      { label: "pretty_print", sortText: "d" },
      { label: "_private", sortText: "e" },
      { label: "parse_raw", sortText: "f" },
    ];
    const { view } = await editor("pr|", items);
    // `parse_raw` holds p…r, not "pr"; `_private` waits for a `_`.
    expect(await listAt(view)).toEqual(["print", "property", "pretty_print"]);
  });

  test("a name inside another counts where one of its words starts", async () => {
    const { view } = await editor("frame|", [{ label: "data_frame" }, { label: "framed" }, { label: "reframe" }]);
    expect(await listAt(view)).toEqual(["framed", "data_frame"]);
  });

  test("taking a name adds its import, as the server resolves it", async () => {
    const { view, sent } = await editor("x = pa|", [{ label: "path", data: 1 }]);
    await listAt(view);
    await tab(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("import os\nx = path"));
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(sent.some((m) => m.method === "completionItem/resolve")).toBe(true);
  });

  test("the server gets messages in the order sent, however long each takes to pass", async () => {
    // An edit slower to pass than the completion asked after it.
    const { view, sent } = await editor("p|", [{ label: "print" }], "a.py", (m) => (m === "textDocument/didChange" ? 30 : 0));
    view.dispatch({ changes: { from: 1, insert: "r" }, selection: { anchor: 2 } });
    expect(await listAt(view)).toEqual(["print"]);
    const methods = sent.map((m) => m.method);
    const sequence = ["initialized", "textDocument/didOpen", "textDocument/didChange", "textDocument/completion"];
    expect(methods.filter((method) => method && sequence.includes(method))).toEqual(sequence);
  });

  test("the file is opened with the server, under its absolute path", async () => {
    const { sent } = await editor("|", [], "src/my file.py");
    await vi.waitFor(() => expect(sent.some((m) => m.method === "textDocument/didOpen")).toBe(true));
    const open = sent.find((m) => m.method === "textDocument/didOpen")?.params as { textDocument: { uri: string; languageId: string } };
    expect(open.textDocument.uri).toMatch(/^file:\/\/\/vault\d+\/src\/my%20file\.py$/);
    expect(open.textDocument.languageId).toBe("python");
  });
});

describe("the list, as Lapce draws it", () => {
  const rows = (view: EditorView) =>
    [...view.dom.querySelectorAll(".cm-tooltip-autocomplete li")].map((li) => ({
      icon: li.querySelector(".cm-kindIcon") !== null,
      matched: [...li.querySelectorAll(".cm-completionMatchedText")].map((m) => m.textContent).join(""),
      text: li.textContent,
    }));

  test("each name has its kind's icon and the letters typed picked out", async () => {
    const { view } = await editor("frame|", [
      { label: "framed", kind: 3 },
      { label: "data_frame", kind: 6 },
      { label: "frameworks" },
    ]);
    await listAt(view);
    await vi.waitFor(() => expect(rows(view).length).toBe(3));
    expect(rows(view)).toEqual([
      { icon: true, matched: "frame", text: "framed" },
      { icon: false, matched: "frame", text: "frameworks" },
      { icon: true, matched: "frame", text: "data_frame" },
    ]);
  });
});

describe("functions", () => {
  test.each(["py", "rs", "ts", "lean"])("preserves bare edits, variables and call snippets in .%s", async (ext) => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } };
    const { view } = await editor("wo|", [
      { label: "worker", kind: 3, textEdit: { range, newText: "worker" } },
      { label: "word", kind: 6 },
      { label: "work", kind: 2, insertTextFormat: 2, insertText: "work($0)" },
    ], `main.${ext}`);
    await listAt(view);
    const options = currentCompletions(view.state);
    expect(options).toHaveLength(3);
    for (const option of options) {
      if (typeof option.apply !== "function") throw Error("Missing server completion");
      option.apply(view, option, 0, view.state.doc.length);
      const call = option.label === "work" && ext !== "lean";
      expect(view.state.doc.toString()).toBe(option.label + (call ? "()" : ""));
      expect(view.state.selection.main.head).toBe(option.label.length + Number(call));
    }
  });

  test.each([
    ["main.rs", "#[allow(unused_v|)]", "unused_variables", undefined],
    ["main.rs", "#![deny(\n  unused_v|,\n)]", "unused_variables", "unused_variables($0)"],
    ["main.rs", "wor| (1);", "worker", "worker($0);"],
    ["main.ts", "items.map(form|)", "format", "format"],
    ["main.go", "handler := serv|", "serve", "serve"],
    ["main.py", "callback = form|", "format", "format"],
  ] as const)("keeps names bare in %s at %s", async (path, doc, label, insertText) => {
    const { view } = await editor(doc, [{ label, kind: 3, insertText, insertTextFormat: 2 }], path);
    await listAt(view);
    await tab(view);
    expect(view.state.doc.toString()).toBe(doc.replace(/\w+\|/, label));
  });

  test("a call snippet still works after a closed attribute", async () => {
    const { view } = await editor("#[allow(unused_variables)]\nfn main() { wor| }", [{ label: "work", kind: 3, insertText: "work($0)", insertTextFormat: 2 }], "main.rs");
    await listAt(view);
    await tab(view);
    expect(view.state.doc.toString()).toContain("work()");
  });

  test("come with their brackets: the caret inside if they take arguments, else after", async () => {
    const items = [
      { label: "items", kind: 2, detail: "bound method dict[str, int].items() -> dict_items[str, int]" },
      { label: "get", kind: 2, detail: "Overload[(key: object, default: None = None, /) -> int | None]" },
    ];
    const a = await editor("d = {}\nd.ite|", items);
    await listAt(a.view);
    await tab(a.view);
    expect(a.view.state.doc.toString()).toBe("d = {}\nd.items()");
    expect(a.view.state.selection.main.head).toBe(a.view.state.doc.length);
    const b = await editor("d = {}\nd.ge|", items);
    await listAt(b.view);
    await tab(b.view);
    expect(b.view.state.doc.toString()).toBe("d = {}\nd.get()");
    expect(b.view.state.selection.main.head).toBe(b.view.state.doc.length - 1);
  });

  test("Python classes come with their brackets, even once typed in full", async () => {
    const items = [{ label: "Die", kind: 7, detail: "class Die" }];
    const { view } = await editor("die1 = Die|", items, "a.py");
    expect(await listAt(view)).toEqual(["Die"]);
    await tab(view);
    expect(view.state.doc.toString()).toBe("die1 = Die()");
    expect(view.state.selection.main.head).toBe("die1 = Die(".length);
  });

  test("Python classes omit brackets in except, type annotations, generic bases, and isinstance/issubclass", async () => {
    const items = [{ label: "ZeroDivisionError", kind: 7, detail: "class ZeroDivisionError" }];
    const noParens = [
      "except ZeroDivisionEr|",
      "except (ValueError, ZeroDivisionEr|",
      "except* ZeroDivisionEr|",
      "isinstance(e, ZeroDivisionEr|",
      "isinstance(e, (ValueError, ZeroDivisionEr|",
      "def f(x: ZeroDivisionEr|",
      "def f() -> ZeroDivisionEr|",
      "class Sub[T](ZeroDivisionEr|",
    ];
    for (const src of noParens) {
      const { view } = await editor(src, items, "a.py");
      await listAt(view);
      await tab(view);
      expect(view.state.doc.toString()).toBe(src.replace("ZeroDivisionEr|", "ZeroDivisionError"));
    }
    const withParens = [
      "raise ZeroDivisionEr|",
      "except ValueError: ZeroDivisionEr|",
      "def f(x: int = ZeroDivisionEr|",
      "isinstance(ZeroDivisionEr|",
    ];
    for (const src of withParens) {
      const { view } = await editor(src, items, "a.py");
      await listAt(view);
      await tab(view);
      expect(view.state.doc.toString()).toBe(src.replace("ZeroDivisionEr|", "ZeroDivisionError()"));
    }
  });

  test("but not when imported, or with a ( there already (even for snippets)", async () => {
    const items = [{ label: "path", kind: 3, detail: "def path(x) -> str" }];
    const a = await editor("from os import pa|", items);
    await listAt(a.view);
    await tab(a.view);
    expect(a.view.state.doc.toString()).toBe("from os import path");
    const b = await editor("pa|(1)", items);
    await listAt(b.view);
    await tab(b.view);
    expect(b.view.state.doc.toString()).toBe("path(1)");
    const c = await editor("pri|(1)", [{ label: "print", kind: 3, insertText: "print($0)", insertTextFormat: 2 }]);
    await listAt(c.view);
    await tab(c.view);
    expect(c.view.state.doc.toString()).toBe("print(1)");
  });

  test("Enter closes a plain LSP completion typed in full instead of taking it", async () => {
    const { view } = await editor("data|", [{ label: "data", kind: 6 }, { label: "data_clean", kind: 6 }]);
    expect(await listAt(view)).toEqual(["data", "data_clean"]);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(currentCompletions(view.state)).toEqual([]);
    expect(view.state.doc.toString()).not.toContain("data_clean");
  });

  test("and not in Lean, where functions apply by juxtaposition or typed in full", async () => {
    const { view } = await editor("Nat.ad|", [{ label: "add", kind: 3, detail: "Nat → Nat → Nat" }], "Main.lean");
    await listAt(view);
    await tab(view);
    expect(view.state.doc.toString()).toBe("Nat.add");
    expect(view.state.selection.main.head).toBe("Nat.add".length);

    const full = await editor("Nat.add|", [{ label: "add", kind: 3, detail: "Nat → Nat → Nat" }], "Main.lean");
    startCompletion(full.view);
    await vi.waitUntil(() => completionStatus(full.view.state) === null);
    expect(currentCompletions(full.view.state)).toEqual([]);
    closeCompletion(full.view);
  });

  test("show what they take above the call, the parameter being written picked out", async () => {
    const { view } = await editor("d = {}\nd.get(|)", []);
    const line = () => view.dom.querySelector(".cm-signature");
    // The caret moved into the call: the line is asked for.
    view.dispatch({ selection: { anchor: view.state.doc.length - 1 } });
    await vi.waitFor(() => expect(line()?.textContent).toBe("get(key: object, default: None = None)"));
    expect(line()?.querySelector(".cm-signature-active")?.textContent).toBe("key: object");
    view.dispatch({ changes: { from: view.state.doc.length - 1, insert: "'a', " }, selection: { anchor: view.state.doc.length + 4 } });
    await vi.waitFor(() => expect(line()?.querySelector(".cm-signature-active")?.textContent).toBe("default: None = None"));
    // Out of the brackets, it goes.
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await vi.waitFor(() => expect(line()).toBe(null));
  });
});

describe("in a Python file, where only a few names fit", () => {
  test("the list opens with nothing typed, from the file or, for modules, the server", async () => {
    const at = async (doc: string) => listAt((await editor(doc, [{ label: "math", kind: 9 }])).view);
    expect((await at("class Bad(Exception): pass\nraise |")).slice(0, 2)).toEqual(["Bad", "ValueError"]);
    expect(await at("import |")).toEqual(["math"]);
    expect(await at("from math |")).toEqual(["import"]);
  });
});

test("in a Julia file, the list opens with nothing typed where few names fit", async () => {
  const at = async (doc: string) => listAt((await editor(doc, [], "a.jl")).view);
  expect((await at("struct Dog end\nx::|")).slice(0, 2)).toEqual(["Dog", "Int"]);
  expect(await at("f(a; up=true) = a\nf(1; |)")).toEqual(["up="]);
});

test("in an R file, the list opens with nothing typed where few names fit, and narrows as they're typed", async () => {
  const at = async (doc: string) => listAt((await editor(doc, [], "a.R")).view);
  expect(await at("mean(x, |)")).toEqual(["trim=", "na.rm="]);
  expect(await at("mean(x, na.r|)")).toEqual(["na.rm="]);
  expect(await at("library(dply|)")).toEqual(["dplyr"]);
  expect(await at("area <- function(r, exact = TRUE) r\narea(1, |)")).toEqual(["exact="]);
});

describe("a Python file's call", () => {
  // The fake server says every call takes `(key: object, default: None = None)`.
  const items = [{ label: "zebra", kind: 6 }];
  const type = async (doc: string, insert: string) => {
    const { view, sent } = await editor(doc, items);
    const { head } = view.state.selection.main;
    view.dispatch({ changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent: "input.type" });
    return { view, sent };
  };
  const listed = async (view: EditorView) => {
    await vi.waitUntil(() => completionStatus(view.state) === "active", { interval: 3 });
    return currentCompletions(view.state).map((o) => o.label);
  };

  test("lists the keywords left once its needed arguments are given, their values after the `=`", async () => {
    const { view } = await type("d.get('a',|)", " ");
    expect(await listed(view)).toEqual(["default="]);
  });

  test("leaves the list after a `.` as it was, in a call too", async () => {
    for (const doc of ["d|", "print(d|)"]) expect(await listed((await type(doc, ".")).view)).toEqual(["zebra"]);
  });

  test("opens nothing before them, straight after a comma, in a string, or outside a call", async () => {
    for (const [doc, insert] of [["d.get|", "("], ["d.get('a'|)", ","], ["d.get('a|')", ", "], ["x = (1,|)", " "], ["def f(a,|)", " "]] as const) {
      const { view } = await type(doc, insert);
      await vi.advanceTimersByTimeAsync(300);
      expect(completionStatus(view.state), doc).toBeNull();
    }
  });
});

describe("in a Rust file, where only a few names fit", () => {
  test("the list opens with nothing typed", async () => {
    const { view } = await editor("#[derive(Debug, |)]", [{ label: "Clone, Copy", filterText: "Copy, Clone", kind: 3 }, { label: "std::", kind: 9 }], "a.rs");
    expect(await listAt(view)).toEqual(["Clone", "Copy", "PartialEq", "Eq", "Hash", "Default", "PartialOrd", "Ord"]);
  });

  test("a taken attribute's brackets are left empty, and list what goes in them", async () => {
    const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } };
    const { view } = await editor("#[|]", [{ label: "derive(…)", filterText: "derive", kind: 3, insertTextFormat: 2, textEdit: { range, newText: "derive(${0:Debug})" } }, { label: "std::", kind: 9 }], "a.rs");
    expect(await listAt(view)).toEqual(["derive(…)"]);
    await tab(view);
    expect(view.state.doc.toString()).toBe("#[derive()]");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.label)).toContain("Debug"));
  });
});

describe("code blocks' server", () => {
  test("has the note's blocks as one file, opened once and then changed", async () => {
    const { backend, sent } = serverBackend(
      [
        { label: "sqrt", kind: 3 },
        { label: "pi", kind: 21 },
        { label: "callback(x)", kind: 3, insertText: "callback" },
        { label: "worker(…)", filterText: "worker", kind: 3, insertTextFormat: 2, insertText: "worker($0);" },
        { label: "floor", insertText: "floor($1)", insertTextFormat: 2 },
        { label: "Path", additionalTextEdits: [{}] },
        { label: "IndexMut", labelDetails: { detail: "(use std::ops::IndexMut)" } },
      ],
      `/vault${++roots}`,
    );
    const names = await vi.waitUntil(() => cellNames(backend, "a.md", "python", "import math\nmath.\n", 17), { interval: 5 });
    // Names that need an import of their own are left out.
    expect(names?.names).toEqual(["callback", "floor", "pi", "sqrt", "worker"]);
    expect([...names!.calls]).toEqual([["floor", true], ["sqrt", true], ["worker", true]]);
    await cellNames(backend, "a.md", "python", "import math\nmath.f\n", 18);
    const files = sent.filter((m) => m.method?.startsWith("textDocument/did"));
    expect(files.map((m) => m.method)).toEqual(["textDocument/didOpen", "textDocument/didChange"]);
    expect((files[1]!.params as { contentChanges: { text: string }[] }).contentChanges[0]!.text).toBe("import math\nmath.f\n");
    const asked = sent.filter((m) => m.method === "textDocument/completion").pop()!.params as { position: unknown };
    expect(asked.position).toEqual({ line: 1, character: 6 });
  });

  test("leaves out deprecated names, shorthands and aliases, puts what's rarely meant last, and says which are operators' or need an import", async () => {
    const { backend } = serverBackend(
      [
        { label: "len", kind: 2 },
        { label: "trim_left", kind: 2, tags: [1] },
        { label: "old", kind: 2, deprecated: true },
        { label: "letm", kind: 14, insertText: "let mut ", insertTextFormat: 2 },
        { label: "le", kind: 2, labelDetails: { detail: "(as PartialOrd)" } },
        { label: "clamp", kind: 2, labelDetails: { detail: "(as Ord)" } },
        // rust-analyzer's search aliases, run on after the name.
        { label: "fold(…)", filterText: "foldinjectfoldl", kind: 2, insertText: "fold($0)", insertTextFormat: 2 },
        { label: "Vec", filterText: "Veclistvector", kind: 22 },
        { label: "HashMap", kind: 22, labelDetails: { detail: "(use std::collections::HashMap)" } },
        { label: "hash", kind: 9, labelDetails: { detail: "(use std::hash)" } },
      ],
      `/vault${++roots}`,
    );
    const names = await vi.waitUntil(() => cellNames(backend, "b.md", "rust", "x.\n", 2), { interval: 5 });
    expect(names?.names).toEqual(["Vec", "fold", "len", "clamp", "le"]);
    expect([...names!.minor!]).toEqual(["le"]);
    expect([...names!.imports!]).toEqual([["HashMap", "std::collections::HashMap"]]);
  });

  test("reads Rust blocks as a main's body", async () => {
    const root = `/vault${++roots}`;
    const { backend, sent } = serverBackend([{ label: "iter" }], root);
    const rust = { ...backend, lspServer: async () => ({ server: "rust", root, file: `${root}/.a.md.rs`, languageId: "rust", key: `rust\n${root}/.a.md.rs`, settings: null }) } as unknown as typeof backend;
    await vi.waitUntil(() => cellNames(rust, "a.md", "rust", "let v = vec![1];\nv.\n", 19), { interval: 5 });
    const open = sent.find((m) => m.method === "textDocument/didOpen")!.params as { textDocument: { text: string } };
    expect(open.textDocument.text).toBe("fn main() {\nlet v = vec![1];\nv.\n}\n");
    const asked = sent.filter((m) => m.method === "textDocument/completion").pop()!.params as { position: unknown };
    expect(asked.position).toEqual({ line: 2, character: 2 });
  });
});

describe("snippets", () => {
  test("lose their tab stops, the caret at the first", () => {
    expect(fromSnippet("print($0)")).toEqual({ text: "print()", caret: 6 });
    expect(fromSnippet("f(${1:a}, ${2:b})$0")).toEqual({ text: "f(a, b)", caret: 2 });
    expect(fromSnippet("for ${1|i,j|} in $0")).toEqual({ text: "for i in ", caret: 4 });
    expect(fromSnippet("plain")).toEqual({ text: "plain", caret: 5 });
    expect(fromSnippet("cost \\$5$0")).toEqual({ text: "cost $5", caret: 7 });
  });
});

describe("LSP lifecycle and signature parsing", () => {
  test("resetLanguageServers stops running backend LSP processes", async () => {
    const { stopped } = await editor("x|", []);
    resetLanguageServers();
    expect(stopped.length).toBeGreaterThan(0);
  });

  test("completion inserts immediately and maps async resolve edits across user typing", async () => {
    const { view } = await editor("x = pa|", [{ label: "path", data: 1 }], "a.py", (m) => (m === "completionItem/resolve" ? 60 : 0));
    await listAt(view);
    await tab(view);
    // Inserted immediately before resolve finishes.
    expect(view.state.doc.toString()).toBe("x = path");
    // User keeps typing while resolve is in flight.
    view.dispatch({ changes: { from: view.state.doc.length, insert: ".sep" } });
    expect(view.state.doc.toString()).toBe("x = path.sep");
    // Async resolve applies the import at line 0 without losing user edits.
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("import os\nx = path.sep"));
  });

  test("splitTop skips commas inside string literals and openParen ignores Rust lifetimes", () => {
    expect(splitTop('"a, b", c')).toEqual(['"a, b"', " c"]);
    expect(splitTop("'x, y', (1, 2), z")).toEqual(["'x, y'", " (1, 2)", " z"]);
    const rust = "foo(bar::<'a>(), ";
    expect(openParen(rust, rust.length)).toBe(3);
  });

  test("a Rust note's server is asked a question as the note opens, until it answers or a real one comes", async () => {
    const root = `/vault${++roots}`;
    const hovers: string[] = [];
    let text = "";
    let reply: (message: string) => void = () => {};
    const backend = {
      lspServer: async () => ({ server: "rust", root, file: `${root}/.a.md.rs`, languageId: "rust", key: root, settings: null }),
      lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
        reply = onMessage;
        onMessage("");
        return new Promise(() => {});
      },
      lspStop: async () => {},
      lspSend: async (_id: number, message: string) => {
        const m = JSON.parse(message);
        const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
        if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 1, hoverProvider: true } });
        else if (m.method === "textDocument/didOpen") text = m.params.textDocument.text;
        else if (m.method === "textDocument/didChange") text = m.params.contentChanges[0].text;
        else if (m.method === "textDocument/hover") {
          hovers.push(text);
          answer(hovers.length < 3 ? null : { contents: { kind: "plaintext", value: "docs" } });
        }
      },
    } as unknown as Backend;
    const release = await warmCellServer(backend, "a.md", "rust");
    const prime = "fn main() {\nString::new();\n}\n";
    await vi.waitFor(() => expect(hovers).toEqual([prime]));
    await vi.advanceTimersByTimeAsync(500);
    expect(hovers).toEqual([prime, prime]);
    expect(await cellDocs(backend, "a.md", "rust", "x;\n", 0, null)).toBe("````\ndocs\n````");
    await vi.advanceTimersByTimeAsync(2000);
    expect(hovers).toEqual([prime, prime, "fn main() {\nx;\n}\n"]);
    release();
  });
});
