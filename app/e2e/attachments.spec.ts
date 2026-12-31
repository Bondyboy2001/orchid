import { expect, test, type Page } from "@playwright/test";
import { DOC_END, fileText, openDemo, openNote, tree } from "./helpers";

test("a pasted image goes in the hidden folder, named after the note, embedded at the cursor; one undo removes the embed", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type("Look: ");
  await page.locator(".cm-content").evaluate((el) => {
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
    const e = new Event("paste", { bubbles: true, cancelable: true });
    const data = { files: [file], items: [], types: ["Files"], getData: () => "" };
    Object.defineProperty(e, "clipboardData", { value: data });
    el.dispatchEvent(e);
  });
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/Look: !\[\[Ideas\.png\]\]/);
  expect(await page.evaluate(async () => (await window.__orchidMock!.tree()).some((e) => e.path === ".attachments/Ideas.png"))).toBe(true);
  await expect(tree(page).getByRole("button", { name: "Ideas.png" })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => fileText(page, "Ideas.md")).toMatch(/Look: $/);
});

test("files dropped from Finder onto a note are copied in and linked where they land", async ({ page }) => {
  await openDemo(page);
  await openNote(page, "Ideas");
  const line = page.locator(".cm-line", { hasText: "Some thoughts" });
  const box = (await line.boundingBox())!;
  await page.evaluate(({ x, y }) => {
    const mock = window.__orchidMock!;
    mock.outside.set("/Users/me/Desktop/diagram.png", new Uint8Array([1, 2]));
    mock.outside.set("/Users/me/Desktop/Plan.md", new TextEncoder().encode("# Plan"));
    mock.dropFiles(["/Users/me/Desktop/diagram.png", "/Users/me/Desktop/Plan.md"], { x, y });
  }, { x: box.x + 1, y: box.y + box.height / 2 });
  // The image becomes one of the note's images, named after it.
  await expect.poll(() => fileText(page, "Ideas.md")).toContain("![[Ideas.png]]\n[[Plan]]Some thoughts");
});

test("a folder dragged in from Finder lights up the folder under it and lands inside, contents and all", async ({ page }) => {
  await openDemo(page);
  const projects = tree(page).getByRole("button", { name: "Projects", exact: true });
  const box = (await projects.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.evaluate((at) => {
    const mock = window.__orchidMock!;
    mock.outside.set("/Users/me/Course", null);
    mock.outside.set("/Users/me/Course/Index.md", new TextEncoder().encode("# Course"));
    mock.outside.set("/Users/me/Course/week 1", null);
    mock.outside.set("/Users/me/Course/week 1/Lecture.md", new TextEncoder().encode("# Lecture"));
    mock.dragFilesOver(at);
  }, at);
  // Highlighted while held over, and opened after a moment, as for drags inside the tree.
  await expect(projects).toHaveClass(/\bdrop\b/);
  await expect(projects).toHaveAttribute("aria-expanded", "true");
  await page.evaluate((at) => window.__orchidMock!.dropFiles(["/Users/me/Course"], at), at);
  await expect(projects).not.toHaveClass(/\bdrop\b/);
  await expect(tree(page).getByRole("button", { name: "Course", exact: true })).toBeVisible();
  const paths = await page.evaluate(async () => (await window.__orchidMock!.tree()).map((e) => e.path));
  expect(paths).toEqual(expect.arrayContaining(["Projects/Course/Index.md", "Projects/Course/week 1/Lecture.md"]));
});

async function deleteEmbeddedImage(page: Page) {
  await page.locator("img.cm-embed-img").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete image" }).click();
}

test("Delete image keeps a shared attachment and removes only this note’s embed without asking", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    await mock.createAttachment(".attachments/Pics.png", new Uint8Array([1]));
    await mock.createNote("Other.md", "![[Pics.png]]");
    await mock.createNote("Pics.md", "Before\n![[Pics.png]]\nAfter\n");
  });
  await openNote(page, "Pics");
  await expect(tree(page).getByRole("button", { name: ".attachments" })).toHaveCount(0);
  await deleteEmbeddedImage(page);
  await expect(page.locator("img.cm-embed-img")).toHaveCount(0);
  await expect.poll(() => fileText(page, "Pics.md")).toBe("Before\nAfter\n");
  expect(await fileText(page, "Other.md")).toBe("![[Pics.png]]");
  expect(await page.evaluate(async () => (await window.__orchidMock!.tree()).some(e => e.path === ".attachments/Pics.png"))).toBe(true);
});

test("Delete image asks before trashing a regular vault image and removing its embed", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    await mock.createAttachment("Pics.png", new Uint8Array([1]));
    await mock.createNote("Pics.md", "Before\n![[Pics.png]]\nAfter\n");
  });
  await openNote(page, "Pics");
  const exists = () => page.evaluate(async () => (await window.__orchidMock!.tree()).some(e => e.path === "Pics.png"));
  const ask = page.getByRole("alertdialog", { name: "Delete image? Pics" });
  await deleteEmbeddedImage(page);
  await expect(ask).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(page.locator("img.cm-embed-img")).toHaveCount(1);
  expect(await exists()).toBe(true);

  await deleteEmbeddedImage(page);
  await expect(ask).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("img.cm-embed-img")).toHaveCount(0);
  await expect.poll(() => fileText(page, "Pics.md")).toBe("Before\nAfter\n");
  await expect.poll(exists).toBe(false);
});

test("an embedded image's top-right button shows its Markdown for editing; reading view has none", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="plum"/></svg>';
    await mock.createAttachment(".attachments/Shape.svg", new TextEncoder().encode(svg));
    await mock.createNote("Shapes.md", "Before\n\n![[Shape.svg|200]]\n\nAfter\n");
  });
  await openNote(page, "Shapes");
  const editor = page.locator(".cm-content");
  await editor.getByText("After").click();
  const embed = editor.locator(".cm-embed");
  const button = embed.getByRole("button", { name: "Edit the Markdown of Shape.svg" });
  const buttons = embed.locator(".cm-embed-actions");
  // Shown while editing, without a hover.
  await expect(buttons).toHaveCSS("opacity", "1");
  await button.click();
  await expect(editor).toBeFocused();
  await expect(editor.getByText("![[Shape.svg|200]]")).toBeVisible();
  await expect(embed).toHaveCount(0);
  await page.keyboard.type("x");
  await expect.poll(() => fileText(page, "Shapes.md")).toContain("![[Shape.svg|200]]x");

  await page.getByRole("button", { name: "Reading view", exact: true }).click();
  await expect(embed).toHaveCount(1);
  await expect(buttons).toHaveCSS("opacity", "0");
  await embed.hover();
  await expect(button).toBeHidden();
});

test("standalone note images share a centered frame in editing and reading views", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(async () => {
    const mock = window.__orchidMock!;
    for (const [name, width, height] of [["Wide", 800, 200], ["Tall", 100, 400]]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%"/></svg>`;
      await mock.createAttachment(`${name}.svg`, new TextEncoder().encode(svg));
    }
    await mock.createNote("Gallery.md", "Photos\n\n![[Wide.svg|200]]\n\n![Tall](Tall.svg)\n\n> [!figure] Figure 1\n> ![[Wide.svg|200]]\n> Caption\n\n> [!note] Setup\n> Text\n> \n> ![Tall](Tall.svg)\n> \n> ![[Wide.svg|200]]\n> \n> Beside ![[Wide.svg|50]]\n\n> ![Tall](Tall.svg)\n> quoted\n");
  });
  await openNote(page, "Gallery");
  const images = page.locator(".cm-content .cm-embed-img");
  for (const reading of [false, true]) {
    if (reading) await page.getByRole("button", { name: "Reading view", exact: true }).click();
    await expect(images).toHaveCount(7);
    await expect(page.locator(".cm-callout-last").first()).not.toHaveCSS("text-align", "center");
    await expect.poll(() => images.evaluateAll(nodes => nodes.every(node => (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
    const frames = await images.evaluateAll(nodes => nodes.map(node => {
      const { x, width, height } = node.getBoundingClientRect();
      const line = node.closest(".cm-line")!;
      const box = line.getBoundingClientRect();
      // Of the line's text: a quote's is indented on the left alone.
      const { paddingLeft, paddingRight } = getComputedStyle(line);
      const middle = (box.left + parseFloat(paddingLeft) + box.right - parseFloat(paddingRight)) / 2;
      return { width, height, offset: x + width / 2 - middle };
    }));
    expect(frames[0].width).toBeGreaterThan(0);
    expect(frames[0].width).toEqual(frames[1].width);
    expect(frames[0].height).toEqual(frames[1].height);
    // All centred, in a callout or quote too, but the one in a sentence.
    const [inSentence] = frames.splice(5, 1);
    expect(inSentence.offset).toBeLessThan(-50);
    for (const frame of frames) expect(Math.abs(frame.offset)).toBeLessThan(1);
    if (!reading) {
      // Each image's <> button is a bare icon just right of the painted picture
      // (not of its 4:3 frame), never over it.
      const placements = await images.evaluateAll(nodes => nodes.map(node => {
        const img = node as HTMLImageElement;
        const rect = img.getBoundingClientRect();
        const frameRatio = rect.width / rect.height;
        const imageRatio = img.naturalWidth / img.naturalHeight;
        const drawW = imageRatio < frameRatio ? rect.height * imageRatio : rect.width;
        const drawH = imageRatio > frameRatio ? rect.width / imageRatio : rect.height;
        const paintedRight = rect.right - (rect.width - drawW) / 2;
        const paintedTop = rect.top + (rect.height - drawH) / 2;
        const button = img.closest(".cm-embed")!.querySelector(".cm-embed-source")!;
        const btn = button.getBoundingClientRect();
        const bg = getComputedStyle(button).backgroundColor;
        return {
          gap: btn.left - paintedRight,
          top: btn.top - paintedTop,
          bg,
        };
      }));
      for (const p of placements) {
        expect(p.gap).toBeGreaterThanOrEqual(0);
        expect(p.gap).toBeLessThan(8);
        expect(Math.abs(p.top)).toBeLessThan(2);
        expect(p.bg).toBe("rgba(0, 0, 0, 0)");
      }
    }
  }
});
