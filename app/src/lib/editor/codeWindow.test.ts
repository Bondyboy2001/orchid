import { cursorDocEnd, cursorDocStart, defaultKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { describe, expect, test, vi } from "vitest";
import { codeWindow, codeWindows, scrollWindow, setScrollable } from "./codeWindow";
import { SHOWN } from "./codeGeometry";
import { errorRuler, errorRulerSource } from "./errorRuler";
import { rendering } from "./livePreview";
import { obsidian } from "./syntax";
import { allScrollable, parsed, stubLayout } from "./testing";

const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
const pressMod = (view: EditorView, key: string, shift = false) =>
  runScopeHandlers(
    view,
    new KeyboardEvent("keydown", { key, metaKey: mac, ctrlKey: !mac, shiftKey: shift, bubbles: true, cancelable: true }),
    "editor",
  );

/** A note with a fenced block of `lines` lines of code (line 1 of the note is
 *  the opening fence, so code line k is note line k + 1). */
function noteWith(lines: number, head = 0) {
  const code = Array.from({ length: lines }, (_, i) => `x${i + 1} = ${i + 1}`).join("\n");
  const doc = "```python\n" + code + "\n```\n";
  return allScrollable(parsed(EditorState.create({ doc, selection: { anchor: head }, extensions: [markdown({ extensions: [GFM, obsidian] }), codeWindow] })));
}

const lineFrom = (state: EditorState, n: number) => state.doc.line(n).from;

describe("long code blocks scroll", () => {
  test("a long block shows all its lines until it's made scrollable, and again after", () => {
    const code = Array.from({ length: SHOWN + 5 }, (_, i) => `x${i + 1} = 1`).join("\n");
    const block = "```python\n" + code + "\n```\n";
    const doc = `${block}\n${block}`;
    let state = parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), codeWindow] }));
    expect(codeWindows(state)).toEqual([]);
    const from = block.length + 1;
    state = state.update({ effects: setScrollable.of({ from, on: true }) }).state;
    expect(codeWindows(state).map((w) => w.from)).toEqual([from]);
    // It stays with its block through edits, in the other one too.
    state = parsed(state.update({ changes: { from: 10, insert: "y = 2\n" } }).state);
    expect(codeWindows(state).map((w) => w.from)).toEqual([from + 6]);
    state = state.update({ effects: setScrollable.of({ from: from + 6, on: false }) }).state;
    expect(codeWindows(state)).toEqual([]);
  });

  test("a block up to SHOWN lines has no window", () => {
    expect(codeWindows(noteWith(SHOWN))).toEqual([]);
  });

  test("a longer block shows its first SHOWN lines", () => {
    const [w] = codeWindows(noteWith(SHOWN + 30));
    expect(w).toMatchObject({ first: 2, last: SHOWN + 31, top: 0 });
  });

  test("scrolling moves the window, kept inside the block", () => {
    let state = noteWith(SHOWN + 30);
    const { from } = codeWindows(state)[0];
    state = state.update({ effects: scrollWindow.of({ from, top: 12 }) }).state;
    expect(codeWindows(state)[0].top).toBe(12);
    state = state.update({ effects: scrollWindow.of({ from, top: 999 }) }).state;
    expect(codeWindows(state)[0].top).toBe(30);
  });

  test("the window follows the cursor onto a hidden line, and back", () => {
    let state = noteWith(SHOWN + 30);
    state = state.update({ selection: EditorSelection.cursor(lineFrom(state, SHOWN + 11)) }).state;
    // Code line SHOWN + 10 is shown last.
    expect(codeWindows(state)[0].top).toBe(10);
    state = state.update({ selection: EditorSelection.cursor(lineFrom(state, 4)) }).state;
    expect(codeWindows(state)[0].top).toBe(2);
  });

  test("an edit above keeps the scroll with its block", () => {
    let state = noteWith(SHOWN + 30);
    const { from } = codeWindows(state)[0];
    state = state.update({ effects: scrollWindow.of({ from, top: 7 }) }).state;
    state = parsed(state.update({ changes: { from: 0, insert: "intro\n\n" } }).state);
    expect(codeWindows(state)[0]).toMatchObject({ first: 4, top: 7 });
  });

  test("↓ off the last shown line goes to the next line of code", () => {
    stubLayout();
    const state = noteWith(SHOWN + 30);
    const view = new EditorView({ state: state.update({ selection: EditorSelection.cursor(lineFrom(state, SHOWN + 1) + 2) }).state, parent: document.body });
    try {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(view.state.selection.main.head).toBe(lineFrom(view.state, SHOWN + 2) + 2);
      expect(codeWindows(view.state)[0].top).toBe(1);
    } finally {
      view.destroy();
    }
  });

  test("inline edit before and inside a scrolled block keeps its window intact", () => {
    const code = Array.from({ length: SHOWN + 30 }, (_, i) => `x${i + 1} = ${i + 1}`).join("\n");
    const doc = "intro\n\n```python\n" + code + "\n```\n";
    let state = allScrollable(parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), codeWindow] })));
    const { from, first, last } = codeWindows(state)[0];
    state = state.update({ effects: scrollWindow.of({ from, top: 5 }) }).state;
    // Inline edit in prose before the block shifts `from` without changing `first`/`last`/`top`
    state = state.update({ changes: { from: 5, insert: "!" } }).state;
    expect(codeWindows(state)[0]).toEqual({ from: from + 1, first, last, top: 5 });
    // Inline edit inside the shown window keeps `first`/`last`/`top`
    const inBlock = state.doc.line(first + 5).to;
    state = state.update({ changes: { from: inBlock, insert: " + 1" } }).state;
    expect(codeWindows(state)[0]).toEqual({ from: from + 1, first, last, top: 5 });
  });

  test("Mod-ArrowUp and Mod-ArrowDown jump to code block ends, then doc ends", () => {
    stubLayout();
    const lines = SHOWN + 30;
    const code = Array.from({ length: lines }, (_, i) => `x${i + 1} = ${i + 1}`).join("\n");
    const doc = "intro\n\n```python\n" + code + "\n```\n\noutro";
    const state = allScrollable(parsed(
      EditorState.create({
        doc,
        selection: { anchor: 0 },
        extensions: [
          markdown({ extensions: [GFM, obsidian] }),
          codeWindow,
          keymap.of([...defaultKeymap, { key: "Mod-ArrowUp", run: cursorDocStart }, { key: "Mod-ArrowDown", run: cursorDocEnd }]),
        ],
      }),
    ));
    const view = new EditorView({
      state: state.update({ selection: EditorSelection.cursor(lineFrom(state, 15) + 2) }).state,
      parent: document.body,
    });
    try {
      const firstCodeFrom = lineFrom(view.state, 4);
      const lastCodeTo = view.state.doc.line(3 + lines).to;

      // First Mod-ArrowUp goes to the first code line and resets window top to 0.
      expect(pressMod(view, "ArrowUp")).toBe(true);
      expect(view.state.selection.main.head).toBe(firstCodeFrom);
      expect(codeWindows(view.state)[0].top).toBe(0);

      // Second Mod-ArrowUp falls through to defaultKeymap (document start).
      expect(pressMod(view, "ArrowUp")).toBe(true);
      expect(view.state.selection.main.head).toBe(0);

      // Move back inside the block and jump down to the last code line.
      view.dispatch({ selection: EditorSelection.cursor(lineFrom(view.state, 10) + 1) });
      expect(pressMod(view, "ArrowDown")).toBe(true);
      expect(view.state.selection.main.head).toBe(lastCodeTo);
      expect(codeWindows(view.state)[0].top).toBe(30);

      // Second Mod-ArrowDown falls through to defaultKeymap (document end).
      expect(pressMod(view, "ArrowDown")).toBe(true);
      expect(view.state.selection.main.head).toBe(view.state.doc.length);
    } finally {
      view.destroy();
    }
  });

  test("Shift-Mod-ArrowUp and Shift-Mod-ArrowDown extend selection to code block ends", () => {
    stubLayout();
    const lines = SHOWN + 20;
    const state = noteWith(lines);
    const mid = lineFrom(state, 12) + 2;
    const view = new EditorView({
      state: state.update({ selection: EditorSelection.cursor(mid) }).state,
      parent: document.body,
    });
    try {
      expect(pressMod(view, "ArrowUp", true)).toBe(true);
      expect(view.state.selection.main.anchor).toBe(mid);
      expect(view.state.selection.main.head).toBe(lineFrom(view.state, 2));

      view.dispatch({ selection: EditorSelection.cursor(mid) });
      expect(pressMod(view, "ArrowDown", true)).toBe(true);
      expect(view.state.selection.main.anchor).toBe(mid);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(lines + 1).to);
    } finally {
      view.destroy();
    }
  });

  test("Mod-ArrowUp and Mod-ArrowDown work in a short non-windowed code block", () => {
    stubLayout();
    const doc = "intro\n\n```python\na = 1\nb = 2\nc = 3\n```\n\noutro";
    const state = allScrollable(parsed(
      EditorState.create({
        doc,
        extensions: [
          markdown({ extensions: [GFM, obsidian] }),
          codeWindow,
          keymap.of([...defaultKeymap, { key: "Mod-ArrowUp", run: cursorDocStart }, { key: "Mod-ArrowDown", run: cursorDocEnd }]),
        ],
      }),
    ));
    expect(codeWindows(state)).toEqual([]);
    const view = new EditorView({
      state: state.update({ selection: EditorSelection.cursor(lineFrom(state, 5) + 2) }).state,
      parent: document.body,
    });
    try {
      expect(pressMod(view, "ArrowUp")).toBe(true);
      expect(view.state.selection.main.head).toBe(lineFrom(view.state, 4));
      // Second press falls through to doc start.
      expect(pressMod(view, "ArrowUp")).toBe(true);
      expect(view.state.selection.main.head).toBe(0);

      view.dispatch({ selection: EditorSelection.cursor(lineFrom(view.state, 5) + 2) });
      expect(pressMod(view, "ArrowDown")).toBe(true);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(6).to);
      // Second press falls through to doc end.
      expect(pressMod(view, "ArrowDown")).toBe(true);
      expect(view.state.selection.main.head).toBe(view.state.doc.length);
    } finally {
      view.destroy();
    }
  });

  test("scrollWindow pins scrollAnchorPos to the block start", () => {
    stubLayout();
    const state = noteWith(SHOWN + 30);
    const view = new EditorView({ state, parent: document.body });
    try {
      const { from } = codeWindows(view.state)[0];
      view.dispatch({ effects: scrollWindow.of({ from, top: 10 }) });
      const vs = (view as unknown as { viewState: { scrollAnchorPos: number } }).viewState;
      expect(vs.scrollAnchorPos).toBe(from);
    } finally {
      view.destroy();
    }
  });

  test("wheel absorbs momentum at block edge during gesture, then passes through after LATCH_MS", () => {
    stubLayout();
    const state = noteWith(SHOWN + 30);
    const view = new EditorView({ state, parent: document.body });
    try {
      const lineEl = view.contentDOM.querySelector(".cm-line")!;
      // Start a scroll gesture downward inside the block (captures it).
      const e1 = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
      Object.defineProperty(e1, "timeStamp", { value: 1000 });
      lineEl.dispatchEvent(e1);
      expect(e1.defaultPrevented).toBe(true);

      // Immediately hit the top edge while momentum continues (< 250ms): absorbed.
      const e2 = new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true });
      Object.defineProperty(e2, "timeStamp", { value: 1050 });
      lineEl.dispatchEvent(e2);
      expect(e2.defaultPrevented).toBe(true);

      // Wait past LATCH_MS (250ms) and scroll upward at top edge: passes through to outer page.
      const e3 = new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true });
      Object.defineProperty(e3, "timeStamp", { value: 1400 });
      lineEl.dispatchEvent(e3);
      expect(e3.defaultPrevented).toBe(false);
    } finally {
      view.destroy();
    }
  });

  test("chunked Gap decorations hide all off-window lines across >512-line blocks", () => {
    stubLayout();
    const lines = 600;
    let state = noteWith(lines);
    const { from, first, last } = codeWindows(state)[0];
    expect(last - first + 1).toBe(lines);

    const view = new EditorView({ state, parent: document.body });
    try {
      const hiddenLines = () => {
        const set = new Set<number>();
        const deco = view.state.facet(EditorView.decorations).flatMap((f) => {
          const v = typeof f === "function" ? f(view) : f;
          const out: [number, number][] = [];
          v.between(0, view.state.doc.length, (a, b) => void out.push([a, b]));
          return out;
        });
        for (const [a, b] of deco) {
          const fromN = view.state.doc.lineAt(a).number;
          const toN = view.state.doc.lineAt(b).number;
          for (let n = fromN; n <= toN; n++) set.add(n);
        }
        return set;
      };

      // At top = 0, lines [first + SHOWN .. last] are hidden across chunk boundaries.
      const atZero = hiddenLines();
      expect(atZero.has(first + SHOWN - 1)).toBe(false);
      expect(atZero.has(first + SHOWN)).toBe(true);
      expect(atZero.has(last)).toBe(true);
      expect(atZero.size).toBe(lines - SHOWN);

      // Scroll across the 512-line chunk boundary.
      view.dispatch({ effects: scrollWindow.of({ from, top: 510 }) });
      expect(codeWindows(view.state)[0].top).toBe(510);
      const mid = hiddenLines();
      expect(mid.has(first)).toBe(true);
      expect(mid.has(first + 509)).toBe(true);
      expect(mid.has(first + 510)).toBe(false);
      expect(mid.has(first + 510 + SHOWN - 1)).toBe(false);
      expect(mid.has(first + 510 + SHOWN)).toBe(true);
      expect(mid.size).toBe(lines - SHOWN);
    } finally {
      view.destroy();
    }
  });

  test("wheel dispatches leading-edge immediately and coalesces additional events in the same frame", () => {
    stubLayout();
    const state = noteWith(SHOWN + 40);
    const view = new EditorView({ state, parent: document.body });
    try {
      const lineEl = view.contentDOM.querySelector(".cm-line")!;
      const e1 = new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true });
      Object.defineProperty(e1, "timeStamp", { value: 1000 });
      lineEl.dispatchEvent(e1);
      const afterFirst = codeWindows(view.state)[0].top;
      expect(afterFirst).toBeGreaterThan(0);

      // A second wheel event in the same frame is coalesced rather than dispatching synchronously again.
      const e2 = new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true });
      Object.defineProperty(e2, "timeStamp", { value: 1004 });
      lineEl.dispatchEvent(e2);
      expect(codeWindows(view.state)[0].top).toBe(afterFirst);
    } finally {
      view.destroy();
    }
  });

  test("incremental scrollWindow updates code line numbers and builtins accurately without re-collecting errorRuler", () => {
    stubLayout();
    const lines = SHOWN + 40;
    const code = Array.from({ length: lines }, (_, i) => `x_${i + 1} = len(range(${i + 1}))`).join("\n");
    const doc = `# Heading\n\nSome prose with #tag and **bold**.\n\n\`\`\`python\n${code}\n\`\`\`\n`;
    const errorSource = vi.fn(() => [{ pos: doc.indexOf("x_5"), message: "err" }]);
    const state = allScrollable(parsed(
      EditorState.create({
        doc,
        extensions: [
          markdown({ extensions: [GFM, obsidian], codeLanguages: () => python().language }),
          rendering,
          errorRulerSource.of(errorSource),
          errorRuler,
        ],
      }),
    ));
    const view = new EditorView({ state, parent: document.body });
    try {
      const { from } = codeWindows(view.state)[0];
      errorSource.mockClear();

      const shownNumbers = () =>
        [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-code-numbered")].map((el) => Number(el.dataset.ln));

      expect(shownNumbers()[0]).toBe(1);
      expect(shownNumbers().at(-1)).toBe(SHOWN);

      // Scroll down step by step and then back up.
      for (const top of [1, 2, 15, 40, 20, 0]) {
        view.dispatch({ effects: scrollWindow.of({ from, top }) });
        const nums = shownNumbers();
        expect(nums[0]).toBe(top + 1);
        expect(nums.at(-1)).toBe(top + SHOWN);
        expect(nums).toHaveLength(SHOWN);
        expect(view.contentDOM.querySelectorAll(".cm-builtin").length).toBe(SHOWN * 2);
      }

      // Pure scrollWindow effects must never trigger errorRuler re-collection.
      expect(errorSource).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  test("newline edits inside a long block update that window and shift later windows incrementally", () => {
    const mk = (prefix: string, n: number) =>
      "```python\n" + Array.from({ length: n }, (_, i) => `${prefix}${i + 1} = ${i + 1}`).join("\n") + "\n```\n";
    const doc = mk("a", SHOWN + 10) + "\n" + mk("b", SHOWN + 10);
    let state = allScrollable(parsed(EditorState.create({ doc, extensions: [markdown({ extensions: [GFM, obsidian] }), codeWindow] })));
    const [wA0, wB0] = codeWindows(state);
    state = state.update({ effects: scrollWindow.of({ from: wB0.from, top: 4 }) }).state;

    // Insert a newline at the very start of block A's first code line.
    const aStart = state.doc.line(wA0.first).from;
    state = parsed(state.update({ changes: { from: aStart, insert: "new_line = 0\n" } }).state);
    let [wA, wB] = codeWindows(state);
    expect(wA).toMatchObject({ from: wA0.from, first: wA0.first, last: wA0.last + 1, top: 0 });
    expect(wB).toMatchObject({ first: wB0.first + 1, last: wB0.last + 1, top: 4 });

    // Insert a newline at the very end of block A's last code line.
    const aEnd = state.doc.line(wA.last).to;
    state = parsed(state.update({ changes: { from: aEnd, insert: "\nlast_line = 99" } }).state);
    [wA, wB] = codeWindows(state);
    expect(wA).toMatchObject({ from: wA0.from, first: wA0.first, last: wA0.last + 2, top: 0 });
    expect(wB).toMatchObject({ first: wB0.first + 2, last: wB0.last + 2, top: 4 });

    // Deleting enough lines inside A to drop to SHOWN removes A's window cleanly.
    const delFrom = state.doc.line(wA.first).from;
    const delTo = state.doc.line(wA.first + 12).from;
    state = parsed(state.update({ changes: { from: delFrom, to: delTo } }).state);
    expect(codeWindows(state)).toHaveLength(1);
    expect(codeWindows(state)[0].top).toBe(4);
  });
});
