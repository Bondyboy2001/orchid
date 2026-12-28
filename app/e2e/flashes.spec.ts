import { expect, test, type Page } from "@playwright/test";
import { openDemo, openNote, runCommand } from "./helpers";

// What shows for a frame or two and goes again, or moves over as the rest
// comes: seen as a flash, and missed by a test that waits for the end.

/** Note `selector`'s left edge and width in every frame drawn, until `frames`
 *  is called: null in a frame without it. */
async function watch(page: Page, selector: string) {
  await page.evaluate((selector) => {
    const seen: ([number, number] | null)[] = [];
    let on = true;
    const look = () => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      seen.push(box ? [Math.round(box.left), Math.round(box.width)] : null);
      if (on) requestAnimationFrame(look);
    };
    look();
    (window as unknown as { frames: () => Promise<typeof seen> }).frames = async () => {
      // What's just come has a frame of its own to be seen in.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      on = false;
      return seen;
    };
  }, selector);
  return () => page.evaluate(() => (window as unknown as { frames: () => Promise<([number, number] | null)[]> }).frames());
}

test("the open file stays in view, full width, as the sidebar slides shut and open", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  for (const _ of ["shut", "open"]) {
    const frames = await watch(page, ".panes .cm-content");
    await page.keyboard.press("ControlOrMeta+b");
    await expect(page.locator(".shell.slide-opening, .shell.slide-closing")).toHaveCount(1);
    await expect(page.locator(".shell.slide-opening, .shell.slide-closing")).toHaveCount(0);
    const drawn = await frames();
    expect(Math.min(...drawn.map((f) => f?.[1] ?? 0))).toBeGreaterThan(400);
    // Moved over once, not a little at one end of the slide and the rest at the other.
    expect(new Set(drawn.map((f) => f?.join())).size).toBe(2);
  }
});

test("the window stays dimmed from the palette to the dialog it opens", async ({ page }) => {
  // A dialog's code comes from disk, the first time.
  await page.route(/IconPicker|NoteHistory|FolderEnvironment|WebsiteUrlDialog|SourceKindPicker/, async (route) => {
    await new Promise((done) => setTimeout(done, 60));
    await route.continue();
  });
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("textbox", { name: "Command" }).fill("Open web viewer");
  const frames = await watch(page, ".modal-backdrop");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Open web viewer" })).toBeVisible();
  expect(await frames()).not.toContain(null);
});

test("a note's history doesn't move over once it's known there is none", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Welcome");
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const ask = mock.noteHistory.bind(mock);
    mock.noteHistory = async (path) => {
      await new Promise((done) => setTimeout(done, 60));
      return ask(path);
    };
  });
  const frames = await watch(page, '[aria-label="Note history"] .pane');
  await runCommand(page, "Note history");
  await expect(page.getByText("No earlier versions")).toBeVisible();
  expect(new Set((await frames()).filter((f) => f).map((f) => f!.join())).size).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Note history" })).toHaveCount(0);
});
