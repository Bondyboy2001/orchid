import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, test } from "vitest";
import { findSelected, previewReplace, replyText } from "./replacePreview";

describe("replace preview", () => {
  test("finds the selected text where it was, or its nearest copy after edits", () => {
    expect(findSelected("one two one", "one", 8, 11)).toEqual({ from: 8, to: 11 });
    expect(findSelected("xx one two one", "one", 8, 11)).toEqual({ from: 11, to: 14 });
    expect(findSelected("one one", "one", 2, 5)).toEqual({ from: 0, to: 3 });
    expect(findSelected("aaaa", "aa", 5, 7)).toEqual({ from: 2, to: 4 });
    expect(findSelected("hello", "", 0, 2)).toBeNull();
    expect(findSelected("nothing here", "one", 0, 3)).toBeNull();
  });

  test("a reply that is one fenced block or one quote gives what is inside", () => {
    expect(replyText("```\nnew text\n```")).toBe("new text");
    expect(replyText("> line one\n> line two")).toBe("line one\nline two");
    expect(replyText("  plain answer \n")).toBe("plain answer");
  });

  test("shows the new text beside the struck old text without changing the note", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "keep this old text here" }), parent: document.body });
    previewReplace(view, { from: 10, to: 18, text: "new words" });
    expect(view.state.doc.toString()).toBe("keep this old text here");
    expect(view.dom.querySelector(".cm-replace-old")?.textContent).toBe("old text");
    expect(view.dom.querySelector(".cm-replace-new")?.textContent).toBe("new words");
    previewReplace(view, null);
    expect(view.dom.querySelector(".cm-replace-new")).toBeNull();
    view.destroy();
  });
});
