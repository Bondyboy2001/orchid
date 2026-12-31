import { expect, test } from "@playwright/test";
import { openDemo, openNote, tree } from "./helpers";

/** An `rgb()`/`rgba()` or `#rrggbb(aa)` colour (the build writes tokens as
 *  hex), its channels and alpha. */
function rgba(colour: string): number[] {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(colour);
  if (hex) {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16));
    return [r, g, b, hex[2] ? parseInt(hex[2], 16) / 255 : 1];
  }
  const mixed = /^color\(srgb ([^)]+)\)/.exec(colour);
  if (mixed) {
    const [r, g, b, a = 1] = mixed[1].split(/[ /]+/).map(Number);
    return [r * 255, g * 255, b * 255, a];
  }
  const m = /rgba?\(([^)]+)\)/.exec(colour);
  if (!m) throw new Error(`Not a colour: ${colour}`);
  const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

/** `colour` drawn over `bg`. */
function over(colour: number[], bg: number[]): number[] {
  const a = colour[3];
  return [0, 1, 2].map((i) => colour[i] * a + bg[i] * (1 - a));
}

/** WCAG contrast ratio between two opaque colours. */
function contrast(a: number[], b: number[]): number {
  const luminance = (c: number[]) => {
    const [r, g, bl] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [lighter, darker] = [luminance(a) + 0.05, luminance(b) + 0.05].sort((x, y) => y - x);
  return lighter / darker;
}

test("selected text is clearly highlighted", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const line = page.locator(".cm-line", { hasText: "Some thoughts" });
  const box = (await line.boundingBox())!;
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator(".cm-selectionBackground").first()).toBeVisible();
  const painted = await page.evaluate(() => {
    const editor = document.querySelector(".cm-editor")!;
    const selection = document.querySelector(".cm-selectionBackground")!;
    return { bg: getComputedStyle(editor).backgroundColor, selection: getComputedStyle(selection).backgroundColor };
  });
  const bg = rgba(painted.bg);
  expect(contrast(over(rgba(painted.selection), bg), bg)).toBeGreaterThan(1.4);
});

test("a selection inside a code block shows, editing or reading", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Code.md", "Before\n\n```js\nlet selected = 1\n```\n\nAfter\n"));
  await openNote(page, "Code");
  const content = page.locator(".cm-content").first();
  const code = page.locator(".cm-line", { hasText: "let selected = 1" });
  // Code isn't spell-checked (macOS would check it on every keystroke).
  await expect(code).toHaveAttribute("spellcheck", "false");
  const box = (await code.boundingBox())!;
  await page.mouse.click(box.x + 4, box.y + box.height / 2);
  for (let i = 0; i < 12; i++) await page.keyboard.press("Shift+ArrowRight");
  // The block draws its own selection, blended over its text and background.
  const selection = content.locator("xpath=..").locator(".cm-code-selection").first();
  await expect(selection).toBeVisible();
  const colours = await page.evaluate(() => {
    const selection = document.querySelector(".cm-code-selection")!;
    const block = document.querySelector(".cm-codeblock")!;
    return { selection: getComputedStyle(selection).backgroundColor, block: getComputedStyle(block).backgroundColor };
  });
  const block = rgba(colours.block);
  expect(contrast(over(rgba(colours.selection), block), block)).toBeGreaterThan(1.3);
  // Over the text it selects, not the line's whole width.
  const [line, mark] = [(await code.boundingBox())!, (await selection.boundingBox())!];
  expect(mark.width).toBeLessThan(line.width / 2);

  // Reading view shows it as well.
  await page.getByRole("button", { name: "Reading view", exact: true }).click();
  await expect(selection).toBeVisible();
});

test("a selection from a code block's opening fence covers just that line's text", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Fence.md", "Before\n\n```python\nmessage = 1\nprint(message)\n```\n\nAfter\n"));
  await openNote(page, "Fence");
  const code = page.locator(".cm-line", { hasText: "message = 1" });
  await code.click();
  // The app's WebKit measures the block's first position by its controls'
  // empty box (at the baseline, no height), not by the text there; this one
  // doesn't, so it's made to.
  await page.evaluate(() => {
    const content = document.querySelector(".cm-content") as unknown as { cmTile?: { view: import("@codemirror/view").EditorView }; cmView?: { view: import("@codemirror/view").EditorView } };
    const view = (content.cmTile ?? content.cmView)!.view;
    const at = view.coordsAtPos.bind(view);
    view.coordsAtPos = (pos, side = 1) => {
      const host = document.querySelector(".cm-cell-host");
      if (host && side > 0 && pos === view.posAtDOM(host)) {
        const r = host.getBoundingClientRect();
        return { left: r.left, right: r.left, top: r.top, bottom: r.top };
      }
      return at(pos, side);
    };
  });
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowDown");
  const fence = page.locator(".cm-line", { hasText: "```python" });
  await expect(page.locator(".cm-code-selection").first()).toBeVisible();
  const [line, marks] = [(await fence.boundingBox())!, await page.locator(".cm-code-selection").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))];
  // One box on the fence's row, its height (inside the line's padding),
  // as far as `python` (and the break) goes.
  const [pad, gap] = await fence.evaluate((l) => [parseFloat(getComputedStyle(l).paddingTop), parseFloat(getComputedStyle(l).paddingBottom)]);
  const onFence = marks.filter((m) => m.bottom > line.y + 1 && m.top < line.y + line.height - 1);
  expect(onFence).toHaveLength(1);
  expect(onFence[0].width).toBeLessThan(line.width / 2);
  expect(Math.abs(onFence[0].top - (line.y + pad))).toBeLessThan(2);
  expect(Math.abs(onFence[0].bottom - (line.y + line.height - gap))).toBeLessThan(2);
});

test("dragging over a line that begins with bold selects all of it, its ** included", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Bold.md", "Intro\n\n**No.** The advert asks for more.\n\nAfter\n"));
  await openNote(page, "Bold");
  await page.locator(".cm-line", { hasText: "After" }).click();
  const line = page.locator(".cm-line", { hasText: "The advert" });
  const box = (await line.boundingBox())!;
  const word = (await line.locator("strong, .cm-strong, span").first().boundingBox()) ?? box;
  await page.mouse.move(word.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  // The page's own selection follows the editor's: its text, marks shown now.
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).toMatch(/^\*\*No\.\*\* The advert/);

});

test("clicking a rule shows its --- at once, with the caret after it (no jump on release)", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Rule.md", "Intro\n\n---\n\nAfter"));
  await tree(page).getByRole("button", { name: "Rule", exact: true }).click();
  const editor = page.locator(".cm-content").first();
  await editor.getByText("Intro").click();
  const rule = (await editor.locator(".cm-hr-rule").boundingBox())!;
  await page.mouse.move(rule.x + rule.width / 2, rule.y + rule.height / 2);
  await page.mouse.down();
  // Still pressed: the --- shows, and the caret is already after it.
  const line = editor.locator(".cm-hr", { hasText: "---" });
  await expect(line).toBeVisible();
  const caretX = async () => (await page.locator(".cm-cursor").first().boundingBox())!.x;
  const textEnd = await line.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().right;
  });
  expect(Math.abs((await caretX()) - textEnd)).toBeLessThan(3);
  await page.mouse.up();
  expect(Math.abs((await caretX()) - textEnd)).toBeLessThan(3);
});

test("select all covers the text after a diagram that draws once selected", async ({ page }) => {
  await openDemo(page);
  const note = "```mermaid\nflowchart TD\n  A([Start]) --> B[Forward]\n  B --> C([Converged])\n```\n\nThe update rule:\n\nwhere $\\eta$ is the learning rate.";
  await page.evaluate((note) => window.__orchidMock!.createNote("Diagram.md", note), note);
  await openNote(page, "Diagram");
  // The cursor starts in the diagram's code; select all draws it (empty
  // until Pele loads, then full height), and the selection follows.
  await page.locator(".cm-line", { hasText: "The update rule" }).click();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(page.locator(".diagram-box svg")).toBeVisible();
  const last = page.locator(".cm-line", { hasText: "where" });
  await expect
    .poll(async () => {
      const line = (await last.boundingBox())!;
      const bottom = await page.evaluate(() => Math.max(...[...document.querySelectorAll(".cm-selectionBackground")].map((e) => e.getBoundingClientRect().bottom)));
      return bottom > line.y + line.height / 2;
    })
    .toBe(true);
});

test("scrolling mid-drag carries the selection with it, the pointer still", async ({ page }) => {
  await openDemo(page);
  const block = Array.from({ length: 24 }, (_, i) => `x${i} = ${i}`).join("\n");
  const tail = Array.from({ length: 60 }, (_, i) => `tail ${i}`).join("\n");
  await page.evaluate((t) => window.__orchidMock!.createNote("Long code.md", t), `\`\`\`python\n${block}\n\`\`\`\n\n${tail}\n`);
  await openNote(page, "Long code");
  const first = (await page.locator(".cm-line", { hasText: "x1 = 1" }).first().boundingBox())!;
  const y = first.y + first.height * 2;
  await page.mouse.move(first.x + 40, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 80, y, { steps: 4 });
  // Where the highlight ends, from the pointer.
  const short = () =>
    page.evaluate((y) => Math.abs(Math.max(...[...document.querySelectorAll(".cm-code-selection")].map((e) => e.getBoundingClientRect().bottom)) - y), y);
  await expect.poll(short).toBeLessThan(first.height);
  // Scrolled by the page itself: the wheel stays with a block clicked into.
  await page.locator(".cm-scroller").first().evaluate((s) => s.scrollBy(0, 324));
  await expect.poll(() => page.locator(".cm-scroller").first().evaluate((s) => s.scrollTop)).toBeGreaterThan(300);
  await expect.poll(short).toBeLessThan(first.height);
  await page.mouse.up();
});

for (const file of ["Marks.md", "Marks.notebook"]) {
  test(`a selected line is highlighted from its number, dash or box on (${file})`, async ({ page }) => {
    await openDemo(page);
    const code = file.endsWith(".notebook") ? "\n```python\nx = 1\n```\n" : "";
    await page.evaluate(([f, d]) => window.__orchidMock!.createNote(f, d), [file, "Intro\n\n6. Number words\n\n- Dash words\n\n- [ ] Task words\n\n> - Quoted words\n" + code]);
    await openNote(page, "Marks");
    // The narrower mark first: the next line's hang is its own.
    for (const text of ["Dash", "Number", "Task", "Quoted", "Dash", "Number"]) {
      const line = page.locator(".cm-line", { hasText: text });
      await line.click({ position: { x: 90, y: 12 } });
      await page.keyboard.press("Home");
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      await expect
        .poll(() =>
          line.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const drawn = [...document.querySelectorAll(".cm-selectionBackground, .cm-code-selection")].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect()).filter((r) => r.width);
            const text = [...range.getClientRects()].filter((r) => r.width);
            return drawn.length ? Math.min(...drawn.map((r) => r.left)) - Math.min(...text.map((r) => r.left)) : Infinity;
          }), text)
        .toBeLessThan(1);
    }
  });
}

test("a drag from a quote's left edge selects it", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Said.md", "Intro\n\n> Quoted words here\n\nEnd\n"));
  await openNote(page, "Said");
  const box = (await page.locator(".cm-line", { hasText: "Quoted" }).boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 12, { steps: 4 });
  await page.mouse.move(box.x + 400, box.y + 12, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => String(getSelection()))).toContain("Quoted words here");
});

test("the highlight covers the text from its left edge, whatever line comes first", async ({ page }) => {
  await openDemo(page);
  const firsts = { Properties: "---\ntitle: x\n---", Quote: "> quoted", Code: "```js\nlet a = 1\n```", Callout: "> [!note] Title\n> body" };
  for (const [name, first] of Object.entries(firsts)) {
    await page.evaluate(([path, text]) => window.__orchidMock!.createNote(path, text), [`${name} first.md`, `${first}\n\nMiddle line\n\nLast line`]);
    await openNote(page, `${name} first`);
    await page.locator(".cm-line", { hasText: "Last line" }).click();
    await page.keyboard.press("ControlOrMeta+a");
    // How far the lowest highlight starts from the left of the text, and the widest ends from the right.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const content = document.querySelector(".cm-content")!.getBoundingClientRect();
          const rects = [...document.querySelectorAll(".cm-selectionBackground")].map((e) => e.getBoundingClientRect());
          if (!rects.length) return null;
          const last = rects.reduce((a, b) => (b.bottom > a.bottom ? b : a));
          return [Math.round(last.left - content.left), Math.round(content.right - Math.max(...rects.map((r) => r.right)))];
        }), name)
      .toEqual([6, 2]);
  }
});
