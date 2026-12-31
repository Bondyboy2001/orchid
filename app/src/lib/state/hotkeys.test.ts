import { describe, expect, test } from "vitest";
import { accelerator, eventLabel, Hotkeys, labelKeys } from "./hotkeys.svelte";

/** A store in memory, as `localStorage` would be. */
function memory() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) };
}

const press = (code: string, mods: Partial<KeyboardEventInit> = {}) => new KeyboardEvent("keydown", { code, metaKey: true, ...mods });

describe("eventLabel", () => {
  test("names a ⌘ shortcut by the key's place, so ⌥ and ⇧ don't change it", () => {
    expect(eventLabel(press("KeyC", { shiftKey: true, key: "C" }))).toBe("⇧⌘C");
    expect(eventLabel(press("KeyC", { altKey: true, key: "ç" }))).toBe("⌥⌘C");
    expect(eventLabel(press("KeyT", { altKey: true, shiftKey: true }))).toBe("⌥⇧⌘T");
    expect(eventLabel(press("Digit1", { shiftKey: true, key: "!" }))).toBe("⇧⌘1");
    expect(eventLabel(press("Comma"))).toBe("⌘,");
    expect(eventLabel(press("Backslash"))).toBe("⌘\\");
    expect(eventLabel(press("F5"))).toBe("⌘F5");
    expect(eventLabel(press("Space", { metaKey: false, altKey: true }))).toBe("⌥Space");
    expect(eventLabel(press("Space", { metaKey: false, ctrlKey: true }))).toBe("⌃Space");
    expect(eventLabel(press("Space", { metaKey: false, shiftKey: true }))).toBe("⇧Space");
  });

  test("needs ⌘, no ⌃, and a key a shortcut can end in", () => {
    expect(eventLabel(press("KeyC", { metaKey: false }))).toBeNull();
    expect(eventLabel(press("KeyC", { ctrlKey: true }))).toBeNull();
    expect(eventLabel(press("MetaLeft"))).toBeNull();
    expect(eventLabel(press("ArrowUp"))).toBeNull();
    expect(eventLabel(press("ArrowUp", { altKey: true }))).toBe("⌥⌘↑");
    expect(eventLabel(press("Enter"))).toBeNull();
    expect(eventLabel(press("Space", { metaKey: false }))).toBeNull();
    expect(eventLabel(press("KeyC", { metaKey: false, altKey: true }))).toBeNull();
  });
});

test("a label makes the menu's accelerator, and splits into keycaps", () => {
  expect(accelerator("⌥⇧⌘C")).toBe("CmdOrCtrl+Alt+Shift+C");
  expect(accelerator("⌘,")).toBe("CmdOrCtrl+,");
  expect(accelerator("")).toBe("");
  expect(accelerator("⌥⌘↓")).toBe("CmdOrCtrl+Alt+Down");
  expect(accelerator("⌥⌘↑")).toBe("CmdOrCtrl+Alt+Up");
  expect(accelerator("⌥Space")).toBe("Alt+Space");
  expect(accelerator("⌃Space")).toBe("Ctrl+Space");
  expect(labelKeys("⌥Space")).toEqual(["⌥", "Space"]);
  expect(labelKeys("⇧⌘F10")).toEqual(["⇧", "⌘", "F10"]);
});

describe("Hotkeys", () => {
  const defaults = { "new-note": "⌘N", "new-tab": "⌘T", "word-count": undefined };

  test("a changed shortcut replaces Orchid's, and is kept for next time", () => {
    const storage = memory();
    const hotkeys = new Hotkeys(storage);
    expect(hotkeys.shortcut("new-note", "⌘N")).toBe("⌘N");
    hotkeys.set("new-note", "⇧⌘M", defaults);
    hotkeys.set("word-count", "⌥⌘V", defaults);
    expect(hotkeys.shortcut("new-note", "⌘N")).toBe("⇧⌘M");
    const again = new Hotkeys(storage);
    expect(again.shortcut("new-note", "⌘N")).toBe("⇧⌘M");
    expect(again.shortcut("word-count", undefined)).toBe("⌥⌘V");
  });

  test("none is kept as none; given back its own, it's no longer changed", () => {
    const hotkeys = new Hotkeys(memory());
    hotkeys.set("new-tab", "", defaults);
    expect(hotkeys.shortcut("new-tab", "⌘T")).toBeUndefined();
    hotkeys.set("new-tab", "⌘T", defaults);
    expect(hotkeys.changed).toEqual({});
  });

  test("a shortcut another command has moves, and says from which", () => {
    const hotkeys = new Hotkeys(memory());
    expect(hotkeys.set("word-count", "⌘T", defaults)).toBe("new-tab");
    expect(hotkeys.shortcut("new-tab", "⌘T")).toBeUndefined();
    // Reset takes Orchid's back, from whichever has it.
    expect(hotkeys.reset("new-tab", defaults)).toBe("word-count");
    expect(hotkeys.shortcut("new-tab", "⌘T")).toBe("⌘T");
    expect(hotkeys.shortcut("word-count", undefined)).toBeUndefined();
    expect(hotkeys.changed).toEqual({});
  });

  test("anything broken in storage is ignored", () => {
    const storage = memory();
    storage.setItem("orchid:hotkeys", JSON.stringify({ "new-note": 5, "new-tab": "T", "word-count": "⌘L" }));
    expect(new Hotkeys(storage).changed).toEqual({ "word-count": "⌘L" });
    storage.setItem("orchid:hotkeys", "{");
    expect(new Hotkeys(storage).changed).toEqual({});
  });
});
