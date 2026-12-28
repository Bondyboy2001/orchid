import { describe, expect, test } from "vitest";
import { deleteColumnInLine, insertColumnInLine, parseTable, setAlign } from "../editor/blocks";
import { commonAlign, formatCellsTsv, inRange, rangeBounds, selectedColumns } from "./selection";

describe("shared table selection", () => {
  test("bounds and membership work regardless of drag direction", () => {
    const range = { anchor: { row: 3, col: 4 }, head: { row: 1, col: 2 } };
    expect(rangeBounds(range)).toEqual({ top: 1, bottom: 3, left: 2, right: 4 });
    expect(inRange(range, 2, 3)).toBe(true);
    expect(inRange(range, 0, 3)).toBe(false);
    expect(selectedColumns(range, 0)).toEqual([2, 3, 4]);
    expect(selectedColumns(null, 2)).toEqual([2]);
  });

  test("commonAlign returns the shared alignment or null when mixed", () => {
    expect(commonAlign([0, 1, 2], () => "center")).toBe("center");
    expect(commonAlign([0, 1], (c) => (c === 0 ? "center" : "left"))).toBeNull();
    expect(commonAlign([0, 1], () => null)).toBeNull();
  });

  test("formatCellsTsv formats rectangular ranges as tab-separated rows", () => {
    const grid = [
      ["Word", "Translation"],
      ["hola", "hello"],
      ["adios", "bye"],
    ];
    expect(formatCellsTsv({ anchor: { row: 0, col: 0 }, head: { row: 2, col: 1 } }, (r, c) => grid[r][c])).toBe(
      "Word\tTranslation\nhola\thello\nadios\tbye",
    );
  });
});

describe("markdown table alignment and column edits", () => {
  test("setAlign updates selected columns in the delimiter row", () => {
    const delim = "| --- | --- | --- |";
    expect(setAlign(delim, [0, 1, 2], "center")).toBe("| :---: | :---: | :---: |");
    expect(setAlign(delim, [1], "right")).toBe("| --- | ---: | --- |");
    expect(parseTable(`| A | B | C |\n${setAlign(delim, [0, 2], "center")}\n| 1 | 2 | 3 |`).align).toEqual(["center", null, "center"]);
  });

  test("insertColumnInLine and deleteColumnInLine preserve remaining cells", () => {
    expect(insertColumnInLine("| Word | Translation |", 1, "")).toBe("| Word |  | Translation |");
    expect(insertColumnInLine("| --- | --- |", 2, "---")).toBe("| --- | --- | --- |");
    expect(deleteColumnInLine("| Word | Type | Translation |", 1)).toBe("| Word | Translation |");
    expect(deleteColumnInLine("| Only |", 0)).toBe("| Only |");
  });
});
