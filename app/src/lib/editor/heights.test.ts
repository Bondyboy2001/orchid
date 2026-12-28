import { EditorSelection, EditorState } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { describe, expect, test } from "vitest";
import { heightOf, metrics, tableGuess } from "./heights";
import { renderedChanged, renderedRanges } from "./rendered";

describe("a table's height before it's drawn", () => {
  const sized = { lineHeight: 24.75, charWidth: 7, text: 562, pane: 562 };

  test("grows a row's height for each row", () => {
    Object.assign(metrics, sized);
    const row = (n: number) => Array.from({ length: n }, (_, i) => [`${i}`, "short"]);
    const three = tableGuess(["A", "B"], row(3));
    const ten = tableGuess(["A", "B"], row(10));
    expect(ten).toBeGreaterThan(three);
    // As drawn in WebKit at a 15 px font: a one-line row is 31 px.
    expect((ten - three) / 7).toBeCloseTo(31, 0);
  });

  test("counts the lines a long cell wraps to when the table is wider than the pane", () => {
    Object.assign(metrics, { ...sized, charWidth: 8 });
    const long = "A longer note that may wrap across the cell when narrow 14";
    const one = tableGuess(["Name", "Notes"], [["Row", "short"]]);
    const wrapped = tableGuess(["Name", "Role", "Notes"], [["Row 1", "Something", long]]);
    // As drawn in WebKit: a 31 px header and a 52 px row (two lines).
    expect(wrapped - one).toBeCloseTo(52 - 31, -1);
    Object.assign(metrics, { ...sized, charWidth: 8, pane: 2000 });
    expect(tableGuess(["Name", "Role", "Notes"], [["Row 1", "Something", long]])).toBeCloseTo(one, 0);
  });

  test("reads cells as they show: a link by its text, without marks", () => {
    Object.assign(metrics, { ...sized, pane: 300, text: 300 });
    const plain = tableGuess(["A"], [["see the notes here"]]);
    expect(tableGuess(["A"], [["see [the notes](https://example.com/a/very/long/path/to/them) **here**"]])).toBe(plain);
  });

  test("a drawn height isn't known until measured; the guess stands in", () => {
    expect(heightOf("table\nnever drawn", () => 123)).toBe(123);
    expect(heightOf({})).toBe(-1);
  });
});

describe("what CodeMirror draws", () => {
  const doc = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const at = (line: number) => EditorState.create({ doc }).doc.line(line).from;
  const state = (anchor: number, head = anchor) => EditorState.create({ doc, selection: EditorSelection.single(anchor, head) });
  const view = (s: EditorState, viewport: { from: number; to: number }) =>
    ({ state: s, viewport, visibleRanges: [viewport] }) as unknown as EditorView;

  test("is what's on screen while the selection is", () => {
    const viewport = { from: at(40), to: at(60) };
    const v = view(state(at(50)), viewport);
    expect(renderedRanges(v)).toBe(v.visibleRanges);
  });

  test("adds the lines of the selection's ends off screen, in order", () => {
    const viewport = { from: at(40), to: at(60) };
    const s = state(at(1) + 2, at(90));
    expect(renderedRanges(view(s, viewport))).toEqual([
      { from: at(1), to: at(1) + "line 0".length },
      viewport,
      { from: at(90), to: at(90) + "line 89".length },
    ]);
  });

  test("changes when the viewport moves or the off-screen lines do, not when the caret moves on screen", () => {
    const viewport = { from: at(40), to: at(60) };
    const update = (from: EditorState, to: EditorState, viewportChanged = false) =>
      ({ viewportChanged, selectionSet: true, view: { viewport }, startState: from, state: to }) as unknown as ViewUpdate;
    expect(renderedChanged(update(state(at(45)), state(at(50))))).toBe(false);
    expect(renderedChanged(update(state(at(45)), state(at(5))))).toBe(true);
    expect(renderedChanged(update(state(at(5)), state(at(5) + 3)))).toBe(false);
    expect(renderedChanged(update(state(at(45)), state(at(45)), true))).toBe(true);
  });
});
