// The lines CodeMirror draws: those on screen (`view.visibleRanges`), and the
// main selection's ends wherever they are, which it keeps drawn off screen
// and measures like any other line. Decorations built from the visible
// ranges alone leave the caret's line bare once it scrolls off: a heading
// holding the caret is drawn (and measured) at body size, and the note above
// the screen shifts by the difference (24 px for an H1).
import type { EditorView, ViewUpdate } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";

type Span = { from: number; to: number };

/** The lines of the main selection's ends outside `viewport`. */
function offscreenLines(state: EditorState, viewport: Span): Span[] {
  const { anchor, head } = state.selection.main;
  const out: Span[] = [];
  for (const pos of [anchor, head]) {
    if (pos >= viewport.from && pos <= viewport.to) continue;
    const line = state.doc.lineAt(pos);
    if (!out.some((l) => l.from === line.from)) out.push({ from: line.from, to: line.to });
  }
  return out;
}

/** What CodeMirror draws, in order, none overlapping. */
export function renderedRanges(view: EditorView): readonly Span[] {
  const extra = offscreenLines(view.state, view.viewport);
  if (!extra.length) return view.visibleRanges;
  const all = [...view.visibleRanges, ...extra].sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}

const sameLines = (a: Span[], b: Span[]) => a.length === b.length && a.every((l, i) => l.from === b[i].from);

/** Whether what CodeMirror draws changed: the viewport moved, or the
 *  selection's off-screen lines did (not a caret moving on screen). */
export function renderedChanged(u: ViewUpdate): boolean {
  if (u.viewportChanged) return true;
  if (!u.selectionSet) return false;
  const viewport = u.view.viewport;
  return !sameLines(offscreenLines(u.startState, viewport), offscreenLines(u.state, viewport));
}
