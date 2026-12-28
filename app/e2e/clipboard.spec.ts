import { expect, test, type Page } from "@playwright/test";
import { openDemo, openNote } from "./helpers";

type Tile = { view: import("@codemirror/view").EditorView };

/** Open a new note of `text`, once its editor holds it and has the focus: the
 *  note before stays on screen meanwhile, and an editor without the focus
 *  leaves a copy alone. */
async function openWith(page: Page, name: string, text: string) {
  await page.evaluate(([path, t]) => window.__orchidMock!.createNote(path, t), [`${name}.md`, text] as const);
  await openNote(page, name);
  const shown = () =>
    page.locator(".cm-content").first().evaluate((el) => {
      const content = el as unknown as { cmTile?: Tile; cmView?: Tile };
      const view = (content.cmTile ?? content.cmView)!.view;
      return { text: view.state.doc.toString(), focused: view.hasFocus };
    });
  await expect.poll(shown).toEqual({ text, focused: true });
}

/** Select the open note's code lines (its `if x:` through its `print(1)`) and copy them. */
async function copyCode(page: Page): Promise<string> {
  return page.locator(".cm-content").first().evaluate((el) => {
    const content = el as unknown as { cmTile?: Tile; cmView?: Tile };
    const view = (content.cmTile ?? content.cmView)!.view;
    const text = view.state.doc.toString();
    const from = text.indexOf("if x:");
    const to = text.indexOf("print(1)") + "print(1)".length;
    view.dispatch({ selection: { anchor: from, head: to } });
    const data = new DataTransfer();
    const event = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(event);
    return data.getData("text/plain");
  });
}

/** Paste `text` at `at` in the open note; the document after. */
async function pasteText(page: Page, at: number, text: string): Promise<string> {
  return page.locator(".cm-content").first().evaluate(
    (el, [pos, pasted]) => {
      const content = el as unknown as { cmTile?: Tile; cmView?: Tile };
      const view = (content.cmTile ?? content.cmView)!.view;
      view.dispatch({ selection: { anchor: pos } });
      const data = new DataTransfer();
      data.setData("text/plain", pasted);
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      view.contentDOM.dispatchEvent(event);
      return view.state.doc.toString();
    },
    [at, text] as const,
  );
}

const CODE = "if x:\n    print(1)";

test("code copied from a block in a quote or list keeps its indentation", async ({ page }) => {
  await openDemo(page);
  const quote = "Before\n\n> ```python\n> if x:\n>     print(1)\n> ```\n\nAfter\n";
  await openWith(page, "Quoted", quote);
  expect(await copyCode(page)).toBe(CODE);

  const list = "Before\n\n- item\n\n  ```python\n  if x:\n      print(1)\n  ```\n\nAfter\n";
  await openWith(page, "Listed", list);
  expect(await copyCode(page)).toBe(CODE);
});

test("code pasted into a quoted block takes the quote's prefix", async ({ page }) => {
  await openDemo(page);
  const quote = "Before\n\n> ```python\n> \n> ```\n\nAfter\n";
  await openWith(page, "Quoted paste", quote);
  const at = quote.indexOf("\n> \n") + 3;
  expect(await pasteText(page, at, "a = 1\n    b = 2")).toBe("Before\n\n> ```python\n> a = 1\n>     b = 2\n> ```\n\nAfter\n");
});

test("code pasted into a listed block takes the list's indent", async ({ page }) => {
  await openDemo(page);
  const list = "Before\n\n- item\n\n  ```python\n  \n  ```\n\nAfter\n";
  await openWith(page, "Listed paste", list);
  const at = list.indexOf("\n  \n") + 3;
  expect(await pasteText(page, at, "a = 1\n    b = 2")).toBe("Before\n\n- item\n\n  ```python\n  a = 1\n      b = 2\n  ```\n\nAfter\n");
});

test("indented code copied from first char keeps line 1 indent and pastes into an indented line", async ({ page }) => {
  await openDemo(page);
  const src = "Before\n\n```python\ndef f():\n    if x:\n        print(1)\n```\n\nAfter\n";
  await openWith(page, "Indented copy", src);
  const copied = await copyCode(page);
  expect(copied).toBe("    if x:\n        print(1)");

  const dst = "Before\n\n```python\ndef g():\n    \n```\n\nAfter\n";
  await openWith(page, "Indented paste", dst);
  const at = dst.indexOf("\n    \n") + 5;
  expect(await pasteText(page, at, copied)).toBe("Before\n\n```python\ndef g():\n    if x:\n        print(1)\n```\n\nAfter\n");
});
