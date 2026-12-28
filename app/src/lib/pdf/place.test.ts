import { describe, expect, it } from "vitest";
import { exerciseNumber, exercisePage, headingAtLine, headingPage, outlineMatch } from "./place";

const outline = [
  { text: "Chapter 90: Odd", page: 500 },
  { text: "Chapter 9: Classes", page: 150 },
  { text: "Chapter 10: Files", page: null },
  { text: "Chapter 11: Testing", page: 200 },
];

describe("outlineMatch", () => {
  it("matches a case-insensitive prefix on a whole word", () => {
    expect(outlineMatch(outline, "chapter 9")?.page).toBe(150);
    expect(outlineMatch(outline, "Chapter 11")?.page).toBe(200);
  });
  it("prefers an exact match and skips bookmarks with no page", () => {
    expect(outlineMatch([{ text: "Classes basics", page: 3 }, { text: "Classes", page: 9 }], "classes")?.page).toBe(9);
    expect(outlineMatch(outline, "Chapter 10")).toBeNull();
  });
  it("finds nothing for an unrelated or empty heading", () => {
    expect(outlineMatch(outline, "Restaurant")).toBeNull();
    expect(outlineMatch(outline, "  ")).toBeNull();
  });
});

describe("exerciseNumber", () => {
  it("reads the leading number", () => {
    expect(exerciseNumber("9-1. Restaurant")).toBe("9-1");
    expect(exerciseNumber("10–12 Cars")).toBe("10-12");
    expect(exerciseNumber("Exercise 9-1")).toBe("9-1");
  });
  it("is null without one", () => {
    expect(exerciseNumber("Chapter 9")).toBeNull();
    expect(exerciseNumber("9. Classes")).toBeNull();
  });
});

describe("exercisePage", () => {
  const pages = ["See 9-1. for more", "intro", "Try it\n9-1. Restaurant: make a class\n9-2. Three Restaurants", "9-1. Restaurant again"];
  it("takes the first page with a line starting with the number", () => {
    expect(exercisePage(pages, "9-1")).toBe(3);
    expect(exercisePage(pages, "9-2")).toBe(3);
  });
  it("prefers the page whose line holds the title", () => {
    expect(exercisePage(pages, "9-1", "9-1. Restaurant again")).toBe(4);
    expect(exercisePage(["9-1. Dogs", "9-1. Restaurant"], "9-1", "9-1. Restaurant")).toBe(2);
  });
  it("falls back to the number anywhere, and to null", () => {
    expect(exercisePage(["x", "see 9-5. here"], "9-5")).toBe(2);
    expect(exercisePage(pages, "7-7")).toBeNull();
    expect(exercisePage(["19-1. no"], "9-1")).toBeNull();
  });
});

describe("headingPage", () => {
  it("uses the outline, then the exercise search", async () => {
    const pages = async () => ["", "9-1. Restaurant"];
    expect(await headingPage(outline, pages, "Chapter 9")).toBe(150);
    expect(await headingPage(outline, pages, "9-1. Restaurant")).toBe(2);
    expect(await headingPage(null, pages, "Nothing")).toBeNull();
  });
});

describe("headingAtLine", () => {
  const hs = [{ line: 2 }, { line: 10 }, { line: 20 }];
  it("is the nearest heading at or above the line", () => {
    expect(headingAtLine(hs, 10)).toEqual({ line: 10 });
    expect(headingAtLine(hs, 15)).toEqual({ line: 10 });
    expect(headingAtLine(hs, 1)).toBeNull();
  });
});
