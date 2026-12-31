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

/** A one-page PDF of "iiii mmmm iiii" whose font has a wide i (900) and a
 *  narrow m (300): nothing like the text layer's font. The m's are printed
 *  from 3,900 to 5,100 of the line's 9,000. */
export function oddWidthsPdf() {
  const widths = Array.from({ length: 78 }, (_, i) => ({ 32: 300, 105: 900, 109: 300 })[i + 32] ?? 500).join(" ");
  const text = "BT /F1 24 Tf 40 150 Td (iiii mmmm iiii) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    `<< /Type /Font /Subtype /TrueType /BaseFont /OddWidths /FirstChar 32 /LastChar 109 /Widths [${widths}] /FontDescriptor 6 0 R /Encoding /WinAnsiEncoding >>`,
    "<< /Type /FontDescriptor /FontName /OddWidths /Flags 32 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>",
  ];
  let pdf = "%PDF-1.4\n";
  const at = objects.map((body, i) => {
    const start = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return start;
  });
  const xref = pdf.length;
  pdf += `xref\n0 7\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return [...Buffer.from(`${pdf}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`)];
}
