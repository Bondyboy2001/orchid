// Which lines of a scrollable code block show, and where lines are on screen:
// what code windows, their smooth overlay, the drawn selection and the cells
// all go by.
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/** How many lines of code a scrollable block shows; longer ones get the button. */
export const SHOWN = 25;

/** A long block's window: its code lines (numbers), and the first shown, from 0. */
export interface CodeWindow {
  readonly from: number;
  readonly first: number;
  readonly last: number;
  readonly top: number;
}

export const firstShown = (w: CodeWindow) => w.first + w.top;
export const lastShown = (w: CodeWindow) => w.first + w.top + SHOWN - 1;
export const maxTop = (w: CodeWindow) => w.last - w.first + 1 - SHOWN;

/** The window whose code has line `n`. */
export function windowOnLine(windows: readonly CodeWindow[], n: number): CodeWindow | null {
  let lo = 0;
  let hi = windows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const w = windows[mid];
    if (n < w.first) hi = mid - 1;
    else if (n > w.last) lo = mid + 1;
    else return w;
  }
  return null;
}

/** The windows with a line shown from `from` to `to`. */
export function windowsShowing(windows: readonly CodeWindow[], doc: Text, { from, to }: { from: number; to: number }): CodeWindow[] {
  if (!windows.length) return [];
  const [first, last] = [doc.lineAt(from).number, doc.lineAt(to).number];
  return windows.filter((w) => firstShown(w) <= last && lastShown(w) >= first);
}

/** Where layer markers are measured from (as CodeMirror's own layers do). */
export function base(view: EditorView) {
  const rect = view.scrollDOM.getBoundingClientRect();
  return { left: rect.left - view.scrollDOM.scrollLeft * view.scaleX, top: rect.top - view.scrollDOM.scrollTop * view.scaleY };
}

/** How far a code line's box stands in from the line's own edges, in pixels:
 *  in a callout, whose tint shows beside it (theme.ts). */
export const codeSide = (line: HTMLElement) =>
  line.classList.contains("cm-callout") ? parseFloat(getComputedStyle(line).borderLeftWidth) || 0 : 0;

/** The line element showing `pos`, if it's drawn. */
export function lineElement(view: EditorView, pos: number): HTMLElement | null {
  const { node } = view.domAtPos(pos);
  return (node instanceof HTMLElement ? node : node.parentElement)?.closest<HTMLElement>(".cm-line") ?? null;
}
