import { expect, type Page, test } from "@playwright/test";
import { openDemo, openNote, runCommand } from "./helpers";

const read = (page: Page, path: string) =>
  page.evaluate((p) => new TextDecoder().decode(window.__orchidMock!.bytesOf(p)), path);

/** Everything a note draws, and far more lines than a screen holds. */
const NOTE = [
  "---", "tags: [a]", "---",
  "Intro with **bold**, $x^2$, [a site](https://example.com) and [below](#last-part).", "",
  "## Maths and pictures", "",
  "$$", "\\int_0^1 x\\,dx = \\frac12", "$$", "",
  "```mermaid", "graph LR", "A[Start] --> B[Finish]", "```", "",
  "![[Ideas.png]]", "",
  "```python", "def f(x):", "    return x + 1  # one more", "```", "",
  "> [!tip]- Folded", "> Hidden until opened", "",
  "| Name | Count |", "|---|---|", "| apples | 3 |", "",
  "<details><summary>More</summary>", "", "Inside *details*", "", "</details>", "",
  ...Array.from({ length: 300 }, (_, i) => `Paragraph ${i} of a long note.\n`),
  "## Last part", "", "- [x] done", "- item", "", "The very end.",
].join("\n");

test("a note exports whole, as a light page of its own, and never over another file's PDF", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((text) => window.__orchidMock!.externalWrite("Ideas.md", text), NOTE);
  await openNote(page, "Ideas");
  await runCommand(page, "Export as PDF");
  await expect(page.getByText("Exported Ideas.pdf")).toBeVisible({ timeout: 20_000 });
  const html = await read(page, "Ideas.pdf");
  if (process.env.PRINT_TO) (await import("node:fs")).writeFileSync(process.env.PRINT_TO, html);

  // Read as Chrome would: alone, with nothing of the app's to load.
  const alone = await page.context().newPage();
  await alone.setContent(html);
  await expect(alone.locator("h1.print-title")).toHaveText("Ideas");
  await expect(alone.locator(".cm-content")).toContainText("Paragraph 150 of a long note.");
  await expect(alone.locator(".cm-content")).toContainText("The very end.");
  await expect(alone.locator(".cm-content")).toContainText("Hidden until opened");
  await expect(alone.getByText("Inside details")).toBeVisible();
  await expect(alone.locator(".cm-math-block math")).toHaveCount(1);
  await expect(alone.locator(".cm-diagram svg")).toContainText("Finish");
  await expect(alone.getByRole("cell", { name: "apples" })).toBeVisible();
  await expect(alone.locator(".cm-codeblock").first()).toBeAttached();
  await expect(alone.getByRole("link", { name: "a site" })).toHaveAttribute("href", "https://example.com");
  const target = await alone.getByRole("link", { name: "below" }).getAttribute("href");
  await expect(alone.locator(target!)).toHaveText("Last part");
  await expect(alone.getByRole("button")).toHaveCount(0);
  expect(await alone.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(255, 255, 255)");
  await alone.close();
  // Nothing of it is left in the app.
  await expect(page.locator(".cm-editor")).toHaveCount(1);

  // Again: over its own PDF, but not over one it didn't make.
  await runCommand(page, "Export as PDF");
  // Finished, or it would still be under way as the other PDF takes its place.
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.replaced)).toEqual(["Ideas.pdf"]);
  expect(await page.evaluate(async () => (await window.__orchidMock!.tree()).filter((e) => e.path.endsWith(".pdf") && e.path.startsWith("Ideas")).length)).toBe(1);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.pdf", "%PDF the book"));
  await runCommand(page, "Export as PDF");
  await expect(page.getByText("Exported Ideas 1.pdf")).toBeVisible({ timeout: 20_000 });
  expect(await read(page, "Ideas.pdf")).toBe("%PDF the book");
});

test("an export waits for what a note loads to draw itself: a details' body, a diagram, maths", async ({ page }) => {
  // Held back until the export has long been under way, as on a busy machine.
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/assets\/(Markdown|temml|pele|lazy|diagram|flowchart)[^/]*\.js$/i, async (route) => {
    await released;
    await route.continue();
  });
  await openDemo(page);
  const note = ["Intro.", "", "```mermaid", "graph LR", "A[Start] --> B[Finish]", "```", "", "<details><summary>More</summary>", "", "Inside *details*, $y^2$", "", "```mermaid", "graph LR", "C[In] --> D[Out]", "```", "", "</details>", ""].join("\n");
  await page.evaluate((text) => window.__orchidMock!.externalWrite("Ideas.md", text), note);
  await openNote(page, "Ideas");
  await runCommand(page, "Export as PDF");
  await page.waitForTimeout(1000);
  release();
  await expect(page.getByText("Exported Ideas.pdf")).toBeVisible({ timeout: 20_000 });
  const alone = await page.context().newPage();
  await alone.setContent(await read(page, "Ideas.pdf"));
  await expect(alone.getByText("Inside details")).toBeVisible();
  await expect(alone.locator(".cm-diagram svg")).toContainText("Finish");
  await expect(alone.locator(".cm-html-body math")).toHaveCount(1);
  await expect(alone.locator(".cm-html-body .diagram svg")).toContainText("Out");
});
