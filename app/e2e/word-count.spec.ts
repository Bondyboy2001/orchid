import { expect, test } from "@playwright/test";
import { LINE_END, LINE_START, openDemo, openNote } from "./helpers";

test("selected text shows its word and character count; the palette counts the note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const chip = page.locator(".cm-selection-count");
  await expect(chip).toBeHidden();
  await page.locator(".cm-line", { hasText: "Orchid opens your Obsidian vault" }).click();
  await page.keyboard.press(LINE_START);
  await page.keyboard.press(`Shift+${LINE_END}`);
  await expect(chip).toHaveText("9 words · 47 characters");
  // Gone once nothing is selected.
  await page.keyboard.press("ArrowRight");
  await expect(chip).toBeHidden();

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("word count");
  await page.keyboard.press("Enter");
  await expect(page.locator(".toast-region")).toContainText(/\d+ words · \d+ characters/);
});

test("the count of selected words keeps clear of the copilot's button", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+a");
  const count = page.locator(".cm-selection-count");
  await expect(count).toBeVisible();
  const [chip, orb] = [(await count.boundingBox())!, (await page.getByRole("button", { name: "Show copilot" }).boundingBox())!];
  expect(chip.x + chip.width).toBeLessThanOrEqual(orb.x);
});
