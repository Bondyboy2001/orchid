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

test("code in a callout is a box of its own, set in from the callout's edges", async ({ page }) => {
  await openDemo(page);
  const note = "Intro\n\n> [!quote] Local\n> Text\n>\n> ```\n> mkdir a\n> cd a\n> ```\n>\n> > [!tip] Inner\n> > ```\n> > deep\n> > ```\n\nOutro\n";
  await page.evaluate((text) => window.__orchidMock!.createNote("Callout code.md", text), note);
  await openNote(page, "Callout code");

  const look = (text: string) =>
    page.locator(".cm-line.cm-code-numbered", { hasText: text }).evaluate((el) => {
      const [line, box, number] = [getComputedStyle(el), getComputedStyle(el, "::after"), getComputedStyle(el, "::before")];
      const probe = document.createElement("i");
      probe.style.color = "var(--bg)";
      el.parentElement!.append(probe);
      const pageColour = getComputedStyle(probe).color;
      probe.remove();
      return { tint: line.backgroundColor, side: line.borderLeftWidth, onPage: box.backgroundColor === pageColour, number: number.content };
    });
  const title = page.locator(".cm-line.cm-callout-title");
  const tint = await title.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await look("mkdir a")).toEqual({ tint, side: "20px", onPage: true, number: '"1"' });
  // In a callout in a callout too, where the number and the inner box would share `::before`.
  expect(await look("deep")).toEqual({ tint, side: "36px", onPage: true, number: '"1"' });
  // Its row of buttons has the same room over it as in any code block.
  const room = await page.locator(".cm-line.cm-codeblock-first").first().evaluate((el) => {
    const buttons = el.querySelector(".cm-cell-button")!.getBoundingClientRect();
    const line = el.getBoundingClientRect();
    return { above: buttons.top - line.top, below: line.bottom - buttons.bottom };
  });
  expect(room.above).toBeGreaterThan(8);
  expect(room.below).toBeGreaterThan(4);
});

test("a long block in a callout scrolls without its lines' `>`", async ({ page }) => {
  await openDemo(page);
  const lines = Array.from({ length: 40 }, (_, i) => (i === 12 ? ">\n" : `> value_${i} = ${i}\n`)).join("");
  await page.evaluate((text) => window.__orchidMock!.createNote("Long callout.md", text), `Intro\n\n> [!tip] Long\n> \`\`\`python\n${lines}> \`\`\`\n`);
  await openNote(page, "Long callout");
  await page.getByRole("button", { name: /scroll/i }).first().click();
  const line = page.locator(".cm-line.cm-code-numbered", { hasText: "value_10 " });
  const box = (await line.boundingBox())!;
  await line.hover();
  await page.mouse.wheel(0, 100);
  const drawn = page.locator(".cm-code-smooth");
  await expect(drawn).toBeVisible();
  expect(await drawn.evaluate((el: HTMLElement) => el.innerText)).not.toContain(">");
  // Over the code's box, not the callout beside it.
  expect((await drawn.boundingBox())!.x).toBeCloseTo(box.x + 20, 0);
});

test("code selected in a callout is highlighted in its box only", async ({ page }) => {
  await openDemo(page);
  const note = "Intro\n\n> [!quote] Local\n> Text\n>\n> ```\n> one\n> two\n> three\n> four\n> ```\n>\n> After\n";
  await page.evaluate((text) => window.__orchidMock!.createNote("Callout pick.md", text), note);
  await openNote(page, "Callout pick");
  const behind = page.locator(".cm-selectionBackground:visible");
  const drag = async (from: string, to: string) => {
    const [a, b] = [await page.locator(".cm-line", { hasText: from }).boundingBox(), await page.locator(".cm-line", { hasText: to }).boundingBox()];
    await page.mouse.move(a!.x + 90, a!.y + a!.height / 2);
    await page.mouse.down();
    await page.mouse.move(b!.x + 400, b!.y + b!.height / 2, { steps: 6 });
    await page.mouse.up();
  };
  await drag("one", "three");
  await expect(page.locator(".cm-code-selection").first()).toBeVisible();
  await expect(behind).toHaveCount(0);
  // Text selected with the code is still highlighted.
  await drag("two", "After");
  await expect(behind.first()).toBeVisible();
});
