import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { type DecorationSet, EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { describe, expect, test } from "vitest";
import { editStaysInline } from "./inlineEdit";
import { blockDecorations, rendering } from "./livePreview";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

const NOTE = [
  "---",
  "title: x",
  "---",
  "# Heading",
  "",
  "A paragraph with $x$ and [[link]].",
  "Its second line.",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "$$",
  "a + b",
  "$$",
  "",
  "- item",
  "  - nested",
  "",
  "> quote",
  "",
  "```js",
  "let x = 1",
  "```",
  "",
  "## Next",
  "",
  "Last paragraph.",
].join("\n");

const stateFor = (doc: string) => parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), rendering] }));

/** The block decorations a state shows, comparable. */
function blocks(state: EditorState): string[] {
  const sets = state.facet(EditorView.decorations).filter((d): d is DecorationSet => typeof d !== "function");
  return sets.flatMap((set) => describe_(set));
}
function describe_(set: DecorationSet): string[] {
  const out: string[] = [];
  set.between(0, 1e9, (from, to, d) => void out.push(`${from}-${to} ${d.spec.widget?.constructor.name ?? "hide"} ${JSON.stringify(d.spec.widget?.tex ?? d.spec.widget?.source ?? "")}`));
  return out;
}

describe("editStaysInline", () => {
  test("typing in a paragraph or heading stays inline; new lines and new blocks don't", () => {
    const s = stateFor(NOTE);
    const at = (text: string) => NOTE.indexOf(text);
    const edit = (from: number, insert: string, to = from) => editStaysInline(s.update({ changes: { from, to, insert } }));
    expect(edit(at("paragraph with"), "x")).toBe(true);
    expect(edit(at("Heading"), "Big ")).toBe(true);
    expect(edit(at("Its second"), "\n")).toBe(false);
    // In a list or quote, and at a line's end, as well.
    expect(edit(at("item"), "x")).toBe(true);
    expect(edit(at("nested") + "nested".length, "x")).toBe(true);
    expect(edit(at("quote") + "quote".length, "x")).toBe(true);
    expect(edit(at("Last paragraph.") + "Last paragraph.".length, "x")).toBe(true);
    // A list item's text that becomes a nested list, or a heading, changes the blocks.
    expect(edit(at("nested"), "- ")).toBe(false);
    expect(edit(at("item"), "# ")).toBe(false);
    expect(edit(at("a + b"), "x")).toBe(false);
    // The paragraph's last line becomes a table's header: the blocks change.
    expect(edit(at("Last paragraph."), "| a |\n| - |\n")).toBe(false);
  });

  test("block decorations moved through random edits match a rebuild", () => {
    let seed = 7;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    const chars = ["a", " ", "|", "$", "-", "#", "`", ">", "\n", "x", "[", "]", "="];
    let state = stateFor(NOTE);
    for (let i = 0; i < 600; i++) {
      const pos = random(state.doc.length + 1);
      const del = random(4) === 0 && pos < state.doc.length;
      const insert = del ? "" : chars[random(chars.length)];
      state = state.update({ changes: { from: pos, to: del ? pos + 1 : pos, insert }, selection: { anchor: pos + insert.length } }).state;
      expect(blocks(state), `edit ${i}`).toEqual(describe_(blockDecorations(state)));
    }
  });
});
