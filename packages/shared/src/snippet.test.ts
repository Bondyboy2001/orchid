import { describe, expect, test } from "bun:test";
import { snippetParts, snippetRuns } from "./snippet";

describe("snippetParts", () => {
  test("splits highlight markers into parts", () => {
    expect(snippetParts("a \u0002hit\u0003 b \u0002two\u0003")).toEqual([
      { text: "a ", hit: false },
      { text: "hit", hit: true },
      { text: " b ", hit: false },
      { text: "two", hit: true },
    ]);
    expect(snippetParts("plain")).toEqual([{ text: "plain", hit: false }]);
  });

  test("shows the lines with a match as plain text, on one line", () => {
    const text = (s: string) => snippetParts(s).map((p) => p.text).join("");
    expect(text("> Eigenvalues of a triangular \u0002matrix\u0003 are its diagonal.\n\n## Definit")).toBe("Eigenvalues of a triangular matrix are its diagonal.");
    expect(text("- [ ] Ask about **\u0002Jordan\u0003** form\n1. See [[Notes/Forms|the forms]] and [notes](https://x.org)")).toBe("Ask about Jordan form");
    expect(text("1. \u0002See\u0003 [[Notes/Forms|the forms]], [[Plan#Goals]] and [notes](https://x.org)")).toBe("See the forms, Plan and notes");
    expect(text("# Title only\nmore")).toBe("Title only");
    expect(text("#tag at the start and 2024 #2")).toBe("#tag at the start and 2024 #2");
  });
});

describe("snippetRuns", () => {
  const shown = (s: string) => snippetRuns(s).runs.map((r) => (r.math ? `<${r.text}>` : r.text) + (r.hit ? "!" : "")).join("|");

  test("takes formulas out whole, marked if the match is in them", () => {
    expect(shown("With $f(x \\mid \\lambda)$ the log-\u0002likelihood\u0003 is $n$, so")).toBe("With |<f(x \\mid \\lambda)>| the log-|likelihood!| is |<n>|, so");
    expect(shown("where $\\\u0002theta\u0003 = 1$ holds")).toBe("where |<\\theta = 1>!| holds");
    expect(shown("a \u0002b $x$ c\u0003 d")).toBe("a |b !|<x>!| c!| d");
    expect(shown("$$\\sum_{i}__x__$$")).toBe("<\\sum_{i}__x__>");
    expect(shown("$\\{1\\}$")).toBe("<\\{1\\}>");
  });

  test("leaves money and a formula cut off as text", () => {
    expect(shown("costs $5 and $10 today")).toBe("costs $5 and $10 today");
    expect(shown("an unfinished $x +")).toBe("an unfinished $x +");
  });

  test("gives a callout's kind apart from its title", () => {
    expect(snippetRuns("> [!definition]- Maximum \u0002likelihood\u0003")).toEqual({
      callout: "definition",
      runs: [{ text: "Maximum ", hit: false }, { text: "likelihood", hit: true }],
    });
    expect(snippetRuns("> [!\u0002note\u0003] Title")).toEqual({ callout: "note", runs: [{ text: "Title", hit: false }] });
  });
});
