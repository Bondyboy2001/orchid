// A selection over several lines that ends at the end of a line in a code
// block: that last line is highlighted to the right edge too, like the lines
// above it, so the selected code reads as one block (drawSelection stops at
// the last character, which on a short line like a closing ``` looks like a
// caret). In text the highlight stops at the last character, as anywhere else.
import { syntaxTree } from "@codemirror/language";
import { layer, RectangleMarker, type EditorView } from "@codemirror/view";
import { notebookShown } from "./cellsShown";
import { within } from "./notProse";

const CODE = new Set(["FencedCode", "CodeBlock"]);

function markers(view: EditorView): RectangleMarker[] {
  const { state, contentDOM, scrollDOM } = view;
  if (notebookShown(state) || state.selection.ranges.every((r) => r.empty)) return [];
  let candidates: number[] | null = null;
  for (const range of state.selection.ranges) {
    if (range.empty || range.to < view.viewport.from || range.to > view.viewport.to) continue;
    const last = state.doc.lineAt(range.to);
    if (range.to !== last.to || last.from === last.to || range.from >= last.from || !within(syntaxTree(state), last.from, 1, CODE)) continue;
    (candidates ??= []).push(range.to);
  }
  if (!candidates) return [];
  const out: RectangleMarker[] = [];
  const scroller = scrollDOM.getBoundingClientRect();
  const left = scroller.left - scrollDOM.scrollLeft;
  const top = scroller.top - scrollDOM.scrollTop;
  // Where full-line highlights end, as drawSelection works it out.
  const line = contentDOM.querySelector(".cm-line");
  const right = contentDOM.getBoundingClientRect().right - (line ? parseInt(getComputedStyle(line).paddingRight) || 0 : 0);
  for (const to of candidates) {
    const end = view.coordsAtPos(to, -1);
    if (!end || end.left >= right) continue;
    out.push(new RectangleMarker("cm-selectionBackground", end.left - left, end.top - top, right - end.left, end.bottom - end.top));
  }
  return out;
}

export const selectedLineEnds = layer({
  above: false,
  class: "cm-selectionLayer",
  markers,
  update: (update) => !notebookShown(update.state) && (update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged),
});
