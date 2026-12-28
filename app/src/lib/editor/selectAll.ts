// ⌘A in a code block selects the block's code; again (or anywhere else),
// the whole note. A notebook's cells have their own (cellSelection.ts, ahead
// of this). In the app ⌘A never reaches the page as a key: the menu's Select
// All takes it and has WebKit select what's drawn, which announces itself as
// a `selectstart` on the content itself. That is stopped, and ⌘A run instead.
import type { Extension } from "@codemirror/state";
import { type EditorView, runScopeHandlers, ViewPlugin } from "@codemirror/view";
import { MAC } from "../platform";
import { fenceAt } from "./codeBlocks";

function selectCode(view: EditorView): boolean {
  const { main } = view.state.selection;
  const code = fenceAt(view.state, main.head)?.getChild("CodeText");
  if (!code || main.head < code.from || main.head > code.to || code.from === code.to) return false;
  if (main.from <= code.from && main.to >= code.to) return false;
  view.dispatch({ selection: { anchor: code.from, head: code.to }, userEvent: "select" });
  return true;
}

/** A note's ⌘A in a code block. Goes before the default keys'. */
export const selectCodeKey = { key: "Mod-a", run: selectCode };

/** The menu's Select All does what ⌘A does. */
export const menuSelectAll: Extension = ViewPlugin.define(
  (view) => {
    let pressed = false;
    const down = () => (pressed = true);
    const up = () => (pressed = false);
    const start = (e: Event) => {
      // A drag or a click starts a selection too, with the mouse down.
      if (pressed || e.target !== view.contentDOM) return;
      e.preventDefault();
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "a", code: "KeyA", metaKey: MAC, ctrlKey: !MAC }), "editor");
    };
    view.contentDOM.addEventListener("selectstart", start);
    addEventListener("mousedown", down, true);
    addEventListener("mouseup", up, true);
    return {
      destroy() {
        view.contentDOM.removeEventListener("selectstart", start);
        removeEventListener("mousedown", down, true);
        removeEventListener("mouseup", up, true);
      },
    };
  },
);
