// Where the editor's pop-ups (completions, call hints, hovers, previews) may
// go: the window, less any live website beside the editor. Those are drawn
// over the whole page, so a pop-up that reaches one is cut off.
import { type EditorView, tooltips } from "@codemirror/view";
import { type Box, nativeViews } from "../primitives/layers";

const EDGE = 6;

/** `screen` less the `views` beside, over or under `editor`. */
export function spaceBeside(editor: Box, views: Box[], screen: Box): Box {
  const space = { ...screen };
  for (const v of views) {
    if (v.top < editor.bottom && v.bottom > editor.top) {
      if (v.left >= editor.right - 1) space.right = Math.min(space.right, v.left - EDGE);
      else if (v.right <= editor.left + 1) space.left = Math.max(space.left, v.right + EDGE);
    } else if (v.left < editor.right && v.right > editor.left) {
      if (v.top >= editor.bottom - 1) space.bottom = Math.min(space.bottom, v.top - EDGE);
      else if (v.bottom <= editor.top + 1) space.top = Math.max(space.top, v.bottom + EDGE);
    }
  }
  return space;
}

function popupBox(view: EditorView): Box {
  const { clientWidth, clientHeight } = view.dom.ownerDocument.documentElement;
  const screen = { left: 0, top: 0, right: clientWidth, bottom: clientHeight };
  const views = nativeViews();
  const space = views.length ? spaceBeside(view.dom.getBoundingClientRect(), views, screen) : screen;
  // How wide they may be (`theme.ts`), when that's less than the window.
  const width = space.right - space.left;
  const room = width < clientWidth ? `${Math.round(width)}px` : "";
  if (view.dom.style.getPropertyValue("--popup-room") !== room) {
    if (room) view.dom.style.setProperty("--popup-room", room);
    else view.dom.style.removeProperty("--popup-room");
  }
  return space;
}

export const popupSpace = tooltips({ tooltipSpace: popupBox });
