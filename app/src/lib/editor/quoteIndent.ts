// Tab and ⇧Tab on a quote's or callout's lines indent what the `>`s are before:
// ahead of them, four spaces would end the quote.
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import { type ChangeSpec, EditorSelection, type EditorState, type Line } from "@codemirror/state";
import type { Command } from "@codemirror/view";
import { calloutOf } from "../callout";

/** The lines the selection is on: not one it only reaches the start of. */
function selectedLines({ doc, selection }: EditorState): Line[] {
  const lines = new Map<number, Line>();
  for (const { from, to, empty } of selection.ranges) {
    for (let n = doc.lineAt(from).number; n <= doc.lines; n++) {
      const line = doc.line(n);
      if (line.from > to || (!empty && n > doc.lineAt(from).number && line.from === to)) break;
      lines.set(n, line);
    }
  }
  return [...lines.values()];
}

const shiftQuoted = (indent: boolean): Command => ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const lines = selectedLines(state);
  const tree = ensureSyntaxTree(state, lines[lines.length - 1].to, 50) ?? syntaxTree(state);
  /** Where each line's text starts: after its `>`s and a space, if it has any. */
  let quoted = false;
  const starts = lines.map((line) => {
    let at = line.from;
    tree.iterate({ from: line.from, to: line.to, enter: (n) => void (n.name === "QuoteMark" && n.from >= line.from && (at = n.to)) });
    if (at === line.from) return at;
    quoted = true;
    return at + (/^[ \t]/.test(state.sliceDoc(at, line.to)) ? 1 : 0);
  });
  if (!quoted) return false;
  const unit = state.facet(indentUnit);
  const changes: ChangeSpec[] = [];
  lines.forEach((line, i) => {
    const from = starts[i];
    if (!indent) {
      const lead = new RegExp(`^(?:\\t| {1,${unit.length}})`).exec(state.sliceDoc(from, line.to));
      if (lead) changes.push({ from, to: from + lead[0].length });
      // A callout's title stays: indented, it would be text.
    } else if (!calloutOf(line.text)) {
      changes.push({ from, insert: from > line.from && !/[ \t]/.test(state.sliceDoc(from - 1, from)) ? ` ${unit}` : unit });
    }
  });
  const set = state.changes(changes);
  const selection = EditorSelection.create(
    state.selection.ranges.map((r) => EditorSelection.range(set.mapPos(r.anchor, 1), set.mapPos(r.head, 1))),
    state.selection.mainIndex,
  );
  dispatch(state.update({ changes: set, selection, scrollIntoView: true, userEvent: indent ? "input.indent" : "delete.dedent" }));
  return true;
};

export const indentQuoted = shiftQuoted(true);
export const unindentQuoted = shiftQuoted(false);
