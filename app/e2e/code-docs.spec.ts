import { expect, type Page, test } from "@playwright/test";
import { openDemo, openNote } from "./helpers";

const DOCS = "\n```rust\nalloc::string::String\n```\n\n```rust\npub fn push_str(&mut self, string: &str)\n```\n\n---\n\nAppends a given string slice onto the end of this [`String`](https://doc.rust-lang.org/alloc/string/struct.String.html).\n\n# Panics\n\nPanics if the new capacity exceeds `isize::MAX` *bytes*.\n\n# Examples\n\n```rust\nlet mut s = String::from(\"foo\");\n\ns.push_str(\"bar\");\n\nassert_eq!(\"foobar\", s);\n```";

/** A Rust server that has docs for `push_str`, only a name for `str`, and keeps the hovers asked of it. */
async function rustNote(page: Page) {
  await openDemo(page);
  await page.evaluate(async (docs) => {
    const mock = window.__orchidMock!;
    const asked: string[] = [];
    let text = "";
    let reply: (message: string) => void = () => {};
    Object.assign(window, { asked });
    mock.lspServer = async () => ({ server: "rust", root: "/r", file: "/r/a.rs", languageId: "rust", key: "/r", settings: null });
    mock.rustWordDocs = async (word) => ({ str: "String slices.", let: "Bind a value to a variable." })[word] ?? null;
    mock.lspStart = ((_id: number, _server: string, _root: string, onMessage: (m: string) => void) => {
      reply = onMessage;
      onMessage("");
      return new Promise(() => {});
    }) as unknown as typeof mock.lspStart;
    const send = async (_id: number, message: string) => {
      const m = JSON.parse(message);
      const answer = (result: unknown) => queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "initialize") answer({ capabilities: { textDocumentSync: 1, hoverProvider: true } });
      else if (m.method === "textDocument/didOpen") text = m.params.textDocument.text;
      else if (m.method === "textDocument/didChange") text = m.params.contentChanges[0].text;
      else if (m.method === "textDocument/hover") {
        const { line, character } = m.params.position;
        const word = /^\w*/.exec(text.split("\n")[line].slice(character))![0];
        asked.push(word);
        if (word === "str") answer({ contents: { kind: "markdown", value: "\n```rust\nstr\n```" } });
        else answer(word === "push_str" ? { contents: { kind: "markdown", value: docs } } : null);
      } else if (m.id !== undefined) answer(null);
    };
    mock.lspSend = send as unknown as typeof mock.lspSend;
    mock.lspSendBatch = (async (id: number, all: string[]) => {
      for (const m of all) await send(id, m);
    }) as unknown as typeof mock.lspSendBatch;
  }, DOCS);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    const { hash } = await mock.readNote("Welcome.md");
    await mock.writeNote("Welcome.md", "Words here.\n\n```rust\nlet mut song = String::from(\"la\");\nsong.push_str(\" la\");\nlet bit: &str = \"do\"; // let go\n```\n\nAfter.\n", hash);
  });
  await openNote(page, "Welcome");
  await expect(page.locator(".cm-line", { hasText: "push_str" })).toBeVisible();
}

/** The middle of `word` in the editor. */
const middle = (page: Page, word: string) =>
  page.evaluate((word) => {
    const walk = document.createTreeWalker(document.querySelector(".cm-content")!, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const at = n.textContent!.indexOf(word);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + word.length);
      const r = range.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    throw new Error(`${word} isn't shown`);
  }, word);

/** The names asked about (`String` is asked once the caret is in a Rust block, to warm the server). */
const asked = (page: Page) => page.evaluate(() => (window as unknown as { asked: string[] }).asked.filter((name) => name !== "String"));

test("holding ⌘ over a name in a code block shows its documentation", async ({ page }) => {
  await rustNote(page);
  const card = page.locator(".cm-code-docs");
  const { x, y } = await middle(page, "push_str");

  // Without ⌘ nothing is shown, or asked of the server.
  await page.mouse.move(x, y);
  await page.waitForTimeout(300);
  await expect(card).toBeHidden();
  expect(await asked(page)).toEqual([]);

  await page.keyboard.down("ControlOrMeta");
  await expect(card).toContainText("Appends a given string slice");
  await expect(card.locator("pre").first()).toHaveText("pub fn push_str(&mut self, string: &str)");
  await expect(card.locator("pre").first().locator("span").first()).toBeVisible();
  // Its words and code are the size of the code block's.
  const size = (of: ReturnType<Page["locator"]>) => of.evaluate((e) => getComputedStyle(e).fontSize);
  const block = await size(page.locator(".cm-line", { hasText: "push_str" }));
  for (const part of ["p", "pre", "h4", "p code"]) expect(await size(card.locator(part).first())).toBe(block);
  // Staying on the name asks nothing more.
  await page.mouse.move(x + 3, y);
  await page.waitForTimeout(200);
  expect(await asked(page)).toEqual(["push_str"]);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  // Letting go closes it.
  await page.keyboard.up("ControlOrMeta");
  await expect(card).toBeHidden();
});

test("the card stays while the pointer is on it, to read, copy or follow a link", async ({ page }) => {
  await rustNote(page);
  const card = page.locator(".cm-code-docs");
  const { x, y } = await middle(page, "push_str");
  await page.mouse.move(x, y);
  await page.keyboard.down("ControlOrMeta");
  await expect(card).toBeVisible();
  const text = (await card.locator("p").first().boundingBox())!;
  await page.mouse.move(text.x + 20, text.y + 8, { steps: 4 });
  await page.keyboard.up("ControlOrMeta");
  await page.waitForTimeout(400);
  await expect(card).toBeVisible();

  await page.mouse.dblclick(text.x + 20, text.y + 8);
  expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe("Appends");
  expect(await page.evaluate(() => {
    const data = new DataTransfer();
    const e = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
    (getSelection()!.anchorNode!.parentElement as HTMLElement).dispatchEvent(e);
    return e.defaultPrevented;
  })).toBe(false);
  await card.getByRole("link").click();
  expect(await page.evaluate(() => window.__orchidMock!.opened)).toEqual(["https://doc.rust-lang.org/alloc/string/struct.String.html"]);

  await page.mouse.move(5, 5);
  await expect(card).toBeHidden();
});

test("⌘ typing, ⌘ over prose, Escape and a click show no documentation", async ({ page }) => {
  await rustNote(page);
  const card = page.locator(".cm-code-docs");
  const prose = await middle(page, "Words");
  await page.mouse.move(prose.x, prose.y);
  await page.keyboard.down("ControlOrMeta");
  await page.waitForTimeout(300);
  await page.keyboard.up("ControlOrMeta");
  expect(await asked(page)).toEqual([]);

  const { x, y } = await middle(page, "push_str");
  await page.mouse.move(x, y);
  await page.keyboard.down("ControlOrMeta");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(300);
  // It may have been asked about before the arrow came; the answer isn't shown.
  await expect(card).toBeHidden();
  await page.keyboard.up("ControlOrMeta");

  await page.keyboard.down("ControlOrMeta");
  await expect(card).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await page.keyboard.up("ControlOrMeta");

  await page.keyboard.down("ControlOrMeta");
  await expect(card).toBeVisible();
  await page.mouse.click(prose.x, prose.y);
  await expect(card).toBeHidden();
  await page.keyboard.up("ControlOrMeta");
});

test("a built-in type and a keyword show the toolchain's own docs, but not a word in a comment", async ({ page }) => {
  await rustNote(page);
  const card = page.locator(".cm-code-docs");
  await page.keyboard.down("ControlOrMeta");
  // Each word by its own colour's piece of the line.
  const piece = (text: RegExp) => page.locator(".cm-line span", { hasText: text }).first();
  for (const [word, docs] of [[/^str$/, "String slices."], [/^let$/, "Bind a value"]] as const) {
    await piece(word).hover();
    await expect(card).toContainText(docs);
    await page.mouse.move(5, 5);
    await expect(card).toBeHidden();
  }
  await piece(/^\/\/ let go$/).hover();
  await page.waitForTimeout(400);
  await expect(card).toBeHidden();
  await page.keyboard.up("ControlOrMeta");
});

test("a name crossed on and off gets its own card, and one with no docs is asked about once", async ({ page }) => {
  await rustNote(page);
  const card = page.locator(".cm-code-docs");
  const line = page.locator(".cm-line", { hasText: "let bit" });
  const [type, keyword] = [line.locator("span", { hasText: /^str$/ }), line.locator("span", { hasText: /^let$/ })];
  await expect(type).toBeVisible();
  const at = async (piece: typeof type) => {
    const b = (await piece.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const [a, b] = [await at(type), await at(keyword)];
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.move(a.x, a.y);
  await expect(card).toContainText("String slices.");
  // On to the keyword, off the text, and back, before either timer is up.
  await page.mouse.move(b.x, b.y);
  await page.mouse.move(b.x + 500, b.y);
  await page.mouse.move(b.x, b.y);
  await expect(card).toContainText("Bind a value");

  const bit = b.x + (a.x - b.x) * 0.45;
  await page.mouse.move(bit, b.y);
  await expect(card).toBeHidden();
  await page.waitForTimeout(1000);
  expect((await asked(page)).filter((name) => name === "bit")).toEqual(["bit"]);
  await page.keyboard.up("ControlOrMeta");
});
