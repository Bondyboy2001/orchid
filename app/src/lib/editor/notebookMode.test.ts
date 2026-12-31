import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { cells, setBlockLanguage } from "./cells";
import { cellHooks, cellsShown } from "./cellsShown";
import { notebookMode } from "./notebookMode";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramLink: () => {}, diagramFails: () => false, diagramError: () => null }));

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const FRONT = "---\nlanguage: python\n---\n";
const fence = (code: string) => `\`\`\`python\n${code}\n\`\`\``;

async function editor(doc: string) {
  const backend = new MockBackend({ "s.notebook": doc });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const path = "s.notebook";
  const hooks = {
    notebook: () => books.get(path),
    runs: (f: string) => books.runs(f),
    run: () => 0,
    stop: () => {},
    clear: () => {},
    mediaUrl: (p: string) => p,
    reactive: () => true,
  };
  const state = parsed(EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM, obsidian] }), cellHooks.of(hooks as never), cellsShown.of(true), cells, notebookMode],
  }));
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return view;
}

const type = (view: EditorView, at: number, insert: string, caret = insert.length, userEvent = "input.type") =>
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + caret }, userEvent });

describe("edits outside the cells' code", () => {
  test("typed with the caret on the hidden frontmatter goes just after it", async () => {
    const view = await editor(`${FRONT}\n${fence("x = 1")}`);
    type(view, 0, "#");
    type(view, view.state.selection.main.head, " Title");
    expect(view.state.doc.toString()).toBe(`${FRONT}# Title\n${fence("x = 1")}`);
  });

  test("…on a line of its own when a cell follows the frontmatter at once", async () => {
    const view = await editor(`${FRONT}${fence("x = 1")}`);
    type(view, 0, "()", 1);
    expect(view.state.doc.toString()).toBe(`${FRONT}()\n${fence("x = 1")}`);
    expect(view.state.selection.main.head).toBe(FRONT.length + 1);
  });

  test("the prose around the cells is edited as a note's", async () => {
    const doc = `${FRONT}\n# Sums\n\n${fence("x = 1")}\n\nAfter.\n`;
    const view = await editor(doc);
    type(view, doc.indexOf("Sums") + 4, " and more");
    let now = view.state.doc.toString();
    type(view, now.indexOf("After.") + 6, "\nNext line");
    now = view.state.doc.toString();
    // On the blank line between the heading and the cell.
    type(view, now.indexOf("\n\n```") + 1, "Before the cell");
    expect(view.state.doc.toString()).toBe(`${FRONT}\n# Sums and more\nBefore the cell\n${fence("x = 1")}\n\nAfter.\nNext line\n`);
  });

  test("Backspace at a cell's start, or on the line after it, leaves its fences", async () => {
    const doc = `${FRONT}\n${fence("x = 1")}\nAfter.`;
    const view = await editor(doc);
    const code = doc.indexOf("x = 1");
    view.dispatch({ changes: { from: code - 1, to: code }, userEvent: "delete.backward" });
    const after = doc.indexOf("After.");
    view.dispatch({ changes: { from: after - 1, to: after }, userEvent: "delete.backward" });
    view.dispatch({ changes: { from: after - 4, to: after + 2 }, userEvent: "delete.selection" });
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("a lone fence typed in the prose is refused, a whole block pasted becomes a cell", async () => {
    const doc = `${FRONT}\n${fence("x = 1")}\n\nAfter.\n`;
    const view = await editor(doc);
    const at = doc.indexOf("After.") + 6;
    type(view, at, "\n```");
    expect(view.state.doc.toString()).toBe(doc);
    type(view, at, `\n\n${fence("y = 2")}`, 0, "input.paste");
    expect(view.state.doc.toString()).toBe(`${FRONT}\n${fence("x = 1")}\n\nAfter.\n\n${fence("y = 2")}\n`);
  });

  test("a deletion from the prose into a cell is refused, one taking whole cells isn't", async () => {
    const doc = `${FRONT}\nA\n\n${fence("x = 1")}\n\nB\n\n${fence("y = 2")}\n`;
    const view = await editor(doc);
    view.dispatch({ changes: { from: doc.indexOf("A"), to: doc.indexOf("= 1") }, userEvent: "delete.cut" });
    expect(view.state.doc.toString()).toBe(doc);
    view.dispatch({ changes: { from: doc.indexOf("A"), to: doc.indexOf("B") + 1 }, userEvent: "delete.cut" });
    expect(view.state.doc.toString()).toBe(`${FRONT}\n\n\n${fence("y = 2")}\n`);
  });
});

describe("edits across cells", () => {
  test("deleting from one cell's code to another's merges them", async () => {
    const doc = `${FRONT}\n${fence("a = 1")}\n\n${fence("b = 2")}`;
    const view = await editor(doc);
    view.dispatch({ changes: { from: doc.indexOf("= 1"), to: doc.indexOf("= 2") }, userEvent: "delete.cut" });
    expect(view.state.doc.toString()).toBe(`${FRONT}\n${fence("a = 2")}`);
  });

  test("whole cells selected with what's around them are cut", async () => {
    const doc = `${FRONT}\n${fence("a = 1")}\n\n${fence("b = 2")}\n\n${fence("c = 3")}`;
    const view = await editor(doc);
    const from = doc.indexOf("```python\nb");
    view.dispatch({ changes: { from: from - 2, to: doc.indexOf("```python\nc") - 2 }, userEvent: "delete.cut" });
    expect(view.state.doc.toString()).toBe(`${FRONT}\n${fence("a = 1")}\n\n${fence("c = 3")}`);
  });

  test("everything deleted keeps the frontmatter and one empty cell", async () => {
    const doc = `${FRONT}\n${fence("a = 1")}\n\n${fence("b = 2")}`;
    const view = await editor(doc);
    view.dispatch({ changes: { from: 0, to: doc.length }, userEvent: "delete.selection" });
    expect(view.state.doc.toString()).toBe(`${FRONT}${fence("")}`);
    expect(view.state.selection.main.head).toBe(`${FRONT}\`\`\`python\n`.length);
  });

  test("everything replaced by pasted cells keeps the frontmatter", async () => {
    const doc = `${FRONT}\n${fence("a = 1")}`;
    const view = await editor(doc);
    view.dispatch({ changes: { from: 0, to: doc.length, insert: fence("z = 9") }, userEvent: "input.paste" });
    expect(view.state.doc.toString()).toBe(`${FRONT}${fence("z = 9")}`);
  });
});

describe("a block that doesn't run", () => {
  test.each(["toml", "json", "text", "made-up"])("```%s is a cell: its fences hidden, no run button", async (language) => {
    const view = await editor(`${FRONT}\n\`\`\`${language}\na = 1\n\`\`\`\n`);
    expect(view.contentDOM.textContent).not.toContain("```");
    expect(view.dom.querySelector(".cell-language")).not.toBeNull();
    expect(view.dom.querySelector(".cell-run")).toBeNull();
  });

  test("a cell made TOML stays one, made Mermaid is a diagram's block, and back", async () => {
    const doc = `${FRONT}\n${fence("a = 1")}\n`;
    const view = await editor(doc);
    const at = doc.indexOf("```");
    setBlockLanguage(view, at, "toml");
    expect(view.state.doc.toString()).toContain("```toml\na = 1");
    expect(view.contentDOM.textContent).not.toContain("```");
    setBlockLanguage(view, at, "mermaid");
    expect(view.contentDOM.textContent).toContain("```mermaid");
    setBlockLanguage(view, at, "python");
    expect(view.contentDOM.textContent).not.toContain("```");
  });
});

describe("a cell's box", () => {
  const ends = (view: EditorView) => ({
    first: [...view.contentDOM.querySelectorAll(".cm-codeblock-first")].map((l) => l.textContent),
    last: [...view.contentDOM.querySelectorAll(".cm-codeblock-last")].map((l) => l.textContent),
  });

  test("closes on the new last line after Enter at the end of the code", async () => {
    const doc = `${FRONT}\n${fence("my_dog.sit()")}\n`;
    const view = await editor(doc);
    type(view, doc.indexOf("sit()") + 5, "\n");
    type(view, view.state.selection.main.head, "my_dog.roll_over()");
    type(view, view.state.selection.main.head, "\n");
    expect(ends(view)).toEqual({ first: ["my_dog.sit()"], last: [""] });
  });

  test("closes on the line above once the last line is joined to it", async () => {
    const doc = `${FRONT}\n${fence("a = 1\nb = 2")}\n`;
    const view = await editor(doc);
    const at = doc.indexOf("\nb = 2");
    view.dispatch({ changes: { from: at, to: at + 1 }, userEvent: "delete.backward" });
    expect(ends(view)).toEqual({ first: ["a = 1b = 2"], last: ["a = 1b = 2"] });
  });
});
