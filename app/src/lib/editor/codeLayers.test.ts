import { markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { describe, expect, test } from "vitest";
import { codeLayers, SelectionGroup, type KeyedRect } from "./codeLayers";
import { codeWindow, codeWindows, scrollWindow } from "./codeWindow";
import { SHOWN } from "./codeGeometry";
import { SmoothCodeScroll } from "./codeSmooth";
import { allScrollable, parsed, stubLayout } from "./testing";

function rect(key: string, top: number, width = 120): KeyedRect {
  return { key, left: 40, top, width, height: 22 };
}

describe("SelectionGroup keyed DOM reconciliation", () => {
  test("preserves DOM nodes for lines that stay in view when scrolling up and recycles offscreen nodes", () => {
    // Lines 4..8 visible before scrolling up.
    const initial = new SelectionGroup([
      rect("0:40:0", 88, 100),
      rect("0:50:0", 110, 140),
      rect("0:60:0", 132, 90),
      rect("0:70:0", 154, 160),
      rect("0:80:0", 176, 110),
    ]);
    const dom = initial.draw();
    const initialChildren = [...dom.children] as HTMLElement[];
    expect(initialChildren).toHaveLength(5);

    // Map each initial key to its DOM element.
    const [el4, el5, el6, el7, el8] = initialChildren;

    // Scroll up by 2 lines: lines 7 & 8 leave the bottom, lines 2 & 3 enter at the top.
    const scrolledUp = new SelectionGroup([
      rect("0:20:0", 44, 130),
      rect("0:30:0", 66, 80),
      rect("0:40:0", 88, 100),
      rect("0:50:0", 110, 140),
      rect("0:60:0", 132, 90),
    ]);
    expect(scrolledUp.update(dom, initial)).toBe(true);

    // Same 5 DOM elements exist (no elements created or removed).
    const afterChildren = [...dom.children] as HTMLElement[];
    expect(afterChildren).toHaveLength(5);
    expect(new Set(afterChildren)).toEqual(new Set(initialChildren));

    // Lines 4, 5, 6 kept their exact DOM elements and untouched styles.
    expect(el4.style.top).toBe("88px");
    expect(el4.style.width).toBe("100px");
    expect(el5.style.top).toBe("110px");
    expect(el5.style.width).toBe("140px");
    expect(el6.style.top).toBe("132px");
    expect(el6.style.width).toBe("90px");

    // Lines 7 & 8 were recycled for lines 2 & 3.
    const recycledTops = new Set([el7.style.top, el8.style.top]);
    expect(recycledTops).toEqual(new Set(["44px", "66px"]));
  });

  test("removes excess DOM nodes when selection shrinks", () => {
    const a = new SelectionGroup([rect("0:10:0", 22), rect("0:20:0", 44), rect("0:30:0", 66)]);
    const dom = a.draw();
    expect(dom.children).toHaveLength(3);

    const b = new SelectionGroup([rect("0:10:0", 22)]);
    expect(b.update(dom, a)).toBe(true);
    expect(dom.children).toHaveLength(1);
    expect((dom.children[0] as HTMLElement).style.top).toBe("22px");
  });
});

describe("code block selection while scrolling", () => {
  test("SmoothCodeScroll stays off when a selection reaches out of the block", () => {
    stubLayout();
    const code = Array.from({ length: SHOWN + 20 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n");
    const doc = "Before\n\n```python\n" + code + "\n```\n";
    const state = allScrollable(parsed(
      EditorState.create({
        doc,
        selection: EditorSelection.single(0, doc.indexOf("line_30") + 7),
        extensions: [markdown({ extensions: [GFM] }), codeWindow, codeLayers],
      }),
    ));
    const view = new EditorView({ state, parent: document.body });
    try {
      const [win] = codeWindows(view.state);
      const smooth = new SmoothCodeScroll(view, () => {}, () => {});
      expect(smooth.start(win, -40)).toBe(false);
      expect(smooth.isActive).toBe(false);
      smooth.destroy();
    } finally {
      view.destroy();
    }
  });

  test("selecting all in a scrolled codeWindow and scrolling up redraws newly shown lines", () => {
    stubLayout();
    const code = Array.from({ length: SHOWN + 20 }, (_, i) => `x_${i + 1} = ${i + 1}`).join("\n");
    const doc = "```python\n" + code + "\n```\n";
    const state = allScrollable(parsed(
      EditorState.create({
        doc,
        extensions: [markdown({ extensions: [GFM] }), codeWindow, codeLayers],
      }),
    ));
    const view = new EditorView({ state, parent: document.body });
    const flushMeasure = () => (view as unknown as { measure: () => void }).measure();
    view.coordsAtPos = (pos) => {
      const top = view.state.doc.lineAt(pos).number * 20;
      return { left: 10, right: 120, top, bottom: top + 20 };
    };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("cm-line")) {
        return { left: 0, right: 400, top: 0, bottom: 20, width: 400, height: 20, x: 0, y: 0, toJSON() {} };
      }
      return origRect.call(this);
    };
    try {
      const { from } = codeWindows(view.state)[0];
      // Start scrolled down so lines 1..15 are hidden by the top Gap.
      view.dispatch({ effects: scrollWindow.of({ from, top: 15 }) });
      // Select all inside the code block while top lines are hidden.
      view.dispatch({ selection: EditorSelection.single(0, view.state.doc.length) });
      flushMeasure();
      const firstPass = view.scrollDOM.querySelectorAll(".cm-code-selection").length;
      expect(firstPass).toBeGreaterThanOrEqual(SHOWN);

      // Scroll back up to line 1 — previously hidden lines must NOT have been cached as empty [].
      view.dispatch({ effects: scrollWindow.of({ from, top: 0 }) });
      flushMeasure();
      const afterScrollUp = view.scrollDOM.querySelectorAll(".cm-code-selection").length;
      expect(afterScrollUp).toBeGreaterThanOrEqual(SHOWN);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      view.destroy();
    }
  });
});
