import { expect, test } from "@playwright/test";
import { fileText, openDemo, openNote, runCommand, tree } from "./helpers";

const TABLE = "Intro.\n\n| Name | Stage |\n|---|---|\n| Cara | 3 |\n| abe | 10 |\n| Ben |  |\n| dan | 2 |\n\nEnd.\n";

test("a table sorts from its right-click menu on screen only; sorted, it's for reading until put back or arrowed into", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.createNote("Sort.md", t), TABLE);
  await openNote(page, "Sort");
  const column = (i: number) => page.locator(".cm-table tbody tr").evaluateAll((rows, i) => rows.map((r) => (r as HTMLTableRowElement).cells[i].textContent!.trim()), i);
  const sortBy = async (col: number, item: string) => {
    await page.locator(".cm-table tbody tr").first().locator("td").nth(col).click({ button: "right" });
    await page.getByRole("menuitem", { name: item }).click();
  };

  await sortBy(1, "Sort ascending");
  // Numbers in order, empty cells last.
  expect(await column(1)).toEqual(["2", "3", "10", ""]);
  await expect(page.locator(".cm-table th").nth(1).locator(".cm-sort-mark")).toBeVisible();
  await sortBy(0, "Sort descending");
  expect(await column(0)).toEqual(["dan", "Cara", "Ben", "abe"]);
  expect(await fileText(page, "Sort.md")).toBe(TABLE);

  // A click doesn't open a cell for typing while sorted.
  await page.locator(".cm-table tbody td").first().click();
  await expect(page.locator(".cm-cell-editing")).toHaveCount(0);

  await sortBy(0, "Original order");
  expect(await column(0)).toEqual(["Cara", "abe", "Ben", "dan"]);
  await expect(page.locator(".cm-sort-mark")).toHaveCount(0);

  // Arrowing into a sorted table puts it in the note's order to edit it.
  await sortBy(0, "Sort descending");
  await page.locator(".cm-line", { hasText: "Intro." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".cm-cell-editing")).toHaveText("Name");
  expect(await column(0)).toEqual(["Cara", "abe", "Ben", "dan"]);
});

test("Show only keeps the rows with a cell's text in its column, on screen only, with sorting", async ({ page }) => {
  await openDemo(page);
  const table = "| Company | Progress |\n|---|---|\n| Ada | CV ready |\n| Bo | applied |\n| Cy | CV ready |\n";
  await page.evaluate((t) => window.__orchidMock!.createNote("Jobs.md", t), table);
  await openNote(page, "Jobs");
  const shown = () => page.locator(".cm-table tbody tr:not([hidden])").evaluateAll((rows) => rows.map((r) => (r as HTMLTableRowElement).cells[0].textContent!.trim()));
  const menu = async (row: number, col: number, item: string | RegExp) => {
    await page.locator(".cm-table tbody tr:not([hidden])").nth(row).locator("td").nth(col).click({ button: "right" });
    await page.getByRole("menuitem", { name: item }).click();
  };
  await menu(0, 1, "Show only “CV ready”");
  expect(await shown()).toEqual(["Ada", "Cy"]);
  await expect(page.locator(".cm-table th").nth(1).locator(".cm-sort-mark")).toBeVisible();
  await menu(0, 0, "Sort descending");
  expect(await shown()).toEqual(["Cy", "Ada"]);
  expect(await fileText(page, "Jobs.md")).toBe(table);
  await menu(0, 0, "Show all rows");
  expect(await shown()).toEqual(["Cy", "Bo", "Ada"]);
});

test("columns are centred unless the table aligns them", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Aligned.md", "Intro.\n\n| A | B | C |\n|---|:--|--:|\n| 1 | 2 | 3 |\n"));
  await openNote(page, "Aligned");
  for (const row of ["th", "td"]) {
    const cells = page.locator(`.cm-table ${row}`);
    await expect(cells.nth(0)).toHaveCSS("text-align", "center");
    await expect(cells.nth(1)).toHaveCSS("text-align", "left");
    await expect(cells.nth(2)).toHaveCSS("text-align", "right");
  }
  await page.locator(".cm-table td").first().click({ button: "right" });
  await expect(page.locator(".menu-strip [aria-checked=true]")).toHaveCount(1);
  // Bare icons, with no fill round the row or the chosen one: here and in the view switch.
  for (const bare of [".menu-strip", ".menu-strip [aria-checked=true]", ".view-actions .segmented", ".view-actions .segmented [aria-pressed=true]"])
    await expect(page.locator(bare)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  // Nor under the pointer.
  await page.locator(".context-menu > button").first().hover();
  await expect(page.locator(".context-menu > button").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await page.locator(".cm-content").first().press("ControlOrMeta+f");
  await page.keyboard.type("Intro");
  await page.locator(".cm-find-expander").click();
  for (const bare of [".view-actions .icon-button", ".tab.active button:has([data-icon=x])", ".cm-find-text", ".row:not(.active)"]) {
    await page.locator(bare).first().hover();
    await expect(page.locator(bare).first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
});

test("a table whose header row is empty draws no blank strip above its rows", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Facts.md", "Intro.\n\n|  |  |\n|---|---|\n| **Stage** | 1st |\n| **When** | Monday |\n"));
  await openNote(page, "Facts");
  const head = page.locator(".cm-table thead");
  await expect(head).toHaveClass(/cm-head-empty/);
  expect(await head.evaluate((h) => h.getBoundingClientRect().height)).toBeLessThan(2);
  await expect(page.locator(".cm-table tbody tr")).toHaveCount(2);
});

test("⌘F finds in a CSV file past the rows on screen, ⌘G goes on, and Escape closes it", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i + 1},${i === 40 || i === 4200 ? "Quince" : "apple"}`);
    return window.__orchidMock!.createNote("fruit.csv", `id,name\n${rows.join("\n")}\n`);
  });
  await tree(page).getByRole("button", { name: "fruit.csv", exact: true }).click();
  await expect(page.getByRole("grid")).toBeVisible();
  await runCommand(page, "Find in file");
  const bar = page.getByRole("search");
  await bar.getByRole("textbox", { name: "Find in table" }).fill("quince");
  await expect(bar.getByRole("status")).toHaveText("1 of 2");
  const picked = page.locator("td[data-picked]");
  await expect(picked).toHaveText("Quince");
  await expect(picked).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(bar.getByRole("status")).toHaveText("2 of 2");
  await expect(picked).toHaveAttribute("data-row", "4200");
  await expect(picked).toBeInViewport();
  await bar.getByRole("button", { name: "Match case" }).click();
  await expect(bar.getByRole("status")).toHaveText("No matches");
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("grid")).toBeFocused();
});
