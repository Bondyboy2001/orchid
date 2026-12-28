import { expect, test } from "bun:test";
import { viewOf } from "./view";

test("files open as what they are", () => {
  const views = ["Note.md", "Report.Rmd", "Report.qmd", "paper.ltx", "slides.typ", "page.HTM", "logo.svg", "photo.bmp", "Book.pdf", "talk.mov", "data.tsv", "Stats.notebook", "Makefile", "sketch.excalidraw"];
  expect(views.map(viewOf)).toEqual(["markdown", "markdown", "markdown", "latex", "typst", "html", "image", "image", "pdf", "video", "code", "code", "code", "other"]);
});
