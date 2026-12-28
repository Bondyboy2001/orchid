import { expect, test } from "@playwright/test";
import { openDemo, tree } from "./helpers";

test("right-click → Change icon gives a folder its own icon, which follows renames and can be removed; files have none", async ({ page }) => {
  await openDemo(page);
  const row = (name: string) => tree(page).getByRole("button", { name, exact: true });
  const icon = (name: string) => row(name).locator(".kind [data-icon]");

  await row("Ideas").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Change icon…" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await row("Projects").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  const picker = page.getByRole("dialog", { name: "Change icon" });
  // Typed words match whole stretches of the name, as in the palette.
  await picker.getByRole("textbox").fill("rock");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(icon("Projects")).toHaveAttribute("data-icon", "rocket");

  // Renamed (from the menu), it keeps the icon.
  await row("Projects").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: /New name/ }).fill("Big projects");
  await page.keyboard.press("Enter");
  await expect(icon("Big projects")).toHaveAttribute("data-icon", "rocket");

  // The picker opens on the icon chosen.
  await row("Big projects").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  await expect(picker.getByRole("option", { selected: true })).toHaveAccessibleName("Rocket");
  await page.keyboard.press("Escape");
  await row("Big projects").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove icon" }).click();
  await expect(icon("Big projects")).not.toHaveAttribute("data-icon", "rocket");
});

test("folders can have an icon, picked with the arrow keys", async ({ page }) => {
  await openDemo(page);
  const folder = tree(page).getByRole("button", { name: "Projects", exact: true });
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  const picker = page.getByRole("dialog", { name: "Change icon" });
  await expect(picker.getByRole("option", { selected: true })).toHaveAccessibleName("Default");
  await page.keyboard.press("ArrowRight"); // Star
  await page.keyboard.press("ArrowRight"); // Heart
  await page.keyboard.press("Enter");
  await expect(folder.locator(".kind [data-icon]")).toHaveAttribute("data-icon", "heart");
});

test("a colour picked above the grid tints the icon; ⇥ steps through the colours", async ({ page }) => {
  await openDemo(page);
  const folder = tree(page).getByRole("button", { name: "Projects", exact: true });
  const kind = folder.locator(".kind");
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  const picker = page.getByRole("dialog", { name: "Change icon" });
  await expect(picker.getByRole("radio", { checked: true })).toHaveAccessibleName("Default");
  await picker.getByRole("radio", { name: "Blue" }).click();
  await expect(picker.getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Tab"); // Purple
  await page.keyboard.press("ArrowRight"); // Star
  await page.keyboard.press("Enter");
  await expect(kind.locator("[data-icon]")).toHaveAttribute("data-icon", "star");
  await expect(kind).toHaveAttribute("style", /--icon-purple/);

  // Just a colour: the usual icon stays, tinted.
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change icon…" }).click();
  await expect(picker.getByRole("radio", { checked: true })).toHaveAccessibleName("Purple");
  await picker.getByRole("radio", { name: "Green" }).click();
  await picker.getByRole("option", { name: "Default" }).click();
  await expect(kind).toHaveAttribute("style", /--icon-green/);
  await expect(kind.locator("[data-icon]")).not.toHaveAttribute("data-icon", "star");

  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove icon" }).click();
  await expect(kind).not.toHaveAttribute("style", /--icon/);
});
