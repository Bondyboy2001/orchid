import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { activeTab, openDemo } from "./helpers";

/** An agent outside Orchid (over `Orchid --mcp`) calls `tool`. */
const call = (page: Page, tool: string, args: Record<string, unknown>) =>
  page.evaluate(([t, a]) => window.__orchidMock!.callTool(t as string, a as Record<string, unknown>), [tool, args] as const);

test("an agent outside Orchid reads a closed PDF's highlights and bookmarks, and shows its page", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/outline.pdf", import.meta.url))];
  await page.evaluate((b) => window.__orchidMock!.createAttachment("paper.pdf", Uint8Array.from(b)), bytes);

  // Not open in any tab: read for the call.
  const highlights = await call(page, "pdf_annotations", { path: "paper.pdf" });
  expect(highlights.isError).toBe(false);
  expect(highlights.text).toContain("Marked words");
  const bookmarks = await call(page, "outline", { path: "paper.pdf" });
  expect(bookmarks.text).toMatch(/^Bookmarks of “paper.pdf”:\n.*p\. 1: /);

  expect((await call(page, "open_in_orchid", { path: "paper.pdf", page: 2 })).text).toBe("Showing “paper.pdf” at page 2.");
  await expect(activeTab(page)).toContainText("paper");
  await expect(page.getByRole("toolbar", { name: "PDF" }).getByRole("textbox", { name: "Page" })).toHaveValue("2");
});

test("a PDF in a hidden .pdf folder opens from an agent's call and from a link in the chat", async ({ page }) => {
  await openDemo(page);
  const bytes = [...readFileSync(new URL("./fixtures/outline.pdf", import.meta.url))];
  const path = "Books/.pdf/My Book.pdf";
  // On disk only: hidden files aren't announced to the window.
  await page.evaluate(([p, b]) => void window.__orchidMock!["files"].set(p, b.map((c) => String.fromCharCode(c)).join("")), [path, bytes] as const);
  const pageBox = page.getByRole("toolbar", { name: "PDF" }).getByRole("textbox", { name: "Page" });

  expect((await call(page, "open_in_orchid", { path: "Books/.pdf/Gone.pdf", page: 2 })).isError).toBe(true);
  expect((await call(page, "pdf_annotations", { path })).text).toContain("Marked words");

  await page.getByRole("button", { name: "Show copilot" }).click();
  const panel = page.locator("aside[aria-label=\"Right sidebar\"], section[aria-label=\"Copilot\"]");
  const box = panel.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("see [p. 2](Books/.pdf/My%20Book.pdf#page=2)");
  await box.press("Enter");
  await panel.locator(".agent-text").getByRole("link", { name: "p. 2" }).click();
  await expect(activeTab(page)).toContainText("My Book");
  await expect(pageBox).toHaveValue("2");
  expect((await call(page, "open_in_orchid", { path, page: 1 })).text).toBe(`Showing “${path}” at page 1.`);
  await expect(pageBox).toHaveValue("1");
});
