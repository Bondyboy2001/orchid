import { EditorView } from "@codemirror/view";
import { flushSync, mount, unmount } from "svelte";
import { expect, test, vi } from "vitest";
import { trackEditor } from "../editor/active";
import { stubLayout } from "../editor/testing";
import { editingBasics } from "../editor/setup";
import NotebookHistory from "./NotebookHistory.svelte";

test("history tracks edits and editor lifecycle without polling idle notebooks", async () => {
  stubLayout();
  const target = document.createElement("div");
  const path = "Example.md";
  const current = vi.fn(() => path);
  const view = new EditorView({ extensions: editingBasics() });
  const header = mount(NotebookHistory, { target, props: { path } });
  let stop = () => {};
  try {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    flushSync();
    stop = trackEditor(view, current);
    const [undo, redo] = target.querySelectorAll("button");
    current.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(current).toHaveBeenCalledTimes(0);
    expect(undo.disabled).toBe(true);
    flushSync(() => view.dispatch({ changes: { from: 0, insert: "text" } }));
    expect(undo.disabled).toBe(false);
    flushSync(() => undo.click());
    expect(view.state.doc.toString()).toBe("");
    expect(redo.disabled).toBe(false);
    flushSync(() => redo.click());
    expect(view.state.doc.toString()).toBe("text");
    flushSync(stop);
    expect(undo.disabled).toBe(true);
  } finally {
    stop();
    await unmount(header);
    view.destroy();
    vi.useRealTimers();
  }
});
