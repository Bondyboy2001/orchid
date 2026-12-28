// Dollars type in pairs, as brackets do: `$` gives `$|$`, and a second `$`
// in the empty pair gives display math: a block with the caret on its empty
// middle line at a line's start, `$$|$$` in a line of text. A `$` typed
// before a closing dollar steps over it, and a selection is wrapped. Not
// after a digit (a price), a backslash (an escaped dollar) or a word, nor in
// code.
import { syntaxTree } from "@codemirror/language";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { LITERAL, within } from "./notProse";
import { closers } from "./stringBrackets";

const NO_MATH = new Set([...LITERAL, "InlineCode", "Comment"]);

const inCode = (state: EditorState, pos: number) => within(syntaxTree(state), pos, -1, NO_MATH);

/** Before the text of a line: indent, list and quote markers. */
const LINE_START = /^\s*(?:(?:[-*+]|\d+[.)])\s+|>\s?)*$/;
/** That lead as the lines after it continue it: quote markers kept, list
 *  markers as spaces. */
const continuing = (lead: string) => lead.replace(/(?:[-*+]|\d+[.)])(?=\s)/g, (m) => " ".repeat(m.length));
/** Nothing (the line's start), a space or punctuation: where math can open. */
const opensAfter = (ch: string) => ch === "" || !/[\p{L}\p{N}\\$]/u.test(ch);
/** Outside a pair: nothing, a space or punctuation (not a letter or digit). */
const edge = (ch: string) => ch === "" || /[\s.,;:!?)\]}]/.test(ch);

/** The `$` input handler, not where `skip` says (code, a comment). */
export const dollarInput = (skip: (state: EditorState, pos: number) => boolean) => (view: EditorView, _from: number, _to: number, text: string): boolean => {
  if (text !== "$" || view.state.readOnly || view.composing) return false;
  const { state } = view;
  if (state.selection.ranges.some((r) => skip(state, r.head))) return false;
  const at = (a: number, b: number) => state.sliceDoc(Math.max(0, a), Math.min(state.doc.length, b));
  let handled = true;
  const tr = state.changeByRange((range) => {
    if (!range.empty) {
      return {
        changes: [{ from: range.from, insert: "$" }, { from: range.to, insert: "$" }],
        range: EditorSelection.range(range.anchor + 1, range.head + 1),
      };
    }
    const pos = range.head;
    const [prev, next] = [at(pos - 1, pos), at(pos, pos + 1)];
    // `$|$`, empty and just opened: display math.
    if (prev === "$" && next === "$" && opensAfter(at(pos - 2, pos - 1)) && at(pos + 1, pos + 2) !== "$") {
      const line = state.doc.lineAt(pos);
      const lead = state.sliceDoc(line.from, pos - 1);
      if (LINE_START.test(lead) && !state.sliceDoc(pos + 1, line.to).trim()) {
        const inside = continuing(lead);
        return { changes: { from: pos - 1, to: pos + 1, insert: `$$\n${inside}\n${inside}$$` }, range: EditorSelection.cursor(pos + 2 + inside.length) };
      }
      return { changes: { from: pos, insert: "$$" }, range: EditorSelection.cursor(pos + 1) };
    }
    // The closing dollar: step over it.
    if (next === "$") return { range: EditorSelection.cursor(pos + 1) };
    if (opensAfter(prev)) return { changes: { from: pos, insert: "$$" }, range: EditorSelection.cursor(pos + 1) };
    handled = false;
    return { range };
  });
  if (!handled) return false;
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input.type" });
  return true;
};

/** Backspace in an empty pair, `$|$` or `$$|$$`, takes a dollar from each
 *  side; in an empty block of math, it makes the block an empty pair again. */
export function deleteDollarPair(view: EditorView): boolean {
  const { state } = view;
  const main = state.selection.main;
  if (state.selection.ranges.length === 1 && main.empty) {
    const line = state.doc.lineAt(main.head);
    const [above, below] = [line.number > 1 && state.doc.line(line.number - 1), line.number < state.doc.lines && state.doc.line(line.number + 1)];
    const open = above && /^(\s*(?:(?:[-*+]|\d+[.)])\s+|>\s?)*)\$\$\s*$/.exec(above.text);
    if (open && below && /^[\s>]*$/.test(line.text) && main.head === line.to && /^[\s>]*\$\$\s*$/.test(below.text)) {
      const from = above.from + open[1].length;
      view.dispatch({ changes: { from, to: below.to, insert: "$$" }, selection: { anchor: from + 1 }, userEvent: "delete.backward", scrollIntoView: true });
      return true;
    }
  }
  const at = (a: number, b: number) => state.sliceDoc(Math.max(0, a), Math.min(state.doc.length, b));
  const pairs = state.selection.ranges.map((r) => {
    if (!r.empty) return null;
    const pos = r.head;
    const width = at(pos - 2, pos) === "$$" && at(pos, pos + 2) === "$$" ? 2 : 1;
    const ok = at(pos - 1, pos) === "$" && at(pos, pos + 1) === "$" && edge(at(pos - width - 1, pos - width)) && edge(at(pos + width, pos + width + 1));
    return ok ? { from: pos - 1, to: pos + 1 } : null;
  });
  if (pairs.some((p) => !p)) return false;
  view.dispatch(state.update({ changes: pairs.map((p) => p!), userEvent: "delete.backward", scrollIntoView: true }));
  return true;
}

export const mathPairs: Extension = [
  EditorView.inputHandler.of(dollarInput(inCode)),
  keymap.of([{ key: "Backspace", run: deleteDollarPair }]),
  // Brackets typed in math close before its closing dollar too (by default
  // only before a space, the line's end or a closing bracket).
  markdownLanguage.data.of({ closeBrackets: { before: closers + "$" } }),
];
