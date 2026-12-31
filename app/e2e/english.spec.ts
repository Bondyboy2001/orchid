import { expect, test } from "@playwright/test";
import { openDemo, tree } from "./helpers";

test("a Lean file is read in English beside its text", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("sum.lean", "theorem one : 1 = 1"));
  await tree(page).getByRole("button", { name: "sum.lean", exact: true }).click();
  const button = page.getByRole("button", { name: "In English" });
  await button.click();
  const panel = page.getByRole("region", { name: "In English" });
  await expect(panel).toContainText("one");
  await expect(panel.locator("math").first()).toBeVisible();
  await expect(panel.locator("li li")).toHaveText("This holds by definition.");
  await expect(panel).toContainText("This holds by definition.");
  await expect(page.locator(".cm-content").first()).toBeVisible();

  // Saved with an error in it, Lean's own words take the text's place.
  await page.locator(".cm-content").first().press("ControlOrMeta+a");
  await page.keyboard.insertText("error");
  await expect(panel).toContainText("Line 1");
  await expect(panel).toContainText("unexpected token");

  // Closed and opened again, the file still has its English beside it.
  await page.keyboard.press("ControlOrMeta+w");
  await expect(panel).toHaveCount(0);
  await tree(page).getByRole("button", { name: "sum.lean", exact: true }).click();
  await expect(panel).toContainText("unexpected token");

  await button.click();
  await expect(panel).toHaveCount(0);
});

test("wide content inside Lean English callouts scrolls horizontally", async ({ page }) => {
  await openDemo(page);
  const wide = Array.from({ length: 16 }, (_, i) => `(k + ${i + 1})`).join(" \\cdot ");
  await page.evaluate((expr) => window.__orchidMock!.createNote("wide.lean", `theorem wide : ${expr} = 0`), wide);
  await tree(page).getByRole("button", { name: "wide.lean", exact: true }).click();
  await page.getByRole("button", { name: "In English" }).click();

  const panel = page.getByRole("region", { name: "In English" });
  const body = panel.locator(".callout > .callout-body").first();
  await expect(body.locator("math").first()).toBeVisible();
  const metrics = await body.evaluate((el) => {
    const before = el.scrollLeft;
    el.scrollLeft = 200;
    return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, before, after: el.scrollLeft };
  });
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
  expect(metrics.after).toBeGreaterThan(metrics.before);
});

test("with no Lean installed a file still completes, and In English says what it needs", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    mock.leanInEnglish = () => Promise.reject(new Error("“lean” isn't installed (looked in your shell's PATH)."));
    return mock.createNote("sum.lean", "theorem add_twice : 1 = 1 := by\n  rfl\n");
  });
  await tree(page).getByRole("button", { name: "sum.lean", exact: true }).click();
  await page.locator(".cm-content").first().press("ControlOrMeta+ArrowDown");
  await page.keyboard.type("example := add_t");
  await expect(page.locator(".cm-tooltip-autocomplete li")).toHaveText(["add_twice"]);
  await page.keyboard.press("Tab");
  await expect(page.locator(".cm-content").first()).toContainText("example := add_twice");
  await page.getByRole("button", { name: "In English" }).click();
  await expect(page.getByRole("region", { name: "In English" })).toHaveText("Reading a file in English needs Lean, which isn't installed.");
});
