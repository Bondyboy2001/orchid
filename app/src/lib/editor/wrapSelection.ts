// A formatting mark typed over selected text wraps it, as brackets and `$` do:
// `*` twice makes it bold. The text stays selected, so marks add up. In code
// and maths, where `*`, `_` and `=` are operators, the key replaces as usual.
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { LITERAL } from "./notProse";

const MARKS = new Set(["*", "_", "~", "`", "="]);
const OPERATORS = new Set([...LITERAL, "InlineMath", "BlockMath"]);

/** Whether a selection from `pos` starts inside code or maths (not at its very start). */
function startsInside(state: EditorState, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (OPERATORS.has(node.name) && node.from < pos) return true;
  }
  return false;
}

export const wrapSelection = EditorView.inputHandler.of((view, _from, _to, mark) => {
  const { state } = view;
  if (!MARKS.has(mark) || state.readOnly || view.composing) return false;
  const wraps = state.selection.ranges.every((r) => state.sliceDoc(r.from, r.to).trim() && !startsInside(state, r.from));
  if (!wraps) return false;
  const tr = state.changeByRange((range) => {
    // `** word **` isn't bold: the marks go inside the spaces.
    const text = state.sliceDoc(range.from, range.to);
    const from = range.from + text.length - text.trimStart().length;
    const to = range.to - (text.length - text.trimEnd().length);
    const [anchor, head] = range.anchor <= range.head ? [from, to] : [to, from];
    return {
      changes: [{ from, insert: mark }, { from: to, insert: mark }],
      range: EditorSelection.range(anchor + 1, head + 1),
    };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input.type" });
  return true;
});
