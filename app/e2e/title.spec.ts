import { expect, test } from "@playwright/test";
import { activeTab, openDemo, openNote, tree } from "./helpers";

type Page = import("@playwright/test").Page;
const title = (page: Page) => page.getByRole("textbox", { name: "File name" });

/** The active tab's Rename: its label becomes a box with the name. */
async function rename(page: Page) {
  await activeTab(page).click({ button: "right" });
  await page.getByRole("menu", { name: "Tab" }).getByRole("menuitem", { name: "Rename" }).click();
  await expect(title(page)).toBeFocused();
}

test("switching away from the app mid-name doesn't rename to the half-typed name", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await rename(page);
  await title(page).fill("Thou");
  // ⌘Tab: the window loses focus, and the box with it.
  await page.evaluate(() => {
    Object.defineProperty(document, "hasFocus", { value: () => false, configurable: true });
    (document.activeElement as HTMLElement).blur();
  });
  await page.waitForTimeout(300);
  await expect(tree(page).getByRole("button", { name: "Ideas", exact: true })).toBeVisible();
  await page.evaluate(() => delete (document as { hasFocus?: unknown }).hasFocus);
  await title(page).fill("Thoughts");
  await title(page).press("Enter");
  await expect(activeTab(page)).toContainText("Thoughts");
});

test("a name being typed is kept when its tab closes", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await rename(page);
  await title(page).fill("Kept name");
  await page.keyboard.press("ControlOrMeta+w");
  await expect(tree(page).getByRole("button", { name: "Kept name", exact: true })).toBeVisible();
});

test("renaming by leaving the name for another control doesn't pull focus back to the note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("tab", { name: "Search" }).click();
  const search = page.getByRole("searchbox", { name: "Search vault" });
  // The panel loads as its tab opens and takes focus when it shows, which
  // would end a rename begun before then.
  await expect(search).toBeFocused();
  await rename(page);
  await title(page).fill("Thoughts");
  await search.click();
  await expect(activeTab(page)).toContainText("Thoughts");
  await page.waitForTimeout(300);
  await expect(search).toBeFocused();
});
