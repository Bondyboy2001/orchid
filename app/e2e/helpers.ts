import { expect, type Page } from "@playwright/test";

/** What the app takes itself to be on (`platform.ts`): the browser here says
 *  the machine's own. */
export const MAC = process.platform === "darwin";

// The caret's own keys, which differ by more than ⌘ for Ctrl. A letter with
// Shift is written as a capital ("ControlOrMeta+Shift+F"): the key a keyboard
// sends, where "f" would be taken for the shortcut without Shift.
export const DOC_START = MAC ? "Meta+ArrowUp" : "Control+Home";
export const DOC_END = MAC ? "Meta+ArrowDown" : "Control+End";
export const LINE_START = MAC ? "Meta+ArrowLeft" : "Home";
export const LINE_END = MAC ? "Meta+ArrowRight" : "End";

/** A shortcut as its row in Settings reads: "⇧⌘C", or "CtrlShiftC" in keycaps. */
export const keycaps = (label: string) =>
  MAC ? label : (label.includes("⌘") ? "Ctrl" : "") + label.replace("⌘", "").replace("⌥", "Alt").replace("⇧", "Shift");

/** The menu's words for showing a file in the system's file manager. */
export const REVEAL = MAC ? "Reveal in Finder" : "Reveal in file manager";

/** The first family of each kind's default font (`defaultFonts`). */
export const DEFAULT_TEXT_FONT = MAC ? "Avenir Next" : "Inter Variable";
export const DEFAULT_CODE_FONT = MAC ? "Menlo" : "JetBrains Mono Variable";

/** Open the demo vault in the in-browser mock backend. */
export async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(page.getByRole("navigation", { name: "Files" })).toBeVisible();
}

/** Run a command from ⌘P. The palette (like every overlay) loads as it
 *  opens, so this waits for its field: keys typed before it shows go to
 *  whatever had focus. */
export async function runCommand(page: Page, command: string) {
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill(command);
  await page.keyboard.press("Enter");
}

/** Click `action` in the toolbar over the file tree. */
export async function fileAction(page: Page, action: string) {
  await page.getByRole("button", { name: action }).click();
}

export const tree = (page: Page) => page.getByRole("navigation", { name: "Files" });

/** Close the quick switcher once it has loaded and taken the keys. */
export async function closeQuickSwitcher(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

/** Open an empty tab and close the quick switcher it opens with. */
export async function newEmptyTab(page: Page) {
  await page.keyboard.press("ControlOrMeta+t");
  await closeQuickSwitcher(page);
}

/** Text of a file in the mock vault. */
export const fileText = (page: Page, path: string) =>
  page.evaluate(async (p) => (await window.__orchidMock!.readNote(p)).text, path);

/** Open a note from the file tree and wait for its editor. */
export async function openNote(page: Page, name: string) {
  await tree(page).getByRole("button", { name, exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
}

/** Where the file at `path` was left, as saved for the next launch
 *  (`text-places` or `pdf-places`); null before it is. */
export const savedPlace = (page: Page, store: "text-places" | "pdf-places", path: string) =>
  page.evaluate(([store, path]) => {
    const key = Object.keys(localStorage).find((k) => k.startsWith(`orchid:${store}:`));
    return key ? (JSON.parse(localStorage.getItem(key)!)[path] ?? null) : null;
  }, [store, path]);

/** The selected tab of the (first) editor pane. */
export const activeTab = (page: Page) => page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { selected: true });

/** The (first) editor's scroller. */
export const scroller = (page: Page) => page.locator(".cm-scroller").first();

/** Scroll the editor to `y`, then let it draw what's now on screen. */
export const scrollTo = (page: Page, y: number) =>
  scroller(page).evaluate(async (s, y) => {
    s.scrollTop = y;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, y);

/** The editor's first line of text whole on screen, and where it is. */
export const topLine = (page: Page) =>
  scroller(page).evaluate((s) => {
    const top = s.getBoundingClientRect().top;
    for (const line of s.querySelectorAll(".cm-line")) {
      const y = Math.round(line.getBoundingClientRect().top);
      if (y >= top && line.textContent!.trim()) return { text: line.textContent!.trim(), y };
    }
    return null;
  });
