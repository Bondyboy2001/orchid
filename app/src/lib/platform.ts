// macOS or not: shortcuts use ⌘ on a Mac and Ctrl on Linux/Windows. Tests (jsdom,
// whose `navigator.platform` is empty) count as a Mac.
const PLATFORM = globalThis.navigator?.platform ?? "";
export const MAC = !/Linux|Win/.test(PLATFORM);
const WINDOWS = /Win/.test(PLATFORM);

/** Platform-appropriate label for revealing a file in the OS file manager. */
export const REVEAL_LABEL = MAC ? "Reveal in Finder" : WINDOWS ? "Show in Explorer" : "Reveal in file manager";

type Modifiers = { metaKey: boolean; ctrlKey: boolean };

/** Whether the shortcut key is held: ⌘ on a Mac, Ctrl elsewhere. */
export const primaryKey = (e: Modifiers) => (MAC ? e.metaKey : e.ctrlKey);

/** Whether the other of the two is held: ⌃ on a Mac, Super elsewhere. */
export const otherKey = (e: Modifiers) => (MAC ? e.ctrlKey : e.metaKey);

export const isFollowClick = (e: MouseEvent) => e.button === 0 && primaryKey(e);
