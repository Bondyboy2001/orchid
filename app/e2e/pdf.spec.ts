import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { activeTab, closeQuickSwitcher, fileText, openDemo, openNote, savedPlace, tree } from "./helpers";

/** Put the three-page test PDF in the mock vault and open it. */
async function openPdf(page: Page) {
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  const toolbar = page.getByRole("toolbar", { name: "PDF" });
  await expect(toolbar).toContainText("of 3");
  await expect(page.locator(".pdfViewer .page")).toHaveCount(3);
  return toolbar;
}

/** Zoom to Automatic zoom from the menu: the page smaller than the pane. */
async function autoZoom(page: Page, toolbar = page.getByRole("toolbar", { name: "PDF" })) {
  await toolbar.getByRole("button", { name: "Zoom", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Automatic zoom" }).click();
}

/** How many text highlights the pages of the PDF `bytes` have. */
async function liveHighlights(bytes: number[]) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: Uint8Array.from(bytes), verbosity: 0 }).promise;
  let n = 0;
  for (let p = 1; p <= doc.numPages; p++) n += (await (await doc.getPage(p)).getAnnotations()).filter((a) => a.subtype === "Highlight").length;
  return n;
}

/** How many times the vault has had a file saved over. */
const saves = (page: Page) => page.evaluate(() => window.__orchidMock!.replaced.length);

/** Press at `from`, move to `to` in `steps`, and let go. */
async function drag(page: Page, from: readonly [number, number], to: readonly [number, number], steps: number) {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...to, { steps });
  await page.mouse.up();
}

/** Drag across the first run of text on page `n` (from 0), or the part of
 *  it between the fractions `from` and `to` of its width. */
async function highlightLine(page: Page, n = 0, [from, to] = [0, 1]) {
  // Its text is laid out once the page is in view.
  await page.locator(".pdfViewer .page").nth(n).scrollIntoViewIfNeeded();
  const span = page.locator(".pdfViewer .page").nth(n).locator(".textLayer span").first();
  await span.scrollIntoViewIfNeeded();
  const box = (await span.boundingBox())!;
  const x = (f: number) => box.x + Math.min(Math.max(box.width * f, 1), box.width - 1);
  await drag(page, [x(from), box.y + box.height / 2], [x(to), box.y + box.height / 2], 5);
}

test("two pages ahead are ready before scrolling down from the first page", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const third = page.locator(".pdfViewer .page").nth(2);
  await expect(third.locator("canvas").first()).toBeAttached();
  await expect(third.locator(".textLayer span").first()).toBeAttached();
  await expect(toolbar.getByRole("textbox", { name: "Page" })).toHaveValue("1");
});

test("once the reader settles, pages read past are let go, and drawn again on the way back", async ({ page }) => {
  await page.clock.install();
  await openDemo(page);
  await openPdf(page);
  const pages = page.locator(".pdfViewer .page");
  const canvas = (n: number) => pages.nth(n).locator("canvas").first();
  for (const n of [0, 1, 2]) await expect(canvas(n)).toBeAttached();
  await pages.nth(2).evaluate((el) => el.scrollIntoView({ block: "end" }));
  await expect(pages.nth(0)).not.toBeInViewport();
  await expect(pages.nth(1)).not.toBeInViewport();
  await page.clock.runFor(9_000);
  await expect(canvas(0)).toBeAttached();
  await page.clock.runFor(2_000);
  await expect(canvas(0)).not.toBeAttached();
  for (const n of [1, 2]) await expect(canvas(n)).toBeAttached();
  await pages.nth(0).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect(canvas(0)).toBeAttached();
  await expect(pages.nth(0).locator(".textLayer span").first()).toBeAttached();
});

test("a page's see-through text layer is painted only while it shows matches", async ({ page }) => {
  await openDemo(page);
  await openPdf(page);
  const layer = page.locator(".pdfViewer .page").first().locator(".textLayer");
  await expect(layer).toHaveCSS("opacity", "0");
  const word = (await layer.locator("span").first().innerText()).split(" ")[0];
  await page.locator(".pdfViewer").click();
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in PDF" }).fill(word);
  await expect(layer.locator(".highlight").first()).toBeVisible();
  await expect(layer).toHaveCSS("opacity", "1");
});

test("a quick trip to a note keeps both visible PDF pages drawn", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1150 });
  await openDemo(page);
  await openPdf(page);
  const pages = page.locator(".pdfViewer .page");
  const visible = [0, 1].map((i) => pages.nth(i).locator("canvas").first());
  for (const canvas of visible) await expect(canvas).toBeInViewport();
  const before = await Promise.all(visible.map((canvas) => canvas.elementHandle()));
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await closeQuickSwitcher(page);
  await openNote(page, "Welcome");
  await page.getByRole("tab", { name: "three" }).click();
  for (const [i, canvas] of visible.entries()) {
    await expect(canvas).toBeInViewport();
    expect(await canvas.evaluate((el, original) => el === original, before[i])).toBe(true);
  }
});

test("a PDF has a toolbar: pages, page number and zoom", async ({ page }) => {
  await openDemo(page);
  const sidebar = page.locator("aside.sidebar");
  const before = await sidebar.evaluate((el) => [getComputedStyle(el).borderRadius, getComputedStyle(el).boxShadow]);
  const toolbar = await openPdf(page);
  // pdf.js's styles stay inside the PDF view.
  expect(await sidebar.evaluate((el) => [getComputedStyle(el).borderRadius, getComputedStyle(el).boxShadow])).toEqual(before);
  const pageBox = toolbar.getByRole("textbox", { name: "Page" });
  await expect(pageBox).toHaveValue("1");
  await expect(toolbar.getByRole("button", { name: "Previous page" })).toBeDisabled();

  await toolbar.getByRole("button", { name: "Next page" }).click();
  await expect(pageBox).toHaveValue("2");
  await pageBox.fill("3");
  await pageBox.press("Enter");
  await expect(pageBox).toHaveValue("3");
  await expect(toolbar.getByRole("button", { name: "Next page" })).toBeDisabled();

  const zoom = toolbar.getByRole("button", { name: "Zoom", exact: true });
  const menu = toolbar.getByRole("menu", { name: "Zoom" });
  await zoom.click();
  // Opened at Page width, as Obsidian opens a PDF.
  await expect(menu.getByRole("menuitemradio", { name: "Page width" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  const zoomed = await zoom.textContent();
  await toolbar.getByRole("button", { name: "Zoom in" }).click();
  await expect(zoom).not.toHaveText(zoomed!);
  await expect(zoom).toHaveText(/\d+%/);
  await zoom.click();
  await menu.getByRole("menuitemradio", { name: "Page width" }).click();
  await expect(menu).toHaveCount(0);
  await zoom.click();
  await expect(menu.getByRole("menuitemradio", { name: "Page width" })).toHaveAttribute("aria-checked", "true");
});

test("the toolbar doesn't fold for a fraction of a pixel too wide", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  // At some widths and fonts the groups come out a fraction of a pixel
  // wider than the bar, which scrollWidth rounds up to a whole one.
  await page.addStyleTag({ content: '[aria-label="PDF"][role="toolbar"]::before { content: ""; position: absolute; right: -0.5px; width: 1px; height: 1px; }' });
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: width - 30, height });
  await page.waitForTimeout(400); // measured again
  await expect(toolbar.getByRole("button", { name: "Next page" })).toBeVisible();
  await expect(toolbar).toContainText("of 3");
});

test("a narrow pane folds the toolbar into a More menu instead of cutting it off", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const more = toolbar.getByRole("button", { name: "More" });
  await expect(more).toHaveCount(0);
  const fits = () => toolbar.evaluate((bar) => bar.scrollWidth <= bar.clientWidth + 1);
  for (const width of [520, 420, 340, 260, 200, 160]) {
    await page.locator(".pdf-view").evaluate((el, w) => (el.style.maxWidth = `${w}px`), width);
    await expect.poll(fits, { message: `fits at ${width}px` }).toBe(true);
  }
  // At the narrowest every group is folded away: More has them all.
  await expect(toolbar.getByRole("radiogroup", { name: "Tool" })).toBeHidden();
  await more.click();
  const menu = toolbar.getByRole("group", { name: "More" });
  await expect(menu.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect(menu.getByRole("radiogroup", { name: "Colour" })).toBeVisible();
  await expect(menu.getByRole("slider")).toHaveCount(2);
  await menu.getByRole("radio", { name: /Draw/ }).click();
  await expect(menu).toBeHidden();
  await more.click();
  await expect(menu.getByRole("radio", { name: /Draw/ })).toHaveAttribute("aria-checked", "true");
  const zoomed = (await menu.locator(".more-zoom span").textContent())!;
  await menu.getByRole("button", { name: "Zoom in" }).click();
  await expect(menu.locator(".more-zoom span")).not.toHaveText(zoomed);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  // Wide again: everything is back on the bar, and More goes.
  await page.locator(".pdf-view").evaluate((el) => (el.style.maxWidth = ""));
  await expect(more).toHaveCount(0);
  await expect(toolbar.getByRole("radiogroup", { name: "Tool" })).toBeVisible();
});

test("the toolbar's end controls never overflow at any width or UI scale", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const fitsEnd = () =>
    toolbar.evaluate((bar) => {
      const end = bar.lastElementChild as HTMLElement;
      const padRight = parseFloat(getComputedStyle(bar).paddingRight) || 0;
      return bar.scrollWidth <= bar.clientWidth + 1 && end.offsetLeft + end.offsetWidth <= bar.clientWidth - padRight + 1;
    });

  // Sweep widths finely across every fold boundary so neither right-padding
  // encroachment nor the More button's appearance can push the end off-bar.
  for (let width = 760; width >= 180; width -= 15) {
    await page.locator(".pdf-view").evaluate((el, w) => (el.style.maxWidth = `${w}px`), width);
    await expect.poll(fitsEnd, { message: `end fits at ${width}px` }).toBe(true);
  }

  // Increasing --ui-scale without changing the pane width refolds the bar too.
  await page.locator(".pdf-view").evaluate((el) => (el.style.maxWidth = "660px"));
  await expect.poll(fitsEnd, { message: "end fits at 660px before scale" }).toBe(true);
  await page.evaluate(() => document.documentElement.style.setProperty("--ui-scale", "1.35"));
  await expect.poll(fitsEnd, { message: "end fits at 660px after --ui-scale 1.35" }).toBe(true);
});

test("the thickness and opacity sliders stay inside a narrow pane", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radio", { name: "Draw" }).click();
  const button = toolbar.getByRole("button", { name: "Thickness and opacity" });
  for (const width of [700, 500, 420, 380]) {
    await page.locator(".pdf-view").evaluate((el, w) => (el.style.maxWidth = `${w}px`), width);
    await page.waitForTimeout(150); // measured again
    if (!(await button.isVisible())) break;
    await button.click();
    const pop = (await page.locator(".stroke-pop").boundingBox())!;
    const pane = (await page.locator(".pdf-view").boundingBox())!;
    expect(pop.x, `inside at ${width}px`).toBeGreaterThanOrEqual(pane.x);
    expect(pop.x + pop.width, `inside at ${width}px`).toBeLessThanOrEqual(pane.x + pane.width);
    await button.click();
  }
});

test("highlighting text saves it into the PDF, in the chosen colour", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  // Small enough that the first two pages show.
  await autoZoom(page, toolbar);
  const tools = toolbar.getByRole("radiogroup", { name: "Tool" });
  const colours = toolbar.getByRole("radiogroup", { name: "Colour" });
  await expect(colours.getByRole("radio")).toHaveCount(5);
  await expect(tools.getByRole("radio", { name: "Select" })).toBeChecked();

  // A colour takes up the text highlighter.
  await colours.getByRole("radio", { name: "Blue" }).click();
  await expect(tools.getByRole("radio", { name: "Highlight text" })).toBeChecked();
  await expect(colours.getByRole("radio", { name: "Blue" })).toBeChecked();

  // Drag across the first line of text.
  await highlightLine(page);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.replaced)).toEqual(["three.pdf"]);
  const saved = await page.evaluate(() => String.fromCharCode(...window.__orchidMock!.bytesOf("three.pdf")));
  expect(saved).toContain("/Highlight");

  // A colour picked now is for the next highlight, not the one just made.
  const fills = () => page.locator(".pdfViewer svg.highlight").evaluateAll((els) => els.map((e) => e.getAttribute("fill")));
  await colours.getByRole("radio", { name: "Pink" }).click();
  await expect.poll(fills).toEqual(["#74C0FC"]);

  // Freehand draws anywhere, over text too.
  await page.keyboard.press("f");
  await expect(tools.getByRole("radio", { name: "Highlight freehand" })).toBeChecked();
  const second = (await page.locator(".pdfViewer .page").nth(1).boundingBox())!;
  await drag(page, [second.x + 60, second.y + 80], [second.x + 200, second.y + 120], 8);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(2);
  await expect.poll(() => saves(page)).toBe(2);
  await expect.poll(fills).toEqual(["#74C0FC", "#F783AC"]);

  // A stroke may start on a highlight, or inside a freehand one's box (off
  // its line): it draws rather than selecting that one.
  const stroke = (x: number, y: number) => drag(page, [x, y], [x + 80, y - 30], 8);
  const made = (await page.locator(".pdfViewer .highlightEditor").first().boundingBox())!;
  await stroke(made.x + made.width / 2, made.y + made.height / 2);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(3);
  await stroke(second.x + 190, second.y + 88);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(4);

  // A highlight just made isn't left selected (no outline or bin), so Escape
  // lets go of the tool.
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(tools.getByRole("radio", { name: "Select" })).toBeChecked();

  // With the text highlighter, a click on a highlight selects it, and a
  // colour then recolours just that one.
  await page.keyboard.press("h");
  await expect(tools.getByRole("radio", { name: "Highlight text" })).toBeChecked();
  const first = page.locator(".pdfViewer .highlightEditor").first();
  await first.click({ position: { x: 4, y: (await first.boundingBox())!.height / 2 } });
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await expect(colours.getByRole("radio", { name: "Blue" })).toBeChecked();
  await colours.getByRole("radio", { name: "Green" }).click();
  await expect.poll(fills).toEqual(["#69DB7C", "#F783AC", "#F783AC", "#F783AC"]);
});

test("a highlight that can't be saved marks the tab, and quitting asks before it goes", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await autoZoom(page, toolbar);
  await page.evaluate(() => (window.__orchidMock!.failWrites = true));
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Yellow" }).click();
  await highlightLine(page);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  const tab = activeTab(page);
  await expect(tab.getByLabel("not saved")).toBeVisible();
  await expect(tab.getByRole("button", { name: /^three/ })).toHaveAttribute("title", /disk full/);

  // Quitting tries again, then asks, naming the PDF.
  await page.evaluate(() => window.__orchidMock!.quitRequested());
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Discard changes not saved anywhere?");
  await expect(dialog).toContainText("three");
  expect(await page.evaluate(() => window.__orchidMock!.exited)).toBe(false);
  await page.keyboard.press("Escape");

  // Saved after all: the mark goes, and quitting doesn't ask.
  await page.evaluate(() => (window.__orchidMock!.failWrites = false));
  await highlightLine(page, 1);
  await expect(tab.getByLabel("not saved")).toHaveCount(0);
  await page.evaluate(() => window.__orchidMock!.quitRequested());
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.exited)).toBe(true);
});

test("a text highlight never goes over letters already highlighted", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radio", { name: "Highlight text" }).click();
  const made = page.locator(".pdfViewer .highlightEditor");
  // Select letters `from` to `to` of page one's first run of text, as a
  // drag would; with the text highlighter that highlights them.
  const select = (from: number, to: number) =>
    page.evaluate(([from, to]) => {
      const text = document.querySelector(".pdfViewer .page .textLayer span")!.firstChild!;
      const range = document.createRange();
      range.setStart(text, from);
      range.setEnd(text, to);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    }, [from, to]);
  await select(0, 8);
  await expect(made).toHaveCount(1);
  const first = (await made.first().boundingBox())!;
  // Over those and on: only the letters after them.
  await select(0, 16);
  await expect(made).toHaveCount(2);
  const second = (await made.nth(1).boundingBox())!;
  expect(second.x).toBeGreaterThanOrEqual(first.x + first.width - 3);
  // All already highlighted: none is made, and the text isn't left selected.
  await select(2, 14);
  await page.waitForTimeout(300);
  await expect(made).toHaveCount(2);
  expect(await page.evaluate(() => document.getSelection()!.isCollapsed)).toBe(true);
  // Saved, they still keep off.
  await expect.poll(() => saves(page)).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  await select(0, 16);
  await page.waitForTimeout(300);
  await expect(made).toHaveCount(2);
});

test("a PDF opens at its last green text highlight rather than where it was last read", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Green" }).click();
  await highlightLine(page, 2);
  await expect.poll(() => saves(page)).toBe(1);
  const pageBox = toolbar.getByRole("textbox", { name: "Page" });
  await pageBox.fill("1");
  await pageBox.press("Enter");
  await expect(pageBox).toHaveValue("1");
  await page.keyboard.press("ControlOrMeta+w");
  const reopened = await openPdf(page);
  await expect(reopened.getByRole("textbox", { name: "Page" })).toHaveValue("3");
});

test("after a relaunch a PDF tab looks just as it was left: zoomed in, scrolled sideways, not at its green highlight", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Green" }).click();
  await highlightLine(page, 2);
  await expect.poll(() => saves(page)).toBe(1);
  await autoZoom(page, toolbar);
  for (let i = 0; i < 6; i++) await toolbar.getByRole("button", { name: "Zoom in" }).click();
  await expect(toolbar.getByRole("button", { name: "Zoom", exact: true })).toHaveText("300%");
  const scroller = page.locator(".pdf-view .container");
  await scroller.evaluate((el) => {
    el.scrollLeft = 101;
    el.scrollTop = 777;
  });
  const where = () => scroller.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  const before = await where();
  expect(before[0]).toBeGreaterThan(50);
  await expect.poll(() => savedPlace(page, "pdf-places", "three.pdf").then((p) => p?.wide)).toBeGreaterThan(1);
  await page.waitForTimeout(700); // the place is kept 500 ms after scrolling stops
  // The vault as it was (the mock's files don't outlive a reload).
  const pdf = await fileText(page, "three.pdf");
  await page.reload();
  await page.waitForFunction(() => window.__orchidMock);
  await page.evaluate((text) => window.__orchidMock!.seed("three.pdf", text), pdf);
  await page.getByRole("button", { name: "Open folder…" }).click();
  toolbar = page.getByRole("toolbar", { name: "PDF" });
  await expect(toolbar).toContainText("of 3");
  await expect(toolbar.getByRole("button", { name: "Zoom", exact: true })).toHaveText("300%");
  await expect.poll(where).toEqual(before);
});

test("making a highlight or drawing on a zoomed-in page leaves the page where it is", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await autoZoom(page, toolbar);
  for (let i = 0; i < 6; i++) await toolbar.getByRole("button", { name: "Zoom in" }).click();
  await expect(toolbar.getByRole("button", { name: "Zoom", exact: true })).toHaveText("300%");
  const c = page.locator(".pdf-view .container");
  for (const tool of ["Highlight text", "Highlight freehand", "Draw"]) {
    await toolbar.getByRole("radio", { name: tool }).click();
    // A line of text cut by the pane's bottom edge: a new highlight's focus
    // mustn't scroll all of it into view.
    const at = await c.evaluate((el) => {
      const cr = el.getBoundingClientRect();
      const spans = [...el.querySelectorAll<HTMLElement>(".page .textLayer span")];
      const span = spans.reduce((a, b) => (b.getBoundingClientRect().top > a.getBoundingClientRect().top ? b : a));
      const r0 = span.getBoundingClientRect();
      el.scrollTop += r0.top + r0.height / 2 - (cr.bottom - 10);
      const r = span.getBoundingClientRect();
      return { x: r.left + 2, y: cr.bottom - 10, to: r.right - 2, cut: r.bottom > cr.bottom };
    });
    expect(at.cut).toBe(true);
    await page.waitForTimeout(300);
    const before = await c.evaluate((el) => [el.scrollTop, el.scrollLeft]);
    await drag(page, [at.x, at.y], [at.to, at.y - (tool === "Highlight text" ? 0 : 20)], 8);
    await page.waitForTimeout(300);
    expect(await c.evaluate((el) => [el.scrollTop, el.scrollLeft]), tool).toEqual(before);
  }
});

test("a freehand highlight is touched on its line, not over its box, and the eraser is sure of what it touched", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  const radio = (name: string) => toolbar.getByRole("radio", { name });
  const replaced = () => saves(page);
  const made = page.locator(".pdfViewer .highlightEditor");
  const saved = page.locator(".pdfViewer section.inkAnnotation");
  // A diagonal stroke: its box's corners are well off its line.
  await radio("Highlight freehand").click();
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;
  await drag(page, [p.x + 60, p.y + 100], [p.x + 260, p.y + 300], 20);
  await expect.poll(replaced).toBe(1);
  const offLine = [p.x + 220, p.y + 120] as const;
  const onLine = [p.x + 160, p.y + 200] as const;

  await radio("Eraser").click();
  await page.mouse.click(...offLine);
  await expect(made).toHaveCount(1);
  await page.mouse.click(...onLine);
  await expect(made).toHaveCount(0);
  await expect.poll(replaced).toBe(2);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(made).toHaveCount(1);
  await expect.poll(replaced).toBe(3);

  // Saved in the file and opened again, a right-click finds it on its line
  // only.
  await page.keyboard.press("ControlOrMeta+w");
  toolbar = await openPdf(page);
  await expect(saved).toHaveCount(1);
  await page.mouse.click(...offLine, { button: "right" });
  await expect(radio("Select")).toBeChecked();
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(0);
  await page.mouse.click(...onLine, { button: "right" });
  await expect(radio("Highlight text")).toBeChecked();
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(radio("Select")).toBeChecked();
  await expect(saved).toBeVisible();

  // Back to selecting before pdf.js has finished taking up the eraser: it
  // stays selecting, and a drag across text highlights nothing.
  await page.keyboard.press("e");
  await page.keyboard.press("v");
  await expect(radio("Select")).toBeChecked();
  await page.waitForTimeout(500);
  await expect(page.locator(".pdfViewer .annotationEditorLayer.highlightEditing")).toHaveCount(0);
  await highlightLine(page);
  await expect(made).toHaveCount(0);
});

test("the thickness and opacity pop-up sets new highlights', then a clicked one's", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const button = toolbar.getByRole("button", { name: "Thickness and opacity" });
  const pop = toolbar.getByRole("group", { name: "Thickness and opacity" });
  const opacities = () => page.locator(".pdfViewer svg.highlight").evaluateAll((els) => els.map((e) => e.getAttribute("fill-opacity")));
  const heights = () => page.locator(".pdfViewer svg.highlight").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;

  // A thin, faint freehand stroke, then a thick one.
  await toolbar.getByRole("radiogroup", { name: "Tool" }).getByRole("radio", { name: "Highlight freehand" }).click();
  await button.click();
  await pop.getByLabel("Thickness").fill("0"); // the thinnest stop
  await pop.getByLabel("Opacity").fill("40");
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await drag(page, [p.x + 60, p.y + 200], [p.x + 220, p.y + 200], 8);
  await expect.poll(opacities).toEqual(["0.4"]);
  await button.click();
  await pop.getByLabel("Thickness").fill("9"); // the thickest
  await page.mouse.click(p.x + 10, p.y + 10);
  await expect(pop).toHaveCount(0);
  await drag(page, [p.x + 60, p.y + 300], [p.x + 220, p.y + 300], 8);
  await expect.poll(opacities).toEqual(["0.4", "0.4"]);
  const [thin, thick] = await heights();
  expect(thick).toBeGreaterThan(thin * 2);
  await expect.poll(() => saves(page)).toBeGreaterThan(0);
  const before = await saves(page);

  // A right-clicked highlight shows its own values, and the sliders change it alone.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.mouse.click(p.x + 140, p.y + 300, { button: "right" });
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await button.click();
  await expect(pop.getByLabel("Thickness")).toHaveValue("9");
  await expect(pop.getByLabel("Thickness")).toHaveAttribute("aria-valuetext", "24");
  await pop.getByLabel("Opacity").fill("80");
  await expect.poll(opacities).toEqual(["0.4", "0.8"]);
  await expect.poll(() => saves(page)).toBe(before + 1);

  // Saving waits while a slider is held, however long the drag pauses.
  const slider = (await pop.getByLabel("Opacity").boundingBox())!;
  const y = slider.y + slider.height / 2;
  await page.mouse.move(slider.x + slider.width - 6, y);
  await page.mouse.down();
  await page.mouse.move(slider.x + slider.width / 2, y, { steps: 5 });
  await page.waitForTimeout(1500);
  expect(await saves(page)).toBe(before + 1);
  await page.mouse.up();
  await expect.poll(() => saves(page)).toBe(before + 2);
});

test("a freehand stroke being drawn is painted on a canvas as it grows, and pdf.js's highlight takes over when it's let go", async ({ page }) => {
  // WebKit doesn't repaint pdf.js's SVG path (in <defs>, through <use>) as
  // it's redrawn, so while drawing it's hidden and the viewer paints pdf.js's
  // path on a canvas (paintFreehand in ../src/lib/pdf/PdfView.svelte).
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radio", { name: "Highlight freehand" }).click();
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;
  await page.mouse.move(p.x + 60, p.y + 100);
  await page.mouse.down();
  await page.mouse.move(p.x + 160, p.y + 260, { steps: 8 });
  await page.waitForTimeout(100);
  // Whether the SVG is hidden, where the canvas is, and how much of it is
  // painted at the middle of the stroke and far off it.
  const live = await page.evaluate((spots) => {
    const svg = document.querySelector(".pdfViewer .canvasWrapper svg.highlight.free")!;
    const canvas = document.querySelector<HTMLCanvasElement>(".pdfViewer .page > canvas.freehand-live")!;
    const r = canvas.getBoundingClientRect();
    const ctx = canvas.getContext("2d")!;
    const alpha = ([x, y]: number[]) => ctx.getImageData(Math.round(((x - r.x) * canvas.width) / r.width), Math.round(((y - r.y) * canvas.height) / r.height), 1, 1).data[3];
    return { hidden: getComputedStyle(svg).visibility, box: [r.x, r.y, r.width, r.height], alphas: spots.map(alpha) };
  }, [[p.x + 110, p.y + 180], [p.x + 300, p.y + 100]]);
  expect(live.hidden).toBe("hidden");
  // The canvas covers the page, and is painted on the stroke only.
  for (const [i, v] of [p.x, p.y, p.width, p.height].entries()) expect(Math.abs(live.box[i] - v)).toBeLessThan(3);
  expect(live.alphas[0]).toBeGreaterThan(0);
  expect(live.alphas[1]).toBe(0);
  await page.mouse.up();
  // Let go, pdf.js makes it: a highlight editor holds it, its SVG shows, and the canvas is gone.
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await expect(page.locator(".pdfViewer canvas.freehand-live")).toHaveCount(0);
  await expect(page.locator(".pdfViewer .canvasWrapper svg.highlight.free")).toHaveCSS("visibility", "visible");
});

test("switching to Select while drawing a freehand highlight cancels the stroke without leaving a highlight behind", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;
  for (const key of ["v", "Escape"]) {
    await toolbar.getByRole("radio", { name: "Highlight freehand" }).click();
    await page.mouse.move(p.x + 60, p.y + 100);
    await page.mouse.down();
    await page.mouse.move(p.x + 140, p.y + 160, { steps: 6 });
    await expect(page.locator(".pdfViewer canvas.freehand-live")).toHaveCount(1);

    await page.keyboard.press(key);
    await expect(toolbar.getByRole("radio", { name: "Select" })).toBeChecked();
    await expect(page.locator(".pdfViewer canvas.freehand-live")).toHaveCount(0);
    await expect(page.locator(".pdfViewer .canvasWrapper svg.highlight.free")).toHaveCount(0);
    await expect(page.locator(".pdfViewer .textLayer.free")).toHaveCount(0);

    // Moving further and releasing must not draw or orphan a stroke.
    await page.mouse.move(p.x + 260, p.y + 240, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator(".pdfViewer .canvasWrapper svg.highlight.free")).toHaveCount(0);
    await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
    expect(await saves(page)).toBe(0);
  }
  // Selecting text afterwards works without drawing anything.
  await highlightLine(page);
  await expect(page.locator(".pdfViewer .canvasWrapper svg.highlight.free")).toHaveCount(0);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
});

test("the eraser deletes a freehand highlight saved in the file, straight after it's picked up", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radio", { name: "Highlight freehand" }).click();
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;
  await drag(page, [p.x + 60, p.y + 120], [p.x + 260, p.y + 140], 10);
  await expect.poll(() => saves(page)).toBe(1);
  await page.keyboard.press("ControlOrMeta+w");
  const reopened = await openPdf(page);
  const saved = page.locator(".pdfViewer section.inkAnnotation");
  await expect(saved).toHaveCount(1);

  // pdf.js takes a moment to make saved highlights editable; a touch
  // meanwhile still counts, and a double click erases rather than editing.
  await reopened.getByRole("radio", { name: "Eraser" }).click();
  await page.mouse.dblclick(p.x + 160, p.y + 130);
  await expect(saved).toBeHidden();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect(reopened.getByRole("radio", { name: "Eraser" })).toBeChecked();
  await expect.poll(() => saves(page)).toBe(2);
  await page.keyboard.press("ControlOrMeta+w");
  await openPdf(page);
  await expect(page.locator(".pdfViewer .annotationLayer section.linkAnnotation")).toHaveCount(1);
  await expect(saved).toHaveCount(0);
});

test("clicking a highlight edits it, and the eraser deletes highlights, new or saved in the file", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  const tools = () => toolbar.getByRole("radiogroup", { name: "Tool" });
  const colours = () => toolbar.getByRole("radiogroup", { name: "Colour" });
  const fills = () => page.locator(".pdfViewer svg.highlight").evaluateAll((els) => els.map((e) => e.getAttribute("fill")));
  const replaced = () => saves(page);

  await colours().getByRole("radio", { name: "Blue" }).click();
  await highlightLine(page);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await expect.poll(replaced).toBe(1);
  // Made, it isn't left selected: no outline or bin until it's clicked.
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();

  // With the select tool, a highlight isn't in the pointer's way: what's
  // under it (its text) takes a click or drag, never the highlight.
  const hl = (await page.locator(".pdfViewer .highlightEditor").first().boundingBox())!;
  const under = () => page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest(".highlightEditor, section.highlightAnnotation"), [hl.x + hl.width / 2, hl.y + hl.height / 2]);
  expect(await under()).toBe(false);
  await drag(page, [hl.x + 2, hl.y + hl.height / 2], [hl.x + hl.width - 2, hl.y + hl.height / 2], 6);
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(0);
  await page.mouse.click(hl.x + hl.width / 2, hl.y + hl.height / 2);
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(0);
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();

  // A right-click on it selects it to recolour.
  await page.mouse.click(hl.x + hl.width / 2, hl.y + hl.height / 2, { button: "right" });
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await expect(colours().getByRole("radio", { name: "Blue" })).toBeChecked();
  await colours().getByRole("radio", { name: "Green" }).click();
  await expect.poll(fills).toEqual(["#69DB7C"]);
  await expect.poll(replaced).toBe(2);
  // Letting go of it goes back to selecting.
  await page.keyboard.press("Escape");
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();

  // The eraser deletes what it touches.
  await page.keyboard.press("e");
  await expect(tools().getByRole("radio", { name: "Eraser" })).toBeChecked();
  await page.locator(".pdfViewer .highlightEditor").first().click();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect.poll(replaced).toBe(3);
  // ⌘Z does nothing: undo and redo are the toolbar's buttons. Undo brings
  // it back, Redo erases it, Undo brings it back again; a drag across it
  // erases it again.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await expect.poll(fills).toEqual(["#69DB7C"]);
  await expect.poll(replaced).toBe(4);
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("button", { name: "Redo", exact: true }).click();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect.poll(replaced).toBe(5);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await expect.poll(replaced).toBe(6);
  const box = (await page.locator(".pdfViewer .highlightEditor").first().boundingBox())!;
  await drag(page, [box.x - 20, box.y + box.height / 2], [box.x + box.width / 2, box.y + box.height / 2], 6);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect.poll(replaced).toBe(7);

  // A highlight saved in the file, opened again: a right-click edits it too,
  // and the eraser deletes it.
  await page.keyboard.press("v");
  await colours().getByRole("radio", { name: "Yellow" }).click();
  await highlightLine(page);
  await expect.poll(replaced).toBe(8);
  await page.keyboard.press("ControlOrMeta+w");
  toolbar = await openPdf(page);
  const saved = page.locator(".pdfViewer section.highlightAnnotation");
  await expect(saved).toHaveCount(1);
  await saved.click({ button: "right", force: true });
  await expect(tools().getByRole("radio", { name: "Highlight text" })).toBeChecked();
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await expect(colours().getByRole("radio", { name: "Yellow" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();
  await page.keyboard.press("e");
  await page.locator(".pdfViewer .highlightEditor").first().click();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect.poll(replaced).toBe(9);
  await page.keyboard.press("ControlOrMeta+w");
  await openPdf(page);
  await expect(page.locator(".pdfViewer .page").first().locator(".annotationLayer")).toBeAttached();
  await expect(page.locator(".pdfViewer section.highlightAnnotation")).toHaveCount(0);
});

test("find in a PDF counts matches; ⌘F opens it and Escape closes it", async ({ page }) => {
  await openDemo(page);
  await openPdf(page);
  await page.locator(".pdf-view .container").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in PDF" });
  await expect(find).toBeFocused();
  await find.fill("apple");
  await expect(page.locator(".findbar [role=status]")).toHaveText("1 of 2");
  await find.press("Enter");
  await expect(page.locator(".findbar [role=status]")).toHaveText("2 of 2");
  await find.fill("zebra");
  await expect(page.locator(".findbar [role=status]")).toHaveText("No matches");
  // Like the note editor's find panel: along the bottom, with Match case.
  const bar = (await page.locator(".findbar").boundingBox())!;
  const stage = (await page.locator(".pdf-view .stage").boundingBox())!;
  expect(bar.y).toBeGreaterThanOrEqual(stage.y + stage.height - 1);
  await find.fill("APPLE");
  await expect(page.locator(".findbar [role=status]")).toHaveText(/ of 2$/);
  // Match case is a toggle in the field, as in a note's find panel.
  const matchCase = page.getByRole("button", { name: "Match case" });
  await matchCase.click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await expect(find).toBeFocused();
  await expect(page.locator(".findbar [role=status]")).toHaveText("No matches");
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  await find.press("Escape");
  await expect(find).toHaveCount(0);
});

test("the PDF toolbar's groups never overlap, however narrow the pane or large the text", async ({ page }) => {
  await openDemo(page);
  await openPdf(page);
  // The second pass is the toolbar zoomed in, as with a larger UI zoom.
  for (const [width, zoom] of [[1400, 1], [1000, 1], [800, 1], [640, 1], [520, 1], [1400, 1.6], [1000, 1.6], [800, 1.6]]) {
    await page.locator(".pdf-view .toolbar").evaluate((e, z) => ((e as HTMLElement).style.zoom = String(z)), zoom);
    await page.setViewportSize({ width, height: 800 });
    const content = await page.locator(".pdf-view .toolbar").evaluate((e) => [...e.children].map((c) => [...c.children].map((k) => k.getBoundingClientRect().toJSON() as DOMRect)).flat());
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    for (let i = 0; i < content.length; i++)
      for (let j = i + 1; j < content.length; j++) expect(overlap(content[i], content[j]), `width ${width}: controls ${i} and ${j} overlap`).toBe(false);
    expect(content.length).toBeGreaterThan(1);
  }
});

test("in a narrower pane the colours fold into one button; zoom keeps its − and +", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await expect(toolbar.getByRole("radiogroup", { name: "Colour" })).toHaveCount(0);
  await toolbar.getByRole("button", { name: "Colour" }).click();
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Green" }).click();
  await expect(toolbar.getByRole("radiogroup", { name: "Colour" })).toHaveCount(0);
  await expect(toolbar.getByRole("radio", { name: "Highlight text" })).toBeChecked();
  const zoom = toolbar.getByRole("button", { name: "Zoom", exact: true });
  const before = await zoom.textContent();
  await toolbar.getByRole("button", { name: "Zoom in" }).click();
  await expect(zoom).not.toHaveText(before!);
});

test("a web link in a PDF opens in the browser", async ({ page }) => {
  await openDemo(page);
  await openPdf(page);
  await page.locator(".pdfViewer .page").first().locator("a[href^='https']").click();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.opened)).toEqual(["https://example.com/"]);
});

/** Put the PDF with bookmarks and a saved highlight in the vault and open it. */
async function openOutlined(page: Page) {
  const bytes = [...readFileSync(new URL("./fixtures/outline.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("book.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "book.pdf", exact: true }).click();
  const toolbar = page.getByRole("toolbar", { name: "PDF" });
  await expect(toolbar).toContainText("of 3");
  return toolbar;
}

test("a PDF's outline is its bookmarks, folded like a note's, following the page", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openOutlined(page);
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  const chapter = outline.getByRole("button", { name: "Chapter One" });
  await expect(chapter).toHaveAttribute("aria-expanded", "false");
  await expect(outline.getByRole("button", { name: "Chapter Two" })).toBeVisible();
  await expect(outline.getByRole("button", { name: "Section One Point One" })).toHaveCount(0);

  await chapter.click();
  await expect(chapter).toHaveAttribute("aria-expanded", "true");
  await outline.getByRole("button", { name: "Section One Point One" }).click();
  await expect(toolbar.getByRole("textbox", { name: "Page" })).toHaveValue("2");
  await expect(outline.locator("li.here .text")).toHaveText("Section One Point One");
  await expect(outline.locator("li.here .page")).toHaveText("2");

  await outline.getByRole("button", { name: "Chapter Two" }).click();
  await expect(toolbar.getByRole("textbox", { name: "Page" })).toHaveValue("3");
  await expect(outline.locator("li.here .text")).toHaveText("Chapter Two");
  await expect(outline.locator("li.here .page")).toHaveText("3");
});

test("the Annotations tab lists a PDF's highlights by kind; one goes to it, the colour filter narrows it, the bin deletes it", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const toolbar = await openOutlined(page);
  await page.getByRole("tab", { name: "Annotations" }).click();
  const panel = page.getByRole("region", { name: "Annotations" });
  const card = panel.getByRole("button", { name: /^Text/ });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("Page 1");
  // A highlight shows its kind, not a quote of the words it marks.
  await expect(card).not.toContainText("Marked words");
  // One colour: nothing to filter.
  const filter = panel.getByRole("radiogroup", { name: "Filter by colour" });
  await expect(filter).toHaveCount(0);

  // A new highlight joins the list, in page order.
  await toolbar.getByRole("button", { name: "Next page" }).click();
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Pink" }).click();
  await highlightLine(page, 1);
  await expect(card).toHaveCount(2);
  await expect(card.nth(1)).toContainText("Page 2");
  await expect(card.nth(1)).not.toContainText("Section One Point One");

  // Two colours: the filter lists one, and picking it again lists both.
  await expect(filter.getByRole("radio", { name: "All" })).toBeChecked();
  await filter.getByRole("radio", { name: "Pink" }).click();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("Page 2");
  await filter.getByRole("radio", { name: "Pink" }).click();
  await expect(filter.getByRole("radio", { name: "All" })).toBeChecked();
  await expect(card).toHaveCount(2);

  // Going back to the first, then deleting it from the list.
  await card.first().click();
  await expect(toolbar.getByRole("textbox", { name: "Page" })).toHaveValue("1");
  await panel.getByRole("button", { name: "Delete text on page 1" }).click();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("Page 2");
  // One colour left: the filter goes.
  await expect(filter).toHaveCount(0);
  await expect(page.locator(".pdfViewer section.highlightAnnotation")).toBeHidden();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);

  // Back to the note: the tab goes and the outline shows instead.
  await page.keyboard.press("ControlOrMeta+BracketLeft");
  await expect(page.getByRole("tab", { name: "Annotations" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Outline" })).toBeVisible();
});

test("pinching the trackpad zooms the PDF about the fingers", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const zoom = toolbar.getByRole("button", { name: "Zoom", exact: true });
  const percent = async () => Number((await zoom.textContent())!.replace(/\D/g, ""));
  const start = await percent();
  const container = page.locator(".pdf-view .container");
  const box = (await container.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + 150 };
  // Where on the first page the fingers are, as a fraction of it.
  const spot = () =>
    page.locator(".pdfViewer .page").first().evaluate((p, { x, y }) => {
      const r = p.getBoundingClientRect();
      return [(x - r.left) / r.width, (y - r.top) / r.height];
    }, at);
  const before = await spot();

  // WebKit's pinch: gesture events, a frame apart, the scale growing in small steps.
  await container.evaluate(async (el, { x, y }) => {
    const fire = (type: string, scale: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { scale, clientX: x, clientY: y });
      el.dispatchEvent(e);
    };
    fire("gesturestart", 1);
    for (let s = 1.01; s <= 1.5; s += 0.01) {
      fire("gesturechange", s);
      await new Promise(requestAnimationFrame);
    }
    fire("gestureend", 1.5);
  }, at);
  await expect.poll(percent).toBeGreaterThan(start * 1.4);
  const after = await spot();
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.005);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.005);

  // A wheel with Ctrl held (Ctrl-scroll) zooms out.
  const zoomed = await percent();
  await page.keyboard.down("Control");
  await container.evaluate(async (el, { x, y }) => {
    for (let i = 0; i < 10; i++) {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 4, ctrlKey: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      await new Promise(requestAnimationFrame);
    }
  }, at);
  await page.keyboard.up("Control");
  await expect.poll(percent).toBeLessThan(zoomed);
});

test("Clear all annotations, from the palette, asks first, then deletes every highlight, new or saved, and saves", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openOutlined(page);
  await page.getByRole("tab", { name: "Annotations" }).click();
  const panel = page.getByRole("region", { name: "Annotations" });
  const cards = panel.getByRole("button", { name: /^Text/ });
  await expect(cards).toHaveCount(1);
  // One saved in the file, one made now.
  await toolbar.getByRole("button", { name: "Next page" }).click();
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Pink" }).click();
  await highlightLine(page, 1);
  await expect(cards).toHaveCount(2);

  const clear = async () => {
    await page.keyboard.press("ControlOrMeta+p");
    await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("clear all annotations");
    await page.keyboard.press("Enter");
    return page.getByRole("alertdialog", { name: "Clear all 2 annotations? book" });
  };
  // Cancel leaves them.
  await (await clear()).getByRole("button", { name: "Cancel" }).click();
  await expect(cards).toHaveCount(2);

  await (await clear()).getByRole("button", { name: "Clear" }).click();
  await expect(cards).toHaveCount(0);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  await expect(page.locator(".pdfViewer section.highlightAnnotation")).toHaveCount(0);
  const live = () => page.evaluate(() => [...window.__orchidMock!.bytesOf("book.pdf")]).then(liveHighlights);
  await expect.poll(live).toBe(0);
  await expect(page.locator(".toast")).toHaveCount(0);

  // Nothing left: it says so rather than asking.
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("clear all annotations");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("No annotations to clear");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("the bin deletes a saved highlight with the select tool, which stays picked", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openOutlined(page);
  await page.getByRole("tab", { name: "Annotations" }).click();
  const panel = page.getByRole("region", { name: "Annotations" });
  await expect(panel.getByRole("button", { name: /^Text/ })).toHaveCount(1);
  await expect(toolbar.getByRole("radio", { name: "Select" })).toBeChecked();
  await panel.getByRole("button", { name: "Delete text on page 1" }).click();
  await expect(panel.getByRole("button", { name: /^Text/ })).toHaveCount(0);
  await expect(page.locator(".pdfViewer section.highlightAnnotation")).toBeHidden();
  await expect.poll(() => saves(page)).toBe(1);
  await expect(toolbar.getByRole("radio", { name: "Select" })).toBeChecked();
  await expect(page.locator(".pdfViewer .annotationEditorLayer.highlightEditing")).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("a PDF still opens when pdf.js's worker fails to start", async ({ page }) => {
  let failed = 0;
  await page.route(/pdf\.worker[^/]*\.mjs/, (route) => (failed++ ? route.continue() : route.fulfill({ status: 404, body: "" })));
  await openDemo(page);
  await openPdf(page);
  expect(failed).toBeGreaterThan(1);
});

test("right-clicking selected PDF text offers Ask Copilot, Copy and a link to its page", async ({ page }) => {
  await openDemo(page);
  await openPdf(page);
  await page.locator(".pdfViewer .page").first().locator(".textLayer span").first().evaluate((span) => {
    const range = document.createRange();
    range.selectNodeContents(span);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  const box = (await page.locator(".pdfViewer .page").first().locator(".textLayer span").first().boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  const menu = page.getByRole("menu", { name: "Selected text" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Ask Copilot", "Explain", "Highlight", "Copy", "Copy as quote", "Copy link to page"]);
  await menu.getByRole("menuitem", { name: "Ask Copilot" }).click();
  await expect(menu).toHaveCount(0);
  const panel = page.getByRole("region", { name: "Copilot" });
  await expect(panel.getByRole("textbox", { name: "Message to the agent" })).toBeFocused();
});

test("Highlight in the menu of selected text highlights it in the toolbar's colour and keeps the Select tool", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await autoZoom(page, toolbar);
  const select = toolbar.getByRole("radio", { name: "Select" });
  for (const n of [1, 2]) { // page 1's line is a link
    await highlightLine(page, n); // with Select in hand, a drag only selects
    const box = (await page.locator(".pdfViewer .page").nth(n).locator(".textLayer span").first().boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
    await page.getByRole("menu", { name: "Selected text" }).getByRole("menuitem", { name: "Highlight" }).click();
    await expect.poll(async () => liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]))).toBe(n);
    await expect(select).toBeChecked();
  }
  await expect(page.locator(".pdfViewer .selectedEditor")).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("");
});

test("picking another tool lets go of text selected with Select", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const page2 = page.locator(".pdfViewer .page").nth(1);
  await page2.scrollIntoViewIfNeeded();
  const span = page2.locator(".textLayer span").first();
  const box = (await span.boundingBox())!;
  await drag(page, [box.x + 40, box.y + box.height / 2], [box.x + 260, box.y + box.height / 2], 5);
  expect((await page.evaluate(() => document.getSelection()!.toString())).trim()).not.toBe("");
  // The blue band is text selection, not a highlight: it must not outlive
  // the Select tool and be taken for one.
  await toolbar.getByRole("radiogroup", { name: "Tool" }).getByRole("radio", { name: "Highlight text", exact: true }).click();
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("");
});

/** Draw a wave from (x, y) to the right with the mouse held, in small moves. */
async function wave(page: Page, x: number, y: number, width = 160) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 24; i++) await page.mouse.move(x + (width * i) / 24, y + Math.sin((i / 24) * Math.PI * 2) * 20);
  await page.mouse.up();
}

test("the pen draws each stroke as a drawing of its own in its own inks; select, right-click and the eraser find it on its line", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  const tools = () => toolbar.getByRole("radiogroup", { name: "Tool" });
  const colours = () => toolbar.getByRole("radiogroup", { name: "Colour" });
  const drawings = page.locator(".pdfViewer .inkEditor");
  const selected = page.locator(".pdfViewer .inkEditor.selectedEditor");
  const strokes = () => page.locator(".pdfViewer svg.draw").evaluateAll((els) => els.map((e) => (e.getAttribute("stroke") ?? "").toLowerCase()));
  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;

  // The pen has the highlighters' colours, blue to start with; a colour
  // picked is for the strokes to come.
  await tools().getByRole("radio", { name: "Draw" }).click();
  await expect(colours().getByRole("radio")).toHaveCount(5);
  await expect(colours().getByRole("radio", { name: "Blue" })).toBeChecked();
  await colours().getByRole("radio", { name: "Pink" }).click();
  await wave(page, p.x + 60, p.y + 200);
  // A second stroke starting inside the first's box draws; each is a drawing
  // of its own, and neither is left selected.
  await wave(page, p.x + 100, p.y + 205);
  await expect(drawings).toHaveCount(2);
  await expect(selected).toHaveCount(0);
  await expect.poll(strokes).toEqual(["#f783ac", "#f783ac"]);
  await expect.poll(() => saves(page)).toBeGreaterThan(0);

  // With the select tool, a click on a stroke's line passes through to the
  // page; a right-click there selects it and shows its colour, and a
  // colour then recolours it alone.
  await page.keyboard.press("Escape");
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();
  await page.mouse.click(p.x + 60, p.y + 200);
  await expect(selected).toHaveCount(0);
  await page.mouse.click(p.x + 60, p.y + 200, { button: "right" });
  await expect(selected).toHaveCount(1);
  await expect(colours().getByRole("radio", { name: "Pink" })).toBeChecked();
  await colours().getByRole("radio", { name: "Red" }).click();
  await expect.poll(strokes).toEqual(["#ff6b6b", "#f783ac"]);
  await page.keyboard.press("Escape");
  await expect(tools().getByRole("radio", { name: "Select" })).toBeChecked();
  // In a stroke's box but off its line, a right-click selects nothing.
  await page.mouse.click(p.x + 80, p.y + 186, { button: "right" });
  await expect(selected).toHaveCount(0);

  // A right-click on a stroke offers its colours and Delete.
  await page.mouse.click(p.x + 100, p.y + 205, { button: "right" });
  const menu = page.getByRole("menu", { name: "Drawing" });
  await expect(menu.getByRole("menuitemradio")).toHaveCount(5);
  await menu.getByRole("menuitem", { name: "Delete" }).click();
  await expect(drawings).toHaveCount(1);
  await expect(menu).toHaveCount(0);

  // The eraser takes the other as it's dragged across its line; Undo brings it back.
  await page.keyboard.press("e");
  await page.mouse.move(p.x + 90, p.y + 160);
  await page.mouse.down();
  await page.mouse.move(p.x + 90, p.y + 260, { steps: 10 });
  await page.mouse.up();
  await expect(drawings).toHaveCount(0);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("button", { name: "Undo", exact: true }).click();
  await expect(drawings).toHaveCount(1);

  // Saved in the file, it lists as a drawing, and the pen keeps its colour.
  await expect.poll(() => saves(page)).toBeGreaterThan(1);
  await page.keyboard.press("ControlOrMeta+w");
  toolbar = await openPdf(page);
  await expect(page.locator(".pdfViewer section.inkAnnotation")).toHaveCount(1);
  await page.getByRole("tab", { name: "Annotations" }).click();
  await expect(page.getByRole("region", { name: "Annotations" }).getByRole("button", { name: /Drawing/ })).toHaveCount(1);
  await tools().getByRole("radio", { name: "Draw" }).click();
  await expect(colours().getByRole("radio", { name: "Pink" })).toBeChecked();
});

test("a fitted PDF follows the sidebar's slide without being laid out again, and lands on its zoom", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("button", { name: "Zoom", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Page width" }).click();
  const first = page.locator(".pdfViewer .page").first();
  const width = async () => Math.round((await first.boundingBox())!.width);
  await page.waitForTimeout(300);
  const before = await width();
  // Each frame while it's held: the page's width as laid out, and as shown
  // (scaled to follow the pane); then the first frame after. Clicked from the
  // page itself: a busy machine's slide can be over before a second call.
  const slide = (button: string) =>
    page.evaluate(async (button) => {
      const held = () => document.querySelector(".pdf-view .stage.held");
      document.querySelector<HTMLElement>(`button[aria-label="${button}"]`)!.click();
      for (let i = 0; i < 60 && !held(); i++) await new Promise(requestAnimationFrame);
      const page = document.querySelector<HTMLElement>(".pdfViewer .page")!;
      const laid: number[] = [];
      const shown: number[] = [];
      while (held() && laid.length < 100) {
        laid.push(page.offsetWidth);
        shown.push(Math.round(page.getBoundingClientRect().width));
        await new Promise(requestAnimationFrame);
      }
      return { laid, shown, after: Math.round(page.getBoundingClientRect().width) };
    }, button);
  const steady = (shown: number[], dir: 1 | -1) => shown.every((w, i) => i === 0 || (w - shown[i - 1]) * dir >= -1);

  // Slid again if a busy machine stalled over it, leaving no frames between its
  // ends to judge. Being laid out again is never a stall's doing.
  const layouts: number[] = [];
  await expect(async () => {
    const expand = page.getByRole("button", { name: "Expand sidebar" });
    if (await expand.isVisible()) await expand.click();
    await expect.poll(async () => Math.abs((await width()) - before)).toBeLessThanOrEqual(1);

    const closing = await slide("Collapse sidebar");
    layouts.push(new Set(closing.laid).size);
    expect(closing.laid.length).toBeGreaterThan(2);
    expect(steady(closing.shown, 1)).toBe(true);
    expect(closing.shown.at(-1)!).toBeGreaterThan(before);
    // No jump as it's let go.
    expect(Math.abs(closing.after - closing.shown.at(-1)!)).toBeLessThanOrEqual(2);

    await expect(expand).toBeVisible();
    const opening = await slide("Expand sidebar");
    layouts.push(new Set(opening.laid).size);
    expect(opening.laid.length).toBeGreaterThan(2);
    expect(steady(opening.shown, -1)).toBe(true);
    expect(Math.abs(opening.after - opening.shown.at(-1)!)).toBeLessThanOrEqual(2);
  }).toPass({ timeout: 20_000 });
  expect(Math.max(...layouts)).toBe(1);
  // pdf.js rounds a page's size down to the pixel.
  await expect.poll(async () => Math.abs((await width()) - before)).toBeLessThanOrEqual(1);
});

test("dragging the line between two PDF panes stretches the pages as it goes and draws them once it stops", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDemo(page);
  await openPdf(page);
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  await expect(page.locator(".pdfViewer .page")).toHaveCount(6);
  const first = page.locator(".pdfViewer .page").first();
  const before = (await first.boundingBox())!.width;
  // Every drawing of a page starts on a fresh canvas; a stretch of the one
  // it has (CSS) makes none.
  await page.evaluate(() => {
    const w = window as unknown as { __drawn: number; __drawnAt: number };
    w.__drawn = 0;
    w.__drawnAt = performance.now();
    const create = Document.prototype.createElement;
    Document.prototype.createElement = function (this: Document, ...args: [string, ElementCreationOptions?]) {
      if (args[0].toLowerCase() === "canvas") {
        w.__drawn++;
        w.__drawnAt = performance.now();
      }
      return create.apply(this, args);
    } as typeof create;
  });
  // The new pane's pages may still be drawing (a busy machine): start once
  // they have stopped.
  await expect
    .poll(() => page.evaluate(() => performance.now() - (window as unknown as { __drawnAt: number }).__drawnAt))
    .toBeGreaterThan(300);
  await page.evaluate(() => ((window as unknown as { __drawn: number }).__drawn = 0));
  const drawn = () => page.evaluate(() => (window as unknown as { __drawn: number }).__drawn);
  const line = (await page.getByRole("separator", { name: "Resize panes" }).boundingBox())!;
  const y = line.y + 300;
  await page.mouse.move(line.x, y);
  await page.mouse.down();
  // A drag of 30 frames, 10px each: the panes refit at each one.
  let stalls = 0;
  for (let i = 1; i <= 30; i++) {
    const at = Date.now();
    await page.mouse.move(line.x - i * 10, y);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    if (Date.now() - at > 100) stalls++;
  }
  const during = await drawn();
  await page.mouse.up();
  await expect.poll(async () => (await first.boundingBox())!.width).toBeLessThan(before - 100);
  // The pages were drawn once the drag settled, not at each frame: that
  // makes 3 canvases a pane a frame (180 in all). A busy machine's frame that
  // outlasts the draw delay (150 ms) is a pause, which may draw both panes.
  await expect.poll(drawn).toBeGreaterThan(0);
  expect(during).toBeLessThanOrEqual(18 + 6 * stalls);
});

test("a PDF zoomed in past its pane shrinks and grows with the line to the pane beside, staying as much wider", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDemo(page);
  const toolbar = await openPdf(page);
  await openNote(page, "Welcome");
  // Welcome moves right; the PDF comes back on the left.
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  const first = page.locator(".pdfViewer .page").first();
  const pane = page.locator(".pdf-view .container");
  const over = async () => (await first.boundingBox())!.width / (await pane.evaluate((el) => el.clientWidth - 40));
  while ((await over()) < 1.2) await toolbar.getByRole("button", { name: "Zoom in" }).click();
  const before = await over();
  const zoomed = (await first.boundingBox())!.width;
  const line = (await page.getByRole("separator", { name: "Resize panes" }).boundingBox())!;
  await drag(page, [line.x + line.width / 2, line.y + 300], [line.x - 150, line.y + 300], 10);
  await expect.poll(async () => (await first.boundingBox())!.width).toBeLessThan(zoomed - 100);
  await expect.poll(over).toBeCloseTo(before, 1);
  await drag(page, [line.x - 150 + line.width / 2, line.y + 300], [line.x + line.width / 2, line.y + 300], 10);
  await expect.poll(async () => Math.round((await first.boundingBox())!.width)).toBe(Math.round(zoomed));
});

test("a PDF embedded in a note shows its pages, with no toolbar, and opens in a tab from its button", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b)), bytes);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Reading.md", "Notes\n\n![[three.pdf#page=2]]\n\nmore\n"));
  await tree(page).getByRole("button", { name: "Reading", exact: true }).click();
  const embed = page.locator(".cm-embed-pdf");
  await expect(embed.locator("canvas.pdf-embed-page")).toHaveCount(3);
  // Opened at the page linked to, which is drawn.
  await expect.poll(() => embed.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect.poll(() => embed.locator('[data-page="2"]').evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);

  await embed.hover();
  await page.getByRole("button", { name: "Open three.pdf#page=2" }).click();
  await expect(activeTab(page)).toHaveText("three");
  await expect(page.getByRole("toolbar", { name: "PDF" })).toBeVisible();
});

test("every text highlight is saved in the file, not just the last, also after the PDF is opened again", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  const live = async () => liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]));
  const highlightEach = async (made: number, part: [number, number]) => {
    await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Blue" }).click();
    for (const n of [0, 1, 2]) {
      const before = await saves(page);
      await highlightLine(page, n, part);
      await expect.poll(() => saves(page)).toBe(before + 1);
      expect(await live()).toBe(made + n + 1);
    }
  };
  await highlightEach(0, [0, 0.4]);
  // Opened again: three more, and the first three are kept.
  await openNote(page, "Welcome");
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  toolbar = page.getByRole("toolbar", { name: "PDF" });
  await expect(page.locator(".pdfViewer .page")).toHaveCount(3);
  await highlightEach(3, [0.6, 1]);
  // One made just before the PDF closes is saved as it goes.
  await openNote(page, "Welcome");
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  await expect(page.locator(".pdfViewer .page")).toHaveCount(3);
  await page.getByRole("toolbar", { name: "PDF" }).getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Blue" }).click();
  const before = await saves(page);
  await highlightLine(page, 0, [0.45, 0.55]);
  await openNote(page, "Welcome");
  await expect.poll(() => saves(page)).toBe(before + 1);
  expect(await live()).toBe(7);
  await expect(page.getByText(/Couldn't save/)).toHaveCount(0);
});

test("closing a PDF tab right after highlighting saves it before reopening", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const orig = mock.replaceFile.bind(mock);
    mock.replaceFile = async (path: string, bytes: Uint8Array) => {
      await new Promise((r) => setTimeout(r, 250));
      return orig(path, bytes);
    };
  });
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Yellow" }).click();
  await highlightLine(page, 0);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);

  // Close the tab immediately (before the autosave timer fires) and reopen at once.
  await page.getByRole("button", { name: "Close three" }).click();
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  await expect(page.locator(".pdfViewer .page")).toHaveCount(3);
  await expect.poll(() => saves(page)).toBe(1);
  expect(await liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]))).toBe(1);
  await page.getByRole("tab", { name: "Annotations" }).click();
  await expect(page.getByRole("region", { name: "Annotations" }).getByRole("button", { name: /^Text/ })).toHaveCount(1);
  await expect(page.getByText(/Couldn't save/)).toHaveCount(0);
});

test("⌘A then ⌫ in a note leaves the highlights of a PDF open in another tab", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Blue" }).click();
  for (const n of [0, 1]) {
    const before = await saves(page);
    await highlightLine(page, n);
    await expect.poll(() => saves(page)).toBe(before + 1);
  }
  const saved = await saves(page);
  // The PDF stays open, with the highlighter, under a note in a new tab.
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await closeQuickSwitcher(page);
  await openNote(page, "Welcome");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(1500);
  expect(await saves(page)).toBe(saved);
  expect(await liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]))).toBe(2);
});

test("no key deletes a highlight, not even selected: the right-click menu's Delete does", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Blue" }).click();
  await highlightLine(page, 0);
  await expect.poll(() => saves(page)).toBe(1);
  const made = page.locator(".pdfViewer .highlightEditor");
  const box = (await made.first().boundingBox())!;
  // Selected by its right-click menu, then every key that would delete it.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  const menu = page.getByRole("menu", { name: "Highlight" });
  await expect(menu).toBeVisible();
  for (const key of ["ControlOrMeta+a", "Backspace", "Delete", "ControlOrMeta+x"]) await page.keyboard.press(key);
  await page.waitForTimeout(1200);
  await expect(made).toHaveCount(1);
  expect(await saves(page)).toBe(1);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  await page.getByRole("menu", { name: "Highlight" }).getByRole("menuitem", { name: "Delete" }).click();
  await expect(made).toHaveCount(0);
  await expect.poll(() => saves(page)).toBe(2);
  expect(await liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]))).toBe(0);
});

test("switching between Select and the highlighter never leaves a saved highlight undrawn for a moment", async ({ page }) => {
  await openDemo(page);
  let toolbar = await openPdf(page);
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Green" }).click();
  await highlightLine(page);
  await expect.poll(() => saves(page)).toBe(1);
  await page.keyboard.press("ControlOrMeta+w");
  toolbar = await openPdf(page);
  await expect(page.locator(".pdfViewer section.highlightAnnotation")).toHaveCount(1);
  // Each frame until pdf.js has settled, whether the first page shows the
  // highlight: drawn into the page (the canvas from before going in, or a
  // new one coming out), over it as pdf.js's, or kept by a cover.
  const watch = (editing: boolean) =>
    page.evaluate((editing) => {
      const wrapper = document.querySelector(".pdfViewer .page .canvasWrapper")!;
      const before = wrapper.querySelector(":scope > canvas");
      const frames: boolean[] = [];
      return new Promise<boolean[]>((resolve) => {
        const look = () => {
          const canvas = wrapper.querySelector(":scope > canvas");
          const inPage = editing ? canvas === before : canvas !== before;
          const over = wrapper.querySelector(":scope > svg.highlight") !== null;
          const covered = wrapper.querySelectorAll(":scope > canvas").length > 1;
          frames.push(inPage || over || covered);
          if (frames.length < 90) requestAnimationFrame(look);
          else resolve(frames);
        };
        requestAnimationFrame(look);
      });
    }, editing);
  for (let round = 0; round < 2; round++) {
    const going = watch(true);
    await toolbar.getByRole("radio", { name: "Highlight text" }).click();
    expect(await going).not.toContain(false);
    await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
    const coming = watch(false);
    await toolbar.getByRole("radio", { name: "Select" }).click();
    expect(await coming).not.toContain(false);
    await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(0);
  }
  await expect(page.locator(".pdfViewer .cover")).toHaveCount(0);
});

test("with the select tool, a drag after right-clicking a highlight draws nothing", async ({ page }) => {
  await openDemo(page);
  const toolbar = await openPdf(page);
  const select = toolbar.getByRole("radiogroup", { name: "Tool" }).getByRole("radio", { name: "Select" });
  await toolbar.getByRole("radiogroup", { name: "Colour" }).getByRole("radio", { name: "Green" }).click();
  await highlightLine(page);
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(select).toBeChecked();

  const hl = (await page.locator(".pdfViewer .highlightEditor").first().boundingBox())!;
  await page.mouse.click(hl.x + hl.width / 2, hl.y + hl.height / 2, { button: "right" });
  await expect(page.locator(".pdfViewer .highlightEditor.selectedEditor")).toHaveCount(1);
  await page.keyboard.press("Escape"); // closes the menu only

  const p = (await page.locator(".pdfViewer .page").first().boundingBox())!;
  await drag(page, [p.x + 80, p.y + p.height - 200], [p.x + 160, p.y + p.height - 80], 12);
  await expect(select).toBeChecked();
  await expect(page.locator(".pdfViewer .highlightEditor")).toHaveCount(1);
});

test("a vault search finds a PDF's words and opens the PDF at their page", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => {
    window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b));
    window.__orchidMock!.pdfText.set("three.pdf", ["Sigma algebras", "Then the Lebesgue integral", "Fubini"]);
  }, bytes);
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByRole("searchbox", { name: "Search vault" }).fill("lebesgue");
  const hit = page.getByRole("region", { name: "Search" }).getByRole("button", { name: /three/ });
  await expect(hit).toContainText("Lebesgue");
  await hit.click();
  const toolbar = page.getByRole("toolbar", { name: "PDF" });
  await expect(toolbar).toContainText("of 3");
  await expect(toolbar.getByRole("textbox", { name: "Page" })).toHaveValue("2");
});

test("Copy link to page copies a link to the page being read, which opens the PDF there from a note", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const copied: string[] = [];
    (window as unknown as { copied: string[] }).copied = copied;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) } });
  });
  const toolbar = await openPdf(page);
  const pageBox = toolbar.getByRole("textbox", { name: "Page" });
  await pageBox.fill("2");
  await pageBox.press("Enter");
  await expect(pageBox).toHaveValue("2");
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("copy link to page");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Copied link to page 2");
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(["[[three.pdf#page=2|three, p. 2]]"]);

  // In a note, the link shows its label and opens the PDF at that page.
  await page.evaluate(() => window.__orchidMock!.externalWrite("Reading.md", "x\n\nSee [[three.pdf#page=2|three, p. 2]] here.\n"));
  await openNote(page, "Reading");
  await page.locator(".cm-wikilink", { hasText: "three, p. 2" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(page.getByRole("toolbar", { name: "PDF" }).getByRole("textbox", { name: "Page" })).toHaveValue("2");
});

test("code copied from a PDF keeps its indentation and blank lines", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/code.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("code.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "code.pdf", exact: true }).click();
  const spans = page.locator(".pdfViewer .page .textLayer span");
  await expect(spans.filter({ hasText: "done.append" })).toHaveCount(1);
  const copied = (from: string) =>
    page.evaluate((from) => {
      const all = [...document.querySelectorAll(".pdfViewer .textLayer span")];
      const first = all.find((s) => s.textContent!.startsWith(from))!;
      const last = all.findLast((s) => s.textContent!.includes("done.append"))!;
      const range = document.createRange();
      range.setStart(first.firstChild!, 0);
      range.setEnd(last.firstChild!, last.textContent!.length);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      const clipboardData = new DataTransfer();
      first.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
      return clipboardData.getData("text/plain");
    }, from);
  expect(await copied("done = []")).toBe("done = []\n\nwhile designs:\n    design = designs.pop()\n    done.append(design)");
  // The prose line above isn't code: it stays as it is.
  expect(await copied("Print the")).toBe("Print the designs:\ndone = []\n\nwhile designs:\n    design = designs.pop()\n    done.append(design)");
});

/** A PDF of `n` pages, each with an indented line of code in Courier. */
function codePages(n: number) {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Count ${n}/Kids[${Array.from({ length: n }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}]>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Courier>>",
  ];
  for (let i = 0; i < n; i++) {
    const text = `BT /F1 12 Tf 72 700 Td (def page${i + 1}:) Tj 28.8 -14 Td (return ${i + 1}) Tj ET`;
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`);
    objects.push(`<</Length ${text.length}>>stream\n${text}\nendstream`);
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  return [...Buffer.from(`${pdf}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`)];
}

for (const [how, press] of [
  ["⌘A", (page: Page) => page.keyboard.press("ControlOrMeta+a")],
  ["the Edit menu", (page: Page) => page.evaluate(() => void document.execCommand("selectAll"))],
] as const) {
  test(`Select all from ${how} takes the PDF's text, every page of it, and nothing else of the app`, async ({ page }) => {
    await openDemo(page);
    await page.evaluate((b) => window.__orchidMock!.createAttachment("long.pdf", Uint8Array.from(b)), codePages(60));
    await tree(page).getByRole("button", { name: "long.pdf", exact: true }).click();
    const toolbar = page.getByRole("toolbar", { name: "PDF" });
    await expect(toolbar).toContainText("of 60");
    await expect(page.locator(".pdfViewer .page .textLayer span").first()).toBeAttached();
    const selection = () =>
      page.evaluate(() => {
        const range = document.getSelection()!.rangeCount ? document.getSelection()!.getRangeAt(0) : null;
        return { inPdf: !!range && !range.collapsed && document.querySelector(".pdfViewer")!.contains(range.commonAncestorContainer), toolbar: !!range?.intersectsNode(document.querySelector('[aria-label="PDF"]')!) };
      });
    const copied = () =>
      page.evaluate(() => {
        const clipboardData = new DataTransfer();
        (document.getSelection()!.anchorNode?.parentElement ?? document.body).dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
        return clipboardData.getData("text/plain");
      });
    // Nothing has focus, as after a click on the toolbar in WebKit.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await press(page);
    await expect.poll(selection).toEqual({ inPdf: true, toolbar: false });
    await expect.poll(async () => (await copied()).match(/def page\d+:/g)?.length).toBe(60);
    // With another tool in hand it selects nothing.
    await toolbar.getByRole("radio", { name: "Highlight text", exact: true }).click();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await press(page);
    expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("");
  });
}

test("scanned pages show, whichever format their pictures are in (JPEG 2000, JBIG2, fax)", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/scans.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("scans.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "scans.pdf", exact: true }).click();
  const pages = page.locator(".pdfViewer .page");
  await expect(pages).toHaveCount(3);
  for (let n = 0; n < 3; n++) {
    await pages.nth(n).scrollIntoViewIfNeeded();
    // The scan's black box is most of the page's top half.
    const dark = () =>
      pages.nth(n).locator("canvas").first().evaluate((el) => {
        const c = el as HTMLCanvasElement;
        const { data } = c.getContext("2d")!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 4), 1, 1);
        return data[3] === 255 && data[0] < 60;
      });
    await expect.poll(dark, { message: `page ${n + 1}` }).toBe(true);
  }
});

/** The three-page PDF with its first two pages in view, and the first line of each. */
async function twoPagesInView(page: Page) {
  await page.setViewportSize({ width: 900, height: 1400 });
  await openDemo(page);
  const toolbar = await openPdf(page);
  const line = async (n: number) => {
    const span = page.locator(".pdfViewer .page").nth(n).locator(".textLayer span").first();
    await expect(span).toBeInViewport();
    return (await span.boundingBox())!;
  };
  return { toolbar, line, across: async () => {
    const [a, b] = [await line(0), await line(1)];
    await drag(page, [a.x + 2, a.y + a.height / 2], [b.x + b.width - 2, b.y + b.height / 2], 12);
  } };
}
/** The pages with highlights, in order. */
const highlightedPages = (page: Page) =>
  page.locator(".pdfViewer .highlightEditor").evaluateAll((els) => els.map((el) => Number(el.closest<HTMLElement>(".page")!.dataset.pageNumber)).sort());

test("text selected over a page break is highlighted on both pages, from the menu or with the highlighter", async ({ page }) => {
  const { toolbar, line, across } = await twoPagesInView(page);
  await across();
  const second = await line(1);
  // Right-clicking the part on the second page keeps the whole selection.
  await page.mouse.click(second.x + second.width / 2, second.y + second.height / 2, { button: "right" });
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("Page one: see the example link\nPage two mentions an apple");
  await page.getByRole("menuitem", { name: "Highlight", exact: true }).click();
  await expect.poll(() => highlightedPages(page)).toEqual([1, 2]);
  await expect.poll(async () => liveHighlights(await page.evaluate(() => [...window.__orchidMock!.bytesOf("three.pdf")]))).toBe(2);
  await toolbar.getByRole("button", { name: "Undo" }).click();
  await toolbar.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => highlightedPages(page)).toEqual([]);
  await toolbar.getByRole("radio", { name: "Highlight text", exact: true }).click();
  await across();
  await expect.poll(() => highlightedPages(page)).toEqual([1, 2]);
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe("");
});

test("right-clicking off the selected text of a PDF doesn't keep it", async ({ page }) => {
  const { line } = await twoPagesInView(page);
  const [a, b] = [await line(0), await line(1)];
  await drag(page, [a.x + 2, a.y + a.height / 2], [a.x + a.width / 2, a.y + a.height / 2], 6);
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: "right" });
  expect(await page.evaluate(() => document.getSelection()!.toString())).not.toContain("Page one");
});

test("the Copilot is asked about all of the selected text, pages not drawn yet included", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((b) => window.__orchidMock!.createAttachment("long.pdf", Uint8Array.from(b)), codePages(60));
  await tree(page).getByRole("button", { name: "long.pdf", exact: true }).click();
  const first = page.locator(".pdfViewer .textLayer span").first();
  await expect(first).toBeAttached();
  await page.locator(".pdf-view .container").focus();
  await page.keyboard.press("ControlOrMeta+a");
  const box = (await first.boundingBox())!;
  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: "right" });
  await page.getByRole("menuitem", { name: "Ask Copilot" }).click();
  const message = page.getByRole("textbox", { name: "Message to the agent" });
  await expect.poll(async () => (await message.inputValue()).match(/def page\d+:/g)?.length).toBe(60);
});

test("a book's worth of selected text isn't put in the message to the Copilot, only where it starts and ends", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((b) => window.__orchidMock!.createAttachment("book.pdf", Uint8Array.from(b)), codePages(1200));
  await tree(page).getByRole("button", { name: "book.pdf", exact: true }).click();
  const first = page.locator(".pdfViewer .textLayer span").first();
  await expect(first).toBeAttached();
  await page.locator(".pdf-view .container").focus();
  await page.keyboard.press("ControlOrMeta+a");
  const box = (await first.boundingBox())!;
  // Asked straight away, it waits for the pages still being read.
  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: "right" });
  await page.getByRole("menuitem", { name: "Ask Copilot" }).click();
  await expect(page.getByRole("textbox", { name: "Message to the agent" })).toHaveValue(/^Explain: the text from “def page1:[^”]*…” to “…[^”]*return 1200”$/);
});

test("a pinch ends where its stretch showed: a narrow page stays centred, the gaps between pages keep their size and nothing jumps when the pages are drawn", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openDemo(page);
  const toolbar = await openPdf(page);
  const pane = (await page.locator(".pdfViewer").locator("..").boundingBox())!;
  /** The page under (x, y), where on it (as fractions of its size), and
   *  the gaps between the pages in view. */
  const where = ([x, y]: readonly [number, number]) => {
    const p = document.elementFromPoint(x, y)?.closest<HTMLElement>(".page");
    const r = p?.getBoundingClientRect();
    const view = document.querySelector(".pdfViewer")!.parentElement!.getBoundingClientRect();
    const pages = [...document.querySelectorAll(".pdfViewer .page")].map((page) => page.getBoundingClientRect());
    const gaps = pages.slice(1).flatMap((next, i) => (pages[i].bottom > view.top && pages[i].bottom < view.bottom ? [next.top - pages[i].bottom] : []));
    return p && r ? { at: [Number(p.dataset.pageNumber), (x - r.left) / r.width, (y - r.top) / r.height], gaps } : null;
  };
  const spot = (x: number, y: number) => page.evaluate(where, [x, y] as const);
  /** Ctrl-scroll `n` notches of `deltaY` at (x, y), as a mouse sends them,
   *  and `where` once stretched: read in the next frame, well before the
   *  pages are drawn at the new zoom. */
  const ctrlScroll = (x: number, y: number, deltaY: number, n: number) =>
    page.evaluate(
      async ([x, y, deltaY, n, where]) => {
        for (let i = 0; i < n; i++)
          document.elementFromPoint(x, y)!.dispatchEvent(
            new WheelEvent("wheel", { clientX: x, clientY: y, deltaY, ctrlKey: true, bubbles: true, cancelable: true }),
          );
        await new Promise((frame) => requestAnimationFrame(() => requestAnimationFrame(frame)));
        return (0, eval)(`(${where})`)([x, y]);
      },
      [x, y, deltaY, n, where.toString()] as const,
    );
  // Right of the middle: zoomed in from Automatic zoom the page is still
  // narrower than the pane, so it can't stay under the pointer; then out
  // from wider than the pane to narrower.
  const x = pane.x + pane.width / 2 + 150;
  const y = pane.y + pane.height / 2;
  await autoZoom(page, toolbar);
  // Last, out far enough that several pages, and the gaps between them, show.
  for (const [deltaY, n] of [[-10, 6], [-10, 8], [10, 10], [10, 6]]) {
    await page.keyboard.down("Control");
    const stretched = (await ctrlScroll(x, y, deltaY, n))!;
    await page.keyboard.up("Control");
    await expect(page.locator(".pdfViewer")).not.toHaveAttribute("style", /transform/);
    await page.waitForTimeout(300);
    const drawn = (await spot(x, y))!;
    expect(drawn.at[0]).toBe(stretched.at[0]);
    expect(Math.abs(drawn.at[1] - stretched.at[1])).toBeLessThan(0.02);
    expect(Math.abs(drawn.at[2] - stretched.at[2])).toBeLessThan(0.02);
    for (const [i, gap] of stretched.gaps.entries()) expect(Math.abs(gap - (drawn.gaps[i] ?? gap))).toBeLessThan(1);
  }
  expect((await spot(x, y))!.gaps.length).toBeGreaterThan(0);
});
