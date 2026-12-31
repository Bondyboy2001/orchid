import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { editorExtensions } from "./setup";
import { parsed } from "./testing";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** What typing `keys` over each `«…»` of `doc` gives, the selections marked the same way. */
function typed(doc: string, keys: string): string {
  const ranges = [...doc.matchAll(/«([^»]*)»/g)].map((m, i) => EditorSelection.range(m.index - 2 * i, m.index - 2 * i + m[1].length));
  const extensions = editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: () => {} });
  const state = EditorState.create({ doc: doc.replace(/[«»]/g, ""), extensions, selection: EditorSelection.create(ranges) });
  const view = new EditorView({ state: parsed(state), parent: document.body });
  views.push(view);
  for (const ch of keys) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert))) view.dispatch(insert());
  }
  let text = view.state.doc.toString();
  for (const r of [...view.state.selection.ranges].reverse()) {
    text = r.empty ? `${text.slice(0, r.from)}|${text.slice(r.from)}` : `${text.slice(0, r.from)}«${text.slice(r.from, r.to)}»${text.slice(r.to)}`;
  }
  return text;
}

test.each(["*", "**", "***", "_", "__", "~~", "`", "``", "=="])("%s typed over a selection wraps it", (mark) => {
  expect(typed("«Just read 14.1 and 14.2!»", mark)).toBe(`${mark}«Just read 14.1 and 14.2!»${mark}`);
});

test("the marks go inside spaces at the selection's ends, where they still format it", () => {
  expect(typed("a« word »b", "**")).toBe("a **«word»** b");
});

test("every selection is wrapped", () => {
  expect(typed("«one» and «two»", "**")).toBe("**«one»** and **«two»**");
});

test("inline code can be made bold", () => {
  expect(typed("so «`x`» is", "**")).toBe("so **«`x`»** is");
});

test("in a code block or maths the key replaces the selection, as it is an operator there", () => {
  expect(typed("```python\na «+» b\n```", "*")).toBe("```python\na *| b\n```");
  expect(typed("so $a «+» b$ is", "=")).toBe("so $a =| b$ is");
});
