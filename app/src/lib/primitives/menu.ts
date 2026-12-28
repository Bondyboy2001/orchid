import type { Attachment } from "svelte/attachments";
import { coverBox, notifyLayers } from "./layers";

const MARGIN = 4;

/** What a menu item says when the clipboard is refused. */
export const CLIPBOARD_FAILED = "Orchid couldn't use the clipboard";

/** A menu item picked: shut the menu, then do it; a failure (the clipboard,
 *  usually) is passed to `failed`. */
export function runMenuItem(close: () => void, action: () => unknown, failed: () => void) {
  close();
  void Promise.resolve().then(action).catch(failed);
}

/** Puts a menu at the pointer, kept inside the window: near the bottom or
 *  right edge it opens up or to the left instead, like macOS. */
export const placeMenu =
  (x: number, y: number): Attachment<HTMLElement> =>
  (el) => {
    const uncover = coverBox(el);
    const position = () => {
      const { width, height } = el.getBoundingClientRect();
      const left = x + width > innerWidth - MARGIN ? x - width : x;
      const top = y + height > innerHeight - MARGIN ? y - height : y;
      el.style.left = `${Math.max(MARGIN, left)}px`;
      el.style.top = `${Math.max(MARGIN, top)}px`;
      notifyLayers();
    };
    position();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      uncover();
    };
  };
