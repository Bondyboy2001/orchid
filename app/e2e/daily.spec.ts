import { expect, test, type Page } from "@playwright/test";
import { activeTab, fileText, openDemo, openNote, tree } from "./helpers";

/** Today as the page sees it (asked per test, so a run across midnight agrees with the app). */
const today = (page: Page) =>
  page.evaluate(() => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });

test("⇧⌘D creates and opens today's daily note in the daily notes folder", async ({ page }) => {
  await openDemo(page);
  const TODAY = await today(page);
  await page.keyboard.press("ControlOrMeta+Shift+D");
  await expect(activeTab(page)).toContainText(TODAY);
  await expect(tree(page).getByRole("button", { name: "daily notes", exact: true })).toBeVisible();
  // The app's DAILY_TEMPLATE (src/lib/daily.ts): a checklist to fill in.
  expect(await fileText(page, `daily notes/${TODAY}.md`)).toBe("- [ ] \n- [ ] \n- [ ] \n");
});

test("notices still show with no vault open", async ({ page }) => {
  await page.goto("/");
  // The backend (and the mock) is created after the page's load event; the
  // vault picker shows once it exists.
  await expect(page.getByRole("button", { name: "Open folder…" })).toBeVisible();
  await page.evaluate(() => window.__orchidMock!.menu("daily-today")); // ignored without a vault
  await page.evaluate(() => {
    window.__orchidMock!.failOpen = true;
    window.__orchidMock!.menu("open-vault");
  });
  await expect(page.getByRole("status")).toContainText("can't open");
});

test("the daily notes folder can be locked and unlocked", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("daily notes/2020-01-01.md", ""));
  await openNote(page, "Ideas");
  const folder = tree(page).getByRole("button", { name: "daily notes", exact: true });
  await folder.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "File actions" });
  await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem").first()).toHaveText("New note");
  await menu.getByRole("menuitem", { name: "Lock folder", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Folder locked against deletion");

  await folder.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Unlock folder", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Unlock folder", exact: true }).click();

  await folder.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
});
