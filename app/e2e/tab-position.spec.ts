import { expect, type Page, test } from "@playwright/test";
import { newEmptyTab, openDemo, openNote, scroller, scrollTo, topLine } from "./helpers";

const notebook = (n: number) =>
  `---\nlanguage: python\n---\n\n# Nb\n\n` +
  Array.from({ length: n }, (_, i) => `Prose before cell ${i}.\n\n\`\`\`python\nx${i} = ${i}\nprint(x${i})\n\`\`\`\n\n`).join("");

const top = (page: Page) => scroller(page).evaluate((s) => Math.round(s.scrollTop));

async function switchTab(page: Page, name: string) {
  const pane = page.getByRole("region", { name: "Pane" }).first();
  await pane.getByRole("tab", { name }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await page.waitForTimeout(600);
}

/** Click the centre of a visible editor line: the caret lands there. */
async function clickVisibleLine(page: Page) {
  const box = await scroller(page).evaluate((s) => {
    const { top, bottom } = s.getBoundingClientRect();
    const lines = [...s.querySelectorAll(".cm-line")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= top && r.bottom <= bottom && el.textContent!.trim();
    });
    const el = lines[Math.floor(lines.length / 2)];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + 40, y: (r.top + r.bottom) / 2 };
  });
  await page.mouse.click(box!.x, box!.y);
  await page.waitForTimeout(400);
}

/** A notebook scrolled with the caret left above the viewport, and where it sits. */
async function leaveScrolled(page: Page) {
  await scrollTo(page, 1500);
  await clickVisibleLine(page);
  await scrollTo(page, (await top(page)) + 300);
  await page.waitForTimeout(500);
  return { top: await top(page), line: await topLine(page) };
}

test("a notebook keeps its scroll position when its tab is left and clicked back", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Other.md", "# Other\n\nother text\n"));
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Nb.notebook", t), notebook(60));
  await openNote(page, "Nb");
  await newEmptyTab(page);
  await openNote(page, "Other");
  await switchTab(page, "Nb");

  const before = await leaveScrolled(page);
  await switchTab(page, "Other");
  await switchTab(page, "Nb");

  expect(Math.abs((await top(page)) - before.top)).toBeLessThan(100);
  expect((await topLine(page))?.text).toBe(before.line?.text);
});

test("a notebook keeps its scroll when left by opening another file in a new tab", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Other.md", "# Other\n\nother text\n"));
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Nb.notebook", t), notebook(60));
  await openNote(page, "Nb");
  await page.waitForTimeout(800);

  const before = await leaveScrolled(page);
  // This leave unmounts the editor with its DOM already gone, so no
  // scroll snapshot can be taken on the way out.
  await newEmptyTab(page);
  await openNote(page, "Other");
  await switchTab(page, "Nb");

  expect(Math.abs((await top(page)) - before.top)).toBeLessThan(100);
  expect((await topLine(page))?.text).toBe(before.line?.text);
});

test("regular note tabs keep scroll and undo but pick up external edits", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    await m.createNote("Scroll.md", Array.from({ length: 300 }, (_, i) => `Line ${i}`).join("\n\n"));
    await m.createNote("Neighbor.md", "Original text");
  });
  await openNote(page, "Scroll");
  await newEmptyTab(page);
  await openNote(page, "Neighbor");
  await switchTab(page, "Scroll");
  await scrollTo(page, 1500);
  await clickVisibleLine(page);
  await page.keyboard.insertText("roundtrip");
  const before = await top(page);
  await switchTab(page, "Neighbor");
  await expect(page.locator(".cm-content")).toHaveText("Original text");
  await switchTab(page, "Scroll");
  expect(Math.abs((await top(page)) - before)).toBeLessThan(5);
  await expect(page.locator(".cm-content")).toContainText("roundtrip");
  await page.locator(".cm-content").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".cm-content")).not.toContainText("roundtrip");
  await page.evaluate(() => window.__orchidMock!.externalWrite("Neighbor.md", "Updated externally"));
  await switchTab(page, "Neighbor");
  await expect(page.locator(".cm-content")).toHaveText("Updated externally");
});
