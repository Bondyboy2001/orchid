import { EditorState, StateEffect, StateField, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { errorRuler, errorRulerSource, layoutErrorMarks, type ErrorMark } from "./errorRuler";
import { flashChanges } from "./flash";

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
});

const views: EditorView[] = [];
afterEach(() => {
  while (views.length) views.pop()!.destroy();
});

const flushMeasure = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

describe("errorRuler", () => {
  test("layoutErrorMarks returns empty for no marks and sorts/clamps positions", () => {
    const doc = Text.of(["line 1", "line 2", "line 3", "line 4"]);
    expect(layoutErrorMarks([], doc, 400, () => 0)).toEqual([]);

    const out = layoutErrorMarks(
      [
        { pos: 999, message: "end" },
        { pos: -10, message: "start" },
        { pos: 10, message: "mid" },
      ],
      doc,
      400,
      (p) => (p === 0 ? 0 : p === 10 ? 200 : 400),
    );
    expect(out).toEqual([
      { pos: 0, ratio: 0, label: "Line 1: start", count: 1 },
      { pos: 10, ratio: 0.5, label: "Line 2: mid", count: 1 },
      { pos: doc.length, ratio: 1, label: "Line 4: end", count: 1 },
    ]);
  });

  test("layoutErrorMarks falls back to line ratio when contentHeight is 0 and coalesces adjacent errors", () => {
    const doc = Text.of(Array.from({ length: 101 }, (_, i) => `line ${i + 1}`));
    const p0 = doc.line(1).from;
    const p51 = doc.line(51).from;
    const p52 = doc.line(52).from;
    const out = layoutErrorMarks(
      [
        { pos: p0, message: "First" },
        { pos: p51, message: "Middle A" },
        { pos: p52, message: "Middle B" },
      ],
      doc,
      0,
      () => 0,
      0.02,
    );
    expect(out).toEqual([
      { pos: p0, ratio: 0, label: "Line 1: First", count: 1 },
      { pos: p51, ratio: 0.5, label: "Line 51: Middle A (+1 more)", count: 2 },
    ]);
  });

  test("renders clickable red marks for errorRulerSource, jumps on click, and hides when cleared", async () => {
    const setErrors = StateEffect.define<readonly ErrorMark[]>();
    const errField = StateField.define<readonly ErrorMark[]>({
      create: () => [],
      update(val, tr) {
        for (const e of tr.effects) if (e.is(setErrors)) return e.value;
        return val;
      },
    });

    const doc = Text.of(Array.from({ length: 30 }, (_, i) => `const x${i} = ${i};`));
    const errPos = doc.line(25).from + 6;
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [errField, errorRulerSource.of((s) => s.field(errField)), flashChanges, errorRuler],
      }),
      parent: document.body,
    });
    views.push(view);

    const ruler = view.dom.querySelector<HTMLElement>(".cm-error-ruler")!;
    expect(ruler).toBeTruthy();
    expect(ruler.style.display).toBe("none");

    view.dispatch({ effects: setErrors.of([{ pos: errPos, message: "NameError" }]) });
    await flushMeasure();

    expect(ruler.style.display).toBe("block");
    const marks = ruler.querySelectorAll<HTMLButtonElement>(".cm-error-ruler-mark");
    expect(marks).toHaveLength(1);
    expect(marks[0].title).toBe("Line 25: NameError");

    marks[0].click();
    expect(view.state.selection.main.head).toBe(errPos);
    expect(view.dom.querySelectorAll(".cm-flash").length).toBeGreaterThan(0);

    view.dispatch({ effects: setErrors.of([]) });
    await flushMeasure();

    expect(ruler.style.display).toBe("none");
    expect(ruler.querySelectorAll(".cm-error-ruler-mark")).toHaveLength(0);
  });
});
