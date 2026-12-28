import { describe, expect, test } from "vitest";
import { formatDate } from "./dates";

// Thursday 5 March 2026, 14:07:09.012 local time (day 64, ISO week 10).
const d = new Date(2026, 2, 5, 14, 7, 9, 12);

describe("formatDate", () => {
  test.each([
    ["YYYY", "2026"],
    ["YY", "26"],
    ["Q", "1"],
    ["MMMM", "March"],
    ["MMM", "Mar"],
    ["MM", "03"],
    ["M", "3"],
    ["DD", "05"],
    ["D", "5"],
    ["Do", "5th"],
    ["DDDD", "064"],
    ["DDD", "64"],
    ["dddd", "Thursday"],
    ["ddd", "Thu"],
    ["dd", "Th"],
    ["d", "4"],
    ["E", "4"],
    ["WW", "10"],
    ["W", "10"],
    ["GGGG", "2026"],
    ["HH", "14"],
    ["H", "14"],
    ["hh", "02"],
    ["h", "2"],
    ["mm", "07"],
    ["m", "7"],
    ["ss", "09"],
    ["s", "9"],
    ["A", "PM"],
    ["a", "pm"],
  ])("%s → %s", (format, expected) => {
    expect(formatDate(d, format)).toBe(expected);
  });

  test("unix time", () => {
    expect(formatDate(d, "x")).toBe(String(d.getTime()));
    expect(formatDate(d, "X")).toBe(String(Math.floor(d.getTime() / 1000)));
  });

  test("literals, escapes and longest-match tokens", () => {
    expect(formatDate(d, "YYYY-MM-DD")).toBe("2026-03-05");
    expect(formatDate(d, "YYYY/MM/YYYY-MM-DD")).toBe("2026/03/2026-03-05");
    expect(formatDate(d, "[Week] W, [day] D")).toBe("Week 10, day 5");
    expect(formatDate(d, "dddd, MMMM Do YYYY")).toBe("Thursday, March 5th 2026");
    expect(formatDate(d, "[YYYY] [[x]]")).toBe("YYYY [x]");
  });

  test("ordinals", () => {
    const ord = (day: number) => formatDate(new Date(2026, 0, day), "Do");
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ord)).toEqual([
      "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "31st",
    ]);
  });

  test("midnight and noon in 12-hour time; Sunday weekday numbers", () => {
    expect(formatDate(new Date(2026, 0, 4, 0, 5), "h:mm A d E")).toBe("12:05 AM 0 7");
    expect(formatDate(new Date(2026, 0, 4, 12, 5), "h A")).toBe("12 PM");
  });

  test("ISO week across a year boundary", () => {
    expect(formatDate(new Date(2027, 0, 1), "GGGG-[W]WW")).toBe("2026-W53");
    expect(formatDate(new Date(2025, 11, 29), "GGGG-[W]WW")).toBe("2026-W01");
  });
});
