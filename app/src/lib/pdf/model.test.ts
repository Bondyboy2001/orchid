import { describe, expect, test } from "vitest";
import { annotationColours, byPosition, colourCss, documentText, annotationIdAt, ANNOTATION_COLORS, HIGHLIGHT_THICKNESSES, annotationColorOf, isOrchidAnnotation, kindOf, nearestLevel, highlightColorsOption, OPACITIES, openingHighlight, PEN_THICKNESS, PEN_THICKNESSES, pageFromLabelInput, pageLabelOf, pageText, usableLabels, quadBoxes, sameColour, textUnder, uncoveredBoxes, zoomStep } from "./model";

describe("PDF toolbar helpers", () => {
  test("every slider has ten levels; any value shows at the nearest", () => {
    for (const levels of [HIGHLIGHT_THICKNESSES, PEN_THICKNESSES, OPACITIES]) expect(levels).toHaveLength(10);
    expect(PEN_THICKNESSES).toContain(PEN_THICKNESS);
    expect(nearestLevel(HIGHLIGHT_THICKNESSES, 12)).toBe(12);
    expect(nearestLevel(HIGHLIGHT_THICKNESSES, 13.9)).toBe(12);
    expect(nearestLevel(HIGHLIGHT_THICKNESSES, 14.1)).toBe(16);
    expect(nearestLevel(HIGHLIGHT_THICKNESSES, 1)).toBe(2);
    expect(nearestLevel(HIGHLIGHT_THICKNESSES, 30)).toBe(24);
    expect(nearestLevel(OPACITIES, 0.36)).toBe(0.4);
    expect(nearestLevel(OPACITIES, 0.01)).toBe(0.1);
  });

  test("the shared annotation palette matches colours in either case", () => {
    expect(ANNOTATION_COLORS.map((c) => c.label)).toEqual(["Yellow", "Green", "Blue", "Pink", "Red"]);
    expect(annotationColorOf("#74c0fc")?.label).toBe("Blue");
    expect(annotationColorOf("#2D6CDF")).toBeNull();
  });

  test("zoom steps through Firefox's levels from wherever it is", () => {
    expect(zoomStep(1, 1)).toBe(1.1);
    expect(zoomStep(1, -1)).toBe(0.9);
    expect(zoomStep(1.37, 1)).toBe(1.5);
    expect(zoomStep(1.37, -1)).toBe(1.33);
    expect(zoomStep(4, 1)).toBe(4);
    expect(zoomStep(0.25, -1)).toBe(0.25);
  });

  test("the page box takes a number in range, else keeps the page", () => {
    expect(pageFromLabelInput("3", 2, 10, null)).toBe(3);
    expect(pageFromLabelInput(" 12 ", 2, 10, null)).toBe(10);
    expect(pageFromLabelInput("0", 2, 10, null)).toBe(1);
    expect(pageFromLabelInput("abc", 2, 10, null)).toBe(2);
    expect(pageFromLabelInput("", 2, 10, null)).toBe(2);
  });

  test("the highlighter colours as pdf.js's option", () => {
    expect(highlightColorsOption()).toBe("yellow=#FFD43B,green=#69DB7C,blue=#74C0FC,pink=#F783AC,red=#FF6B6B");
  });
});

describe("PDF text for the copilot", () => {
  test("a page's pieces join up with their line ends", () => {
    expect(pageText([{ str: "Intro", hasEOL: true }, { str: "to " }, { str: "Probability  ", hasEOL: true }, {}])).toBe("Intro\nto Probability");
  });

  test("pages are marked, blank ones left out", () => {
    expect(documentText(["One", "", "Three"])).toBe("[Page 1]\nOne\n\n[Page 3]\nThree");
    expect(documentText(["", ""])).toBe("");
  });

  test("the contents come first, indented by level, each with its page", () => {
    const outline = [
      { level: 1, text: "Classes", page: 195 },
      { level: 2, text: "Creating the Dog Class", page: 196 },
      { level: 2, text: "", page: 197 },
      { level: 1, text: "Index", page: null },
    ];
    const text = documentText(["Intro"], outline);
    expect(text).toBe("[Contents]\nClasses — p. 195\n  Creating the Dog Class — p. 196\nIndex\n\n[Page 1]\nIntro");
  });
});

describe("PDF annotations", () => {
  test("highlight boxes come from quads, flat or as points, else the rect", () => {
    expect(quadBoxes(new Float32Array([10, 20, 30, 20, 10, 5, 30, 5]), [0, 0, 1, 1])).toEqual([[10, 5, 30, 20]]);
    expect(quadBoxes([[{ x: 1, y: 9 }, { x: 4, y: 9 }, { x: 1, y: 2 }, { x: 4, y: 2 }]], null)).toEqual([[1, 2, 4, 9]]);
    expect(quadBoxes(null, [1, 2, 3, 4])).toEqual([[1, 2, 3, 4]]);
    expect(quadBoxes(undefined, undefined)).toEqual([]);
  });

  test("ink is a freehand highlight when marked so, else a drawing; both are Orchid's", () => {
    expect(kindOf({ annotationType: 15, it: "InkHighlight" })).toBe("Freehand");
    expect(kindOf({ annotationType: 15 })).toBe("Drawing");
    expect(kindOf({ annotationType: 9 })).toBe("Text");
    expect(isOrchidAnnotation({ annotationType: 15 })).toBe(true);
    expect(isOrchidAnnotation({ annotationType: 3 })).toBe(false);
  });

  test("a highlight is found inside its quads, a freehand one or a drawing on its line only", () => {
    const text = { id: "1R", annotationType: 9, rect: [0, 0, 100, 40], quadPoints: new Float32Array([10, 30, 90, 30, 10, 20, 90, 20]) };
    const freehand = { id: "2R", annotationType: 15, it: "InkHighlight", rect: [0, 0, 200, 200], inkLists: [new Float32Array([0, 0, 200, 200])], borderStyle: { width: 12 } };
    const pen = { id: "3R", annotationType: 15, rect: [0, 0, 200, 200], inkLists: [new Float32Array([0, 200, 200, 0])], borderStyle: { width: 12 } };
    const page = [text, freehand, pen];
    expect(annotationIdAt(page, 50, 25)).toBe("1R");
    expect(annotationIdAt(page, 50, 35)).toBeNull();
    expect(annotationIdAt(page, 60, 64)).toBe("2R");
    // In the freehand one's box, but off its line: on the drawing's.
    expect(annotationIdAt(page, 150, 50)).toBe("3R");
    expect(annotationIdAt(page, 150, 100)).toBeNull();
    // One deleted since isn't there.
    expect(annotationIdAt(page, 50, 25, (id) => id === "1R")).toBeNull();
  });

  test("the text under a highlight is the part of each run it covers", () => {
    const run = (str: string, x: number, y: number) => ({ str, width: str.length * 10, height: 10, transform: [10, 0, 0, 10, x, y] });
    const items = [run("hello world", 0, 100), run("next line", 0, 80), run("not this", 0, 40)];
    const boxes = Array.from({ length: 12 }, (_, i) => [0, 140 - 10 * i, 120, 150 - 10 * i]);
    expect(textUnder(items, boxes)).toBe("hello world next line not this");
    expect(textUnder(items, boxes.reverse())).toBe("hello world next line not this");
    // "world", then all of the next line.
    expect(textUnder(items, [[60, 100, 110, 110], [0, 80, 90, 90]])).toBe("world next line");
    expect(textUnder(items, [[0, 0, 5, 5]])).toBe("");
    expect(textUnder([run("hyphen-", 0, 10), run("ated", 0, 0)], [[0, 0, 100, 20]])).toBe("hyphenated");
  });

  test("annotations sort by page, then top down, then left to right", () => {
    const at = (page: number, x: number, top: number) => ({ key: `${page}${x}${top}`, page, kind: "Highlight", colour: "", text: "", rect: [x, 0, x + 1, top], deletable: true });
    const list = [at(1, 0, 500), at(0, 50, 300), at(0, 10, 300), at(0, 0, 700)];
    expect(list.sort(byPosition).map((a) => a.key)).toEqual(["00700", "010300", "050300", "10500"]);
  });

  test("a PDF opens at the last green text highlight in page order, whenever each was made", () => {
    const green = "rgb(105, 219, 124)";
    const at = (key: string, page: number, top: number, date: string | null, colour = green, kind = "Text") => ({ key, page, kind, colour, text: "", rect: [0, 0, 1, top], date, deletable: true });
    expect(openingHighlight([at("p58", 57, 110, "D:20261021190009"), at("p60", 59, 304, "D:20261021185755"), at("p59", 58, 107, "D:20261021185755")])?.key).toBe("p60");
    expect(openingHighlight([at("a", 2, 500, null), at("b", 0, 500, null), at("c", 2, 100, null)])?.key).toBe("c");
    expect(openingHighlight([at("green", 0, 500, null), at("yellow", 4, 500, null, "rgb(255, 212, 59)"), at("freehand", 5, 400, null, green, "Freehand")])?.key).toBe("green");
    expect(openingHighlight([at("yellow", 0, 500, null, "rgb(255, 212, 59)")])).toBeNull();
    expect(openingHighlight([])).toBeNull();
  });

  test("colours are pdf.js's bytes as CSS", () => {
    expect(colourCss(new Uint8ClampedArray([255, 212, 59]))).toBe("rgb(255, 212, 59)");
    expect(colourCss(null)).toBe("");
  });

  test("colours match within a step, and the list's colours are named in the tools' order", () => {
    expect(sameColour("#FFD43B", "rgb(254, 212, 60)")).toBe(true);
    expect(sameColour("#FFD43B", "rgb(250, 212, 59)")).toBe(false);
    expect(sameColour("", "#FFD43B")).toBe(false);
    const list = ["rgb(45, 108, 223)", "rgb(255, 212, 59)", "", "rgb(1, 2, 3)", "rgb(116, 192, 252)", "rgb(254, 212, 59)"].map((colour) => ({ colour }));
    expect(annotationColours(list)).toEqual([
      { colour: "rgb(255, 212, 59)", label: "Yellow" },
      { colour: "rgb(116, 192, 252)", label: "Blue" },
      { colour: "rgb(45, 108, 223)", label: "Other colour" },
      { colour: "rgb(1, 2, 3)", label: "Other colour" },
    ]);
  });

  test("a text highlight leaves out letters already highlighted", () => {
    // A 100 × 200 page; a line of text from y 0.1 to 0.15 of the way down.
    const view = [0, 0, 100, 200];
    const line = { x: 0.1, y: 0.1, width: 0.6, height: 0.05 }; // x 10 to 70, y 170 to 180
    const near = (boxes: { x: number; width: number }[]) => boxes.map((b) => [Math.round(b.x * 100), Math.round((b.x + b.width) * 100)]);
    expect(uncoveredBoxes([line], [], view)).toEqual([line]);
    // Wholly under one: nothing left to make.
    expect(uncoveredBoxes([line], [[5, 169, 80, 181]], view)).toEqual([]);
    // Partly: only the rest, on either side.
    expect(near(uncoveredBoxes([line], [[30, 170, 50, 180]], view))).toEqual([[10, 30], [50, 70]]);
    expect(near(uncoveredBoxes([line], [[0, 170, 40, 180], [60, 170, 90, 180]], view))).toEqual([[40, 60]]);
    // One on the next line, or just grazing this one, takes nothing.
    expect(uncoveredBoxes([line], [[10, 160, 70, 170]], view)).toEqual([line]);
    expect(uncoveredBoxes([line], [[10, 160, 70, 172]], view)).toEqual([line]);
    // A sliver left by a box a hair short goes.
    expect(uncoveredBoxes([line], [[10.4, 170, 70, 180]], view)).toEqual([]);
  });
});

describe("printed page labels", () => {
  const labels = ["i", "ii", "iii", "1", "2", "3"];
  test("labels equal to the physical numbers, or the wrong length, are none", () => {
    expect(usableLabels(["1", "2", "3"], 3)).toBeNull();
    expect(usableLabels(null, 3)).toBeNull();
    expect(usableLabels(["a", "b"], 3)).toBeNull();
    expect(usableLabels(labels, 6)).toEqual(labels);
  });
  test("the page box shows the printed label, else the number", () => {
    expect(pageLabelOf(labels, 4)).toBe("1");
    expect(pageLabelOf(labels, 2)).toBe("ii");
    expect(pageLabelOf(null, 4)).toBe("4");
    expect(pageLabelOf(["", "x"], 1)).toBe("1");
  });
  test("a typed label goes to its page, else the physical number", () => {
    expect(pageFromLabelInput("2", 1, 6, labels)).toBe(5);
    expect(pageFromLabelInput(" III ", 1, 6, labels)).toBe(3);
    expect(pageFromLabelInput("4", 1, 6, labels)).toBe(4);
    expect(pageFromLabelInput("99", 1, 6, labels)).toBe(6);
    expect(pageFromLabelInput("zz", 3, 6, labels)).toBe(3);
    expect(pageFromLabelInput("42", 1, 100, null)).toBe(42);
  });
  test("a label on several pages goes to the nearest at or after the current page", () => {
    const twice = ["1", "2", "1", "2"];
    expect(pageFromLabelInput("1", 2, 4, twice)).toBe(3);
    expect(pageFromLabelInput("1", 4, 4, twice)).toBe(1);
  });
});
