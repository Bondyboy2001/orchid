import { expect, test } from "@playwright/test";
import { activeTab, DOC_END, fileText, MAC, newEmptyTab, openDemo, openNote, REVEAL, scrollTo, tree } from "./helpers";

test("⌘O quick switcher opens a note (found by its name or its folder), or creates one with ⇧↵", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+o");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await dialog.getByRole("textbox").fill("projects");
  await expect(dialog.getByRole("option").first()).toContainText("Orchid Plan");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await page.keyboard.press("ControlOrMeta+o");
  await dialog.getByRole("textbox").fill("Fresh idea");
  await expect(dialog.getByRole("option", { name: "Create “Fresh idea”" })).toHaveAttribute("aria-selected", "false");
  // With nothing found ↵ leaves no stray note.
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => window.__orchidMock!.readNote("Fresh idea.md").then(() => true, () => false))).toBe(false);
  await page.keyboard.press("Shift+Enter");
  await expect(activeTab(page)).toContainText("Fresh idea");
  await expect(tree(page).getByRole("button", { name: "Fresh idea", exact: true })).toBeVisible();
});

test("⌘O: ⇧↵ creates a note even when others match fuzzily", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+o");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await dialog.getByRole("textbox").fill("Plan");
  await expect(dialog.getByRole("option").first()).toContainText("Orchid Plan");
  await expect(dialog.getByRole("option").last()).toContainText("Create “Plan”");
  await expect(dialog).toContainText("⇧↵");
  await page.keyboard.press("Shift+Enter");
  await expect(activeTab(page)).toContainText(/^Plan/);
  await expect(tree(page).getByRole("button", { name: "Plan", exact: true })).toBeVisible();
});

test("search finds text, highlights it, and opens the note at the match", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByRole("searchbox", { name: "Search vault" }).fill("native-feeling");
  const result = page.getByRole("region", { name: "Search" }).getByRole("list").getByRole("button").first();
  await expect(result).toContainText("Orchid Plan");
  await expect(result.locator("mark")).toHaveText("native-feeling");
  await result.click();
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await expect(page.locator(".cm-line", { hasText: "Fast, native-feeling notes." })).toBeInViewport();
});

test("search's match case and regex options scan the notes' text", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+Shift+F");
  const panel = page.getByRole("region", { name: "Search" });
  const box = page.getByRole("searchbox", { name: "Search vault" });
  await panel.getByRole("button", { name: "Regex" }).click();
  await expect(panel.getByRole("button", { name: "Regex" })).toHaveAttribute("aria-pressed", "true");
  await expect(box).toBeFocused();
  await box.fill("Fast, native-\\w+ notes");
  const result = panel.getByRole("list").getByRole("button").first();
  await expect(result).toContainText("Orchid Plan");
  await expect(result.locator("mark")).toHaveText("Fast, native-feeling notes");
  await panel.getByRole("button", { name: "Match case" }).click();
  await box.fill("fast, native-\\w+ notes");
  await expect(panel).toContainText("No matches");
  await box.fill("(");
  await expect(panel).toContainText("Invalid regex");
});

test("search keeps its query and results when switching to Files and back", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByRole("searchbox", { name: "Search vault" }).fill("native-feeling");
  const results = page.getByRole("region", { name: "Search" }).getByRole("list").getByRole("button");
  await expect(results.first()).toContainText("Orchid Plan");
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(tree(page)).toBeVisible();
  await page.getByRole("tab", { name: "Search" }).click();
  await expect(page.getByRole("searchbox", { name: "Search vault" })).toHaveValue("native-feeling");
  await expect(results.first()).toContainText("Orchid Plan");
});

test("the outline is a tab in the left sidebar; it follows typing and jumps to headings", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  await expect(outline).toContainText("Welcome to Orchid");
  await page.getByRole("tab", { name: "Files" }).click();
  // Not the note's title: leaving the note for the outline would lint that away.
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "# Some ideas\n\nSome thoughts.\n"));
  await openNote(page, "Ideas");
  await page.getByRole("tab", { name: "Outline" }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("\n## Typed heading");
  await expect(outline.getByRole("button", { name: "Typed heading" })).toBeVisible();
  const first = page.locator(".cm-line").first();
  await expect(first).not.toContainText("# Some ideas"); // rendered: the cursor is elsewhere
  await outline.getByRole("button", { name: "Some ideas", exact: true }).click();
  // The cursor went to it, into its text, the heading still drawn as one;
  // typing goes into the heading.
  await expect(first).toHaveText("Some ideas");
  await page.keyboard.type("More ");
  await expect(first).toHaveText("# More Some ideas");
});

test("⌘[ and ⌘] (and the mouse's back and forward buttons) retrace followed links", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.locator(".cm-wikilink", { hasText: "the plan" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await page.keyboard.press("ControlOrMeta+[");
  await expect(activeTab(page)).toContainText("Welcome");
  await page.keyboard.press("ControlOrMeta+]");
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await page.evaluate(() => window.dispatchEvent(new MouseEvent("mouseup", { button: 3 })));
  await expect(activeTab(page)).toContainText("Welcome");
  await page.evaluate(() => window.dispatchEvent(new MouseEvent("mouseup", { button: 4 })));
  await expect(activeTab(page)).toContainText("Orchid Plan");
});

test("going back returns to where the note was scrolled", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    const lines = Array.from({ length: 120 }, (_, i) => `filler line ${i}`).join("\n");
    await m.createNote("Long.md", `# Long\n${lines}\n[[Ideas]] near the bottom\nlast line`);
  });
  await openNote(page, "Long");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await expect(page.locator(".cm-line", { hasText: "filler line 0" }).first()).not.toBeInViewport();
  await page.locator(".cm-wikilink", { hasText: "Ideas" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Ideas");
  await page.keyboard.press("ControlOrMeta+[");
  await expect(activeTab(page)).toContainText("Long");
  await expect(page.locator(".cm-wikilink", { hasText: "Ideas" })).toBeInViewport();
  await expect(page.locator(".cm-line", { hasText: "filler line 0" }).first()).not.toBeInViewport();
});

test("file tree: a rename that clashes keeps the box open with the typed name; a clashing move says so in a toast", async ({ page }) => {
  await openDemo(page);
  const t = tree(page);
  await t.getByRole("button", { name: "Ideas", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const input = page.getByRole("textbox", { name: "New name for Ideas" });
  await input.fill("welcome");
  await input.press("Enter");
  await expect(page.getByRole("status")).toContainText("“Welcome” already exists.");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("welcome");
  await input.fill("Thoughts");
  await input.press("Enter");
  await expect(t.getByRole("button", { name: "Thoughts", exact: true })).toBeVisible();

  await page.evaluate(() => window.__orchidMock!.createNote("Projects/Thoughts.md", ""));
  await t.getByRole("button", { name: "Thoughts", exact: true }).dragTo(t.getByRole("button", { name: "Projects", exact: true }));
  await expect(page.getByRole("status")).toContainText("“Thoughts” already exists in Projects.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await fileText(page, "Thoughts.md")).toContain("Welcome");
});

test("new folder from the toolbar selects the name and Escape keeps the folder", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "New folder", exact: true }).click();
  const input = tree(page).getByRole("textbox", { name: "New name for Untitled folder" });
  await expect(input).toBeFocused();
  await page.keyboard.type("Draft");
  await expect(input).toHaveValue("Draft");
  await page.keyboard.press("Escape");
  await expect(tree(page).getByRole("button", { name: "Untitled folder", exact: true })).toBeFocused();
});

test("file tree: rename, new folder, move by drag, delete after asking", async ({ page }) => {
  await openDemo(page);
  const t = tree(page);
  await t.getByRole("button", { name: "Ideas", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const input = page.getByRole("textbox", { name: "New name for Ideas" });
  await input.fill("Thoughts");
  await input.press("Enter");
  await expect(t.getByRole("button", { name: "Thoughts", exact: true })).toBeVisible();
  expect(await fileText(page, "Welcome.md")).toContain("[[Thoughts]]");

  await t.click({ button: "right", position: { x: 40, y: 400 } });
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const folder = t.getByRole("textbox", { name: "New name for Untitled folder" });
  await expect(folder).toBeFocused();
  await page.keyboard.type("Archive");
  await page.keyboard.press("Enter");
  await expect(t.getByRole("button", { name: "Archive", exact: true })).toBeVisible();

  await t.getByRole("button", { name: "Thoughts", exact: true }).dragTo(t.getByRole("button", { name: "Archive", exact: true }));
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.readNote("Archive/Thoughts.md").then((n) => n.text))).toContain("Ideas");

  await t.getByRole("button", { name: "Welcome", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  // Orchid's own dialog, not the system's: esc keeps the note, ↵ trashes it.
  const ask = page.getByRole("alertdialog", { name: "Delete note? Welcome" });
  await expect(ask.getByRole("button", { name: "Delete" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(t.getByRole("button", { name: "Welcome", exact: true })).toBeVisible();
  await t.getByRole("button", { name: "Welcome", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(ask.getByRole("button", { name: "Delete" })).toBeFocused();
  // ↵ goes ahead even when focus has left the dialog's buttons.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press("Enter");
  await expect(t.getByRole("button", { name: "Welcome", exact: true })).toHaveCount(0);
});

test("open tabs come back when the vault is reopened", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  // Split moves Ideas right; the left pane takes Welcome.
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(page.getByRole("region", { name: "Pane" })).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { selected: true })).toContainText("Welcome");
  await expect(page.getByRole("region", { name: "Pane" }).nth(1).getByRole("tab", { selected: true })).toContainText("Ideas");
});

test("a vault folder that disappears shows a notice until it comes back", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => {
    const m = window.__orchidMock!;
    m.available = false;
    m.emit({ type: "error", message: "folder missing" });
  });
  await expect(page.getByRole("alertdialog", { name: "Vault unavailable" })).toBeVisible();
  await page.evaluate(() => {
    window.__orchidMock!.available = true;
  });
  await expect(page.getByRole("alertdialog", { name: "Vault unavailable" })).toHaveCount(0, { timeout: 6000 });
});

test("returning to a tab doesn't jump back to an old link target", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    const lines = Array.from({ length: 120 }, (_, i) => `filler line ${i}`).join("\n");
    await m.createNote("Long.md", `# Long\n${lines}\n## Target section\nhere`);
    m.externalWrite("Ideas.md", "See:\n\n[[Long#Target section]]");
  });
  await openNote(page, "Ideas");
  await page.locator(".cm-wikilink", { hasText: "Long#Target section" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Long");
  await expect(page.locator(".cm-h2", { hasText: "Target section" })).toBeInViewport();
  await scrollTo(page, 0);
  await expect(page.locator(".cm-line", { hasText: "filler line 0" }).first()).toBeInViewport();
  await page.keyboard.press("ControlOrMeta+t"); // a new tab, under the quick switcher
  await page.getByRole("textbox", { name: "Note name" }).fill("Welcome");
  await expect(page.getByRole("dialog", { name: "Quick switcher" }).getByRole("option").first()).toContainText("Welcome");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Welcome");
  await page.getByRole("region", { name: "Pane" }).getByRole("tab").filter({ hasText: "Long" }).getByRole("button").first().click();
  await expect(page.locator(".cm-line", { hasText: "filler line 0" }).first()).toBeInViewport();
  await expect(page.locator(".cm-line", { hasText: "Target section" })).not.toBeInViewport();
});

test("dropping a file onto a file (or itself) keeps it in that file's folder", async ({ page }) => {
  await openDemo(page);
  const t = tree(page);
  await t.getByRole("button", { name: "Projects", exact: true }).click();
  const plan = t.getByRole("button", { name: "Orchid Plan", exact: true });
  await plan.dragTo(plan);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__orchidMock!.readNote("Projects/Orchid Plan.md").then(() => "still there"))).toBe("still there");
  await t.getByRole("button", { name: "Ideas", exact: true }).dragTo(plan);
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.readNote("Projects/Ideas.md").then(() => true, () => false))).toBe(true);
});

test("dragging onto a closed folder opens it; Escape cancels the drag", async ({ page }) => {
  await openDemo(page);
  const t = tree(page);
  const box = async (name: string) => (await t.getByRole("button", { name, exact: true }).boundingBox())!;
  const ideas = await box("Ideas");
  const projects = await box("Projects");

  await page.mouse.move(ideas.x + 20, ideas.y + 10);
  await page.mouse.down();
  await page.mouse.move(projects.x + 20, projects.y + 10, { steps: 5 });
  await expect(t.getByRole("button", { name: "Orchid Plan", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__orchidMock!.readNote("Ideas.md").then(() => true, () => false))).toBe(true);

  const again = await box("Ideas");
  await page.mouse.move(again.x + 20, again.y + 10);
  await page.mouse.down();
  await page.mouse.move(projects.x + 20, projects.y + 10, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.readNote("Projects/Ideas.md").then(() => true, () => false))).toBe(true);
});

test("shift-click selects a range that moves and deletes together", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Zeta.md", "z"));
  const t = tree(page);
  const row = (name: string) => t.getByRole("button", { name, exact: true });
  const exists = (path: string) => page.evaluate((p) => window.__orchidMock!.readNote(p).then(() => true, () => false), path);

  await row("Ideas").click();
  await row("Welcome").click({ modifiers: ["Shift"] });
  await expect(t.locator(".row.picked")).toHaveCount(2);
  // A shift-click selects without opening.
  await expect(activeTab(page)).toContainText("Ideas");

  await row("Welcome").dragTo(row("Projects"));
  await expect.poll(() => exists("Projects/Ideas.md")).toBe(true);
  await expect.poll(() => exists("Projects/Welcome.md")).toBe(true);
  await expect(t.locator(".row.picked")).toHaveCount(0);

  // A range over an open folder deletes the folder once, with its contents.
  await row("Projects").click();
  await row("Zeta").click({ modifiers: ["Shift"] });
  await row("Zeta").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete \d+ items$/ }).click();
  await page.getByRole("alertdialog", { name: /^Delete \d+ items\? / }).getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => exists("Zeta.md")).toBe(false);
  expect(await exists("Projects/Ideas.md")).toBe(false);
});

test("a clicked link opens its note in a new tab; the ‹ › buttons go back and forward", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const back = page.getByRole("button", { name: "Back", exact: true });
  const forward = page.getByRole("button", { name: "Forward", exact: true });
  await expect(back).toBeDisabled();
  await expect(forward).toBeDisabled();
  const ideas = page.locator(".cm-content .cm-wikilink", { hasText: "Ideas" });
  await ideas.click();
  await expect(page.locator(".cm-content").first()).toContainText("[[Ideas]]");
  await expect(activeTab(page)).toContainText("Welcome");
  await page.keyboard.press("ArrowUp");
  await ideas.click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("Ideas");
  const tabs = page.getByRole("region", { name: "Pane" }).first().getByRole("tab");
  await expect(tabs).toHaveCount(2); // Welcome stays open
  await expect(back).toBeEnabled();
  await back.click();
  await expect(activeTab(page)).toContainText("Welcome");
  await expect(tabs).toHaveCount(2);
  await expect(forward).toBeEnabled();
  await forward.click();
  await expect(activeTab(page)).toContainText("Ideas");
});

test("the outline answers the pointer everywhere down it: no gaps between entries, and no tooltip repeating a heading", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("# Top\n\n## Alpha\n\n## Beta\n\n## Gamma\n\n## Delta\n");
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  const headings = outline.locator("button.heading");
  await expect(headings).toHaveCount(5);
  for (const heading of await headings.all()) await expect(heading).not.toHaveAttribute("title");
  const [first, last] = [(await headings.first().boundingBox())!, (await headings.last().boundingBox())!];
  const x = first.x + 20;
  const missed: number[] = [];
  await page.mouse.move(0, 0);
  const rest = await headings.evaluateAll((all) => all.map((el) => getComputedStyle(el).color));
  for (let y = Math.ceil(first.y) + 1; y < last.y + last.height - 1; y += 2) {
    await page.mouse.move(x, y);
    const lit = await page.evaluate(({ x, y, rest }) => {
      const heading = document.elementFromPoint(x, y)?.closest("li")?.querySelector(".heading");
      return !!heading && !rest.includes(getComputedStyle(heading).color);
    }, { x, y, rest });
    if (!lit) missed.push(y);
  }
  expect(missed).toEqual([]);
});

test("outline headings start folded under the title; clicking one unfolds it, or all at once", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("# Top\n\n## Alpha\n\n### Alpha one\n\n## Beta\n\n### Beta one\n");
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  const alpha = outline.getByRole("button", { name: "Alpha", exact: true });
  // The title stays open and never folds; the sections under it start folded.
  await expect(outline.getByRole("button", { name: "Top", exact: true })).not.toHaveAttribute("aria-expanded");
  await expect(alpha).toHaveAttribute("aria-expanded", "false");
  await expect(outline.getByRole("button", { name: "Alpha one" })).toHaveCount(0);
  await expect(outline.getByRole("button", { name: "Beta one" })).toHaveCount(0);
  // Clicking a heading unfolds it and moves the cursor there, which the outline marks.
  await alpha.click();
  await expect(alpha).toHaveAttribute("aria-expanded", "true");
  await expect(outline.getByRole("button", { name: "Alpha one" })).toBeVisible();
  await expect(outline.getByRole("button", { name: "Beta one" })).toHaveCount(0);
  await expect(outline.locator("li.here")).toHaveText("Alpha");
  await outline.getByRole("button", { name: "Collapse all headings" }).click();
  await expect(outline.getByRole("button", { name: "Alpha one" })).toHaveCount(0);
  await expect(alpha).toBeVisible();
  await outline.getByRole("button", { name: "Expand all headings" }).click();
  await expect(outline.getByRole("button", { name: "Alpha one" })).toBeVisible();
  await expect(outline.getByRole("button", { name: "Beta one" })).toBeVisible();
  // A click on an open heading folds it.
  await alpha.click();
  await expect(outline.getByRole("button", { name: "Alpha one" })).toHaveCount(0);
  await expect(outline.getByRole("button", { name: "Beta one" })).toBeVisible();
});

test("an orchid://open link from another app opens its note; a broken one says why", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.requestOpen({ vault: "/mock/Demo Vault", path: "Projects/Orchid Plan.md" }));
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await expect(tree(page).getByRole("button", { name: "Orchid Plan", exact: true })).toBeVisible();
  await page.evaluate(() => window.__orchidMock!.requestOpen({ kind: "notFound", message: "/x/gone.md" }));
  await expect(page.getByRole("status")).toHaveText("Couldn't open the link: Not found: /x/gone.md");
});

test("a tab's right-click menu opens its file in a new window, or closes it", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await activeTab(page).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Tab" });
  await menu.getByRole("menuitem", { name: "Open in new window" }).click();
  await expect(menu).toBeHidden();
  expect(await page.evaluate(() => window.__orchidMock!.windows)).toEqual(["Ideas.md"]);
  await activeTab(page).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Close tab" }).click();
  await expect(page.getByRole("tab", { name: /Ideas/ })).toHaveCount(0);
});

test("an empty pane's own New tab drags too: onto a side, another bar, or out of the window", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  // Split from an empty tab: it moves to a pane beside.
  await newEmptyTab(page);
  await page.keyboard.press("ControlOrMeta+\\");
  // Ideas | (empty): the empty pane's tab has no ×, but drags.
  await expect(panes).toHaveCount(2);
  const empty = panes.nth(1).getByRole("tab", { name: "New tab" });
  await expect(empty.getByRole("button", { name: "Close New tab" })).toHaveCount(1);
  const grab = async () => {
    const b = (await panes.nth(1).getByRole("tab", { name: "New tab" }).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
  };
  // Onto the left side of Ideas's pane: it moves there, its own pane going.
  await grab();
  const content = (await page.locator("[data-pane-drop]").first().boundingBox())!;
  await page.mouse.move(content.x + content.width * 0.2, content.y + content.height / 2, { steps: 10 });
  await expect(page.locator(".split-mark.left")).toBeVisible();
  await expect(page.locator(".tab-ghost")).toHaveText("New tab");
  await page.mouse.up();
  await expect(panes).toHaveCount(2);
  await expect(panes.first().getByRole("tab")).toHaveText(["New tab"]);
  await expect(panes.nth(1).getByRole("tab")).toHaveText(["Ideas"]);
  // Onto Ideas's bar: it joins it, and its pane goes.
  const left = (await panes.first().getByRole("tab", { name: "New tab" }).boundingBox())!;
  const ideas = (await panes.nth(1).getByRole("tab", { name: /Ideas/ }).boundingBox())!;
  await page.mouse.move(left.x + left.width / 2, left.y + left.height / 2);
  await page.mouse.down();
  await page.mouse.move(ideas.x + ideas.width - 4, ideas.y + ideas.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(panes).toHaveCount(1);
  await expect(panes.first().getByRole("tab")).toHaveText(["Ideas", "New tab"]);
  // Out of the window: an empty window of its own.
  const tab = (await panes.first().getByRole("tab", { name: "New tab" }).boundingBox())!;
  await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await page.mouse.down();
  await page.mouse.move(tab.x + tab.width / 2, -40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.windows)).toEqual([""]);
  await expect(panes.first().getByRole("tab")).toHaveText(["Ideas"]);
});

test("the empty tab's right-click menu splits it right or left, or opens it in a new window", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  const menu = page.getByRole("menu", { name: "Tab" });
  const item = (name: string) => menu.getByRole("menuitem", { name, exact: true });
  await newEmptyTab(page);
  await panes.first().getByRole("tab", { name: "New tab" }).click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Split right", "Split left", "Open in new window", "Close tab"]);
  await item("Split right").click();
  await expect(menu).toBeHidden();
  await expect(panes).toHaveCount(2);
  await expect(panes.first().getByRole("tab")).toHaveText(["Ideas"]);
  await expect(panes.nth(1).getByRole("tab")).toHaveText(["New tab"]);
  // An empty pane's own tab closes its pane; Split left keeps one in each.
  await panes.nth(1).getByRole("tab", { name: "New tab" }).click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Split right", "Split left", "Open in new window", "Close tab"]);
  await item("Split left").click();
  await expect(panes).toHaveCount(3);
  await page.keyboard.press("Escape");
  await panes.first().getByRole("tab", { name: /Ideas/ }).click();
  await newEmptyTab(page);
  await panes.first().getByRole("tab", { name: "New tab" }).click({ button: "right" });
  await item("Open in new window").click();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.windows)).toEqual([""]);
  await expect(panes.first().getByRole("tab")).toHaveText(["Ideas"]);
});

test("a tab's Show in files opens the files sidebar at its row; the tree's menu has a tab's items", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+o");
  await page.getByRole("dialog", { name: "Quick switcher" }).getByRole("textbox").fill("Orchid Plan");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Orchid Plan");
  // The note takes the focus once it's open, which would close the menu below.
  await expect(page.locator(".cm-content")).toBeFocused();
  const projects = tree(page).getByRole("button", { name: "Projects", exact: true });
  const row = tree(page).getByRole("button", { name: "Orchid Plan", exact: true });
  if (await row.isVisible()) await projects.click();
  await expect(row).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await expect(tree(page)).toBeHidden();
  // The search box takes the focus once it's there, which would close the menu.
  await expect(page.locator("input:focus")).toBeVisible();

  await activeTab(page).click({ button: "right" });
  await page.getByRole("menu", { name: "Tab" }).getByRole("menuitem", { name: "Show in files" }).click();
  await expect(row).toBeFocused();

  await row.click({ button: "right" });
  await expect(page.getByRole("menu", { name: "File actions" }).getByRole("menuitem")).toHaveText(["Rename", "Duplicate", REVEAL, "Copy path", "Split right", "Split left", "Open in new window", "Lock", "Delete"]);
});

test("a tab's right-click menu renames its file, reveals it in Finder, and copies its path", async ({ page }) => {
  // What is copied (WebKit's test browser has no clipboard to read back).
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) } });
  });
  await openDemo(page);
  await openNote(page, "Ideas");
  const menu = page.getByRole("menu", { name: "Tab" });
  await activeTab(page).click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename", "Duplicate", REVEAL, "Show in files", "Copy path", "Split right", "Split left", "Open in new window", "Lock", "Close tab"]);
  await menu.getByRole("menuitem", { name: "Rename" }).click();
  const name = activeTab(page).getByRole("textbox", { name: "File name" });
  await expect(name).toBeFocused();
  await page.keyboard.type("Thoughts");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Thoughts");
  await expect(tree(page).getByRole("button", { name: "Thoughts", exact: true })).toBeVisible();
  await expect.poll(() => fileText(page, "Welcome.md")).toContain("[[Thoughts]]");

  await activeTab(page).click({ button: "right" });
  await menu.getByRole("menuitem", { name: REVEAL }).click();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.revealed)).toEqual(["Thoughts.md"]);

  await activeTab(page).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Copy path" }).click();
  await expect(page.getByRole("status")).toHaveText("Copied path");
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(["/mock/Demo Vault/Thoughts.md"]);
});

test("a file dragged from the tree onto the tab bar opens as a tab where it's dropped", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  await openNote(page, "Welcome");
  const tabs = page.getByRole("region", { name: "Pane" }).first().getByRole("tab");
  await expect(tabs).toHaveText(["Ideas", "Welcome"]);
  await tree(page).getByRole("button", { name: "Projects", exact: true }).click();
  const row = (await tree(page).getByRole("button", { name: "Orchid Plan", exact: true }).boundingBox())!;
  // Between the two tabs: just left of the second one's middle.
  const second = (await tabs.nth(1).boundingBox())!;
  await page.mouse.move(row.x + 20, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(second.x + 10, second.y + second.height / 2, { steps: 8 });
  await expect(page.locator(".drop-mark")).toHaveCount(1);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, clip: { x: 0, y: 0, width: 700, height: 120 } });
  await page.mouse.up();
  await expect(page.locator(".drop-mark")).toHaveCount(0);
  await expect(tabs).toHaveText(["Ideas", "Orchid Plan", "Welcome"]);
  await expect(activeTab(page)).toHaveText(/Orchid Plan/);
  // The note stayed where it was in the vault.
  await expect(tree(page).getByRole("button", { name: "Orchid Plan", exact: true })).toBeVisible();
});

/** Drag `from` over `to`: just past its left edge, or near its right with
 *  `after`. `during` runs before letting go. */
async function dragTab(
  page: import("@playwright/test").Page,
  from: import("@playwright/test").Locator,
  to: import("@playwright/test").Locator,
  { after = false, during = async () => {} }: { after?: boolean; during?: () => Promise<void> } = {},
) {
  const [a, b] = [(await from.boundingBox())!, (await to.boundingBox())!];
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(after ? b.x + b.width - 4 : b.x + 6, b.y + b.height / 2, { steps: 8 });
  await during();
  await page.mouse.up();
  await expect(page.locator(".drop-mark")).toHaveCount(0);
}

test("tabs drag along their bar to swap places, and into another pane", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  await openNote(page, "Welcome");
  const panes = page.getByRole("region", { name: "Pane" });
  const tabs = panes.first().getByRole("tab");
  await expect(tabs).toHaveText(["Ideas", "Welcome"]);
  // Along the bar the dragged tab follows the pointer, raised, and the one it
  // passes slides aside into its place; no mark is needed.
  await dragTab(page, tabs.nth(1), tabs.nth(0), {
    during: async () => {
      await expect(page.locator(".tab.lifted")).toHaveCount(1);
      await expect(page.locator(".drop-mark")).toHaveCount(0);
      await expect.poll(() => tabs.nth(0).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41)).toBeGreaterThan(20);
    },
  });
  await expect(tabs).toHaveText(["Welcome", "Ideas"]);
  await expect(activeTab(page)).toHaveText(/Welcome/);
  // Let go where it started: it glides back and nothing moves.
  const w = (await tabs.nth(0).boundingBox())!;
  await page.mouse.move(w.x + w.width / 2, w.y + w.height / 2);
  await page.mouse.down();
  await page.mouse.move(w.x + w.width / 2 + 20, w.y + w.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(tabs).toHaveText(["Welcome", "Ideas"]);
  // Escape mid-drag puts everything back.
  await page.mouse.move(w.x + w.width / 2, w.y + w.height / 2);
  await page.mouse.down();
  await page.mouse.move(w.x + w.width * 2, w.y + w.height / 2, { steps: 6 });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(tabs).toHaveText(["Welcome", "Ideas"]);

  // Split (Welcome moves right), then drag Ideas from the left pane to after
  // the right pane's tab: a copy of it follows the pointer there, and the
  // mark shows where it goes; the emptied left pane goes.
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(panes).toHaveCount(2);
  await expect(tabs).toHaveText(["Ideas"]);
  const right = panes.nth(1).getByRole("tab");
  await dragTab(page, tabs.nth(0), right.nth(0), {
    after: true,
    during: async () => {
      await expect(page.locator(".drop-mark")).toHaveCount(1);
      await expect(page.locator(".tab-ghost")).toHaveText("Ideas");
    },
  });
  await expect(panes).toHaveCount(1);
  await expect(tabs).toHaveText(["Welcome", "Ideas"]);
});

test("a tab dragged out of the window takes a window of its own along; back in, it doesn't", async ({ page }) => {
  // Linux's test browser gives every pointer the screen position 0, 0.
  if (!MAC) {
    await page.addInitScript(() => {
      for (const [screen, client] of [["screenX", "clientX"], ["screenY", "clientY"]] as const)
        Object.defineProperty(MouseEvent.prototype, screen, { get(this: MouseEvent) { return this[client]; } });
    });
  }
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  await openNote(page, "Welcome");
  const tabs = page.getByRole("region", { name: "Pane" }).first().getByRole("tab");
  const mock = () => page.evaluate(() => ({ windows: window.__orchidMock!.windows, at: window.__orchidMock!.windowsAt, focused: window.__orchidMock!.focusedWindow }));
  const from = (await tabs.nth(1).boundingBox())!;
  const [x, y] = [from.x + from.width / 2, from.y + from.height / 2];
  // Out and back in: its window opens and follows, then goes again.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, -40, { steps: 8 });
  await expect.poll(async () => (await mock()).windows).toEqual(["Welcome.md"]);
  const opened = (await mock()).at[0]!;
  await page.mouse.move(x + 30, -60, { steps: 4 });
  await expect.poll(async () => (await mock()).at[0]?.x).toBe(opened.x + 30);
  await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await mock()).at).toEqual([null]);
  await expect(tabs).toHaveText(["Ideas", "Welcome"]);
  // Out and let go: it stays in its window, which comes forward.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, -40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await mock()).focused).toBe("window-2");
  expect((await mock()).windows).toEqual(["Welcome.md", "Welcome.md"]);
  await expect(tabs).toHaveText(["Ideas"]);
});

test("an empty pane's New tab has a ×; it and ⌘W close the pane, but not the main window's only one", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  await newEmptyTab(page);
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(panes).toHaveCount(2);
  await panes.nth(1).getByRole("button", { name: "Close New tab" }).click();
  await expect(panes).toHaveCount(1);
  // ⌘W the same, from the new tab ⌘T opens to the pane it leaves empty.
  await newEmptyTab(page);
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(panes).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+w");
  await expect(panes).toHaveCount(1);
  // The main window's only pane, empty: nothing to close.
  await page.keyboard.press("ControlOrMeta+w");
  await page.keyboard.press("ControlOrMeta+w");
  await expect(panes.first().getByRole("tab")).toHaveText(["New tab"]);
  await expect(panes.first().getByRole("button", { name: "Close New tab" })).toHaveCount(0);
});

test("the new tab stays open while another tab shows, and clicking it shows it again", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  const tabs = page.getByRole("region", { name: "Pane" }).first().getByRole("tab");
  await expect(tabs).toHaveText(["Ideas", "New tab"]);
  await expect(activeTab(page)).toHaveText(/New tab/);
  await tabs.nth(0).getByRole("button", { name: "Ideas", exact: true }).click();
  await expect(tabs).toHaveText(["Ideas", "New tab"]);
  await expect(activeTab(page)).toHaveText(/Ideas/);
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await tabs.nth(1).getByRole("button", { name: "New tab", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(activeTab(page)).toHaveText(/New tab/);
  await expect(page.getByRole("button", { name: "Go to file" })).toBeVisible();
  // Opening a note while it shows fills it.
  await openNote(page, "Welcome");
  await expect(tabs).toHaveText(["Ideas", "Welcome"]);
});

test("an empty tab drags along its bar like the others, and out into a window of its own", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  const tabs = page.getByRole("region", { name: "Pane" }).first().getByRole("tab");
  await expect(tabs).toHaveText(["Ideas", "New tab"]);
  // Dragging Ideas past it keeps the empty tab open; Ideas shows.
  await dragTab(page, tabs.nth(0), tabs.nth(1), {
    after: true,
    during: async () => {
      await expect(page.locator(".tab.lifted")).toHaveCount(1);
      await expect.poll(() => tabs.nth(1).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41)).toBeLessThan(-20);
    },
  });
  await expect(tabs).toHaveText(["New tab", "Ideas"]);
  await expect(activeTab(page)).toHaveText(/Ideas/);
  // And it drags itself.
  await dragTab(page, tabs.nth(0), tabs.nth(1), { after: true });
  await expect(tabs).toHaveText(["Ideas", "New tab"]);
  const box = (await tabs.nth(1).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, -40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__orchidMock!.windows)).toEqual([""]);
  await expect(tabs).toHaveText(["Ideas"]);
});

test("a tab's menu moves its note to a split right or left", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  await panes.first().getByRole("tab", { name: /Ideas/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  // The note moves; it isn't left behind as well.
  await expect(panes).toHaveCount(2);
  await expect(panes.first().getByRole("tab")).toHaveText(["New tab"]);
  await expect(panes.nth(1).getByRole("tab")).toHaveText(["Ideas"]);
  await panes.nth(1).getByRole("tab", { name: /Ideas/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split left" }).click();
  await expect(panes).toHaveCount(3);
  await expect(panes.nth(1).getByRole("tab")).toHaveText(["Ideas"]);
  await expect(page.getByRole("tab", { name: /Ideas/ })).toHaveCount(1);
});

test("Recent files lists the files shown, newest first, the one showing marked; a row opens its file", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await openNote(page, "Welcome");
  await tree(page).getByRole("button", { name: "Projects", exact: true }).click();
  await openNote(page, "Orchid Plan");
  await page.getByRole("tab", { name: "Recent" }).click();
  const recent = page.getByRole("region", { name: "Recent files" });
  const rows = recent.getByRole("button");
  await expect(rows).toHaveText(["Orchid Plan", "Welcome", "Ideas"]);
  await expect(recent.locator("button.active")).toHaveText("Orchid Plan");

  // Opening one from the list puts it on top; so does going back to one.
  await rows.filter({ hasText: "Ideas" }).click();
  await expect(activeTab(page)).toContainText("Ideas");
  await expect(rows).toHaveText(["Ideas", "Orchid Plan", "Welcome"]);
  await page.keyboard.press("ControlOrMeta+[");
  await expect(activeTab(page)).toContainText("Orchid Plan");
  await expect(rows).toHaveText(["Orchid Plan", "Ideas", "Welcome"]);

  // A renamed file keeps its place under its new name; a deleted one goes.
  await page.evaluate(() => window.__orchidMock!.externalRename("Ideas.md", "Thoughts.md"));
  await expect(rows).toHaveText(["Orchid Plan", "Thoughts", "Welcome"]);
  await page.evaluate(() => window.__orchidMock!.externalDelete("Welcome.md"));
  await expect(rows).toHaveText(["Orchid Plan", "Thoughts"]);
});

test("closing a split's pane gives its width back: the one left fills the row", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  const whole = (await panes.first().boundingBox())!.width;
  await panes.first().getByRole("tab", { name: /Ideas/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await expect(panes).toHaveCount(2);
  await panes.nth(1).getByRole("button", { name: "Close Ideas" }).click();
  await expect(panes).toHaveCount(1);
  await expect.poll(async () => Math.round((await panes.first().boundingBox())!.width)).toBe(Math.round(whole));
});

test("a tab dragged onto a side of a pane splits off there", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await newEmptyTab(page);
  await openNote(page, "Welcome");
  const panes = page.getByRole("region", { name: "Pane" });
  const tab = panes.first().getByRole("tab", { name: /Welcome/ });
  const content = (await page.locator("[data-pane-drop]").first().boundingBox())!;
  const from = (await tab.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(content.x + content.width * 0.8, content.y + content.height / 2, { steps: 10 });
  await expect(page.locator(".split-mark.right")).toBeVisible();
  await expect(page.locator(".tab-ghost")).toHaveText("Welcome");
  // It tints what's there; a live website, in front of it, does that itself, over it solid.
  const fill = () => page.locator(".split-mark").evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await fill()).toMatch(/0\.12\)$/);
  await page.locator("[data-pane-drop]").evaluate((el) => (el.appendChild(document.createElement("div")).dataset.nativeView = ""));
  expect(await fill()).toMatch(/^rgb\(/);
  await page.locator("[data-native-view]").evaluate((el) => el.remove());
  await page.mouse.up();
  await expect(page.locator(".split-mark")).toHaveCount(0);
  await expect(panes).toHaveCount(2);
  await expect(panes.first().getByRole("tab")).toHaveText(["Ideas"]);
  await expect(panes.nth(1).getByRole("tab")).toHaveText(["Welcome"]);
  // A pane's only tab offers no split beside itself.
  const only = panes.nth(1).getByRole("tab");
  const box = (await only.boundingBox())!;
  const right = (await page.locator("[data-pane-drop]").nth(1).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(right.x + right.width * 0.2, right.y + right.height / 2, { steps: 10 });
  await expect(page.locator(".split-mark")).toHaveCount(0);
  await page.mouse.up();
  await expect(panes).toHaveCount(2);
  // A plain click still switches tabs.
  await panes.first().getByRole("tab", { name: /Ideas/ }).click();
  await expect(panes.first().getByRole("tab", { selected: true })).toHaveText(/Ideas/);
});

test("the line between two panes drags to resize them; double-click evens them", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+\\");
  const panes = page.getByRole("region", { name: "Pane" });
  await expect(panes).toHaveCount(2);
  const width = async (i: number) => Math.round((await panes.nth(i).boundingBox())!.width);
  const [a, b] = [await width(0), await width(1)];
  expect(Math.abs(a - b)).toBeLessThan(3);
  const line = page.getByRole("separator", { name: "Resize panes" });
  const box = (await line.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 200, { steps: 6 });
  await page.mouse.up();
  expect(await width(0)).toBeGreaterThan(a + 100);
  expect((await width(0)) + (await width(1))).toBeLessThan(a + b + 3);
  // Never narrower than a pane can be.
  await page.mouse.move(box.x + 120, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 2000, box.y + 200, { steps: 6 });
  await page.mouse.up();
  expect(await width(1)).toBeGreaterThanOrEqual(238);
  // It has no width of its own (its handle straddles the line): click at it.
  const now = (await line.boundingBox())!;
  await page.mouse.dblclick(now.x, now.y + 200);
  await expect.poll(async () => Math.abs((await width(0)) - (await width(1)))).toBeLessThan(3);
});

test("Linked from lists the notes that link to the file showing, Markdown links too; a row opens its note", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    await m.createNote("jobs/applications.md", "| Role | Record |\n|---|---|\n| A | [Record](<Admiral/Notes.md>) |\n");
    await m.createNote("jobs/Admiral/Notes.md", "Prep: [[Interview prep]].\n");
    await m.createNote("jobs/Admiral/Interview prep.md", "Back to [Notes](<Notes.md>).\n");
  });
  await page.keyboard.press("ControlOrMeta+o");
  await page.getByRole("dialog", { name: "Quick switcher" }).getByRole("textbox").fill("interview prep");
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Linked from" }).click();
  const rows = page.getByRole("region", { name: "Linked from" }).locator(".row .name");
  await expect(rows).toHaveText(["Notes"]);

  await rows.first().click();
  await expect(activeTab(page)).toContainText("Notes");
  await expect(rows).toHaveText(["applications", "Interview prep"]);

  // A note that links to it later shows up.
  await page.evaluate(async () => {
    const m = window.__orchidMock!;
    const note = await m.readNote("Ideas.md");
    await m.writeNote("Ideas.md", `${note.text}\n[[jobs/Admiral/Notes]]\n`, note.hash);
  });
  await expect(rows).toHaveText(["Ideas", "applications", "Interview prep"]);

  // With no file showing, the tab goes.
  await page.keyboard.press("ControlOrMeta+w");
  await expect(page.getByRole("tab", { name: "Linked from" })).toHaveCount(0);
});

test("⌘O from a link to a missing note has its name selected: typing replaces it; ⌘O again starts afresh", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Probe.md", "See [Record](<Gone/Notes.md>) here.\n"));
  await openNote(page, "Probe");
  await page.locator(".cm-link").first().click({ modifiers: ["ControlOrMeta"] });
  await page.keyboard.press("ControlOrMeta+Enter");
  const field = page.getByRole("textbox", { name: "Note name" });
  await expect(field).toHaveValue("Gone/Notes");
  await page.keyboard.type("welc");
  await expect(field).toHaveValue("welc");
  await page.keyboard.press("ControlOrMeta+o");
  await expect(field).toHaveValue("");
});

test("long outlines load distant headings on scroll and tab across groups", async ({ page }) => {
  await openDemo(page);
  const text = Array.from({ length: 600 }, (_, i) => `## Topic ${i}\n\nParagraph ${i}.\n\n`).join("");
  await page.evaluate((t) => window.__orchidMock!.createNote("Topics.md", t), text);
  await openNote(page, "Topics");
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  const list = outline.locator("ul");
  const heading = (i: number) => outline.getByRole("button", { name: `Topic ${i}`, exact: true });
  await expect(heading(0)).toBeVisible();
  await expect(heading(599)).toHaveCount(0);
  await heading(47).focus();
  await expect(heading(48)).toBeAttached();
  await page.keyboard.press("Tab");
  await expect(heading(48)).toBeFocused();
  await list.evaluate((el) => el.scrollTop = el.scrollHeight);
  await expect(heading(599)).toBeAttached();
  await heading(599).click();
  await expect(page.locator(".cm-line", { hasText: "Topic 599" })).toBeInViewport();
});

test("the outline follows scrolling once the caret is off screen, and lists a source file's parts", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const part = (n: number) => `# Part ${n}\n\n${"Some words.\n\n".repeat(60)}`;
    await window.__orchidMock!.createNote("long.md", [1, 2, 3].map(part).join(""));
    await window.__orchidMock!.createNote("tool.py", "import os\n\nclass Tool:\n    def go(self):\n        pass\n\ndef main():\n    pass\n");
  });
  await tree(page).getByRole("button", { name: "long", exact: true }).click();
  await page.getByRole("tab", { name: "Outline" }).click();
  const outline = page.getByRole("region", { name: "Outline" });
  const here = outline.locator(".here");
  await expect(outline).toContainText("Part 3");
  await page.locator(".cm-content").getByText("Part 1").click();
  await expect(here).toHaveText("Part 1");
  await page.locator(".cm-scroller").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(here).toHaveText("Part 3");
  await page.locator(".cm-scroller").evaluate((el) => (el.scrollTop = 0));
  await expect(here).toHaveText("Part 1");

  await page.getByRole("tab", { name: "Files" }).click();
  await tree(page).getByRole("button", { name: "tool.py", exact: true }).click();
  await page.getByRole("tab", { name: "Outline" }).click();
  await expect(outline).toContainText("Tool");
  await outline.getByRole("button", { name: "main()" }).click();
  await expect(page.locator(".cm-activeLine")).toHaveText("def main():");
});

test("a search lists a file's other matches under the first", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("many.md", Array.from({ length: 6 }, (_, i) => `kumquat ${i}`).join("\n\n")));
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByRole("searchbox", { name: "Search vault" }).fill("kumquat");
  const rows = page.getByRole("region", { name: "Search" }).getByRole("listitem").filter({ hasText: "many" }).getByRole("button");
  await expect(rows).toHaveCount(4);
  await rows.last().click();
  await expect(rows).toHaveCount(6);
  await rows.last().click();
  await expect(page.locator(".cm-line", { hasText: "kumquat 5" })).toBeInViewport();
});

test("Open tasks from the command palette lists unfinished tasks", async ({ page }) => {
  await openDemo(page);
  await expect(page.getByRole("region", { name: "Quick access" })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+p");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.getByRole("textbox").fill("Open tasks");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Tasks still to do")).toBeVisible();
  await page.getByRole("button", { name: /A task to tick/ }).click();
  await expect(activeTab(page)).toContainText("Welcome");
});

test("Go to file finds a heading, shows its section, and opens the note there", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+o");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  await dialog.getByRole("textbox").fill("goals");
  await expect(dialog.getByText("Headings and definitions")).toBeVisible();
  await expect(dialog.getByText("Fast, native-feeling notes.")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Orchid Plan");
});

test("replacing across the vault changes the open note too, and Undo puts it all back", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  const before = await fileText(page, "Welcome.md");
  await page.keyboard.press("ControlOrMeta+Shift+F");
  await page.getByRole("searchbox").fill("Highlights");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await page.getByRole("textbox", { name: "Replace with" }).fill("Marks");
  await page.getByRole("button", { name: "Replace all" }).click();
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Marks stand out");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".cm-content")).toContainText("Highlights stand out");
  expect(await fileText(page, "Welcome.md")).toBe(before);
});

test("a tag added and a property changed in the chips are written to the note", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Course.md", "---\ntags: [a]\nstatus: new\n---\n\nBody\n"));
  await openNote(page, "Course");
  const content = page.locator(".cm-content");
  await content.getByRole("button", { name: "Add" }).click();
  await page.keyboard.type("exam");
  await page.keyboard.press("Enter");
  await content.getByText("new", { exact: true }).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("done");
  await page.keyboard.press("Enter");
  // Leaving the text for the chips tidies it: no blank line under hidden frontmatter.
  await expect.poll(() => fileText(page, "Course.md")).toBe("---\ntags: [a, exam]\nstatus: done\n---\nBody\n");
});

test("a property that is a link opens on a ⌘-click, and is edited on a click", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Paper.md", "---\nauthors: [Ann Lee, Bo Li]\nlink: https://example.com/paper\n---\nBody\n"));
  await openNote(page, "Paper");
  const content = page.locator(".cm-content");
  await expect(content.getByText("Ann Lee, Bo Li", { exact: true })).toBeVisible();
  const link = content.getByText("https://example.com/paper", { exact: true });
  await link.click();
  await expect(content.getByRole("textbox", { name: "link" })).toHaveValue("https://example.com/paper");
  await page.keyboard.press("Escape");
  await link.click({ modifiers: ["ControlOrMeta"] });
  await expect(activeTab(page)).toContainText("example.com");
});
