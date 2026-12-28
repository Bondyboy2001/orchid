import { afterEach, describe, expect, it, vi } from "vitest";

// The platform is read once at import, so each test imports afresh as Linux.
async function asLinux() {
  vi.resetModules();
  vi.stubGlobal("navigator", { platform: "Linux x86_64" });
  return import("./hotkeys.svelte");
}

const press = (code: string, mods: Partial<KeyboardEvent>) =>
  ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods }) as KeyboardEvent;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("hotkeys on Linux", () => {
  it("takes Ctrl, not Super, as the shortcut key", async () => {
    const { eventLabel } = await asLinux();
    expect(eventLabel(press("KeyO", { ctrlKey: true, shiftKey: true }))).toBe("⇧⌘O");
    expect(eventLabel(press("KeyO", { metaKey: true }))).toBeNull();
    expect(eventLabel(press("KeyO", { ctrlKey: true, metaKey: true }))).toBeNull();
  });

  it("writes shortcuts with Ctrl first", async () => {
    const { labelKeys, shownLabel } = await asLinux();
    expect(labelKeys("⌥⇧⌘F10")).toEqual(["Ctrl", "Alt", "Shift", "F10"]);
    expect(shownLabel("⌘P")).toBe("Ctrl+P");
    expect(shownLabel("⇧⌘[")).toBe("Ctrl+Shift+[");
  });
});
