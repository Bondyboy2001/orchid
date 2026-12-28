import { expect, type Page, test } from "@playwright/test";
import { activeTab, fileText, openDemo, runCommand, tree } from "./helpers";

const rect = (id: string, x: number) => ({
  id, type: "rectangle", x, y: 40, width: 120, height: 80, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
});
const label = (id: string, text: string) => ({ ...rect(id, 40), type: "text", y: 200, text, originalText: text, fontSize: 20, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null, lineHeight: 1.25 });
const drawing = (...elements: object[]) => JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements, appState: {}, files: {} });

async function addAndOpen(page: Page, path: string, text: string) {
  await page.evaluate(([p, t]) => window.__orchidMock!.externalWrite(p, t), [path, text]);
  await tree(page).getByRole("button", { name: path, exact: true }).click();
}

/** Draw a rectangle by dragging from `x`,`y` (relative to the drawing). */
async function drawRectangle(page: Page, x: number, y: number) {
  const drawingArea = page.locator(".drawing");
  await drawingArea.getByTitle(/^Rectangle/).click();
  const box = (await drawingArea.boundingBox())!;
  await page.mouse.move(box.x + x, box.y + y);
  await page.mouse.down();
  await page.mouse.move(box.x + x + 80, box.y + y + 60, { steps: 5 });
  await page.mouse.up();
}

const ids = async (page: Page, path: string) => (JSON.parse(await fileText(page, path)).elements as { id: string; isDeleted?: boolean }[]).map((e) => e.id);

test("a drawing opens in Excalidraw with its fonts from the app, saves what is drawn, and offers no Mermaid", async ({ page }) => {
  const remote: string[] = [];
  const fonts: number[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith("http://localhost")) remote.push(r.url());
  });
  page.on("response", (r) => {
    if (r.url().includes("/excalidraw/fonts/")) fonts.push(r.status());
  });
  await openDemo(page);
  // Text in Excalifont, so its font loads.
  await addAndOpen(page, "Sketch.excalidraw", drawing(rect("a", 40), label("t", "Hello")));
  await expect(activeTab(page)).toHaveText("Sketch");
  await expect(page.locator(".drawing .excalidraw canvas").first()).toBeVisible();
  // Opening it doesn't rewrite it.
  await page.waitForTimeout(800);
  expect(await fileText(page, "Sketch.excalidraw")).toBe(drawing(rect("a", 40), label("t", "Hello")));

  await drawRectangle(page, 400, 300);
  await expect.poll(() => ids(page, "Sketch.excalidraw")).toHaveLength(3);
  const saved = JSON.parse(await fileText(page, "Sketch.excalidraw"));
  expect(saved.type).toBe("excalidraw");
  expect(saved.elements.map((e: { type: string }) => e.type)).toEqual(["rectangle", "text", "rectangle"]);

  expect(fonts.length).toBeGreaterThan(0);
  expect(fonts.every((s) => s === 200)).toBe(true);
  expect(remote).toEqual([]);

  // More tools leaves Excalidraw's Mermaid (and its AI) out.
  await page.locator(".drawing").getByTitle("More tools").click();
  const menu = page.locator(".drawing .App-toolbar__extra-tools-dropdown");
  await expect(menu.getByText("Laser pointer")).toBeVisible();
  await expect(menu.getByText("Mermaid to Excalidraw")).toBeHidden();
  await expect(menu.getByText("Generate", { exact: true })).toBeHidden();
});

test("a drawing changed on disk loads, and keeps what is drawn after", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Plan.excalidraw", drawing(rect("a", 40)));
  await expect(page.locator(".drawing .excalidraw canvas").first()).toBeVisible();
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Plan.excalidraw", t), drawing(rect("a", 40), rect("b", 240)));
  await page.waitForTimeout(300);
  await drawRectangle(page, 400, 300);
  await expect.poll(() => ids(page, "Plan.excalidraw")).toHaveLength(3);
  expect((await ids(page, "Plan.excalidraw")).slice(0, 2)).toEqual(["a", "b"]);
});

test("a file that isn't a drawing is left alone", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Broken.excalidraw", "{ not json");
  await expect(page.locator(".note .notice")).toContainText("Broken.excalidraw can't be shown in Orchid.");
  expect(await fileText(page, "Broken.excalidraw")).toBe("{ not json");
});

test("New drawing makes an empty drawing, named in the file tree, then opens it", async ({ page }) => {
  await openDemo(page);
  await runCommand(page, "New drawing");
  const name = tree(page).getByRole("textbox");
  await expect(name).toBeVisible();
  await name.fill("Board");
  await name.press("Enter");
  await expect(activeTab(page)).toHaveText("Board");
  await expect(page.locator(".drawing .excalidraw canvas").first()).toBeVisible();
  expect(JSON.parse(await fileText(page, "Board.excalidraw"))).toMatchObject({ type: "excalidraw", elements: [] });
});

test("Note history shows a drawing's earlier versions as pictures and restores one", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Plan.excalidraw", drawing(rect("a", 40)));
  await expect(page.locator(".drawing .excalidraw canvas").first()).toBeVisible();
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Plan.excalidraw", t), drawing(rect("a", 40), rect("b", 240)));
  await expect.poll(() => ids(page, "Plan.excalidraw")).toHaveLength(2);

  // Focus out of Excalidraw, which keeps the keys it's given.
  await tree(page).getByRole("button", { name: "Plan.excalidraw", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("note history");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Note history" });
  await expect(dialog.locator(".picture svg")).toBeVisible();
  await expect(dialog.locator(".diff")).toHaveCount(0);
  await expect(dialog.getByRole("heading", { level: 1 })).toHaveText("Plan.excalidraw");
  await expect(dialog.getByRole("button", { name: "Copy" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore" }).click();
  await expect.poll(() => ids(page, "Plan.excalidraw")).toEqual(["a"]);
});

test("a shape's old pictures are given back when the drawing is zoomed and when it's closed", async ({ page }) => {
  await page.addInitScript(() => {
    const made: HTMLCanvasElement[] = [];
    (window as unknown as { made: HTMLCanvasElement[] }).made = made;
    const create = document.createElement.bind(document);
    document.createElement = ((tag: string, options?: ElementCreationOptions) => {
      const el = create(tag, options);
      if (tag === "canvas") made.push(el as HTMLCanvasElement);
      return el;
    }) as typeof document.createElement;
  });
  /** Canvases off the page that still hold a picture (300x150: never drawn on). */
  const kept = () => page.evaluate(() => (window as unknown as { made: HTMLCanvasElement[] }).made
    .filter((c) => !c.isConnected && c.width > 1 && c.height > 1 && !(c.width === 300 && c.height === 150)).length);
  await openDemo(page);
  const before = await kept();
  await addAndOpen(page, "Sketch.excalidraw", drawing(rect("a", 40), rect("b", 200), label("t", "Hello")));
  await expect(page.locator(".drawing canvas").first()).toBeVisible();
  await expect.poll(async () => (await kept()) - before).toBe(3);
  const zoomIn = page.locator(".drawing").getByRole("button", { name: "Zoom in" });
  for (let i = 0; i < 4; i++) await zoomIn.click();
  await expect(page.locator(".drawing .reset-zoom-button")).toHaveText("140%");
  await page.waitForTimeout(500);
  expect((await kept()) - before).toBe(3);
  // Drawing goes on as ever, and leaves none behind either.
  await drawRectangle(page, 400, 300);
  await expect.poll(() => ids(page, "Sketch.excalidraw")).toHaveLength(4);
  await tree(page).getByRole("button", { name: "Ideas", exact: true }).click();
  await expect(page.locator(".drawing")).toHaveCount(0);
  expect((await kept()) - before).toBeLessThanOrEqual(0);
});

test("the eraser's trail shows while erasing, its layer gone otherwise", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Sketch.excalidraw", drawing(rect("a", 40), rect("b", 300)));
  const layer = page.locator(".drawing .SVGLayer");
  await expect(layer).toHaveCount(1);
  await expect(layer).toBeHidden();
  await page.locator(".drawing").getByTitle(/^Eraser/).click();
  const box = (await page.locator(".drawing").boundingBox())!;
  await page.mouse.move(box.x + 500, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 700, box.y + 460, { steps: 12 });
  await expect(layer).toHaveCSS("display", "block");
  await expect(layer.locator("path").last()).toHaveAttribute("d", /^M/);
  await page.mouse.up();
  await expect(layer).toHaveCSS("display", "none");
});
