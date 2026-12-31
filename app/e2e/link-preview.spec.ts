import { expect, test } from "@playwright/test";
import { activeTab, openDemo, openNote } from "./helpers";

test("⌘-hovering a wikilink shows a floating preview card and clicking its header opens the note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");

  // Welcome.md links to [[Projects/Orchid Plan|the plan]] on a non-active line.
  const link = page.locator(".cm-wikilink", { hasText: "the plan" }).first();
  await expect(link).toBeVisible();

  // Plain hover without ⌘ does not open the preview.
  await link.hover();
  await page.waitForTimeout(400);
  const preview = page.getByRole("dialog", { name: "Link preview: Orchid Plan" });
  await expect(preview).toBeHidden();

  // Holding ⌘ while hovering opens the preview.
  await page.keyboard.down("ControlOrMeta");
  await link.hover();
  await expect(preview).toBeVisible({ timeout: 3000 });
  await page.keyboard.up("ControlOrMeta");
  await expect(preview).toContainText("Orchid Plan");
  await expect(preview).toContainText("native-feeling");

  // Moving away after releasing ⌘ keeps the preview open until dismissed.
  await page.mouse.move(10, 10);
  await page.waitForTimeout(350);
  await expect(preview).toBeVisible();

  // Clicking the preview header navigates to the linked note and closes the preview.
  await preview.locator("button.head").click();
  await expect(preview).toBeHidden();
  await expect(activeTab(page)).toContainText("Orchid Plan");
});

test("Close button and Escape dismiss an open link preview", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");

  const link = page.locator(".cm-wikilink", { hasText: "the plan" }).first();
  await page.keyboard.down("ControlOrMeta");
  await link.hover();

  const preview = page.getByRole("dialog", { name: "Link preview: Orchid Plan" });
  await expect(preview).toBeVisible({ timeout: 3000 });
  await page.keyboard.up("ControlOrMeta");

  // Top-right × button closes the preview.
  await preview.getByRole("button", { name: "Close preview" }).click();
  await expect(preview).toBeHidden();

  // Reopen and close with Escape.
  await page.keyboard.down("ControlOrMeta");
  await link.hover();
  await expect(preview).toBeVisible({ timeout: 3000 });
  await page.keyboard.up("ControlOrMeta");

  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
});

test("dragging a link preview's sides and corners resizes it, and the next one keeps the size", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const link = page.locator(".cm-wikilink", { hasText: "the plan" }).first();
  const preview = page.getByRole("dialog", { name: "Link preview: Orchid Plan" });
  const open = async () => {
    await page.mouse.move(10, 10);
    await page.keyboard.down("ControlOrMeta");
    await link.hover();
    await expect(preview).toBeVisible({ timeout: 3000 });
    await page.keyboard.up("ControlOrMeta");
  };
  const box = async () => (await preview.boundingBox())!;
  const drag = async (x: number, y: number, dx: number, dy: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  };

  await open();
  const a = await box();
  await drag(a.x + a.width - 2, a.y + a.height / 2, -120, 0);
  const b = await box();
  expect(Math.abs(b.width - (a.width - 120))).toBeLessThan(2);
  expect(Math.abs(b.x - a.x)).toBeLessThan(2);

  await drag(b.x + 3, b.y + 3, -40, -20);
  const c = await box();
  expect(Math.abs(c.width - (b.width + 40))).toBeLessThan(2);
  expect(Math.abs(c.x + c.width - (b.x + b.width))).toBeLessThan(2);
  expect(Math.abs(c.y + c.height - (b.y + b.height))).toBeLessThan(2);

  await page.keyboard.press("Escape");
  await open();
  const d = await box();
  expect(Math.abs(d.width - c.width)).toBeLessThan(2);
  expect(Math.abs(d.height - c.height)).toBeLessThan(2);
});

test("⌘-hovering a picture pops it up", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Pic.md", "intro\n\n![[shot.svg]]\n"));
  await page.evaluate(() => window.__orchidMock!.createNote("shot.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>'));
  await openNote(page, "Pic");
  const picture = page.locator(".cm-content img.cm-embed-img");
  const preview = page.getByRole("dialog", { name: "Link preview: shot.svg" });
  await picture.hover();
  await page.waitForTimeout(400);
  await expect(preview).toBeHidden();
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.move(10, 10);
  await picture.hover();
  await expect(preview).toBeVisible({ timeout: 3000 });
  await expect(preview.locator("img.preview-img")).toBeVisible();
  // It has no close button: letting go of ⌘ closes it.
  await page.keyboard.up("ControlOrMeta");
  await expect(preview).toBeHidden();
});

test("⌘-hovering book references previews offscreen figures and equations without moving the reader", async ({ page }) => {
  await openDemo(page);
  const doc = "See Figure [F1.2](#), Figure F.1.3, Figure F.2.1, Figure F.8.3 and (E.2.3).\n\n" + "Paragraph\n\n".repeat(80) +
    "![Curve](curve.svg)\n\n**Figure F.1.2:** Plot of $x^2$\n\nMore text\n\n![Diagram](diagram.svg)\n\n**Figure F.1.3**\n\n**Figure F.2.1:**\nSecond panel\n\n![[panel.svg]]\n\n" +
    "**Figure F.8.3:** Counts\n\n| Tokens | Characters |\n| --- | --- |\n| 5 | 19 |\n\n" +
    "$$\nx^2 = 4 \\quad (\\text{E.2.3})\n$$";
  await page.evaluate(t => {
    const mock = window.__orchidMock!;
    mock.externalWrite("Ideas.md", t);
    mock.externalWrite("curve.svg", "<svg/>");
    mock.externalWrite("diagram.svg", "<svg/>");
    mock.externalWrite("panel.svg", "<svg/>");
  }, doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const preview = page.locator(".cm-reference-preview");
  const scroller = page.locator(".cm-editor .cm-scroller").first();
  const top = await scroller.evaluate(el => el.scrollTop);
  await editor.locator("[data-cross-reference='F1.2']").first().hover();
  await page.waitForTimeout(400);
  await expect(preview).toBeHidden();
  await page.keyboard.down("ControlOrMeta");
  await expect(preview.locator("img")).toHaveAttribute("data-target", "curve.svg");
  // Written as a link (`[F1.2](#)`), but with no link card as well.
  await expect(page.getByRole("dialog", { name: /^Link preview/ })).toBeHidden();
  await expect(preview.locator("img")).toBeVisible();
  await expect(preview.locator(".cm-reference-caption math")).toBeVisible();
  await editor.locator("[data-cross-reference='F1.3']").first().hover();
  const img = preview.locator("img");
  await expect(img).toHaveAttribute("data-target", "diagram.svg");
  await expect(img).toBeVisible();
  await expect(preview.locator(".cm-reference-label")).toBeHidden();
  const layout = await preview.evaluate(el => {
    const tip = el.parentElement!;
    const tipStyle = getComputedStyle(tip);
    const previewStyle = getComputedStyle(el);
    const imgStyle = getComputedStyle(el.querySelector("img")!);
    const rect = el.getBoundingClientRect();
    return {
      position: tipStyle.position,
      border: tipStyle.borderTopWidth,
      bg: tipStyle.backgroundColor,
      padding: previewStyle.padding,
      maxWidth: parseFloat(imgStyle.maxWidth),
      maxHeight: parseFloat(imgStyle.maxHeight),
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  expect(layout.position).toBe("fixed");
  expect(layout.border).toBe("0px");
  expect(layout.bg).toBe("rgba(0, 0, 0, 0)");
  expect(layout.padding).toBe("0px");
  expect(layout.maxWidth).toBeGreaterThan(700);
  expect(layout.maxHeight).toBeGreaterThan(layout.vh * 0.85);
  expect(Math.abs(layout.cx - layout.vw / 2)).toBeLessThan(2);
  expect(Math.abs(layout.cy - layout.vh / 2)).toBeLessThan(2);
  await editor.locator("[data-cross-reference='F2.1']").first().hover();
  await expect(preview.locator("img")).toHaveAttribute("data-target", "panel.svg");
  await expect(preview).toContainText("Second panel");
  await editor.locator("[data-cross-reference='F8.3']").first().hover();
  await expect(preview.locator("table tr")).toHaveCount(2);
  await expect(preview.locator("table")).toContainText("Characters");
  await page.mouse.move(10, 10);
  await expect(preview).toBeHidden();
  const ref = editor.locator("[data-cross-reference='E2.3']");
  await ref.hover();
  await expect(preview.locator(".cm-reference-formula math")).toBeVisible();
  await expect(preview).toContainText("Equation E.2.3");
  expect(await scroller.evaluate(el => el.scrollTop)).toBe(top);
  await page.keyboard.up("ControlOrMeta");
  await expect(preview).toBeHidden();
  await ref.click({ modifiers: ["ControlOrMeta"] });
  await expect(preview).toBeHidden();
  await expect(editor.locator(".cm-equation-return")).toBeInViewport();
});

test("an \\eqref previews its equation and ⌘-click goes to it, while a plain click edits its TeX", async ({ page }) => {
  await openDemo(page);
  const doc = "See $\\eqref{first}$–$\\eqref{far}$ and $\\eqref{gone}$.\n\n$$\na = b \\tag{1}\\label{first}\n$$\n\n" +
    "Paragraph\n\n".repeat(80) + "$$\nx^2 = 4 \\tag{2}\\label{far}\n$$\n";
  await page.evaluate(t => window.__orchidMock!.externalWrite("Ideas.md", t), doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const ref = editor.locator("[data-cross-reference='L:far']");
  await expect(ref.locator("math")).toBeVisible();
  await expect(editor.locator("[data-cross-reference='L:gone']")).toHaveCount(0);

  await page.keyboard.down("ControlOrMeta");
  await ref.hover();
  await expect(page.locator(".cm-reference-preview .cm-reference-formula math")).toContainText("4");
  await page.keyboard.up("ControlOrMeta");
  await page.mouse.move(10, 10);
  await expect(page.locator(".cm-reference-preview")).toBeHidden();

  const equation = editor.locator(".cm-math-block").filter({ hasText: "4" });
  await expect(equation).toHaveCount(0);
  await ref.click({ modifiers: ["ControlOrMeta"] });
  await expect(equation).toBeInViewport();
  await equation.locator(".cm-math").click({ modifiers: ["ControlOrMeta"] });
  await expect(ref).toBeInViewport();
  await expect(editor).not.toContainText("\\eqref{far}");

  await ref.click();
  await expect(editor).toContainText("\\eqref{far}");
});
