import { describe, expect, it } from "vitest";
import { scrollToRow, treeStep, type TreeRow } from "./treeKeys";

const folder = (depth: number, expanded: boolean): TreeRow => ({ kind: "folder", depth, expanded });
const note = (depth: number): TreeRow => ({ kind: "note", depth, expanded: false });

// 0 Projects/        (open)
// 1   Archive/       (closed)
// 2   Docs/          (open)
// 3     spec.md
// 4   plan.md
// 5 Empty/           (open, nothing in it)
// 6 readme.md
const ROWS = [folder(0, true), folder(1, false), folder(1, true), note(2), note(1), folder(0, true), note(0)];

describe("treeStep", () => {
  it("moves up and down, stopping at the ends", () => {
    expect(treeStep("ArrowDown", ROWS, 0)).toEqual({ focus: 1 });
    expect(treeStep("ArrowDown", ROWS, 6)).toBeNull();
    expect(treeStep("ArrowUp", ROWS, 3)).toEqual({ focus: 2 });
    expect(treeStep("ArrowUp", ROWS, 0)).toBeNull();
  });

  it("goes to the first and last rows on Home and End", () => {
    expect(treeStep("Home", ROWS, 4)).toEqual({ focus: 0 });
    expect(treeStep("End", ROWS, 4)).toEqual({ focus: 6 });
    expect(treeStep("Home", ROWS, 0)).toBeNull();
    expect(treeStep("End", ROWS, 6)).toBeNull();
  });

  it("opens a closed folder on ArrowRight, and goes into an open one", () => {
    expect(treeStep("ArrowRight", ROWS, 1)).toEqual({ toggle: 1 });
    expect(treeStep("ArrowRight", ROWS, 0)).toEqual({ focus: 1 });
    expect(treeStep("ArrowRight", ROWS, 2)).toEqual({ focus: 3 });
  });

  it("does nothing on ArrowRight on a file or an open empty folder", () => {
    expect(treeStep("ArrowRight", ROWS, 3)).toBeNull();
    expect(treeStep("ArrowRight", ROWS, 5)).toBeNull();
  });

  it("closes an open folder on ArrowLeft", () => {
    expect(treeStep("ArrowLeft", ROWS, 2)).toEqual({ toggle: 2 });
    expect(treeStep("ArrowLeft", ROWS, 0)).toEqual({ toggle: 0 });
  });

  it("goes up to the folder a row is in on ArrowLeft", () => {
    expect(treeStep("ArrowLeft", ROWS, 3)).toEqual({ focus: 2 });
    expect(treeStep("ArrowLeft", ROWS, 4)).toEqual({ focus: 0 });
    expect(treeStep("ArrowLeft", ROWS, 1)).toEqual({ focus: 0 });
  });

  it("does nothing on ArrowLeft at the top level", () => {
    expect(treeStep("ArrowLeft", ROWS, 6)).toBeNull();
  });

  it("opens the row on Enter, file or folder", () => {
    expect(treeStep("Enter", ROWS, 3)).toEqual({ open: 3 });
    expect(treeStep("Enter", ROWS, 1)).toEqual({ open: 1 });
  });

  it("ignores other keys and rows that aren't there", () => {
    expect(treeStep("a", ROWS, 0)).toBeNull();
    expect(treeStep("ArrowDown", ROWS, 7)).toBeNull();
    expect(treeStep("ArrowDown", [], 0)).toBeNull();
  });
});

describe("scrollToRow", () => {
  // Rows 28 tall, 6 of padding above the first, a view 100 tall.
  const scroll = (at: number, scrollTop: number) => scrollToRow(at, 28, 6, scrollTop, 100);

  it("leaves the scroll as it is for a row in view", () => {
    expect(scroll(1, 0)).toBe(0);
    expect(scroll(5, 120)).toBe(120);
  });

  it("scrolls up to a row above the view", () => {
    expect(scroll(3, 200)).toBe(90);
    expect(scroll(0, 200)).toBe(0);
  });

  it("scrolls down to a row below the view, just far enough", () => {
    expect(scroll(10, 0)).toBe(214);
  });
});
