// Random edits on the real editor (live preview, tables, folds, cells): nothing
// may throw, and undoing everything must give back the text it started from.
// The same seed makes the same edits, so a failure can be replayed.
// `ORCHID_FUZZ_SEEDS=2000 npx vitest run src/lib/editor/fuzz.test.ts` looks harder.
import { redo, undo } from "@codemirror/commands";
import { foldAll, unfoldAll } from "@codemirror/language";
import { EditorSelection, EditorState, type EditorStateConfig } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import type { ViewMode } from "../state/workspace.svelte";
import { editorExtensions, loadLanguages, setViewMode } from "./setup";
import { parsed, random, stubLayout } from "./testing";

vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramLink: () => {}, diagramSize: () => null, diagramFails: () => false, diagramError: () => null }));

beforeAll(stubLayout);
// Asked for by the editors, it would still be loading after the last test.
afterAll(async () => void (await loadLanguages()));

const NOTE = `---
title: Seed
tags: [a, b]
---

# Heading one

Some **bold**, *italic*, ~~gone~~, \`code\`, ==marked== and a [link](https://a.b/c).
A [[Wiki link|alias]], ![[Embed.png]], #tag and a footnote[^1], with $x^2$ inline.

## Folded heading

- one
  - nested
- [ ] to do
- [x] done

1. first
2. second

> quote
> second line

> [!note] A callout
> Inside it

| A | B |
|---|:-:|
| 1 | 2 |
| 3 | 4 |

$$
\\int_0^1 x\\,dx
$$

\`\`\`python
print("hello")
\`\`\`

\`\`\`mermaid
graph TD
\`\`\`

<div>html</div>

---

[^1]: The footnote.
`;

const NOTEBOOK = `Prose above.

\`\`\`python
x = 1
\`\`\`

More prose.

\`\`\`julia
y = 2
\`\`\`
`;

const TEXT = [
  "a", " ", "\n", "\n\n", "word", "😀", "👍🏽", "é", "中文", "#", "# ", "## Title\n", "- ", "- [ ] ", "1. ", "> ", "> [!tip] x\n",
  "**", "*", "_", "~~", "`", "```", "```python\n", "```\n", "~~~\n", "$", "$$", "$$\n", "\\", "[[", "]]", "![[", "[", "](", ")", "[^1]", "[^1]: note\n",
  "|", "| a | b |\n", "|---|---|\n", "| 1 |\n", "---\n", "<div>", "</div>", "<!-- ", " -->", "#tag ", "==", "\t", "  ",
];

type Pick = (n: number) => number;

/** `at`, or just before it if it would split an emoji. */
function unsplit(view: EditorView, at: number) {
  const before = at ? view.state.doc.sliceString(at - 1, at).charCodeAt(0) : 0;
  return before >= 0xd800 && before < 0xdc00 ? at - 1 : at;
}

const place = (view: EditorView, pick: Pick) => unsplit(view, pick(view.state.doc.length + 1));

function range(view: EditorView, pick: Pick) {
  const from = place(view, pick);
  return { from, to: unsplit(view, Math.min(view.state.doc.length, from + pick(40))) };
}

const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);

/** Each as CodeMirror's keymaps name it; none runs a cell or uses the clipboard. */
const KEYS = [
  "Enter", "Enter", "Backspace", "Backspace", "Delete", "Tab", "Shift-Tab", "Escape", "Escape",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Shift-ArrowUp", "Shift-ArrowDown", "Shift-ArrowLeft", "Shift-ArrowRight",
  "Home", "End", "Mod-a", "Mod-d", "Mod-Backspace", "Mod-Delete", "Alt-Backspace", "Alt-Delete", "Mod-ArrowUp", "Mod-ArrowDown",
  "Alt-ArrowUp", "Alt-ArrowDown", "Shift-Alt-ArrowUp", "Shift-Alt-ArrowDown", "Shift-Mod-k", "Mod-Alt-ArrowUp", "Mod-Alt-ArrowDown", "Shift-Mod-l", "Mod-i", "Mod-b",
  "a", "b",
];

/** Press `combo` as a real key press reaches the editor. */
function press(view: EditorView, combo: string) {
  const parts = combo.split("-");
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const mod = mods.has("Mod");
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: mods.has("Shift"), altKey: mods.has("Alt"), metaKey: mod && mac, ctrlKey: mod && !mac, bubbles: true, cancelable: true }));
}

const TYPED = ["(", ")", "[", "]", "{", "}", '"', "'", "`", "$", "*", "_", "~", "=", "#", ">", "-", "|", "\\", " ", "x", "é", "😀"];

/** Type `text` the way the keyboard does, through the editor's input handlers. */
function type(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

const text = (pick: Pick) => TEXT[pick(TEXT.length)];
const MODES: ViewMode[] = ["edit", "raw", "edit", "read"];

type Action = (view: EditorView, pick: Pick) => void;

function insertAt(view: EditorView, pick: Pick) {
  const at = place(view, pick);
  view.dispatch({ changes: { from: at, insert: text(pick) }, selection: { anchor: at }, userEvent: "input.type" });
}

function selectTwo(view: EditorView, pick: Pick) {
  const { from, to } = range(view, pick);
  const other = place(view, pick);
  view.dispatch({ selection: EditorSelection.create([EditorSelection.range(from, to), EditorSelection.cursor(other)].sort((a, b) => a.from - b.from).filter((r, i, all) => i === 0 || r.from > all[i - 1].to)) });
}

const switchMode: Action = (view, pick) => setViewMode(view, MODES[pick(MODES.length)]);
const pressAny: Action = (view, pick) => press(view, KEYS[pick(KEYS.length)]);
const typeAny: Action = (view, pick) => type(view, TYPED[pick(TYPED.length)]);

/** What a user could do, repeated to say how often. The order is part of what a seed replays. */
const ACTIONS: Action[] = [
  insertAt, insertAt, insertAt, insertAt,
  (view, pick) => view.dispatch({ changes: range(view, pick), userEvent: "delete" }),
  (view, pick) => view.dispatch({ changes: { ...range(view, pick), insert: text(pick) + text(pick) }, userEvent: "input.paste" }),
  (view, pick) => view.dispatch({ selection: { anchor: place(view, pick) } }),
  selectTwo,
  (view) => undo(view),
  (view) => redo(view),
  (view, pick) => (pick(2) ? foldAll : unfoldAll)(view),
  switchMode,
  pressAny, pressAny, pressAny, pressAny, pressAny, pressAny, pressAny, pressAny,
  typeAny, typeAny, typeAny,
  switchMode,
];

/** A real note editor, and what it would have logged. */
async function mounted(doc: string, { mode, selection }: { mode?: ViewMode; selection?: EditorStateConfig["selection"] } = {}) {
  const errors: unknown[] = [];
  const backend = new MockBackend({});
  await backend.openVault("/mock/V");
  const extensions = [
    editorExtensions({ backend, notes: () => [], path: () => "a.md", onFollow: () => {} }, mode),
    EditorView.exceptionSink.of((e) => errors.push(e)),
  ];
  const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions, selection })), parent: document.body });
  return { view, errors };
}

test.each<ViewMode[]>([["edit", "read"], ["edit", "raw"], ["read", "edit"], ["raw", "edit"], ["read", "raw"]])("switching from %s to %s reports no error", async (first, then) => {
  const { view, errors } = await mounted(NOTE, { mode: first });
  setViewMode(view, then);
  view.destroy();
  expect(errors).toEqual([]);
});

test.each([
  ["an embed", "start\n\n![[a\nb]] end\n"],
  ["a wikilink", "start\n\n[[a\nb]] end\n"],
  ["a reference link", "start\n\n[a][b\nc] end\n"],
  ["an image", "start\n\n![a\nb](c.png) end\n"],
  ["inline maths", "start\n\n$a\nb$ end\n"],
])("%s split over two lines doesn't stop the editor", async (_, doc) => {
  const { view, errors } = await mounted("");
  view.dispatch({ changes: { from: 0, insert: doc }, selection: { anchor: 0 } });
  view.dispatch({ changes: { from: 0, insert: "x" } });
  view.destroy();
  expect(errors).toEqual([]);
});

test("a measurement left over from a key press survives a switch to raw view", async () => {
  const { view, errors } = await mounted("```python\nprint(1)\n```\n", { selection: { anchor: 12 } });
  view.dispatch({ selection: { anchor: 13 } });
  setViewMode(view, "raw");
  (view as unknown as { measure(): void }).measure();
  view.destroy();
  expect(errors).toEqual([]);
});

test.each([
  ["down", "Alt-ArrowDown", "a\nb\nc\nd", [0, 7]],
  ["up", "Alt-ArrowUp", "a\nb\nc\nd", [0, 7]],
])("moving lines %s with a cursor already at that end of the note reports no error", async (_, key, doc, [one, two]) => {
  const { view, errors } = await mounted(doc, { selection: EditorSelection.create([EditorSelection.cursor(one), EditorSelection.cursor(two)], 1) });
  press(view, key);
  view.destroy();
  expect(errors).toEqual([]);
});

test("typing still works after the text around a selection is replaced", async () => {
  const { view } = await mounted("abcdefgh", { selection: { anchor: 3, head: 5 } });
  view.dispatch({ changes: { from: 1, to: 7, insert: "xy" } });
  const { from, to } = view.state.selection.main;
  expect(from).toBeLessThanOrEqual(to);
  view.dispatch(view.state.replaceSelection("z"));
  expect(view.state.doc.toString()).toBe("axyzh");
  view.destroy();
});

const SEEDS = Number(process.env.ORCHID_FUZZ_SEEDS ?? 25);
const STEPS = 60;

describe.each([
  { path: "a.md", doc: NOTE, withCells: false },
  { path: "a.notebook", doc: NOTEBOOK, withCells: true },
])("random edits in $path", ({ path, doc, withCells }) => {
  test("never throw, and undo gets back to the start", async () => {
    const backend = new MockBackend({ [path]: doc });
    await backend.openVault("/mock/V");
    const books = new Notebooks(backend);
    await books.load();
    for (let seed = 1; seed <= SEEDS; seed++) {
      const pick = random(seed);
      const errors: unknown[] = [];
      const extensions = [
        editorExtensions({ backend, notes: () => [], path: () => path, onFollow: () => {}, ...(withCells ? { cells: books } : {}) }),
        EditorView.exceptionSink.of((e) => errors.push(e)),
      ];
      const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions })), parent: document.body });
      const where = (at: number | string) => `seed ${seed}, step ${at}\n${view.state.doc}`;
      try {
        for (let i = 0; i < STEPS; i++) {
          try {
            ACTIONS[pick(ACTIONS.length)](view, pick);
          } catch (e) {
            throw new Error(`${where(i)}\n${(e as Error).stack}`, { cause: e });
          }
          expect(errors, where(i)).toEqual([]);
        }
        setViewMode(view, "edit"); // the reading view can't undo
        while (redo(view)); // the steps' own undos can be left to redo
        const end = view.state.doc.toString();
        while (undo(view));
        expect(view.state.doc.toString(), where("undo")).toBe(doc);
        while (redo(view));
        expect(view.state.doc.toString(), where("redo")).toBe(end);
        expect(errors, where("end")).toEqual([]);
      } finally {
        view.destroy();
      }
    }
  }, Math.max(60_000, SEEDS * 400));
});
