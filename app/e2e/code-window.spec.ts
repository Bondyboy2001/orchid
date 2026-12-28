import { expect, type Page, test } from "@playwright/test";
import { openDemo, openNote, scroller as noteScroller } from "./helpers";

const numbers = (page: Page) => page.locator(".cm-code-numbered").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-ln"))));

const smoothTopLine = (page: Page) =>
  page.locator(".cm-code-smooth").evaluate((ov) => {
    const top = ov.getBoundingClientRect().top;
    for (const el of ov.querySelectorAll<HTMLElement>(".cm-code-smooth-line")) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top + 2) return Number(el.dataset.ln);
    }
    return 0;
  });

/** Makes the one long block scrollable with its button. */
async function makeScrollable(page: Page) {
  await page.getByRole("button", { name: "Make scrollable" }).click();
  await expect.poll(() => numbers(page)).toHaveLength(25);
}

test("a long code block shows whole until its button makes it scroll inside itself", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1800 });
  await openDemo(page);
  const code = Array.from({ length: 120 }, (_, i) => `x${i + 1} = ${i + 1}`).join("\n");
  const intro = Array.from({ length: 6 }, (_, i) => `Paragraph ${i}.\n`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Long code.md", t), `${intro}\n\`\`\`python\n${code}\n\`\`\`\n\n${intro.repeat(4)}`);
  await openNote(page, "Long code");
  await expect.poll(async () => (await numbers(page)).length).toBeGreaterThan(30);
  await expect(page.locator(".cm-code-window-thumb")).toHaveCount(0);
  await makeScrollable(page);
  await expect.poll(() => numbers(page)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  const thumb = page.locator(".cm-code-window-thumb");
  await expect(thumb).toHaveCount(1);
  const scroller = noteScroller(page);
  const thumbOffset = () => thumb.evaluate(el => {
    const first = document.querySelector(".cm-code-numbered")!;
    return el.getBoundingClientRect().top - first.getBoundingClientRect().top;
  });
  await expect.poll(async () => Math.abs(await thumbOffset())).toBeLessThan(1);

  // The wheel over the block scrolls smoothly inside the overlay, not the note.
  const line = (await page.locator(".cm-code-numbered").nth(10).boundingBox())!;
  await page.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
  const noteTop = await scroller.evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, line.height * 5);
  await expect(page.locator(".cm-code-smooth")).toBeVisible();
  await expect.poll(() => smoothTopLine(page)).toBeGreaterThanOrEqual(5);
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(noteTop);

  // Clicking the smooth overlay settles onto live lines at the clicked position,
  // and stepping down past the last shown line moves the block on.
  const box = (await page.locator(".cm-code-smooth").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 6);
  await expect(page.locator(".cm-code-smooth")).toHaveCount(0);
  const shownFirst = (await numbers(page))[0];
  expect(shownFirst).toBeGreaterThanOrEqual(4);
  expect(await numbers(page)).toHaveLength(25);
  await expect.poll(thumbOffset).toBeGreaterThan(1);

  await page.locator(".cm-code-numbered").last().click();
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await numbers(page)).at(-1)).toBe(shownFirst + 25);

  // At its end the wheel goes on to the note.
  await page.waitForTimeout(300);
  await page.mouse.wheel(0, line.height * 200);
  await expect.poll(() => smoothTopLine(page)).toBeGreaterThanOrEqual(95);
  await page.waitForTimeout(300);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(noteTop);

  // The button shows all of it again.
  await scroller.evaluate((el) => (el.scrollTop = 0));
  await page.getByRole("button", { name: "Show all code" }).click();
  await expect.poll(async () => (await numbers(page)).length).toBeGreaterThan(30);
  await expect(thumb).toHaveCount(0);
});

test("a notebook cell scrolled inside itself keeps its controls clear of the code", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 1800 });
  await openDemo(page);
  const code = Array.from({ length: 120 }, (_, i) => `x${i + 1} = ${"9".repeat(40)}`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Long cell.notebook", t), `---\nlanguage: python\n---\n\n# Digits\n\n\`\`\`python\n${code}\n\`\`\`\n`);
  await openNote(page, "Long cell");
  await makeScrollable(page);
  await expect.poll(() => numbers(page)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  // The first shown line's text starts below the controls (past its own padding).
  const clear = async () => {
    const buttons = (await page.locator(".cm-cell-button").boundingBox())!;
    const ov = page.locator(".cm-code-smooth");
    const textTop = (await ov.count())
      ? await ov.evaluate((el) => el.getBoundingClientRect().top)
      : await page.locator(".cm-code-numbered").first().evaluate((el) => el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop));
    return textTop >= buttons.y + buttons.height - 1;
  };
  expect(await clear()).toBe(true);
  const line = (await page.locator(".cm-code-numbered").nth(10).boundingBox())!;
  await page.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
  await page.mouse.wheel(0, line.height * 5);
  await expect(page.locator(".cm-code-smooth")).toBeVisible();
  await expect.poll(() => smoothTopLine(page)).toBeGreaterThanOrEqual(3);
  expect(await clear()).toBe(true);

  // Clicking settles cleanly onto live editable lines with controls still clear.
  const box = (await page.locator(".cm-code-smooth").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator(".cm-code-smooth")).toHaveCount(0);
  expect(await numbers(page)).toHaveLength(25);
  expect(await clear()).toBe(true);
});

test("a 10,001-line notebook cell can reach its end by dragging its scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 2800 });
  await openDemo(page);
  const digits = "1234567890".repeat(10);
  const code = `%%writefile digits.txt\n3.${digits}\n${`  ${digits}\n`.repeat(9999)}`;
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Large cell.notebook", t), `---\nlanguage: python\n---\n\n# Digits\n\n\`\`\`python\n${code}\`\`\`\n\nAfter the cell.\n`);
  await openNote(page, "Large cell");
  await makeScrollable(page);
  await expect.poll(() => numbers(page)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

  const thumb = (await page.locator(".cm-code-window-thumb").boundingBox())!;
  const last = (await page.locator(".cm-code-numbered").last().boundingBox())!;
  const x = thumb.x + thumb.width / 2;
  await page.mouse.move(x, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, last.y + last.height);
  await page.mouse.up();

  await expect.poll(() => numbers(page)).toEqual(Array.from({ length: 25 }, (_, i) => 9977 + i));
  await expect(page.getByText("After the cell.")).toBeVisible();
});

/** A notebook with one cell of `count` lines, open. */
async function openCell(page: Page, count: number, scrollable = true) {
  await page.setViewportSize({ width: 1000, height: 1100 });
  await openDemo(page);
  const code = Array.from({ length: count }, (_, i) => `x${i + 1} = ${i}`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Cell.notebook", t), `---\nlanguage: python\n---\n\nIntro words\n\n\`\`\`python\n${code}\n\`\`\`\n\n${"Prose.\n\n".repeat(60)}`);
  await openNote(page, "Cell");
  if (scrollable) await makeScrollable(page);
  await expect.poll(async () => (await numbers(page)).length).toBeGreaterThanOrEqual(25);
  const line = (await page.locator(".cm-code-numbered").nth(10).boundingBox())!;
  return { line, x: line.x + 80, y: line.y + line.height / 2 };
}

test("a scrollable notebook cell takes the wheel without being clicked, its thumb going along", async ({ page }) => {
  const { line, x, y } = await openCell(page, 120);
  const thumbTop = async () => (await page.locator(".cm-code-window-thumb").boundingBox())!.y;
  const before = await thumbTop();
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, line.height * 20);
  await expect.poll(() => smoothTopLine(page)).toBeGreaterThan(10);
  expect(await noteScroller(page).evaluate((el) => el.scrollTop)).toBe(0);
  expect(await thumbTop()).toBeGreaterThan(before + 20);
});

test("the wheel over a long cell not made scrollable scrolls the notebook, clicked into or not", async ({ page }) => {
  const { line, x, y } = await openCell(page, 120, false);
  const pageTop = () => noteScroller(page).evaluate((el) => el.scrollTop);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, line.height * 4);
  await expect.poll(pageTop).toBeGreaterThan(0);
  const before = await pageTop();
  await page.mouse.click(x, y);
  await page.mouse.wheel(0, line.height * 4);
  await expect.poll(pageTop).toBeGreaterThan(before);
  await expect(page.locator(".cm-code-smooth")).toHaveCount(0);
});

test("a cell with text selected scrolls smoothly, the selection drawn with it; a drag after scrolling selects", async ({ page }) => {
  const { line, x, y } = await openCell(page, 120);
  await page.mouse.click(x, y);
  await page.keyboard.press("ControlOrMeta+a");
  // Selecting it all goes to its end.
  await expect.poll(async () => (await numbers(page)).at(-1)).toBe(120);
  await page.mouse.wheel(0, -line.height * 60);
  await expect(page.locator(".cm-code-smooth")).toBeVisible();
  await expect.poll(() => smoothTopLine(page)).toBeLessThan(50);
  // Every line showing has its highlight, on its text.
  const uncovered = () => page.locator(".cm-code-smooth").evaluate((ov) => {
    const view = ov.getBoundingClientRect();
    const boxes = [...ov.querySelectorAll(".cm-code-selection")].map((b) => b.getBoundingClientRect());
    return [...ov.querySelectorAll(".cm-code-smooth-line")].filter((l) => {
      const r = l.getBoundingClientRect();
      return r.bottom > view.top && r.top < view.bottom && !boxes.some((b) => Math.abs(b.top - r.top) < 1 && Math.abs(b.bottom - r.bottom) < 1 && b.width > 20);
    }).length;
  });
  await expect.poll(uncovered).toBe(0);

  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(page.locator(".cm-code-selection")).toHaveCount(0);
  await page.mouse.move(x, y + line.height * 3, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator(".cm-code-selection")).toHaveCount(4);
});

test("a 10,000-line cell scrolls smoothly, its lines filled in as they come", async ({ page }) => {
  const { line, x, y } = await openCell(page, 10_000);
  await page.mouse.click(x, y);
  await page.mouse.wheel(0, line.height * 5);
  const overlay = page.locator(".cm-code-smooth");
  await expect(overlay).toBeVisible();
  const middle = () => overlay.evaluate((ov) => {
    const r = ov.getBoundingClientRect();
    return document.elementFromPoint(r.left + 80, r.top + r.height / 2)?.closest(".cm-code-smooth-line")?.textContent ?? "";
  });
  await overlay.evaluate((ov) => (ov.scrollTop = ov.scrollHeight / 2));
  await expect.poll(middle).toMatch(/^x50\d\d = 50\d\d$/);
  expect(await page.locator(".cm-code-smooth-line").count()).toBeLessThan(1500);
  await overlay.evaluate((ov) => (ov.scrollTop = ov.scrollHeight));
  await expect(page.getByText("x10000 = 9999", { exact: true })).toBeInViewport();
  // A key settles it onto the live lines there.
  await page.keyboard.press("Shift");
  await expect(overlay).toHaveCount(0);
  await expect.poll(async () => (await numbers(page)).at(-1)).toBe(10_000);
});

test("an edit elsewhere leaves a cell being scrolled as it is, over its lines", async ({ page }) => {
  const { line, x, y } = await openCell(page, 120);
  await page.mouse.click(x, y);
  await page.mouse.wheel(0, line.height * 20);
  await expect.poll(() => smoothTopLine(page)).toBeGreaterThan(15);
  const overlay = page.locator(".cm-code-smooth");
  const place = () => overlay.evaluate((el) => [el.scrollTop, el.getBoundingClientRect().top - document.querySelector(".cm-code-numbered")!.getBoundingClientRect().top]);
  const before = await place();
  await overlay.evaluate((el) => {
    (el as HTMLElement).dataset.same = "yes";
    const { view } = (document.querySelector(".cm-content") as unknown as { cmTile: { view: { state: { doc: { toString(): string } }; dispatch(tr: object): void } } }).cmTile;
    view.dispatch({ changes: { from: view.state.doc.toString().indexOf("Intro words"), insert: "One more line.\n\n" } });
  });
  await expect(page.getByText("One more line.")).toBeVisible();
  await expect(overlay).toHaveAttribute("data-same", "yes");
  await expect.poll(async () => (await place()).map(Math.round)).toEqual(before.map(Math.round));
  // A click there still lands on the line under it.
  const at = await smoothTopLine(page);
  const box = (await overlay.boundingBox())!;
  await page.mouse.click(box.x + 80, box.y + 4);
  await expect(overlay).toHaveCount(0);
  expect(Math.abs((await numbers(page))[0] - at)).toBeLessThanOrEqual(1);
});

test("a swipe in the first notebook opened isn't lost while other stylesheets are loading", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  await page.route(/(ModalSearch|QuickSwitcher|Marked|CommandPalette)-[^/]*\.css/, async (route) => {
    await released;
    await route.continue();
  });
  const { line, x, y } = await openCell(page, 120);
  await page.mouse.click(x, y);
  await page.mouse.wheel(0, line.height * 6);
  await expect.poll(() => smoothTopLine(page), { timeout: 3000 }).toBeGreaterThan(3);
  release();
});
