import { expect, type Page, test } from "@playwright/test";
import { openDemo, openNote, runCommand, scrollTo, topLine } from "./helpers";

// Running a notebook's cells never moves the page: the first line on screen
// stays where it is (cells.spec.ts has the same for a note's code blocks).
const fence = (code: string) => `\`\`\`python\n${code}\n\`\`\`\n\n`;
const cells = (n: number) => `---\nlanguage: python\n---\n\n${Array.from({ length: n }, (_, i) => `# Cell ${i}\n\n${fence(`x${i} = ${i}\nprint(x${i})\nprint(x${i} + 1)`)}`).join("")}`;

async function openLong(page: Page, n = 40) {
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Long.notebook", t), cells(n));
  await openNote(page, "Long");
}

async function runAll(page: Page) {
  await runCommand(page, "Run all cells");
  await expect(page.locator(".cell-output .status").last()).toHaveClass(/\bok\b/, { timeout: 30_000 });
}

/** As the app's: the cells are analysed in a moment, and each prints line
 *  by line, as a kernel does. */
async function slowRuns(page: Page) {
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const analyze = mock.analyzeCells.bind(mock);
    mock.analyzeCells = async (...args) => {
      await new Promise((r) => setTimeout(r, 100));
      return analyze(...args);
    };
    const run = mock.runCell.bind(mock);
    mock.runCell = async (note, language, code, id, onOutput, ...rest) => {
      await new Promise((r) => setTimeout(r, 400));
      const printed: Parameters<typeof onOutput>[0][] = [];
      const exit = await run(note, language, code, id, (o) => printed.push(o), ...rest);
      for (const o of printed) {
        onOutput(o);
        await new Promise((r) => setTimeout(r, 60));
      }
      return exit;
    };
  });
}

/** Scrolled to the very bottom (twice: the first finds the real heights). */
async function toBottom(page: Page) {
  for (let i = 0; i < 2; i++) {
    await scrollTo(page, 1e6);
    await page.waitForTimeout(300);
  }
}

test("▶ on the last cell, scrolled to the bottom, leaves the page where it is", async ({ page }) => {
  await openLong(page);
  await slowRuns(page);
  await toBottom(page);
  const before = await topLine(page);
  await page.locator(".cell-run").last().click();
  await expect(page.locator(".cell-output .status").last()).toHaveClass(/\bok\b/);
  await page.waitForTimeout(300);
  expect(await topLine(page)).toEqual(before);
});

test("⇧↵ on the last cell, scrolled to the bottom, leaves the page where it is", async ({ page }) => {
  await openLong(page);
  await runAll(page);
  await slowRuns(page);
  await toBottom(page);
  await page.locator(".cm-content .cm-line", { hasText: "print(x39 + 1)" }).click();
  await page.waitForTimeout(300);
  const before = await topLine(page);
  const runs = await page.evaluate(() => window.__orchidMock!.cellsRun.length);
  await page.keyboard.press("Shift+Enter");
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.cellsRun.length)).toBe(runs + 1);
  await expect(page.locator(".cell-output .status").last()).toHaveClass(/\bok\b/);
  await page.waitForTimeout(300);
  expect(await topLine(page)).toEqual(before);
});

test("a cell run again keeps its output's height until it prints, so the page stays at the bottom", async ({ page }) => {
  await openLong(page);
  await runAll(page);
  await slowRuns(page);
  await toBottom(page);
  const before = await topLine(page);
  const slot = page.locator(".cm-cell-output").nth(-2);
  const output = slot.locator(".cell-output");
  const slotHeight = await slot.evaluate((el) => el.getBoundingClientRect().height);
  const outputHeight = await output.evaluate((el) => el.getBoundingClientRect().height);
  await page.locator(".cell-run").nth(-2).click();
  await expect(output.locator(".status")).toHaveText("running");
  expect(await slot.evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(slotHeight, 0);
  expect(await output.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(outputHeight);
  await expect(output.locator(".status")).toHaveClass(/\bok\b/);
  await page.waitForTimeout(300);
  expect(await topLine(page)).toEqual(before);
});

for (const action of ["Clear outputs", "Run all cells"]) {
  test(`The ${action} button keeps the visible notebook line in place`, async ({ page }) => {
    await openLong(page, 80);
    if (action === "Clear outputs") await runAll(page);
    await scrollTo(page, 8500);
    await page.waitForTimeout(400);
    const before = await topLine(page);
    await page.getByRole("button", { name: action, exact: true }).first().click();
    if (action === "Clear outputs") await expect(page.locator(".cm-cell-output")).toHaveCount(0);
    else await expect(page.locator(".cell-output .status").last()).toHaveClass(/\bok\b/);
    await page.waitForTimeout(500);
    // Clearing the output can expose earlier text above the same line.
    const moved = await page.locator(".cm-content > .cm-line").evaluateAll(
      (lines, was) => Math.min(...lines.filter((l) => l.textContent!.trim() === was.text).map((l) => Math.abs(l.getBoundingClientRect().top - was.y))),
      before!,
    );
    expect(moved).toBeLessThan(2);
  });
}
