import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { activeTab, DOC_END, fileText, LINE_END, MAC, openDemo, tree } from "./helpers";

/** Add a file to the mock vault (as another app would) and open it from the tree. */
async function addAndOpen(page: Page, path: string, text: string, name = path) {
  await page.evaluate(([p, t]) => window.__orchidMock!.externalWrite(p, t), [path, text]);
  await tree(page).getByRole("button", { name, exact: true }).click();
}

test("source files open in a code editor with line numbers, and save", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "tool.py", "def f():\n    return 1\n");
  await expect(page.locator(".cm-lineNumbers")).toBeVisible();
  await expect(page.locator(".cm-content")).toContainText("def f():");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("# done");
  await expect.poll(() => fileText(page, "tool.py")).toContain("# done");
});

test("a damaged PDF says it couldn't be opened, under the PDF toolbar", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Paper.pdf", "%PDF-1.4");
  await expect(page.getByRole("toolbar", { name: "PDF" })).toBeVisible();
  await expect(page.locator(".pdf-view .notice")).toContainText("Couldn't open Paper.pdf:");
});

test("tables render as tables; links in them follow; clicking a cell edits it in place", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Table.md", "Intro\n\n| Part | Notes |\n|---|---|\n| 0 | [[Ideas\\|see ideas]] |\n| 1 | **bold** |\n", "Table");
  const table = page.locator(".cm-content table.cm-table");
  await expect(table.locator("th")).toHaveText(["Part", "Notes"]);
  await expect(table.locator("td strong")).toHaveText("bold");

  // The table stays a table; the clicked cell shows its Markdown while it's edited.
  await table.locator("td").filter({ hasText: "bold" }).click();
  await expect(table.locator("td.cm-cell-editing")).toHaveText("**bold**");
  await page.keyboard.press(LINE_END);
  await page.keyboard.type(" text");
  await expect.poll(() => fileText(page, "Table.md")).toContain("| 1 | **bold** text |");

  // Leaving the cell renders it again.
  await page.keyboard.press("Escape");
  await expect(table.locator("td.cm-cell-editing")).toHaveCount(0);
  await expect(table.locator("td strong")).toHaveText("bold");

  await table.locator(".cm-wikilink", { hasText: "see ideas" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Ideas");
});

test("a cell being edited shows its Markdown styled as the line being edited is, and keeps the caret as it's typed in", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Table.md", "Intro\n\n| Path | What |\n|---|---|\n| a | named `Company - Role` holding **Job advert** |\n", "Table");
  const table = page.locator(".cm-content table.cm-table");
  await table.locator("td").nth(1).click();
  const cell = table.locator("td.cm-cell-editing");
  await expect(cell).toHaveText("named `Company - Role` holding **Job advert**");
  // Markers stay in the source even while hidden.
  await expect(cell.locator(".cm-inline-code")).toHaveText("`Company - Role`");
  expect(await cell.locator(".cm-inline-code").evaluate((el) => getComputedStyle(el).fontFamily)).toContain("mono");
  expect(await cell.getByText("Job advert").evaluate((el) => getComputedStyle(el).fontWeight)).toBe("700");

  // Typing in the middle restyles as it goes and leaves the caret where it was.
  await cell.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.textContent!.indexOf("holding");
      if (at >= 0) return getSelection()!.collapse(walker.currentNode, at);
    }
    throw new Error("Missing insertion point");
  });
  await page.keyboard.type("`x` ");
  await expect(cell).toHaveText("named `Company - Role` `x` holding **Job advert**");
  await expect(cell.locator(".cm-inline-code")).toHaveText(["`Company - Role`", "`x`"]);
  await page.keyboard.type("y");
  await expect.poll(() => fileText(page, "Table.md")).toContain("| a | named `Company - Role` `x` yholding **Job advert** |");
  // At its end, → still leaves the cell (the table's last).
  await page.keyboard.press(LINE_END);
  await page.keyboard.press("ArrowRight");
  await expect(cell).toHaveCount(0);
});

test("in a table, Tab and Enter move between cells, a new row comes past the last, and undo works", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Grid.md", "Intro\n\n| Field | Detail |\n|---|---|\n| Email | a@b.com |\n\nEnd\n", "Grid");
  const table = page.locator(".cm-content table.cm-table");
  const editing = table.locator(".cm-cell-editing");
  await table.locator("th", { hasText: "Field" }).click();
  await expect(editing).toHaveText("Field");

  await page.keyboard.press("Tab");
  await expect(editing).toHaveText("Detail");
  await page.keyboard.press("Enter");
  await expect(editing).toHaveText("a@b.com");
  await page.keyboard.press("Shift+Tab");
  await expect(editing).toHaveText("Email");

  // Enter on the last row adds a row and edits it.
  await page.keyboard.press("Enter");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await page.keyboard.type("Phone");
  await page.keyboard.press("Tab");
  await page.keyboard.type("0123 | ext 4");
  await expect.poll(() => fileText(page, "Grid.md")).toContain("| Email | a@b.com |\n| Phone | 0123 \\| ext 4 |\n\nEnd");

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => fileText(page, "Grid.md")).not.toContain("ext 4");
  await expect(editing).toHaveCount(1);
});

test("a table with only its header gets its first row under the header's line", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Bare.md", "Intro\n\n| Field | Detail |\n|---|---|\n\nEnd\n", "Bare");
  const table = page.locator(".cm-content table.cm-table");
  await table.locator("th", { hasText: "Detail" }).click();
  await page.keyboard.press("Tab");
  await page.keyboard.type("Email");
  await expect.poll(() => fileText(page, "Bare.md")).toContain("| Field | Detail |\n|---|---|\n| Email |");
});

test("arrowing into a table edits its cells; arrowing out returns to the text", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Arrows.md", "Intro\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nEnd\n", "Arrows");
  const table = page.locator(".cm-content table.cm-table");
  const editing = table.locator(".cm-cell-editing");
  await expect(table).toBeVisible();
  await page.locator(".cm-line", { hasText: "Intro" }).click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(editing).toHaveText("A");
  await page.keyboard.press("ArrowDown");
  await expect(editing).toHaveText("1");
  await page.keyboard.press("ArrowDown");
  await expect(editing).toHaveCount(0);
  await page.keyboard.type("!");
  // Below a blank line, so the text doesn't join the table as a row.
  await expect.poll(() => fileText(page, "Arrows.md")).toContain("| 1 | 2 |\n\n!\nEnd");

  // And up from below into the last row.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(editing).toHaveText("1");
});

/** Where character `index` of `cell`'s rendered text is on screen. */
async function charPoint(cell: Locator, index: number) {
  return cell.evaluate((el, index) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let at = index;
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (at < n.length) {
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + 1);
        const box = range.getBoundingClientRect();
        return { x: box.left + 1, y: box.top + box.height / 2 };
      }
      at -= n.length;
    }
    throw new Error("no such character");
  }, index);
}

/** The edited cell's text with `|` where the caret is. */
const caretShown = (cell: Locator) =>
  cell.evaluate((el) => {
    const s = getSelection()!;
    const range = document.createRange();
    range.setStart(el, 0);
    range.setEnd(s.focusNode!, s.focusOffset);
    const at = range.toString().length;
    return `${el.textContent!.slice(0, at)}|${el.textContent!.slice(at)}`;
  });

test("clicking in a cell's text puts the caret there, bold, code and links included", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Click.md", "Intro\n\n| Plain | Formatted |\n|---|---|\n| hello world | some **bold** and `code` a\\|b [[Ideas\\|see]] end |\n", "Click");
  const table = page.locator(".cm-content table.cm-table");
  const plain = table.locator("td").nth(0);
  const formatted = table.locator("td").nth(1);
  const editing = table.locator(".cm-cell-editing");

  let at = await charPoint(plain, 6); // "hello |world"
  await page.mouse.click(at.x, at.y);
  expect(await caretShown(editing)).toBe("hello |world");
  await page.keyboard.press("Escape");

  // Rendered "some bold and code a|b see end": in "bold", in "code", after the escaped pipe.
  for (const [index, shown] of [
    [7, "some **bo|ld** and `code` a\\|b [[Ideas\\|see]] end"],
    [16, "some **bold** and `co|de` a\\|b [[Ideas\\|see]] end"],
    [21, "some **bold** and `code` a\\||b [[Ideas\\|see]] end"],
    [27, "some **bold** and `code` a\\|b [[Ideas\\|see]] |end"],
  ] as const) {
    at = await charPoint(formatted, index);
    await page.mouse.click(at.x, at.y);
    expect(await caretShown(editing)).toBe(shown);
    await page.keyboard.press("Escape");
  }
});

test("dragging across cells selects them; ⌘C copies them, ⌘X cuts them and Delete empties them", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Drag.md", "Intro\n\n| A | B | C |\n|---|---|---|\n| a1 | **b1** | c1 |\n| a2 | b2 | c2 |\n| a3 | b3 | c3 |\n", "Drag");
  // What the page puts on the clipboard.
  await page.evaluate(() => {
    const writeText = async (t: string) => void ((window as unknown as { copied?: string }).copied = t);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied);
  const table = page.locator(".cm-content table.cm-table");
  const cell = (row: number, col: number) => table.locator("tr").nth(row).locator("th, td").nth(col);
  const selected = table.locator(".cm-cell-selected");
  const drag = async (from: Locator, to: Locator) => {
    const [a, b] = [(await from.boundingBox())!, (await to.boundingBox())!];
    await page.mouse.move(a.x + 6, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
    await page.mouse.up();
  };

  // From b1 to c2: a block of four cells, none of them edited.
  await drag(cell(1, 1), cell(2, 2));
  await expect(selected).toHaveText(["b1", "c1", "b2", "c2"]);
  await expect(table.locator(".cm-cell-editing")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await copied()).toBe("**b1**\tc1\nb2\tc2");

  await page.keyboard.press("Delete");
  await expect.poll(() => fileText(page, "Drag.md")).toContain("| a1 |  |  |\n| a2 |  |  |\n| a3 | b3 | c3 |");
  await expect(selected).toHaveCount(4);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => fileText(page, "Drag.md")).toContain("| a1 | **b1** | c1 |\n| a2 | b2 | c2 |");

  // Upwards and leftwards works too; ⌘X copies, then empties.
  await drag(cell(3, 1), cell(2, 0));
  await expect(selected).toHaveText(["a2", "b2", "a3", "b3"]);
  await page.keyboard.press("ControlOrMeta+x");
  expect(await copied()).toBe("a2\tb2\na3\tb3");
  await expect.poll(() => fileText(page, "Drag.md")).toContain("|  |  | c2 |\n|  |  | c3 |");

  // A click edits one cell again, and the selection goes.
  await cell(1, 0).click();
  await expect(selected).toHaveCount(0);
  await expect(table.locator(".cm-cell-editing")).toHaveText("a1");

  // Dragging inside one cell selects some of its text.
  await page.keyboard.press("Escape");
  const [start, end] = [await charPoint(cell(3, 2), 0), await charPoint(cell(3, 2), 1)];
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x + 2, end.y, { steps: 3 });
  await page.mouse.up();
  await expect(selected).toHaveCount(0);
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("c");
});

test("a drag across cells doesn't open the first; from the cell being edited, past the table's edge, it picks up to that edge", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Edge.md", "Intro\n\n| A | B | C |\n|---|---|---|\n| **a1** | b1 | c1 |\n| a2 | b2 | c2 |\n\nAfter\n", "Edge");
  const table = page.locator(".cm-content table.cm-table");
  const cell = (row: number, col: number) => table.locator("tr").nth(row).locator("th, td").nth(col);
  const selected = table.locator(".cm-cell-selected");
  const editing = table.locator(".cm-cell-editing");
  const dragged = () => page.evaluate(() => String([...(CSS.highlights.get("cm-cell-drag") ?? [])][0] ?? ""));

  // Inside a1 the text dragged over shows, the cell not opened (no `**`).
  const [a, one] = [await charPoint(cell(1, 0), 0), await charPoint(cell(1, 0), 1)];
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(one.x, one.y, { steps: 3 });
  expect(await dragged()).toBe("a");
  await expect(editing).toHaveCount(0);
  // On into b2: a1 to b2 picked, and none of them opened on the way.
  const b2 = (await cell(2, 1).boundingBox())!;
  await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2, { steps: 4 });
  await expect(selected).toHaveText(["a1", "b1", "a2", "b2"]);
  expect(await dragged()).toBe("");
  await page.mouse.up();
  await expect(editing).toHaveCount(0);

  // From the cell being edited, out over the note below and to the right:
  // up to c2, no text selected, and the table keeps the keys.
  await cell(1, 1).click();
  await expect(editing).toHaveText("b1");
  const [b1, whole] = [(await cell(1, 1).boundingBox())!, (await table.boundingBox())!];
  await page.mouse.move(b1.x + 8, b1.y + b1.height / 2);
  await page.mouse.down();
  await page.mouse.move(whole.x + whole.width + 80, whole.y + whole.height + 60, { steps: 6 });
  await page.mouse.up();
  await expect(selected).toHaveText(["b1", "c1", "b2", "c2"]);
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("");
  expect(await page.evaluate(() => document.activeElement?.classList.contains("cm-table-wrap"))).toBe(true);

  // In one jump from a1 to past the corner: every row and column from a1.
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(whole.x + whole.width + 80, whole.y + whole.height + 60);
  await page.mouse.up();
  await expect(selected).toHaveText(["a1", "b1", "c1", "a2", "b2", "c2"]);
});

test("⌘A in a cell selects its text, then every cell, then the whole note", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "All.md", "Intro\n\n| A | B |\n|---|---|\n| one two | x |\n\nEnd\n", "All");
  const table = page.locator(".cm-content table.cm-table");
  await table.locator("td").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(table.locator(".cm-cell-editing")).toHaveText("one two");
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("one two");
  // Typing replaces it, as in any text field.
  await page.keyboard.type("three");
  await expect.poll(() => fileText(page, "All.md")).toContain("| three | x |");

  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(table.locator(".cm-cell-selected")).toHaveText(["A", "B", "three", "x"]);
  await page.keyboard.press("ControlOrMeta+a");
  await expect(table.locator(".cm-cell-selected")).toHaveCount(0);
  // The whole note is selected: typing replaces all of it.
  await page.keyboard.type("Z");
  await expect.poll(() => fileText(page, "All.md")).toBe("Z");
});

test("a note's properties show as chips, and never as their Markdown when the cursor moves onto them", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Course.md", '---\ntitle: "Statistical inference"\ntags:\n  - course\n---\n\nBody text\n', "Course");
  const content = page.locator(".cm-content");
  await content.getByText("Body text").click();
  await expect(content.locator(".chip")).toHaveText(["titleStatistical inference", "#course"]);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(content).not.toContainText("---");
  await expect(content).not.toContainText("tags:");
});

test("headings fold and unfold from the toggle beside them", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "Folds.md", "# One\n\nHidden body\n\n# Two\n\nStays\n", "Folds");
  const content = page.locator(".cm-content");
  await content.getByText("Stays").click();
  const one = page.locator(".cm-line", { hasText: "One" }).first();
  await one.hover();
  await one.locator(".cm-fold-toggle").click();
  await expect(content.getByText("Hidden body")).toHaveCount(0);
  await expect(content.getByText("Stays")).toBeVisible();
  await one.locator(".cm-fold-toggle").click();
  await expect(content.getByText("Hidden body")).toBeVisible();
});

test("the palette folds and unfolds every heading at once", async ({ page }) => {
  await openDemo(page);
  await addAndOpen(page, "AllFolds.md", "# One\n\nFirst body\n\n## Sub\n\nSub body\n\n# Two\n\nLast body\n", "AllFolds");
  const content = page.locator(".cm-content");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const run = async (title: string) => {
    await page.keyboard.press("ControlOrMeta+p");
    await palette.getByRole("textbox").fill(title);
    await expect(palette.getByRole("option").first()).toContainText(title);
    await page.keyboard.press("Enter");
  };
  await run("Fold all headings");
  for (const body of ["First body", "Sub body", "Last body"]) await expect(content.getByText(body)).toHaveCount(0);
  await expect(content.getByText("Two")).toBeVisible();
  await run("Unfold all headings");
  for (const body of ["First body", "Sub body", "Last body"]) await expect(content.getByText(body)).toBeVisible();

  await content.getByText("Last body").click();
  await page.keyboard.press("ControlOrMeta+Shift+BracketLeft");
  for (const body of ["First body", "Sub body", "Last body"]) await expect(content.getByText(body)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Shift+BracketRight");
  for (const body of ["First body", "Sub body", "Last body"]) await expect(content.getByText(body)).toBeVisible();
});

test("the fold toggle stays inside a narrow pane's edge", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 720 });
  await openDemo(page);
  await addAndOpen(page, "Narrow.md", "# One\n\nBody\n", "Narrow");
  const heading = page.locator(".cm-line", { hasText: "One" }).first();
  await heading.hover();
  const pane = (await page.getByRole("region", { name: "Pane" }).first().boundingBox())!;
  const toggle = (await heading.locator(".cm-fold-toggle").boundingBox())!;
  expect(toggle.x).toBeGreaterThan(pane.x + 8);
});

test("the sidebar resizes by dragging", async ({ page }) => {
  await openDemo(page);

  const sidebar = page.locator("aside.sidebar");
  const before = (await sidebar.boundingBox())!.width;
  const handle = (await page.getByRole("separator", { name: "Resize left sidebar" }).boundingBox())!;
  await page.mouse.move(handle.x + 3, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x + 103, handle.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width - before)).toBe(100);
});

test("the left sidebar narrows no further than its tabs fit, widening for a note's Outline; a PDF's Annotations take Linked from's place; its toggle comes after it, before Back", async ({ page }) => {
  await openDemo(page);
  // On a plain text file: no Outline tab, so the fewest tabs.
  await addAndOpen(page, "tool.txt", "x = 1\n");
  const sidebar = page.locator("aside.sidebar.left");
  await expect(sidebar.getByRole("tab", { name: "Linked from" })).toBeVisible();
  await expect(sidebar.getByRole("tab", { name: "Outline" })).toHaveCount(0);
  const right = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return b.x + b.width;
  };
  const left = async (l: Locator) => (await l.boundingBox())!.x;
  const toggle = page.getByRole("button", { name: "Collapse sidebar" });
  const back = page.getByRole("button", { name: "Back" }).first();
  // The last tab inside the sidebar; then the toggle; then Back.
  const inOrder = async () =>
    (await right(sidebar.getByRole("tab").last())) <= (await right(sidebar)) &&
    (await right(sidebar)) <= (await left(toggle)) &&
    (await right(toggle)) <= (await left(back));
  const handle = (await page.getByRole("separator", { name: "Resize left sidebar" }).boundingBox())!;
  await page.mouse.move(handle.x + 3, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x - 200, handle.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(inOrder).toBe(true);
  const narrowest = (await sidebar.boundingBox())!.width;

  // A note brings the Outline tab: the sidebar widens for it.
  await addAndOpen(page, "plain.md", "Plain", "plain");
  await expect(sidebar.getByRole("tab", { name: "Outline" })).toBeVisible();
  await expect.poll(inOrder).toBe(true);
  // On Linux both fit in the narrowest it ever goes: no traffic lights beside the tabs.
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeGreaterThan(MAC ? narrowest : narrowest - 1);
  const withOutline = Math.round((await sidebar.boundingBox())!.width);

  // A PDF's Annotations tab takes Linked from's place: as many tabs, no jump.
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b)), bytes);
  await tree(page).getByRole("button", { name: "three.pdf", exact: true }).click();
  await expect(sidebar.getByRole("tab", { name: "Annotations" })).toBeVisible();
  await expect(sidebar.getByRole("tab", { name: "Linked from" })).toHaveCount(0);
  await expect.poll(inOrder).toBe(true);
  expect(Math.round((await sidebar.boundingBox())!.width)).toBe(withOutline);

  // Back on the text file, back to the narrowest.
  await tree(page).getByRole("button", { name: "tool.txt", exact: true }).click();
  await expect(sidebar.getByRole("tab", { name: "Annotations" })).toHaveCount(0);
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(Math.round(narrowest));
});

test("the command palette keeps the selected command in view", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 420 });
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+p");
  const list = page.getByRole("listbox");
  for (let i = 0; i < 25; i++) await page.keyboard.press("ArrowDown");
  const selected = list.getByRole("option", { selected: true });
  await expect(selected).toBeInViewport();
  const box = (await selected.boundingBox())!;
  const listBox = (await list.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1);
});

test("⌘= zooms the whole window in and ⌘0 resets it, the text keeping its size", async ({ page }) => {
  await openDemo(page);
  const zoom = () => page.evaluate(() => window.__orchidMock!.zoom);
  const lights = () => page.evaluate(() => window.__orchidMock!.trafficLights.y);
  if (MAC) await expect.poll(lights).toBe(25);
  await page.keyboard.press("ControlOrMeta+=");
  await expect.poll(zoom).toBeCloseTo(1.1);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--text-size").trim())).toBe("16px");
  // The traffic lights move down to stay centred in the taller title strip.
  if (MAC) await expect.poll(lights).toBeCloseTo(25 + (40 * 1.1 - 40) / 2);
  await page.keyboard.press("ControlOrMeta+0");
  await expect.poll(zoom).toBe(1);
  if (MAC) await expect.poll(lights).toBe(25);
});

test("the zoom shows as a percentage: a toast on ⌘− and a Zoom row in Settings that steps it", async ({ page }) => {
  await openDemo(page);
  const zoom = () => page.evaluate(() => window.__orchidMock!.zoom);
  await page.keyboard.press("ControlOrMeta+-");
  await expect.poll(zoom).toBeCloseTo(0.9);
  await expect(page.getByText("Zoom 90%")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByRole("tab", { name: "Appearance" }).click();
  const row = page.getByRole("dialog", { name: "Settings" }).getByRole("group", { name: "Zoom", exact: true });
  await expect(row.locator("output")).toHaveText("90%");
  await row.getByRole("button", { name: "Zoom out" }).click();
  await expect(row.locator("output")).toHaveText("80%");
  await expect.poll(zoom).toBeCloseTo(0.8);
  await row.getByRole("button", { name: "Zoom in" }).click();
  await row.getByRole("button", { name: "Zoom in" }).click();
  await expect(row.locator("output")).toHaveText("100%");
});

test("New source file asks which language, then the file is named in place and opens", async ({ page }) => {
  await openDemo(page);
  // The tree's empty space: its menu is for the vault's top folder.
  const files = tree(page);
  const box = (await files.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 10, { button: "right" });
  await page.getByRole("menuitem", { name: "New source file" }).click();
  const picker = page.getByRole("dialog", { name: "New source file" });
  await expect(picker.getByRole("option").first()).toHaveText("Python");
  await page.keyboard.type("rust");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await picker.getByRole("option", { name: /Python/ }).click();
  await expect(picker).toBeHidden();
  // The name is up for editing, without its extension: typing names it, .py stays.
  const name = page.locator("input.rename");
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("untitled");
  await expect(page.locator(".row.renaming")).not.toContainText("py");
  await page.keyboard.type("main");
  await page.keyboard.press("Enter");
  await expect(files.getByRole("button", { name: "main.py", exact: true })).toBeVisible();
  await expect(activeTab(page)).toHaveText("main");
  await expect(page.locator(".cm-gutters").first()).toBeVisible(); // a source editor, with line numbers
});

test("New source file is in the command palette too", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("new source file");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "New source file" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New source file" })).toBeHidden();
});

test("inline source stays local to the caret in a table cell", async ({ page }) => {
  await openDemo(page);
  const source = "start `code` **bold** $x$ end";
  await addAndOpen(page, "Inline.md", `Intro\n\n| A | B |\n|---|---|\n| a | ${source} |\n`, "Inline");
  const cell = page.locator(".cm-table td").nth(1);
  await cell.locator(".cm-inline-code").click();
  await expect(cell.locator(".cm-cell-marker:visible")).toHaveCount(2);
  await expect(cell.locator(".cm-cell-formula .cm-math")).toBeVisible();
  await cell.locator(".cm-cell-formula").click();
  await expect(cell.locator(".cm-cell-marker:visible")).toHaveCount(0);
  await expect(cell.locator(".cm-cell-formula .cm-math")).toBeHidden();
  await page.keyboard.type("y");
  await expect.poll(() => fileText(page, "Inline.md")).toContain(source.replace("$x$", "$yx$"));
});

test("clicking prose keeps citation tags and neighbouring formatting hidden", async ({ page }) => {
  await openDemo(page);
  const body = "Before **large language models** including `code` and $x$ [WFD<sup>+</sup>23].";
  await addAndOpen(page, "Citations.md", `${body}\n\n# Bibliography\n\n[WFD+23] Paper\n`, "Citations");
  const line = page.locator(".cm-content .cm-line").filter({ hasText: "including" }).first();
  await line.click({ position: { x: 18, y: 10 } });
  await expect(line).toContainText("Before large language models including code");
  await expect(line.locator(".cm-citation")).toHaveText("[WFD+23]");
  await expect(line.locator(".cm-sup")).toHaveText("+");
  await line.locator(".cm-inline-code").click();
  await expect(line.locator(".cm-inline-code")).toHaveText("`code`");
  await expect(line.locator(".cm-math")).toBeVisible();
  await line.locator(".cm-math").click();
  await expect(line).toContainText("including code and $x$");
  await expect(line.locator(".cm-citation")).toHaveText("[WFD+23]");
});

test("a folder row's + makes a note in it", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    window.__orchidMock!.externalWrite("Counted/one.md", "");
  });
  const item = tree(page).locator(".item").filter({ has: page.getByRole("button", { name: "Counted", exact: true }) });
  const add = item.locator(".add");
  await expect(add).toBeHidden();
  await item.hover();
  await add.click();
  await expect(tree(page).getByRole("button", { name: "Untitled", exact: true })).toBeVisible();
  await expect.poll(() => fileText(page, "Counted/Untitled.md")).toBe("");
});
