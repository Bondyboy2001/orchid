import { expect, test } from "@playwright/test";
import { activeTab, DOC_END, DOC_START, fileAction, fileText, MAC, openDemo, openNote, runCommand, tree } from "./helpers";

test("typing autosaves to the vault", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("Typed in Orchid.");
  await expect(activeTab(page).getByLabel("unsaved")).toBeVisible();
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("Typed in Orchid.");
  await expect(activeTab(page).getByLabel("unsaved")).toHaveCount(0);
});

test("leaving a note puts one blank line around its headings, not while typing", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const content = page.locator(".cm-content");
  await content.click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n# Tidy me\nUnder it.");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("# Tidy me\nUnder it.");
  await content.blur();
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/[^\n]\n\n# Tidy me\n\nUnder it\.$/);
});

test("opening a note removes a heading at its top that repeats the title, and saves; ⌘Z doesn't bring it back", async ({ page }) => {
  await openDemo(page);
  expect(await fileText(page, "Ideas.md")).toMatch(/^# Ideas\n/);
  await openNote(page, "Ideas");
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/^Some thoughts/);
  const content = page.locator(".cm-content");
  await expect(content).not.toContainText("# Ideas");
  await content.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(content).not.toContainText("# Ideas");
});

test("⌥⌘L and the palette's Format file tidy the note's blank lines straight away", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n# Format me\nBelow.");
  await page.keyboard.press("ControlOrMeta+Alt+l");
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/[^\n]\n\n# Format me\n\nBelow\.$/);
  await expect(page.locator(".cm-content")).toBeFocused();

  await page.keyboard.press("ControlOrMeta+p");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("textbox").fill("format file");
  await expect(palette.getByRole("option").first()).toContainText("Format file");
  await page.keyboard.press("Enter");
  await expect(page.locator(".toast")).toHaveCount(0); // already tidy: no notice
});

test("Format vault matches Format file in open and closed notes", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const text = "Intro\n~~~python\nx=2*3\n~~~\n~~~ts\nlet y=1\n~~~";
    for (const path of ["Single.md", "Current.md", "Closed.md"]) await window.__orchidMock!.createNote(path, text);
  });
  await openNote(page, "Single");
  await runCommand(page, "Format file");
  const expected = "Intro\n\n~~~python\nx = 2 * 3\n~~~\n\n~~~ts\nlet y = 1\n~~~";
  await expect.poll(() => fileText(page, "Single.md")).toBe(expected);
  await openNote(page, "Current");
  await runCommand(page, "Format vault");
  await expect.poll(() => fileText(page, "Closed.md")).toBe(expected);
  await expect.poll(() => fileText(page, "Current.md")).toBe(expected);
  await expect(page.locator(".cm-content")).toContainText("x = 2 * 3");
});

test("⌥⌘L in a source file removes blank lines at its start and end only", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("lint.py", "\n\nimport os\n\n\nx = 1\n\n\n"));
  await tree(page).getByRole("button", { name: "lint.py", exact: true }).click();
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+Alt+l");
  await expect.poll(() => fileText(page, "lint.py")).toBe("import os\n\n\nx = 1\n");
  // The file keeps its final newline, but the empty line after it isn't numbered.
  const numbers = page.locator(".cm-lineNumbers .cm-gutterElement:visible").filter({ hasText: /^\d+$/ });
  await expect(numbers).toHaveText(["1", "2", "3", "4"]);
  // Typing there makes it a line like any other.
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("y = 2");
  await expect(numbers).toHaveText(["1", "2", "3", "4", "5"]);
});

test("⌥⌘L in a source file formats its code", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("fmt.py", "x=1*2\nprint((x)\n"));
  await tree(page).getByRole("button", { name: "fmt.py", exact: true }).click();
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+Alt+l");
  await expect(page.locator(".toast")).toContainText("Couldn't format line 1: Expected ')'");
  await page.locator(".cm-content").getByText("print((x)").click();
  await page.keyboard.press("End");
  await page.keyboard.type(")");
  await page.keyboard.press("ControlOrMeta+Alt+l");
  await expect.poll(() => fileText(page, "fmt.py")).toBe("x = 1 * 2\nprint((x))\n");
});

test("links to missing notes look unresolved until the note exists", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Ideas\n\n[[Someday]] and [[Welcome]] and [x](Later.md)\n"));
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content");
  await expect(editor.locator(".cm-wikilink.cm-unresolved")).toHaveText("Someday");
  await expect(editor.locator(".cm-link.cm-unresolved")).toHaveText("x");
  await expect(editor.locator(".cm-wikilink", { hasText: "Welcome" })).not.toHaveClass(/cm-unresolved/);
  await page.evaluate(() => window.__orchidMock!.createNote("Projects/someday.md", ""));
  await expect(editor.locator(".cm-wikilink", { hasText: "Someday" })).not.toHaveClass(/cm-unresolved/);
  await expect(editor.locator(".cm-link.cm-unresolved")).toHaveText("x");
});

test("⌘F finds in the note (styled bar along the bottom); ⌘G and ⇧⌘G step through matches; ⌥⌘F replaces", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Ideas\n\napple one\napple two\napple three\n"));
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_START);
  await page.keyboard.press("ControlOrMeta+f");
  const panel = page.locator(".cm-panels-bottom .cm-find");
  const field = panel.getByRole("textbox", { name: "Find" });
  await expect(field).toBeFocused();
  await expect(panel.getByRole("button", { name: "Next" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Match case" })).toBeVisible();
  // One row: Replace stays folded away until asked for.
  await expect(panel.getByRole("textbox", { name: "Replace" })).toBeHidden();
  // App colours, not CodeMirror's grey gradient buttons.
  const look = await panel.getByRole("button", { name: "Next" }).evaluate((b) => getComputedStyle(b).backgroundImage);
  expect(look).toBe("none");
  // Typing jumps to the first match from the cursor and counts them all.
  await field.pressSequentially("apple");
  const line = () => page.locator(".cm-line:has(.cm-searchMatch-selected)").textContent();
  await expect.poll(line).toBe("apple one");
  await expect(panel.getByRole("status")).toHaveText("1 of 3");
  await page.keyboard.press("ControlOrMeta+g");
  await expect.poll(line).toBe("apple two");
  await expect(panel.getByRole("status")).toHaveText("2 of 3");
  await page.keyboard.press("ControlOrMeta+Shift+G");
  await expect.poll(line).toBe("apple one");
  await page.keyboard.press("ControlOrMeta+Alt+f");
  const replace = panel.getByRole("textbox", { name: "Replace" });
  await expect(replace).toBeFocused();
  await replace.pressSequentially("pear");
  await panel.getByRole("button", { name: "Replace all" }).click();
  await expect.poll(() => fileText(page, "Ideas.md")).toBe("pear one\npear two\npear three\n");
});

test("TeX commands autocomplete in math, and Tab steps through their arguments", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\nSo $\\fr");
  await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText("\\frac");
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  await page.keyboard.type("a");
  await page.keyboard.press("Tab");
  await page.keyboard.type("b");
  await page.keyboard.press("Tab");
  await page.keyboard.type(" = \\eqr");
  await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText("\\eqref");
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("So $\\frac{a}{b} = \\eqref{}$");
});

test("a TeX command typed before its completion has loaded is completed once it has", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  await page.route(/\/texCompletion-[^/]*\.js/, async (route) => {
    await released;
    await route.continue();
  });
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  const asked = page.waitForRequest(/\/texCompletion-[^/]*\.js/);
  await page.keyboard.type("\nSo $\\", { delay: 40 });
  await asked;
  await page.keyboard.type("fr", { delay: 40 });
  release();
  await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText("\\frac");
});

test("letters typed in a code block before completion has loaded are completed once it has", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  await page.route(/\/codeCompletion-[^/]*\.js/, async (route) => {
    await released;
    await route.continue();
  });
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Code.md", "```python\nframe_count = 1\nx\n```\n"));
  await openNote(page, "Code");
  await page.locator(".cm-line", { hasText: /^x$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("fra", { delay: 40 });
  await page.waitForTimeout(400);
  release();
  await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText("frame_count");
});

test("code blocks complete names as they're typed; Tab takes one, and Settings turns it off", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Code.md", "```python\nframe_count = 1\nzz\n```\n"));
  await openNote(page, "Code");
  await page.locator(".cm-line", { hasText: /^zz$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("fra");
  const list = page.locator(".cm-tooltip-autocomplete li");
  await expect(list.first()).toHaveText("frame_count");
  await page.keyboard.press("Tab");
  await expect.poll(() => fileText(page, "Code.md")).toBe("```python\nframe_count = 1\nframe_count\n```\n");
  // With no list, Tab after a space indents.
  await page.keyboard.type(" ");
  await page.keyboard.press("Tab");
  await expect(list).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+,");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "Code completion" }).click();
  await page.keyboard.press("Escape");
  await page.locator(".cm-line", { hasText: "frame_count = 1" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type("\nfra");
  await page.waitForTimeout(300);
  await expect(list).toHaveCount(0);
});

test("a Python cell's first line completes IPython's %% magics as they're typed", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Magic.md", "```python\nzz\nprint(1)\n```\n"));
  await openNote(page, "Magic");
  await page.locator(".cm-line", { hasText: /^zz$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("%%wr");
  const list = page.locator(".cm-tooltip-autocomplete li");
  await expect(list).toHaveText(["%%writefile"]);
  await page.keyboard.press("Tab");
  await expect.poll(() => fileText(page, "Magic.md")).toBe("```python\n%%writefile\nprint(1)\n```\n");
});

test("Enter after a name typed in full is a new line, even with longer names listed", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Enter.md", "```python\ndata = 1\ndata_clean = 2\nzz\n```\n"));
  await openNote(page, "Enter");
  await page.locator(".cm-line", { hasText: /^zz$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("y = data");
  const list = page.locator(".cm-tooltip-autocomplete li");
  await expect(list.first()).toHaveText("data");
  await page.keyboard.press("Enter");
  await page.keyboard.type("z");
  await expect.poll(() => fileText(page, "Enter.md")).toBe("```python\ndata = 1\ndata_clean = 2\ny = data\nz\n```\n");
  // Enter still takes a longer name that's highlighted.
  await page.keyboard.press("Backspace");
  await page.keyboard.type("data_c");
  await expect(list.first()).toHaveText("data_clean");
  // CodeMirror takes no Enter within 75 ms of the list opening.
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  await expect.poll(() => fileText(page, "Enter.md")).toBe("```python\ndata = 1\ndata_clean = 2\ny = data\ndata_clean\n```\n");
});

test("a completed function gets its brackets; closing them steps over the `)`", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Calls.md", "```python\nzz\n```\n"));
  await openNote(page, "Calls");
  await page.locator(".cm-line", { hasText: /^zz$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("pri");
  await expect(page.locator(".cm-tooltip-autocomplete li").first()).toHaveText("print");
  await page.keyboard.press("Tab");
  await page.keyboard.type("1)");
  await expect.poll(() => fileText(page, "Calls.md")).toBe("```python\nprint(1)\n```\n");
});

test("\\eqref shows the number of the equation it names", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n\nBy $\\eqref{h");
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n\n$$\nE = mc^2 \\label{h}\n");
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n\nEnd.");
  const math = page.locator(".cm-math");
  await expect(math.filter({ hasText: "(1)" })).toHaveCount(2); // the reference, and the equation's tag
});

test("ticking a checkbox edits the Markdown", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.locator(".cm-task").click();
  await expect.poll(() => fileText(page, "Welcome.md")).toContain("- [x] A task to tick");
});

test("Enter after a task puts the caret where the new task's text will start, a gap after its box", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  // The image above the task can load late and push it down: until CodeMirror
  // measures the lines again, a click lands on the line below. Click again.
  await expect(async () => {
    await page.locator(".cm-content").getByText("A task to tick").click();
    expect(await page.evaluate(() => getSelection()?.anchorNode?.textContent)).toContain("A task to tick");
  }).toPass();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect.poll(() => fileText(page, "Welcome.md")).toContain("- [ ] A task to tick\n- [ ] ");
  await expect(page.locator(".cm-task")).toHaveCount(2);
  const { caret, text } = await page.evaluate(() => {
    const filled = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent?.includes("A task to tick"))!;
    const walk = document.createTreeWalker(filled, NodeFilter.SHOW_TEXT);
    let node = walk.nextNode()!;
    while (!node.textContent!.includes("A task")) node = walk.nextNode()!;
    const range = document.createRange();
    const at = node.textContent!.indexOf("A task");
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    return { caret: document.querySelector(".cm-cursor-primary")!.getBoundingClientRect().left, text: range.getBoundingClientRect().left };
  });
  expect(Math.abs(caret - text)).toBeLessThan(1.5);
});

test("[[ autocompletes note names", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\nSee [[Orch");
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("Orchid Plan");
  // CodeMirror ignores Enter for 75 ms after the list opens (so a fast typist
  // doesn't accept by accident); pause like a person would.
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  // Typing goes on after the link, not inside its `]]`.
  await page.keyboard.type(" next");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("See [[Orchid Plan]] next");
});

test("an external edit to a note with unsaved changes is merged in, without asking", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.evaluate(() => {
    window.__orchidMock!.latency = 0;
  });
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type(" mine");
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "Added elsewhere.\nSome thoughts that link back to [[Welcome]].\n"));
  await expect(page.locator(".cm-content")).toContainText("Added elsewhere.");
  await expect(page.locator(".cm-content")).toContainText(" mine");
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/^Added elsewhere\.[^]* mine/);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("split view keeps both panes of the same note in sync", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  // Split moves the note; the pane left behind opens it again.
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await openNote(page, "Ideas");
  await expect(page.locator(".cm-content")).toHaveCount(2);
  await page.locator(".cm-content").nth(1).click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type(" synced");
  await expect(page.locator(".cm-content").nth(0)).toContainText("synced");
});

test("new note, rename from disk retitles the tab, close tab", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+n");
  await expect(activeTab(page).getByRole("textbox", { name: "File name" })).toHaveValue("Untitled");
  await expect(tree(page).getByRole("button", { name: "Untitled", exact: true })).toBeVisible();
  await page.keyboard.press("Enter"); // keep the name; on to the text
  await expect(activeTab(page)).toContainText("Untitled");
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.type("Some text so the watcher can recognise the rename.");
  await expect.poll(() => fileText(page, "Untitled.md")).toContain("recognise");
  await page.evaluate(() => window.__orchidMock!.externalRename("Untitled.md", "Fresh.md"));
  await expect(activeTab(page)).toContainText("Fresh");
  await page.getByRole("button", { name: "Close Fresh" }).click();
  await expect(page.getByRole("tab", { name: "New tab" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Go to file/ })).toBeVisible();
});

test("+ opens a new tab with the quick switcher; picking a note fills it, closing it returns", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await expect(activeTab(page)).toHaveText("New tab");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(activeTab(page)).toHaveText("New tab");
  await expect(page.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Close New tab" }).click();
  await expect(activeTab(page)).toContainText("Welcome");
  // ⌘W closes it too.
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(activeTab(page)).toHaveText("New tab");
  await page.keyboard.press("ControlOrMeta+w");
  await expect(activeTab(page)).toContainText("Welcome");
  // ↵ in the switcher opens the note into the New tab.
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await dialog.getByRole("textbox").fill("Ideas");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("region", { name: "Pane" }).getByRole("tab")).toHaveText(["Welcome", "Ideas"]);
});

test("the left sidebar collapses and expands", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(tree(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(tree(page)).toBeVisible();
});

test("⌘N: name the note in its tab, Enter, then write", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+n");
  const title = page.getByRole("textbox", { name: "File name" });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Untitled");
  expect(await title.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!))).toBe("Untitled");
  await page.keyboard.type("Shopping list");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Shopping list");
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.type("eggs");
  await expect.poll(() => fileText(page, "Shopping list.md")).toBe("eggs");
  await expect(tree(page).getByRole("button", { name: "Untitled", exact: true })).toHaveCount(0);
});

test("the tab's Rename renames with link updates; Escape reverts; a clash is refused", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const title = page.getByRole("textbox", { name: "File name" });
  const rename = async () => {
    await activeTab(page).click({ button: "right" });
    await page.getByRole("menu", { name: "Tab" }).getByRole("menuitem", { name: "Rename" }).click();
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Ideas");
  };
  await rename();
  await title.fill("Scrapped");
  await title.press("Escape");
  await expect(title).toHaveCount(0);
  await expect(activeTab(page)).toContainText("Ideas");
  await expect(page.locator(".cm-content")).toBeFocused();
  await rename();
  await title.fill("Welcome");
  await title.press("Enter");
  await expect(page.getByRole("status")).toContainText("“Welcome” already exists");
  await expect(activeTab(page)).toContainText("Ideas");
  await rename();
  await title.fill("Thoughts");
  await title.press("Tab"); // leaving the box saves it too
  await expect(activeTab(page)).toContainText("Thoughts");
  await expect.poll(() => fileText(page, "Welcome.md")).toContain("[[Thoughts]]");
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("textbox").fill("rename note");
  await page.keyboard.press("Enter");
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Thoughts");
});

test("following a link to a missing note opens ⌘O with its name, creating nothing until ⇧↵", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n[[Brand New]]");
  await page.keyboard.press("ControlOrMeta+Enter");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await expect(dialog.getByRole("textbox")).toHaveValue("Brand New");
  await expect(dialog.getByRole("option", { name: "Create “Brand New”" })).toBeVisible();
  await expect(tree(page).getByRole("button", { name: "Brand New", exact: true })).toHaveCount(0);
  await page.keyboard.press("Shift+Enter");
  await expect(activeTab(page)).toContainText("Brand New");
  await expect(tree(page).getByRole("button", { name: "Brand New", exact: true })).toBeVisible();
});

test("a vault that isn't indexed yet fills in as indexing runs", async ({ page }) => {
  await page.goto("/?bigVault=2000");
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(tree(page).getByRole("button", { name: "Generated 19", exact: true })).toBeVisible();
  await tree(page).getByRole("button", { name: "Generated 19", exact: true }).click();
  await expect(tree(page).getByRole("button", { name: "Note 1900", exact: true })).toBeVisible(); // first child; later ones are virtualized out of view
});

test("quitting saves what was just typed", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type(" last words");
  await page.evaluate(() => window.__orchidMock!.quitRequested()); // ⌘Q right away
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.exited)).toBe(true);
  expect(await fileText(page, "Ideas.md")).toContain("last words");
});

test("math renders as MathML with Temml, its styles and font loaded on demand", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const math = page.locator(".cm-math math").first();
  await expect(math).toBeVisible();
  await expect.poll(() => math.evaluate((el) => getComputedStyle(el).fontFamily)).toContain("Latin Modern Math");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some((f) => f.family.includes("Latin Modern Math") && f.status === "loaded");
      }),
    )
    .toBe(true);
});

for (const font of ["system", "source-serif"]) {
  test(`math's lowercase letters are 1.2× as tall as the text's around it (${font} text font)`, async ({ page }) => {
    await page.addInitScript((f) => localStorage.setItem("orchid:hues:font", f), font);
    await openDemo(page);
    await openNote(page, "Welcome");
    const math = page.locator(".cm-math math").first();
    await expect(math).toBeVisible();
    // The ink height of an "x" in the formula's font and size over the line's.
    const heights = () =>
      math.evaluate((el) => {
        const xHeight = (e: Element) => {
          const style = getComputedStyle(e);
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.font = `${style.fontSize} ${style.fontFamily}`;
          return ctx.measureText("x").actualBoundingBoxAscent;
        };
        return [xHeight(el), xHeight(el.parentElement!)];
      });
    // Linux gives ink heights in whole pixels, so there it's right to within one.
    await expect
      .poll(async () => {
        const [formula, text] = await heights();
        return Math.abs(formula - 1.2 * text) / (MAC ? text : 1);
      })
      .toBeLessThan(MAC ? 0.05 : 1);
  });
}

test("a ```mermaid block draws as a diagram at the note's text size; Edit Markdown shows its source", async ({ page }) => {
  await openDemo(page);
  const text = 'Intro\n\n```mermaid\nflowchart LR\n  A[Start] --> B[Docs]\n  click B href "https://example.com"\n```\n\n```mermaid\nflowchart LR\n  A -->\n```\n\nEnd.\n';
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const diagram = editor.locator(".cm-diagram svg.pele");
  await expect(diagram).toContainText("Start");
  // Drawn at 16px in its own units, then scaled: its text is the line's size.
  const sizes = await diagram.evaluate((svg: SVGSVGElement) => [
    (16 * svg.getBoundingClientRect().width) / svg.viewBox.baseVal.width,
    parseFloat(getComputedStyle(svg.closest(".cm-content")!.querySelector(".cm-line")!).fontSize),
  ]);
  expect(sizes[0]).toBeCloseTo(sizes[1], 0);
  // Source Mermaid can't parse stays a code block, marked Error (no message).
  await expect(editor.locator(".cm-diagram")).toHaveCount(1);
  await expect(editor.locator(".cm-codeblock", { hasText: "A -->" })).toBeVisible();
  await expect(editor.locator(".render-error")).toHaveCount(1);
  await expect(editor.locator(".render-error")).toHaveText("Error");
  await expect(editor).not.toContainText("Parse error");
  // A link in it opens in a web tab, not over Orchid's window.
  await diagram.locator("a").click({ modifiers: ["ControlOrMeta"] });
  await expect(page.getByRole("textbox", { name: "Web address" })).toHaveValue(/example\.com/);
  await page.keyboard.press("ControlOrMeta+w");
  // Edit Markdown, on hover, puts the cursor in its code; off its lines, the diagram again.
  await diagram.hover();
  await editor.locator(".cm-diagram").first().getByRole("button", { name: "Edit the diagram's Markdown" }).click();
  await expect(diagram).toHaveCount(0);
  await page.keyboard.type("graph");
  await expect(editor.locator(".cm-line", { hasText: "graphflowchart LR" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await editor.locator(".cm-line", { hasText: "End." }).click();
  await expect(diagram).toContainText("Start");
});

test("a ```manim block draws as its rendered scenes; one that fails stays code, marked Error; Edit shows its code", async ({ page }) => {
  await openDemo(page);
  const text = "Intro\n\n```manim\nclass Circles(Scene):\n    def construct(self):\n        self.play(Create(Circle()))\n```\n\n```manim\nprint(1)\n```\n\nEnd.\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const scene = editor.locator(".cm-scene img");
  await expect(scene).toBeVisible();
  await expect(scene).toHaveAttribute("src", /Circles/);
  await expect(editor.locator(".cm-scene")).toHaveCount(1);
  await expect(editor.locator(".cm-codeblock", { hasText: "print(1)" })).toBeVisible();
  await expect(editor.locator(".render-error")).toHaveText("Error");
  await scene.hover();
  // Its button sits in the scene's top-right corner, not above it.
  const edit = editor.locator(".cm-scene").getByRole("button", { name: "Edit the scene's code" });
  const [button, picture] = [await edit.boundingBox(), await scene.boundingBox()];
  expect(button!.y).toBeGreaterThanOrEqual(picture!.y);
  // On the picture (narrower than the column), not the column's corner.
  expect(button!.x).toBeGreaterThanOrEqual(picture!.x);
  expect(button!.x + button!.width).toBeLessThanOrEqual(picture!.x + picture!.width);
  await edit.click();
  await expect(scene).toHaveCount(0);
  await expect(editor.locator(".cm-line", { hasText: "class Circles(Scene):" })).toBeVisible();
  await editor.locator(".cm-line", { hasText: "End." }).click();
  await expect(scene).toBeVisible();
});

test("one button folds and unfolds every folder in the file tree", async ({ page }) => {
  await openDemo(page);
  await fileAction(page, "Expand all folders");
  await expect(tree(page).getByRole("button", { name: "Orchid Plan" })).toBeVisible();
  await fileAction(page, "Collapse all folders");
  await expect(tree(page).getByRole("button", { name: "Orchid Plan" })).toHaveCount(0);
});

test("a note opened while other stylesheets are still loading has its own styles", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  const held: string[] = [];
  // Loaded in the background once the app is up; no note waits for them.
  await page.route(/(ModalSearch|QuickSwitcher|Marked|CommandPalette)-[^/]*\.css/, async (route) => {
    held.push(route.request().url());
    await released;
    await route.continue();
  });
  await openDemo(page);
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await openNote(page, "Welcome");
  await expect(page.locator(".cm-scroller").first()).toHaveCSS("display", "flex", { timeout: 2000 });
  release();
  // And they apply once they're in.
  await page.keyboard.press("ControlOrMeta+p");
  await expect(page.getByRole("textbox", { name: "Command" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].filter((l) => l.sheet?.media.mediaText !== "all" && l.media === "not all").length)).toBe(0);
});

test("a right-click near the window's bottom-right corner opens the menu up and to the left, all of it in view", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const viewport = page.viewportSize()!;
  await page.mouse.click(viewport.width - 10, viewport.height - 10, {
    button: "right",
  });
  const menu = page.getByRole("menu", { name: "Editor" });
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  await expect(page.getByRole("menuitem", { name: "Paste" })).toBeInViewport({ ratio: 1 });
});

test("the vault picker shows folder paths and lets you reopen and remove recent vaults", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.menu("close-vault"));
  const recent = page.getByRole("list", { name: "Recent vaults" });
  const vault = recent.getByRole("button", { name: /^Demo Vault/ });
  await expect(vault.getByText("/mock/Demo Vault", { exact: true })).toBeVisible();
  await vault.click();
  await expect(page.getByRole("navigation", { name: "Files" })).toBeVisible();
  await page.evaluate(() => window.__orchidMock!.menu("close-vault"));
  await page.getByRole("button", { name: "Remove Demo Vault from the list" }).click();
  await expect(recent).toBeHidden();
  await expect(page.getByRole("heading", { name: "No recent vaults" })).toBeVisible();
});

test("a selection across lines stays within the text column", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  const line = page.locator(".cm-line").first();
  const textLeft = await line.evaluate((el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft));
  const textRight = await line.evaluate((el) => el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight));
  const rects = await page.locator(".cm-selectionBackground").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  expect(rects.length).toBeGreaterThan(1);
  for (const r of rects) {
    expect(r.left).toBeGreaterThanOrEqual(textLeft - 1);
    expect(r.right).toBeLessThanOrEqual(textRight + 1);
  }
});

test("clicking a heading puts the cursor there though the line that was raw above it re-renders", async ({ page }) => {
  const long =
    "[[courses/APTS/Statistical inference (2025-26)/Extra/Course information|Course information]] · [[courses/APTS/Statistical inference (2025-26)/Extra/Links|Links]]";
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), `# Ideas\n\n${long}\n\n## Extra\n\n${long}\n`);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  // Put the cursor on the first link line, so it shows raw (and wraps).
  const raw = (await editor.locator(".cm-line", { hasText: "Links" }).first().boundingBox())!;
  await page.mouse.click(raw.x + raw.width - 5, raw.y + 5);
  const heading = (await editor.locator(".cm-h2").boundingBox())!;
  const x = heading.x + 20;
  const y = heading.y + heading.height - 8;
  // A click with the hand moving a pixel, as on a trackpad.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 1);
  await page.mouse.up();
  const caret = await page.evaluate(() => {
    const s = getSelection()!;
    return {
      collapsed: s.isCollapsed,
      heading: !!(s.focusNode instanceof Element ? s.focusNode : s.focusNode?.parentElement)?.closest(".cm-h2"),
    };
  });
  expect(caret).toEqual({ collapsed: true, heading: true });
  await expect(editor.locator(".cm-h2")).toHaveText("## Extra");
});

test("rendered math's TeX opens from its <> button (a block) or a click (in a line); reading view leaves it drawn", async ({ page }) => {
  await openDemo(page);
  const text = "# Maths\n\nBefore $a+b$ after.\n\n$$\nx^2 + y^2\n$$\n\nEnd.\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const caretLine = () => page.evaluate(() => {
    const node = getSelection()!.focusNode!;
    return (node instanceof Element ? node : node.parentElement)!.closest(".cm-line")!.textContent;
  });
  // Display maths: a click leaves it drawn; its button shows the source, the
  // cursor on its first line of TeX.
  await editor.locator(".cm-math-block").click();
  await expect(editor.locator(".cm-math-block")).toHaveCount(1);
  await editor.locator(".cm-math-block").hover();
  await editor.getByRole("button", { name: "Edit the TeX" }).click();
  await expect(editor.locator(".cm-math-block")).toHaveCount(0);
  await expect(editor).toContainText("x^2 + y^2");
  expect(await caretLine()).toBe("x^2 + y^2");
  await page.keyboard.type("z");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("$$\nzx^2 + y^2\n$$");
  // Inline maths: the cursor goes just past its `$`.
  await editor.locator(".cm-line", { hasText: "End." }).click();
  await expect(editor.locator(".cm-math-block")).toHaveCount(1);
  await editor.locator("span.cm-math").click();
  await page.keyboard.type("c");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("Before $ca+b$ after.");
  // Reading view: a click changes nothing.
  await editor.locator(".cm-line", { hasText: "End." }).click();
  await page.keyboard.press("ControlOrMeta+e");
  await editor.locator(".cm-math-block").click();
  await expect(editor.locator(".cm-math-block")).toHaveCount(1);
});

test("clicks below rendered properties, tables and math land on the line clicked", async ({ page }) => {
  await openDemo(page);
  const text =
    "---\ntitle: Inference\ntags:\n  - course\n---\n\n# Statistical inference\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n$$\nx^2\n$$\n\n## Extra\n\nEnd.\n";
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), text);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await expect(editor.locator(".cm-table-wrap")).toBeVisible();
  await expect(editor.locator(".cm-math-block")).toBeVisible();
  const end = (await editor.locator(".cm-line", { hasText: "End." }).boundingBox())!;
  for (const cls of [".cm-h1", ".cm-h2"]) {
    await page.mouse.click(end.x + 5, end.y + 5);
    const line = (await editor.locator(cls).boundingBox())!;
    // Low in the line, where an offset in CodeMirror's line positions shows first.
    await page.mouse.click(line.x + 60, line.y + line.height * 0.85);
    const onLine = await page.evaluate((c) => {
      const node = getSelection()!.focusNode!;
      return !!(node instanceof Element ? node : node.parentElement)?.closest(c);
    }, cls);
    expect(onLine, cls).toBe(true);
  }
});

for (const [kind, path, name] of [
  ["note", "Multi.md", "Multi"],
  ["source file", "multi.py", "multi.py"],
]) {
  test(`in a ${kind}, ⌥⌘↓ adds cursors below and typing goes to each; esc goes back to one`, async ({ page }) => {
    await openDemo(page);
    await page.evaluate(([p]) => window.__orchidMock!.createNote(p, "one\ntwo\nthree"), [path]);
    await tree(page).getByRole("button", { name, exact: true }).click();
    const editor = page.locator(".cm-content").first();
    await editor.getByText("one").click();
    await page.keyboard.press("Home");
    await page.keyboard.press("ControlOrMeta+Alt+ArrowDown");
    await page.keyboard.press("ControlOrMeta+Alt+ArrowDown");
    await page.keyboard.type("x ");
    await expect.poll(() => fileText(page, path)).toBe("x one\nx two\nx three");
    await page.keyboard.press("Escape");
    await page.keyboard.type("y");
    await expect.poll(() => fileText(page, path)).toBe("x one\nx two\nx ythree");
  });
}

test("selected code lines show as one block (the last line's highlight reaches the right edge); in text it stops at the last character", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Sel.md", "Intro\n\n```python\ndef fib(n):\n    return a\n```\n\nAfter"));
  await tree(page).getByRole("button", { name: "Sel", exact: true }).click();
  await page.locator(".cm-content").first().getByText("Intro").click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  const edges = () =>
    page.evaluate(() => {
      const rects = [...document.querySelectorAll(".cm-selectionBackground")].map((e) => e.getBoundingClientRect());
      const right = Math.max(...rects.map((r) => r.right));
      const bottom = Math.max(...rects.map((r) => r.bottom));
      // The right edge of the lowest highlighted row.
      return {
        right,
        lastRowRight: Math.max(...rects.filter((r) => r.bottom === bottom).map((r) => r.right)),
      };
    });
  await expect
    .poll(async () => {
      const e = await edges();
      return e.lastRowRight === e.right;
    })
    .toBe(true);
  // A selection inside one line still ends where it ends.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await expect
    .poll(async () => {
      const e = await edges();
      return e.right < 700;
    })
    .toBe(true);
  // Lines of text, from the empty line above: the last one's highlight ends after its text.
  await page.locator(".cm-content").first().getByText("After").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await expect
    .poll(async () => {
      const e = await edges();
      return e.lastRowRight < e.right - 200;
    })
    .toBe(true);
});

test("a note embed opens its note on ⌘-click, at the heading it names", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    window.__orchidMock!.createNote("Target note.md", "# First\n\none\n\n# Second section\n\ntwo");
    window.__orchidMock!.createNote("Embeds.md", "intro\n\n![[Target note]]\n\n![[Target note#Second section]]\n");
  });
  await tree(page).getByRole("button", { name: "Embeds", exact: true }).click();
  await page.locator(".cm-embed-note", { hasText: "Second section" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Target note");
  // The cursor is in that heading's text, the heading still drawn as one:
  // typing goes into it.
  const heading = page.locator(".cm-line", { hasText: "Second section" });
  await expect(heading).toHaveText("Second section");
  await page.keyboard.type("The ");
  await expect(heading).toHaveText("# The Second section");
});

test("Show unused images lists images no note uses; Delete all trashes them", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    await m.createNote("assets/old screenshot.png", "png");
    await m.createNote("scans/paper.pdf", "%PDF");
  });
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog").getByRole("textbox").fill("unused images");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("1 unused image");
  // Only images count as unused (not the PDF).
  await expect(dialog).toContainText("old screenshot");
  await expect(dialog).not.toContainText("paper.pdf");
  await dialog.getByRole("button", { name: "Delete all" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tree(page).getByRole("button", { name: "old screenshot.png" })).toHaveCount(0);

  // Run again with none left: a toast says so.
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("dialog").getByRole("textbox").fill("unused images");
  await page.keyboard.press("Enter");
  await expect(page.getByText("No unused images")).toBeVisible();
});

test("list items don't move when their text is clicked", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(
    (t) => window.__orchidMock!.externalWrite("Ideas.md", t),
    "Intro\n\n- Bullet\n  - Nested\n    - Third level\n- [ ] Task item\n\nAfter.\n",
  );
  await openNote(page, "Ideas");
  await page.locator(".cm-line", { hasText: "After." }).click();
  const xs = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".cm-line")].map((l) => {
        const r = document.createRange();
        r.selectNodeContents(l);
        return Math.round(r.getClientRects()[0]?.left ?? 0) + ":" + Math.round(l.getBoundingClientRect().height);
      }),
    );
  const before = await xs();
  for (const text of ["Nested", "Third level", "Task item"]) {
    await page.locator(".cm-line", { hasText: text }).click({ position: { x: 260, y: 10 } });
    expect(await xs()).toEqual(before);
  }
});

test("a selection in a short note follows its text when the text size changes", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Math.md", "Intro line.\n\n$f(x) = 4x + 5$\n\nAfter.\n"));
  await openNote(page, "Math");
  const line = page.locator(".cm-line", { hasText: "Intro line." });
  await line.click({ clickCount: 3 });
  const where = async () => {
    const [text, mark] = [(await line.boundingBox())!, (await page.locator(".cm-selectionBackground").first().boundingBox())!];
    return Math.abs(text.y + text.height / 2 - (mark.y + mark.height / 2));
  };
  expect(await where()).toBeLessThan(3);
  // Settings → Appearance → Font size, larger then smaller.
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByRole("tab", { name: "Appearance" }).click();
  const slider = page.getByRole("slider", { name: "Text font size" });
  for (const size of ["22", "13"]) {
    await slider.evaluate((el: HTMLInputElement, v) => {
      el.value = v;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, size);
    await expect.poll(where).toBeLessThan(3);
  }
});

test("a click anywhere on a list line leaves its text where it is", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Still.md", "Intro\n\n3. Third\n10. Tenth\n\n- Dash\n  - Under\n\n1. One\n   1. Inner\n\n- [ ] Task\n\n> Quoted\n>> Deeper\n> - Listed\n\n> [!note] Titled\n> Boxed\n"));
  await openNote(page, "Still");
  for (const text of ["Third", "Tenth", "Dash", "Under", "Inner", "Task", "Quoted", "Deeper", "Listed", "Boxed"]) {
    const line = page.locator(".cm-line", { hasText: text });
    const left = () => line.evaluate((el, t) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const at = n.textContent!.indexOf(t);
        if (at < 0) continue;
        const r = document.createRange();
        r.setStart(n, at);
        r.setEnd(n, at + 1);
        return r.getBoundingClientRect().left;
      }
      return -1;
    }, text);
    await page.locator(".cm-line", { hasText: "Intro" }).click();
    const before = await left();
    expect(before).toBeGreaterThan(0);
    await line.click({ position: { x: 8, y: 8 } });
    if (text === "Task") await line.locator(".task-box").click();
    await page.keyboard.press("Home");
    expect(await left()).toBeCloseTo(before, 1);
    await page.keyboard.press("End");
    expect(await left()).toBeCloseTo(before, 1);
  }
  // As typed: the number is text like any other.
  await expect(page.locator(".cm-line", { hasText: "Third" })).toHaveText("3. Third");
  await expect(page.locator(".cm-line", { hasText: "Dash" })).toHaveText("- Dash");
  await expect(page.locator(".cm-line", { hasText: "Inner" })).toHaveText("1. Inner");
});

test("a quote's > shows on the cursor's line only, wherever in it the click lands", async ({ page }) => {
  await openDemo(page);
  const doc = "## Heading\n\n- Bullet\n\n> Quote\n> - Nested";
  await page.evaluate(t => window.__orchidMock!.externalWrite("Ideas.md", t), doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  for (const [text, raw] of [["Quote", "> Quote"], ["Nested", "> - Nested"]]) {
    const line = editor.locator(".cm-line", { hasText: text });
    await expect(line).toHaveText(raw);
    await expect(line.locator(".cm-quote-mark-on")).toHaveCount(0);
    for (const x of [3, 90]) {
      await line.click({ position: { x, y: 12 } });
      await expect(line.locator(".cm-quote-mark-on")).toHaveCount(1);
      await expect(editor.locator(".cm-quote-mark-on")).toHaveCount(1);
    }
    await editor.locator(".cm-line").first().click();
  }
  expect(await fileText(page, "Ideas.md")).toBe(doc);
});

test("code fences and callout markers edit independently of their contents", async ({ page }) => {
  await openDemo(page);
  const doc = "Intro\n\n```python\nprint(42)\n```\n\n> [!note] Custom title\n> Body";
  await page.evaluate(t => window.__orchidMock!.externalWrite("Ideas.md", t), doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const fences = editor.locator(".cm-fence");
  await editor.locator(".cm-line", { hasText: "print(42)" }).click();
  await expect(editor.locator(".cm-fence-hidden")).toHaveCount(2);
  for (const i of [0, 1]) {
    await fences.nth(i).locator(".cm-fence-hidden").click();
    await expect(fences.nth(i).locator(".cm-fence-hidden")).toHaveCount(0);
    await expect(fences.nth(1 - i).locator(".cm-fence-hidden")).toHaveCount(1);
  }
  const title = editor.locator(".cm-callout-title");
  await title.click();
  await expect(title).toHaveText("> Custom title");
  await title.locator(".cm-callout-mark").click();
  await expect(title).toHaveText("> [!note] Custom title");
  await editor.locator(".cm-callout", { hasText: "Body" }).click();
  await expect(title).toHaveText("> Custom title");
  await expect(editor.locator(".cm-fence-hidden")).toHaveCount(2);
});

test("imported superscript footnotes preview and jump both ways", async ({ page }) => {
  await openDemo(page);
  const doc = "Report.<sup>2</sup>\n\n" + "Paragraph\n\n".repeat(70) + "<sup>2</sup><https://example.org/report>";
  await page.evaluate(t => window.__orchidMock!.externalWrite("Ideas.md", t), doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const ref = editor.locator(".cm-footnote-ref").first();
  await ref.hover();
  // The popup is only the footnote's text, with no "Footnote 2" above it.
  await expect(page.locator(".cm-reference-preview")).toHaveText("https://example.org/report");
  await ref.click({ modifiers: ["ControlOrMeta"] });
  const back = editor.locator(".cm-footnote-ref").last();
  await expect(back).toBeInViewport();
  await back.click({ modifiers: ["ControlOrMeta"] });
  await expect(ref).toBeInViewport();
  await expect(editor).not.toContainText("<sup>");
  expect(await fileText(page, "Ideas.md")).toBe(doc);
});

test("figure and equation jumps return to the clicked occurrence", async ({ page }) => {
  await openDemo(page);
  const gap = "Paragraph\n\n".repeat(65);
  const doc = "First Figure F.1.2 and (E.2.3).\n\n" + gap +
    "Second Figure [F1.2](#) and (E.2.3).\n\n" + gap +
    "**Figure F.1.2:** Example\n\n" + gap + "$$x=1 \\quad (\\text{E.2.3})$$";
  await page.evaluate(t => window.__orchidMock!.externalWrite("Ideas.md", t), doc);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  const scroller = page.locator(".cm-editor .cm-scroller").first();
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight / 3; });
  const second = editor.locator(".cm-line", { hasText: "Second" });
  await second.locator("[data-cross-reference='F1.2']").click({ modifiers: ["ControlOrMeta"] });
  const caption = editor.locator(".cm-line", { hasText: "Example" }).locator("[data-cross-reference='F1.2']");
  await expect(caption).toBeInViewport();
  await caption.click({ modifiers: ["ControlOrMeta"] });
  await expect(second).toBeInViewport();
  await second.locator("[data-cross-reference='E2.3']").click({ modifiers: ["ControlOrMeta"] });
  const formula = editor.locator(".cm-equation-return");
  await expect(formula).toBeInViewport();
  await formula.click({ modifiers: ["ControlOrMeta"] });
  await expect(second).toBeInViewport();
  expect(await fileText(page, "Ideas.md")).toBe(doc);
});

test("⌘F straight after typing still tidies the note, and find works", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.insertText("\nfirst\n# Head\nafter");
  await page.keyboard.press("ControlOrMeta+f");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("first\n\n# Head\n\nafter");
  await page.keyboard.type("Head");
  await expect(page.locator(".cm-searchMatch")).toHaveCount(1);
  expect(errors).toEqual([]);
});
