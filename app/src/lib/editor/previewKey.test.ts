import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HOLD_MS, type PreviewKey, previewKey } from "./previewKey";

let key: PreviewKey;
let said: string[];
beforeEach(() => {
  vi.useFakeTimers();
  said = [];
  key = previewKey(window, () => said.push("held"), () => said.push("released"));
});
afterEach(() => {
  key.destroy();
  vi.useRealTimers();
});

const press = (type: "keydown" | "keyup", k: string, mods: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent(type, { key: k, ...mods }));
const down = () => press("keydown", "Meta", { metaKey: true });
const move = (mods: MouseEventInit = { metaKey: true }) => key.moved(new MouseEvent("mousemove", mods));
const wait = () => vi.advanceTimersByTime(HOLD_MS);

test("counts once held for a moment, until let go", () => {
  down();
  expect(move()).toBe(false);
  wait();
  expect(move()).toBe(true);
  press("keyup", "Meta");
  expect(said).toEqual(["held", "released"]);
});

test("a shortcut or a ⌘-click previews nothing, though ⌘ stays down", () => {
  for (const use of [() => press("keydown", "s", { metaKey: true }), () => window.dispatchEvent(new MouseEvent("mousedown", { metaKey: true }))]) {
    down();
    use();
    wait();
    expect(move()).toBe(false);
    wait();
    press("keyup", "Meta");
  }
  press("keydown", "Shift", { shiftKey: true });
  press("keydown", "Meta", { metaKey: true, shiftKey: true });
  wait();
  expect(said).toEqual([]);
});

test("a shortcut pressed while previewing ends it", () => {
  down();
  wait();
  press("keydown", "c", { metaKey: true });
  expect(said).toEqual(["held", "released"]);
});

test("sees a press or a release the page missed", () => {
  move();
  wait();
  expect(said).toEqual(["held"]);
  expect(move({})).toBe(false);
  expect(said).toEqual(["held", "released"]);
});
