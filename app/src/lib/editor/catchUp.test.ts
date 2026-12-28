import { history, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { flushSync, mount, unmount } from "svelte";
import { describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Documents } from "../state/documents.svelte";
import { catchUp } from "./catchUp";
import Editor from "./Editor.svelte";

/** An editor on `a.md`, holding `text`: `show` opens one on it. */
async function setup(text = "one\ntwo\n") {
  const backend = new MockBackend({ "a.md": text });
  await backend.openVault("/v");
  const docs = new Documents(backend, { autosaveMs: 60_000 });
  const doc = docs.get("a.md");
  const host = document.createElement("div");
  document.body.append(host);
  const deps = { backend, notes: () => ["a.md"], onFollow: () => {} };
  const show = async () => {
    const editor = mount(Editor, { target: host, props: { doc, docs, deps } });
    flushSync();
    await doc.load();
    await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    return { view, close: () => unmount(editor) };
  };
  return { docs, doc, show };
}

describe("an editor reopened on a note changed while no editor showed it", () => {
  test("keeps its undo history and cursor", async () => {
    const { docs, show } = await setup();
    const first = await show();
    first.view.dispatch({ changes: { from: 3, insert: "!" }, selection: { anchor: 4 }, userEvent: "input.type" });
    expect(first.view.state.doc.toString()).toBe("one!\ntwo\n");
    await first.close();

    // A link rewrite, lint or the copilot while the note isn't shown.
    expect(docs.edit("a.md", (t) => t.replace("two", "2"))).toBe(true);

    const again = await show();
    const { view } = again;
    expect(view.state.doc.toString()).toBe("one!\n2\n");
    expect(view.state.selection.main.head).toBe(4);
    undo(view);
    expect(view.state.doc.toString()).toBe("one!\ntwo\n");
    undo(view);
    expect(view.state.doc.toString()).toBe("one\ntwo\n");
    await again.close();
  });
});

test("the catch-up and typing right next to it straight after are separate undo steps", () => {
  const cached = EditorState.create({ doc: "note", selection: { anchor: 4 }, extensions: [history()] });
  let state = catchUp(cached, "note\n\nCopilot's paragraph")!.state;
  const end = state.doc.length;
  state = state.update({ changes: { from: end, insert: "!" }, selection: { anchor: end + 1 }, userEvent: "input.type" }).state;
  const view = new EditorView({ state });
  undo(view);
  expect(view.state.doc.toString()).toBe("note\n\nCopilot's paragraph");
  undo(view);
  expect(view.state.doc.toString()).toBe("note");
  view.destroy();
});

test("a note opens with its blocks past the first 3,000 characters drawn, not as raw text until a later parse", async () => {
  const { show } = await setup(`${"A line of prose.\n\n".repeat(250)}\`\`\`mermaid\nflowchart LR\nA-->B\n\`\`\`\n`);
  const { view, close } = await show();
  expect(syntaxTree(view.state).length).toBe(view.state.doc.length);
  const drawn: string[] = [];
  view.state.facet(EditorView.decorations).forEach((d) => {
    const set = typeof d === "function" ? d(view) : d;
    set.between(0, view.state.doc.length, (_from, _to, deco) => void (deco.spec.widget && drawn.push(deco.spec.widget.constructor.name)));
  });
  expect(drawn).toContain("DiagramWidget");
  await close();
});
