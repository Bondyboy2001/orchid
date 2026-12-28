import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import FontSelect from "./FontSelect.svelte";

let close: (() => void) | undefined;
afterEach(() => close?.());

it("opens on the current choice, moves with the arrows and closes on Escape or a press outside", async () => {
  const onpick = vi.fn();
  const items = ["one", "two", "three"].map((id) => ({ id, name: id, stack: id }));
  const select = mount(FontSelect, { target: document.body, props: { items, value: "two", onpick, label: "Font" } });
  close = () => void unmount(select);
  const button = document.querySelector<HTMLButtonElement>(".current")!;
  const outer = vi.fn();
  window.addEventListener("keydown", outer);
  const press = (key: string) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    flushSync();
  };
  const open = async () => {
    button.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("aria-selected")).toBe("true"));
  };

  await open();
  press("ArrowDown");
  press("ArrowDown");
  expect(document.activeElement?.textContent).toContain("one");
  (document.activeElement as HTMLElement).click();
  flushSync();
  expect(onpick).toHaveBeenCalledWith("one");
  expect(document.querySelector("ul")).toBeNull();

  await open();
  outer.mockClear();
  press("Escape");
  expect(outer).not.toHaveBeenCalled();
  expect(document.querySelector("ul")).toBeNull();
  expect(document.activeElement).toBe(button);

  await open();
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flushSync();
  expect(document.querySelector("ul")).toBeNull();
});
