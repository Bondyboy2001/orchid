import { expect, test } from "vitest";
import { gridOrder, labelMatcher, preloadTextWasm } from "./textWasm";
import { matching } from "../editor/completionMatch";
import { TEX_COMMANDS } from "../editor/texCommands";

test("cached grid ordering preserves file order on ties and puts blanks last", async () => {
  expect(await preloadTextWasm()).toBe(true);
  const rows = ["", "Row 10", "row 2", "ROW 02", "  "].map((name, i) => ({
    index: 5 - i, cells: [name, ["", "1,000", "02%", "2", "n/a"][i]!],
  }));
  expect(Array.from(gridOrder(rows, 0, false, false)!)).toEqual([3, 2, 1, 4, 0]);
  expect(Array.from(gridOrder(rows, 0, true, false)!)).toEqual([1, 3, 2, 4, 0]);
  expect(Array.from(gridOrder(rows, 1, false, true)!)).toEqual([3, 2, 1, 4, 0]);
  expect(Array.from(gridOrder(rows, 1, true, true)!)).toEqual([4, 1, 3, 2, 0]);
  expect(gridOrder([{ index: 0, cells: ["π"] }], 0, true, false)).toBeNull();
});

test("TeX command matches keep exact prefixes, folded prefixes and substrings in order", async () => {
  expect(await preloadTextWasm()).toBe(true);
  const options = TEX_COMMANDS.split(" ").map(entry => ({ label: "\\" + entry.split(":")[0] }));
  const find = labelMatcher(options, 1);
  for (const q of ["a", "BE", "frac", "Arrow", "*", "zzz"]) expect(find(q)).toEqual(matching(options, q, 1));
  expect(find("")).toBeNull();
  expect(find("π")).toBeNull();
});
