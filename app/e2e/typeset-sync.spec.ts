import { expect, test } from "@playwright/test";
import { oddWidthsPdf, openDemo, tree } from "./helpers";

/** Add a file to the mock vault and open it from the tree. */
async function openFile(page: import("@playwright/test").Page, path: string, text: string) {
  await page.evaluate(([p, t]) => window.__orchidMock!.createNote(p, t), [path, text]);
  await tree(page).getByRole("button", { name: path, exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
}

test(
  "a click in a Typst file scrolls its pages to the spot and marks it; " +
    "a click on a page goes back to the text",
  async ({ page }) => {
    await openDemo(page);
    const source = ["= Title", "Intro words", "#pagebreak()", "Second page", "#pagebreak()", "Third page"];
    await openFile(page, "paper.typ", source.join("\n"));
    const preview = page.getByRole("region", { name: "Preview" });
    const pages = preview.locator(".pdf-page");
    await expect(pages).toHaveCount(3);
    const scroller = preview.locator(".pages");
    const editor = page.locator(".cm-content").first();

    // A click: the third page comes into view, its line marked for a moment.
    await editor.locator(".cm-line", { hasText: "Third page" }).click();
    const mark = pages.nth(2).locator(".sync-mark");
    await expect(mark).toHaveCount(1);
    await expect(mark).toBeInViewport();
    const box = (await mark.boundingBox())!;
    const text = (await pages.nth(2).getByText("Third page").boundingBox())!;
    expect(box.y).toBeLessThan(text.y + text.height / 2);
    expect(box.y + box.height).toBeGreaterThan(text.y + text.height / 2);
    // Drawn in the theme's highlight colour, and gone once it has faded.
    expect(await mark.evaluate((el) => getComputedStyle(el).mixBlendMode)).toBe("multiply");
    await expect(mark).toHaveCount(0, { timeout: 4000 });

    // Selecting text (a drag) leaves the pages be.
    await scroller.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
    const line = (await editor.locator(".cm-line", { hasText: "Third page" }).boundingBox())!;
    await page.mouse.move(line.x + 2, line.y + line.height / 2);
    await page.mouse.down();
    await page.mouse.move(line.x + 60, line.y + line.height / 2, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(preview.locator(".sync-mark")).toHaveCount(0);
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);

    // ⌘-click does the same as a click, without adding a second caret.
    await editor.locator(".cm-line", { hasText: "Second page" }).click({ modifiers: ["ControlOrMeta"] });
    await expect(pages.nth(1).locator(".sync-mark")).toHaveCount(1);
    await expect(page.locator(".cm-cursor-primary ~ .cm-cursor, .cm-cursor-secondary")).toHaveCount(0);

    // A click on the first page's second row: the caret goes to that line,
    // the word clicked flashed there.
    await scroller.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
    await pages.first().getByText("Intro words").click({ position: { x: 4, y: 6 } });
    await expect(editor.locator(".cm-flash")).toHaveText("Intro");
    await page.keyboard.type("X");
    await expect(editor.locator(".cm-line").nth(1)).toHaveText("XIntro words");

  },
);

test("a preview keeps the pages near the view drawn, and fewer once it settles", async ({ page }) => {
  await page.clock.install();
  await openDemo(page);
  await openFile(page, "long.typ", Array.from({ length: 16 }, (_, i) => `Page ${i + 1} words`).join("\n#pagebreak()\n"));
  const preview = page.getByRole("region", { name: "Preview" });
  const pages = preview.locator(".pdf-page");
  await expect(pages).toHaveCount(16);
  const canvas = (n: number) => pages.nth(n - 1).locator("canvas");
  const show = (n: number) => pages.nth(n - 1).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect(canvas(1)).toBeAttached();
  for (let n = 2; n <= 10; n++) {
    await show(n);
    await page.clock.runFor(50);
    await expect(canvas(n)).toBeAttached();
  }
  await expect(canvas(1)).toHaveCount(0);
  const drawn = () => preview.locator(".pdf-page canvas").count();
  const reading = await drawn();
  await page.clock.runFor(11_000);
  await expect.poll(drawn).toBeLessThan(reading);
  await expect(canvas(10)).toBeAttached();
  // Drawn again on the way back, text and all.
  await show(1);
  await expect(canvas(1)).toBeAttached();
  await expect(pages.first().getByText("Page 1 words")).toBeAttached();
});

test("a preview pdf.js draws (Linux) selects by the printed letters", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((bytes) => {
    const mock = window.__orchidMock!;
    const typeset = mock.typeset.bind(mock);
    mock.typeset = async (...asked) => ({ ...(await typeset(...asked)), pdf: Uint8Array.from(bytes) });
  }, oddWidthsPdf());
  await openFile(page, "odd.typ", "iiii mmmm iiii");
  const line = page.getByRole("region", { name: "Preview" }).locator(".textLayer span[role=presentation]");
  await expect(line).toHaveText("iiii mmmm iiii");
  const box = (await line.boundingBox())!;
  const at = (letters: number) => box.x + (box.width * letters) / 9000;
  const y = box.y + box.height / 2;
  await page.mouse.move(at(3900) + 1, y);
  await page.mouse.down();
  await page.mouse.move(at(5100) - 1, y, { steps: 5 });
  await page.mouse.up();
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("mmmm");
});
