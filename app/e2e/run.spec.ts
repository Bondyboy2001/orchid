import { expect, type Locator, test } from "@playwright/test";
import { DOC_END, DOC_START, openDemo, tree } from "./helpers";

/** Add a file to the mock vault and open it from the tree. */
async function openFile(page: import("@playwright/test").Page, path: string, text: string) {
  await page.evaluate(([p, t]) => window.__orchidMock!.createNote(p, t), [path, text]);
  await tree(page).getByRole("button", { name: path, exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
}

test("⌘R runs a script and shows its output under the editor", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "hello.py", "hello\nworld\nexit 2");
  const panel = page.getByRole("region", { name: "Output" });
  await expect(panel).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+r");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".output")).toHaveText("$ run hello.py\nhello\nworld\nexit 2\n");
  await expect(panel.locator(".stderr")).toHaveText("exit 2\n");
  const outputColor = await panel.locator(".output").evaluate((el) => getComputedStyle(el).color);
  await expect(panel.locator(".stderr")).toHaveCSS("color", outputColor);
  await expect(panel).toContainText("Exited with code 2");
  await expect(panel.locator(".status")).toHaveClass(/failed/);

  // The editor keeps its place above the panel.
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await panel.getByRole("button", { name: "Close output" }).click();
  await expect(panel).toHaveCount(0);
});

test("Shift+Enter runs the source file with its latest edits", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "hello.py", "print('hello')");
  const editor = page.locator(".cm-content").first();
  await editor.press("ControlOrMeta+a");
  await page.keyboard.insertText("print('updated')");
  await editor.press("Shift+Enter");

  const panel = page.getByRole("region", { name: "Output" });
  await expect(panel.locator("pre.output")).toContainText("print('updated')");
  await expect(editor.locator(".cm-line")).toHaveCount(1);
});

test("the Run button, Stop, and running again", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "slow.js", "started\nwait");
  await page.getByRole("button", { name: "Run file" }).click();
  const panel = page.getByRole("region", { name: "Output" });
  await expect(panel).toContainText("Running…");
  await expect(panel.locator("pre.output")).toContainText("started\n");
  // While it runs, Stop takes the Run button's place in the file's bar.
  const bar = page.locator(".view-actions");
  await expect(bar.getByRole("button", { name: "Run file" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Stop" })).toBeVisible();
  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(panel).toContainText("Stopped");
  await expect(bar.getByRole("button", { name: "Run file" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Run again" }).click();
  await expect(panel).toContainText("Running…");
  expect(await page.evaluate(() => window.__orchidMock!.runs)).toEqual(["slow.js", "slow.js"]);
});

test("an HTML file's page always shows beside it and follows edits as they save", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "page.html", "<h1>First</h1>");
  const frame = page.frameLocator("iframe.page");
  await expect(frame.locator("h1")).toHaveText("First");
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeVisible();
  // Nothing to run: the page is there already.
  await expect(page.getByRole("button", { name: "Run file" })).toHaveCount(0);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("<h1>Second</h1>");
  await expect(frame.locator("h1")).toHaveText("Second");
});

test("an HTML page keeps its place as it saves, and draws again when another file changes", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "long.html", `<h1>Top</h1>${"<p>line</p>".repeat(200)}<p id="end">End</p>`);
  const frame = page.frameLocator("iframe.page");
  await expect(frame.locator("#end")).toHaveText("End");
  await expect(page.locator("iframe.page")).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-pointer-lock");
  await frame.locator("#end").scrollIntoViewIfNeeded();
  const scrolled = () => frame.locator("html").evaluate(() => scrollY);
  await expect.poll(scrolled).toBeGreaterThan(1000);
  const before = await scrolled();
  // A save draws the page again, loaded behind and then shown where it was.
  let shown = await page.locator("iframe.page").elementHandle();
  const editor = page.locator(".cm-content").first();
  await editor.click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("<p>more</p>");
  await expect.poll(() => shown!.evaluate((el) => el.isConnected)).toBe(false);
  await expect(page.locator("iframe")).toHaveCount(1);
  await expect.poll(scrolled).toBe(before);
  // A file in another folder (a PDF's highlights) leaves the page be.
  await page.evaluate(() => window.__orchidMock!.externalWrite("books/other.md", "x"));
  await expect(page.locator("iframe")).toHaveCount(1);
  await page.waitForTimeout(600);
  shown = await page.locator("iframe.page").elementHandle();
  await page.evaluate(() => window.__orchidMock!.externalWrite("books/other.md", "y"));
  await page.waitForTimeout(600);
  expect(await shown!.evaluate((el) => el.isConnected)).toBe(true);
  // A stylesheet next to it changing draws it again.
  await page.evaluate(() => window.__orchidMock!.externalWrite("style.css", "h1 { color: red }"));
  await expect.poll(() => shown!.evaluate((el) => el.isConnected)).toBe(false);
  await expect.poll(scrolled).toBe(before);
});

test("an A4 page is scaled down to fit beside the editor", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "cv.html", '<style>@page { size: A4; margin: 0 } body { width: 210mm; margin: 0 }</style><h1>CV</h1>');
  const iframe = page.locator("iframe.page");
  await expect(page.frameLocator("iframe.page").locator("h1")).toHaveText("CV");
  const side = await page.locator('[data-split="typeset"]').boundingBox();
  const box = await iframe.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(side!.width + 1);
  // Scaled around the frame (WebKit draws nothing for a scaled frame from another site).
  expect(await iframe.evaluate((el) => el.parentElement!.style.transform)).toMatch(/^scale\(0\.\d+\)$/);
  expect(await iframe.evaluate((el) => el.style.transform)).toBe("");
});

test("an SVG file is edited as text and shows as a picture beside it", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"><circle id="dot" r="5"/></svg>');
  await expect(page.frameLocator("iframe.page").locator("#dot")).toHaveAttribute("r", "5");
  await expect(page.locator(".cm-content").first()).toBeVisible();
});

test("a Typst file's pages always show beside it as selectable text, follow typing, and errors go to their line", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "paper.typ", "= Title\n#pagebreak()\nSecond");
  // Shown as it opens.
  const preview = page.getByRole("region", { name: "Preview" });
  const pages = preview.locator(".pdf-page");
  await expect(pages).toHaveCount(2);
  await expect(pages.first().locator(".textLayer")).toContainText("Title");
  // The editor stays beside the pages.
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeVisible();

  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("One page\n#panic(1)");
  // It doesn't compile: the last pages stay, under the error.
  await expect(preview.getByRole("alert")).toContainText("panicked");
  await expect(pages).toHaveCount(2);
  await page.keyboard.press(DOC_START);
  await preview.getByRole("button", { name: "Line 2" }).click();
  await page.keyboard.type("x");
  await expect(editor).toHaveText("One pagex#panic(1)");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Fixed");
  await expect(preview.getByRole("alert")).toHaveCount(0);
  await expect(pages).toHaveCount(1);
});

type Point = { x: number; y: number };

/** Pinch the element open to twice its size around `at`, a frame per step, as WebKit's gesture events do. */
async function pinchOpen(target: Locator, at: Point) {
  await target.evaluate(async (el, { x, y }) => {
    const fire = (type: string, scale: number) => {
      const gesture = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(gesture, { scale, clientX: x, clientY: y });
      el.dispatchEvent(gesture);
    };
    fire("gesturestart", 1);
    for (let scale = 1.05; scale <= 2; scale += 0.05) {
      fire("gesturechange", scale);
      await new Promise(requestAnimationFrame);
    }
    fire("gestureend", 2);
  }, at);
}

/** Ten small Ctrl-wheel ticks at `at`, a frame apart. */
async function ctrlScroll(target: Locator, at: Point) {
  await target.evaluate(async (el, { x, y }) => {
    const wheel = { deltaY: 8, ctrlKey: true, clientX: x, clientY: y, bubbles: true, cancelable: true };
    for (let tick = 0; tick < 10; tick++) {
      el.dispatchEvent(new WheelEvent("wheel", wheel));
      await new Promise(requestAnimationFrame);
    }
  }, at);
}

test(
  "a pinch zooms a Typst preview's pages in and drawn again sharp, " +
    "and Ctrl-scroll zooms them out",
  async ({ page }) => {
    await openDemo(page);
    await openFile(page, "paper.typ", "= Title\n#pagebreak()\nSecond");
    const preview = page.getByRole("region", { name: "Preview" });
    const first = preview.locator(".pdf-page").first();
    await expect(first.locator(".textLayer")).toContainText("Title");
    const widthOf = () => first.evaluate((pdfPage) => pdfPage.getBoundingClientRect().width);
    const start = await widthOf();

    const scroller = preview.locator(".pages");
    const box = (await scroller.boundingBox())!;
    const fingers = { x: box.x + box.width / 2, y: box.y + 100 };
    const spot = () =>
      first.evaluate((pdfPage, { x, y }) => {
        const rect = pdfPage.getBoundingClientRect();
        return [(x - rect.left) / rect.width, (y - rect.top) / rect.height];
      }, fingers);
    const before = await spot();
    await pinchOpen(scroller, fingers);

    // Drawn again at the new size, not left stretched.
    const sheet = preview.locator(".sheet");
    await expect.poll(() => sheet.evaluate((el) => (el as HTMLElement).style.transform)).toBe("");
    await expect.poll(widthOf).toBeGreaterThan(start * 1.8);
    // What was under the fingers still is.
    const after = await spot();
    expect(Math.abs(after[0] - before[0])).toBeLessThan(0.01);
    expect(Math.abs(after[1] - before[1])).toBeLessThan(0.01);
    await expect(first.locator(".textLayer")).toContainText("Title");
    // Wider than the pane, it scrolls to its left edge too.
    await scroller.evaluate((el) => (el.scrollLeft = 0));
    const left = await first.evaluate((pdfPage) => pdfPage.getBoundingClientRect().left);
    expect(left).toBeGreaterThanOrEqual(box.x - 1);

    const zoomed = await widthOf();
    await page.keyboard.down("Control");
    await ctrlScroll(scroller, fingers);
    await page.keyboard.up("Control");
    await expect.poll(widthOf).toBeLessThan(zoomed);
  },
);

test("the pages follow typing as it happens, and catch up with its end", async ({ page }) => {
  await openDemo(page);
  // Held, a compile waits until the test lets it go: typing outruns it.
  type Gate = { held: boolean; compiled: string[]; waiting: (() => void)[] };
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const typeset = mock.typeset.bind(mock);
    const gate: Gate = { held: false, compiled: [], waiting: [] };
    Object.assign(window, { gate });
    mock.typeset = async (...args: Parameters<typeof typeset>) => {
      gate.compiled.push(args[1]);
      if (gate.held) await new Promise<void>((go) => gate.waiting.push(go));
      return typeset(...args);
    };
  });
  await openFile(page, "live.typ", "Start");
  const text = page.getByRole("region", { name: "Preview" }).locator(".pdf-page .textLayer");
  await expect(text).toContainText("Start");

  const editor = page.locator(".cm-content").first();
  await editor.click();
  await page.keyboard.press(DOC_END);
  await page.evaluate(() => Object.assign((window as unknown as { gate: Gate }).gate, { held: true, compiled: [] }));
  await page.keyboard.type(" one two three four five six seven eight nine ten eleven twelve", { delay: 40 });
  // A compile started while the typing went on, not only once it stopped
  // (after a pause, it would have the whole of it).
  const compiled = await page.evaluate(() => (window as unknown as { gate: Gate }).gate.compiled);
  expect(compiled.length).toBeGreaterThan(0);
  expect(compiled[0]).not.toContain("twelve");
  await page.evaluate(() => {
    const { gate } = window as unknown as { gate: Gate };
    gate.held = false;
    for (const go of gate.waiting.splice(0)) go();
  });
  await expect(text).toContainText("eleven twelve");
});

test("pages of a file slow to read are of its text, not of the empty editor before it's read", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const [readNote, typeset] = [mock.readNote.bind(mock), mock.typeset.bind(mock)];
    const compiled: string[] = [];
    Object.assign(window, { compiled });
    mock.readNote = async (path) => {
      if (path.endsWith(".tex")) await new Promise((r) => setTimeout(r, 400));
      return readNote(path);
    };
    mock.typeset = async (path, text, have) => {
      compiled.push(text);
      return typeset(path, text, have);
    };
  });
  await openFile(page, "slow.tex", "The Riemann hypothesis");
  await expect(page.getByRole("region", { name: "Preview" }).locator(".pdf-page .textLayer")).toContainText("The Riemann hypothesis");
  expect(await page.evaluate(() => (window as unknown as { compiled: string[] }).compiled)).not.toContain("");
});

test("a clean exit's status is marked as a success", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "ok.py", "fine");
  await page.keyboard.press("ControlOrMeta+r");
  const status = page.getByRole("region", { name: "Output" }).locator(".status");
  await expect(status).toContainText("Finished");
  await expect(status).toHaveClass(/ok/);
});

test("files that can't run have no Run button, and ⌘R does nothing", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "data.json", "{}");
  await expect(page.getByRole("button", { name: "Run file" })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+r");
  await page.waitForTimeout(300);
  await expect(page.getByRole("status")).toHaveText("");
});

test("every preview beside a file has one line to drag and opens in the browser", async ({ page }) => {
  await openDemo(page);
  const opened = () => page.evaluate(() => window.__orchidMock!.openedInBrowser);
  const divider = page.getByRole("separator", { name: "Resize preview" });
  const sides = page.locator(".editor-host .side");

  // An HTML page: its button opens the file, as saved.
  await openFile(page, "site.html", "<h1>Hi</h1>");
  await expect(page.frameLocator("iframe.page").locator("h1")).toHaveText("Hi");
  await page.getByRole("button", { name: "Open in browser" }).click();
  await expect.poll(opened).toEqual([{ page: "site.html" }]);

  // Dragging the line shares out the width; it stays within bounds.
  const host = (await page.locator(".split-view").boundingBox())!;
  const line = (await divider.boundingBox())!;
  await page.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
  await page.mouse.down();
  await page.mouse.move(host.x + host.width * 0.3, line.y + line.height / 2, { steps: 4 });
  await page.mouse.up();
  const left = (await sides.nth(0).boundingBox())!;
  expect(Math.abs(left.width - host.width * 0.3)).toBeLessThan(3);
  await expect(divider).toHaveAttribute("aria-valuenow", "30");
  // Double-click puts it back in the middle.
  await divider.dblclick();
  await expect(divider).toHaveAttribute("aria-valuenow", "50");
  await divider.focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(divider).toHaveAttribute("aria-valuenow", "40");

  // A Typst file's pages share the same split, and open as a PDF.
  await openFile(page, "paper.typ", "= Title");
  await expect(page.getByRole("region", { name: "Preview" }).locator(".pdf-page")).toHaveCount(1);
  await expect(divider).toHaveAttribute("aria-valuenow", "40");
  await page.getByRole("button", { name: "Open in browser" }).click();
  await expect.poll(async () => (await opened()).at(-1)).toMatchObject({ path: "paper.typ", pdf: expect.any(Uint8Array) });

  // A manim file's scene shows beside it, not in its place, and opens its render.
  await openFile(page, "scene.py", "from manim import *");
  await page.keyboard.press("ControlOrMeta+r");
  await expect(sides).toHaveCount(2);
  await expect(page.locator('[data-split="scene"] img')).toBeVisible();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await expect(divider).toHaveAttribute("aria-valuenow", "40");
  await page.getByRole("button", { name: "Open in browser" }).click();
  await expect.poll(async () => (await opened()).at(-1)).toEqual({ media: "/cache/run/media/scene.py.png" });
});

test("a preview can fill the whole tab when the line is dragged to the edge", async ({ page }) => {
  await openDemo(page);
  await openFile(page, "site.html", "<h1>Hi</h1>");
  const sides = page.locator(".editor-host .side");
  const preview = page.locator('[data-split="typeset"]');
  const host = (await page.locator(".split-view").boundingBox())!;

  // Dragged to the left edge, the preview takes the tab; dragged back, the text returns.
  const divider = page.getByRole("separator", { name: "Resize preview" });
  const line = (await divider.boundingBox())!;
  const y = line.y + line.height / 2;
  await page.mouse.move(line.x + line.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(host.x + 2, y, { steps: 4 });
  await page.mouse.up();
  await expect(sides.nth(0)).toBeHidden();
  expect(Math.abs((await preview.boundingBox())!.width - host.width)).toBeLessThan(2);
  const edge = (await divider.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(host.x + host.width * 0.4, y, { steps: 4 });
  await page.mouse.up();
  await expect(sides.nth(0)).toBeVisible();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await expect(divider).toHaveAttribute("aria-valuenow", "40");
});
