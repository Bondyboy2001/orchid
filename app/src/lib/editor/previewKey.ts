// The key that previews what's under the pointer: ⌘ (Ctrl on Linux) held by
// itself. It also starts every shortcut and ⌘-click, so it counts only once
// held for a moment, and not after another key or a click until pressed anew.
import { MAC, otherKey, primaryKey } from "../platform";

const KEY = MAC ? "Meta" : "Control";
/** Longer than the gap between ⌘ and a shortcut's letter. */
export const HOLD_MS = 200;

const alone = (e: MouseEvent | KeyboardEvent) => primaryKey(e) && !otherKey(e) && !e.altKey && !e.shiftKey;

export interface PreviewKey {
  /** Whether it is held, as the pointer moves: sees a press the page missed. */
  moved(e: MouseEvent): boolean;
  destroy(): void;
}

/** Calls `held` once the key counts as held, and `released` when it no longer does. */
export function previewKey(win: Window, held: () => void, released: () => void): PreviewKey {
  /** `spent`: down, but used for a shortcut or a click. */
  let state: "up" | "waiting" | "held" | "spent" = "up";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (next: typeof state) => {
    const was = state;
    state = next;
    clearTimeout(timer);
    if (next === "waiting") timer = setTimeout(() => {
      state = "held";
      held();
    }, HOLD_MS);
    else if (was === "held") released();
  };
  const keydown = (e: KeyboardEvent) => {
    if (e.key === KEY && e.repeat) return;
    set(!primaryKey(e) ? "up" : e.key === KEY && alone(e) ? "waiting" : "spent");
  };
  const keyup = (e: KeyboardEvent) => {
    if (e.key === KEY) set("up");
  };
  const mousedown = (e: MouseEvent) => set(primaryKey(e) ? "spent" : "up");
  const blur = () => set("up");
  win.addEventListener("keydown", keydown, true);
  win.addEventListener("keyup", keyup, true);
  win.addEventListener("mousedown", mousedown, true);
  win.addEventListener("blur", blur);
  return {
    moved(e) {
      if (!primaryKey(e)) {
        if (state !== "up") set("up");
      } else if (!alone(e) || e.buttons) {
        if (state !== "spent") set("spent");
      } else if (state === "up") set("waiting");
      return state === "held";
    },
    destroy() {
      clearTimeout(timer);
      win.removeEventListener("keydown", keydown, true);
      win.removeEventListener("keyup", keyup, true);
      win.removeEventListener("mousedown", mousedown, true);
      win.removeEventListener("blur", blur);
    },
  };
}
