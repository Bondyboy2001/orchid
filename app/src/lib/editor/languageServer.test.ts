import { LSPPlugin } from "@codemirror/lsp-client";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Backend, LspExit } from "../ipc";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { cellNames, formatPlainGoal, leanNameEnds, resetLanguageServers, restLean } from "./languageServer";
import { editorExtensions, loadNotebookBundle, preloadLanguages } from "./setup";
import { sourceExtensions } from "./sourceSetup";
import { parsed, stubLayout } from "./testing";

stubLayout();

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  resetLanguageServers();
});

let roots = 0;

/** A fake `ty`: answers `textDocument/diagnostic` with `diags`, whatever the doc. */
function serverBackend(diags: unknown[]) {
  let reply: (message: string) => void = () => {};
  const root = `/vault${++roots}`;
  const backend = {
    lspServer: async (path: string) => ({ server: "python", root, file: `${root}/${path}`, languageId: "python", key: root, settings: null }),
    lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    },
    lspStop: async () => {},
    lspSend: async (_id: number, message: string) => {
      const m = JSON.parse(message) as { id?: number; method?: string };
      const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 1, diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } } });
      else if (m.method === "textDocument/diagnostic") answer({ kind: "full", items: diags });
    },
  } as unknown as Backend;
  return backend;
}

function press(v: EditorView, key: string) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  v.contentDOM.dispatchEvent(e);
  return e.defaultPrevented;
}

test("a point diagnostic at the very end of the file doesn't wedge editing", async () => {
  const doc = "import sys\n\nimport pygame\n\nclass";
  await preloadLanguages(doc, "alien_invasion.py", true);
  const diagnostics = [
    { range: { start: { line: 2, character: 7 }, end: { line: 2, character: 13 } }, severity: 1, message: "unresolved import `pygame`" },
    // An expected-token error at EOF: a zero-width range at the doc's end.
    { range: { start: { line: 4, character: 5 }, end: { line: 4, character: 5 } }, severity: 1, message: "expected a name after `class`" },
  ];
  const backend = serverBackend(diagnostics);
  const v = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: sourceExtensions(() => "alien_invasion.py", { backend, enabled: () => true, files: () => [] }),
    }),
    parent: document.body,
  });
  views.push(v);
  // Diagnostics pulled and drawn (the EOF one, clamped, draws nothing).
  await vi.waitFor(() => expect(v.contentDOM.querySelector(".cm-lsp-diag-error")?.textContent).toContain("pygame"));
  diagnostics[0] = { range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, severity: 1, message: "unresolved import `sys`" };
  expect(press(v, "Backspace")).toBe(true);
  expect(v.state.doc.toString()).toBe(doc.slice(0, -1));
  expect(v.state.selection.main.head).toBe(doc.length - 1);
  // Still unwedged once diagnostics are pulled again for the edited doc.
  await vi.waitFor(() => expect(v.contentDOM.querySelector(".cm-lsp-diag-error")?.textContent).toBe("sys"));
  expect(press(v, "Backspace")).toBe(true);
  expect(v.state.doc.toString()).toBe(doc.slice(0, -2));
});

/** A notebook open in an editor, its language server a fake; `stopped`
 *  counts the servers shut down. */
async function notebook(server: "rust" | "python") {
  vi.useFakeTimers();
  await loadNotebookBundle();
  const note = `n${++roots}.notebook`;
  const doc = server === "rust" ? "```rust\nfn main() {}\n```\n" : "```python\nx = 1\n```\n";
  const backend = new MockBackend({ [note]: doc });
  await backend.openVault("/mock/V");
  const found = { stopped: 0, started: 0, closed: 0, changes: [] as unknown[] };
  let reply: (message: string) => void = () => {};
  let end: () => void = () => {};
  backend.lspServer = async () => ({ server, root: "/mock/V", file: `/mock/V/.${note}`, languageId: server, key: `${server}\n${note}`, settings: null });
  backend.lspStart = ((_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
    found.started++;
    reply = onMessage;
    onMessage("");
    return new Promise<LspExit>((resolve) => (end = () => resolve({ code: 0, stderr: "" })));
  }) as MockBackend["lspStart"];
  const receive = async (message: string) => {
    const m = JSON.parse(message) as { id?: number; method?: string; params?: { contentChanges?: unknown[] } };
    const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
    if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 2, completionProvider: {} } });
    else if (m.method === "textDocument/completion") answer([{ label: "main" }]);
    else if (m.method === "textDocument/didClose") found.closed++;
    else if (m.method === "textDocument/didChange") found.changes.push(...m.params!.contentChanges!);
  };
  backend.lspSend = ((_id: number, message: string) => receive(message)) as MockBackend["lspSend"];
  backend.lspSendBatch = (async (_id: number, messages: string[]) => {
    for (const message of messages) await receive(message);
  }) as MockBackend["lspSendBatch"];
  backend.lspStop = (async () => {
    found.stopped++;
  }) as MockBackend["lspStop"];
  const books = new Notebooks(backend);
  await books.load();
  const open = () => {
    const extensions = editorExtensions({ backend, notes: () => [], path: () => note, onFollow: () => {}, cells: books });
    const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions })), parent: document.body });
    views.push(view);
    return view;
  };
  /** A completion list asked for, as typing in a block does. */
  const suggest = (code = "ma") => cellNames(backend, note, server, code, code.length);
  return { open, suggest, found, end: () => end() };
}

const MINUTE = 60_000;
const wait = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

describe("a cell language server left unused", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Click in the notebook's code: Rust's server waits for that. */
  const click = (view: EditorView) =>
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("\n", view.state.doc.toString().indexOf("```rust")) + 1 }, userEvent: "select.pointer" });

  test("is kept while a Rust notebook is shown, and shut down once it's closed", async () => {
    const { open, suggest, found } = await notebook("rust");
    const view = open();
    click(view);
    // The server is started ahead of the first keystroke.
    await vi.waitFor(() => expect(found.started).toBe(1), { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(100);
    expect((await suggest())?.names).toEqual(["main"]);
    await wait(60);
    expect(found.stopped).toBe(0);
    // Its copy of the code stays open too: opened again, the server answers
    // the first list with nothing.
    expect(found.closed).toBe(0);
    view.destroy();
    await wait(11);
    expect(found.stopped).toBe(1);
  });

  test("is kept while either of two editors shows the notebook", async () => {
    const { open, found } = await notebook("rust");
    const one = open();
    const two = open();
    click(one);
    click(two);
    await vi.waitFor(() => expect(found.started).toBe(1), { timeout: 5000 });
    await wait(1);
    one.destroy();
    await wait(60);
    expect(found.stopped).toBe(0);
    two.destroy();
    await wait(11);
    expect(found.stopped).toBe(1);
  });

  test("is sent whole characters: one emoji for another of the same first half", async () => {
    const { open, suggest, found } = await notebook("python");
    open();
    await vi.waitFor(() => expect(found.started).toBe(1), { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(100);
    await suggest("a = '\u{1f600}'");
    await suggest("a = '\u{1f601}'");
    expect(found.changes).toEqual([{ range: { start: { line: 0, character: 5 }, end: { line: 0, character: 7 } }, text: "\u{1f601}" }]);
  });

  test("can be started again as soon as it was shut down", async () => {
    const { open, suggest, found, end } = await notebook("python");
    open();
    await vi.waitFor(() => expect(found.started).toBe(1), { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(100);
    await suggest();
    await wait(11);
    expect(found.stopped).toBe(1);
    end();
    await vi.advanceTimersByTimeAsync(0);
    await suggest();
    expect(found.started).toBe(2);
  });
});

test("Lean publishDiagnostics decorates errors, warnings, and #eval info live", async () => {
  const doc = "#eval 1 + 1\ntheorem bad : 1 = 2 := by\n  rfl\n";
  await preloadLanguages(doc, "Proof.lean", true);
  let reply: (message: string) => void = () => {};
  let openedUri = "";
  const root = `/vault${++roots}`;
  const backend = {
    lspServer: async (path: string) => ({ server: "lean", root, file: `${root}/${path}`, languageId: "lean4", key: `lean\n${root}`, settings: null }),
    lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    },
    lspStop: async () => {},
    lspSend: async (_id: number, message: string) => {
      const m = JSON.parse(message) as { id?: number; method?: string; params?: { textDocument?: { uri?: string } } };
      if (m.method === "initialize") {
        queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { capabilities: { textDocumentSync: 2 } } })));
      } else if (m.method === "textDocument/didOpen") {
        openedUri = m.params?.textDocument?.uri ?? "";
        queueMicrotask(() =>
          reply(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "textDocument/publishDiagnostics",
              params: {
                uri: openedUri,
                diagnostics: [
                  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 3, message: "2" },
                  { range: { start: { line: 2, character: 2 }, end: { line: 2, character: 5 } }, severity: 1, message: "Tactic `rfl` failed" },
                ],
              },
            }),
          ),
        );
      }
    },
  } as unknown as Backend;
  const v = new EditorView({
    state: EditorState.create({
      doc,
      extensions: sourceExtensions(() => "Proof.lean", { backend, enabled: () => true, files: () => [] }),
    }),
    parent: document.body,
  });
  views.push(v);
  await vi.waitFor(() => {
    expect(v.contentDOM.querySelector(".cm-lsp-diag-error")?.textContent).toBe("rfl");
    expect(v.contentDOM.querySelector(".cm-lsp-diag-info")?.textContent).toBe("#eval");
  });
  // Clearing diagnostics removes the decorations.
  reply(JSON.stringify({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: openedUri, diagnostics: [] } }));
  await vi.waitFor(() => {
    expect(v.contentDOM.querySelector(".cm-lsp-diag-error")).toBeNull();
    expect(v.contentDOM.querySelector(".cm-lsp-diag-info")).toBeNull();
  });
});

test("Lean's names to list ahead are the longest, outside comments and imports", () => {
  const doc = "import Mathlib.LinearAlgebra.Matrix\n/- averyveryverylongname\n anotherverylongname -/\n-- alsoalongnamehere\ntheorem t : Nat.add_comm₁ = x := by simp\n";
  expect(leanNameEnds(doc).map((end) => /\S+$/.exec(doc.slice(0, end))![0])).toEqual(["Nat.add_comm₁", "theorem", "simp", "by"]);
  expect(leanNameEnds("import Mathlib\n\n")).toEqual([]);
});

test("Lean lists names once the file is checked, until it has: not again after an edit", async () => {
  const doc = "import Mathlib\nexample := Nat.succ_le\n";
  let reply: (message: string) => void = () => {};
  const root = `/vault${++roots}`;
  const asked: { line: number; character: number }[] = [];
  let uri = "";
  const lists: unknown[][] = [[], []];
  const backend = {
    lspServer: async (path: string) => ({ server: "lean", root, file: `${root}/${path}`, languageId: "lean4", key: `lean\n${root}`, settings: null }),
    lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    },
    lspStop: async () => {},
    lspSend: async (_id: number, message: string) => {
      const m = JSON.parse(message) as { id?: number; method?: string; params: { textDocument: { uri: string }; position: { line: number; character: number } } };
      const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 2, completionProvider: {} } });
      else if (m.method === "textDocument/didOpen") uri = m.params.textDocument.uri;
      else if (m.method === "textDocument/completion") {
        asked.push(m.params.position);
        answer({ isIncomplete: true, items: lists.shift() ?? [{ label: "succ_le" }] });
      }
    },
  } as unknown as Backend;
  const v = new EditorView({
    state: EditorState.create({ doc, extensions: sourceExtensions(() => "Ahead.lean", { backend, enabled: () => true, files: () => [] }) }),
    parent: document.body,
  });
  views.push(v);
  await vi.waitFor(() => expect(uri).not.toBe(""));
  const progress = (processing: unknown[]) => reply(JSON.stringify({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri, version: 0 }, processing } }));
  const settled = () => new Promise((done) => setTimeout(done, 20));

  progress([{ range: {} }]);
  await settled();
  expect(asked).toEqual([]);

  // Neither name has a list yet: asked again the next time it's checked.
  progress([]);
  await settled();
  expect(asked).toEqual([{ line: 1, character: 22 }, { line: 1, character: 7 }]);
  progress([]);
  await settled();
  expect(asked.length).toBe(3);
  progress([]);
  await settled();
  expect(asked.length).toBe(3);
  // Nothing of it shows.
  expect(v.state.doc.toString()).toBe(doc);
  expect(document.querySelector(".cm-tooltip-autocomplete")).toBeNull();
});

test("Lean's files are closed in the background and opened again as they are now, their errors kept until checked", async () => {
  let reply: (message: string) => void = () => {};
  const root = `/vault${++roots}`;
  const sent: { method?: string; text?: string; version?: number }[] = [];
  const prepareRun = vi.fn(async () => {});
  let uri = "";
  const backend = {
    prepareRun,
    lspServer: async (path: string) => ({ server: "lean", root, file: `${root}/${path}`, languageId: "lean4", key: `lean\n${root}`, settings: null }),
    lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    },
    lspStop: async () => {},
    lspSend: async (_id: number, message: string) => {
      const m = JSON.parse(message) as { id?: number; method?: string; params: { textDocument?: { uri: string; text?: string; version?: number } } };
      const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "initialize") return answer({ capabilities: { textDocumentSync: 2, completionProvider: {}, hoverProvider: true } });
      if (m.id !== undefined) answer(null);
      if (!m.params.textDocument) return;
      if (m.method === "textDocument/didOpen") uri = m.params.textDocument.uri;
      sent.push({ method: m.method, text: m.params.textDocument.text, version: m.params.textDocument.version });
    },
  } as unknown as Backend;
  const v = new EditorView({
    state: EditorState.create({ doc: "example : 1 = 2 := rfl\n", extensions: sourceExtensions(() => "Rest.lean", { backend, enabled: () => true, files: () => [] }) }),
    parent: document.body,
  });
  views.push(v);
  await vi.waitFor(() => expect(uri).not.toBe(""));
  const notify = (method: string, params: object) => reply(JSON.stringify({ jsonrpc: "2.0", method, params }));
  const wrong = { range: { start: { line: 0, character: 19 }, end: { line: 0, character: 22 } }, severity: 1, message: "no" };
  const errors = () => v.dom.querySelectorAll(".cm-lsp-diag-error").length;
  const settled = () => new Promise((done) => setTimeout(done, 20));
  const checked = (diagnostics: object[]) => {
    notify("textDocument/publishDiagnostics", { uri, diagnostics });
    notify("$/lean/fileProgress", { textDocument: { uri }, processing: [] });
  };
  checked([wrong]);
  await settled();
  expect(errors()).toBe(1);

  sent.length = 0;
  restLean(true);
  restLean(true);
  await settled();
  expect(sent.map((m) => m.method)).toEqual(["textDocument/didClose"]);
  notify("textDocument/publishDiagnostics", { uri, diagnostics: [] });
  expect(errors()).toBe(1);

  // Edited meanwhile: opened again with it, not sent as a change.
  v.dispatch({ changes: { from: 0, insert: "-- a\n" } });
  sent.length = 0;
  restLean(false);
  await settled();
  expect(sent.map((m) => [m.method, m.text])).toEqual([["textDocument/didOpen", "-- a\nexample : 1 = 2 := rfl\n"]]);
  expect(sent[0]!.version).toBeGreaterThan(0);
  expect(prepareRun).toHaveBeenCalledExactlyOnceWith("Rest.lean");
  notify("textDocument/publishDiagnostics", { uri, diagnostics: [] });
  expect(errors()).toBe(1);
  checked([]);
  expect(errors()).toBe(0);

  // A question in the background opens it first.
  restLean(true);
  await settled();
  sent.length = 0;
  LSPPlugin.get(v)!.client.sync();
  await settled();
  expect(sent.map((m) => m.method)).toEqual(["textDocument/didOpen"]);
  restLean(false);

  // Its editor closed while it rests: not closed twice.
  restLean(true);
  await settled();
  sent.length = 0;
  v.destroy();
  await settled();
  expect(sent).toEqual([]);
  restLean(false);
});

test("formatPlainGoal strips raw markdown fences and formats goal arrays cleanly", () => {
  expect(formatPlainGoal({ goals: ["n : Nat\n⊢ n + 0 = n"], rendered: "```lean\nn : Nat\n⊢ n + 0 = n\n```" })).toBe("n : Nat\n⊢ n + 0 = n");
  expect(formatPlainGoal({ goals: [], rendered: "no goals" })).toBe("No goals");
  expect(formatPlainGoal({ rendered: "```lean\n⊢ True\n```" })).toBe("⊢ True");
  expect(formatPlainGoal(null)).toBeUndefined();
});
