import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { openDemo, openNote, tree } from "./helpers";

/** What the native menu was last told about item `id`. */
const item = (page: Page, id: string) => page.evaluate((i) => window.__orchidMock!.menuState[i], id);

test("the menu greys out what can't act on the tab showing and ticks its view and the open panels", async ({ page }) => {
  await openDemo(page);
  // The focused window sets the menu.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));

  // A PDF: nothing to run, no views; Find and the outline still work.
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  await expect(page.getByRole("toolbar", { name: "PDF" })).toBeVisible();
  await expect.poll(() => item(page, "run-all-cells")).toEqual({ enabled: false });
  expect(await item(page, "toggle-reading")).toEqual({ enabled: false, checked: false });
  expect(await item(page, "find")).toEqual({ enabled: true });
  expect(await item(page, "show-outline")).toEqual({ enabled: true });

  // A note: its cells run, and the view it shows is ticked.
  await openNote(page, "Welcome");
  await expect.poll(() => item(page, "run-all-cells")).toEqual({ enabled: true });
  expect(await item(page, "editing-view")).toEqual({ enabled: true, checked: true });
  await page.keyboard.press("ControlOrMeta+e");
  await expect.poll(() => item(page, "toggle-reading")).toEqual({ enabled: true, checked: true });
  expect(await item(page, "editing-view")).toEqual({ enabled: true, checked: false });

  // Panels: ticked while open.
  expect(await item(page, "toggle-left-sidebar")).toEqual({ enabled: true, checked: true });
  await page.keyboard.press("ControlOrMeta+b");
  await expect.poll(() => item(page, "toggle-left-sidebar")).toEqual({ enabled: true, checked: false });
});
