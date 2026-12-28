import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, expect, test } from "vitest";
import { codeBlocks } from "./codeBlocks";
import { fences, insertCodeBlock } from "./fences";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `doc` with `|` for the cursor, or `[` … `]` for a selection. */
function viewOf(doc: string) {
  const [anchor, head] = doc.includes("|") ? [doc.indexOf("|"), doc.indexOf("|")] : [doc.indexOf("["), doc.indexOf("]") - 1];
  const text = doc.replace(/[|[\]]/g, "");
  const view = new EditorView({ state: EditorState.create({ doc: text, selection: EditorSelection.range(anchor, head), extensions: [markdown(), fences] }), parent: document.body });
  views.push(view);
  return view;
}
/** The text with `|` at the cursor. */
const shown = (view: EditorView) => {
  const at = view.state.selection.main.head;
  return view.state.sliceDoc(0, at) + "|" + view.state.sliceDoc(at);
};

test("on a blank line an empty block goes in, the cursor on its code line", () => {
  const view = viewOf("Before\n|\nAfter");
  insertCodeBlock(view);
  expect(shown(view)).toBe("Before\n```\n|\n```\nAfter");
});

test("under a line with text, the block goes on the next line", () => {
  const view = viewOf("Some te|xt");
  insertCodeBlock(view);
  expect(shown(view)).toBe("Some text\n```\n|\n```");
});

test("selected lines become the block's code, whole lines", () => {
  const view = viewOf("Intro\nx = [1\ny = 2]\nOutro");
  insertCodeBlock(view);
  expect(shown(view)).toBe("Intro\n```|\nx = 1\ny = 2\n```\nOutro");
  // A selection ending at a line's start leaves that line out.
  const upTo = viewOf("[a\n]b");
  insertCodeBlock(upTo);
  expect(upTo.state.doc.toString()).toBe("```\na\n```\nb");
});

test("in a list or quote the block keeps the line's indentation or quote marks", () => {
  const view = viewOf("- item\n  |");
  insertCodeBlock(view);
  expect(shown(view)).toBe("- item\n  ```\n  |\n  ```");
  const quote = viewOf("> |");
  insertCodeBlock(quote);
  expect(quote.state.doc.toString()).toBe("> ```\n> \n> ```");
});

test("it takes the language of the code block before it that names one, the cursor going to the code", () => {
  const view = viewOf("```python\nx = 1\n```\n\n```R\ny <- 2\n```\n\n```\nplain\n```\n\n|\n\n```js\nz\n```");
  insertCodeBlock(view);
  expect(shown(view)).toBe("```python\nx = 1\n```\n\n```R\ny <- 2\n```\n\n```\nplain\n```\n\n```R\n|\n```\n\n```js\nz\n```");
  // With none before, the first after; selected lines take it too.
  const above = viewOf("[a\n]\n```js\nb\n```");
  insertCodeBlock(above);
  expect(shown(above)).toBe("```js|\na\n```\n\n```js\nb\n```");
  // In a quote, the code line keeps its quote mark.
  const quote = viewOf("```sh\nls\n```\n> |");
  insertCodeBlock(quote);
  expect(shown(quote)).toBe("```sh\nls\n```\n> ```sh\n> |\n> ```");
});

test("Enter after the language goes down to the code line", () => {
  const view = viewOf("|");
  const key = (init: KeyboardEventInit) => runScopeHandlers(view, new KeyboardEvent("keydown", init), "editor");
  insertCodeBlock(view);
  expect(shown(view)).toBe("```\n|\n```");
  view.dispatch({ selection: { anchor: 3 } });
  view.dispatch(view.state.replaceSelection("python"));
  expect(key({ key: "Enter", keyCode: 13 })).toBe(true);
  expect(shown(view)).toBe("```python\n|\n```");
  // Elsewhere Enter is left to the editor.
  expect(key({ key: "Enter", keyCode: 13 })).toBe(false);
});

/** Type `text` as the keyboard would: each character goes through the
 *  editor's input handlers or is inserted. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert))) view.dispatch(insert());
  }
}

test("wrapping text with backticks uses a longer fence", () => {
  const view = viewOf("[```js\nx = 1\n```]");
  insertCodeBlock(view);
  expect(shown(view)).toBe("````js|\n```js\nx = 1\n```\n````");
});

test("typing ~~~ closes the block and steps over its closing fence", () => {
  const view = viewOf("Before\n|\nAfter");
  type(view, "~~~");
  expect(shown(view)).toBe("Before\n~~~\n|\n~~~\nAfter");
  type(view, "~~~");
  expect(shown(view)).toBe("Before\n~~~\n\n~~~|\nAfter");
});

test("Enter after a 4-backtick or 4-tilde opening fence goes down to the code line", () => {
  const view = viewOf("````python|\n\n````");
  const key = (init: KeyboardEventInit) => runScopeHandlers(view, new KeyboardEvent("keydown", init), "editor");
  expect(key({ key: "Enter", keyCode: 13 })).toBe(true);
  expect(shown(view)).toBe("````python\n|\n````");
  const tilde = viewOf("~~~~python|\n\n~~~~");
  expect(runScopeHandlers(tilde, new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }), "editor")).toBe(true);
  expect(shown(tilde)).toBe("~~~~python\n|\n~~~~");
});

test("typing ``` closes the block, the cursor on its code line", () => {
  const view = viewOf("Before\n|\nAfter");
  type(view, "```");
  expect(shown(view)).toBe("Before\n```\n|\n```\nAfter");
  // In a quote, its lines keep the quote mark.
  const quote = viewOf("> |");
  type(quote, "```");
  expect(shown(quote)).toBe("> ```\n> |\n> ```");
});

test("a block typed takes the language of the one before it, or with none before, the one after", () => {
  const view = viewOf("```python\nx = 1\n```\n\n```R\ny <- 2\n```\n\n|\n\n```js\nz\n```");
  type(view, "```");
  expect(shown(view)).toBe("```python\nx = 1\n```\n\n```R\ny <- 2\n```\n\n```R\n|\n```\n\n```js\nz\n```");
  const first = viewOf("|\n\n```julia\nz\n```");
  type(first, "```");
  expect(shown(first)).toBe("```julia\n|\n```\n\n```julia\nz\n```");
  // Written as it was ("Python" stays "Python").
  const cased = viewOf("```Python\nx\n```\n|");
  type(cased, "```");
  expect(shown(cased)).toBe("```Python\nx\n```\n```Python\n|\n```");
});

test("typing the closing ``` steps over the one put in; an empty block keeps its line", () => {
  const view = viewOf("```js\nlet a = 1\n|\n```\nAfter");
  type(view, "```");
  expect(shown(view)).toBe("```js\nlet a = 1\n```|\nAfter");
  const empty = viewOf("```js\n|\n```");
  type(empty, "```");
  expect(shown(empty)).toBe("```js\n\n```|");
});

test("``` that closes a block left open, or follows text, is just typed", () => {
  const closing = viewOf("```js\nlet a = 1\n|");
  type(closing, "```");
  expect(shown(closing)).toBe("```js\nlet a = 1\n```|");
  const inText = viewOf("Some |");
  type(inText, "```");
  expect(shown(inText)).toBe("Some ```|");
});

test("codeBlocks returns the same list for the same state and tree, never a stale one", () => {
  const state = EditorState.create({ doc: "```python\nx = 1\n```\n\ntext\n", extensions: [markdown()] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  const a = codeBlocks(state, tree);
  expect(codeBlocks(state, tree)).toBe(a);
  expect(a).toHaveLength(1);
  expect(a[0].language).toBe("python");
  expect(a[0].code).toBe("x = 1");
  expect(a[0].closed).toBe(true);

  // An edited state walks again and sees the change.
  const edited = state.update({ changes: { from: 15, insert: " + 1" } }).state;
  const b = codeBlocks(edited, ensureSyntaxTree(edited, edited.doc.length, 5000)!);
  expect(b).not.toBe(a);
  expect(b[0].code).toBe("x = 1 + 1");

  // An explicit tree that doesn't cover the doc gives its own answer (the
  // still-open fence) and doesn't poison the full tree's.
  const partial = markdown().language.parser.parse(state.sliceDoc(0, 5));
  const partialBlocks = codeBlocks(state, partial);
  expect(partialBlocks).not.toBe(a);
  expect(partialBlocks).toHaveLength(1);
  expect(partialBlocks[0].closed).toBe(false);
  expect(codeBlocks(state, tree)).toEqual(a);
});
