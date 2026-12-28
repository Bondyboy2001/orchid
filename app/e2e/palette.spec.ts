import { expect, test } from "@playwright/test";
import { MAC, openDemo, openNote } from "./helpers";

test("the command palette shows keycaps and highlights matches", async ({ page }) => {
  await openDemo(page);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const first = palette.getByRole("option").first();
  // Opened over a resting mouse: the first row stays selected until the mouse moves.
  const box = await page.getByRole("button", { name: "Go to file" }).boundingBox();
  await page.mouse.move(box!.x + 5, box!.y + 5);
  await page.keyboard.press("ControlOrMeta+p");
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(first.locator(".key")).toHaveText([MAC ? "⌘" : "Ctrl", "O"]);

  // Each word typed must appear as written: "br" is in "Show broken links",
  // but not spread over "Toggle sidebar".
  await page.keyboard.type("br");
  await expect(first).toContainText("Show broken links");
  await expect(first.locator("mark")).toHaveText(["br"]);
  await expect(palette.getByRole("option", { name: /Toggle sidebar/ })).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("br sh");
  await expect(first).toContainText("Show broken links");
  await expect(first.locator("mark")).toHaveText(["Sh", "br"]);

  await page.keyboard.type("zzz");
  await expect(palette.getByRole("option")).toHaveCount(0);
  await expect(palette).toContainText("No matching commands");

  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
});

test("closing ⌘P, ⌘O or Settings (opened from ⌘P) gives the keyboard back to the note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await editor.click();
  for (const [open, name] of [["ControlOrMeta+p", "Command palette"], ["ControlOrMeta+o", "Quick switcher"]]) {
    await page.keyboard.press(open);
    // Loaded as it opens: an Escape before it shows would close nothing.
    await expect(page.getByRole("dialog", { name })).toBeVisible();
    await expect(editor).not.toBeFocused();
    await page.keyboard.press("Escape");
    await expect(editor).toBeFocused();
  }
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor).toBeFocused();
  await page.keyboard.type("typed");
  await expect(editor).toContainText("typed");
});
