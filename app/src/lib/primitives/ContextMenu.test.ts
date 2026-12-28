import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import ContextMenu from "./ContextMenu.svelte";

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  document.body.innerHTML = "";
});

const items = createRawSnippet(() => ({ render: () => `<button role="menuitem">Rename</button>` }));

function open(keyboard: boolean) {
  const field = document.body.appendChild(document.createElement("input"));
  const other = document.body.appendChild(document.createElement("input"));
  field.focus();
  const onclose = vi.fn();
  const menu = mount(ContextMenu, { target: document.body, props: { x: 0, y: 0, label: "File", onclose, keyboard, children: items } });
  flushSync();
  close = () => {
    close = undefined;
    void unmount(menu);
  };
  return { field, other, onclose, item: document.querySelector<HTMLElement>("[role=menuitem]")! };
}

const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

it("leaves focus where it was, until the arrow keys go into it", () => {
  const { field, item, onclose } = open(false);
  expect(document.activeElement).toBe(field);
  press("ArrowDown");
  expect(document.activeElement).toBe(item);
  expect(onclose).not.toHaveBeenCalled();
});

it("opened from the keyboard, takes focus and gives it back on Escape", () => {
  const { field, item, onclose } = open(true);
  expect(document.activeElement).toBe(item);
  press("Escape");
  expect(onclose).toHaveBeenCalled();
  expect(document.activeElement).toBe(field);
});

it("gives focus back before an item acts, and closes on the click", () => {
  const { field, item, onclose } = open(true);
  let focused: Element | null = null;
  item.addEventListener("click", () => (focused = document.activeElement));
  item.click();
  expect(focused).toBe(field);
  expect(onclose).toHaveBeenCalled();
});

it("closes when focus goes elsewhere", () => {
  const { other, onclose } = open(false);
  other.focus();
  expect(onclose).toHaveBeenCalled();
});
