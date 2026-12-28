import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { fileText, openDemo, runCommand, tree } from "./helpers";

const NOTEBOOK = [
  "---",
  "language: python",
  "---",
  "",
  "# Chapter 9",
  "",
  "```python",
  "x = 1",
  "```",
  "",
  "## 9-1. Restaurant",
  "",
  "## Nothing like it",
  "",
  "See [[labelled.pdf#page=3]] here.",
  "",
].join("\n");

/** The labelled test PDF (pages i, 40, 41; page 3 holds "9-1. Restaurant…")
 *  in a pane on the right, a notebook on the left. */
async function layout(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/labelled.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("labelled.pdf", Uint8Array.from(b)), bytes);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Exercises.notebook", t), NOTEBOOK);
  await tree(page).getByRole("button", { name: "labelled.pdf", exact: true }).click();
  await expect(page.locator(".pdfViewer .page")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await tree(page).getByRole("button", { name: "Exercises", exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  return page.getByRole("toolbar", { name: "PDF" }).getByRole("textbox", { name: "Page" });
}

const line = (page: Page, text: string) => page.locator(".cm-line", { hasText: text }).first();

test("the page box shows and takes printed page numbers, then physical ones", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/labelled.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("labelled.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "labelled.pdf", exact: true }).click();
  const toolbar = page.getByRole("toolbar", { name: "PDF" });
  const box = toolbar.getByRole("textbox", { name: "Page" });
  await expect(toolbar).toContainText("of 3");
  await expect(box).toHaveValue("i");
  await box.fill("40");
  await box.press("Enter");
  await expect(box).toHaveValue("40");
  await box.fill("3");
  await box.press("Enter");
  await expect(box).toHaveValue("41");
  await box.fill("i");
  await box.press("Enter");
  await expect(box).toHaveValue("i");
  // Not a label, not a page: the page stays.
  await box.fill("zz");
  await box.press("Enter");
  await expect(box).toHaveValue("i");
});

test("following a link to the PDF beside turns that PDF instead of adding a tab", async ({ page }) => {
  const box = await layout(page);
  await expect(box).toHaveValue("i");
  await page.locator(".cm-wikilink", { hasText: "labelled.pdf" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(box).toHaveValue("41");
  await expect(page.getByRole("tab", { name: "labelled" })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Exercises", selected: true })).toBeVisible();
});

test("⌥⇧⌘↓ and ⌥⇧⌘↑ turn the PDF beside and leave the caret in the notebook", async ({ page }) => {
  const box = await layout(page);
  await line(page, "Chapter 9").click();
  await runCommand(page, "Next page in PDF beside");
  await expect(box).toHaveValue("40");
  await page.keyboard.press("Shift+Alt+ControlOrMeta+ArrowUp");
  await expect(box).toHaveValue("i");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Shift+Alt+ControlOrMeta+ArrowDown");
  await expect(box).toHaveValue("40");
  await page.keyboard.press("Shift+Alt+ControlOrMeta+ArrowDown");
  await expect(box).toHaveValue("41");
  await page.keyboard.press("Shift+Alt+ControlOrMeta+ArrowUp");
  await expect(box).toHaveValue("40");
  await expect(page.locator(".cm-content").first()).toBeFocused();
  // Offered in the palette only while a PDF shows beside.
  await page.keyboard.press("ControlOrMeta+p");
  await expect(page.getByRole("textbox", { name: "Command" })).toBeVisible();
  await page.getByRole("textbox", { name: "Command" }).fill("in PDF beside");
  await expect(page.getByRole("option")).toHaveCount(3);
});

test("Show in PDF beside takes the heading at the caret to its exercise, or says it isn't there", async ({ page }) => {
  const box = await layout(page);
  await line(page, "9-1. Restaurant").click();
  await runCommand(page, "Show in PDF beside");
  await expect(box).toHaveValue("41");
  await line(page, "Nothing like it").click();
  await runCommand(page, "Show in PDF beside");
  await expect(page.getByRole("status")).toContainText("Not found in the PDF");
});

test("right-clicking a heading offers Show in PDF beside", async ({ page }) => {
  const box = await layout(page);
  await line(page, "9-1. Restaurant").click({ button: "right" });
  await page.getByRole("menu", { name: "Editor" }).getByRole("menuitem", { name: "Show in PDF beside" }).click();
  await expect(box).toHaveValue("41");
  // Not on a line that isn't a heading.
  await line(page, "See ").click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Editor" }).getByRole("menuitem", { name: "Show in PDF beside" })).toHaveCount(0);
});

test("selected PDF text can be added to the notebook beside as a new exercise", async ({ page }) => {
  await layout(page);
  const span = page.locator(".pdfViewer .page").nth(2).locator(".textLayer span").first();
  await span.scrollIntoViewIfNeeded();
  await span.evaluate((s) => {
    const range = document.createRange();
    range.selectNodeContents(s);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  const at = (await span.boundingBox())!;
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2, { button: "right" });
  await page.getByRole("menu", { name: "Selected text" }).getByRole("menuitem", { name: "Add to notebook beside" }).click();
  await expect.poll(() => fileText(page, "Exercises.notebook")).toContain("\n\n## 9-1. Restaurant: make a class\n\n```python\n\n```\n");
  // The caret is in the new cell.
  await page.keyboard.type("y = 2");
  await expect.poll(() => fileText(page, "Exercises.notebook")).toContain("```python\ny = 2\n```");
});

test("the PDF's selection menu has no notebook item without a notebook beside", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/labelled.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("labelled.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "labelled.pdf", exact: true }).click();
  const span = page.locator(".pdfViewer .page").first().locator(".textLayer span").first();
  await span.evaluate((s) => {
    const range = document.createRange();
    range.selectNodeContents(s);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  const at = (await span.boundingBox())!;
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2, { button: "right" });
  await expect(page.getByRole("menu", { name: "Selected text" }).getByRole("menuitem", { name: "Add to notebook beside" })).toHaveCount(0);
});
