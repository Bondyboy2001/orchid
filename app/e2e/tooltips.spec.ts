import { expect, test } from "@playwright/test";
import { openDemo, tree } from "./helpers";

test("icon buttons and truncated names show hover tooltips; untruncated files stay quiet", async ({ page }) => {
  await openDemo(page);
  const long = "A note whose name is far too long to fit across the whole of the sidebar however wide it is.md";
  await page.evaluate((p) => window.__orchidMock!.externalWrite(p, "Text"), long);
  const tip = page.getByRole("tooltip");

  const cut = tree(page).getByText(long.replace(/\.md$/, ""));
  await cut.hover();
  await expect(tip).toHaveText(long.replace(/\.md$/, ""));

  // Icon-only buttons show what they mean on hover.
  await page.getByRole("tab", { name: "Search" }).hover();
  await expect(tip).toHaveText("Search");

  await page.getByRole("button", { name: "New note", exact: true }).first().hover();
  await expect(tip).toHaveText("New note");

  // Untruncated file names don't repeat themselves in a tooltip.
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).hover();
  await page.waitForTimeout(550);
  await expect(tip).toHaveCount(0);

  await expect(page.locator("button[title]")).toHaveCount(0);
});
