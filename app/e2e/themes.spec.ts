import { expect, test, type Page } from "@playwright/test";
import { DEFAULT_TEXT_FONT, openDemo, openNote, tree } from "./helpers";

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
const textFont = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--font-text").split(",")[0].replace(/"/g, "").trim());

async function openPicker(page: Page) {
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("change theme");
  await page.keyboard.press("Enter");
  const picker = page.getByRole("dialog", { name: "Change theme" });
  await expect(picker.getByRole("option", { selected: true })).toBeVisible();
  return picker;
}

test("Change theme previews each theme as the arrows move; Enter keeps it, Escape puts it back", async ({ page }) => {
  await openDemo(page);
  await expect.poll(() => theme(page)).toBe("hues");

  const picker = await openPicker(page);
  await expect(picker.getByRole("option")).toHaveText(["File colours", "File colours dark", "Obsidian", "Neovim"]);
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => theme(page)).toBe("hues-dark");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect.poll(() => theme(page)).toBe("hues");

  await openPicker(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => theme(page)).toBe("obsidian");
  await page.reload();
  await expect.poll(() => theme(page)).toBe("obsidian");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
});

test("a saved theme that's since been removed opens as File colours, from the first paint", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("orchid:theme", "paper"));
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("html")).toHaveCSS("--bg", "#fff");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
});

test("each theme keeps its own font picks", async ({ page }) => {
  await openDemo(page);
  await openPicker(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => theme(page)).toBe("hues-dark");

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("change text font");
  await page.keyboard.press("Enter");
  const fonts = page.getByRole("dialog", { name: "Change text font" });
  await fonts.getByRole("option", { name: "Literata" }).click();
  await expect.poll(() => textFont(page)).toBe("Literata Variable");

  await openPicker(page);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect.poll(() => theme(page)).toBe("hues");
  await expect.poll(() => textFont(page)).toBe(DEFAULT_TEXT_FONT);

  await openPicker(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => textFont(page)).toBe("Literata Variable");
});

test("with Match system on, the theme follows macOS turning dark, from the first paint too", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Appearance" }).click();
  await settings.getByRole("switch", { name: "Match system" }).click();
  await expect(settings.getByText("Dark theme")).toBeVisible();
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  await expect.poll(theme).toBe("hues");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(theme).toBe("hues-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.route("**/assets/**", (route) => route.abort());
  await page.reload();
  expect(await theme()).toBe("hues");
});

test("every theme paints each pane's tab and header in its file's colour", async ({ page }) => {
  await openDemo(page);
  const file = tree(page).locator('.row[data-hue="note"]').first();
  await file.click();
  const pane = page.getByRole("region", { name: "Pane" }).first();
  const bg = (sel: string) => pane.locator(sel).first().evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const name of ["File colours", "File colours dark", "Obsidian", "Neovim"]) {
    const picker = await openPicker(page);
    await picker.getByRole("option", { name, exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(pane).toHaveAttribute("data-hue", "note");
    const header = await bg(".view-header");
    expect(await bg(".tab.active")).toBe(header);
    expect(header).not.toBe(await bg(".cm-editor"));
  }
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
});

test("a callout's title stays on its icon's line in a font with a wide > mark", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Tails.md", "x\n\n> [!warning] Watch the tails\n> body\n"));
  await openNote(page, "Tails");
  const title = page.locator(".cm-callout-title");
  const height = await title.evaluate((el: HTMLElement) => el.offsetHeight);
  // Every font's "> " is wider than its box at this spacing.
  await page.addStyleTag({ content: ".cm-quote-mark { letter-spacing: 4px; }" });
  expect(await title.evaluate((el: HTMLElement) => el.offsetHeight)).toBe(height);
});
