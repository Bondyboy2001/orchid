import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test } from "vitest";
import { copiedCode, pastedCode, pastedImages, type PastedImage } from "./paste";

let view: EditorView | null = null;
afterEach(() => view?.destroy());

/** A paste event carrying `files` and plain `text` (jsdom has no DataTransfer). */
function pasteEvent(files: File[], text = "") {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  const items = files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f }));
  Object.defineProperty(e, "clipboardData", {
    value: { files, items, types: text ? ["text/plain"] : ["Files"], getData: (t: string) => (t === "text/plain" ? text : "") },
  });
  return e;
}

function editor(onImages: (images: PastedImage[]) => void) {
  view = new EditorView({ state: EditorState.create({ doc: "x", extensions: [pastedImages(onImages)] }), parent: document.body });
  return view;
}

describe("pasting images", () => {
  test("image files are read and handed over; the default paste doesn't run", async () => {
    const got: PastedImage[][] = [];
    const v = editor((images) => got.push(images));
    const e = pasteEvent([new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" })]);
    v.contentDOM.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await expect.poll(() => got.length).toBe(1);
    expect(got[0]).toEqual([{ bytes: new Uint8Array([1, 2, 3]), type: "image/png" }]);
    expect(v.state.doc.toString()).toBe("x");
  });

  test("text pastes normally, even with a picture of it alongside (as office apps copy)", () => {
    const got: PastedImage[][] = [];
    const v = editor((images) => got.push(images));
    const text = pasteEvent([new File(["t"], "t.png", { type: "image/png" })], "cells as text");
    v.contentDOM.dispatchEvent(text);
    const other = pasteEvent([new File(["a"], "a.zip", { type: "application/zip" })]);
    v.contentDOM.dispatchEvent(other);
    expect(got).toEqual([]);
  });
});

describe("copying and pasting code keeps its indentation", () => {
  const quote = "> ```python\n> if x:\n>     print(1)\n> ```\n";
  const list = "- item\n\n  ```python\n  if x:\n      print(1)\n  ```\n";
  const top = "```python\nif x:\n    print(1)\n```\n";

  /** A state over `doc` with the given selection. */
  function coded(doc: string, anchor: number, head?: number) {
    return EditorState.create({ doc, extensions: markdown(), selection: { anchor, head } });
  }

  /** The code lines of `doc`, from its `if x:` to its `print(1)`. */
  function codeSpan(doc: string): [number, number] {
    return [doc.indexOf("if x:"), doc.indexOf("print(1)") + "print(1)".length];
  }

  test("code copied from a quote or list loses the container, keeps its indent", () => {
    for (const doc of [quote, list]) {
      const [from, to] = codeSpan(doc);
      const state = coded(doc, from, to);
      expect(copiedCode(state.sliceDoc(from, to), state)).toBe("if x:\n    print(1)");
    }
  });

  test("code copied at the top level is unchanged, as is prose", () => {
    const [from, to] = codeSpan(top);
    const topState = coded(top, from, to);
    expect(copiedCode(topState.sliceDoc(from, to), topState)).toBe("if x:\n    print(1)");

    const prose = coded("some prose\nmore prose\n", 0, 15);
    expect(copiedCode(prose.sliceDoc(0, 15), prose)).toBe(prose.sliceDoc(0, 15));
  });

  test("the caret's line, copied whole from a quote, keeps its indent", () => {
    const at = quote.indexOf("print(1)");
    const state = coded(quote, at);
    expect(copiedCode(">     print(1)", state)).toBe("    print(1)");
  });

  test("code pasted into a quote or list takes the container's prefix", () => {
    const quoteState = coded(quote, quote.indexOf("if x:"));
    expect(pastedCode("a = 1\n    b = 2", quoteState)).toBe("a = 1\n>     b = 2");

    const listState = coded(list, list.indexOf("if x:"));
    expect(pastedCode("a = 1\n    b = 2", listState)).toBe("a = 1\n      b = 2");
  });

  test("pasted lines already prefixed, and a trailing newline, keep their place", () => {
    const state = coded(quote, quote.indexOf("if x:"));
    expect(pastedCode("a = 1\n> b = 2", state)).toBe("a = 1\n> b = 2");
    expect(pastedCode("a = 1\n", state)).toBe("a = 1\n> ");
  });

  test("paste elsewhere is unchanged: top level, prose, one line", () => {
    const topState = coded(top, top.indexOf("if x:"));
    expect(pastedCode("a = 1\n    b = 2", topState)).toBe("a = 1\n    b = 2");

    const prose = coded("some prose\nmore prose\n", 0);
    expect(pastedCode("a = 1\n    b = 2", prose)).toBe("a = 1\n    b = 2");

    const quoteState = coded(quote, quote.indexOf("if x:"));
    expect(pastedCode("a = 1", quoteState)).toBe("a = 1");
  });

  test("multi-line copy starting at first non-whitespace char preserves line 1 indent", () => {
    const indentedTop = "```python\ndef f():\n    if x:\n        print(1)\n```\n";
    const [from, to] = [indentedTop.indexOf("if x:"), indentedTop.indexOf("print(1)") + "print(1)".length];
    const topState = coded(indentedTop, from, to);
    expect(copiedCode(topState.sliceDoc(from, to), topState)).toBe("    if x:\n        print(1)");

    const indentedQuote = "> ```python\n> def f():\n>     if x:\n>         print(1)\n> ```\n";
    const [qFrom, qTo] = [indentedQuote.indexOf("if x:"), indentedQuote.indexOf("print(1)") + "print(1)".length];
    const qState = coded(indentedQuote, qFrom, qTo);
    expect(copiedCode(qState.sliceDoc(qFrom, qTo), qState)).toBe("    if x:\n        print(1)");

    const indentedList = "- item\n\n  ```python\n  def f():\n      if x:\n          print(1)\n  ```\n";
    const [lFrom, lTo] = [indentedList.indexOf("if x:"), indentedList.indexOf("print(1)") + "print(1)".length];
    const lState = coded(indentedList, lFrom, lTo);
    expect(copiedCode(lState.sliceDoc(lFrom, lTo), lState)).toBe("    if x:\n        print(1)");
  });

  test("single-line copy and mid-line multi-line copy do not prepend leading spaces", () => {
    const doc = "```python\n    if x:\n        print(1)\n```\n";
    const lineFrom = doc.indexOf("if x:");
    const lineTo = doc.indexOf("if x:") + "if x:".length;
    const singleState = coded(doc, lineFrom, lineTo);
    expect(copiedCode(singleState.sliceDoc(lineFrom, lineTo), singleState)).toBe("if x:");

    const midFrom = doc.indexOf("x:");
    const midTo = doc.indexOf("print(1)") + "print(1)".length;
    const midState = coded(doc, midFrom, midTo);
    expect(copiedCode(midState.sliceDoc(midFrom, midTo), midState)).toBe("x:\n        print(1)");
  });

  test("pasting into an indented line re-indents multi-line code to match", () => {
    const indented = "```python\ndef f():\n    \n```\n";
    const at = indented.indexOf("\n    \n") + 5;
    const state = coded(indented, at);

    expect(pastedCode("if x:\n    print(1)", state)).toBe("if x:\n        print(1)");
    expect(pastedCode("    a = 1\n    b = 2", state)).toBe("a = 1\n    b = 2");
    expect(pastedCode("        if x:\n            print(1)", state)).toBe("if x:\n        print(1)");
    expect(pastedCode("        print(1)\n    else:\n        print(2)", state)).toBe("    print(1)\n    else:\n        print(2)");
    expect(pastedCode("a = 1\n\nb = 2\n", state)).toBe("a = 1\n\n    b = 2\n    ");
  });

  test("pasting at column 0 stays verbatim, and indented quote/list or mid-line paste keeps indent", () => {
    const topZero = "```python\n\n```\n";
    const zeroState = coded(topZero, topZero.indexOf("\n\n") + 1);
    expect(pastedCode("    a = 1\n        b = 2", zeroState)).toBe("    a = 1\n        b = 2");

    const indentedQuote = "> ```python\n>     \n> ```\n";
    const qState = coded(indentedQuote, indentedQuote.indexOf("\n>     \n") + 7);
    expect(pastedCode("if x:\n    print(1)", qState)).toBe("if x:\n>         print(1)");

    const indentedList = "- item\n\n  ```python\n      \n  ```\n";
    const lState = coded(indentedList, indentedList.indexOf("\n      \n") + 7);
    expect(pastedCode("if x:\n    print(1)", lState)).toBe("if x:\n          print(1)");

    const midIndented = "```python\n    x = \n```\n";
    const midState = coded(midIndented, midIndented.indexOf("x = ") + 4);
    expect(pastedCode("1 +\n    2", midState)).toBe("1 +\n        2");
  });
});
