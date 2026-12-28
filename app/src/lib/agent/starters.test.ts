import { describe, expect, test } from "vitest";
import { startersFor } from "./starters";

describe("startersFor", () => {
  test("offers what fits each kind of file", () => {
    const labels = (path: string | null) => startersFor(path).map((s) => s.label);
    expect(labels("Ideas.md")).toEqual(["Proofread", "Summarise", "Quiz me", "Find related notes"]);
    expect(labels("books/prob.pdf")).toEqual(["Summarise", "Explain this page", "Quiz me"]);
    expect(labels("calc.notebook")).toEqual(["Explain", "Find mistakes"]);
    expect(labels("paper.typ")).toContain("Fix the errors");
    expect(labels("data.csv")).toEqual(["Describe the data"]);
    expect(labels("Proof.lean")).toEqual(["Fix errors", "Complete sorrys", "Explain proof", "Simplify proof"]);
    expect(labels("main.py")).toEqual(["Explain", "Find bugs"]);
    expect(labels("photo.png")).toEqual([]);
    expect(labels(null)).toEqual([]);
  });

  test("a notebook with a PDF beside it explains the page and checks the exercise", () => {
    const starters = startersFor("calc.notebook", true);
    expect(starters.map((s) => s.label)).toEqual(["Explain this page", "Check this exercise", "Find mistakes"]);
    expect(starters[1].prompt).toContain("cell at my caret");
    expect(startersFor("Ideas.md", true).map((s) => s.label)).toEqual(startersFor("Ideas.md").map((s) => s.label));
  });
});
