// Who made an edit, as its transaction says: what the app does to a note
// passes the guards on the user's typing, and doesn't count as it.
import { Annotation, type Transaction } from "@codemirror/state";

/** Marks an edit the app made to the whole text (a link rewrite, a reload). */
export const appEdit = Annotation.define<boolean>();

/** User events of the edits made to code blocks as a whole. */
export const CELL_ADDED = "input.cell";
export const CELL_DELETED = "delete.cell";
/** The line put in a block left without one. */
export const CODE_LINE_ADDED = "input.codeline";
/** A block given another language: its fence, which typing can't reach in a notebook. */
export const LANGUAGE_CHANGED = "language";
/** Code or prose rewritten by its formatter: it means the same. */
export const FORMATTED = "format";

/** Whether `tr` adds or deletes whole cells. */
export const isCellEdit = (tr: Transaction) => tr.isUserEvent(CELL_ADDED) || tr.isUserEvent(CELL_DELETED);

/** Whether `tr` is an edit of the user's own: not a formatter's, nor the app's. */
export const isUsersEdit = (tr: Transaction) => tr.docChanged && !tr.isUserEvent(FORMATTED) && !tr.annotation(appEdit);
