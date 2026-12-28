import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { editorExtensions } from "./setup";
import { sourceExtensions } from "./sourceSetup";
import { parsed } from "./testing";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A note editor (or a source file's) showing `doc`, `|` marking the cursor
 *  and `[` `]` around a selection. */
function editor(doc: string, source = false) {
  const extensions = source
    ? sourceExtensions(() => "a.py")
    : editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: () => {} });
  const cursor = doc.indexOf("|");
  const [from, to] = cursor >= 0 ? [cursor, cursor] : [doc.indexOf("«"), doc.indexOf("»") - 1];
  const text = doc.replace("|", "").replace("«", "").replace("»", "");
  const state = EditorState.create({ doc: text, extensions, selection: EditorSelection.single(from, to) });
  const view = new EditorView({ state: source ? state : parsed(state), parent: document.body });
  views.push(view);
  return view;
}

/** Type `text` as the keyboard would: each character goes through the
 *  editor's input handlers (bracket closing, math pairs) or is inserted. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert));
    if (!handled) view.dispatch(insert());
  }
}

/** The text with `|` at the cursor (or `«` `»` around the selection). */
function shown(view: EditorView) {
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return from === to ? doc.slice(0, from) + "|" + doc.slice(from) : doc.slice(0, from) + "«" + doc.slice(from, to) + "»" + doc.slice(to);
}

function backspace(view: EditorView) {
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
}

describe("math pairs", () => {
  test("$ types a pair of dollars, and a second $ makes it display math", () => {
    const v = editor("Area |");
    type(v, "$");
    expect(shown(v)).toBe("Area $|$");
    type(v, "$");
    expect(shown(v)).toBe("Area $$|$$");
  });

  test("$ steps over the closing dollar, or dollars, as a closing bracket does", () => {
    const v = editor("So |");
    type(v, "$x^2$ and $$");
    expect(shown(v)).toBe("So $x^2$ and $$|$$");
    type(v, "y$$.");
    expect(shown(v)).toBe("So $x^2$ and $$y$$.|");
  });

  test("in math, brackets and braces close and are stepped over", () => {
    const v = editor("So |");
    type(v, "$f(x");
    expect(shown(v)).toBe("So $f(x|)$");
    type(v, ") = \\frac{1");
    expect(shown(v)).toBe("So $f(x) = \\frac{1|}$");
    type(v, "}{[n");
    expect(shown(v)).toBe("So $f(x) = \\frac{1}{[n|]}$");
  });

  test("at a line's start too $ types a pair, and $$ makes a block with the caret inside", () => {
    for (const [start, inside] of [["", ""], ["- ", "  "], ["> ", "> "]]) {
      const v = editor(`${start}|`);
      type(v, "$");
      expect(shown(v)).toBe(`${start}$|$`);
      type(v, "$");
      expect(shown(v)).toBe(`${start}$$\n${inside}|\n${inside}$$`);
      type(v, "x^2");
      expect(shown(v)).toBe(`${start}$$\n${inside}x^2|\n${inside}$$`);
    }
  });

  test("Backspace in an empty block of math makes it an empty pair again", () => {
    const v = editor("Intro\n|");
    type(v, "$$");
    expect(shown(v)).toBe("Intro\n$$\n|\n$$");
    backspace(v);
    expect(shown(v)).toBe("Intro\n$|$");
    backspace(v);
    expect(shown(v)).toBe("Intro\n|");
  });

  test("a selection is wrapped in dollars", () => {
    const v = editor("so «x^2» is");
    type(v, "$");
    expect(shown(v)).toBe("so $«x^2»$ is");
  });

  test("Backspace in an empty pair takes both dollars", () => {
    const v = editor("a |");
    type(v, "$$");
    backspace(v);
    expect(shown(v)).toBe("a $|$");
    backspace(v);
    expect(shown(v)).toBe("a |");
  });

  test("a price, an escaped dollar, code and source files keep a single $", () => {
    const price = editor("costs 5|");
    type(price, "$");
    expect(shown(price)).toBe("costs 5$|");
    const escaped = editor("a \\|");
    type(escaped, "$");
    expect(shown(escaped)).toBe("a \\$|");
    const code = editor("`echo |`");
    type(code, "$");
    expect(shown(code)).toBe("`echo $|`");
    const source = editor("x = |", true);
    type(source, "$");
    expect(shown(source)).toBe("x = $|");
  });
});
