import { expect, test } from "@playwright/test";
import { activeTab, DOC_END, fileText, openDemo, openNote, savedPlace, topLine } from "./helpers";

/** The note header's reading view button. */
const reading = (page: import("@playwright/test").Page) => page.locator(".view-header").getByRole("button", { name: "Reading view", exact: true });

test("the note header has a button for each view; the current one is pressed", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Thoughts\n\nSee [[Welcome]].\n"));
  await openNote(page, "Ideas");
  const header = page.locator(".view-header");
  const button = (name: string) => header.getByRole("button", { name, exact: true });
  const content = page.locator(".cm-content").first();
  await expect(header.locator(".view-actions button")).toHaveCount(3);
  await expect(button("Editing view")).toHaveAttribute("aria-pressed", "true");
  await button("Raw view").click();
  await expect(button("Raw view")).toHaveAttribute("aria-pressed", "true");
  await expect(button("Editing view")).toHaveAttribute("aria-pressed", "false");
  await expect(content).toContainText("# Thoughts");
  await button("Reading view").click();
  await expect(content).not.toContainText("[[");
  await button("Editing view").click();
  await expect(button("Editing view")).toHaveAttribute("aria-pressed", "true");
  await expect(button("Reading view")).toHaveAttribute("aria-pressed", "false");
});

test("the note header's Undo and Redo step through its edits, but not in reading view", async ({ page }) => {
  await openDemo(page);
  const text = "Some thoughts.\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const header = page.locator(".view-header");
  const undo = header.getByRole("button", { name: "Undo", exact: true });
  const redo = header.getByRole("button", { name: "Redo", exact: true });
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await page.locator(".cm-content").first().click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("More");
  await expect.poll(() => fileText(page, "Ideas.md")).toBe(`${text}More`);
  await reading(page).click();
  await expect(undo).toBeDisabled();
  await reading(page).click();
  await undo.click();
  await expect.poll(() => fileText(page, "Ideas.md")).toBe(text);
  await expect(undo).toBeDisabled();
  await redo.click();
  await expect.poll(() => fileText(page, "Ideas.md")).toBe(`${text}More`);
  // Another note has its own history; coming back keeps this one's.
  await openNote(page, "Welcome");
  await expect(undo).toBeDisabled();
  await openNote(page, "Ideas");
  await expect(undo).toBeEnabled();
});

test("the book button turns reading view on and off", async ({ page }) => {
  await openDemo(page);
  const text = "# Thoughts\n\nSome thoughts that link back to [[Welcome]].\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const content = page.locator(".cm-content").first();
  await expect(reading(page)).toHaveAttribute("aria-pressed", "false");

  // Raw view comes from its command (⇧⌘E).
  await page.keyboard.press("ControlOrMeta+Shift+E");
  await expect(content).toContainText("[[Welcome]]");
  await expect(content).toContainText("# Thoughts");

  // Reading: rendered everywhere, and typing changes nothing.
  await reading(page).click();
  await expect(reading(page)).toHaveAttribute("aria-pressed", "true");
  await expect(content).not.toContainText("[[");
  await expect(content).not.toContainText("# Thoughts");
  await content.click({ position: { x: 5, y: 5 } });
  await page.keyboard.type("typed");
  expect(await fileText(page, "Ideas.md")).toBe(text);

  // A ⌘-click on a link opens it in a new tab, in the same view.
  const link = content.locator(".cm-wikilink", { hasText: "Welcome" });
  await link.click();
  await expect(activeTab(page)).toContainText("Ideas");
  await link.click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Welcome");
  await expect(reading(page)).toHaveAttribute("aria-pressed", "true");

  // Off again: back to the editing view the tab had (raw, as the tab it
  // came from), as ⌘E does.
  await reading(page).click();
  await expect(reading(page)).toHaveAttribute("aria-pressed", "false");
  await expect(content).toContainText("[[");
  await page.keyboard.press("ControlOrMeta+e");
  await expect(reading(page)).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+e");
  await expect(reading(page)).toHaveAttribute("aria-pressed", "false");
});

test("split view (⌥⌘E) puts the editing view beside reading view, which follows the typing", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Thoughts\n\nSee [[Welcome]].\n"));
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+Alt+e");
  const sides = page.locator(".editor-host .side");
  await expect(sides).toHaveCount(2);
  const [left, right] = [sides.nth(0), sides.nth(1)];
  await expect(right.locator(".cm-editor.cm-reading")).toHaveCount(1);
  await expect(left.locator(".cm-editor.cm-reading")).toHaveCount(0);
  const [l, r] = [(await left.boundingBox())!, (await right.boundingBox())!];
  expect(r.x).toBeGreaterThanOrEqual(l.x + l.width - 1);
  expect(Math.abs(l.width - r.width)).toBeLessThan(2);
  // Typed on the left, shown rendered on the right.
  await left.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n**bold** words");
  await expect(right.locator(".cm-content")).toContainText("bold words");
  await expect(right.locator(".cm-content")).not.toContainText("**");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("**bold** words");
  // Raw view goes on the left; reading view alone ends the split.
  await page.keyboard.press("ControlOrMeta+Shift+E");
  await expect(left.locator(".cm-content")).toContainText("# Thoughts");
  await expect(right.locator(".cm-content")).not.toContainText("# Thoughts");
  await page.keyboard.press("ControlOrMeta+e");
  await expect(sides).toHaveCount(1);
  await expect(reading(page)).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+Alt+e");
  await expect(sides).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Alt+e");
  await expect(sides).toHaveCount(1);
});

test("in split view the reading side keeps to the place scrolled to on either side", async ({ page }) => {
  await openDemo(page);
  const sections = Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\n**Some** text for [[Welcome]] ${i + 1}.\n\n- a\n- b\n`);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Long.md", t), `# Long\n\n${sections.join("\n")}`);
  await openNote(page, "Long");
  await page.keyboard.press("ControlOrMeta+Alt+e");
  const sides = page.locator(".editor-host .side");
  await expect(sides).toHaveCount(2);
  const [left, right] = [sides.nth(0), sides.nth(1)];
  /** The section heading nearest the top of a side's scroller. */
  const topSection = (side: typeof left) =>
    side.evaluate((el) => {
      const top = el.querySelector(".cm-scroller")!.getBoundingClientRect().top;
      let best = "";
      let gap = Infinity;
      for (const line of el.querySelectorAll(".cm-line")) {
        const m = line.textContent!.match(/^(?:## )?Section (\d+)$/);
        const d = Math.abs(line.getBoundingClientRect().top - top);
        if (m && d < gap) [best, gap] = [m[1], d];
      }
      return best;
    });
  await left.locator(".cm-scroller").hover();
  await page.mouse.wheel(0, 1500);
  await expect.poll(() => topSection(left)).not.toBe("1");
  await expect.poll(async () => (await topSection(right)) === (await topSection(left))).toBe(true);
  // To the end: both reach the bottom.
  await left.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await expect
    .poll(() => right.locator(".cm-scroller").evaluate((s) => s.scrollHeight - s.clientHeight - s.scrollTop))
    .toBeLessThan(2);
  // Scrolled on the right, the left follows.
  await right.locator(".cm-scroller").hover();
  await page.mouse.wheel(0, -2500);
  await expect.poll(async () => (await topSection(left)) === (await topSection(right))).toBe(true);
});

test("a long note scrolls to its end without jumping back", async ({ page }) => {
  await openDemo(page);
  const sections = Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\n**Some** text for [[Welcome]] ${i + 1}.\n\n- a\n- b\n`);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Long.md", t), `# Long\n\n${sections.join("\n")}`);
  await openNote(page, "Long");
  const scroller = page.locator(".editor-host .cm-scroller");
  const tops: number[] = [];
  for (let i = 0; i < 40; i++) {
    await scroller.evaluate((s) => (s.scrollTop += 300));
    await page.waitForTimeout(30);
    tops.push(await scroller.evaluate((s) => s.scrollTop));
  }
  for (let i = 1; i < tops.length; i++) expect(tops[i], `step ${i}: ${tops.join(", ")}`).toBeGreaterThanOrEqual(tops[i - 1]);
  expect(await scroller.evaluate((s) => s.scrollHeight - s.clientHeight - s.scrollTop)).toBeLessThan(2);
});

test("HTML in a note renders; a <details> opens on its summary and its body is Markdown", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() =>
    window.__orchidMock!.createNote("Html.md", "Q\n\n<details><summary>Answer</summary>\n\nIt is **four**.\n\n</details>\n\n---\n\nEnd\n"),
  );
  await openNote(page, "Html");
  await page.locator(".cm-line", { hasText: "End" }).click();
  const details = page.locator(".cm-html details");
  await expect(details.locator("summary")).toHaveText("Answer");
  await expect(details.getByText("It is")).toBeHidden();
  await details.locator("summary").click();
  await expect(details.locator("strong")).toHaveText("four");
  // Its body shows once, as Markdown: never its source as well.
  await expect(details).not.toContainText("**four**");
  // The --- is a rule, its dashes hidden.
  await expect(page.locator(".cm-hr-rule")).toHaveCount(1);
  // A press on the body leaves it drawn; its <> button shows the HTML as written, to edit.
  await details.getByText("It is").click();
  await expect(page.locator(".cm-html")).toHaveCount(1);
  await page.locator(".cm-html").hover();
  await page.getByRole("button", { name: "Edit the HTML" }).click();
  await expect(page.locator(".cm-html")).toHaveCount(0);
  await expect(page.locator(".cm-line", { hasText: "<details><summary>Answer</summary>" })).toBeVisible();
});

test("HTML with blank lines in it is one block, styled by its own <style>, its maths typeset, SVG labels too", async ({ page }) => {
  await openDemo(page);
  const html = [
    '<div class="zeta">',
    '  <p>Zero $\\rho$ here</p>',
    '  <svg width="420" height="460" viewBox="0 0 420 460">',
    '    <line x1="50" y1="410" x2="410" y2="410" stroke="#ccc" />',
    "",
    '    <text x="200" y="430" text-anchor="middle" font-size="14" fill="#555">$\\sigma$</text>',
    "",
    '    <text x="245" y="255" font-size="12" fill="red">$\\rho = \\tfrac12 + i\\gamma$</text>',
    "  </svg>",
    "</div>",
    "",
    "<style>",
    ".zeta p, .cm-line { color: rgb(0, 128, 0); }",
    "</style>",
  ].join("\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Zeta.md", t), `# Zeta\n\n${html}\n\nEnd\n`);
  await openNote(page, "Zeta");
  await page.locator(".cm-line", { hasText: "End" }).click();
  const block = page.locator(".cm-html");
  await expect(block).toHaveCount(1);
  await expect(page.locator(".cm-line", { hasText: "<text" })).toHaveCount(0); // none of it shows as code
  await expect(block.locator("p")).toHaveCSS("color", "rgb(0, 128, 0)");
  await expect(block.locator("p math")).toHaveCount(1);
  await expect(page.locator(".cm-line", { hasText: "End" })).not.toHaveCSS("color", "rgb(0, 128, 0)"); // its CSS stays in it
  const labels = block.locator("svg foreignObject");
  await expect(labels).toHaveCount(2);
  await expect(labels.locator("math")).toHaveCount(2);
  await expect(labels.first()).toBeVisible();
  await expect(labels.nth(1).locator("math")).toHaveCSS("color", "rgb(255, 0, 0)"); // its fill
  // Centred on x = 200 as the text was; its baseline on y = 430.
  const placed = await labels.first().evaluate((o) => {
    const w = +o.getAttribute("width")!;
    return { centre: +o.getAttribute("x")! + (w - 1) / 2, top: +o.getAttribute("y")!, bottom: +o.getAttribute("y")! + +o.getAttribute("height")! };
  });
  expect(Math.abs(placed.centre - 200)).toBeLessThan(1);
  expect(placed.top).toBeLessThan(430);
  expect(placed.bottom).toBeGreaterThan(430);
});

test("a click on a drawn diagram or SVG never shows its source; only its <> button does", async ({ page }) => {
  await openDemo(page);
  const text = '# T\n\n```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```\n\nMiddle.\n\n<svg width="200" height="80">\n<rect width="200" height="80" fill="teal"/>\n</svg>\n\nEnd.\n';
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await editor.locator(".cm-line", { hasText: "End." }).click();
  for (const [drawn, shown, button] of [[".cm-diagram", ".diagram-box", "Edit the diagram's Markdown"], [".cm-html", "rect", "Edit the HTML"]]) {
    // Drawn once its library has loaded. A diagram drawn after waiting for
    // its code is then built again at its real size, so wait for the drawing
    // itself: the empty box first shown is gone a moment later.
    await expect(editor.locator(drawn).locator(shown)).toBeVisible();
    const box = (await editor.locator(drawn).boundingBox())!;
    for (const x of [box.x + 10, box.x + box.width / 2]) await page.mouse.click(x, box.y + box.height / 2);
    await expect(editor.locator(drawn)).toHaveCount(1);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    // The bare icon, never on a fill: at rest or under the pointer.
    const edit = editor.getByRole("button", { name: button });
    await expect(edit).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await edit.hover();
    await expect(edit).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await edit.click();
    await expect(editor.locator(drawn)).toHaveCount(0);
    await editor.locator(".cm-line", { hasText: "End." }).click();
    await expect(editor.locator(drawn)).toHaveCount(1);
  }
  // Arrow keys step over them both ways, and a click just above one leaves it drawn.
  const caretLine = () => page.evaluate(() => {
    const node = getSelection()!.focusNode!;
    return (node instanceof Element ? node : node.parentElement)!.closest(".cm-line")?.textContent ?? "";
  });
  await editor.locator(".cm-line").first().click();
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowDown");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
  await expect(editor.locator(".cm-diagram")).toHaveCount(1);
  await expect(editor.locator(".cm-html")).toHaveCount(1);
  expect(await caretLine()).not.toContain("```");
  await expect(editor.locator(".cm-diagram")).toBeVisible();
  const diagram = (await editor.locator(".cm-diagram").boundingBox())!;
  await page.mouse.click(diagram.x + 10, diagram.y + 2);
  await expect(editor.locator(".cm-diagram")).toHaveCount(1);
});

test("an HTML block that draws little or nothing still holds its <> button, clear of what it draws", async ({ page }) => {
  await openDemo(page);
  const text = '# T\n\n<div id="top"></div>\n\nMiddle.\n\n<p align="right">Right</p>\n\nEnd.\n';
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await editor.locator(".cm-line", { hasText: "End." }).click();
  const blocks = editor.locator(".cm-html");
  await expect(blocks).toHaveCount(2);
  for (const block of [blocks.nth(0), blocks.nth(1)]) {
    await block.hover();
    const box = (await block.boundingBox())!;
    const button = (await block.getByRole("button", { name: "Edit the HTML" }).boundingBox())!;
    expect(button.y + button.height).toBeLessThanOrEqual(box.y + box.height);
  }
  const right = (await blocks.nth(1).getByText("Right").boundingBox())!;
  const button = (await blocks.nth(1).getByRole("button", { name: "Edit the HTML" }).boundingBox())!;
  expect(right.x + right.width).toBeLessThanOrEqual(button.x);
  await blocks.nth(0).hover();
  await blocks.nth(0).getByRole("button", { name: "Edit the HTML" }).click();
  await expect(editor.locator(".cm-line", { hasText: '<div id="top"></div>' })).toBeVisible();
});

test("a note opens where it was left: the same lines on screen, the cursor where it was", async ({ page }) => {
  await openDemo(page);
  const text = Array.from({ length: 200 }, (_, i) => `Line ${i + 1} of a long note`).join("\n\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Long.md", t), text);
  await openNote(page, "Long");
  const scroller = page.locator(".cm-scroller").first();
  await page.locator(".cm-line", { hasText: "Line 1 of" }).click();
  await scroller.evaluate((el) => (el.scrollTop = 5000));
  await page.waitForTimeout(100);
  // The cursor on a line now on screen.
  const target = page.locator(".cm-line", { hasText: /^Line 9\d of/ }).first();
  const label = (await target.textContent())!;
  await target.click();
  const before = (await topLine(page))?.text;
  expect(before).toMatch(/^Line \d+ of/);
  const at = text.indexOf(label);
  await expect.poll(async () => {
    const { head = -1 } = (await savedPlace(page, "text-places", "Long.md")) ?? {};
    return head >= at && head <= at + label.length;
  }).toBe(true);

  // Relaunched (the test vault lives in memory, so the note is made again):
  // nothing of this session is left but what was kept.
  await page.reload();
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.createNote("Long.md", t), text);
  await openNote(page, "Long");
  await expect.poll(async () => (await topLine(page))?.text).toBe(before);
  await page.keyboard.type("!");
  await expect(page.locator(".cm-line", { hasText: label.replace(/ of a long note$/, "") }).first()).toContainText("!");
});

test("a note opens folded as it was left", async ({ page }) => {
  const text = "# One\n\nHidden body\n\n# Two\n\nShown body\n\n> [!note]- Shut\n> Opened callout\n";
  const open = async () => {
    await openDemo(page);
    await page.evaluate((t) => window.__orchidMock!.createNote("Folded.md", t), text);
    await openNote(page, "Folded");
  };
  await open();
  const content = page.locator(".cm-content");
  await expect(content.getByText("Opened callout")).toHaveCount(0);
  const one = page.locator(".cm-line", { hasText: "One" }).first();
  await one.hover();
  await one.locator(".cm-fold-toggle").click();
  await page.locator(".cm-line", { hasText: "Shut" }).locator(".cm-callout-toggle").click();
  await expect(content.getByText("Hidden body")).toHaveCount(0);
  await expect(content.getByText("Opened callout")).toBeVisible();
  await expect.poll(async () => (await savedPlace(page, "text-places", "Folded.md"))?.folds).toEqual([1]);

  await page.reload();
  await open();
  await expect(content.getByText("Shown body")).toBeVisible();
  await expect(content.getByText("Hidden body")).toHaveCount(0);
  await expect(content.getByText("Opened callout")).toBeVisible();
});

test("a long table's header row stays at the top while its rows scroll past, in both views", async ({ page }) => {
  await openDemo(page);
  const rows = Array.from({ length: 60 }, (_, i) => `| 2026-09-${String((i % 28) + 1).padStart(2, "0")} | Company ${i} | Role ${i} |`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Tracker.md", t), `Intro\n\n| Date | Company | Role |\n| --- | --- | --- |\n${rows}\n\n${"After the table.\n\n".repeat(60)}`);
  await openNote(page, "Tracker");
  // Reading view is an editor of its own; the hidden one stays.
  const scroller = page.locator(".cm-scroller:visible").first();
  const top = async () => (await scroller.boundingBox())!.y;
  // The first header cell on screen; not drawn (scrolled far away), above.
  const headTop = () =>
    page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".cm-table th")].find((th) => th.checkVisibility())?.getBoundingClientRect().top ?? -Infinity);
  for (const view of ["editing", "reading"]) {
    // Scrolled to the top again until it stays there: reading view first
    // takes the editing view's place, a moment after it opens.
    await expect.poll(async () => (await scroller.evaluate((s) => (s.scrollTop = 0)), headTop())).toBeGreaterThan(await top());
    // Rows scrolled under the top: the header row sits at the top.
    await scroller.evaluate((s) => (s.scrollTop = 700));
    await expect.poll(async () => Math.abs((await headTop()) - (await top()))).toBeLessThan(2);
    await expect(page.locator(".cm-table td", { hasText: /^Company 0$/ })).not.toBeInViewport();
    // Past the table, it leaves with the table.
    await scroller.evaluate((s) => (s.scrollTop = s.scrollHeight));
    await expect.poll(async () => (await headTop()) < (await top())).toBe(true);
    if (view === "editing") await page.keyboard.press("ControlOrMeta+e");
  }
});

test("a cell edited under the held header row stops below it; files changing keep it held; a note's own HTML table isn't held", async ({ page }) => {
  await openDemo(page);
  const rows = Array.from({ length: 60 }, (_, i) => `| 2026-09-${String((i % 28) + 1).padStart(2, "0")} | Company ${i} | Role ${i} |`).join("\n");
  const html = `<table><thead><tr><th>Raw</th></tr></thead><tbody>${"<tr><td>raw row</td></tr>".repeat(80)}</tbody></table>`;
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Tracker.md", t), `Intro\n\n| Date | Company | Role |\n| --- | --- | --- |\n${rows}\n\n${html}\n\nEnd`);
  await openNote(page, "Tracker");
  const scroller = page.locator(".cm-scroller:visible").first();
  // Its cells are moved, not the row group.
  const headBottom = () => page.evaluate(() => document.querySelector<HTMLElement>(".cm-table thead.cm-stuck th")?.getBoundingClientRect().bottom ?? NaN);
  // Plain text until the table code has loaded: a scroll before then lands elsewhere.
  await expect(page.locator(".cm-table thead").first()).toBeVisible();
  await scroller.evaluate((s) => (s.scrollTop = 700));
  await expect.poll(headBottom).toBeGreaterThan(0);
  // The first row wholly below the held header row; ↑ edits the one under it.
  const below = await page.evaluate((bottom) => [...document.querySelectorAll<HTMLElement>(".cm-table td:nth-child(2)")].find((td) => td.getBoundingClientRect().top >= bottom)!.textContent, await headBottom());
  await page.locator(".cm-table td", { hasText: new RegExp(`^${below}$`) }).click();
  await page.keyboard.press("ArrowUp");
  const edited = page.locator(".cm-table td.cm-cell-editing");
  await expect(edited).toHaveCount(1);
  await expect.poll(async () => (await edited.boundingBox())!.y - (await headBottom())).toBeGreaterThanOrEqual(-1);
  await page.keyboard.press("Escape");
  // A file added (links restyle) leaves the header held.
  await page.evaluate(() => window.__orchidMock!.externalWrite("Elsewhere.md", "x"));
  await expect(page.locator(".cm-table thead.cm-stuck th").first()).toHaveCSS("transform", /matrix/);
  // The note's own HTML table scrolls as it is.
  await page.locator("th", { hasText: /^Raw$/ }).first().evaluate((th) => th.closest(".cm-scroller")!.scrollTop += th.getBoundingClientRect().top - 50 + 600);
  await expect.poll(() => page.locator("th", { hasText: /^Raw$/ }).first().evaluate((th) => th.style.transform)).toBe("");
});

test("a note opens with its title heading rendered, the caret in its text; typing goes into the title", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Titled.md", "# Tracker\n\nBody.\n"));
  await openNote(page, "Titled");
  await expect(page.locator(".cm-line").first()).toHaveText("Tracker");
  await page.keyboard.type("My ");
  await expect.poll(() => fileText(page, "Titled.md")).toBe("# My Tracker\n\nBody.\n");
});
