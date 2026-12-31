import { expect, test, type Page } from "@playwright/test";
import { THEMES } from "../src/lib/themes";
import { openDemo, openNote, tree } from "./helpers";

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);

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
  await expect.poll(() => theme(page)).toBe("obsidian");

  const picker = await openPicker(page);
  await expect(picker.getByRole("option")).toHaveText(THEMES.map((t) => t.name));
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => theme(page)).toBe("neovim");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect.poll(() => theme(page)).toBe("obsidian");

  await openPicker(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => theme(page)).toBe("neovim");
  await page.reload();
  await expect.poll(() => theme(page)).toBe("neovim");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
});

test("a saved theme that's since been removed opens as Obsidian, from the first paint", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("orchid:theme", "hues"));
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("html")).toHaveCSS("--bg", "#1e1e1e");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
});

test("every theme paints each pane's tab and header in its file's colour", async ({ page }) => {
  await openDemo(page);
  const file = tree(page).locator('.row[data-hue="note"]').first();
  await file.click();
  const pane = page.getByRole("region", { name: "Pane" }).first();
  const bg = (sel: string) => pane.locator(sel).first().evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const { name } of [...THEMES].reverse()) {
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

for (const { id: theme } of THEMES) test(`${theme}: bold and italic have a colour each, apart from the text's and the headings'`, async ({ page }) => {
  await page.addInitScript((id) => localStorage.setItem("orchid:theme", id), theme);
  await openDemo(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Emphasis.md", "first\n\n# Title\n\nplain **strong** and *slanted*\n"));
  await openNote(page, "Emphasis");
  const content = page.locator(".cm-content");
  const colour = (text: string) => content.getByText(text, { exact: true }).last().evaluate((el) => getComputedStyle(el).color);
  const text = await content.evaluate((el) => getComputedStyle(el).color);
  const colours = [text, await colour("Title"), await colour("strong"), await colour("slanted")];
  expect(new Set(colours).size, colours.join(" ")).toBe(4);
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

for (const { id: theme } of THEMES) {
  test(`${theme}: a chosen row's words match its fill, and no two folder colours look alike`, async ({ page }) => {
    await page.addInitScript((id) => localStorage.setItem("orchid:theme", id), theme);
    await openDemo(page);
    await page.keyboard.press("ControlOrMeta+p");
    const row = page.locator(".modal-list button.selected");
    await expect(row).toBeVisible();
    // Violet on violet, not the notes' blue on it: the words and the accent share a hue.
    const hues = await row.evaluate((el) => {
      const hue = (color: string) => {
        const probe = document.createElement("i");
        probe.style.color = `oklch(from ${color} l c h)`;
        el.append(probe);
        const h = Number(getComputedStyle(probe).color.match(/oklch\(\S+ \S+ ([\d.]+)/)?.[1]);
        probe.remove();
        return h;
      };
      return [hue(getComputedStyle(el).color), hue("var(--accent)")];
    });
    expect(Math.abs(hues[0]! - hues[1]!)).toBeLessThan(8);
    await page.keyboard.press("Escape");

    await page.getByRole("navigation", { name: "Files" }).getByRole("button", { name: "Projects", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: /Change icon/ }).click();
    await expect(page.locator(".swatch").first()).toBeVisible();
    const swatches = await page.locator(".swatch:not(.default)").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
    expect(swatches.length).toBeGreaterThan(5);
    expect(new Set(swatches).size).toBe(swatches.length);
  });
}
