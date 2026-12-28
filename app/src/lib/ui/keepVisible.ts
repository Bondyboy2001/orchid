// Keeps the keyboard-selected row of a list in view as arrow keys move it.
import type { Attachment } from "svelte/attachments";

export const keepVisible =
  (selected: boolean): Attachment<HTMLElement> =>
  (el) => {
    if (selected) el.scrollIntoView({ block: "nearest" });
  };
