import { describe, expect, test } from "vitest";
import { cellSpans, cellTextOffsets, emptyRow, parseTable, setCell, splitRow } from "./blocks";

describe("tables", () => {
  test("rows split on pipes, except escaped or inside code and wikilinks", () => {
    expect(splitRow("| a | `x|y` | [[N\\|alias]] | b \\| c |")).toEqual(["a", "`x|y`", "[[N\\|alias]]", "b | c"]);
    expect(splitRow("a | b")).toEqual(["a", "b"]);
    expect(splitRow("| a | |")).toEqual(["a", ""]);
    // One that never closes is text, and hides no pipes.
    expect(splitRow("| a ` b | c |")).toEqual(["a ` b", "c"]);
    expect(splitRow("| a [[b | c \\| d |")).toEqual(["a [[b", "c | d"]);
  });

  test("header, alignment and body; short rows pad, long rows trim", () => {
    const t = parseTable("| Part | Topic | Notes |\n|:---|:---:|---:|\n| 0 | Intro | p. 1 |\n| 1 | Ideas |\n| 2 | a | b | extra |");
    expect(t).toEqual({
      header: ["Part", "Topic", "Notes"],
      align: ["left", "center", "right"],
      rows: [["0", "Intro", "p. 1"], ["1", "Ideas", ""], ["2", "a", "b"]],
    });
  });
});

describe("editing table cells", () => {
  test("each cell's text is found, pipes in code, wikilinks and escapes included", () => {
    const line = "| 0 | `a|b` | [[N\\|p]] |  end  |";
    expect(cellSpans(line).map((s) => line.slice(s.from, s.to))).toEqual(["0", "`a|b`", "[[N\\|p]]", "end"]);
    expect(cellSpans("a | b").map((s) => "a | b".slice(s.from, s.to))).toEqual(["a", "b"]);
    const empty = "| a |   |";
    expect(cellSpans(empty)[1]).toMatchObject({ start: 5, end: 8 });
    expect(cellSpans(empty)[1].from).toBe(cellSpans(empty)[1].to);
  });

  test("each place in a cell's shown text is found in its Markdown, escaped pipes taking two characters", () => {
    const source = "a\\|b `c\\|d` [[N\\|p]] e";
    const shown = splitRow(`| ${source} |`)[0];
    expect(shown).toBe("a|b `c|d` [[N\\|p]] e");
    const at = cellTextOffsets(source);
    expect(at).toHaveLength(shown.length + 1);
    // Every character shown is the one at its place in the Markdown, a shown `|` its `\\|`.
    for (let i = 0; i < shown.length; i++) expect(source.slice(at[i]).startsWith(shown[i] === "|" && source[at[i]] === "\\" ? "\\|" : shown[i])).toBe(true);
    expect(source.slice(0, at[2])).toBe("a\\|");
    expect(at[shown.length]).toBe(source.length);
  });

  test("a backtick or [[ that isn't closed is just text, and hides no pipes", () => {
    const spans = (line: string) => cellSpans(line).map((s) => line.slice(s.from, s.to));
    expect(spans("| a | named `Company` `holding |")).toEqual(["a", "named `Company` `holding"]);
    expect(spans("| a | b ` c | d |")).toEqual(["a", "b ` c", "d"]);
    expect(spans("| a | see [[N | d |")).toEqual(["a", "see [[N", "d"]);
    expect(setCell("| a | x |", 1, "x `")).toBe("| a | x ` |");
    expect(setCell("| a | x ` |", 1, "x `y")).toBe("| a | x `y |");
  });

  test("a cell's new text replaces just that cell, keeping its padding", () => {
    expect(setCell("| Email   | x@y.com |", 0, "Mail")).toBe("| Mail   | x@y.com |");
    expect(setCell("| a | b |", 1, "")).toBe("| a |  |");
    expect(setCell("| a |   |", 1, "new")).toBe("| a | new |");
    expect(setCell("| a | b |", 1, "b")).toBe("| a | b |");
  });

  test("typed pipes are escaped and line breaks become spaces, so the row stays one row", () => {
    expect(setCell("| a | b |", 1, "x|y")).toBe("| a | x\\|y |");
    expect(setCell("| a | b |", 1, "[[N\\|p]]")).toBe("| a | [[N\\|p]] |");
    expect(setCell("| a | b |", 0, "one\ntwo")).toBe("| one two | b |");
  });

  test("a short row gets the cells it lacks", () => {
    expect(setCell("| a |", 2, "c")).toBe("| a |  | c |");
    expect(setCell("a", 1, "b")).toBe("a | b |");
    expect(setCell("| a |", 2, "")).toBe("| a |");
  });

  test("new rows are empty cells", () => {
    expect(emptyRow(2)).toBe("|  |  |");
    expect(parseTable(`| A | B |\n|---|---|\n${emptyRow(2)}`).rows).toEqual([["", ""]]);
  });
});

