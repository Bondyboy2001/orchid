import { expect, test } from "@playwright/test";
import { activeTab, fileText, openDemo, openNote, tree } from "./helpers";

async function openTrash(page: import("@playwright/test").Page) {
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("trash");
  await page.keyboard.press("Enter");
  return page.getByRole("dialog", { name: "Trash" });
}

async function deleteActiveNote(page: import("@playwright/test").Page) {
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("delete note");
  await page.keyboard.press("Enter");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
}

test("a deleted note waits in the trash, shows its text and restores where it was, opened", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const text = await fileText(page, "Ideas.md");
  await deleteActiveNote(page);
  await expect(tree(page).getByRole("button", { name: "Ideas", exact: true })).toHaveCount(0);

  const dialog = await openTrash(page);
  const list = dialog.getByRole("listbox", { name: "Deleted files" });
  await expect(list).toBeFocused();
  await expect(list).toContainText("Today");
  await expect(list.getByRole("option", { name: "Ideas" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog).toContainText(text.trim().split("\n")[0]);
  // ↵ restores at once (it never overwrites), and opens it.
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Restored “Ideas”");
  await expect(dialog).toHaveCount(0);
  await expect(activeTab(page)).toContainText("Ideas");
  await expect(tree(page).getByRole("button", { name: "Ideas", exact: true })).toBeVisible();
  expect(await fileText(page, "Ideas.md")).toBe(text);
});

test("Delete in the trash deletes for good, after asking", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await deleteActiveNote(page);
  const dialog = await openTrash(page);
  await dialog.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(dialog).toContainText("Trash is empty");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a deleted folder shows what was in it", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    await mock.createNote("Box/b.md", "b");
    await mock.createNote("Box/Inner/a.md", "a");
    await mock.deletePath("Box");
  });
  const dialog = await openTrash(page);
  await expect(dialog.getByRole("listbox", { name: "Deleted files" }).getByRole("option", { name: "Box" })).toHaveAttribute("aria-selected", "true");
  const inside = dialog.getByRole("list", { name: "In this folder" });
  await expect(inside.getByRole("listitem")).toHaveText(["Inner", "a", "b"]);
});
