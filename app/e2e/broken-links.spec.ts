import { expect, test } from "@playwright/test";
import { activeTab, openDemo, runCommand } from "./helpers";

test("Show broken links lists dead links and opens one at its line", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Links.md", "fine [[Ideas]]\n\nsee [[Gone note]]\n"));

  await runCommand(page, "broken links");
  const dialog = page.getByRole("dialog", { name: "Broken links" });
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(dialog.getByRole("option").first()).toContainText("Links");
  await expect(dialog.getByRole("option").first()).toContainText("Gone note");

  await page.keyboard.type("nothing like it");
  await expect(dialog.getByRole("option")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("gone");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(activeTab(page)).toContainText("Links");
});

test("Show broken links says so when there are none", async ({ page }) => {
  await openDemo(page);
  await runCommand(page, "broken links");
  await expect(page.getByText("No broken links")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Broken links" })).toHaveCount(0);
});
