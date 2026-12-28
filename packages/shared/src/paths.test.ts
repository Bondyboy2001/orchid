import { expect, test } from "bun:test";
import kinds from "../../../crates/orchid-core/tests/fixtures/file-kinds.json";
import {
  displayName, extensionOf, fileName, fold, inFolder, isHiddenPdfPath, isImage, isLatex, isMarkdown, isNote, isNotebook, isPdf, isSource, isText, isTypeset, isTypst, joinPath, linkKey, numbered, parentOf, stem, under, withMd,
} from "./paths";

test("files are the kinds the core says they are", () => {
  const rules = { markdown: isMarkdown, notebook: isNotebook, source: isSource, image: isImage, pdf: isPdf };
  for (const [path, expected] of Object.entries(kinds)) {
    expect([path, ...Object.entries(rules).filter(([, is]) => is(path)).map(([kind]) => kind)]).toEqual([path, ...expected]);
  }
});

test("typeset files", () => {
  expect(["a.tex", "a.LTX", "a.typ", "a.txt"].map((p) => [isLatex(p), isTypst(p), isTypeset(p)]))
    .toEqual([[true, false, true], [true, false, true], [false, true, true], [false, false, false]]);
});

test("names and folders", () => {
  expect(fileName("a/b/Note.md")).toBe("Note.md");
  expect(parentOf("a/b/Note.md")).toBe("a/b");
  expect(parentOf("Note.md")).toBe("");
  expect(extensionOf("a/pic.PNG")).toBe(".PNG");
  expect(extensionOf("a/.hidden")).toBe("");
  expect(displayName("a/Note.MD")).toBe("Note");
  expect(displayName("a/pic.png")).toBe("pic.png");
});

test("stem drops only the last segment's extension", () => {
  expect(stem("books/three.pdf")).toBe("three");
  expect(stem("Ideas.md")).toBe("Ideas");
  expect(stem("books/Python Crash Course (11)/notebook.notebook")).toBe("notebook");
  expect(stem("v1.2/notes")).toBe("notes");
  expect(stem("v1.2/Release 1.2.md")).toBe("Release 1.2");
  expect(stem("data.tar.gz")).toBe("data.tar");
  expect(stem("a/.hidden")).toBe(".hidden");
});

test("notes are .md in any case", () => {
  expect(isNote("Note.MD")).toBe(true);
  expect(isNote("Note.markdown")).toBe(false);
  expect(isNote("a/.md")).toBe(false); // a dot file, as in the core
  expect(withMd("Plan")).toBe("Plan.md");
  expect(withMd("Plan.Md")).toBe("Plan.Md");
});

test("notebooks are notes, shown without .notebook", () => {
  expect(isNotebook("a/Stats.Notebook")).toBe(true);
  expect(isNote("a/Stats.notebook")).toBe(true);
  expect(isMarkdown("a/Stats.notebook")).toBe(false);
  expect(isText("Stats.notebook")).toBe(true);
  expect(displayName("a/Stats.notebook")).toBe("Stats");
  expect(withMd("Stats.notebook")).toBe("Stats.notebook");
  // Linked by its full name, as the core keys it.
  expect(linkKey("Stats.notebook")).toBe("stats.notebook");
});

test("folders and comparison", () => {
  expect(under("a/b", "a")).toBe(true);
  expect(under("a", "a")).toBe(true);
  expect(under("ab", "a")).toBe(false);
  expect(inFolder("", "x.md")).toBe("x.md");
  expect(inFolder("d", "x.md")).toBe("d/x.md");
  expect(fold("Café/É")).toBe(fold("café/é".toUpperCase()));
});

test("joinPath resolves . and .. inside the vault only", () => {
  expect(joinPath("a/b", "../c/./d.md")).toBe("a/c/d.md");
  expect(joinPath("", "../x")).toBeNull();
});

test("linkKey: folded last segment without .md (the core's link_key)", () => {
  expect(linkKey("Folder/My Note")).toBe("my note");
  expect(linkKey("My Note.md")).toBe("my note");
  expect(linkKey("pic.PNG")).toBe("pic.png");
  expect(linkKey("Cafe\u0301")).toBe(linkKey("CAFÉ.md"));
});

test("numbered names for taken paths match the core", () => {
  expect(numbered("img/pic.png", 0)).toBe("img/pic.png");
  expect(numbered("img/pic.png", 2)).toBe("img/pic 2.png");
  expect(numbered("data", 1)).toBe("data 1");
  expect(numbered("a.tar.gz", 1)).toBe("a.tar 1.gz");
  expect(numbered("v1.2/notes", 3)).toBe("v1.2/notes 3");
});

test("notes and source files have an editor", () => {
  expect(["Note.md", "a/b.rs", "a/pic.pdf"].map(isText)).toEqual([true, true, false]);
});

test("hidden .pdf paths allow PDFs inside .pdf folders and reject other dotfiles", () => {
  expect(isHiddenPdfPath("Books/.pdf/Alice.pdf")).toBe(true);
  expect(isHiddenPdfPath(".pdf/Book.PDF")).toBe(true);
  expect(isHiddenPdfPath("Books/.pdf/sub/Book.pdf")).toBe(true);
  expect(isHiddenPdfPath("Books/Alice.pdf")).toBe(false);
  expect(isHiddenPdfPath("Books/.pdf/notes.md")).toBe(false);
  expect(isHiddenPdfPath("Books/.pdf/.hidden.pdf")).toBe(false);
  expect(isHiddenPdfPath(".git/.pdf/Book.pdf")).toBe(false);
  expect(isHiddenPdfPath("Books/.pdf/../Book.pdf")).toBe(false);
});
