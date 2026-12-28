import { expect, type Page, test } from "@playwright/test";
import { DOC_END, DOC_START, openDemo, openNote, scroller, scrollTo } from "./helpers";

const scrollState = (page: Page) =>
  scroller(page).evaluate((s) => ({ top: Math.round(s.scrollTop), height: s.scrollHeight }));

const para = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} with some words.\n`).join("\n");
const table = "| Name | Role | Notes |\n| --- | --- | --- |\n" +
  Array.from({ length: 15 }, (_, i) => `| Row ${i} | Something | A longer note that may wrap across the cell when narrow ${i} |`).join("\n") + "\n";
const blocks = {
  table: () => table,
  maths: (k: number) => `$$\n\\int_0^1 x^${k}\\,dx = \\frac{1}{${k + 1}}\n$$\n`,
  diagram: (k: number) => `\`\`\`mermaid\ngraph TD\nA${k}-->B${k}\nB${k}-->C${k}\nC${k}-->D${k}\n\`\`\`\n`,
};

for (const [kind, block] of Object.entries(blocks)) {
  test(`a note of ${kind} blocks keeps its height while scrolled through, from the bottom up`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await openDemo(page);
    const text = `# Blocks\n\n${Array.from({ length: 6 }, (_, k) => `## Section ${k}\n\n${para}\n${block(k)}\n`).join("")}`;
    await page.evaluate((t) => window.__orchidMock!.createNote("Blocks.md", t), text);
    await openNote(page, "Blocks");
    // The end of a long note is parsed half a second or so after it opens,
    // and its blocks are only guessed at (rather than counted as text) then.
    await page.waitForTimeout(1200);
    let opened = (await scrollState(page)).height;
    await scrollTo(page, opened);
    // Diagrams are sized once Pele has loaded, with the first one drawn.
    if (kind === "diagram") {
      await page.locator(".cm-diagram svg.pele").first().waitFor();
      await page.waitForTimeout(300);
      opened = (await scrollState(page)).height;
      await scrollTo(page, opened);
    }
    // Up a screen at a time: each block CodeMirror draws on the way was
    // guessed close enough that the note doesn't grow under the reader.
    let { top } = await scrollState(page);
    while (top > 0) {
      await scrollTo(page, Math.max(0, top - 600));
      await page.waitForTimeout(80);
      const now = await scrollState(page);
      expect(Math.abs(now.top - Math.max(0, top - 600)), `scrolled to ${now.top}, not ${top - 600}`).toBeLessThan(60);
      top = now.top;
    }
    const final = (await scrollState(page)).height;
    // Before height guesses six 15-row tables measured 9,593 px on opening and 14,476 px once seen.
    expect(Math.abs(final - opened) / final).toBeLessThan(0.04);
  });
}

test("a heading holding the caret keeps its size scrolled off screen, so the note doesn't jump", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await openDemo(page);
  const body = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} with some words to fill the line a little.\n`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Long.md", t), `# A big heading at the top\n\n${body}`);
  await openNote(page, "Long");
  await page.locator(".cm-h1").first().click();
  const heading = page.locator(".cm-line", { hasText: "A big heading" });
  const tall = (await heading.boundingBox())!.height;
  const { height } = await scrollState(page);
  // A scrollbar drag in an editor without focus: CodeMirror doesn't hide a shift then.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  for (const y of [600, 1200, 1800]) {
    await scrollTo(page, y);
    await page.waitForTimeout(150);
    expect((await scrollState(page)).top).toBe(y);
  }
  await expect(heading).toHaveClass(/cm-h1/);
  expect((await heading.boundingBox())!.height).toBeCloseTo(tall, 0);
  expect((await scrollState(page)).height).toBe(height);
});

test("while ⌘F is open, each match is marked down the editor's right edge, the selected one stronger", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await openDemo(page);
  const lines = Array.from({ length: 120 }, (_, i) => (i % 40 === 5 ? `apple ${i}` : `line ${i}`)).join("\n\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Marks.md", t), lines);
  await openNote(page, "Marks");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_START);
  const marks = page.locator(".cm-find-mark");
  await expect(marks).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find" }).pressSequentially("apple");
  await expect(marks).toHaveCount(3);
  await expect(page.locator(".cm-find-mark-current")).toHaveCount(1);
  // In order down the scroller's height, right of the text. (A change of
  // layout draws the marks anew, so they're measured till they settle.)
  await expect(async () => {
    const boxes = await marks.evaluateAll((ms) => ms.map((m) => m.getBoundingClientRect()));
    const area = (await scroller(page).boundingBox())!;
    expect(boxes).toHaveLength(3);
    for (const b of boxes) {
      expect(b.top).toBeGreaterThanOrEqual(area.y - 2);
      expect(b.bottom).toBeLessThanOrEqual(area.y + area.height + 2);
      expect(b.right).toBeGreaterThan(area.x + area.width - 12);
    }
    expect(boxes[0].top).toBeLessThan(boxes[1].top);
    expect(boxes[1].top).toBeLessThan(boxes[2].top);
  }).toPass({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await expect(marks).toHaveCount(0);
});

test("a diagram's expand button shows it over the window, zoomed with + − 0; Esc closes it", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await openDemo(page);
  const text = "# T\n\n```mermaid\nflowchart TD\n  A[Start] --> B[Middle] --> C[End]\n```\n\nAfter.\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await editor.locator(".cm-line", { hasText: "After." }).click();
  await editor.locator(".cm-diagram svg.pele").waitFor();
  await editor.locator(".cm-diagram").hover();
  const expand = editor.getByRole("button", { name: "Show the diagram over the window" });
  // Bare, as the <> beside it is.
  await expect(expand).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expand.click();
  const viewer = page.getByRole("dialog", { name: "Diagram" });
  const svg = viewer.locator("svg.pele");
  await expect(svg).toBeVisible();
  const fitted = (await svg.boundingBox())!;
  // Fitted to the window, and bigger than in the note.
  expect(fitted.height).toBeGreaterThan(400);
  await page.keyboard.press("=");
  expect((await svg.boundingBox())!.height).toBeGreaterThan(fitted.height * 1.2);
  await page.keyboard.press("0");
  expect((await svg.boundingBox())!.height).toBeCloseTo(fitted.height, 0);
  // Dragging pans it.
  await page.mouse.move(500, 350);
  await page.mouse.down();
  await page.mouse.move(400, 300, { steps: 4 });
  await page.mouse.up();
  expect((await svg.boundingBox())!.x).toBeCloseTo(fitted.x - 100, 0);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  // The note is as it was: drawn, not showing its source.
  await expect(editor.locator(".cm-diagram")).toHaveCount(1);
});

test("editing a long note keeps Markdown headings at both ends", async ({ page }) => {
  await openDemo(page);
  const body = "A paragraph with **bold** text and a [[link]].\n\n".repeat(6000);
  const text = "Start\n\n## First section\n\n" + body + "## Last section\n\nEnd";
  await page.evaluate((t) => window.__orchidMock!.createNote("Sections.md", t), text);
  await openNote(page, "Sections");
  const content = page.locator(".cm-content");
  await content.focus();
  await page.keyboard.press(DOC_START);
  await page.keyboard.type("Hello ");
  await expect(content.locator(".cm-h2")).toContainText(["First section"]);
  await page.keyboard.press(DOC_END);
  await page.keyboard.type(" here!");
  await page.keyboard.press("Backspace");
  await expect(content.locator(".cm-h2")).toContainText(["Last section"]);
  await expect(content).toContainText("End here");
  await page.keyboard.press(DOC_START);
  await expect(content).toContainText("Hello Start");
  await expect(content.locator(".cm-h2")).toContainText(["First section"]);
});
