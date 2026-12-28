import { expect, test, type Locator, type Page } from "@playwright/test";
import { fileText, keycaps, LINE_END, MAC, openDemo, openNote } from "./helpers";

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const search = (page: Page) => settings(page).getByRole("searchbox", { name: "Search settings" });
/** Where a line's text starts on screen (it slides as its block scrolls). */
const textLeft = (line: Locator) =>
  line.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return [...range.getClientRects()].reduce((m, r) => Math.min(m, r.left), Infinity);
  });

test("⌘, and the gear open Settings with the search focused; Escape clears it, then closes", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  await expect(search(page)).toBeFocused();
  await expect(settings(page).getByRole("tab")).toHaveText(["Editor", "Appearance", "Copilot", "Vaults", "Hotkeys", "System"]);

  await search(page).fill("font");
  await page.keyboard.press("Escape");
  await expect(search(page)).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(settings(page)).toBeHidden();

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole("button", { name: "Close" }).click();
  await expect(settings(page)).toBeHidden();
});

test("search finds settings in every tab, and they can be changed from the results", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  await search(page).fill("typeface");
  const results = settings(page).getByRole("region", { name: "Settings" });
  await expect(results.getByRole("heading")).toHaveText(["Appearance"]);

  await search(page).fill("zebra");
  await expect(results).toContainText("No matching settings");
  await search(page).fill("width");
  await expect(results.getByRole("heading")).toHaveText(["Editor"]);
  const readable = results.getByRole("switch", { name: "Readable line length" });
  await readable.click();
  await expect(readable).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await page.keyboard.press("ControlOrMeta+,");
  await expect(settings(page).getByRole("switch", { name: "Readable line length" })).toHaveAttribute("aria-checked", "false");
});

test("Default view applies to tabs opened after it, and Settings remembers it", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("radio", { name: "Reading" }).click();
  await page.keyboard.press("Escape");
  await expect(settings(page)).toBeHidden();
  await page.keyboard.press("ControlOrMeta+t"); // a new tab, under the quick switcher
  await page.getByRole("textbox", { name: "Note name" }).fill("Ideas");
  await expect(page.getByRole("dialog", { name: "Quick switcher" }).getByRole("option").first()).toContainText("Ideas");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Reading view", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+,");
  await expect(settings(page).getByRole("radio", { name: "Reading" })).toHaveAttribute("aria-checked", "true");
});

test("Settings adjusts text and interface font sizes independently", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  // A sidebar row: Settings itself keeps one size.
  const height = () => page.getByRole("tablist", { name: "Sidebar", includeHidden: true }).getByRole("tab", { name: "Files", includeHidden: true }).evaluate((el) => el.getBoundingClientRect().height);
  const at13 = await height();
  await settings(page).getByRole("tab", { name: "Appearance" }).click();
  await expect(settings(page).getByRole("slider", { name: /font size/i })).toHaveCount(2);
  const slider = settings(page).getByRole("slider", { name: "Text font size" });
  await slider.scrollIntoViewIfNeeded();
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--text-size").trim())).toBe("30px");
  expect(await height()).toBeCloseTo(at13, 0);
  const ui = settings(page).getByRole("slider", { name: "Interface font size" });
  await ui.press("ArrowRight");
  await expect(ui).toHaveValue("14");
  await expect.poll(height).toBeGreaterThan(at13);
  await expect(slider).toHaveValue("30");
});

test("a slider's thumb follows the pointer between steps, and settles on the step it's let go at", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("tab", { name: "Appearance" }).click();
  const slider = settings(page).getByRole("slider", { name: "Text font size" });
  await slider.scrollIntoViewIfNeeded();
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 8, y);
  await page.mouse.down();
  // Part way between two steps (10 to 30 px: 20 steps along the track).
  await page.mouse.move(box.x + 8 + (box.width - 16) * (8.4 / 20), y, { steps: 8 });
  const during = Number(await slider.inputValue());
  expect(during).toBeGreaterThan(18.1);
  expect(during).toBeLessThan(18.7);
  // The text takes whole sizes only; mid-drag, on the page areas alone.
  const textSize = () => page.locator("[data-pane-drop]").first().evaluate((el) => getComputedStyle(el).getPropertyValue("--text-size").trim());
  await expect.poll(textSize).toBe("18px");
  await page.mouse.up();
  await expect(slider).toHaveValue("18");
  await expect(slider.locator("xpath=ancestor::div[contains(@class,'size')][1]").locator("output")).toHaveText("18");
});

test("with readable line length off too, a long code line scrolls inside its block, never widening the note", async ({ page }) => {
  await openDemo(page);
  const long = `let x = [${Array.from({ length: 90 }, (_, i) => i).join(", ")}]`;
  await page.evaluate((long) => window.__orchidMock!.createNote("Wide.md", `Before\n\n\`\`\`js\n${long}\nlet b = 2\n\`\`\`\n\nAfter\n`), long);
  await openNote(page, "Wide");
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("switch", { name: "Wrap lines in code blocks" }).click();
  await settings(page).getByRole("switch", { name: "Readable line length" }).click();
  await page.keyboard.press("Escape");
  const scroller = page.locator(".cm-scroller").first();
  const lines = page.locator(".cm-code-numbered");
  // The block fits the pane; its long line runs on inside it, clipped.
  await expect.poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const [line, pane] = [(await lines.nth(0).boundingBox())!, (await scroller.boundingBox())!];
  expect(line.x + line.width).toBeLessThanOrEqual(pane.x + pane.width);
  expect(await lines.nth(0).evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  // A sideways swipe scrolls the block, not the note.
  const before = await textLeft(lines.nth(0));
  await page.mouse.move(line.x + line.width / 2, line.y + line.height / 2);
  await page.mouse.wheel(120, 0);
  await expect.poll(async () => Math.round(before - (await textLeft(lines.nth(0))))).toBe(120);
  expect(await scroller.evaluate((el) => el.scrollLeft)).toBe(0);
  // In a zoomed window, as far as native scrolling goes: WebKit's deltas are
  // screen points, so a swipe moves delta / zoom CSS pixels.
  await page.keyboard.press("ControlOrMeta+=");
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.zoom)).toBeCloseTo(1.1);
  const zoomed = await textLeft(lines.nth(0));
  await page.mouse.wheel(120, 0);
  await expect.poll(async () => Math.round(zoomed - (await textLeft(lines.nth(0))))).toBe(Math.round(120 / 1.1));
});

test("in a pane narrower than the line length, a long code line never widens the note", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await openDemo(page);
  const long = `let x = [${Array.from({ length: 90 }, (_, i) => i).join(", ")}]`;
  await page.evaluate((long) => window.__orchidMock!.createNote("Wide.md", `Before\n\n\`\`\`js\n${long}\nlet b = 2\n\`\`\`\n\nAfter\n`), long);
  await openNote(page, "Wide");
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("switch", { name: "Wrap lines in code blocks" }).click();
  await page.keyboard.press("Escape");
  const scroller = page.locator(".cm-scroller").first();
  await expect.poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const widths = await page.locator(".cm-line").evaluateAll((els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().width))).size);
  expect(widths).toBe(1);
});

test("code blocks can scroll sideways instead of wrapping, and follow the cursor", async ({ page }) => {
  await openDemo(page);
  const long = `let x = [${Array.from({ length: 60 }, (_, i) => i).join(", ")}]`;
  await page.evaluate((long) => window.__orchidMock!.createNote("Wide.md", `Before\n\n\`\`\`js\n${long}\nlet b = 2\n\`\`\`\n\nAfter\n`), long);
  await openNote(page, "Wide");
  const lines = page.locator(".cm-code-numbered");
  const height = (i: number) => lines.nth(i).evaluate((el) => el.getBoundingClientRect().height);
  await expect.poll(async () => (await height(0)) > (await height(1)) * 1.5).toBe(true);

  await page.keyboard.press("ControlOrMeta+,");
  const wrap = settings(page).getByRole("switch", { name: "Wrap lines in code blocks" });
  await expect(wrap).toHaveAttribute("aria-checked", "true");
  await wrap.click();
  await expect(wrap).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect.poll(async () => Math.round(await height(0))).toBe(Math.round(await height(1)));

  // A sideways swipe moves every line of the block; the numbers stay put.
  const [before0, before1] = [await textLeft(lines.nth(0)), await textLeft(lines.nth(1))];
  const number = () => lines.nth(0).evaluate((el) => el.getBoundingClientRect().left);
  const numberAt = await number();
  const box = (await lines.nth(1).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(120, 0);
  await expect.poll(async () => Math.round(before0 - (await textLeft(lines.nth(0))))).toBe(120);
  expect(Math.round(before1 - (await textLeft(lines.nth(1))))).toBe(120);
  expect(await number()).toBe(numberAt);
  // The gutter covers the code slid under it: left of the number is blank.
  const gutter = await lines.nth(0).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + 2, y: r.top + 2, width: parseFloat(getComputedStyle(el).paddingLeft) / 2, height: r.height - 4 };
  });
  const shot = (await page.screenshot({ clip: gutter })).toString("base64");
  const colours = await page.evaluate(async (png) => {
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    const seen = new Set<string>();
    for (let i = 0; i < data.length; i += 4) seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
    return seen.size;
  }, shot);
  expect(colours).toBe(1);
  // No further than the longest line's end.
  await page.mouse.wheel(100000, 0);
  const end = () => page.evaluate(() => {
    const line = document.querySelector<HTMLElement>(".cm-code-numbered")!;
    const range = document.createRange();
    range.selectNodeContents(line.querySelector(".cm-code-run")!);
    const right = [...range.getClientRects()].reduce((m, r) => Math.max(m, r.right), -Infinity);
    return line.getBoundingClientRect().right - parseFloat(getComputedStyle(line).paddingRight) - right;
  });
  await expect.poll(async () => Math.abs(await end())).toBeLessThan(2);

  // Back to the start of the line, the block scrolls back to show the cursor.
  await page.mouse.wheel(-100000, 0);
  await expect.poll(async () => Math.round(await textLeft(lines.nth(0)))).toBe(Math.round(before0));
  await lines.nth(0).click({ position: { x: 60, y: 5 } });
  await page.keyboard.press("End");
  const cursor = () => page.locator(".cm-cursor-primary").evaluate((el) => el.getBoundingClientRect().left);
  const right = await lines.nth(0).evaluate((el) => el.getBoundingClientRect().right);
  await expect.poll(cursor).toBeLessThan(right);
  await expect.poll(() => textLeft(lines.nth(0))).toBeLessThan(before0 - 100);
});

test("the cursor stays on its text as a code block scrolls sideways", async ({ page }) => {
  await openDemo(page);
  const code = 'magicians = ["alice", "david"]\nfor magician in magicians:\n    print(f"{magician.title()}, that was a great trick, the best we have seen all evening, from start to end!")\n    print(f"I cant wait to see your next trick, {magician.title()}, here and now, as promised, before the show is over.\\n")';
  await page.evaluate((code) => window.__orchidMock!.createNote("Wide.md", `Before\n\n\`\`\`python\n${code}\n\`\`\`\n\nAfter\n`), code);
  await openNote(page, "Wide");
  // Turned off with the note open: its lines' heights are measured again, so
  // a click lands on the line it's on.
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("switch", { name: "Wrap lines in code blocks" }).click();
  await page.keyboard.press("Escape");
  const lines = page.locator(".cm-code-numbered");
  const first = () => textLeft(lines.nth(0));
  // How far the drawn cursor is from where the text puts it.
  const drift = () =>
    page.evaluate(() => {
      const drawn = document.querySelector(".cm-cursor-primary")!.getBoundingClientRect().left;
      return Math.abs(drawn - window.getSelection()!.getRangeAt(0).getBoundingClientRect().left);
    });

  // ⌘→ goes to the end of the long line, scrolling the block; Enter starts a
  // line indented as Python indents, and the block goes back to its start.
  const start = await first();
  await lines.nth(3).click({ position: { x: 200, y: 12 } });
  await page.keyboard.press(LINE_END);
  await expect.poll(first).toBeLessThan(start - 100);
  await page.keyboard.press("Enter");
  await expect.poll(async () => Math.round(await first())).toBe(Math.round(start));
  await expect.poll(() => fileText(page, "Wide.md")).toContain('over.\\n")\n    \n```');
  // The cursor is after the new line's indent.
  const indentEnd = () =>
    lines.nth(4).evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].reduce((m, r) => Math.max(m, r.right), -Infinity);
    });
  const cursor = () => page.locator(".cm-cursor-primary").evaluate((el) => el.getBoundingClientRect().left);
  await expect.poll(async () => Math.abs((await cursor()) - (await indentEnd()))).toBeLessThan(2);

  // Swipes move the cursor with the code.
  await lines.nth(2).click({ position: { x: 300, y: 12 } });
  const box = (await lines.nth(0).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (const step of [1, 2]) {
    await page.mouse.wheel(20, 0);
    await expect.poll(async () => Math.round(start - (await first()))).toBe(20 * step);
    await expect.poll(drift).toBeLessThan(2);
  }
  // A slow swipe's steps of less than a pixel add up (sent here, as
  // Playwright's wheel sends whole pixels).
  await lines.nth(0).evaluate((el) => {
    const { left, top } = el.getBoundingClientRect();
    for (let i = 0; i < 10; i++) el.dispatchEvent(new WheelEvent("wheel", { deltaX: 0.5, clientX: left + 100, clientY: top + 5, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => Math.round(start - (await first()))).toBe(45);
});

test("Line length sets how wide a note's text runs, and waits while Readable line length is off", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const width = () => page.locator(".cm-content").first().evaluate((el) => el.getBoundingClientRect().width);
  const before = await width();
  await page.keyboard.press("ControlOrMeta+,");
  const slider = settings(page).getByRole("slider", { name: "Line length" });
  await expect(slider).toHaveValue("56");
  await slider.focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveValue("46");
  await expect.poll(width).toBeLessThan(before);
  await settings(page).getByRole("switch", { name: "Readable line length" }).click();
  await expect(slider).toBeDisabled();
  await settings(page).getByRole("switch", { name: "Readable line length" }).click();
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue("46");
});

test("Hotkeys lists every command's shortcut; one is changed by pressing it, and works at once", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Ideas\n\nText\n"));
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("tab", { name: "Hotkeys" }).click();
  const pane = settings(page).getByRole("region", { name: "Settings" });
  const shortcut = (title: string) => pane.getByRole("button", { name: new RegExp(`^Shortcut for ${title}:`) });
  await expect(shortcut("Insert code block")).toHaveText(keycaps("⇧⌘C"));
  await expect(shortcut("Format vault")).toHaveAccessibleName("Shortcut for Format vault: none");

  // Clicked, it waits for keys: modifiers alone and keys without ⌘ don't end it.
  await shortcut("Insert code block").click();
  await expect(shortcut("Insert code block")).toHaveText("Press keys");
  await page.keyboard.press("Shift");
  await page.keyboard.press("k");
  await expect(shortcut("Insert code block")).toHaveText("Press keys");
  await page.keyboard.press("ControlOrMeta+Alt+k");
  await expect(shortcut("Insert code block")).toHaveText(keycaps("⌥⌘K"));
  await expect(pane.getByRole("button", { name: "Reset Insert code block" })).toBeVisible();
  // The menu has it too.
  await expect.poll(() => page.evaluate(() => (window.__orchidMock as unknown as { shortcuts: Record<string, string> }).shortcuts["insert-code-block"])).toBe("CmdOrCtrl+Alt+K");

  // Another command's shortcut moves to it.
  await shortcut("Format vault").click();
  await page.keyboard.press("ControlOrMeta+t");
  await expect(shortcut("Format vault")).toHaveText(keycaps("⌘T"));
  await expect(shortcut("New tab")).toHaveAccessibleName("Shortcut for New tab: none");
  await expect(page.getByText(`Moved ${MAC ? "⌘T" : "Ctrl+T"} from New tab`)).toBeVisible();
  // Escape keeps it as it was; ⌫ takes it away.
  await shortcut("Format vault").click();
  await page.keyboard.press("Escape");
  await expect(shortcut("Format vault")).toHaveText(keycaps("⌘T"));
  await expect(settings(page)).toBeVisible();
  await shortcut("Format vault").click();
  await page.keyboard.press("Backspace");
  await expect(shortcut("Format vault")).toHaveAccessibleName("Shortcut for Format vault: none");
  await pane.getByRole("button", { name: "Reset New tab" }).click();
  await expect(shortcut("New tab")).toHaveText(keycaps("⌘T"));
  // macOS's own aren't taken.
  await shortcut("Format vault").click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByText(MAC ? "⌘Z is kept for macOS" : "Ctrl+Z is kept for the system")).toBeVisible();

  // Search finds commands; the palette shows the new shortcut, and it runs.
  await search(page).fill("insert code");
  await expect(pane.getByRole("heading")).toHaveText(["Hotkeys"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(settings(page)).toBeHidden();
  await page.locator(".cm-line", { hasText: "Text" }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+Alt+k");
  await page.keyboard.type("x = 1");
  await expect.poll(() => page.evaluate(async () => (await window.__orchidMock!.readNote("Ideas.md")).text)).toContain("```\nx = 1\n```");

  // Kept after a reload.
  await page.reload();
  await page.getByRole("button", { name: "Open folder…" }).click();
  await page.keyboard.press("ControlOrMeta+,");
  await settings(page).getByRole("tab", { name: "Hotkeys" }).click();
  await expect(shortcut("Insert code block")).toHaveText(keycaps("⌥⌘K"));
});

// WebKit's elastic bounce can't be driven headlessly; this is what turns it off.
test("a sideways swipe never drags the whole app", async ({ page }) => {
  await openDemo(page);
  const root = await page.evaluate(() => {
    const el = document.documentElement;
    return { x: getComputedStyle(el).overscrollBehaviorX, y: getComputedStyle(el).overscrollBehaviorY, overflow: el.scrollWidth - el.clientWidth };
  });
  expect(root).toEqual({ x: "none", y: "none", overflow: 0 });
});

test("settings changed on another machine show on coming back to the window, and a change here keeps them", async ({ page }) => {
  await openDemo(page);
  const state = () => page.evaluate(async () => (await window.__orchidMock!.vaultState())!.vault.settings);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    await mock.writeVaultState((await mock.vaultState())!.root, "vault", "settings", JSON.stringify({ lineLength: 40 }));
    window.dispatchEvent(new Event("focus"));
  });
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("slider", { name: "Line length" })).toHaveValue("40");
  await settings.getByRole("switch", { name: "Hover preview" }).click();
  await expect.poll(async () => JSON.parse((await state())!)).toMatchObject({ lineLength: 40, hoverPreview: false });
});
