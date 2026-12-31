import { expect, type Page, test } from "@playwright/test";
import { fileText, openDemo, openNote } from "./helpers";

const notebook = (...cells: string[]) => `---\nlanguage: python\n---\n\nSome prose.\n\n${cells.map((c) => `\`\`\`python\n${c}\n\`\`\`\n\n`).join("")}`;

async function openNotebook(page: Page, text: string) {
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Sel.notebook", t), text);
  await openNote(page, "Sel");
}

const selectedLines = (page: Page) => page.locator(".cm-line.cm-cell-selected");

test("⌘A selects the cell's code, then every cell, and ⇧↵ runs them", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "x = 2\nprint(x)", "print(3)"));
  await page.locator(".cm-content").getByText("print(1)").click();
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("print(1)");
  await expect(selectedLines(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+a");
  // Whole cells, and nothing between them.
  await expect(selectedLines(page)).toHaveCount(4);
  await expect(page.locator(".cm-line:not(.cm-codeblock).cm-cell-selected")).toHaveCount(0);
  await expect(page.locator(".cm-cursorLayer")).toBeHidden();
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".cell-output pre")).toHaveText(["1", "2", "3"]);
  await expect(selectedLines(page)).toHaveCount(0);
});

test("selected cells go with ⌘⌫, not ⌫ alone (one empty cell stays), Escape lets go, and the Undo button (not ⌘Z) brings them back", async ({ page }) => {
  const text = notebook("print(1)", "print(2)");
  await openNotebook(page, text);
  await page.locator(".cm-content").getByText("print(2)").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Escape");
  await expect(selectedLines(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(selectedLines(page)).toHaveCount(2);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Delete");
  await expect(selectedLines(page)).toHaveCount(2);
  expect(await fileText(page, "Sel.notebook")).toBe(text);
  await page.keyboard.press("ControlOrMeta+Backspace");
  await expect.poll(() => fileText(page, "Sel.notebook")).toBe("---\nlanguage: python\n---\n\nSome prose.\n\n```python\n\n```\n\n");
  const emptied = await fileText(page, "Sel.notebook");
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  await page.waitForTimeout(300);
  expect(await fileText(page, "Sel.notebook")).toBe(emptied);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => fileText(page, "Sel.notebook")).toBe(text);
  await page.getByRole("button", { name: "Redo" }).click();
  await expect.poll(() => fileText(page, "Sel.notebook")).toBe(emptied);
});

test("a selection across cells is drawn over their code and the lines between", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "print(2)", "print(3)"));
  await page.locator(".cm-content").getByText("print(1)").click();
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  // Three lines of code, and the blank line between each two cells.
  await expect(page.locator(".cm-code-selection")).toHaveCount(5);
  await expect(page.locator(".cm-selectionLayer").first()).toBeHidden();
  // Nor is it measured and drawn unseen (vite.ts selectionLayerPatches).
  await expect(page.locator(".cm-selectionLayer > *")).toHaveCount(0);
});

/** The point in the strip left of the line numbers on `code`'s line, or `dx` in from its left. */
async function strip(page: Page, code: string, dx = 3) {
  const box = (await page.locator(".cm-line.cm-codeblock", { hasText: code }).boundingBox())!;
  return { x: box.x + dx, y: box.y + box.height / 2 };
}

async function paste(page: Page, text: string) {
  await page.locator(".cm-content").evaluate((el, t) => {
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { files: [], items: [], types: ["text/plain"], getData: (type: string) => (type === "text/plain" ? t : "") } });
    el.dispatchEvent(e);
  }, text);
}

test("a click on a cell's line numbers or left of them selects it; on its code or right edge it doesn't", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "print(2)"));
  const box = (await page.locator(".cm-line.cm-codeblock", { hasText: "print(1)" }).boundingBox())!;
  // On its code, and on its right padding: the caret goes in, nothing is selected.
  await page.locator(".cm-content").getByText("print(1)").click();
  await expect(selectedLines(page)).toHaveCount(0);
  await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2);
  await expect(selectedLines(page)).toHaveCount(0);
  // On its number, the pointer an arrow: selected.
  await page.mouse.move(box.x + 22, box.y + box.height / 2);
  await expect(page.locator(".cm-editor.cm-over-cell-strip")).toHaveCount(1);
  await page.mouse.click(box.x + 22, box.y + box.height / 2);
  await expect(selectedLines(page)).toHaveText(["print(1)"]);
  await page.keyboard.press("Escape");
  const at = await strip(page, "print(2)");
  await page.mouse.click(at.x, at.y);
  await expect(selectedLines(page)).toHaveText(["print(2)"]);
});

test("a drag down the strip selects every cell it passes; ⌘-click adds or takes one away", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "print(2)", "print(3)", "print(4)"));
  const [a, c] = [await strip(page, "print(1)"), await strip(page, "print(3)")];
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(c.x, c.y, { steps: 6 });
  await page.mouse.up();
  await expect(selectedLines(page)).toHaveText(["print(1)", "print(2)", "print(3)"]);
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
  const b = await strip(page, "print(2)");
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.click(b.x, b.y);
  const d = await strip(page, "print(4)");
  await page.mouse.click(d.x, d.y);
  await page.keyboard.up("ControlOrMeta");
  await expect(selectedLines(page)).toHaveText(["print(1)", "print(3)", "print(4)"]);
});

test("copied cells paste back as cells: below the selected one, or where the caret is in the prose", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "print(2)", "print(3)"));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } }));
  const [a, b] = [await strip(page, "print(1)"), await strip(page, "print(2)")];
  await page.mouse.click(a.x, a.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(b.x, b.y);
  await page.keyboard.up("Shift");
  await page.keyboard.press("ControlOrMeta+c");
  const c = await strip(page, "print(3)");
  await page.mouse.click(c.x, c.y);
  await paste(page, "print(1)\n\nprint(2)");
  const cells = (...code: string[]) => code.map((x) => `\`\`\`python\n${x}\n\`\`\`\n\n`).join("");
  await expect.poll(() => fileText(page, "Sel.notebook")).toBe(`---\nlanguage: python\n---\n\nSome prose.\n\n${cells("print(1)", "print(2)", "print(3)", "print(1)", "print(2)")}`);
  // The pasted cells are selected in their place.
  await expect(selectedLines(page)).toHaveText(["print(1)", "print(2)"]);
  await page.locator(".cm-content").getByText("Some prose.").click();
  await page.keyboard.press("End");
  await paste(page, "print(1)\n\nprint(2)");
  await expect.poll(() => fileText(page, "Sel.notebook")).toBe(
    `---\nlanguage: python\n---\n\nSome prose.\n\n${cells("print(1)", "print(2)", "print(1)", "print(2)", "print(3)", "print(1)", "print(2)")}`,
  );
  // Text from elsewhere, with a cell selected, is one new cell.
  const first = await strip(page, "print(3)");
  await page.mouse.click(first.x, first.y);
  await paste(page, "x = 5");
  await expect.poll(() => fileText(page, "Sel.notebook")).toContain(`print(3)\n\`\`\`\n\n\`\`\`python\nx = 5\n\`\`\``);
});

test("a selected cell stays selected while ⌘S formats another", async ({ page }) => {
  await openNotebook(page, notebook("x=1", "print(2)"));
  await page.evaluate(() => (window.__orchidMock!.formatDelay = 150));
  await page.locator(".cm-content").getByText("x=1").click();
  await page.keyboard.press("End");
  await page.keyboard.type("+2");
  const at = await strip(page, "print(2)");
  await page.mouse.click(at.x, at.y);
  await expect(selectedLines(page)).toHaveText(["print(2)"]);
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.locator(".cm-content")).toContainText("x = 1 + 2");
  await expect(selectedLines(page)).toHaveText(["print(2)"]);
});

/** Edit → Select All, as macOS runs it: straight on the web view, with no key pressed there. */
const menuSelectAll = (page: Page) => page.evaluate(() => void document.execCommand("selectAll"));
const selectedText = (page: Page) => page.evaluate(() => getSelection()?.toString());

test("the menu's Select All, which takes ⌘A in the app, selects as the key does", async ({ page }) => {
  await openNotebook(page, notebook("print(1)", "x = 2\nprint(x)"));
  await page.locator(".cm-content").getByText("x = 2").click();
  await menuSelectAll(page);
  await expect.poll(() => selectedText(page)).toBe("x = 2\nprint(x)");
  await menuSelectAll(page);
  await expect(selectedLines(page)).toHaveCount(3);
});

for (const how of ["key", "menu"]) {
  test(`⌘A in a note's code block selects its code, then the whole note (${how})`, async ({ page }) => {
    const press = () => (how === "key" ? page.keyboard.press("ControlOrMeta+a") : menuSelectAll(page));
    await openDemo(page);
    const text = "Before.\n\n```python\nx = 1\nprint(x)\n```\n\n" + "More.\n\n".repeat(300) + "Last.\n";
    await page.evaluate((t) => window.__orchidMock!.createNote("All.md", t), text);
    await openNote(page, "All");
    await page.locator(".cm-content").getByText("print").click();
    await press();
    await expect.poll(() => selectedText(page)).toBe("x = 1\nprint(x)");
    // All of it, not only what's drawn.
    await press();
    await page.keyboard.press("Backspace");
    await expect.poll(() => fileText(page, "All.md")).toBe("");
  });
}
