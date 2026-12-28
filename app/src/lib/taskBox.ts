// A task's checkbox, drawn in theme colours (app.css `.task-box`), the same in
// the editor and in copilot replies. Besides GFM's `[ ]` and `[x]`, Obsidian's
// in-progress `[/]` and cancelled `[-]`.

export type TaskState = "open" | "done" | "partial" | "cancelled";

/** A task's marker starting a list item's text: GFM's `[ ]`, `[x]` and
 *  Obsidian's `[/]`, `[-]`. */
export const TASK_MARKER = /^\[[ xX/-]\][ \t]/;

/** The state of a `[ ]`-style marker. */
export function taskState(marker: string): TaskState {
  const c = marker.charAt(1).toLowerCase();
  return c === "x" ? "done" : c === "/" ? "partial" : c === "-" ? "cancelled" : "open";
}

/** Done and cancelled tasks' text is struck through (app.css `.task-struck`). */
export const struck = (state: TaskState) => state === "done" || state === "cancelled";

/** The box's `aria-checked`. */
export const ariaChecked = (state: TaskState) => (state === "done" ? "true" : state === "partial" ? "mixed" : "false");

/** The tick and the dash inside the box (Icon.svelte's check and minus, on
 *  its 24-unit grid), in that order: CSS shows the one its state needs. */
export const TASK_TICK = "M20 6 9 17l-5-5";
export const TASK_DASH = "M5 12h14";
