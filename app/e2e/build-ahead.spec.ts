import { expect, test } from "@playwright/test";
import { openDemo, openNote } from "./helpers";

test("a Rust program is built once typing in it rests, and other cells aren't", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => window.__orchidMock!.externalWrite("Prog.notebook",
    "---\nlanguage: rust\n---\n\n```rust\nfn main() { let a = 1; }\n```\n\n```rust\nlet b = 2;\n```\n"));
  await openNote(page, "Prog");
  const built = () => page.evaluate(() => window.__orchidMock!.builtAhead);
  await page.locator(".cm-line", { hasText: "let b = 2" }).click();
  await page.waitForTimeout(500);
  expect(await built()).toEqual([]);
  await page.locator(".cm-line", { hasText: "fn main" }).click();
  await expect.poll(built).toEqual(["fn main() { let a = 1; }"]);
  await page.keyboard.press("End");
  await page.keyboard.type(" // ok");
  await expect.poll(built).toEqual(["fn main() { let a = 1; }", "fn main() { let a = 1; } // ok"]);
});
