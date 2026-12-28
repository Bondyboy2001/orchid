import { expect, test } from "@playwright/test";
import { activeTab, MAC, openDemo, openNote, runCommand, tree } from "./helpers";

const terminal = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const t = window.__orchidMock!.terminal;
    return t && { dir: t.dir, cols: t.cols, rows: t.rows, typed: t.typed, starts: t.starts };
  });

// Without WebGL the terminal draws in the page, where its text can be read.
test.beforeEach(({ page }) =>
  page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return type === "webgl2" ? null : getContext.call(this, type, ...(rest as []));
    } as typeof getContext;
  }),
);

const runTerminal = (page: import("@playwright/test").Page) => runCommand(page, "Terminal");
const pane = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Pane" }).first();

test("Terminal opens as a tab and keeps running behind other tabs", async ({ page }) => {
  await openDemo(page);
  await tree(page).getByRole("button", { name: "Projects", exact: true }).click();
  await openNote(page, "Orchid Plan");
  // Coloured as the user's own terminal is, not as Orchid's theme.
  await page.evaluate(() => (window.__orchidMock!.terminalLook.background = "#102030"));
  await runTerminal(page);
  await expect(activeTab(page)).toHaveAccessibleName(/^Terminal/);
  // It fills the tab.
  await expect.poll(() => page.locator(".terminal-panel").evaluate((el) => el.parentElement!.clientHeight - el.clientHeight)).toBe(0);
  const rows = pane(page).locator(".xterm-rows");
  await expect(rows).toContainText("shell ready");
  await expect(pane(page).locator(".shell-terminal")).toHaveCSS("background-color", "rgb(16, 32, 48)");
  await expect.poll(async () => (await terminal(page))?.cols ?? 0).toBeGreaterThan(20);
  await page.keyboard.type("echo hi");
  await expect.poll(async () => (await terminal(page))?.typed).toBe("echo hi");
  await page.keyboard.press("Shift+Enter");
  await expect.poll(async () => (await terminal(page))?.typed).toBe("echo hi\r");

  await openNote(page, "Orchid Plan");
  await expect(activeTab(page)).not.toHaveAccessibleName(/^Terminal/);
  await runTerminal(page);
  await expect(activeTab(page)).toHaveAccessibleName(/^Terminal/);
  await expect(rows).toContainText("hi");

  await pane(page).getByRole("tab", { name: "Terminal" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close tab" }).click();
  await expect(pane(page).getByRole("tab", { name: "Terminal" })).toHaveCount(0);
  await runTerminal(page);
  await expect(pane(page).locator(".xterm-rows")).toContainText("hi");
  expect((await terminal(page))?.starts).toBe(1);
});

test("a terminal started from a note starts in that note's folder, not the vault's top", async ({ page }) => {
  await openDemo(page);
  await tree(page).getByRole("button", { name: "Projects", exact: true }).click();
  await openNote(page, "Orchid Plan");
  await runTerminal(page);
  await expect(pane(page).locator(".xterm-rows")).toContainText("shell ready");
  expect((await terminal(page))?.dir).toBe("Projects");

  await page.evaluate(() => window.__orchidMock!.endTerminal(1));
  await expect(pane(page).locator(".xterm-rows")).toContainText("[shell ended with code 1]");
  await pane(page).locator(".shell-terminal").click();
  expect(await terminal(page)).toBeNull();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await terminal(page))?.starts).toBe(1);
  await expect(pane(page).locator(".xterm-rows")).toContainText("shell ready");
  await expect(pane(page).locator(".xterm-rows")).not.toContainText("ended");
  expect((await terminal(page))?.dir).toBe("Projects");
});

test("opening a note from the Terminal tab opens beside it", async ({ page }) => {
  await openDemo(page);
  await tree(page).getByRole("button", { name: "Projects", exact: true }).click();
  await runTerminal(page);
  await expect(activeTab(page)).toHaveAccessibleName(/^Terminal/);
  await openNote(page, "Orchid Plan");
  await expect(pane(page).getByRole("tab")).toHaveCount(2);
  await expect(pane(page).getByRole("tab", { name: "Terminal" })).toHaveCount(1);
  await expect(activeTab(page)).not.toHaveAccessibleName(/^Terminal/);
});

test("the Terminal tab comes back after a reload", async ({ page }) => {
  await openDemo(page);
  await runTerminal(page);
  await expect(pane(page).locator(".xterm-rows")).toContainText("shell ready");
  await page.reload();
  await expect(page.getByRole("button", { name: "Open folder…" })).toBeVisible();
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(pane(page).getByRole("tab", { name: "Terminal" })).toBeVisible();
});

test("the terminal is in the interface font's monospaced partner, at the interface size, padded off the edges", async ({ page }) => {
  await openDemo(page);
  await runTerminal(page);
  const rows = pane(page).locator(".xterm-rows");
  await expect(rows).toContainText("shell ready");
  await expect(rows).toHaveCSS("font-size", "13px");
  await expect(rows).toHaveCSS("font-family", MAC ? /^ui-monospace/ : /^"?JetBrains Mono Variable/);
  await expect(pane(page).locator(".xterm")).toHaveCSS("padding-left", "12px");

  await tree(page).click();
  await runCommand(page, "change interface font");
  await page.getByRole("dialog", { name: "Change interface font" }).getByRole("option", { name: "Atkinson Hyperlegible" }).click();
  await expect(rows).toHaveCSS("font-family", /^"?Atkinson Hyperlegible Mono Variable/);
});

test("the Terminal tab dragged over a split and then out of the window stays where it was when let go", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await runTerminal(page);
  const panes = page.getByRole("region", { name: "Pane" });
  const tabs = panes.first().getByRole("tab");
  await expect(tabs).toHaveText(["Ideas", "Terminal"]);
  const from = (await tabs.nth(1).boundingBox())!;
  const body = (await panes.first().boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(body.x + body.width - 40, body.y + body.height / 2, { steps: 8 });
  await expect(page.locator(".split-mark")).toBeVisible();
  await page.mouse.move(body.x + body.width + 60, body.y + body.height / 2, { steps: 1 });
  await page.mouse.up();
  await expect(panes).toHaveCount(1);
  await expect(tabs).toHaveText(["Ideas", "Terminal"]);
  expect(await page.evaluate(() => window.__orchidMock!.windows)).toEqual([]);
});

test("drawn on the GPU, the canvas for a link's underline has a size only while one is pointed at", async ({ browser }) => {
  // (Not this file's `page`, which has no WebGL.)
  const page = await browser.newPage();
  await openDemo(page);
  await runTerminal(page);
  const links = page.locator(".xterm-link-layer");
  await expect(links).toHaveCount(1);
  const size = () => links.evaluate((c: HTMLCanvasElement) => [c.width, getComputedStyle(c).display]);
  expect(await size()).toEqual([0, "none"]);
  await page.evaluate(() => window.__orchidMock!.terminal!.output(new TextEncoder().encode("\x1b[2J\x1b[Hhttps://example.com/a-long-address\r\n")));
  const screen = (await page.locator(".xterm-screen").boundingBox())!;
  await expect(async () => {
    await page.mouse.move(screen.x + 200, screen.y + 200);
    await page.mouse.move(screen.x + 40, screen.y + 8, { steps: 3 });
    expect((await size())[0]).toBeGreaterThan(100);
  }).toPass();
  // The line is drawn under the address, and nowhere else.
  const drawn = await links.evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
    const rows = new Set<number>();
    for (let i = 3; i < data.length; i += 4) if (data[i]) rows.add(Math.floor(i / 4 / c.width));
    return { rows: rows.size, last: Math.max(...rows), height: c.height };
  });
  expect(drawn.rows).toBeGreaterThan(0);
  expect(drawn.rows).toBeLessThan(5);
  expect(drawn.last).toBeLessThan(drawn.height / 10);
  await page.mouse.move(screen.x + 200, screen.y + 200);
  await expect.poll(size).toEqual([0, "none"]);
  await page.close();
});

test("left for a while, the terminal's canvas goes, and is drawn again when it's shown", async ({ browser }) => {
  const page = await browser.newPage();
  await page.clock.install();
  await openDemo(page);
  await openNote(page, "Ideas");
  await runTerminal(page);
  const canvases = page.locator(".xterm-screen canvas:not([class])");
  await expect(canvases).toHaveCount(1);
  await openNote(page, "Ideas");
  await expect(page.locator(".shell-terminal")).toHaveCount(0);
  await page.clock.runFor(31_000);
  await page.clock.runFor(1000);
  // Nothing of it is left on the page.
  await expect(page.locator("body > canvas")).toHaveCount(0);
  await runTerminal(page);
  await expect(canvases).toHaveCount(1);
  expect(await canvases.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(100);
  await page.close();
});
