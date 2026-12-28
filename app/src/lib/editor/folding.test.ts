import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { codeFolding, foldedRanges } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, test } from "vitest";
import { allFoldToggles, allHeadingFolds, foldedLines, folding, foldsAtLines, foldToggleAt, startingFolds } from "./folding";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

function stateFor(doc: string) {
  return parsed(EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: obsidian }), codeFolding(), folding] }));
}

/** Apply a fold effect; parse fully again so a loaded machine can't leave the tree partial. */
function toggle(state: EditorState, pos: number) {
  const effect = foldToggleAt(state, pos);
  expect(effect).not.toBeNull();
  return parsed(state.update({ effects: effect! }).state);
}

const doc = "# One\nbody\n## Sub\nmore\n# Two\nend";

const folds = (state: EditorState) => {
  const out: string[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => void out.push(state.sliceDoc(from, to)));
  return out;
};

describe("heading folding", () => {
  test("every heading with a body gets a toggle", () => {
    const state = stateFor(doc);
    const toggles: string[] = [];
    allFoldToggles(state, [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, _to, deco) => {
      const widget = (deco.spec as { widget?: { describe(): string } }).widget;
      if (widget) toggles.push(`${state.doc.lineAt(from).text} ${widget.describe()}`);
    });
    expect(toggles).toEqual(["# One fold open", "## Sub fold open", "# Two fold open"]);
  });

  test("toggling folds a heading's section up to the next heading of its level, then unfolds", () => {
    let state = stateFor(doc);
    state = toggle(state, 0);
    expect(folds(state)).toEqual(["\nbody\n## Sub\nmore"]);
    state = toggle(state, 2);
    expect(folds(state)).toEqual([]);
  });

  test("a sub-heading folds only its own section", () => {
    let state = stateFor(doc);
    state = toggle(state, state.doc.line(3).from);
    expect(folds(state)).toEqual(["\nmore"]);
  });

  test("folded headings show a closed toggle", () => {
    let state = stateFor(doc);
    state = toggle(state, 0);
    const toggles: string[] = [];
    allFoldToggles(state, [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (_f, _t, deco) => {
      const widget = (deco.spec as { widget?: { describe(): string } }).widget;
      if (widget) toggles.push(widget.describe());
    });
    expect(toggles[0]).toBe("fold closed");
  });

  test("fold all folds every heading's section, nested ones too; unfold all opens them", () => {
    let state = stateFor(doc + "\n\n> [!tip] Hot\n> one");
    state = parsed(state.update({ effects: allHeadingFolds(state, true) }).state);
    expect(folds(state).sort()).toEqual(["\nbody\n## Sub\nmore", "\nend\n\n> [!tip] Hot\n> one", "\nmore"]);
    expect(allHeadingFolds(state, true)).toEqual([]);
    state = parsed(state.update({ effects: allHeadingFolds(state, false) }).state);
    expect(folds(state)).toEqual([]);
  });

  test("folded lines are read back and fold the same ranges again", () => {
    let state = stateFor(doc + "\n\n> [!tip] Hot\n> one");
    state = toggle(state, state.doc.line(3).from);
    state = toggle(state, state.doc.toString().indexOf("> [!tip]"));
    const lines = foldedLines(state);
    expect(lines).toEqual([3, 8]);
    const fresh = stateFor(state.doc.toString());
    const again = parsed(fresh.update({ effects: foldsAtLines(fresh, [...lines, 2, 99]) }).state);
    expect(folds(again)).toEqual(folds(state));
  });

  test("a heading with nothing under it has no toggle", () => {
    const state = stateFor("# Alone");
    expect(foldToggleAt(state, 0)).toBeNull();
    expect(allFoldToggles(state, [{ from: 0, to: state.doc.length }]).size).toBe(0);
  });
});

describe("callout folding", () => {
  const note = "Intro\n\n> [!tip] Hot\n> one\n> two\n\n> [!note]- Shut\n> hidden\n\n> [!info] Alone\n";
  const toggles = (state: EditorState) => {
    const out: string[] = [];
    allFoldToggles(state, [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, _to, deco) => {
      const widget = (deco.spec as { widget?: { describe(): string } }).widget;
      out.push(widget ? `${state.doc.lineAt(from).text} ${widget.describe()}` : `${state.doc.lineAt(from).text} ${deco.spec.class}`);
    });
    return out;
  };

  test("a callout with a body gets a chevron; folding hides its body, not its title", () => {
    let state = stateFor(note);
    expect(toggles(state)).toEqual(["> [!tip] Hot fold open", "> [!note]- Shut fold open"]);
    state = toggle(state, state.doc.toString().indexOf("> [!tip]"));
    expect(folds(state)).toEqual(["\n> one\n> two"]);
    expect(toggles(state)).toEqual(["> [!tip] Hot cm-callout-folded", "> [!tip] Hot fold closed", "> [!note]- Shut fold open"]);
    state = toggle(state, state.doc.toString().indexOf("> [!tip]"));
    expect(folds(state)).toEqual([]);
  });

  test("a note opens with its [!type]- callouts folded", () => {
    const state = stateFor(note);
    const opened = parsed(state.update({ effects: startingFolds(state) }).state);
    expect(folds(opened)).toEqual(["\n> hidden"]);
    expect(startingFolds(stateFor("> [!note] Open\n> body"))).toEqual([]);
  });

  test("nested callouts fold independently and support nested [!type]-", () => {
    const nested = "> [!theorem] Main\n> Let $n \\in \\mathbb{N}$.\n>\n> > [!proof]-\n> > - Step 1\n> > - Step 2";
    const state = stateFor(nested);
    expect(toggles(state)).toEqual(["> [!theorem] Main fold open", "> > [!proof]- fold open"]);
    const opened = parsed(state.update({ effects: startingFolds(state) }).state);
    expect(folds(opened)).toEqual(["\n> > - Step 1\n> > - Step 2"]);
    expect(toggles(opened)).toEqual([
      "> [!theorem] Main fold open",
      "> > [!proof]- cm-callout-nested-folded cm-callout-last",
      "> > [!proof]- fold closed",
    ]);
    // Unfolding the inner proof and folding the outer theorem folds everything.
    let s = toggle(opened, opened.doc.toString().indexOf("> > [!proof]"));
    expect(folds(s)).toEqual([]);
    s = toggle(s, 0);
    expect(folds(s)).toEqual(["\n> Let $n \\in \\mathbb{N}$.\n>\n> > [!proof]-\n> > - Step 1\n> > - Step 2"]);
  });
});

describe("code block folding", () => {
  const note = "Before\n\n```python\nx = 1\ny = 2\nprint(x + y)\n```\n\nAfter";

  test("fenced code blocks are not foldable", () => {
    const state = stateFor(note);
    const fencePos = note.indexOf("```python");
    expect(foldToggleAt(state, fencePos)).toBeNull();
    expect(foldsAtLines(state, [3])).toEqual([]);
  });
});
