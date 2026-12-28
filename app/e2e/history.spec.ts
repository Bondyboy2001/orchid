import { expect, test } from "@playwright/test";
import { DOC_END, fileText, openDemo, openNote } from "./helpers";

test("Note history lists earlier versions by day, shows what restoring one changes, and restores it as an undoable edit", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  // Opened, it loses the heading that repeats its name.
  await expect.poll(() => fileText(page, "Ideas.md")).not.toContain("# Ideas");
  const before = await fileText(page, "Ideas.md");
  // Typed in Orchid, then changed by another app (the copilot's agent, say).
  await page.locator(".cm-content").first().click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("Mine.");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("Mine.");
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "Rewritten by the agent.\n"));
  await expect(page.locator(".cm-content").first()).toContainText("Rewritten by the agent.");

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("note history");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Note history" });
  const versions = dialog.getByRole("listbox", { name: "Versions" });
  await expect(versions).toBeFocused();
  // The file as it is now isn't listed: the typed version, then the first.
  await expect(versions.getByRole("option")).toHaveCount(2);
  await expect(versions).toContainText("Today");
  await expect(versions.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  // The file's name on top; what restoring the version changes under it.
  await expect(dialog.getByRole("heading", { level: 1 })).toHaveText("Ideas");
  await expect(dialog.locator("del")).toContainText("Rewritten by the agent.");
  await expect(dialog.locator("ins").last()).toContainText("Mine.");

  await page.keyboard.press("ArrowDown");
  await expect(versions.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(dialog.locator("ins")).not.toContainText(["Mine."]);
  await page.keyboard.press("ArrowUp");
  await page.evaluate(() => {
    const copied: string[] = [];
    (window as unknown as { copied: string[] }).copied = copied;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) } });
  });
  await dialog.getByRole("button", { name: "Copy" }).click();
  // A tick in its place for a moment, as every copy button.
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([`${before}Mine.`]);
  await dialog.getByRole("button", { name: "Restore" }).click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Restore the version from Today");
  await ask.getByRole("button", { name: "Restore" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Restored the version from Today");
  await expect.poll(() => fileText(page, "Ideas.md")).toBe(`${before}Mine.`);
  await expect(page.locator(".cm-content").first()).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".cm-content").first()).toContainText("Rewritten by the agent.");
});

test("a note with no earlier versions says so; Escape closes the dialog", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("note history");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Note history" });
  await expect(dialog).toContainText("No earlier versions");
  await expect(dialog.getByRole("heading", { level: 1 })).toHaveText("Welcome");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
