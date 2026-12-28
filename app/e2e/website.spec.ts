import { expect, test } from "@playwright/test";
import { activeTab, fileAction, fileText, openDemo, tree } from "./helpers";

test("Open web viewer opens a virtual tab without creating vault files", async ({ page }) => {
  await openDemo(page);
  const paths = () => page.evaluate(async () => (await window.__orchidMock!.tree()).map((e) => e.path));
  const before = await paths();
  await fileAction(page, "Open web viewer");
  const field = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await field.fill("example.com/demo");
  await field.press("Enter");

  const toolbar = page.getByRole("toolbar", { name: "Web viewer" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("textbox", { name: "Web address" })).toHaveValue("https://example.com/demo");
  expect(await paths()).toEqual(before);
});

test("Open web viewer toolbar offers Open in browser, Copy URL, Find, and Clip", async ({ page }) => {
  await openDemo(page);
  await fileAction(page, "Open web viewer");
  const field = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await field.fill("example.com/demo");
  await field.press("Enter");

  const toolbar = page.getByRole("toolbar", { name: "Web viewer" });
  await toolbar.getByRole("button", { name: "More web viewer actions" }).click();
  const moreMenu = page.getByRole("menu", { name: "Web viewer actions" });
  await expect(moreMenu.getByRole("menuitem")).toContainText(["Open in browser", "Copy URL", "Find in page", "Clip page to note"]);
});

// The native web view is pinned to the stage, so a stage only as tall as its
// notice squashes the site into a strip.
test("The site's stage fills the pane below the toolbar", async ({ page }) => {
  await openDemo(page);
  await fileAction(page, "Open web viewer");
  const field = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await field.fill("example.com/demo");
  await field.press("Enter");

  await expect(page.getByRole("toolbar", { name: "Web viewer" })).toBeVisible();
  const gap = await page.locator(".web-viewer .stage").evaluate((stage) => {
    const pane = stage.closest("[data-pane-drop]")!.getBoundingClientRect();
    return Math.abs(pane.bottom - stage.getBoundingClientRect().bottom);
  });
  expect(gap).toBeLessThanOrEqual(1);
});

test("New website makes a file in the folder that opens in the web viewer", async ({ page }) => {
  await openDemo(page);
  const folder = tree(page).locator('[data-drop-folder]:not([data-drop-folder=""])').first();
  const parent = await folder.getAttribute("data-drop-folder");
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "New website" }).click();
  const field = page.getByRole("dialog", { name: "New website" }).getByRole("textbox", { name: "Link" });
  await field.fill("example.com/watch/1");
  await field.press("Enter");

  const name = tree(page).getByRole("textbox");
  await expect(name).toHaveValue("example.com");
  await name.fill("Lecture video");
  await name.press("Enter");

  const address = page.getByRole("toolbar", { name: "Web viewer" }).getByRole("textbox", { name: "Web address" });
  await expect(activeTab(page)).toHaveText("Lecture video");
  await expect(address).toHaveValue("https://example.com/watch/1");
  expect(await fileText(page, `${parent}/Lecture video.url`)).toContain("URL=https://example.com/watch/1");

  // Closed, then clicked in the tree: back on the page.
  await page.getByRole("button", { name: "Close Lecture video" }).click();
  await expect(address).toHaveCount(0);
  await tree(page).getByRole("button", { name: /^Lecture video/ }).click();
  await expect(address).toHaveValue("https://example.com/watch/1");
});

test("a site keeps its size under the floating copilot, which shows through it", async ({ page }) => {
  await openDemo(page);
  // A plain box stands in for the native view, drawn over the page.
  await page.evaluate(() => {
    const site = document.createElement("div");
    site.id = "site";
    Object.assign(site.style, { position: "fixed", zIndex: "9999", background: "navy", pointerEvents: "none" });
    const place = (b: { x: number; y: number; width: number; height: number }) =>
      Object.assign(site.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.width}px`, height: `${b.height}px` });
    const live = {
      open: async (_url: string, bounds: Parameters<typeof place>[0]) => {
        place(bounds);
        document.body.append(site);
        return "live-web-1";
      },
      bounds: (_id: string, bounds: Parameters<typeof place>[0], holes: unknown) => {
        place(bounds);
        site.dataset.holes = JSON.stringify(holes);
      },
      visible: (_id: string, visible: boolean) => (site.style.display = visible ? "" : "none"),
      onState: async () => () => {},
      onAsk: async () => () => {},
      onSaved: async () => () => {},
      warm() {}, connect() {}, zoom() {}, focus() {}, close() {}, answer() {},
    };
    Object.assign(window.__orchidMock!, { liveWeb: live });
  });
  await fileAction(page, "Open web viewer");
  const link = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await link.fill("example.com/demo");
  await link.press("Enter");
  const site = page.locator("#site");
  const stage = (await page.locator(".web-viewer .stage").boundingBox())!;
  await expect.poll(() => site.boundingBox()).toEqual(stage);

  const win = page.getByRole("region", { name: "Copilot" });
  /** How far the one hole in the site is from the copilot's own box, at most. */
  const off = async () => {
    const [hole, ...more] = JSON.parse((await site.getAttribute("data-holes")) ?? "[]");
    const b = await win.boundingBox();
    if (!hole || !b || more.length) return Infinity;
    const [x, y] = [stage.x + hole.x, stage.y + hole.y];
    return Math.max(Math.abs(x - b.x), Math.abs(y - b.y), Math.abs(hole.width - b.width), Math.abs(hole.height - b.height));
  };
  await page.keyboard.press("ControlOrMeta+l");
  await expect(win).toBeVisible();
  await expect.poll(off).toBeLessThan(2);
  expect(await site.boundingBox()).toEqual(stage);

  const bar = (await win.locator(".bar").boundingBox())!;
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(300, 10, { steps: 8 });
  await page.mouse.up();
  // Settled: done sliding (level with the tab bar comes a little before), under the tab bar.
  await expect(win).toHaveCSS("transform", "none");
  expect(Math.round((await win.boundingBox())!.y)).toBe(52);
  await expect.poll(off).toBeLessThan(2);
  expect(await site.boundingBox()).toEqual(stage);

  await win.getByRole("button", { name: "Close copilot" }).click();
  await expect.poll(() => site.getAttribute("data-holes")).toBe("[]");
  expect(await site.boundingBox()).toEqual(stage);
});

test("a site opened from a link file stays open while another tab shows", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const calls: string[] = [];
    const live = {
      open: async (url: string) => {
        calls.push(`open ${url}`);
        return `live-web-${calls.length}`;
      },
      close: () => calls.push("close"),
      visible: (_id: string, visible: boolean) => calls.push(visible ? "show" : "hide"),
      onState: async () => () => {},
      onAsk: async () => () => {},
      onSaved: async () => () => {},
      bounds() {}, warm() {}, connect() {}, zoom() {}, focus() {}, answer() {},
    };
    Object.assign(window.__orchidMock!, { liveWeb: live });
    Object.assign(window, { siteCalls: calls });
  });
  const calls = () => page.evaluate(() => (window as unknown as { siteCalls: string[] }).siteCalls);
  await tree(page).locator('[data-drop-folder]:not([data-drop-folder=""])').first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "New website" }).click();
  const field = page.getByRole("dialog", { name: "New website" }).getByRole("textbox", { name: "Link" });
  await field.fill("example.com/watch/1");
  await field.press("Enter");
  await tree(page).getByRole("textbox").press("Enter");
  await expect.poll(async () => (await calls()).at(-1)).toBe("show");

  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("dialog", { name: "Quick switcher" }).press("Escape");
  await expect.poll(async () => (await calls()).at(-1)).toBe("hide");
  await page.getByRole("tab").filter({ hasText: "example.com" }).getByRole("button").first().click();
  await expect.poll(async () => (await calls()).at(-1)).toBe("show");
  expect((await calls()).filter((c) => !/^(show|hide)$/.test(c))).toEqual(["open https://example.com/watch/1"]);
});
