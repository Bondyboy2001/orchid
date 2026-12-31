import { expect, type Locator, test } from "@playwright/test";
import { openDemo, tree } from "./helpers";

test("only truncated names show hover tooltips; other files and tabs stay quiet", async ({ page }) => {
  await openDemo(page);
  const long = "A note whose name is far too long to fit across the whole of the sidebar however wide it is.md";
  await page.evaluate((p) => window.__orchidMock!.externalWrite(p, "Text"), long);
  const tip = page.getByRole("tooltip");

  const cut = tree(page).getByText(long.replace(/\.md$/, ""));
  await cut.hover();
  await expect(tip).toHaveText(long.replace(/\.md$/, ""));

  // Buttons and names shown whole pop up nothing, even straight after a tooltip.
  const tab = page.getByRole("tab", { name: "Welcome" });
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  for (const quiet of [
    tree(page).getByRole("button", { name: "Welcome", exact: true }),
    tab,
    tab.getByRole("button", { name: /^Close/ }),
  ]) {
    await quiet.hover();
    await page.waitForTimeout(550);
    await expect(tip).toHaveCount(0);
  }

  await expect(page.locator("button[title]")).toHaveCount(0);
});

test("the icon buttons over the file tree name themselves in a pill", async ({ page }) => {
  await openDemo(page);
  const tip = page.getByRole("tooltip");
  for (const [button, name] of [
    [page.getByRole("tab", { name: "Files", exact: true }), "Files"],
    [page.getByRole("tab", { name: "Search", exact: true }), "Search"],
    [page.locator(".toolbar").getByRole("button", { name: "New note", exact: true }), "New note"],
    [page.locator(".toolbar").getByRole("button", { name: "New folder", exact: true }), "New folder"],
  ] as const) {
    await button.hover();
    await expect(tip).toHaveText(name);
    await expect(tip).toHaveClass(/pill/);
  }
  await page.mouse.down();
  await expect(tip).toHaveCount(0);
});

test("every × and delete button turns red on hover, and names itself in no pop-up", async ({ page }) => {
  await openDemo(page);
  const red = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "var(--danger)";
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const warns = async (button: Locator) => {
    await button.hover();
    await expect(button).toHaveCSS("color", red);
    await page.waitForTimeout(550);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  };

  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  await page.locator(".cm-content").click();
  await warns(page.getByRole("tab", { name: "Welcome" }).getByRole("button", { name: /^Close/ }));
  await page.keyboard.press("ControlOrMeta+f");
  await warns(page.locator(".cm-find").getByRole("button", { name: "Close" }));
  await page.keyboard.press("Escape");

  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await warns(settings.getByRole("button", { name: "Close", exact: true }));
  await settings.getByRole("tab", { name: "Vaults" }).click();
  await warns(settings.getByRole("button", { name: /^Remove .* from the list$/ }).first());
});
