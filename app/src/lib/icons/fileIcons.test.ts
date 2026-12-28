import { beforeAll, describe, expect, test } from "vitest";
import { fileHue, fileIcon, loadExtraFileLogos } from "./fileIcons";
import { COPILOT_PATH, TERMINAL_PATH, webTabPath } from "../paths";
import { SOURCE_KINDS } from "../sourceKinds";

beforeAll(async () => {
  await loadExtraFileLogos();
});

describe("file tree icons", () => {
  test("folders show open or closed", () => {
    expect(fileIcon("books", "folder", false)).toEqual({ logo: "folder" });
    expect(fileIcon("books", "folder", true)).toEqual({ logo: "folder-open" });
  });

  test("files show their format's logo, whatever the case of the extension", () => {
    const icon = (path: string) => fileIcon(path, path.endsWith(".md") ? "note" : "attachment", false);
    expect(icon("Ideas.md")).toEqual({ logo: "markdown" });
    expect(icon("README.md")).toEqual({ logo: "markdown" });
    expect(icon("paper.pdf")).toEqual({ logo: "pdf" });
    expect(icon("app.TS")).toEqual({ logo: "typescript" });
    expect(icon("model.py")).toEqual({ logo: "python" });
    expect(icon("test.html")).toEqual({ logo: "html" });
    expect(icon("data.json")).toEqual({ logo: "json" });
    expect(icon("grades.csv")).toEqual({ logo: "table" });
    expect(icon("photo.JPG")).toEqual({ logo: "image" });
    expect(icon("song.mp3")).toEqual({ logo: "audio" });
    expect(icon("clip.mov")).toEqual({ logo: "video" });
    expect(icon("notes.txt")).toEqual({ logo: "document" });
    expect(icon("CV.docx")).toEqual({ logo: "word" });
    expect(icon("archive.zip")).toEqual({ logo: "zip" });
    expect(icon("Makefile")).toEqual({ logo: "makefile" });
  });

  test("every kind of new source file has its language's logo", () => {
    const plain = SOURCE_KINDS.filter(({ ext }) => !("logo" in fileIcon(`x.${ext}`, "attachment", false)));
    expect(plain.map(({ name }) => name)).toEqual([]);
    expect(fileIcon("OddSum.lean", "attachment", false)).toEqual({ logo: "lean" });
  });

  test("Obsidian's formats and unknown files fall back to line icons", () => {
    expect(fileIcon("Sketch.excalidraw", "attachment", false)).toEqual({ icon: "drawing", tone: "drawing" });
    expect(fileIcon("Untitled.base", "attachment", false)).toEqual({ icon: "table", tone: "base" });
    expect(fileIcon("Stats.notebook", "note", false)).toEqual({ icon: "notebook", tone: "notebook" });
    expect(fileIcon("thing.xyz", "attachment", false)).toEqual({ icon: "file", tone: "other" });
  });
});

test("a file's kind gives its colour; what isn't a file has none", () => {
  const hues = ["a/Ideas.md", "Sums.notebook", "old.ipynb", "paper.PDF", "grades.csv", "model.py", "paper.tex", "notes.txt", "photo.jpg"].map(fileHue);
  expect(hues).toEqual(["note", "notebook", "notebook", "pdf", "data", "code", "code", "other", "other"]);
  expect([null, TERMINAL_PATH, COPILOT_PATH, webTabPath("1")].map(fileHue)).toEqual([undefined, undefined, "copilot", undefined]);
});
