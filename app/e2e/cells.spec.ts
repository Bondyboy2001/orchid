import { expect, test } from "@playwright/test";
import { DOC_END, fileText, openDemo, openNote, runCommand, scroller, scrollTo, topLine } from "./helpers";

const NOTE = "# Code\n\n```python\nx = 41\n```\n\n```python\nprint(x + 1)\n```\n\n```python\nwait\n```\n";

async function openCells(page: import("@playwright/test").Page, text = NOTE) {
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Cells.md", t), text);
  await openNote(page, "Cells");
  // The notebook's stylesheet loads with its code, just after the note shows:
  // sizes and styles read before it has aren't the page's.
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].every((link) => link.sheet));
}

test("▶ runs a block and its output appears under it", async ({ page }) => {
  await openCells(page);
  const first = page.locator(".cm-cell-first").first();
  await first.hover();
  await first.getByRole("button", { name: "Run cell" }).click();
  const output = page.locator(".cell-output").first();
  // The head is how long it took, and nothing else.
  const head = output.locator(".head");
  await expect(head.locator(".status")).toHaveClass(/\bok\b/);
  await expect(head.locator(".ran")).toHaveText(/^(\d+ ms|\d+\.\d s)$/);
});

test("⇧↵ pressed before what runs cells has loaded runs them once it has", async ({ page }) => {
  let release = () => {};
  const released = new Promise<void>((done) => (release = done));
  await page.route(/\/notebookBundle-[^/]*\.js/, async (route) => {
    await released;
    await route.continue();
  });
  await openDemo(page);
  await page.evaluate((t) => window.__orchidMock!.externalWrite("Cells.md", t), NOTE);
  await openNote(page, "Cells");
  await page.locator(".cm-content").getByText("x = 41").click();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  await page.waitForTimeout(100);
  release();
  await expect(page.locator(".cell-output").nth(1)).toContainText("42");
  expect(await fileText(page, "Cells.md")).toBe(NOTE);
});

test("a failing cell's line number is tinted, its traceback's line N moves the caret, an edit clears it", async ({ page }) => {
  await openCells(page, "```python\nx = 41\nfail\ny = 2\n```\n");
  await page.locator(".cm-content").getByText("x = 41").click();
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".cell-output .head .status")).toHaveClass(/\bbad\b/);
  const marked = page.locator(".cm-cell-error-line");
  await expect(marked).toHaveCount(1);
  await expect(marked).toHaveText("fail");
  await expect(marked).toHaveAttribute("data-ln", "2");
  await page.locator(".cell-output .tb-line").click();
  await page.keyboard.type("z"); // at the start of that line
  await expect(page.locator(".cm-content")).toContainText("zfail");
  await expect(page.locator(".cm-cell-error-line")).toHaveCount(0);
});

test("every line a Rust cell's errors point at has its number in red", async ({ page }) => {
  await openCells(page, "```rust\nlet a = 1;\nlet b = __;\nlet c = 3;\nlet d = __;\n```\n");
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    mock.runCell = async (_note, _language, _code, _id, onOutput) => {
      for (const line of [2, 4])
        onOutput({ type: "error", name: "error[E0425]", message: "cannot find value `__`", traceback: ["error[E0425]: cannot find value `__`", ` --> main.rs:${line}:9`] });
      return { count: 1, millis: 1, status: "error" };
    };
  });
  await page.locator(".cm-content").getByText("let a").click();
  await page.keyboard.press("Shift+Enter");
  const marked = page.locator(".cm-cell-error-line");
  await expect(marked).toHaveText(["let b = __;", "let d = __;"]);
  const [number, danger] = await marked.last().evaluate((line) => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = "var(--danger)";
    const colours = [getComputedStyle(line, "::before").color, getComputedStyle(probe).color];
    probe.remove();
    return colours;
  });
  expect(number).toBe(danger);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
});

test("a block's controls are all in view without the pointer or caret on it", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nx = 41\ny = 2\n```\n\n```json\n{}\n```\n");
  await page.getByText("Intro").click();
  await expect(page.locator(".cell-run")).toHaveCount(1);
  for (const control of [".cell-copy", ".cell-ask", ".cell-delete"]) {
    await expect(page.locator(control)).toHaveCount(2);
    for (const i of [0, 1]) await expect(page.locator(control).nth(i)).toHaveCSS("opacity", "1");
  }
  await expect(page.locator(".cell-run")).toHaveCSS("opacity", "1");
});

test("Send to Copilot puts the block on the message as a card, caret in the box", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nx = 41\n```\n");
  await page.getByRole("button", { name: "Send to Copilot" }).click();
  // Not the open note's own card, which sits under the box.
  await expect(page.locator(".composer .context.attachment:not(.implicit) .name")).toHaveText("Cells (3-5)");
  await expect(page.locator(".composer textarea")).toBeFocused();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/send-to-copilot.png` });
});

test("Send to Copilot sends what the block printed", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nfail\n```\n");
  const first = page.locator(".cm-cell-first").first();
  await first.hover();
  await first.getByRole("button", { name: "Run cell" }).click();
  await expect(page.locator(".cell-output")).toContainText("NameError");
  await page.getByRole("button", { name: "Send to Copilot" }).click();
  const box = page.locator(".composer textarea");
  await box.fill("why");
  await box.press("Enter");
  await expect(page.locator(".agent-text")).toContainText("Done.");
  const sent = await page.evaluate(() => {
    const agents = [...window.__orchidMock!.agents.values()];
    const prompt = agents.at(-1)!.received.filter((m) => m.method === "session/prompt").at(-1)!.params!.prompt as { text?: string }[];
    return prompt.map((b) => b.text ?? "").join("\n");
  });
  expect(sent).toContain("Its latest output:");
  expect(sent).toContain("NameError: fail");
});

test("the agent's run_block tool runs the block in its kernel and gets what it printed", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nprint(41 + 1)\n```\n");
  const reply = await page.evaluate(() => window.__orchidMock!.callTool("run_block", { path: "Cells.md", line: 4 }));
  expect(reply.isError).toBe(false);
  expect(reply.text).toContain("Status: ok");
  expect(reply.text).toContain("42");
  await expect(page.locator(".cell-output")).toContainText("42");
  // And again: the new run's result, not the old one's.
  const again = await page.evaluate(() => window.__orchidMock!.callTool("block_output", { path: "/mock/Demo Vault/Cells.md", line: 3 }));
  expect(again.text).toContain("42");
});

test("the agent's run_block tool reports a failure, a line with no block, and a block that hasn't run", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nfail\n```\n\n```python\nprint(1)\n```\n");
  const failed = await page.evaluate(() => window.__orchidMock!.callTool("run_block", { path: "Cells.md", line: 4 }));
  expect(failed.isError).toBe(false);
  expect(failed.text).toContain("Status: error");
  expect(failed.text).toContain("NameError");
  const nothing = await page.evaluate(() => window.__orchidMock!.callTool("run_block", { path: "Cells.md", line: 1 }));
  expect(nothing.isError).toBe(true);
  expect(nothing.text).toContain("No code block at line 1");
  const notRun = await page.evaluate(() => window.__orchidMock!.callTool("block_output", { path: "Cells.md", line: 8 }));
  expect(notRun.text).toContain("hasn't been run");
});

test("the agent's run_all_blocks tool gives each block's line, counts silent ones and keeps a failure whole", async ({ page }) => {
  await openCells(page, `Intro\n\n\`\`\`python\nprint(1)\n\`\`\`\n\n${"```python\nx = 41\n```\n\n".repeat(60)}\`\`\`python\nfail\n\`\`\`\n`);
  const reply = await page.evaluate(() => window.__orchidMock!.callTool("run_all_blocks", { path: "Cells.md" }));
  expect(reply.text).toContain("Ran 62 blocks, 1 failed, 60 ok with no output.");
  expect(reply.text).toContain("\nLine 3: 1\n");
  expect(reply.text).toMatch(/Line 247 \(error\):[^]*NameError/);
});

test("the agent's run_block tool opens a note that isn't open", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Other.md", "```python\nprint(7)\n```\n"));
  await expect(page.getByRole("navigation", { name: "Files" }).getByRole("button", { name: "Other", exact: true })).toBeVisible();
  const reply = await page.evaluate(() => window.__orchidMock!.callTool("run_block", { path: "Other.md", line: 1 }));
  expect(reply.text).toContain("7");
  await expect(page.locator(".cell-output")).toContainText("7");
});

test("running the last block for the agent doesn't add an empty one", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("calc.notebook", "---\nlanguage: python\n---\n\n```python\nprint(2)\n```\n"));
  await page.getByRole("navigation", { name: "Files" }).getByRole("button", { name: "calc", exact: true }).click();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  const before = await fileText(page, "calc.notebook");
  const reply = await page.evaluate(() => window.__orchidMock!.callTool("run_block", { path: "calc.notebook", line: 6 }));
  expect(reply.text).toContain("2");
  expect(await fileText(page, "calc.notebook")).toBe(before);
});

test("Delete sits right of Copy, removes the block, and isn't offered in reading view", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nx = 41\n```\n\n```json\n{}\n```\n");
  const [copy, del] = [(await page.locator(".cell-copy").first().boundingBox())!, (await page.locator(".cell-delete").first().boundingBox())!];
  expect(del.x).toBeGreaterThan(copy.x + copy.width - 1);
  expect(Math.abs(del.y - copy.y)).toBeLessThan(1);
  await page.locator(".cell-delete").first().click();
  await expect.poll(() => fileText(page, "Cells.md")).toBe("Intro\n\n```json\n{}\n```\n");
  await page.getByRole("button", { name: "Reading view", exact: true }).click();
  await expect(page.locator(".cell-copy")).toBeVisible();
  await expect(page.locator(".cell-delete")).toBeHidden();
});

test("a caret at the start of a block's fence line is drawn there, not over the controls", async ({ page }) => {
  // The controls are a widget at the block's first position: its box mustn't
  // drag the caret to the line's right edge.
  await openCells(page, "```python\nx = 41\n```\n");
  const fence = page.locator(".cm-line", { hasText: "```python" }).first();
  await fence.click();
  await page.keyboard.press("Home");
  const line = (await fence.boundingBox())!;
  const caret = (await page.locator(".cm-cursor").boundingBox())!;
  expect(caret.x - line.x).toBeLessThan(60);
});

test("output sits in a well under its block, not a slip like it, and Copy puts its text on the clipboard", async ({ page }) => {
  await openCells(page);
  await page.evaluate(() => {
    const copied: string[] = [];
    (window as unknown as { copied: string[] }).copied = copied;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) } });
  });
  await page.locator(".cm-content").getByText("x = 41").click();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  const output = page.locator(".cell-output").nth(1);
  await expect(output).toContainText("42");
  // The well's own colour, not the code block's.
  const [fill, well, block] = await page.evaluate(() => {
    const probe = document.querySelector(".pane")!.appendChild(document.createElement("div"));
    probe.style.background = "var(--output-bg)";
    const well = getComputedStyle(probe).backgroundColor;
    probe.style.background = "var(--code-block-bg)";
    const block = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return [getComputedStyle(document.querySelectorAll(".cell-output")[1]).backgroundColor, well, block];
  });
  expect(fill).toBe(well);
  expect(fill).not.toBe(block);
  const copy = output.getByRole("button", { name: "Copy output" });
  await copy.click();
  await expect(output.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(["42"]);
});

test("Stop ends a running cell; Clear outputs removes every output", async ({ page }) => {
  await openCells(page);
  await page.locator(".cm-content").getByText("wait").click();
  await page.keyboard.press("Shift+Enter");
  const output = page.locator(".cell-output");
  await expect(output).toContainText("running");
  await output.getByRole("button", { name: "Stop cell" }).click();
  await expect(output).toContainText("stopped");
  await runCommand(page, "Clear outputs");
  await expect(page.locator(".cell-output")).toHaveCount(0);
});

test("input() asks under the cell: the typed line goes to the kernel and stays shown", async ({ page }) => {
  await openCells(page, "```python\nn = input(\"Number: \")\nprint(n + 1)\n```\n\nafter\n");
  await page.locator(".cm-content").getByText("print").click();
  await page.keyboard.press("Shift+Enter");
  const output = page.locator(".cell-output");
  const field = output.getByRole("textbox", { name: "Input" });
  await expect(output.locator(".prompt")).toHaveText("Number:");
  // Typed straight away: the field has the caret, and keys stay out of the note.
  await expect(field).toBeFocused();
  await page.keyboard.type("41");
  await page.keyboard.press("Enter");
  await expect(field).toHaveCount(0);
  await expect(output.locator(".status")).toHaveClass(/\bok\b/);
  await expect(output.locator(".body")).toHaveText("Number: 41\n42\n");
  expect(await fileText(page, "Cells.md")).not.toContain("41");
});

test("typing into input() below the screen doesn't move the page", async ({ page }) => {
  const filler = Array.from({ length: 80 }, (_, i) => `line ${i}\n`).join("\n");
  await openCells(page, `${filler}\n\`\`\`python\nn = input("Number: ")\nprint(n + 1)\n\`\`\`\n\n${filler}`);
  // The block's last line on the screen's bottom edge: the field asks below it.
  for (let i = 0; i < 3; i++) await scrollTo(page, await scroller(page).evaluate((s) => s.scrollHeight / 2 - s.clientHeight + 10));
  await page.locator(".cm-content").getByText("print").click();
  const top = () => scroller(page).evaluate((s) => Math.round(s.scrollTop));
  const before = await top();
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".cell-output").getByRole("textbox", { name: "Input" })).toBeFocused();
  await page.keyboard.type("41");
  await page.waitForTimeout(100);
  expect(await top()).toBe(before);
  await page.keyboard.press("Enter");
  await expect(page.locator(".cell-output .status")).toHaveClass(/\bok\b/);
  expect(await top()).toBe(before);
});

test("Stop ends a cell waiting for input", async ({ page }) => {
  await openCells(page, "```python\nn = input(\"? \")\n```\n");
  await page.locator(".cm-content").getByText("input").click();
  await page.keyboard.press("Shift+Enter");
  const output = page.locator(".cell-output");
  await expect(output.getByRole("textbox", { name: "Input" })).toBeVisible();
  await output.getByRole("button", { name: "Stop cell" }).click();
  await expect(output.locator(".status")).toHaveText("stopped");
  await expect(output.getByRole("textbox", { name: "Input" })).toHaveCount(0);
});

test("Run all cells runs the cells after one waiting for input; it stays answerable", async ({ page }) => {
  await openCells(page, "```python\nx = 41\n```\n\n```python\nn = input(\"N: \")\nprint(n + 1)\n```\n\n```python\nprint(x + 1)\n```\n");
  await runCommand(page, "Run all cells");
  const [first, asks, last] = [0, 1, 2].map((i) => page.locator(".cell-output").nth(i));
  await expect(last.locator(".status")).toHaveClass(/\bok\b/);
  await expect(last.locator(".body")).toHaveText("42\n");
  await expect(first.locator(".status")).toHaveClass(/\bok\b/);
  await expect(asks.locator(".status")).toHaveText("waiting for input");
  await expect(asks.locator(".prompt")).toHaveText("N:");
  const field = asks.getByRole("textbox", { name: "Input" });
  await field.click();
  await page.keyboard.type("1");
  await page.keyboard.press("Enter");
  await expect(asks.locator(".status")).toHaveClass(/\bok\b/);
  await expect(asks.locator(".body")).toHaveText("N: 1\n2\n");
  await expect(asks.getByRole("textbox", { name: "Input" })).toHaveCount(0);
});

test("⇧↵ on the cell after one waiting for input runs it at once", async ({ page }) => {
  await openCells(page, "```python\nn = input(\"N: \")\n```\n\n```python\nprint(7)\n```\n");
  await page.locator(".cm-content").getByText("input").click();
  await page.keyboard.press("Shift+Enter");
  const asks = page.locator(".cell-output").first();
  await expect(asks.getByRole("textbox", { name: "Input" })).toBeVisible();
  await expect(asks.locator(".status")).toHaveText("running");
  await page.locator(".cm-content").getByText("print(7)").click();
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".cell-output").nth(1).locator(".body")).toHaveText("7\n");
  await expect(asks.locator(".status")).toHaveText("waiting for input");
  await expect(asks.getByRole("textbox", { name: "Input" })).toBeVisible();
});

test("a split shows the same output; the raw view has no run buttons", async ({ page }) => {
  await openCells(page);
  await page.locator(".cm-content").getByText("x = 41").click();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("ControlOrMeta+\\");
  await page.getByRole("region", { name: "Pane" }).first().getByRole("tab", { name: "New tab" }).click();
  await openNote(page, "Cells");
  await expect(page.locator(".cell-output")).toHaveCount(2);
  await page.keyboard.press("Shift+ControlOrMeta+E");
  await expect(page.locator(".cm-raw")).toHaveCount(1);
  await expect(page.locator(".cm-raw .cell-run")).toHaveCount(0);
  // The other pane keeps its view and its buttons.
  await expect(page.locator(".cm-editor:not(.cm-raw) .cell-run").first()).toBeAttached();
});

test("a language without a kernel runs fresh with a hint", async ({ page }) => {
  await openCells(page, "```bash\necho hi\n```\n");
  await page.locator(".cm-content").getByText("echo hi").click();
  await page.keyboard.press("Shift+Enter");
  const output = page.locator(".cell-output");
  await expect(output.locator(".status")).toHaveClass(/\bok\b/);
  await expect(output).toContainText("ran on its own");
  await expect(output).toContainText("hi");
});

test("the raw view runs nothing: ⇧↵ types a line, Run all cells says why", async ({ page }) => {
  await openCells(page);
  await page.keyboard.press("Shift+ControlOrMeta+E");
  await expect(page.locator(".cm-raw")).toHaveCount(1);
  await page.locator(".cm-content").getByText("x = 41").click();
  await page.keyboard.press("Shift+Enter");
  await runCommand(page, "Run all cells");
  await expect(page.getByRole("status")).toHaveText("Switch to editing or reading view to run cells");
  expect(await page.evaluate(() => window.__orchidMock!.cellsRun)).toEqual([]);
});

test("⇧⌘C inserts a code block, the cursor on its code line, in the language of the block before it", async ({ page }) => {
  await openCells(page, "Intro\n\n");
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("ControlOrMeta+Shift+C");
  await page.keyboard.type("print(1)");
  await expect.poll(() => fileText(page, "Cells.md")).toBe("Intro\n\n```\nprint(1)\n```");
  // Its language typed, the next block takes it.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  await page.keyboard.type("python");
  await page.keyboard.press(DOC_END);
  await page.keyboard.press("Enter");
  await page.keyboard.press("ControlOrMeta+Shift+C");
  await page.keyboard.type("print(2)");
  await expect.poll(() => fileText(page, "Cells.md")).toBe("Intro\n\n```python\nprint(1)\n```\n```python\nprint(2)\n```");
  await expect(page.locator(".cell-run")).toHaveCount(2);
});

test("a note's code is coloured from the first moment it shows, not a moment later", async ({ page }) => {
  // The editor waits up to 80 ms for a note's languages before drawing it
  // (Editor.svelte), then draws it plain. Fetching and compiling Python's
  // chunk from the preview server can take longer than that while the rest
  // of the suite loads the machine, so that wait is made longer here: what is
  // tested is that the editor waits for the language, not how fast it loads.
  await page.addInitScript(() => {
    const setTimeout = window.setTimeout;
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => setTimeout(fn, ms === 80 ? 5000 : ms, ...rest)) as typeof window.setTimeout;
  });
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Colours.md", "```python\ndef f():\n    return 1\n```\n"));
  // Whether the keyword is already marked out when the code first appears
  // (its colour can't be read there: WebKit holds new style rules back while
  // the notebook's stylesheet is still loading).
  await page.evaluate(() => {
    const seen = new MutationObserver(() => {
      const line = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent?.startsWith("def f"));
      if (!line) return;
      seen.disconnect();
      const def = [...line.querySelectorAll("span")].find((s) => s.textContent === "def");
      (window as unknown as { firstMark: string }).firstMark = def?.className ? "marked" : "plain";
    });
    seen.observe(document.body, { childList: true, subtree: true });
  });
  await openNote(page, "Colours");
  await expect.poll(() => page.evaluate(() => (window as unknown as { firstMark?: string }).firstMark)).toBe("marked");
  await expect(page.locator(".cm-line", { hasText: "def f" }).getByText("def", { exact: true })).toHaveCSS("color", "rgb(123, 63, 196)");
});

test("a block's fences and code start level, and so does a selection over them", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nx = 1\n\ny = 2\n```\n");
  // From the start of the opening fence to the end of the closing one.
  await page.locator(".cm-line", { hasText: "x = 1" }).click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await expect(page.locator(".cm-code-selection").first()).toBeVisible();
  const lefts = await page.evaluate(() => {
    const textLeft = (line: Element) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      return Math.round(range.getClientRects()[0]?.left ?? line.getBoundingClientRect().left);
    };
    const lines = [...document.querySelectorAll(".cm-line.cm-codeblock")].filter((l) => l.textContent);
    const marks = [...document.querySelectorAll(".cm-code-selection")].map((m) => Math.round(m.getBoundingClientRect().left));
    return { text: [...new Set(lines.map(textLeft))], marks: [...new Set(marks)] };
  });
  expect(lefts.text).toHaveLength(1);
  expect(lefts.marks).toEqual(lefts.text);
});

test("a selection on a block's first or last line covers the line, not the block's padding", async ({ page }) => {
  await openCells(page, "Intro\n\n```python\nx = 1\n```\n");
  await page.locator(".cm-line", { hasText: "x = 1" }).click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await expect(page.locator(".cm-code-selection")).toHaveCount(3);
  const gaps = await page.evaluate(() => {
    const lines = [...document.querySelectorAll<HTMLElement>(".cm-line.cm-codeblock")];
    const marks = [...document.querySelectorAll(".cm-code-selection")].map((m) => m.getBoundingClientRect());
    return lines.map((l, i) => {
      const box = l.getBoundingClientRect();
      const style = getComputedStyle(l);
      return [Math.round(marks[i].top - box.top - parseFloat(style.paddingTop)) + 0, Math.round(box.bottom - parseFloat(style.paddingBottom) - marks[i].bottom) + 0];
    });
  });
  expect(gaps).toEqual([[0, 0], [0, 0], [0, 0]]);
});

test("code lines show their numbers, which aren't part of the text", async ({ page }) => {
  await openCells(page, "```python\na = 1\nb = 2\n```\n");
  const numbers = await page.evaluate(() =>
    [...document.querySelectorAll(".cm-code-numbered")].map((l) => getComputedStyle(l, "::before").content),
  );
  expect(numbers).toEqual(['"1"', '"2"']);
  await expect(page.locator(".cm-line", { hasText: "a = 1" })).toHaveText("a = 1");
});

test("clicking Run leaves the code: no caret stays blinking in it", async ({ page }) => {
  await openCells(page, "```python\nprint(1)\n```\n");
  await page.locator(".cm-content").getByText("print(1)").click();
  await expect(page.locator(".cm-editor").first()).toHaveClass(/cm-focused/);
  await page.locator(".cm-cell-first").first().getByRole("button", { name: "Run cell" }).click();
  await expect(page.locator(".cell-output .status")).toHaveClass(/\bok\b/);
  await expect(page.locator(".cm-editor").first()).not.toHaveClass(/cm-focused/);
});

test("long output shows in full, or scrolls at about 24 lines with Expand cell output off", async ({ page }) => {
  const lines = Array.from({ length: 30 }, (_, i) => `print(${i})`).join("\n");
  await openCells(page, `\`\`\`python\n${lines}\n\`\`\`\n`);
  await page.locator(".cm-cell-first").first().getByRole("button", { name: "Run cell" }).click();
  const body = page.locator(".cell-output .body");
  await body.scrollIntoViewIfNeeded();
  await expect(body).toContainText("29");
  const overflow = () => body.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(await overflow()).toBe(0);
  expect(await body.evaluate((el) => getComputedStyle(el).overflowY)).toBe("visible");

  await page.keyboard.press("ControlOrMeta+,");
  const expand = page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "Expand cell output" });
  await expect(expand).toHaveAttribute("aria-checked", "true");
  await expand.click();
  await page.keyboard.press("Escape");
  await expect.poll(overflow).toBeGreaterThan(0);
  const lineHeight = await body.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  expect(Math.round((await body.evaluate((el) => el.clientHeight)) / lineHeight)).toBe(24);
});

// Running never moves the page: the first line on screen stays where it is.
const LONG = Array.from({ length: 40 }, (_, i) => `# Cell ${i}\n\n\`\`\`python\nx${i} = ${i}\nprint(x${i})\n\`\`\`\n`).join("\n");

test("⇧↵ on a cell low on screen leaves the page where it is; typing brings the caret back", async ({ page }) => {
  await openCells(page, LONG);
  await scrollTo(page, 1500);
  const box = (await page.locator(".cm-scroller").first().boundingBox())!;
  const lines = page.locator(".cm-content .cm-line", { hasText: /^print\(x\d+\)$/ });
  let low = lines.first();
  for (let i = (await lines.count()) - 1; i >= 0; i--) {
    const b = await lines.nth(i).boundingBox();
    if (b && b.y + b.height < box.y + box.height - 10) { low = lines.nth(i); break; }
  }
  const at = (await low.boundingBox())!;
  await page.mouse.click(at.x + 5, at.y + at.height / 2);
  const before = await topLine(page);
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".cell-output .status").first()).toHaveClass(/\bok\b/);
  await page.waitForTimeout(300);
  expect(await topLine(page)).toEqual(before);
  await page.keyboard.type("z");
  await expect.poll(() => page.evaluate((bottom) => getSelection()!.getRangeAt(0).getBoundingClientRect().bottom < bottom, box.y + box.height)).toBe(true);
});

test("closing the palette leaves the page where it is, with the caret off screen", async ({ page }) => {
  await openCells(page, LONG);
  await page.locator(".cm-content").getByText("x0 = 0").click();
  await scrollTo(page, 3000);
  const before = await topLine(page);
  await page.keyboard.press("ControlOrMeta+p");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  expect(await topLine(page)).toEqual(before);
});

test("Run all cells leaves the page where it is as outputs go in above it", async ({ page }) => {
  await openCells(page, LONG);
  await scrollTo(page, 3000);
  const before = await topLine(page);
  await runCommand(page, "Run all cells");
  await expect(page.locator(".cell-output").first()).toBeVisible();
  await page.waitForTimeout(800);
  // The same line, still there. (Not "the top line again": one lying across
  // the edge by a fraction of a pixel would count after and not before.)
  const moved = await page.locator(".cm-scroller").first().evaluate(
    (scroller, was) => Math.min(...[...scroller.querySelectorAll(".cm-line")].filter((l) => l.textContent!.trim() === was.text).map((l) => Math.abs(l.getBoundingClientRect().top - was.y))),
    before!,
  );
  expect(moved).toBeLessThan(2);
});
