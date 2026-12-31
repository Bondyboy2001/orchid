import { expect, type Page, test } from "@playwright/test";
import { fileAction, openDemo, openNote } from "./helpers";

// A live website is a native view, drawn over the page: whatever reaches
// under it is cut off. Here a plain box stands in for one.
async function website(page: Page, side: "left" | "right") {
  await page.evaluate((side) => {
    const panes = document.querySelector<HTMLElement>(".panes")!;
    const { left, right, top, bottom } = panes.getBoundingClientRect();
    const middle = side === "left" ? left + (right - left) * 0.6 : right - (right - left) * 0.6;
    const box = document.createElement("div");
    box.dataset.nativeView = "";
    Object.assign(box.style, { position: "fixed", zIndex: "9999", background: "navy", pointerEvents: "none", top: `${top + 60}px`, height: `${bottom - top - 60}px` });
    if (side === "left") {
      panes.style.paddingLeft = `${middle - left}px`;
      Object.assign(box.style, { left: `${left}px`, width: `${middle - left}px` });
    } else {
      panes.style.paddingRight = `${right - middle}px`;
      Object.assign(box.style, { left: `${middle}px`, width: `${right - middle}px` });
    }
    document.body.append(box);
  }, side);
}

/** How much of `selector` the website covers, and whether it's in the window. */
const covered = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const a = document.querySelector(selector)?.getBoundingClientRect();
    const b = document.querySelector("[data-native-view]")!.getBoundingClientRect();
    if (!a || !a.width || a.top < 0) return "not shown";
    if (a.left < 0 || a.right > innerWidth) return "outside the window";
    return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  }, selector);

test("a message shows clear of a website, beside it or above it", async ({ page }) => {
  await openDemo(page);
  await fileAction(page, "Open web viewer");
  const link = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await link.fill("example.com/demo");
  await link.press("Enter");
  const address = page.getByRole("toolbar", { name: "Web viewer" }).getByRole("textbox", { name: "Web address" });
  const box = await page.locator(".web-viewer .stage").boundingBox();
  await page.evaluate((b) => {
    const site = document.createElement("div");
    site.dataset.nativeView = "";
    Object.assign(site.style, { position: "fixed", zIndex: "9999", background: "navy", pointerEvents: "none", left: `${b.x}px`, top: `${b.y}px`, width: `${b.width}px`, height: `${b.height}px` });
    document.body.append(site);
  }, box!);
  /** The part of the message, in px², under the website. */
  const under = () =>
    page.evaluate(() => {
      const a = document.querySelector(".toast")?.getBoundingClientRect();
      const b = document.querySelector("[data-native-view]")!.getBoundingClientRect();
      if (!a) return "not shown";
      if (a.top < 0 || a.left < 0 || a.right > innerWidth || a.bottom > innerHeight) return "outside the window";
      return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    });
  await address.fill("http://");
  await address.press("Enter");
  await expect(page.locator(".toast")).toHaveText("Invalid URL");
  await expect.poll(under).toBe(0);
  // The website gives up its left half: the next message goes down beside it.
  await page.evaluate(() => {
    const site = document.querySelector<HTMLElement>("[data-native-view]")!;
    site.style.left = `${innerWidth / 2}px`;
    site.style.width = `${innerWidth / 2}px`;
  });
  await address.fill("http://");
  await address.press("Enter");
  await expect.poll(() => page.locator(".toast").evaluate((el) => innerHeight - el.getBoundingClientRect().bottom)).toBeLessThan(40);
  expect(await under()).toBe(0);
});

for (const side of ["left", "right"] as const) {
  test(`completions keep clear of a website on the ${side}`, async ({ page }) => {
    await openDemo(page);
    const long = "a_rather_long_name_that_goes_on_and_on_for_a_very_long_way_indeed";
    await page.evaluate((long) => window.__orchidMock!.createNote("Code.md", `\`\`\`python\n${long} = 1\nzz\n\`\`\`\n`), long);
    await openNote(page, "Code");
    await website(page, side);
    await page.locator(".cm-line", { hasText: /^zz$/ }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" = [1, 2, 3, 4, 5, a_r");
    await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText(long);
    await expect.poll(() => covered(page, ".cm-tooltip-autocomplete")).toBe(0);
  });

  test(`a figure's preview keeps clear of a website on the ${side}`, async ({ page }) => {
    await openDemo(page);
    const wide = '<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="300"><rect width="1100" height="300" fill="teal"/></svg>';
    await page.evaluate(({ wide }) => {
      const mock = window.__orchidMock!;
      mock.externalWrite("Ideas.md", "See Figure F.1.3.\n\n" + "Paragraph\n\n".repeat(80) + "![Diagram](diagram.svg)\n\n**Figure F.1.3:** " + "A long caption. ".repeat(12));
      mock.externalWrite("diagram.svg", wide);
    }, { wide });
    await openNote(page, "Ideas");
    await website(page, side);
    await page.keyboard.down("ControlOrMeta");
    await page.locator("[data-cross-reference='F1.3']").first().hover();
    await expect(page.locator(".cm-reference-preview img")).toBeVisible();
    await expect.poll(() => covered(page, ".cm-reference-preview")).toBe(0);
    await expect.poll(() => covered(page, ".cm-reference-preview img")).toBe(0);
  });
}
