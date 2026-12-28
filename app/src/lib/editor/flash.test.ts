import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import { dispatchFlashing, FLASH_MS, flashChanges } from "./flash";

afterEach(() => vi.useRealTimers());

describe("flash", () => {
  test("highlights inserted text, then lets it go", () => {
    vi.useFakeTimers();
    const view = new EditorView({ state: EditorState.create({ doc: "one two", extensions: flashChanges }), parent: document.body });
    dispatchFlashing(view, { from: 4, to: 7, insert: "three" });
    expect(view.state.doc.toString()).toBe("one three");
    const marks = view.contentDOM.querySelectorAll(".cm-flash");
    expect([...marks].map((m) => m.textContent)).toEqual(["three"]);
    vi.advanceTimersByTime(FLASH_MS);
    expect(view.contentDOM.querySelectorAll(".cm-flash")).toHaveLength(0);
    view.destroy();
  });

  test("a deletion changes the text with nothing to highlight; views without the extension still change", () => {
    const plain = new EditorView({ state: EditorState.create({ doc: "abc" }), parent: document.body });
    dispatchFlashing(plain, { from: 1, to: 2, insert: "" });
    expect(plain.state.doc.toString()).toBe("ac");
    plain.destroy();
  });
});
