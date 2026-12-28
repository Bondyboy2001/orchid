import { searchPanelOpen } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { editorFor, trackEditor } from "./active";
import { find } from "./activeActions";
import { editorExtensions } from "./setup";

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function editor(path: string, doc = "one two one two") {
  const extensions = editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => path, onFollow: () => {} });
  const view = new EditorView({ state: EditorState.create({ doc, extensions }), parent: document.body });
  views.push(view);
  const stop = trackEditor(view, () => path);
  return { view, stop };
}

describe("active editors", () => {
  test("the most recently focused editor showing a note is the one commands act on", () => {
    const a = editor("a.md");
    const b = editor("a.md");
    editor("b.md");
    expect(editorFor("missing.md")).toBeNull();
    b.view.focus();
    expect(editorFor("a.md")).toBe(b.view);
    a.view.focus();
    expect(editorFor("a.md")).toBe(a.view);
    a.stop();
    expect(editorFor("a.md")).toBe(b.view);
  });

  test("find opens the styled panel; next and previous select matches; replace focuses its field", async () => {
    const { view } = editor("a.md");
    await find(view, "find");
    expect(searchPanelOpen(view.state)).toBe(true);
    const panel = view.dom.querySelector(".cm-find")!;
    expect(panel.querySelector("button[aria-label=Next]")).not.toBeNull();
    expect(panel.querySelector<HTMLInputElement>("input[name=search]")?.placeholder).toBe("Find");
    const field = panel.querySelector<HTMLInputElement>("input[name=search]")!;
    field.value = "two";
    field.dispatchEvent(new Event("input"));
    expect(view.state.selection.main).toMatchObject({ from: 4, to: 7 }); // typing finds the first match
    await find(view, "next");
    expect(view.state.selection.main).toMatchObject({ from: 12, to: 15 });
    await find(view, "previous");
    expect(view.state.selection.main).toMatchObject({ from: 4, to: 7 });
    await find(view, "replace");
    expect(document.activeElement).toBe(panel.querySelector("input[name=replace]"));
  });
});
