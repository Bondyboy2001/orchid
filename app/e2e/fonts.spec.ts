import { expect, test, type Page } from "@playwright/test";
import { DEFAULT_CODE_FONT, DEFAULT_TEXT_FONT, MAC, openDemo, openNote } from "./helpers";

/** The first family of a font variable's stack. */
const first = (page: Page, cssVar: string) =>
  page.evaluate((v) => getComputedStyle(document.documentElement).getPropertyValue(v).split(",")[0].replace(/"/g, "").trim(), cssVar);
const fileFont = (page: Page) => first(page, "--font-text");
const interfaceFont = (page: Page) => first(page, "--font-ui");
const codeFont = (page: Page) => first(page, "--font-mono");

async function openPicker(page: Page, which: "interface" | "text" | "code") {
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill(`change ${which} font`);
  await page.keyboard.press("Enter");
  // It loads as it opens: keys before it shows would go to the note.
  const picker = page.getByRole("dialog", { name: `Change ${which} font` });
  await expect(picker.getByRole("option", { selected: true })).toBeVisible();
  return picker;
}

/** From each platform's default, towards fonts that aren't it: the first two
 *  the arrow comes to. */
const [NEXT, nextFont, fontAfter] = MAC
  ? ["ArrowDown", "Atkinson Hyperlegible Next Variable", "CMU Serif"]
  : ["ArrowUp", "Anthropic Serif", "Anthropic Sans"];

test("Change text font previews each font as the arrows move; Enter keeps it, Escape puts it back", async ({ page }) => {
  await openDemo(page);
  await expect.poll(() => fileFont(page)).toBe(DEFAULT_TEXT_FONT);

  const picker = await openPicker(page, "text");
  await expect(picker.getByRole("option")).toHaveText(["System", "Avenir Next", "Atkinson Hyperlegible", "Computer Modern", "Source Serif", "Literata", "New York", "Charter", "Courier Prime", "iA Writer Quattro", "Anthropic Sans", "Anthropic Serif", "Inter", "JetBrains Mono"]);
  await page.keyboard.press(NEXT);
  await expect.poll(() => fileFont(page)).toBe(nextFont);
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect.poll(() => fileFont(page)).toBe(DEFAULT_TEXT_FONT);

  await openPicker(page, "text");
  await page.keyboard.press(NEXT);
  await page.keyboard.press(NEXT);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => fileFont(page)).toBe(fontAfter);
  await expect.poll(() => interfaceFont(page)).toBe(DEFAULT_TEXT_FONT);
  await page.reload();
  await expect.poll(() => fileFont(page)).toBe(fontAfter);
});

test("Change interface font sets the app's font and leaves notes alone", async ({ page }) => {
  await openDemo(page);
  const picker = await openPicker(page, "interface");
  await picker.getByRole("option", { name: "Atkinson Hyperlegible" }).click();
  await expect.poll(() => interfaceFont(page)).toBe("Atkinson Hyperlegible Next Variable");
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).fontFamily)).toMatch(/^"?Atkinson Hyperlegible Next Variable/);
  await expect.poll(() => fileFont(page)).toBe(DEFAULT_TEXT_FONT);
  await page.reload();
  await expect.poll(() => interfaceFont(page)).toBe("Atkinson Hyperlegible Next Variable");
});

test("Change code font offers monospaced fonts and sets code blocks' font", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Code.md", "Before\n\n```js\nlet a = 1\n```\n"));
  await openNote(page, "Code");
  await expect.poll(() => codeFont(page)).toBe(DEFAULT_CODE_FONT);
  const picker = await openPicker(page, "code");
  await expect(picker.getByRole("option")).toHaveText(["System", "JetBrains Mono", "Fira Code", "Source Code Pro", "IBM Plex Mono", "iA Writer Mono", "SF Mono", "Courier Prime", "Computer Modern Typewriter"]);
  await picker.getByRole("option", { name: "Fira Code" }).click();
  await expect(picker).toBeHidden();
  const block = page.locator(".cm-codeblock").first();
  await expect.poll(() => block.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/^"?Fira Code Variable/);
  await expect.poll(() => fileFont(page)).toBe(DEFAULT_TEXT_FONT);
  await page.reload();
  await expect.poll(() => codeFont(page)).toBe("Fira Code Variable");
});

/** Which of `faces` ("italic Name" or "Name") have loaded. A bundled font's
 *  stylesheet comes the first time it's shown, so arrow through `which`'s
 *  picker, then ask for each. */
async function expectLoaded(page: Page, which: "text" | "code", faces: string[]) {
  await openDemo(page);
  const picker = await openPicker(page, which);
  for (let i = await picker.getByRole("option").count(); i > 0; i--) await page.keyboard.press("ArrowDown");
  const loaded = () =>
    page.evaluate(async (faces) => {
      const out: string[] = [];
      for (const face of faces) {
        const style = face.startsWith("italic ") ? "italic " : "";
        if ((await document.fonts.load(`${style}16px "${face.slice(style.length)}"`, "Abc")).length > 0) out.push(face);
      }
      return out;
    }, faces);
  await expect.poll(loaded).toEqual(faces);
}

test("every bundled code font loads", async ({ page }) => {
  await expectLoaded(page, "code", ["JetBrains Mono Variable", "Fira Code Variable", "Source Code Pro Variable", "IBM Plex Mono", "iA Writer Mono", "Courier Prime"]);
});

test("every bundled font loads, upright and italic", async ({ page }) => {
  const families = ["Atkinson Hyperlegible Next Variable", "CMU Serif", "Source Serif 4 Variable", "Literata Variable", "Courier Prime", "iA Writer Quattro", "Inter Variable"];
  await expectLoaded(page, "text", families.flatMap((f) => [f, `italic ${f}`]));
});

test("Settings → Appearance picks each font from its list, and Escape closes only the list", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Appearance" }).click();
  const picker = (name: string) => settings.getByRole("button", { name: new RegExp(`^${name}:`) });
  await picker("Text font").click();
  await settings.getByRole("option", { name: "Literata" }).click();
  await expect(picker("Text font")).toHaveAccessibleName("Text font: Literata");

  await picker("Interface font").click();
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("listbox")).toBeHidden();
  await expect(settings).toBeVisible();
  await picker("Interface font").click();
  await settings.getByRole("option", { name: "iA Writer Quattro" }).click();
  await expect(picker("Interface font")).toHaveAccessibleName("Interface font: iA Writer Quattro");
  await expect.poll(() => fileFont(page)).toBe("Literata Variable");
  await expect.poll(() => interfaceFont(page)).toBe("iA Writer Quattro");
});

test("Change font size opens the font size slider, and the size applies as it moves", async ({ page }) => {
  await openDemo(page);
  const size = (v: string) => page.evaluate((name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim(), v);
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("change font size");
  await page.keyboard.press("Enter");
  const sizes = page.getByRole("dialog", { name: "Font size" });
  await expect(sizes.getByRole("slider")).toHaveCount(1);
  await expect(sizes.getByRole("slider", { name: "Font size" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  // Code follows the text, at the theme's ratio; the interface keeps its size.
  await expect.poll(() => size("--text-size")).toBe("18px");
  await expect.poll(() => size("--code-size")).toBe("16px");
  await expect.poll(() => size("--ui-scale")).toBe("1");
  await page.keyboard.press("Escape");
  await expect(sizes).toBeHidden();
  // No backdrop: the page stays undimmed, and a click outside closes it.
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("change font size");
  await page.keyboard.press("Enter");
  await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  await expect(sizes.getByRole("button")).toHaveCount(0);
  // Dragged by a name, it follows the pointer.
  const before = (await sizes.boundingBox())!;
  const handle = (await sizes.getByText("Font size", { exact: true }).boundingBox())!;
  await page.mouse.move(handle.x + 5, handle.y + 5);
  await page.mouse.down();
  await page.mouse.move(handle.x - 95, handle.y - 115, { steps: 4 });
  await page.mouse.up();
  const after = (await sizes.boundingBox())!;
  expect(Math.round(after.x - before.x)).toBe(-100);
  expect(Math.round(after.y - before.y)).toBe(-120);
  await expect(sizes).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(sizes).toBeHidden();
  await page.reload();
  await expect.poll(() => size("--code-size")).toBe("16px");
  await expect.poll(() => size("--text-size")).toBe("18px");
});
