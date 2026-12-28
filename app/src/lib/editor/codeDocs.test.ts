import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Backend } from "../ipc/backend";
import { codeDocs, type Docs } from "./codeDocs";
import { cellDocs, resetLanguageServers } from "./languageServer";
import { stubLayout } from "./testing";

stubLayout();

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  resetLanguageServers();
  vi.useRealTimers();
});

function createEditor(doc: string, docs: Docs, active?: (view: EditorView, pos: number) => boolean) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [codeDocs(docs, () => {}, active)],
    }),
    parent: document.body,
  });
  views.push(view);
  view.posAtCoords = () => 1;
  view.coordsAtPos = (pos) => ({ left: pos * 8, right: pos * 8 + 8, top: 0, bottom: 20 });
  return view;
}

describe("codeDocs", () => {
  test("triggers immediately on Alt keydown with instant target highlight and caches repeat hovers", async () => {
    vi.useFakeTimers();
    const docs = vi.fn<Docs>(async () => "```python\nprint(*values)\n```\n\nPrints values.");
    const view = createEditor("print(x)", docs);

    // Move pointer over `print` without Alt first.
    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    expect(docs).not.toHaveBeenCalled();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();

    // Pressing Alt immediately highlights the word and starts the lookup (no 100ms delay).
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    expect(view.contentDOM.querySelector(".cm-code-docs-target")?.textContent).toBe("print");
    expect(docs).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")?.textContent).toContain("Prints values."));

    // Release Alt clears both card and highlight.
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
    expect(view.dom.querySelector(".cm-code-docs")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();

    // Pressing Alt again hits the cache synchronously without another lookup.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    expect(docs).toHaveBeenCalledTimes(1);
    expect(view.dom.querySelector(".cm-code-docs")?.textContent).toContain("Prints values.");
    expect(view.contentDOM.querySelector(".cm-code-docs-target")?.textContent).toBe("print");
  });

  test("invalidates cache when the document changes", async () => {
    let calls = 0;
    const docs = vi.fn<Docs>(async () => `doc-${++calls}`);
    const view = createEditor("alpha", docs);

    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")?.textContent).toBe("doc-1"));

    view.dispatch({ changes: { from: 5, insert: "!" } });
    expect(view.dom.querySelector(".cm-code-docs")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")?.textContent).toBe("doc-2"));
    expect(docs).toHaveBeenCalledTimes(2);
  });

  test("aborts previous in-flight lookup when sliding to another word", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const docs = vi.fn<Docs>((_view, pos, signal) => {
      if (signal) signals.push(signal);
      return new Promise((resolve) => {
        if (pos >= 6) setTimeout(() => resolve("second-doc"), 10);
      });
    });
    const view = createEditor("first second", docs);

    let activePos = 1;
    view.posAtCoords = () => activePos;

    // Hover `first` and press Alt.
    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    // Slide to `second` while Alt is held: previous lookup aborts immediately.
    activePos = 7;
    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 56, clientY: 10, altKey: true, bubbles: true }));
    expect(signals[0]!.aborted).toBe(true);
    expect(view.contentDOM.querySelector(".cm-code-docs-target")?.textContent).toBe("second");

    // Advance past MOVE_MS (35ms) and resolve second lookup.
    await vi.advanceTimersByTimeAsync(50);
    expect(signals).toHaveLength(2);
    expect(view.dom.querySelector(".cm-code-docs")?.textContent).toBe("second-doc");
  });

  test("retries sooner while server is starting and keeps target highlight", async () => {
    vi.useFakeTimers();
    let count = 0;
    const docs = vi.fn<Docs>(async () => (++count === 1 ? undefined : "ready-doc"));
    const view = createEditor("hello", docs);

    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await Promise.resolve();
    expect(docs).toHaveBeenCalledTimes(1);
    expect(view.contentDOM.querySelector(".cm-code-docs-target")?.textContent).toBe("hello");

    // First retry fires at 120ms (faster than previous 300ms).
    await vi.advanceTimersByTimeAsync(120);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")?.textContent).toBe("ready-doc"));
    expect(docs).toHaveBeenCalledTimes(2);
  });

  test("skips inactive ranges (prose) without highlighting or calling docs", () => {
    const docs = vi.fn<Docs>(async () => "nope");
    const view = createEditor("prose", docs, () => false);

    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));

    expect(docs).not.toHaveBeenCalled();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();
  });

  test("clears target highlight and tooltip on Escape and blur", async () => {
    const docs = vi.fn<Docs>(async () => "info");
    const view = createEditor("alpha", docs);

    view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 8, clientY: 10, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")).not.toBeNull());

    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(view.dom.querySelector(".cm-code-docs")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-code-docs")).not.toBeNull());

    window.dispatchEvent(new Event("blur"));
    expect(view.dom.querySelector(".cm-code-docs")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-code-docs-target")).toBeNull();
  });

  test("cellDocs returns Rust keyword docs immediately and waits for server startup for symbols", async () => {
    let startReply!: (m: string) => void;
    const rustWordDocs = vi.fn(async (word: string) => (word === "match" ? "Control flow." : null));
    const backend = {
      lspServer: async () => ({
        server: "rust",
        root: "/vault",
        file: "/vault/.n.md.rs",
        languageId: "rust",
        key: "rust\n/vault\ncodeDocsTest",
        settings: null,
      }),
      lspStart: (_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
        startReply = onMessage;
        return new Promise(() => {});
      },
      lspStop: async () => {},
      lspSend: async (_id: number, message: string) => {
        const m = JSON.parse(message) as { id?: number; method?: string };
        const answer = (result: unknown) => queueMicrotask(() => startReply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
        if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 1, hoverProvider: true } });
        else if (m.method === "textDocument/hover") answer({ contents: { kind: "markdown", value: "symbol docs" } });
      },
      rustWordDocs,
    } as unknown as Backend;

    // Keyword docs return before lspStart ever sends its ready message.
    expect(await cellDocs(backend, "n.md", "rust", "match x {}", 0, "match")).toBe("```rust\nmatch\n```\n\nControl flow.");
    // Second lookup hits the JS cache without another IPC call.
    expect(await cellDocs(backend, "n.md", "rust", "match x {}", 0, "match")).toBe("```rust\nmatch\n```\n\nControl flow.");
    expect(rustWordDocs).toHaveBeenCalledTimes(1);

    // Non-keyword symbol resolves as soon as the server signals ready (no polling sleep).
    const symbolPromise = cellDocs(backend, "n.md", "rust", "let foo = 1;", 4, null);
    await Promise.resolve();
    startReply("");
    expect(await symbolPromise).toBe("symbol docs");
  });
});
