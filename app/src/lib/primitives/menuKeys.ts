// Keys for Orchid's own menus, as in macOS's: the arrows (and Home, End) move
// between the items, round from the last to the first; Enter or Space picks
// the one with focus; Escape or Tab shuts the menu and gives focus back. Its
// items are left out of the tab order (tabindex -1). The keys are the menu's
// only while focus is in it, or where it was when the menu opened: focus gone
// elsewhere shuts it (menuFocusIn).
import type { Attachment } from "svelte/attachments";
import { giveFocusBack } from "../editor/active";

/** The menu's items that can be picked: shown and not disabled. */
export function menuItems(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>("[role^=menuitem]")].filter(
    (el) =>
      !(el as HTMLButtonElement).disabled &&
      el.getAttribute("aria-disabled") !== "true" &&
      !el.closest("[hidden]") &&
      (typeof el.checkVisibility !== "function" || el.checkVisibility()),
  );
}

/** Whether `el` is where focus was when the menu opened: `back`, or inside it
 *  (a PDF's pages, where pdf.js moves focus about). */
const stayed = (back: HTMLElement | null | undefined, el: Node) =>
  !!back && (el === back || (back !== document.body && back.contains(el)));

/** Handles `e` if it's one of the open `menu`'s keys, and says whether it
 *  was. Focus can be on `back` (a menu opened with the mouse leaves it where
 *  it was): an arrow then goes to the first or last item. `close` shuts the
 *  menu; `back` is focused again after, or before an item is picked so the
 *  item acts on it (the editor that copies, say). */
export function menuKeys(e: KeyboardEvent, menu: HTMLElement, close: () => void, back?: HTMLElement | null): boolean {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || (e.shiftKey && e.key !== "Tab")) return false;
  const focus = document.activeElement;
  if (focus && focus !== document.body && !stayed(back, focus) && !menu.contains(focus)) return false;
  const items = menuItems(menu);
  const at = items.indexOf(focus as HTMLElement);
  const go = (i: number) => items[(i + items.length) % items.length]?.focus();
  switch (e.key) {
    case "ArrowDown":
      go(at + 1);
      break;
    case "ArrowUp":
      go(at < 0 ? -1 : at - 1);
      break;
    case "Home":
      go(0);
      break;
    case "End":
      go(-1);
      break;
    case "Enter":
    case " ":
      if (at < 0) return false;
      if (back) giveFocusBack(back);
      items[at].click();
      break;
    case "Escape":
      close();
      if (back) giveFocusBack(back);
      break;
    case "Tab":
      close();
      // From outside the menu, Tab goes on as it would have.
      if (at < 0) return false;
      if (back) giveFocusBack(back);
      break;
    default:
      return false;
  }
  e.preventDefault();
  e.stopPropagation();
  return true;
}

/** For the window's focusin while `menu` is open: focus gone somewhere
 *  other than the menu or `back` (⌘O's field, say) shuts it, so a menu left
 *  open doesn't take that field's keys. */
export function menuFocusIn(e: FocusEvent, menu: HTMLElement, close: () => void, back?: HTMLElement | null) {
  const to = e.target as Node;
  if (!stayed(back, to) && !menu.contains(to)) close();
}

/** Attached to a menu opened from the keyboard: focus goes to its checked
 *  item, or else its first. */
export const focusMenu: Attachment<HTMLElement> = (menu) => {
  const items = menuItems(menu);
  (items.find((el) => el.getAttribute("aria-checked") === "true") ?? items[0])?.focus({ preventScroll: true });
};
