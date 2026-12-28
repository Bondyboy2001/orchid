// Code completion loads on demand, and whatever asks for it first attaches
// it. Each test file has modules of its own, so here it isn't loaded yet.
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { editorExtensions } from "./setup";
import { parsed, stubLayout } from "./testing";

stubLayout();

test("a call's signature shows when Tab was what loaded code completion", async () => {
  const doc = "```python\nf\n```\n";
  const backend = new MockBackend({ "a.md": doc });
  backend.codeArguments = async () => [{ name: "first", keyword: true, star: false }] as never;
  const cells = new Notebooks(backend);
  await cells.load();
  const extensions = editorExtensions({ backend, notes: () => [], path: () => "a.md", onFollow: () => {}, cells });
  const at = doc.indexOf("f\n") + 1;
  const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions, selection: { anchor: at } })), parent: document.body });
  const complete = vi.spyOn(backend, "completeCode");
  expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
  await vi.waitFor(() => expect(complete).toHaveBeenCalled(), { timeout: 5000 });
  view.dispatch({ changes: { from: at, insert: "(" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
  await vi.waitFor(() => expect(view.dom.querySelector(".cm-signature")?.textContent).toContain("first"));
  view.destroy();
});
