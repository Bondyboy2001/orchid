import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { activeTab, fileText, newEmptyTab, openDemo, openNote, tree } from "./helpers";

const copilot = (page: import("@playwright/test").Page) => page.locator("aside[aria-label=\"Right sidebar\"], section[aria-label=\"Copilot\"]");
/** The model button in the copilot's bar, showing `name`. */
const model = (panel: import("@playwright/test").Locator, name: string) => panel.locator(".model-picker .current", { hasText: name });
/** The blocks of the last message the (mock) agent was sent. */
const lastPrompt = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const agents = [...window.__orchidMock!.agents.values()];
    const sent = agents[agents.length - 1].received.filter((m) => m.method === "session/prompt");
    return (sent[sent.length - 1].params as { prompt: { type: string; text?: string; mimeType?: string; data?: string; resource?: { mimeType?: string; text?: string } }[] }).prompt;
  });

test("the copilot opens on the right, chats, and its edit lands in the open note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await expect(copilot(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  await expect(panel).toBeVisible();
  await expect(model(panel, "SWE-2.1")).toBeVisible();

  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(box).toBeFocused();
  await expect(panel.locator(".context.implicit .name")).toHaveText(["Ideas"]);
  await box.fill("edit this note please");
  await box.press("Enter");

  await expect(panel.locator(".user")).toHaveText("edit this note please");
  await expect(page.locator(".cm-content").first()).toContainText("Added by the agent.");
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("Added by the agent.");
  await expect(panel.locator(".agent-text")).toContainText("You said: edit this note please");
  await expect(panel.locator(".agent-text strong")).toHaveText("bold");
  // The steps are one line ("Thought, edited 1 file"); it opens to the edit's
  // row, which shows the change and opens to the diff.
  await panel.locator(".steps .thought-row").first().click();
  const row = panel.locator(".tool").first();
  await expect(row).toContainText("+1");
  await row.getByRole("button", { name: /edit/ }).click();
  await expect(row.locator(".line.add")).toHaveText("+Added by the agent.");
  // ⌘Z in the note takes the agent's edit back.
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".cm-content").first()).not.toContainText("Added by the agent.");
});

test("esc closes a list first, then stops a running turn, then returns to the note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("/");
  await expect(panel.getByRole("listbox", { name: "Commands" })).toBeVisible();
  await box.press("Escape");
  await expect(panel.getByRole("listbox", { name: "Commands" })).toHaveCount(0);
  await expect(box).toBeFocused();

  await box.fill("slow please");
  await box.press("Enter");
  await expect(panel.getByRole("button", { name: "Stop" })).toBeVisible();
  await box.press("Escape");
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(panel).toBeVisible();

  await box.press("Escape");
  await expect(page.locator(".cm-content").first()).toBeFocused();
  await expect(panel).toBeVisible();
});

test("a reply renders as notes do (coloured headings, maths, highlighted code, callouts, wikilinks); earlier replies out of view are skipped while one streams; sending scrolls to the new message", async ({ page }) => {
  // One chat of "showcase" replies for all three: each takes a while to draw.
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const chat = panel.getByRole("log", { name: "Chat" });
  await box.fill("showcase");
  await box.press("Enter");
  const first = panel.locator(".agent-text .md").first();
  await expect(first).toContainText("Small heading");

  // While the next streams in, the first (out of view) is skipped, keeping its height.
  const visibility = () => first.evaluate((el) => getComputedStyle(el).contentVisibility);
  expect(await visibility()).toBe("visible");
  const heightNow = () => first.evaluate((el) => el.getBoundingClientRect().height);
  // Its maths and diagrams draw after its text, each making it taller.
  let height = 0;
  await expect.poll(async () => height === (height = await heightNow()), { intervals: [300] }).toBe(true);
  await slowReplies(page, 200);
  await box.fill("showcase again");
  await box.press("Enter");
  await expect.poll(visibility).toBe("auto");
  expect(await heightNow()).toBe(height);
  await expect(panel.locator(".agent-text")).toHaveCount(2);
  await slowReplies(page, 0);
  await expect.poll(visibility).toBe("visible");
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0);

  const fromEnd = () => chat.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);
  await chat.evaluate((e) => (e.scrollTop = 0));
  await expect.poll(fromEnd).toBeGreaterThan(400);
  await box.fill("hello");
  await box.press("Enter");
  await expect(panel.locator(".agent-text").last()).toContainText("You said: hello");
  await expect.poll(fromEnd).toBeLessThan(2);
  await box.fill("/history");
  await box.press("Enter");
  await expect(panel.getByRole("region", { name: "Chat history" })).toBeVisible();
  await box.fill("/history");
  await box.press("Enter");
  await expect.poll(fromEnd).toBeLessThan(2);

  // The first reply, drawn as a note is.
  const reply = panel.locator(".agent-text").first();
  const heading = reply.getByRole("heading", { name: "The residue theorem" });
  const h2 = "var(--h2)";
  await expect(heading).toHaveCSS("color", await page.evaluate((c) => {
    const el = document.createElement("span");
    el.style.color = c;
    document.querySelector(".copilot")!.append(el);
    const rgb = getComputedStyle(el).color;
    el.remove();
    return rgb;
  }, h2));
  // Temml typesets inline and display maths; the display block offers its LaTeX.
  await expect(reply.locator(".math math").first()).toBeVisible();
  await expect(reply.locator(".math-block math.tml-display")).toHaveCount(2);
  await expect(reply.locator(".math-block").first().getByRole("button", { name: "Copy LaTeX" })).toHaveCount(1);
  // Mermaid draws as a diagram, as in a note.
  await expect(reply.locator(".diagram svg.pele")).toContainText("Upper semicircle");
  // Code is coloured by the editor's highlighter, numbered, named, with Copy and Wrap.
  const code = reply.locator(".code");
  await expect(code.locator(".lang")).toHaveText("python");
  await expect(code.locator(".line")).toHaveCount(12);
  await expect(code.locator(".line").first().locator("span[class]").first()).toHaveText("import");
  // Wrap starts as the "Wrap lines in code blocks" setting has it: on.
  await expect(code.getByRole("button", { name: "Wrap" })).toHaveAttribute("aria-pressed", "true");
  await code.getByRole("button", { name: "Wrap" }).click();
  await expect(code.getByRole("button", { name: "Wrap" })).toHaveAttribute("aria-pressed", "false");
  // A callout folds under its title.
  const callout = reply.locator("details.callout");
  await expect(callout).toContainText("Jordan's lemma");
  await expect(callout).toHaveAttribute("open", "");
  await callout.locator("summary").click();
  await expect(callout).not.toHaveAttribute("open", "");
  // A [[wikilink]] to a missing note shows faded, as in the editor.
  await expect(reply.locator("a.wikilink", { hasText: "Missing note" })).toHaveClass(/unresolved/);
});

test("a command goes ahead without asking; the chat shows it was allowed", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("run the listing");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("Done.");
  // The thought and the command are one line, which opens to the command.
  await panel.locator(".steps .thought-row").first().click();
  await expect(panel.locator(".tool").first()).toContainText("ls");
});

test("the line the cursor is on goes with a message", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Ideas.md", "one\n\ntwo\n\nthree\n"));
  await openNote(page, "Ideas");
  await page.locator(".cm-line", { hasText: "three" }).click();
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("add a section here");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("Done.");
  expect((await lastPrompt(page)).map((b) => b.text ?? "").join("\n")).toContain("cursor on line 5");
});

test(
  "⌃Space from the note goes to the message box, then hides; " +
    "↑ edits the last message; esc goes back to the note",
  async ({ page }) => {
    await openDemo(page);
    await openNote(page, "Ideas");
    await page.keyboard.press("ControlOrMeta+l");
    const panel = copilot(page);
    const box = panel.getByRole("textbox", { name: "Message to the agent" });
    await expect(box).toBeFocused();
    await box.fill("hello");
    await box.press("Enter");
    await expect(panel.locator(".agent-text")).toContainText("Done.");
    await expect(panel.locator(".working")).toHaveCount(0);

    await box.press("Escape");
    await expect(page.locator(".cm-content").first()).toBeFocused();
    await expect(panel).toBeVisible();
    // Shown but not focused: to the message box; focused: hidden.
    await page.keyboard.press("ControlOrMeta+l");
    await expect(box).toBeFocused();
    await page.keyboard.press("ControlOrMeta+l");
    await expect(copilot(page)).toBeHidden();
    await page.keyboard.press("ControlOrMeta+l");
    await expect(box).toBeFocused();

    // ↑ in the empty box edits the message sent last.
    await box.press("ArrowUp");
    await expect(box).toHaveValue("hello");
  },
);

test("Insert into note goes in the note beside when the active tab isn't a note", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const panes = page.getByRole("region", { name: "Pane" });
  await newEmptyTab(page);
  await panes.first().getByRole("tab", { name: "New tab" }).click({ button: "right" });
  const tabMenu = page.getByRole("menu", { name: "Tab" });
  await tabMenu.getByRole("menuitem", { name: "Split right", exact: true }).click();
  await expect(panes).toHaveCount(2);
  await panes.nth(1).getByRole("tab", { name: "New tab" }).click();

  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("hello");
  await box.press("Enter");

  const reply = panel.locator(".agent-text");
  await expect(reply).toContainText("You said: hello");
  await reply.hover();
  await reply.getByRole("button", { name: "Insert into note" }).click();
  await expect(panes.first().locator(".cm-content")).toContainText("You said: hello");
});

test("the agent's edit below the fold is brought into view", async ({ page }) => {
  await openDemo(page);
  const long = `${Array.from({ length: 200 }, (_, i) => `Line ${i}`).join("\n\n")}\n`;
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Ideas.md", t), long);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("edit this note please");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("Done.");
  await expect(page.locator(".cm-content").first()).toContainText("Added by the agent.");
  const line = page.locator(".cm-line", { hasText: "Added by the agent." });
  const [box2, view] = await Promise.all([line.boundingBox(), page.locator(".cm-scroller").first().boundingBox()]);
  expect(box2!.y + box2!.height).toBeLessThanOrEqual(view!.y + view!.height);
});

test("a long run of reads folds into one row that opens", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("take some steps");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("Done.");
  const row = panel.getByRole("button", { name: "Read 6 files" });
  await expect(row).toBeVisible();
  await expect(panel.locator(".tool")).toHaveCount(0);
  await row.click();
  await expect(panel.locator(".tool")).toHaveCount(6);
});

test("Try again after the agent stops keeps the chat", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("hello there");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("hello there");
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    mock.crashAgent([...mock.agents.keys()].at(-1)!, "fatal: connection reset");
  });
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveText("hello there");
});

test("a thought being written stays one closed line, opened by hand", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  await page.evaluate(() => {
    for (const a of window.__orchidMock!.agents.values()) a.slowMs = 3000;
  });
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("a slow question");
  await box.press("Enter");
  const thought = panel.locator(".thought-row", { hasText: "Thought" });
  await expect(panel.locator(".working")).toBeVisible();
  await expect(thought).toHaveAttribute("aria-expanded", "false");
  await expect(panel.locator(".thought-text")).toHaveCount(0);
  await thought.click();
  await expect(thought).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator(".thought-text")).toBeVisible();
  await thought.click();
  await expect(thought).toHaveAttribute("aria-expanded", "false");
});

test("/new leaves a reply running: the history marks it, it can be opened, and a toast says when it ends", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  await page.evaluate(() => {
    for (const a of window.__orchidMock!.agents.values()) a.slowMs = 1200;
  });
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("a slow question");
  await box.press("Enter");
  await expect(panel.locator(".working")).toBeVisible();
  await box.fill("/new");
  await box.press("Enter");
  await expect(panel.locator(".user")).toHaveCount(0);
  await box.fill("/history");
  await box.press("Enter");
  const row = panel.getByRole("region", { name: "Chat history" }).getByRole("listitem").filter({ hasText: "a slow question" });
  await expect(row.getByRole("status", { name: "Running" })).toBeVisible();
  await row.getByRole("button", { name: "a slow question" }).click();
  await expect(panel.locator(".user")).toHaveText("a slow question");
  await expect(panel.locator(".working")).toBeVisible();
  await box.fill("/new");
  await box.press("Enter");
  await expect(page.getByText("“a slow question” finished")).toBeVisible();
});

test("a page cited in a reply opens the PDF at that page", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/three-pages.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("three.pdf", Uint8Array.from(b)), bytes);
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("cite something");
  await box.press("Enter");
  await panel.locator(".agent-text").getByRole("link", { name: "p. 2" }).click();
  await expect(page.getByRole("toolbar", { name: "PDF" })).toContainText("of 3");
  await expect(page.getByRole("toolbar", { name: "PDF" }).getByRole("textbox", { name: "Page" })).toHaveValue("2");
});

test("the file in the other pane goes with the message, and can be left out", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await tree(page).getByRole("button", { name: "Welcome", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  await expect(panel.locator(".context.implicit .name")).toHaveText(["Welcome", "Ideas"]);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("compare");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("Done.");
  expect((await lastPrompt(page)).map((b) => b.text ?? "").join("\n")).toContain("Also open beside it: “Ideas.md”");
  // Left out, it stays out from message to message until it's put back.
  await panel.getByRole("button", { name: "Leave out Ideas" }).click();
  for (const text of ["again", "and again"]) {
    await box.fill(text);
    await box.press("Enter");
    await expect(panel.locator(".agent-text").last()).toContainText(`You said: ${text}`);
    expect((await lastPrompt(page)).map((b) => b.text ?? "").join("\n")).not.toContain("“Ideas.md”");
  }
  await panel.getByRole("button", { name: "Send Ideas again" }).click();
  await expect(panel.locator(".context.implicit .name")).toHaveText(["Welcome", "Ideas"]);
});

test("the agent changes the open note; /undo puts it back", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const before = await fileText(page, "Ideas.md");
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("edit this note please");
  await box.press("Enter");
  await expect(page.locator(".cm-content").first()).toContainText("Added by the agent.");
  await expect(panel.locator(".working")).toHaveCount(0);

  // "/" lists the commands, and /undo puts back what the agent's turn edited.
  await box.fill("/");
  await expect(panel.getByRole("listbox", { name: "Commands" }).getByRole("option").locator(".file")).toHaveText(["/new", "/history", "/undo", "/compact", "/textbook", "/review"]);
  await box.fill("/un");
  await expect(panel.getByRole("listbox", { name: "Commands" }).getByRole("option").locator(".file")).toHaveText(["/undo"]);
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(page.locator(".cm-content").first()).not.toContainText("Added by the agent.");
  await expect.poll(() => fileText(page, "Ideas.md")).toBe(before);
  await expect(panel.locator(".notice")).toHaveText("Undid the changes to 1 file.");
  // The chat is cut back to before the message.
  await expect(panel.locator(".user")).toHaveCount(0);
  await expect(panel.locator(".agent-text")).toHaveCount(0);
  await box.fill("/undo");
  await box.press("Enter");
  const toast = page.locator(".toast", { hasText: "Nothing to undo" });
  await expect(toast).toBeVisible();
  // At the bottom middle of the window, solid even under the pointer.
  const [at, width] = [await toast.boundingBox(), page.viewportSize()!.width];
  expect(Math.abs(at!.x + at!.width / 2 - width / 2)).toBeLessThan(2);
  await toast.hover();
  const [background, opacity] = await toast.evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.backgroundColor, s.opacity];
  });
  expect(background).not.toMatch(/rgba|\/|transparent/);
  expect(opacity).toBe("1");
});

test("the model picker lists every agent's models", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const picker = model(panel, "SWE-2.1");
  await picker.click();
  const list = panel.getByRole("listbox", { name: "Model" });
  await expect(list.getByRole("option")).toHaveText([
    "SWE-2 Flash", "SWE-2.1", "Big Pickle", "Big 2", "Big 2", "Big 2",
  ]);
  await expect(list.locator(".title")).toHaveText(["Devin", "opencode", "Command Code", "Antigravity", "Codex"]);
  // Under the bar, inside the panel, names whole.
  const popup = panel.getByRole("dialog", { name: "Model" });
  const [at, box, whole] = await Promise.all([picker.boundingBox(), popup.boundingBox(), panel.boundingBox()]);
  expect(box!.y).toBeGreaterThanOrEqual(at!.y + at!.height - 1);
  expect(box!.x).toBeGreaterThanOrEqual(whole!.x);
  expect(box!.x + box!.width).toBeLessThanOrEqual(whole!.x + whole!.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(whole!.y + whole!.height);
  const cut = await list.locator(".name").evaluateAll((names) => names.filter((n) => n.scrollWidth > n.clientWidth).length);
  expect(cut).toBe(0);
  await list.getByRole("option", { name: "SWE-2 Flash" }).click();
  await expect(model(panel, "SWE-2 Flash")).toBeVisible();

  // Shown, the corner button goes; the window's own button closes it.
  await expect(page.getByRole("button", { name: "Show copilot" })).toHaveCount(0);
  await copilot(page).getByRole("button", { name: "Close copilot" }).click();
  await expect(copilot(page)).toBeHidden();
  await page.reload();
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(copilot(page)).toBeHidden();
});

test("a chat can be pinned and renamed; the history lists chats by file", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("about ideas");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: about ideas");
  await panel.getByRole("button", { name: "New chat" }).click();
  await panel.getByRole("button", { name: "Leave out Ideas" }).click();
  await box.fill("about nothing");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: about nothing");
  await panel.getByRole("button", { name: "Chat history" }).click();
  const history = panel.getByRole("region", { name: "Chat history" });
  const titles = history.locator(".open .title");
  // The file in view is listed, the rest folded.
  await expect(titles).toHaveText(["about ideas"]);
  await expect(history.locator(".file")).toHaveText(["Ideas", "Other chats"]);
  await history.getByRole("button", { name: "Other chats", exact: true }).click();
  await expect(titles).toHaveText(["about ideas", "about nothing"]);
  const row = history.getByRole("listitem").filter({ hasText: "about ideas" });
  await row.hover();
  await row.getByRole("button", { name: "Pin chat" }).click();
  await expect(titles).toHaveText(["about ideas", "about nothing"]);
  await expect(history.locator(".pinned")).toHaveText("Pinned");
  await row.hover();
  await row.getByRole("button", { name: "Rename chat" }).click();
  const name = history.getByRole("textbox", { name: "Chat name" });
  await name.fill("Plans");
  await name.press("Enter");
  await expect(titles).toHaveText(["Plans", "about nothing"]);
  await history.getByRole("button", { name: "Other chats", exact: true }).click();
  await expect(titles).toHaveText(["Plans"]);
  // A search looks in the folded ones too.
  await history.getByRole("searchbox", { name: "Search chats" }).fill("nothing");
  await expect(titles).toHaveText(["about nothing"]);
  // All of a file's chats go at once, after asking; the pinned one stays.
  await history.getByRole("searchbox", { name: "Search chats" }).fill("");
  await history.getByRole("button", { name: "Other chats", exact: true }).hover();
  await history.getByRole("button", { name: "Delete chats under Other chats" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(history.locator(".file")).toHaveCount(0);
  await expect(titles).toHaveText(["Plans"]);
});

test("a file's chats are deleted together, those sharing a title too", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  for (const note of ["Welcome", "Ideas", "Ideas"]) {
    await openNote(page, note);
    await box.fill("explain this");
    await box.press("Enter");
    await expect(panel.locator(".agent-text")).toContainText("You said: explain this");
    await panel.getByRole("button", { name: "New chat" }).click();
  }
  await panel.getByRole("button", { name: "Chat history" }).click();
  const history = panel.getByRole("region", { name: "Chat history" });
  await expect(history.locator(".open")).toHaveCount(2);
  await history.getByRole("button", { name: "Ideas", exact: true }).hover();
  await history.getByRole("button", { name: "Delete chats under Ideas" }).click();
  const ask = page.getByRole("alertdialog", { name: "Delete 2 chats? Ideas" });
  await ask.getByRole("button", { name: "Delete" }).click();
  await expect(history.locator(".file")).toHaveText(["Welcome"]);
});

test("the effort is set in the model picker, without shifting the window", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  await expect(model(panel, "Medium")).toBeVisible();
  await model(panel, "Medium").click();
  const popup = panel.getByRole("dialog", { name: "Model" });
  await popup.getByRole("radio", { name: "High" }).click();
  await expect(model(panel, "High")).toBeVisible();
  const [p, box] = await Promise.all([panel.boundingBox(), popup.boundingBox()]);
  expect(box!.x).toBeGreaterThanOrEqual(p!.x);
  expect(box!.x + box!.width).toBeLessThanOrEqual(p!.x + p!.width);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  // Nothing scrolled sideways to bring the popup into view.
  const shifted = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll("*")].filter((el) => el.scrollLeft !== 0).map((el) => el.className),
  );
  expect(shifted).toEqual([]);
});

test("chat history lists the active file's chats first, the other files folded", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("first question about ideas");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: first question");
  await box.fill("/new");
  await box.press("Enter");
  await openNote(page, "Welcome");
  await box.fill("a question about welcome");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: a question about welcome");

  await box.fill("/history");
  await box.press("Enter");
  const history = panel.getByRole("region", { name: "Chat history" });
  await expect(history.locator(".file")).toHaveText(["Welcome", "Ideas"]);
  await expect(history.locator(".open .title")).toHaveText(["a question about welcome"]);
  await openNote(page, "Ideas");
  await expect(history.locator(".file")).toHaveText(["Ideas", "Welcome"]);
  await expect(history.locator(".open .title")).toHaveText(["first question about ideas"]);
  await history.getByRole("button", { name: "first question about ideas" }).click();
  await expect(history).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveText("first question about ideas");
});

test("the chat stays on screen whatever tab is clicked; an empty chat offers starters", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const history = panel.getByRole("button", { name: "Chat history" });
  await expect(panel.locator(".starter")).toHaveText(["Proofread", "Summarise", "Quiz me", "Find related notes"]);
  await panel.getByRole("button", { name: "Summarise" }).click();
  await expect(panel.locator(".agent-text")).toContainText("You said: Summarise this.");
  await expect(panel.locator(".starter")).toHaveCount(0);

  await openNote(page, "Welcome");
  await expect(panel.locator(".user")).toHaveText("Summarise this.");
  await history.click();
  await expect(panel.getByRole("region", { name: "Chat history" }).locator(".open")).toHaveText([/^Summarise this/]);
  await expect(history).toHaveAttribute("aria-pressed", "true");
  await history.click();
  await expect(panel.getByRole("region", { name: "Chat history" })).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveText("Summarise this.");
  await panel.getByRole("button", { name: "New chat" }).click();
  await expect(panel.locator(".user")).toHaveCount(0);
});

test("files attach from Finder with the paperclip, show their file icons, and go with the message", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  await page.evaluate(() => (window.__orchidMock!.filesToPick = ["/mock/Demo Vault/Welcome.md", "/Users/me/data.csv"]));
  await panel.getByRole("button", { name: "Attach files" }).click();
  const chips = panel.locator(".context.attachment:not(.implicit)");
  await expect(chips).toHaveCount(2);
  await expect(chips.first().locator(".name")).toHaveText("Welcome");
  await expect(chips.first().locator('svg[data-icon="markdown"]')).toHaveCount(1);
  // Chips inside the message box, clear above what's typed.
  await expect(panel.locator(".composer .box .context-row .context.attachment:not(.implicit)")).toHaveCount(2);
  const chip = (await chips.first().boundingBox())!;
  const typing = await panel.getByRole("textbox", { name: "Message to the agent" }).evaluate((t) => t.getBoundingClientRect().top + parseFloat(getComputedStyle(t).paddingTop));
  expect(typing - (chip.y + chip.height)).toBeGreaterThanOrEqual(6);
  await chips.nth(1).getByRole("button", { name: "Remove data", exact: true }).click();
  await expect(chips).toHaveCount(1);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("read both");
  await box.press("Enter");
  await expect(chips).toHaveCount(0);
  await expect.poll(() => lastPrompt(page).then(JSON.stringify, () => "")).toContain("Welcome.md");
});

test("any open tab is the copilot's file: a Typst source goes with the message as itself", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createNote("paper.typ", "= Title"));
  await tree(page).getByRole("button", { name: "paper.typ", exact: true }).click();
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("what's this?");
  await box.press("Enter");
  await expect.poll(() => lastPrompt(page).then(JSON.stringify, () => "")).toContain("paper.typ");
  const sent = await lastPrompt(page);
  expect(sent.some((b) => b.type === "resource" && b.resource?.mimeType === "text/plain" && b.resource.text === "= Title")).toBe(true);
  expect(sent.some((b) => b.text?.includes("I'm looking at “paper.typ”"))).toBe(true);
});

test(
  "a Typst file's compile errors go with a message; " +
    "the agent's typeset_errors tool checks the file as it is now",
  async ({ page }) => {
    await openDemo(page);
    await page.evaluate(() => window.__orchidMock!.createNote("paper.typ", '= Title\n#panic("no")'));
    await tree(page).getByRole("button", { name: "paper.typ", exact: true }).click();
    const preview = page.getByRole("region", { name: "Preview" });
    await expect(preview.getByRole("alert")).toContainText("panicked");

    await page.getByRole("button", { name: "Show copilot" }).click();
    const box = copilot(page).getByRole("textbox", { name: "Message to the agent" });
    await box.fill("error");
    await box.press("Enter");
    await expect.poll(() => lastPrompt(page).then(JSON.stringify, () => "")).toContain("paper.typ");
    const said = (await lastPrompt(page)).map((b) => b.text ?? "").join("\n");
    expect(said).toContain("Its preview doesn't compile:\n- line 2: panicked");

    const check = (path: string) =>
      page.evaluate((target) => window.__orchidMock!.callTool("typeset_errors", { path: target }), path);
    expect(await check("paper.typ")).toEqual({
      text: "It doesn't compile:\n- line 2: panicked",
      isError: false,
    });
    // Fixed on disk (as an agent writes): checked once the editor has it.
    await page.evaluate(() => window.__orchidMock!.externalWrite("paper.typ", "= Title\nFixed."));
    expect(await check("paper.typ")).toEqual({ text: "It compiles, with no errors.", isError: false });

    // A file not open is opened to be checked; other files aren't checked.
    await page.evaluate(() => window.__orchidMock!.createNote("other.typ", '#panic("x")'));
    expect(await check("other.typ")).toEqual({
      text: "It doesn't compile:\n- line 1: panicked",
      isError: false,
    });
    await expect(page.getByRole("tab", { name: "other", selected: true })).toBeVisible();
    expect(await check("Ideas.md")).toEqual({
      text: "“Ideas.md” isn't a Typst or LaTeX file",
      isError: true,
    });
  },
);

test("picking a file from @ attaches it and takes the @ text away", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const chips = panel.locator(".context.attachment");

  await box.pressSequentially("see @Welc");
  await box.press("Enter");
  await expect(box).toHaveValue("see ");
  await expect(chips).toHaveCount(1);
  await box.pressSequentially("it");
  await expect(box).toHaveValue("see it");
  await expect(chips).toHaveCount(1);
  await chips.getByRole("button", { name: "Remove Welcome", exact: true }).click();
  await expect(chips).toHaveCount(0);
  await expect(box).toHaveValue("see it");
});

test("Ask Copilot on selected text puts it on the message as a card; the reply can replace it", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const editor = page.locator(".cm-content").first();
  await editor.click();
  // Dispatch directly so WebKit does not select a word before the menu opens.
  await editor.dispatchEvent("contextmenu", { button: 2 });
  await expect(page.getByRole("menuitem", { name: "Ask Copilot" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await editor.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Ask Copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("");
  // Not the open note's own card, which sits under the box.
  await expect(panel.locator(".context.attachment:not(.implicit) .name")).toHaveText(/^Some thoughts that link back to/);
  await box.fill("shorter");
  await box.press("Enter");
  await expect(panel.locator(".agent-text").last()).toContainText("You said: shorter");
  // The sent message still shows what went with it.
  await expect(panel.locator(".went-file", { hasText: /^Some thoughts that link back to/ })).toBeVisible();
  const prompt = JSON.stringify(await lastPrompt(page));
  expect(prompt).toContain("the text I selected at lines");
  expect(prompt).toContain("Ideas.md");

  const replace = panel.getByRole("button", { name: "Replace selection" });
  await replace.hover();
  await expect(editor.locator(".cm-replace-new")).toContainText("You said: shorter");
  await expect(editor.locator(".cm-replace-old")).toContainText("Some thoughts");
  await replace.click();
  await expect(editor.locator(".cm-replace-new")).toHaveCount(0);
  await expect(editor).toContainText("You said: shorter");
  await expect(editor).not.toContainText("Some thoughts that link back to");
});

test("a screenshot pasted into the message box is attached and sent as an image", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(model(panel, "SWE-2.1")).toBeVisible();
  await box.focus();
  await box.evaluate((el) => {
    // A 1×1 PNG, as a screenshot on the clipboard.
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], "image.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  // Shown as the picture itself, which opens big in the app when clicked.
  const thumb = panel.getByRole("button", { name: "View Pasted image 1" });
  await expect(thumb.locator("img")).toHaveJSProperty("complete", true);
  expect(await thumb.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await thumb.click();
  const viewer = page.getByRole("dialog", { name: "Pasted image 1" });
  await expect(viewer.locator("img")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(box).toHaveValue("");
  await box.fill("what is this");
  await box.press("Enter");
  await expect(panel.locator(".agent-text").last()).toContainText("You said: what is this");
  await expect(panel.locator(".turn").getByRole("button", { name: "View Pasted image 1" })).toBeVisible();
  const image = (await lastPrompt(page)).find((b) => b.type === "image");
  expect(image?.mimeType).toBe("image/png");
  expect(image?.data).toMatch(/^iVBORw0KGgo/);
});

test("a failed message has Retry, which sends it again in place of the error", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(model(panel, "SWE-2.1")).toBeVisible();
  await page.evaluate(() => {
    const agents = [...window.__orchidMock!.agents.values()];
    agents[agents.length - 1].failNext = true;
  });
  await box.fill("hello");
  await box.press("Enter");
  await expect(panel.locator(".notice.error")).toContainText("429");
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel.locator(".agent-text")).toContainText("You said: hello");
  await expect(panel.locator(".notice.error")).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveCount(1);
});

test("the end of the chat stays in view as a reply grows after it lands", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const chat = panel.getByRole("log", { name: "Chat" });
  await box.fill("showcase");
  await box.press("Enter");
  await expect(panel.locator(".agent-text .md").first()).toContainText("Small heading");
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await box.fill("hello");
  await box.press("Enter");
  await expect(panel.locator(".agent-text").last()).toContainText("You said: hello");
  // As a diagram does, drawn some frames after its text.
  const grow = (px: number) =>
    chat.evaluate(async (el, px) => {
      for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
      const last = [...el.querySelectorAll<HTMLElement>(".agent-text")].at(-1)!;
      last.style.paddingBottom = `${px}px`;
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
      return el.scrollHeight - el.scrollTop - el.clientHeight;
    }, px);
  expect(await grow(125)).toBeLessThan(2);
  // Not after a press in the chat: what was pressed stays put.
  await panel.locator(".agent-text").last().click({ position: { x: 5, y: 5 } });
  expect(await grow(325)).toBeGreaterThan(150);
});

/** Slow the mock agent's replies down (ms between streamed pieces). */
const slowReplies = (page: import("@playwright/test").Page, ms: number) =>
  page.evaluate((ms) => {
    for (const agent of window.__orchidMock!.agents.values()) agent.chunkMs = ms;
  }, ms);

test("a message sent while scrolling up brings the chat to its end; scrolling up during a reply leaves it there", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const chat = panel.getByRole("log", { name: "Chat" });
  const fromEnd = () => chat.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);
  await box.fill("showcase");
  await box.press("Enter");
  await expect(panel.getByRole("button", { name: "Copy reply" })).toBeVisible();
  await expect.poll(fromEnd).toBeLessThan(2);
  await box.fill("hello");
  // The scroll's event comes once the message is in the chat, before the chat has
  // gone to its end; the chat then grows in the frame it goes there.
  await chat.evaluate((e) => {
    new MutationObserver((_, seen) => {
      if (e.querySelectorAll(".user").length < 2) return;
      seen.disconnect();
      e.scrollTop = 0;
      requestAnimationFrame(() => e.firstElementChild!.append(Object.assign(document.createElement("div"), { style: "flex: none; height: 100px" })));
    }).observe(e, { childList: true, subtree: true });
  });
  await box.press("Enter");
  await expect(panel.locator(".agent-text").last()).toContainText("You said: hello");
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect.poll(fromEnd).toBeLessThan(2);

  // Scrolling up while a reply streams still leaves the chat where it was put.
  await slowReplies(page, 30);
  await box.fill("showcase again");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toHaveCount(3);
  await expect.poll(fromEnd).toBeLessThan(40);
  await chat.evaluate((e) => (e.scrollTop = 0));
  await page.waitForTimeout(500);
  expect(await chat.evaluate((e) => e.scrollTop)).toBe(0);
});

test("a reply can be inserted into the note, copied, and saved as a note", async ({ page }) => {
  // What is copied (WebKit's test browser has no clipboard to read back).
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) } });
  });
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("hello");
  await box.press("Enter");
  const reply = panel.locator(".agent-text");
  await expect(reply).toContainText("You said: hello");
  await expect(panel.locator(".working")).toHaveCount(0);

  await reply.hover();
  if (process.env.SHOTS) await panel.screenshot({ path: `${process.env.SHOTS}/reply-actions.png` });
  await reply.getByRole("button", { name: "Insert into note" }).click();
  await expect(page.locator(".cm-content").first()).toContainText("You said: hello");

  await reply.getByRole("button", { name: "Copy reply" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied: string[] }).copied.at(-1))).toContain("Here is **bold**");
  // A green tick in its place for a moment, as every copy button.
  const done = reply.getByRole("button", { name: "Copied" });
  await expect(done).toHaveClass(/copied/);
  await expect(done.locator("[data-icon=check]")).toHaveCount(1);

  await reply.getByRole("button", { name: "Save as note" }).click();
  await expect(activeTab(page)).toContainText("hello");
  await expect.poll(() => fileText(page, "hello.md")).toContain("You said: hello");
});

test("a message sent while the agent works waits for the reply; a message can be edited and sent again", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(model(panel, "SWE-2.1")).toBeVisible();
  await slowReplies(page, 40);
  await box.fill("first");
  await box.press("Enter");
  await expect(panel.locator(".working")).toBeVisible();
  await box.fill("second");
  await box.press("Enter");
  await expect(panel.locator(".queued .user")).toHaveText("second");
  await expect(box).toHaveValue("");
  if (process.env.SHOTS) await panel.screenshot({ path: `${process.env.SHOTS}/queued.png` });
  await slowReplies(page, 1);
  await expect(panel.locator(".queued")).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveText(["first", "second"]);
  await expect(panel.locator(".agent-text").last()).toContainText("You said: second");
  await expect(panel.locator(".working")).toHaveCount(0);

  await panel.locator(".turn").first().hover();
  await panel.getByRole("button", { name: "Edit message" }).first().click();
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("first");
  await expect(panel.locator(".agent-text").first()).toHaveCSS("opacity", "0.35");
  if (process.env.SHOTS) await panel.screenshot({ path: `${process.env.SHOTS}/edit-in-box.png` });
  await box.press("Escape");
  await expect(box).toHaveValue("");
  await expect(panel.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await expect(panel.locator(".user")).toHaveText(["first", "second"]);
  await panel.locator(".turn").first().hover();
  await panel.getByRole("button", { name: "Edit message" }).first().click();
  await box.fill("first, edited");
  await box.press("Enter");
  await expect(panel.locator(".user")).toHaveText(["first, edited"]);
  await expect(panel.locator(".agent-text")).toContainText("You said: first, edited");
});

test("chats can be searched; unseen replies show", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await expect(model(panel, "SWE-2.1")).toBeVisible();

  await box.fill("Make flashcards from this note.");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: Make flashcards");
  // Context use shows only once the chat is nearly full.
  await expect(panel.locator(".usage")).toHaveCount(0);

  await box.fill("/new");
  await box.press("Enter");
  await box.fill("hello there");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: hello there");
  await box.fill("/history");
  await box.press("Enter");
  const history = panel.getByRole("region", { name: "Chat history" });
  const search = history.getByRole("searchbox", { name: "Search chats" });
  await expect(search).toBeFocused();
  await expect(history.locator(".open")).toHaveCount(2);
  await search.fill("flash");
  await expect(history.locator(".open .title")).toHaveText(["Make flashcards from this note."]);
  await search.press("Escape");
  await expect(history.locator(".open")).toHaveCount(2);
  // esc again goes back to the chat.
  await search.press("Escape");
  await expect(history).toHaveCount(0);
  await expect(box).toBeFocused();

  // A reply that ends while the copilot is hidden marks its button.
  await slowReplies(page, 30);
  await box.fill("one more");
  await box.press("Enter");
  await page.keyboard.press("ControlOrMeta+l");
  await expect(copilot(page)).toBeHidden();
  const show = page.getByRole("button", { name: "Show copilot: new reply" });
  await expect(show).toBeVisible();
  await show.click();
  await expect(page.getByRole("button", { name: "Show copilot", exact: true })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+l");
  await expect(page.getByRole("button", { name: "Show copilot", exact: true })).toBeVisible();
});

test("a diagram in a reply that Mermaid can't parse shows as its code, marked Error", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("diagrams\n\n```mermaid\nflowchart LR\n  A[Good] --> B\n```\n\n```mermaid\nflowchart LR\n  A -->\n```");
  await box.press("Enter");
  await expect(panel.locator(".diagram svg.pele")).toContainText("Good");
  await expect(panel.locator(".agent-text pre", { hasText: "A -->" })).toBeVisible();
  await expect(panel.locator(".diagram")).toHaveCount(1);
  await expect(panel.locator(".code .bar .render-error")).toHaveText("Error");
  await expect(panel).not.toContainText("Parse error");
});

test("a code block between numbered steps has a blank line on both sides", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("steps\n\n1. Compare with a tolerance\n   ```rust\n   check();\n   ```\n2. Use integers");
  await box.press("Enter");
  const list = panel.locator(".agent-text ol");
  await expect(list.locator("li > p")).toHaveCount(2);
  await expect(list.locator("li .code")).toBeVisible();
  const gaps = await list.evaluate((ol) => {
    const line = parseFloat(getComputedStyle(ol).lineHeight);
    const [first, second] = ol.querySelectorAll("li > p");
    const code = ol.querySelector(".code")!.getBoundingClientRect();
    return [(code.top - first.getBoundingClientRect().bottom) / line, (second.getBoundingClientRect().top - code.bottom) / line];
  });
  for (const gap of gaps) expect(gap).toBeCloseTo(1, 1);
});

test("plain text in a reply shows as a cell's output does: no line numbers or language icon", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("lists\n\n```text\nLanguages:\n    Python\n    C\n```\n\n```python\nx = 1\n```");
  await box.press("Enter");
  const plain = panel.locator(".agent-text .output");
  await expect(plain.locator("pre")).toHaveText("Languages:\n    Python\n    C");
  await expect(plain.locator(".line")).toHaveCount(0);
  await expect(plain.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect(panel.locator(".agent-text .code .line")).toHaveText(["x = 1"]);
  if (process.env.SHOT) await panel.locator(".agent-text").last().screenshot({ path: process.env.SHOT });
});

test("a note the agent saves beside an empty Untitled one names and fills that one", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.createFolder("Food"));
  await page.getByRole("navigation", { name: "Files" }).getByRole("button", { name: "Food", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "New note", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "File name" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(activeTab(page)).toContainText("Untitled");

  await page.getByRole("button", { name: "Show copilot" }).click();
  const box = copilot(page).getByRole("textbox", { name: "Message to the agent" });
  await box.fill("save a new note please");
  await box.press("Enter");
  await expect(activeTab(page)).toContainText("Pork Belly");
  await expect(page.locator(".cm-content").first()).toContainText("500 g pork belly");
  await expect.poll(() => fileText(page, "Food/Pork Belly.md")).toContain("500 g pork belly");
  const files = page.getByRole("navigation", { name: "Files" });
  await expect(files.getByRole("button", { name: "Pork Belly", exact: true })).toBeVisible();
  await expect(files.getByRole("button", { name: "Untitled", exact: true })).toHaveCount(0);
  expect((await lastPrompt(page)).some((b) => b.text?.includes("“Untitled.md” has no name yet"))).toBe(true);
});

test("closed, the copilot stays built: opened again its chat is there at once, at its end, the caret in the message box", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("showcase");
  await box.press("Enter");
  await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(0, { timeout: 30_000 });
  const chat = panel.getByRole("log", { name: "Chat" });
  await chat.evaluate((c) => (c.scrollTop = 0));
  const reply = await panel.locator(".agent-text").first().evaluateHandle((el) => el);

  await page.keyboard.press("ControlOrMeta+l");
  await expect(panel).toBeHidden();
  expect(await page.locator(".pane").last().evaluate((p) => Math.round(p.getBoundingClientRect().right))).toBe(page.viewportSize()!.width - 8);

  await page.keyboard.press("ControlOrMeta+l");
  await expect(panel).toBeVisible();
  await expect(box).toBeFocused();
  expect(await reply.evaluate((el) => el.isConnected)).toBe(true);
  await expect.poll(() => chat.evaluate((c) => Math.round(c.scrollHeight - c.scrollTop - c.clientHeight))).toBeLessThan(2);
});

test("the floating copilot never jumps back as it slides into a corner", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+l");
  const win = page.getByRole("region", { name: "Copilot" });
  const bar = (await win.locator(".bar").boundingBox())!;
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(500, 200, { steps: 4 });
  // Look all the time, not once a frame: WebKit's jump came between frames, and a press then went to the note.
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".float")!;
    addEventListener("pointerup", () => {
      const xs: number[] = ((window as unknown as { xs: number[] }).xs = []);
      const end = performance.now() + 400;
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        xs.push(el.getBoundingClientRect().x);
        if (performance.now() < end) setTimeout(() => port2.postMessage(0));
        else xs.push(NaN);
      };
      setTimeout(() => port2.postMessage(0), 50);
    }, { once: true });
  });
  await page.mouse.up();
  await page.waitForFunction(() => Number.isNaN((window as unknown as { xs?: number[] }).xs?.at(-1)));
  const xs = (await page.evaluate(() => (window as unknown as { xs: number[] }).xs)).slice(0, -1);
  const home = xs.at(-1)!;
  const away = xs.map((x) => Math.abs(x - home));
  expect(Math.max(...away.map((d, i) => d - Math.min(...away.slice(0, i + 1))))).toBeLessThan(1);
});

test("the copilot floats over the panes, settles into the corner it's dragged to, resizes, and docks again", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  // It floats from the start; docked, the sidebar's button floats it again.
  await page.keyboard.press("ControlOrMeta+l");
  const win = page.getByRole("region", { name: "Copilot" });
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Dock in sidebar" }).click();
  const side = page.getByRole("complementary", { name: "Right sidebar" });
  await side.getByRole("button", { name: "Float copilot" }).click();
  await expect(win).toBeVisible();
  await expect(side).toHaveCount(0);
  await expect(win.getByRole("textbox", { name: "Message to the agent" })).toBeFocused();
  const view = page.viewportSize()!;
  let at = (await win.boundingBox())!;
  expect(at.x + at.width).toBeGreaterThan(view.width - 40);
  expect(at.y + at.height).toBeGreaterThan(view.height - 40);

  // Drag its bar up-left: it settles top-left, beside the left sidebar.
  const bar = win.locator(".bar");
  const grab = (await bar.boundingBox())!;
  await page.mouse.move(grab.x + grab.width / 2, grab.y + grab.height / 2);
  await page.mouse.down();
  await page.mouse.move(300, 10, { steps: 8 });
  await page.mouse.up();
  // Settled: done sliding (level with the tab bar comes a little before), under the tab bar.
  await expect(win).toHaveCSS("transform", "none");
  expect(Math.round((await win.boundingBox())!.y)).toBe(52);
  at = (await win.boundingBox())!;
  expect(at.x).toBeLessThan(view.width / 2);

  // The grip on its inner corner makes it bigger.
  const w0 = at.width;
  await page.mouse.move(at.x + at.width - 3, at.y + at.height - 3);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width + 96, at.y + at.height + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await win.boundingBox())!.width).toBeGreaterThan(w0 + 60);

  // Its free side edge widens it only; its free bottom edge makes it taller only.
  at = (await win.boundingBox())!;
  await page.mouse.move(at.x + at.width - 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width + 80, at.y + at.height / 2 + 30, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await win.boundingBox())!.width - at.width - 80)).toBeLessThan(4);
  expect(Math.abs((await win.boundingBox())!.height - at.height)).toBeLessThan(4);
  at = (await win.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height - 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width / 2 - 30, at.y + at.height - 62, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs(at.height - (await win.boundingBox())!.height - 60)).toBeLessThan(4);
  expect(Math.abs((await win.boundingBox())!.width - at.width)).toBeLessThan(4);

  await win.getByRole("button", { name: "Dock in sidebar" }).click();
  await expect(win).toHaveCount(0);
  await expect(side).toBeVisible();
});

test("with Reduce Motion on, the Working ring still turns, and the arc round the hidden copilot's button", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+l");
  const box = copilot(page).getByRole("textbox", { name: "Message to the agent" });
  await box.fill("slow please");
  await box.press("Enter");
  await expect(copilot(page).locator(".working .pulse i")).toHaveCSS("animation-name", "spin");
  await page.keyboard.press("ControlOrMeta+l");
  await expect
    .poll(() => page.locator(".copilot-orb.working").evaluate((orb) => getComputedStyle(orb, "::before").animationName))
    .toContain("orb-spin");
});

test("the message box is one line with the open file, model and effort on a row under it", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const field = (await panel.locator(".composer .box").boundingBox())!;
  const attach = (await panel.getByRole("button", { name: "Attach files" }).boundingBox())!;
  const send = (await panel.getByRole("button", { name: "Send" }).boundingBox())!;
  const typing = (await box.boundingBox())!;
  const chip = panel.locator(".composer .box .context.implicit");
  await expect(chip.locator(".name")).toHaveText("Ideas");
  expect((await chip.boundingBox())!.y).toBeLessThan(typing.y);
  expect(attach.y).toBeGreaterThanOrEqual(typing.y + typing.height - 1);
  expect(Math.abs(send.y - attach.y)).toBeLessThan(1.5);
  // Typing more grows the box upwards, the buttons staying at its foot.
  await box.fill("one\ntwo\nthree\nfour");
  const grown = (await panel.locator(".composer .box").boundingBox())!;
  expect(grown.height).toBeGreaterThan(field.height + 40);
  expect(Math.abs(grown.y + grown.height - (field.y + field.height))).toBeLessThan(1.5);
  expect(Math.abs((await panel.getByRole("button", { name: "Send" }).boundingBox())!.y - send.y)).toBeLessThan(1.5);
});

test("a very long paste folds into Pasted text: click puts it back, sent it shows on the message", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  const paste = (text: string) =>
    box.evaluate((el, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      // What the browser would do itself with a real paste left alone.
      return el.dispatchEvent(event);
    }, text);
  // A short one is left to the browser.
  expect(await paste("a few words")).toBe(true);
  const long = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
  expect(await paste(long)).toBe(false);
  const folded = panel.locator(".composer .box .context-row .context", { hasText: "Pasted text" });
  await expect(folded).toHaveCount(1);
  await expect(box).toHaveValue("");
  await folded.getByRole("button", { name: "Pasted text", exact: true }).click();
  await expect(folded).toHaveCount(0);
  await expect(box).toHaveValue(long);
  await box.fill("why?");
  await paste(long);
  await box.press("Enter");
  await expect(panel.locator(".user")).toHaveText("why?");
  await expect(panel.locator(".turn .sent-paste")).toHaveText("Pasted text");
  await expect(folded).toHaveCount(0);
});

test("a reply's changes open to what changed in each file, a shell command's writes too", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.keyboard.press("ControlOrMeta+l");
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("run shell");
  await box.press("Enter");
  const changed = panel.getByRole("button", { name: "2 files changed" });
  await expect(changed).toHaveAttribute("aria-expanded", "true");
  const files = panel.locator(".turn-edits .file");
  await expect(files.locator(".path")).toHaveText(["Ideas", "made by script"]);
  await files.nth(0).click();
  await expect(panel.getByRole("group", { name: "Changes to Ideas.md" }).locator(".line.add").last()).toHaveText("+Added by a script.");
  await files.nth(1).click();
  await expect(panel.getByRole("group", { name: "Changes to made by script.md" }).locator(".line.add")).toHaveText("+# Made");
  await panel.getByRole("button", { name: "Open made by script.md" }).click();
  await expect(activeTab(page)).toContainText("made by script");
  await changed.click();
  await expect(files).toHaveCount(0);
  // One file is put back alone.
  await changed.click();
  await panel.getByRole("button", { name: "Undo Ideas.md" }).click();
  await expect(files.locator(".path")).toHaveText(["made by script"]);
  await expect.poll(() => fileText(page, "Ideas.md")).not.toContain("Added by a script.");
});

test("Copilot defaults apply to new chats after a model override", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByRole("tab", { name: "Copilot" }).click();
  const defaults = page.getByRole("group", { name: "Default model" });
  const effort = page.getByRole("group", { name: "Default effort" });
  await defaults.getByRole("button", { name: "Last used" }).click();
  await defaults.getByRole("option", { name: "devin/SWE-2 Flash" }).click();
  await effort.getByRole("button", { name: "Agent default" }).click();
  await effort.getByRole("option", { name: "High" }).click();
  await expect(effort.getByRole("button", { name: "High" })).toBeVisible();
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const flash = model(panel, "SWE-2 Flash");
  await expect(flash).toBeVisible();
  await expect(flash).toContainText("High");
  await flash.click();
  await page.getByRole("option", { name: "SWE-2.1" }).click();
  await expect(model(panel, "SWE-2.1")).toBeVisible();
  await panel.getByRole("button", { name: "New chat" }).click();
  await expect(flash).toBeVisible();
});

test("the agent stops in the background and starts again at the message box, with nothing moving on screen", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("hello");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: hello");
  await expect(panel.locator(".working")).toHaveCount(0);
  const agents = () => page.evaluate(() => window.__orchidMock!.agents.size);
  await page.locator(".cm-content").first().click();
  await page.mouse.move(400, 5);
  const look = () => panel.evaluate((el) => [...el.querySelectorAll("*")].map((e) => {
    const { x, y, width, height } = e.getBoundingClientRect();
    return `${e.tagName} ${x} ${y} ${width} ${height} ${e.childElementCount ? "" : e.textContent}`;
  }));
  const before = await look();
  await page.evaluate(() => window.__orchidMock!.background(true));
  await expect.poll(agents).toBe(0);
  expect(await look()).toEqual(before);
  await page.evaluate(() => window.__orchidMock!.background(false));
  expect(await agents()).toBe(0);
  await box.focus();
  await expect.poll(agents).toBe(1);
  await expect(model(panel, "SWE-2.1")).toBeVisible();
  expect((await look()).length).toBe(before.length);
  await box.fill("and again");
  await box.press("Enter");
  await expect(panel.locator(".agent-text").nth(1)).toContainText("You said: and again");
});

test("the warm-up after launch, running late, leaves an agent stopped in the background alone", async ({ page }) => {
  // The app's 800 ms warm-up timer, held back until asked for.
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    const real = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms !== 800 || typeof fn !== "function") return real(fn, ms, ...args);
      held.push(() => fn(...args));
      return 0;
    }) as typeof window.setTimeout;
    Object.assign(window, { __runHeld: () => held.splice(0).map((run) => run()).length });
  });
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = copilot(page);
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("hello");
  await box.press("Enter");
  await expect(panel.locator(".agent-text")).toContainText("You said: hello");
  await expect(panel.locator(".working")).toHaveCount(0);
  await page.locator(".cm-content").first().click();
  const agents = () => page.evaluate(() => window.__orchidMock!.agents.size);
  await page.evaluate(() => window.__orchidMock!.background(true));
  await expect.poll(agents).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __runHeld(): number }).__runHeld())).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  expect(await agents()).toBe(0);
  await box.focus();
  await expect.poll(agents).toBe(1);
});
