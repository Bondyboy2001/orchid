import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { highlightTree } from "@lezer/highlight";
import { editorExtensions, ensureSearch, preloadLanguages, setViewMode } from "./setup";
import { foldMarker, sourceExtensions } from "./sourceSetup";
import { languages } from "./languages";
import { codeHighlight, orchidHighlight } from "./theme";
import type { ViewMode } from "../state/workspace.svelte";
import { previewHooks } from "./livePreview";
import { parsed } from "./testing";

const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
const views: EditorView[] = [];
// jsdom has no layout; CodeMirror's rAF measure reads Range rects.
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function editor(doc: string, mode?: ViewMode, onFollow: (target: string) => void = () => {}) {
  const deps = { backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: (l: { target: string }) => onFollow(l.target) };
  const extensions = editorExtensions(deps, mode);
  const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions })), parent: document.body });
  views.push(view);
  return view;
}

/** Press ⌘`key` (Ctrl off the Mac, as CodeMirror's "Mod") in the editor; true if it was handled. */
function press(v: EditorView, key: string, { shift = false, alt = false } = {}) {
  const e = new KeyboardEvent("keydown", { key, metaKey: mac, ctrlKey: !mac, shiftKey: shift, altKey: alt, bubbles: true, cancelable: true });
  v.contentDOM.dispatchEvent(e);
  return e.defaultPrevented;
}

describe("editor keys", () => {
  test("⌘[ and ⌘] are left to Go back / Go forward (not indent)", () => {
    const v = editor("  indented");
    expect(press(v, "[")).toBe(false);
    expect(press(v, "]")).toBe(false);
    expect(v.state.doc.toString()).toBe("  indented");
  });

  test("⌘F (and ⌘G) are handled by the editor, so the app's own shortcut handler leaves them", async () => {
    const v = editor("find me");
    expect(press(v, "f")).toBe(true);
    await vi.waitFor(() => expect(v.dom.querySelector(".cm-panels-bottom .cm-find")).not.toBeNull()); // in a bar along the bottom
  });

  test("the find and replace fields don't autocorrect or capitalise what's typed", async () => {
    const v = editor("find me");
    press(v, "f");
    await vi.waitFor(() => expect(v.dom.querySelectorAll(".cm-find input")).toHaveLength(2));
    const fields = [...v.dom.querySelectorAll<HTMLInputElement>(".cm-find input")];
    for (const field of fields) {
      expect(field.getAttribute("autocorrect")).toBe("off");
      expect(field.getAttribute("autocapitalize")).toBe("off");
      expect(field.spellcheck).toBe(false);
    }
  });
});

describe("the servers of a note's code blocks", () => {
  test("others start as the note opens, Rust's once the caret is put in a Rust block", async () => {
    vi.useFakeTimers();
    try {
      const doc = "words\n\n```python\nx = 1\n```\n\n```rs\nlet a = 1;\n```\n";
      const asked: string[] = [];
      const backend = new MockBackend({});
      backend.lspServer = async (_path, language) => (asked.push(language!), null);
      const cells = new Notebooks(backend);
      const deps = { backend, notes: () => [], path: () => "a.md", onFollow() {}, cells };
      const v = new EditorView({ state: parsed(EditorState.create({ doc, extensions: editorExtensions(deps) })), parent: document.body });
      views.push(v);
      await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(asked).toEqual(["python"]));
      const inRust = { anchor: doc.indexOf("a = 1;") };
      v.dispatch({ selection: inRust }); // Orchid's own move, as a restored tab's
      v.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" }); // the user's, in the words
      await vi.advanceTimersByTimeAsync(1500);
      expect(asked).toEqual(["python"]);
      v.dispatch({ selection: inRust, userEvent: "select.pointer" });
      await vi.waitFor(() => expect(asked).toEqual(["python", "rs"]));
      v.dispatch({ changes: { from: inRust.anchor, insert: "b" }, userEvent: "input.type" });
      await vi.advanceTimersByTimeAsync(1500);
      expect(asked.filter((l) => l === "rs")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("typing in a note", () => {
  test("nothing is capitalised for you: `print` stays `print`, in a code block too", () => {
    const v = editor("```python\nprint('hello')\n```");
    // The webview capitalises a sentence's first word only when asked to.
    expect(v.contentDOM.getAttribute("autocapitalize")).toBe("off");
    // Spelling correction is still the note's (prose is what it's for).
    expect(v.contentDOM.getAttribute("autocorrect")).toBe("on");
  });

  test("pressing Enter inside a bullet in a loose list creates the next bullet without an extra blank line", () => {
    const doc = "- First item.\n\n- Second sentence. Third sentence.";
    const v = editor(doc);
    const split = doc.indexOf("Third");
    v.dispatch({ selection: { anchor: split } });
    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    v.contentDOM.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(v.state.doc.toString()).toBe("- First item.\n\n- Second sentence.\n- Third sentence.");
    expect(v.state.selection.main.head).toBe("- First item.\n\n- Second sentence.\n- ".length);
  });

  test("pressing Enter inside an ordered loose list does not insert a blank line", () => {
    const doc = "1. First\n\n2. Second part";
    const v = editor(doc);
    v.dispatch({ selection: { anchor: doc.indexOf("part") } });
    v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(v.state.doc.toString()).toBe("1. First\n\n2. Second\n3. part");
  });
});

describe("Tab and Enter in lists and quotes", () => {
  /** `doc` (its caret or selection marked by `|`) after pressing `keys`. */
  function typed(doc: string, ...keys: string[]) {
    const from = doc.indexOf("|");
    const to = doc.lastIndexOf("|");
    const v = editor(doc.replaceAll("|", ""));
    v.dispatch({ selection: { anchor: from, head: to > from ? to - 1 : from } });
    for (const key of keys) {
      const shiftKey = key.startsWith("Shift-");
      v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: key.replace("Shift-", ""), shiftKey, bubbles: true, cancelable: true }));
    }
    return v.state.doc.toString();
  }

  test("a list tabbed under a paragraph goes on and ends as any list", () => {
    expect(typed("text:\n|- one\n- two|", "Tab")).toBe("text:\n    - one\n    - two");
    expect(typed("text:\n|- one\n- two|", "Tab", "Shift-Tab")).toBe("text:\n- one\n- two");
    expect(typed("text:\n    - one|", "Enter")).toBe("text:\n    - one\n    - ");
    expect(typed("text:\n    - one|", "Enter", "Enter")).toBe("text:\n    - one\n");
    expect(typed("text:\n    1. one|\n    2. two", "Enter")).toBe("text:\n    1. one\n    2. \n    3. two");
  });

  test("a quote's or callout's lines are indented inside it", () => {
    expect(typed("> - a\n> - b|", "Tab")).toBe("> - a\n>     - b");
    expect(typed("> [!note] T\n> |- a\n> - b|", "Tab")).toBe("> [!note] T\n>     - a\n>     - b");
    expect(typed("> [!note] T\n> |- a\n> - b|", "Tab", "Shift-Tab")).toBe("> [!note] T\n> - a\n> - b");
    expect(typed("> > - a\n> > - b|", "Tab")).toBe("> > - a\n> >     - b");
    expect(typed("> [!note] T|\n> a", "Tab")).toBe("> [!note] T\n> a");
    expect(typed("|- a\n\n> - b|", "Tab")).toBe("    - a\n    \n>     - b");
    expect(typed("> - a\n>   - b|", "Shift-Tab")).toBe("> - a\n> - b");
  });
});

describe("source files", () => {
  test("the cursor's line is highlighted only while nothing is selected, so it can't wash a selection out", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "one\ntwo", extensions: sourceExtensions(() => "a.json") }), parent: document.body });
    views.push(view);
    expect(view.dom.classList.contains("cm-selecting")).toBe(false);
    view.dispatch({ selection: { anchor: 0, head: 7 } });
    expect(view.dom.classList.contains("cm-selecting")).toBe(true);
    view.dispatch({ selection: { anchor: 2 } });
    expect(view.dom.classList.contains("cm-selecting")).toBe(false);
  });
});

// ⌥⌘↑ / ⌥⌘↓ need layout: e2e/app.spec.ts.
describe("several cursors", () => {
  function source(doc: string) {
    const view = new EditorView({ state: EditorState.create({ doc, extensions: sourceExtensions(() => "a.py") }), parent: document.body });
    views.push(view);
    return view;
  }
  const type = (v: EditorView, text: string) => v.dispatch(v.state.replaceSelection(text));

  test.each([["note", editor], ["source file", source]] as const)("in a %s, ⌘D adds the next match of the word to the selection", async (_, make) => {
    const v = make("cat dog cat");
    v.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(press(v, "d")).toBe(true);
    await vi.waitFor(() => expect(v.state.selection.ranges.map((r) => [r.from, r.to])).toEqual([[0, 3], [8, 11]]));
    type(v, "fox");
    expect(v.state.doc.toString()).toBe("fox dog fox");
  });
});

describe("views", () => {
  const doc = "## Heading **bold**\n[[Other]] and *it*";
  /** The text on screen, without the heading's fold marker. */
  const shown = (v: EditorView) => v.contentDOM.textContent?.replace(/[⌄›]/g, "");

  test("editing a heading reveals its level prefix anywhere on the line and emphasis under the caret", () => {
    const v = editor(doc);
    // Just opened, the cursor's line shows rendered too: no `##` on the title.
    expect(shown(v)).toBe("Heading boldOther and it");
    v.dispatch({ selection: { anchor: 0 }, userEvent: "select" });
    expect(shown(v)).toBe("## Heading boldOther and it");
    v.dispatch({ selection: { anchor: doc.indexOf("bold") }, userEvent: "select" });
    expect(shown(v)).toBe("## Heading **bold**Other and it");
    expect(v.state.readOnly).toBe(false);
  });

  test("reading view renders every line, the cursor's too, and can't be typed in", () => {
    const v = editor(doc, "read");
    v.dispatch({ selection: { anchor: doc.indexOf("bold") }, userEvent: "select" });
    expect(shown(v)).toBe("Heading boldOther and it");
    expect(v.state.readOnly).toBe(true);
    expect(v.contentDOM.getAttribute("contenteditable")).toBe("false");
    expect(v.dom.classList).toContain("cm-reading");
  });

  test("raw view shows the Markdown as written, in monospace", () => {
    const v = editor(doc, "raw");
    expect(shown(v)).toBe("## Heading **bold**[[Other]] and *it*");
    expect(v.dom.classList).toContain("cm-raw");
    expect(v.dom.querySelector(".cm-h2")).toBeNull();
  });

  test("an open editor switches views, keeping its undo history", () => {
    const v = editor(doc);
    v.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input" });
    setViewMode(v, "raw");
    expect(shown(v)).toBe("x## Heading **bold**[[Other]] and *it*");
    setViewMode(v, "read");
    expect(shown(v)).toBe("x## Heading boldOther and it"); // "x##" is no longer a heading
    expect(v.state.readOnly).toBe(true);
    setViewMode(v, "edit");
    expect(v.state.readOnly).toBe(false);
    expect(press(v, "z")).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
  });
});

describe("source files", () => {
  test("long lines wrap, so zooming in never pushes text off the page", () => {
    const v = new EditorView({ state: EditorState.create({ doc: "x".repeat(500), extensions: sourceExtensions(() => "test.html") }), parent: document.body });
    views.push(v);
    expect(v.contentDOM.classList.contains("cm-lineWrapping")).toBe(true);
  });

  test("fold markers are drawn chevrons, one line tall, so they sit level with the line numbers", () => {
    for (const open of [true, false]) {
      const marker = foldMarker(open);
      expect(marker.querySelector("svg")).not.toBeNull();
      expect(marker.textContent).toBe(""); // no text glyph riding on its baseline
      expect(marker.classList.contains("open")).toBe(open);
    }
  });
});

test("markdown inside a code block gets code colours, not the note's bold and italics", () => {
  const doc = "**bold** and *it*\n\n~~~markdown\n**inner** and *x*\n~~~";
  const state = EditorState.create({ doc, extensions: editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: () => {} }) });
  const tree = ensureSyntaxTree(state, doc.length, 5000)!;
  const note: string[] = [];
  highlightTree(tree, orchidHighlight, (from, to) => note.push(doc.slice(from, to)));
  expect(note).toContain("bold");
  expect(note).toContain("it");
  expect(note).not.toContain("inner");
  expect(note).not.toContain("x");
  const [start, end] = [doc.indexOf("**inner"), doc.lastIndexOf("~~~")];
  const code: string[] = [];
  highlightTree(tree, codeHighlight, (from, to) => code.push(doc.slice(from, to)), start, end);
  expect(code).toEqual(["**", "**", "*", "*"]); // the fence's marks, muted
});

test("selecting text tints its other occurrences in source files, not in notes", async () => {
  const doc = "abc\nabc\n";
  const select = (extensions: Extension[]) => {
    const view = new EditorView({ state: EditorState.create({ doc, extensions, selection: { anchor: 0, head: 3 } }), parent: document.body });
    views.push(view);
    return view;
  };
  const sourceView = select(sourceExtensions(() => "a.py"));
  await vi.waitFor(() => expect(sourceView.contentDOM.querySelectorAll(".cm-selectionMatch").length).toBeGreaterThan(0));
  const noteView = select(editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: () => {} }));
  await ensureSearch(noteView, false);
  expect(noteView.contentDOM.querySelectorAll(".cm-selectionMatch").length).toBe(0);
});

test("a ![[wiki embed]] finds its file by vault path, not beside the note (as in Obsidian)", async () => {
  // notes/img/pic.png is in the note's folder, which would win a match by name
  const files = { "notes/img/a.md": "", "img/pic.png": "png", "notes/img/pic.png": "png", "notes/img/up.png": "png" };
  const backend = new MockBackend(files);
  await backend.openVault("/v");
  const state = EditorState.create({ extensions: editorExtensions({ backend, notes: () => [], path: () => "notes/img/a.md", onFollow: () => {} }) });
  const { embedUrl } = state.facet(previewHooks)!;
  expect(await embedUrl("img/pic.png", "wiki")).toBe(backend.assetUrl("img/pic.png"));
  // ...unless written as a ./ or ../ path
  expect(await embedUrl("./pic.png", "wiki")).toBe(backend.assetUrl("notes/img/pic.png"));
  expect(await embedUrl("../img/up.png", "wiki")).toBe(backend.assetUrl("notes/img/up.png"));
  // A Markdown embed's path is relative to the note.
  expect(await embedUrl("pic.png", "markdown")).toBe(backend.assetUrl("notes/img/pic.png"));
});

test("an embed's URL is known at once once resolved, until files change", async () => {
  const backend = new MockBackend({ "a.md": "", "pic.png": "png" });
  await backend.openVault("/v");
  let filesVersion = 7;
  const deps = { backend, notes: () => [], path: () => "a.md", onFollow: () => {}, filesVersion: () => filesVersion };
  const { embedUrl, knownEmbedUrl } = EditorState.create({ extensions: editorExtensions(deps) }).facet(previewHooks)!;
  expect(knownEmbedUrl!("pic.png", "wiki")).toBeUndefined();
  expect(await embedUrl("pic.png", "wiki")).toBe(backend.assetUrl("pic.png"));
  expect(knownEmbedUrl!("pic.png", "wiki")).toBe(backend.assetUrl("pic.png"));
  expect(knownEmbedUrl!("pic.png", "markdown")).toBeUndefined();
  filesVersion++; // a file came, went or was renamed
  expect(knownEmbedUrl!("pic.png", "wiki")).toBeUndefined();
});

test("a text block isn't read as LaTeX, whose alias `tex` is in the word", async () => {
  const inside = async (fence: string) => {
    const doc = `\`\`\`${fence}\n$ cargo run 3\n\`\`\`\n`;
    await preloadLanguages(doc, "a.md", false);
    return ensureSyntaxTree(editor(doc).state, doc.length, 5000)!.resolveInner(doc.indexOf("cargo") + 1, 1).name;
  };
  for (const plain of ["text", "txt", "plaintext"]) expect(await inside(plain), plain).toBe("CodeText");
  expect(await inside("latex")).not.toBe("CodeText");
});

test("a note's code languages, or a source file's, load before its editor draws", async () => {
  const note = "Text\n\n```rust\nfn main() {}\n```\n\n> ```go\n> package main\n> ```\n";
  const waiting = preloadLanguages(note, "a.md", false);
  expect(waiting).not.toBeNull();
  await waiting;
  for (const name of ["Rust", "Go"]) expect(languages.find((l) => l.name === name)!.support, name).toBeDefined();
  // Nothing left to load: nothing to wait for.
  expect(preloadLanguages(note, "a.md", false)).toBeNull();
  expect(preloadLanguages("plain text, no code", "a.md", false)).toBeNull();
  await preloadLanguages("", "build.sql", true);
  expect(languages.find((l) => l.name === "SQL")!.support, "SQL").toBeDefined();
});

test("python %%writefile blocks skip Python parsing for non-.py files but parse .py files", async () => {
  const txtDoc = "```python\n%%writefile alice.txt\nfor if in and or\n```\n";
  const pyDoc = "```python\n%%writefile helper.py\nfor x in items:\n    pass\n```\n";
  await preloadLanguages(pyDoc, "a.md", false);

  const txtView = editor(txtDoc);
  const pyView = editor(pyDoc);

  const txtPos = txtDoc.indexOf("for if");
  const pyPos = pyDoc.indexOf("for x");
  expect(ensureSyntaxTree(txtView.state, txtView.state.doc.length, 500)?.resolveInner(txtPos, 1).name).toBe("CodeText");
  expect(ensureSyntaxTree(pyView.state, pyView.state.doc.length, 500)?.resolveInner(pyPos, 1).name).toBe("for");
});

test("labelled Python writefile targets with quotes, append flags and implicit extensions", async () => {
  for (const [target, expected] of [['--append "two words.txt"', "CodeText"], ["helpers", "for"], ["pkg/helpers.py", "for"]]) {
    const doc = "```python\n# label\n%%writefile " + target + "\nfor x in items:\n    pass\n```\n";
    await preloadLanguages(doc, "a.md", false);
    const { state } = editor(doc);
    expect(ensureSyntaxTree(state, doc.length, 500)?.resolveInner(doc.indexOf("for x"), 1).name).toBe(expected);
  }
});

test("an address straight after a colon is an address, not an emoji code", () => {
  const tree = ensureSyntaxTree(editor("See:https://e.com/a(b)").state, 22, 1000)!;
  expect(tree.resolveInner(10, 1).name).toBe("URL");
});
