import { codeBlocks } from "./codeBlocks";
import { setScrollable } from "./codeWindow";
// Helpers for the editor's unit tests.
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { vi } from "vitest";
import { HOLD_MS } from "./previewKey";
import { parsedToEnd } from "./syntax";

/** What jsdom lacks and a mounted editor asks for. */
export function stubLayout() {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView ??= () => {};
}

/** Holds ⌘ until it previews what's under the pointer. Leaves fake timers on. */
export function holdPreviewKey() {
  if (!vi.isFakeTimers()) vi.useFakeTimers();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }));
  vi.advanceTimersByTime(HOLD_MS);
}

export function letGoPreviewKey() {
  window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
}

/** Numbers below `n`, the same for the same seed, so a failure can be replayed. */
export function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** `state` with its syntax tree parsed to the end, or an error: the first
 *  parse can run out of time on a loaded machine. */
export function parsed(state: EditorState): EditorState {
  const next = parsedToEnd(state, 5000);
  if (syntaxTree(next).length < next.doc.length) throw new Error("the syntax tree didn't finish parsing");
  return next;
}

/** `state` with its long code blocks made scrollable, as their buttons do. */
export function allScrollable(state: EditorState): EditorState {
  return state.update({ effects: codeBlocks(state).map((b) => setScrollable.of({ from: b.from, on: true })) }).state;
}
