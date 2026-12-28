import { expect, test } from "@playwright/test";
import { openDemo, openNote } from "./helpers";

const NOTE = "Intro\n\n> [!tip] Hot\n> one\n> two\n\n> [!warning]- Shut\n> hidden body\n\nOutro\n";

test("a callout is a box in its type's colour that folds under its chevron; [!type]- opens folded", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((text) => window.__orchidMock!.createNote("Callouts.md", text), NOTE);
  await openNote(page, "Callouts");

  const tip = page.locator(".cm-line.cm-callout-title", { hasText: "Hot" });
  await expect(tip).toHaveClass(/cm-callout-teal/);
  await expect(tip.locator(".cm-callout-icon")).toBeVisible();
  await expect(tip).toHaveCSS("border-top-left-radius", "14px");
  await expect(tip).toHaveCSS("border-top-width", "0px");
  await expect(tip).toHaveCSS("background-color", await tip.evaluate(el => getComputedStyle(el.nextElementSibling!).backgroundColor));
  await expect(page.locator(".cm-line", { hasText: "two" })).toHaveClass(/cm-callout-last/);

  // Written [!warning]-, it opens folded: its body hidden, its title closing the box.
  const shut = page.locator(".cm-line.cm-callout-title", { hasText: "Shut" });
  await expect(shut).toHaveClass(/cm-callout-orange/);
  await expect(shut).toHaveClass(/cm-callout-folded/);
  await expect(shut).toHaveCSS("border-bottom-right-radius", "14px");
  await expect(page.locator(".cm-line", { hasText: "hidden body" })).toHaveCount(0);
  await shut.getByLabel("Unfold callout").click();
  await expect(page.locator(".cm-line", { hasText: "hidden body" })).toBeVisible();
  await expect(shut).not.toHaveClass(/cm-callout-folded/);

  await tip.getByLabel("Fold callout").click();
  await expect(page.locator(".cm-line", { hasText: "one" })).toHaveCount(0);
  await expect(tip).toHaveClass(/cm-callout-folded/);
  await tip.getByLabel("Unfold callout").click();
  await expect(page.locator(".cm-line", { hasText: "one" })).toBeVisible();
});

test("a callout with no title of its own draws its type's name after the icon, not over it", async ({ page }) => {
  await openDemo(page);
  await page.evaluate((text) => window.__orchidMock!.createNote("Untitled callouts.md", text), "Intro\n\n> [!algorithm]\n> body\n>\n> > [!proof]\n> > inner\n");
  await openNote(page, "Untitled callouts");
  for (const name of ["Algorithm", "Proof"]) {
    const gap = await page.locator(".cm-callout-mark", { hasText: name }).evaluate((mark) => {
      const text = document.createRange();
      text.selectNodeContents(mark.lastChild!);
      return text.getBoundingClientRect().left - mark.querySelector("svg")!.getBoundingClientRect().right;
    });
    expect(gap).toBeCloseTo(7, 0);
  }
});

test("a callout can be nested inside another callout and folded independently", async ({ page }) => {
  await openDemo(page);
  const nestedNote = "Intro\n\n> [!theorem] Main\n> Statement.\n>\n> > [!proof]-\n> > - Step one\n> > - Step two\n\nOutro\n";
  await page.evaluate((text) => window.__orchidMock!.createNote("NestedCallouts.md", text), nestedNote);
  await openNote(page, "NestedCallouts");

  const theorem = page.locator(".cm-line.cm-callout-title", { hasText: "Main" });
  const proof = page.locator(".cm-line.cm-callout-nested-title", { hasText: "Proof" });
  await expect(theorem).toHaveClass(/cm-callout-purple/);
  await expect(proof).toHaveClass(/cm-callout-inner-grey/);
  await expect(proof).toHaveClass(/cm-callout-nested-folded/);
  await expect(proof.locator(".cm-callout-icon")).toBeVisible();
  await expect(page.locator(".cm-line", { hasText: "Step one" })).toHaveCount(0);

  // Unfolding the inner proof reveals its body without collapsing the theorem.
  await proof.getByLabel("Unfold callout").click();
  await expect(page.locator(".cm-line", { hasText: "Step one" })).toBeVisible();
  await expect(page.locator(".cm-line", { hasText: "Step two" })).toHaveClass(/cm-callout-nested-last/);

  // Folding the outer theorem hides both statement and nested proof.
  await theorem.getByLabel("Fold callout").click();
  await expect(page.locator(".cm-line", { hasText: "Statement." })).toHaveCount(0);
  await expect(page.locator(".cm-line", { hasText: "Step one" })).toHaveCount(0);
  await theorem.getByLabel("Unfold callout").click();
  await expect(page.locator(".cm-line", { hasText: "Step one" })).toBeVisible();
});

test("wide display math inside a callout scrolls horizontally", async ({ page }) => {
  await openDemo(page);
  const wide = Array.from({ length: 18 }, (_, i) => `a_{${i + 1}}`).join(" + ");
  const note = `Intro\n\n> [!definition] Wide\n> $$\n> ${wide} = 0\n> $$\n\nOutro\n`;
  await page.evaluate((text) => window.__orchidMock!.createNote("WideCallout.md", text), note);
  await openNote(page, "WideCallout");

  const math = page.locator(".cm-math-block.cm-callout > .cm-math");
  await expect(math.locator("math")).toBeVisible();
  const metrics = await math.evaluate((el) => {
    const before = el.scrollLeft;
    el.scrollLeft = 200;
    return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, before, after: el.scrollLeft };
  });
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
  expect(metrics.after).toBeGreaterThan(metrics.before);
});
