// A cached editor state (see Editor.svelte) brought up to date with its
// note's text, which can change while no editor shows it: a link rewritten
// after a rename, lint, the copilot, an edit on disk.
import { isolateHistory } from "@codemirror/commands";
import type { EditorState, Transaction } from "@codemirror/state";
import { minimalChange } from "../textChange";
import { syncAnchors } from "./cellsShown";
import { appEdit } from "./editOrigins";

/** `state` changed to `text` as one app edit (as an open editor would be),
 *  so undo history, the selection and folds carry over; null if unchanged.
 *  It is an undo step of its own, never joined to typing next to it, and
 *  the note's cells learn where their blocks went. */
export function catchUp(state: EditorState, text: string | { toString(): string }): Transaction | null {
  if (text === state.doc) return null;
  const str = typeof text === "string" ? text : text.toString();
  const change = minimalChange(state.doc.toString(), str);
  if (!change) return null;
  const tr = state.update({ changes: change, annotations: [appEdit.of(true), isolateHistory.of("full")] });
  syncAnchors(tr);
  return tr;
}
