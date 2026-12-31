import { expect, test } from "@playwright/test";
import { fileText, openDemo, openNote } from "./helpers";

const NOTE = `- one
  - two
    - three
- six

1. first
   - under a number

- [ ] task
  - [x] sub task

> [!tip] Hot
> - in a callout
>   - nested there

> said
> - in a quote
>   - nested so
`;

for (const view of ["editing", "reading"]) {
  test(`each nested list line's guides stand under the markers it is nested in (${view})`, async ({ page }) => {
    await openDemo(page);
    await page.evaluate((text) => window.__orchidMock!.createNote("Lists.md", text), NOTE);
    await openNote(page, "Lists");
    if (view === "reading") await page.getByRole("button", { name: /^Reading/ }).first().click();
    await expect(page.locator(".cm-list-guides")).toHaveCount(6);

    const off = await page.locator(".cm-content").evaluate((content) => {
      /** The middle of what marks `line`: its box, or its marker's ink. */
      const markerOf = (line: Element) => {
        const box = line.querySelector("input, [role=checkbox]");
        if (box) {
          const r = box.getBoundingClientRect();
          return r.left + r.width / 2;
        }
        const mark = line.querySelector<HTMLElement>(".cm-list-typed, .cm-list-mark")!;
        const range = document.createRange();
        const text = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT).nextNode()!;
        range.setStart(text, 0);
        range.setEnd(text, 1);
        const r = range.getBoundingClientRect();
        return r.left + r.width / 2;
      };
      /** Where `line`'s guides are drawn, as the browser resolves them. */
      const guidesOf = (line: Element) => {
        const style = getComputedStyle(line);
        const left = line.getBoundingClientRect().left;
        return style.backgroundPosition.split(",").map((at) => {
          const x = /^(-?[\d.]+)px/.exec(at.trim());
          if (!x) throw new Error(`a guide at ${at}`);
          return left + Number(x[1]) + 0.5;
        });
      };
      const line = (text: string) => [...content.querySelectorAll(".cm-line")].find((l) => l.textContent!.includes(text))!;
      const nested: [string, string[]][] = [
        ["two", ["one"]],
        ["three", ["one", "two"]],
        ["under a number", ["first"]],
        ["sub task", ["task"]],
        ["nested there", ["in a callout"]],
        ["nested so", ["in a quote"]],
      ];
      return nested.map(([child, parents]) => {
        const guides = guidesOf(line(child)).sort((a, b) => a - b);
        return { child, count: guides.length - parents.length, off: parents.map((p, i) => Math.round((guides[i] - markerOf(line(p))) * 10) / 10) };
      });
    });
    for (const { child, count, off: by } of off) {
      expect(count, child).toBe(0);
      for (const px of by) expect(Math.abs(px), `${child}: ${JSON.stringify(off)}`).toBeLessThanOrEqual(3);
    }
  });
}

test("a list tabbed under a paragraph stays there when the note is formatted, in both views", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Traits.md", "These properties:\n- one\n- two\n\n> [!note] Box\n> - in\n> - box"));
  await openNote(page, "Traits");
  const content = page.locator(".cm-content");
  const left = (text: string) => content.evaluate((c, t) => {
    const line = [...c.querySelectorAll(".cm-line")].find((l) => l.textContent!.includes(t))!;
    const range = document.createRange();
    const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.textContent!.includes(t)) range.selectNodeContents(n);
    return range.getBoundingClientRect().right;
  }, text);
  const before = await left("two");
  await content.locator(".cm-line", { hasText: "one" }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("Tab");
  await content.locator(".cm-line", { hasText: "box" }).last().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => fileText(page, "Traits.md")).toBe("These properties:\n   - one\n   - two\n\n> [!note] Box\n> - in\n>     - box");
  expect(await left("two")).toBeGreaterThan(before + 8);
  await expect(page.locator(".cm-list-dot")).toHaveCount(4);
  await expect(page.locator(".cm-callout-last")).toHaveCount(1);
  await page.getByRole("button", { name: /^Reading/ }).first().click();
  await expect(page.locator(".cm-list-mark")).toHaveCount(4);
});
