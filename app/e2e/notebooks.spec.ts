import { expect, type Page, test } from "@playwright/test";
import { DOC_END, DOC_START, fileText, openDemo, openNote, runCommand, scroller, scrollTo, tree } from "./helpers";

const fence = (code: string) => `\`\`\`python\n${code}\n\`\`\`\n\n`;
const notebook = (...cells: string[]) => `---\nlanguage: python\n---\n\n# Sums\n\n${cells.map(fence).join("")}`;

async function openNotebook(page: Page, text: string, name = "Stats") {
  await openDemo(page);
  await page.evaluate(([p, t]) => window.__orchidMock!.externalWrite(p, t), [`${name}.notebook`, text]);
  await openNote(page, name);
}

const outputs = (page: Page) => page.locator(".cell-output");

test("unfolding the last notebook heading keeps it in place", async ({ page }) => {
  const intro = Array.from({ length: 50 }, (_, i) => `Paragraph ${i}\n\n`).join("");
  const cells = Array.from({ length: 30 }, (_, i) => fence(`value${i} = ${i}`)).join("");
  await openNotebook(page, `---\nlanguage: python\n---\n\n${intro}# Results\n\n${cells}`);
  await runCommand(page, "Fold all headings");
  await scrollTo(page, 1e6);

  const heading = page.locator(".cm-heading-line", { hasText: "Results" });
  await expect(heading).toBeInViewport();
  const before = (await heading.boundingBox())!.y;
  await heading.getByLabel("Unfold heading").click();
  await scroller(page).evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

  await expect(heading).toBeInViewport({ timeout: 1000 });
  await expect(heading.getByLabel("Fold heading", { exact: true })).toBeAttached();
  expect(Math.abs((await heading.boundingBox())!.y - before)).toBeLessThan(2);
});

test("the palette folds and unfolds every heading in a notebook", async ({ page }) => {
  await openNotebook(page, `---\nlanguage: python\n---\n\n# Sums\n\nFirst prose\n\n${fence("x = 1")}# Products\n\n${fence("y = 2")}`);
  const content = page.locator(".cm-content");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const run = async (title: string) => {
    await page.keyboard.press("ControlOrMeta+p");
    await palette.getByRole("textbox").fill(title);
    await expect(palette.getByRole("option").first()).toContainText(title);
    await page.keyboard.press("Enter");
  };
  await run("Fold all headings");
  for (const hidden of ["First prose", "x = 1", "y = 2"]) await expect(content.getByText(hidden)).toHaveCount(0);
  await expect(content.getByText("Products")).toBeVisible();
  await run("Unfold all headings");
  for (const shown of ["First prose", "x = 1", "y = 2"]) await expect(content.getByText(shown)).toBeVisible();
});

test("a slider re-runs its cell with the value it's moved to", async ({ page }) => {
  await openNotebook(page, notebook("#| slider: n 1..9 = 3\nprint(n)"));
  const slider = page.locator(".cm-slider input[type=range]");
  await expect(slider).toBeVisible();
  await expect(page.locator(".cm-slider .value")).toHaveText("3");
  await slider.evaluate((el: HTMLInputElement) => {
    el.value = "7";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator(".cm-slider .value")).toHaveText("7");
  await expect(outputs(page).locator("pre")).toHaveText("7");
  // The file keeps the declaration, not the value.
  expect(await fileText(page, "Stats.notebook")).toContain("#| slider: n 1..9 = 3\n");
});

test("a cell waiting for input doesn't hold up the cells after it; answered, what uses it runs again", async ({ page }) => {
  await openNotebook(page, notebook('n = input("N: ")', "print(n + 1)", "print(5)"));
  await page.getByRole("button", { name: "Run all cells" }).click();
  const [asks, uses, other] = [0, 1, 2].map((i) => outputs(page).nth(i));
  await expect(other.locator(".body")).toHaveText("5\n");
  await expect(uses.locator(".status")).toHaveClass(/\bbad\b/);
  await expect(asks.locator(".status")).toHaveText("waiting for input");
  await asks.getByRole("textbox", { name: "Input" }).click();
  await page.keyboard.type("41");
  await page.keyboard.press("Enter");
  await expect(asks.locator(".status")).toHaveClass(/\bok\b/);
  await expect(uses.locator(".body")).toHaveText("42\n");
});

test("a large notebook opens and scrolls quickly", async ({ page }) => {
  const cells = Array.from({ length: 400 }, (_, i) => `v${i} = ${i}\nprint(v${i})`);
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Big.notebook", t), notebook(...cells));
  const started = Date.now();
  await openNote(page, "Big");
  await expect(page.locator(".cm-codeblock-first").first()).toBeVisible();
  expect(Date.now() - started).toBeLessThan(3000);
  // Only what's on screen is drawn.
  expect(await page.locator(".cm-codeblock-first").count()).toBeLessThan(100);
  const scroller = page.locator(".cm-scroller").first();
  const scrolled = Date.now();
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(page.locator(".cm-content").getByText("v399 = 399")).toBeVisible();
  expect(Date.now() - scrolled).toBeLessThan(2000);
});

test("a notebook looks like Pluto: no reading view, no fences, output under its cell", async ({ page }) => {
  await openNotebook(page, notebook("x = 1\nprint(x)"));
  await expect(page.getByRole("button", { name: /Reading view/ })).toHaveCount(0);
  await expect(page.locator(".cm-content")).not.toContainText("```");
  await page.locator(".cm-content").getByText("x = 1").click();
  await page.keyboard.press("Shift+Enter");
  await expect(outputs(page).locator("pre")).toHaveText("1");
  const [out, code] = [await outputs(page).boundingBox(), await page.locator(".cm-content").getByText("x = 1").boundingBox()];
  expect(out!.y).toBeGreaterThan(code!.y);
  // ⌘E leaves it as it is.
  await page.keyboard.press("ControlOrMeta+e");
  await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
});

test("clicking into an empty cell shows the caret there", async ({ page }) => {
  await openNotebook(page, notebook("x = 1", ""));
  await page.locator(".cm-content").getByText("x = 1").click();
  const empty = page.locator(".cm-codeblock-first").last();
  const box = (await empty.boundingBox())!;
  await page.mouse.click(box.x + box.width / 3, box.y + box.height / 2);
  const caret = page.locator(".cm-cursor-primary");
  await expect.poll(async () => (await caret.boundingBox())?.height ?? 0).toBeGreaterThan(10);
  const at = (await caret.boundingBox())!;
  expect(at.y).toBeGreaterThanOrEqual(box.y);
  expect(at.y + at.height).toBeLessThanOrEqual(box.y + box.height + 1);
});

test("the text around the cells is edited as a note's: click anywhere and type", async ({ page }) => {
  await openNotebook(page, notebook("x = 1", "y = 2"));
  await page.locator(".cm-content").getByText("Sums").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" so far");
  // Below the last cell: the end of the notebook.
  const last = (await page.locator(".cm-codeblock-last").last().boundingBox())!;
  await page.mouse.click(last.x + 40, last.y + last.height + 60);
  await page.keyboard.type("## Next");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Some *words*.");
  await expect.poll(() => fileText(page, "Stats.notebook")).toBe(
    "---\nlanguage: python\n---\n\n# Sums so far\n\n```python\nx = 1\n```\n\n```python\ny = 2\n```\n\n## Next\nSome *words*.",
  );
  // Off the caret's line, the heading is drawn as one.
  await expect(page.locator(".cm-content .cm-line", { hasText: "Next" })).not.toContainText("##");
  // The arrows go through the text and into the cells.
  await page.locator(".cm-content").getByText("y = 2").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.type("between");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  await page.keyboard.type("A");
  await expect.poll(() => fileText(page, "Stats.notebook")).toContain("```python\nx = 1A\n```\nbetween\n```python\ny = 2\n```");
  // A fence typed in text would swallow the cells below: it's refused.
  await page.locator(".cm-content").getByText("words").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("```");
  await page.keyboard.type("z");
  await expect.poll(() => fileText(page, "Stats.notebook")).toContain("Some *words*.\n``z");
});

test("a notebook normally hides its frontmatter, and typing goes only into cells", async ({ page }) => {
  await openNotebook(page, notebook("x = 1"));
  await expect(page.locator(".cm-content")).not.toContainText("language");
  await page.locator(".cm-content").getByText("x = 1").click();
  // First ⌘↑ jumps to the cell's start, second jumps to the top (after frontmatter).
  await page.keyboard.press("ControlOrMeta+ArrowUp");
  await page.keyboard.press(DOC_START);
  await page.keyboard.type("Q");
  await expect(page.locator(".cm-content")).not.toContainText("language");
  // Selecting every cell (⌘A twice, as in Pluto) and typing changes nothing.
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Z");
  await expect.poll(() => fileText(page, "Stats.notebook")).toContain("---\nQ\n# Sums\n\n```python\nx = 1\n```");
  expect(await fileText(page, "Stats.notebook")).not.toContain("Z");
});

test("a click anywhere on a line of code puts the caret on it, under an output", async ({ page }) => {
  await openNotebook(page, notebook('print(5)', "x = 1"));
  await page.locator(".cm-content").getByText('print(5)').click();
  await page.keyboard.press("Shift+Enter");
  await expect(outputs(page).locator("pre")).toHaveText("5");
  for (const [code, other] of [['print(5)', "x = 1"], ["x = 1", 'print(5)']]) {
    await page.locator(".cm-content").getByText(other).click();
    const line = (await page.locator(".cm-line", { hasText: code }).boundingBox())!;
    // Low on the line, where a margin CodeMirror doesn't count would put the cell below.
    await page.mouse.click(line.x + 100, line.y + line.height - 2);
    const head = await page.evaluate(() => {
      const sel = window.getSelection()!;
      return sel.anchorNode?.parentElement?.closest(".cm-line")?.textContent;
    });
    expect(head).toBe(code);
  }
});

test("a heading typed above a new notebook's cell stays, even one naming the notebook", async ({ page }) => {
  await openDemo(page);
  await runCommand(page, "New notebook");
  await page.getByRole("dialog", { name: "New notebook" }).getByRole("textbox", { name: "Language" }).fill("pyth");
  await page.keyboard.press("Enter");
  const name = page.getByRole("textbox", { name: "File name" });
  await expect(name).toBeFocused();
  await name.fill("exercises");
  await name.press("Enter");
  const cell = (await page.locator(".cm-codeblock-first").boundingBox())!;
  await page.mouse.click(cell.x + 40, cell.y - 10);
  await page.keyboard.type("# Exercises");
  // A notebook shows no title above it, so a heading naming it is its own.
  await page.keyboard.press("ControlOrMeta+s");
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  await expect.poll(() => fileText(page, "exercises.notebook")).toBe("\n# Exercises\n\n```python\n\n```\n");
  // And it stays when the notebook is opened again.
  await openNote(page, "exercises");
  await expect(page.locator(".cm-content")).toContainText("Exercises");
});

test("a notebook left for another note in its tab opens again where it was left", async ({ page }) => {
  await openDemo(page);
  const cells = Array.from({ length: 40 }, (_, i) => `\`\`\`python\nx${i} = ${i}\n\`\`\`\n`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Long.notebook", t), `---\nlanguage: python\n---\n\n${cells}`);
  await openNote(page, "Long");
  await page.locator(".cm-content").getByText("x0 = 0").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("§");
  await expect.poll(() => fileText(page, "Long.notebook")).toContain("§");
  const before = await fileText(page, "Long.notebook");
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  await openNote(page, "Long");
  await page.keyboard.type("1");
  await expect.poll(() => fileText(page, "Long.notebook")).toBe(before.replace("§", "§1"));
});

test("a long notebook's code is coloured without waiting for the background parser", async ({ page }) => {
  // As in Orchid's own window, which has no requestIdleCallback: CodeMirror's
  // parser waits 500 ms instead. Here that wait never ends.
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "requestIdleCallback");
    const real = window.setTimeout;
    window.setTimeout = ((fn: () => void, ms?: number, ...args: []) => (ms === 500 ? 0 : real(fn, ms, ...args))) as typeof window.setTimeout;
  });
  await openNotebook(page, notebook(...Array.from({ length: 1500 }, (_, i) => `def f${i}():\n    return "text ${i}"`)));
  const line = page.locator(".cm-line", { hasText: "def f0" });
  await expect(line).toBeVisible();
  const colours = () => line.locator("span").evaluateAll((spans) => new Set(spans.map((s) => getComputedStyle(s).color)).size);
  await expect.poll(colours).toBeGreaterThan(1);

  // Nor is code jumped to, far past what has been parsed.
  await scroller(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  const code = page.locator(".cm-line", { hasText: "return" });
  await expect(code.filter({ hasText: "text 14" }).last()).toBeInViewport();
  await expect.poll(() => code.last().locator("span[class]").count()).toBeGreaterThan(0);
});

test("a cell's language button makes it text, which never runs, and back", async ({ page }) => {
  await openNotebook(page, "```python\nx = 41\n```\n\n```python\nfail\n```\n\n```python\ny = 1\n```\n");
  await page.locator(".cell-run").nth(1).click();
  await expect(outputs(page)).toHaveCount(1);
  await expect(page.locator(".cell-language .logo")).toHaveCount(3);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-nb1.png` });

  await page.locator(".cell-language").nth(1).click();
  const dialog = page.getByRole("dialog", { name: "Block language" });
  await expect(dialog.getByRole("option").first()).toHaveText("Text");
  await expect(dialog.getByRole("option", { name: "TOML" })).toHaveCount(1);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-nb2.png` });
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(outputs(page)).toHaveCount(0);
  await expect(page.locator(".cell-run")).toHaveCount(2);
  // Drawn as a cell still: its fence stays out of sight.
  await expect(page.locator(".cm-content")).not.toContainText("```");
  await expect.poll(() => fileText(page, "Stats.notebook")).toContain("\n\n```text\nfail\n```\n\n");
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-nb3.png` });

  await runCommand(page, "Run all cells");
  await expect(outputs(page)).toHaveCount(2);

  await page.locator(".cm-content").getByText("fail").click();
  await page.keyboard.type("z");
  await runCommand(page, "Change block language");
  await expect(dialog.getByRole("textbox")).toBeFocused();
  await page.keyboard.type("rust");
  await page.keyboard.press("Enter");
  await expect(page.locator(".cell-run").nth(1)).toBeVisible();
  await expect.poll(() => fileText(page, "Stats.notebook")).toMatch(/```rust\n.*z.*\n```\n/);
});
