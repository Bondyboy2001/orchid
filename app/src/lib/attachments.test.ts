// Pasted and dropped files: where they go, what they're called, and the
// link inserted for them.
import { describe, expect, test } from "vitest";
import { followedImagePath, imageExtension, linkFor, noteImagePath, pdfPageLink, pdfQuote } from "./attachments";
import { answerConfirm, openApp } from "./test-utils";

describe("a note's images", () => {
  test("go in the hidden folder, mirroring the note's folder, named after the note", () => {
    expect(noteImagePath("Lecture 3.md", "png")).toBe(".attachments/Lecture 3.png");
    expect(noteImagePath("Maths/Week 1/Lecture 3.md", "jpg")).toBe(".attachments/Maths/Week 1/Lecture 3.jpg");
  });

  test.each([
    // [image, note from, note to, image's new path]
    [".attachments/Plan.png", "Plan.md", "Roadmap.md", ".attachments/Roadmap.png"],
    [".attachments/Plan 2.png", "Plan.md", "Roadmap.md", ".attachments/Roadmap 2.png"],
    [".attachments/Plan 2.png", "Plan.md", "Work/Plan.md", ".attachments/Work/Plan 2.png"],
    [".attachments/A/Plan 1.jpg", "A/Plan.md", "B/Big plan.md", ".attachments/B/Big plan 1.jpg"],
    // Not named after the note, not an image, or not in the hidden folder: left alone.
    [".attachments/Planning.png", "Plan.md", "Roadmap.md", null],
    [".attachments/Plan v2.png", "Plan.md", "Roadmap.md", null],
    [".attachments/Plan.pdf", "Plan.md", "Roadmap.md", null],
    ["img/Plan.png", "Plan.md", "Roadmap.md", null],
  ])("%s follows %s → %s", (image, from, to, expected) => {
    expect(followedImagePath(image, from, to)).toBe(expected);
  });
});

describe("names and links", () => {
  test("image extensions from MIME types", () => {
    expect(imageExtension("image/png")).toBe("png");
    expect(imageExtension("image/svg+xml")).toBe("svg");
    expect(imageExtension("image/webp")).toBe("webp");
    expect(imageExtension("image/x-weird")).toBe("png");
  });

  test("the shortest link that still resolves to the file; embeds for media", () => {
    expect(linkFor("img/pic.png", "Note.md", ["img/pic.png"])).toBe("![[pic.png]]");
    expect(linkFor("Doc.pdf", "Note.md", ["Doc.pdf"])).toBe("![[Doc.pdf]]");
    expect(linkFor("Other.md", "Note.md", ["Other.md"])).toBe("[[Other]]");
    expect(linkFor("data.zip", "Note.md", ["data.zip"])).toBe("[[data.zip]]");
    expect(linkFor("Stats.notebook", "Note.md", ["Stats.notebook"])).toBe("[[Stats.notebook]]");
    // Another file of that name would win the bare name: use the path.
    expect(linkFor("deep/er/pic.png", "Note.md", ["pic.png", "deep/er/pic.png"])).toBe("![[deep/er/pic.png]]");
    expect(linkFor("a/Other.md", "Note.md", ["Other.md", "a/Other.md"])).toBe("[[a/Other]]");
    // …unless this one is preferred (same folder as the note).
    expect(linkFor("a/pic.png", "a/Note.md", ["pic.png", "a/pic.png"])).toBe("![[pic.png]]");
    // A name ending in .md itself keeps the extension, or it would mean another note.
    expect(linkFor("a.md.md", "Note.md", ["a.md.md"])).toBe("[[a.md.md]]");
    expect(linkFor("x/a.md.md", "Note.md", ["a.md.md", "x/a.md.md"])).toBe("[[x/a.md.md]]");
  });
});

/** An app with `Notes/Day.md` open in a (fake) editor that records insertions. */
async function withEditor(files: Record<string, string> = {}) {
  const now = () => new Date(2026, 2, 5, 9, 4, 7);
  const opened = await openApp({ "Notes/Day.md": "", ...files }, { now });
  opened.app.open("Notes/Day.md");
  await opened.app.docs.get("Notes/Day.md").load();
  const inserted: string[] = [];
  opened.app.docs.attach("Notes/Day.md", { getText: () => "", replace: () => {}, insert: (t) => inserted.push(t) });
  return { ...opened, inserted };
}

describe("a link to a PDF's page", () => {
  test("by name, labelled with the page; by path when the name is shared", () => {
    expect(pdfPageLink("books/Measure Theory.pdf", 97, ["books/Measure Theory.pdf"])).toBe("[[Measure Theory.pdf#page=97|Measure Theory, p. 97]]");
    const cvs = ["jobs/a/Harry Bond CV.pdf", "jobs/b/Harry Bond CV.pdf"];
    expect(pdfPageLink(cvs[1], 1, cvs)).toBe("[[jobs/b/Harry Bond CV.pdf#page=1|Harry Bond CV, p. 1]]");
  });
});

describe("pasting and dropping into a note", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  test("pasted images go in the hidden folder, named after the note, and are embedded at the cursor in one insertion", async () => {
    const { app, backend, inserted } = await withEditor();
    await app.pasteImages("Notes/Day.md", [{ bytes: png, type: "image/png" }, { bytes: png, type: "image/jpeg" }, { bytes: png, type: "image/png" }]);
    expect(backend.bytesOf(".attachments/Notes/Day.png")).toEqual(png);
    expect(backend.bytesOf(".attachments/Notes/Day.jpg")).toEqual(png);
    expect(backend.bytesOf(".attachments/Notes/Day 1.png")).toEqual(png);
    expect(inserted).toEqual(["![[Day.png]]\n![[Day.jpg]]\n![[Day 1.png]]"]);
    // Out of the file tree, though in the vault.
    expect(app.vault.has(".attachments/Notes/Day.png")).toBe(true);
    expect(app.vault.rows.map((r) => r.path)).not.toContain(".attachments");
  });

  test("a failed save shows a notice and inserts nothing", async () => {
    const { app, backend, inserted } = await withEditor();
    backend.failWrites = true;
    await app.pasteImages("Notes/Day.md", [{ bytes: png, type: "image/png" }]);
    expect(inserted).toEqual([]);
    expect(app.ui.notice?.text).toMatch(/couldn.t save the pasted image.*disk full/i);
  });

  test("files dropped on a note are copied in and linked (notes as links, media as embeds)", async () => {
    const { app, backend, inserted } = await withEditor({ "pic.png": "" });
    backend.outside.set("/Users/me/pic.png", png);
    backend.outside.set("/Users/me/Read me.md", new TextEncoder().encode("# hi"));
    backend.outside.set("/Users/me/folder", null);
    backend.outside.set("/Users/me/folder/inside.md", new TextEncoder().encode("x"));
    await app.dropFiles(["/Users/me/pic.png", "/Users/me/Read me.md", "/Users/me/folder"], { note: "Notes/Day.md" });
    // An image becomes one of the note's images, like a pasted one.
    expect(backend.bytesOf(".attachments/Notes/Day.png")).toEqual(png);
    expect(app.vault.has("pic 1.png")).toBe(false);
    // The folder is copied, but not linked.
    expect(inserted).toEqual(["![[Day.png]]\n[[Read me]]"]);
    expect(app.vault.has("folder/inside.md")).toBe(true);
    expect(app.ui.notice?.text).toBe("Copied the folder “folder” to the vault");
  });

  test("a folder dropped on a folder in the file tree is copied in whole, hidden files left out", async () => {
    const { app, backend } = await withEditor({ "Inbox/a.md": "", "Inbox/Course/old.md": "" });
    const bytes = (s: string) => new TextEncoder().encode(s);
    backend.outside.set("/Users/me/Course", null);
    backend.outside.set("/Users/me/Course/Index.md", bytes("# Course"));
    backend.outside.set("/Users/me/Course/week 1", null);
    backend.outside.set("/Users/me/Course/week 1/Lecture.md", bytes("# Lecture"));
    backend.outside.set("/Users/me/Course/empty", null);
    backend.outside.set("/Users/me/Course/.DS_Store", bytes("x"));
    expect(await app.dropFiles(["/Users/me/Course"], { folder: "Inbox" })).toEqual(["Inbox/Course 1"]);
    for (const p of ["Inbox/Course 1/Index.md", "Inbox/Course 1/week 1/Lecture.md", "Inbox/Course 1/empty"]) expect(app.vault.has(p), p).toBe(true);
    expect(app.vault.has("Inbox/Course 1/.DS_Store")).toBe(false);
    expect(app.vault.has("Inbox/Course/old.md")).toBe(true);
  });

  test("files dropped on a folder in the file tree go into it, unlinked", async () => {
    const { app, backend, inserted } = await withEditor({ "Inbox/a.md": "" });
    backend.outside.set("/Users/me/pic.png", png);
    await app.dropFiles(["/Users/me/pic.png"], { folder: "Inbox" });
    expect(backend.bytesOf("Inbox/pic.png")).toEqual(png);
    expect(inserted).toEqual([]);
  });
});

describe("a note's images follow it", () => {
  const files = {
    "Notes/Day.md": "![[Day.png]]\n![[Day 1.png]]\n![[other.png]]",
    ".attachments/Notes/Day.png": "a",
    ".attachments/Notes/Day 1.png": "b",
    "other.png": "c",
    "Elsewhere.md": "![[Day 1.png]]",
  };

  test("renamed with the note, links updated everywhere", async () => {
    const { app, backend } = await openApp(files);
    await app.rename("Notes/Day.md", "Monday");
    expect(app.vault.has(".attachments/Notes/Monday.png")).toBe(true);
    expect(app.vault.has(".attachments/Notes/Monday 1.png")).toBe(true);
    expect(app.vault.has("other.png")).toBe(true);
    expect((await backend.readNote("Notes/Monday.md")).text).toBe("![[Monday.png]]\n![[Monday 1.png]]\n![[other.png]]");
    expect((await backend.readNote("Elsewhere.md")).text).toBe("![[Monday 1.png]]");
    // The note keeps its "just renamed" mark (its view keeps focus right).
    expect(app.renamedJustNow("Notes/Monday.md")).toBe(true);
  });

  test("moved with the note, and with a moved folder", async () => {
    const { app, backend } = await openApp({ ...files, "Archive/Index.md": "" });
    const onDisk = async () => (await backend.tree()).map((e) => e.path).filter((p) => p.startsWith(".attachments/"));
    await app.move("Notes/Day.md", "Archive");
    expect(await onDisk()).toEqual(expect.arrayContaining([".attachments/Archive/Day.png", ".attachments/Archive/Day 1.png"]));
    await app.move("Archive", "Old");
    const after = await onDisk();
    expect(after).toEqual(expect.arrayContaining([".attachments/Old/Archive/Day.png", ".attachments/Old/Archive/Day 1.png"]));
    expect(after.some((p) => p.startsWith(".attachments/Archive"))).toBe(false);
  });
});

test.each(["Books/Book.md", "Books"])("deleting %s saves another note’s pending image reference first", async (target) => {
  const { app, backend } = await openApp({ "Books/Book.md": "![[cover.png]]", "Other.md": "", ".attachments/cover.png": "png" });
  await app.docs.get("Other.md").load();
  app.docs.attach("Other.md", { getText: () => "![[cover.png]]", replace: () => {} });
  app.docs.changed("Other.md");
  const remove = backend.deletePath.bind(backend);
  backend.deletePath = async (path) => {
    expect((await backend.readNote("Other.md")).text).toBe("![[cover.png]]");
    await remove(path);
  };
  void answerConfirm(app, true);
  expect(await app.remove(target)).toBe(true);
});

describe("deleting an image from a note", () => {
  const files = { "Day.md": "a ![[Day.png]] b", ".attachments/Day.png": "x", "Other.md": "![[Day.png]]" };

  test("removes a shared attachment embed without deleting the file", async () => {
    const { app } = await openApp(files);
    let removed = 0;
    expect(await app.deleteImage("Day.md", { target: "Day.png", markdown: false }, () => removed++)).toBe(true);
    expect(removed).toBe(1);
    expect(app.vault.has(".attachments/Day.png")).toBe(true);
  });

  test("asks for images outside attachments; an embed of a missing file just goes", async () => {
    const { app } = await openApp({ "Day.md": "![[Day.png]]", "Day.png": "x" });
    let removed = 0;
    void answerConfirm(app, false);
    expect(await app.deleteImage("Day.md", { target: "Day.png", markdown: false }, () => removed++)).toBe(false);
    expect([removed, app.vault.has("Day.png")]).toEqual([0, true]);
    expect(await app.deleteImage("Day.md", { target: "Gone.png", markdown: false }, () => removed++)).toBe(true);
    expect(removed).toBe(1);
  });
});

describe("pdfQuote", () => {
  test("joins the PDF's lines, mends split words, keeps paragraphs, and ends with the page link", () => {
    const link = "[[book.pdf#page=87|book, p. 87]]";
    expect(pdfQuote("Make sure your com-\nparison is case\ninsensitive.\n\nThen test it.", link)).toBe(
      "> Make sure your comparison is case insensitive.\n>\n> Then test it.\n>\n> [[book.pdf#page=87|book, p. 87]]\n",
    );
  });
});
