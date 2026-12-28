import { afterEach, describe, expect, it, vi } from "vitest";
import { focusMenu, menuFocusIn, menuItems, menuKeys } from "./menuKeys";

function setup(html: string) {
  document.body.innerHTML = `<button id="trigger">Open</button><input id="elsewhere" /><div role="menu">${html}</div>`;
  const menu = document.querySelector<HTMLElement>("[role=menu]")!;
  const trigger = document.getElementById("trigger")!;
  const close = vi.fn();
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...init });
    return { handled: menuKeys(e, menu, close, trigger), prevented: e.defaultPrevented };
  };
  const focused = () => document.activeElement?.textContent;
  return { menu, trigger, close, press, focused };
}

const THREE = `<button role="menuitem">One</button><button role="menuitem">Two</button><button role="menuitem">Three</button>`;

afterEach(() => {
  document.body.innerHTML = "";
});

describe("menuKeys", () => {
  it("moves down and up between items, round the ends", () => {
    const { press, focused } = setup(THREE);
    press("ArrowDown");
    expect(focused()).toBe("One");
    press("ArrowDown");
    press("ArrowDown");
    expect(focused()).toBe("Three");
    press("ArrowDown");
    expect(focused()).toBe("One");
    press("ArrowUp");
    expect(focused()).toBe("Three");
  });

  it("goes to the last item on ArrowUp from outside the menu", () => {
    const { press, focused, trigger } = setup(THREE);
    trigger.focus();
    press("ArrowUp");
    expect(focused()).toBe("Three");
  });

  it("goes to the first and last items on Home and End", () => {
    const { press, focused } = setup(THREE);
    press("End");
    expect(focused()).toBe("Three");
    press("Home");
    expect(focused()).toBe("One");
  });

  it("skips disabled and hidden items", () => {
    const { press, focused } = setup(
      `<button role="menuitem">One</button><button role="menuitem" disabled>Off</button><button role="menuitemradio" hidden>Gone</button><button role="menuitemcheckbox">Last</button>`,
    );
    press("ArrowDown");
    press("ArrowDown");
    expect(focused()).toBe("Last");
    press("ArrowDown");
    expect(focused()).toBe("One");
  });

  it("picks the focused item on Enter and Space, giving focus back first", () => {
    const { menu, press, trigger } = setup(THREE);
    const picked: string[] = [];
    let focusedOnPick: Element | null = null;
    menu.addEventListener("click", (e) => {
      picked.push((e.target as HTMLElement).textContent!);
      focusedOnPick = document.activeElement;
    });
    press("ArrowDown");
    expect(press("Enter")).toEqual({ handled: true, prevented: true });
    expect(picked).toEqual(["One"]);
    expect(focusedOnPick).toBe(trigger);
    press("ArrowDown");
    press("ArrowDown");
    press(" ");
    expect(picked).toEqual(["One", "Two"]);
  });

  it("leaves Enter alone when no item has focus", () => {
    const { press, trigger } = setup(THREE);
    trigger.focus();
    expect(press("Enter")).toEqual({ handled: false, prevented: false });
  });

  it("closes on Escape and gives focus back", () => {
    const { press, close, trigger } = setup(THREE);
    press("ArrowDown");
    expect(press("Escape").handled).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it("leaves other keys and shortcuts alone", () => {
    const { press, close } = setup(THREE);
    expect(press("a").handled).toBe(false);
    expect(press("ArrowDown", { metaKey: true }).handled).toBe(false);
    expect(press("ArrowDown", { shiftKey: true }).handled).toBe(false);
    expect(press("Escape", { isComposing: true }).handled).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });
});

describe("a menu left open", () => {
  // Right-click in the editor (focus stays there), then ⌘O: the menu is still
  // open, but its keys aren't the palette field's.
  it("doesn't take the keys of a field focused since", () => {
    const { menu, press, close, trigger } = setup(THREE);
    const picked: string[] = [];
    menu.addEventListener("click", (e) => picked.push((e.target as HTMLElement).textContent!));
    trigger.focus();
    const field = document.getElementById("elsewhere")!;
    field.focus();
    expect(press("ArrowDown").handled).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(press("Enter").handled).toBe(false);
    expect(press("Escape").handled).toBe(false);
    expect(picked).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it("shuts when focus goes somewhere other than the menu or where it was", () => {
    const { menu, close, trigger } = setup(THREE);
    // The event as the window's focusin sees it, its target set.
    const at = (el: Element) => {
      const e = new FocusEvent("focusin", { bubbles: true });
      el.dispatchEvent(e);
      menuFocusIn(e, menu, close, trigger);
    };
    at(menu.querySelector("button")!);
    at(trigger);
    expect(close).not.toHaveBeenCalled();
    at(document.getElementById("elsewhere")!);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("Tab", () => {
  it("shuts the menu and gives focus back from an item", () => {
    const { press, close, trigger } = setup(THREE);
    press("ArrowDown");
    expect(press("Tab")).toEqual({ handled: true, prevented: true });
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
    press("ArrowDown");
    expect(press("Tab", { shiftKey: true }).handled).toBe(true);
  });

  it("shuts the menu and goes on as usual from where focus was", () => {
    const { press, close, trigger } = setup(THREE);
    trigger.focus();
    expect(press("Tab")).toEqual({ handled: false, prevented: false });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("focusMenu", () => {
  it("focuses the first item", () => {
    const { menu, focused } = setup(THREE);
    focusMenu(menu);
    expect(focused()).toBe("One");
  });

  it("focuses the checked item when there is one", () => {
    const { menu, focused } = setup(
      `<button role="menuitemradio" aria-checked="false">A</button><button role="menuitemradio" aria-checked="true">B</button>`,
    );
    focusMenu(menu);
    expect(focused()).toBe("B");
  });

  it("finds only items that can be picked", () => {
    const { menu } = setup(`<button role="menuitem">A</button><button role="menuitem" aria-disabled="true">B</button><span>C</span>`);
    expect(menuItems(menu).map((el) => el.textContent)).toEqual(["A"]);
  });
});
