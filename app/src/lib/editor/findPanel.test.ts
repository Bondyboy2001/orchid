import { getSearchQuery, openSearchPanel, SearchQuery } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test } from "vitest";
import { countMatches, findBar, openReplace } from "./findPanel";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function editor(doc: string, { readOnly = false, cursor = 0 } = {}) {
  const extensions = [findBar, EditorState.readOnly.of(readOnly), EditorState.allowMultipleSelections.of(true)];
  const view = new EditorView({ state: EditorState.create({ doc, extensions, selection: { anchor: cursor } }), parent: document.body });
  views.push(view);
  openSearchPanel(view);
  const panel = view.dom.querySelector<HTMLElement>(".cm-find")!;
  const button = (label: string) => panel.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const textButton = (label: string) => [...panel.querySelectorAll<HTMLButtonElement>(".cm-find-text")].find((b) => b.textContent === label)!;
  const field = (name: string) => panel.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
  const type = (name: string, text: string) => {
    field(name).value = text;
    field(name).dispatchEvent(new Event("input"));
  };
  const status = () => panel.querySelector(".cm-find-count")!.textContent;
  return { view, panel, button, textButton, field, type, status };
}

describe("find bar", () => {
  test("typing selects the first match from the cursor on and counts them", () => {
    const { view, type, status } = editor("tree trees Tree", { cursor: 2 });
    type("search", "tree");
    expect(view.state.selection.main).toMatchObject({ from: 5, to: 9 });
    expect(status()).toBe("2 of 3");
    type("search", "");
    expect(status()).toBe("");
  });

  test("past the last match, typing wraps round to the first", () => {
    const { view, type } = editor("one two", { cursor: 6 });
    type("search", "one");
    expect(view.state.selection.main).toMatchObject({ from: 0, to: 3 });
  });

  test("with the cursor off a match the count is the total", () => {
    const { view, type, status } = editor("cat cat");
    type("search", "cat");
    view.dispatch({ selection: { anchor: 3 } });
    expect(status()).toBe("2 matches");
  });

  test("no matches shows as such and disables stepping and replacing", () => {
    const { panel, type, status, button, textButton } = editor("cat");
    type("search", "dog");
    expect(status()).toBe("No matches");
    expect(panel.classList.contains("cm-find-none")).toBe(true);
    expect(button("Next").disabled).toBe(true);
    expect(textButton("Replace all").disabled).toBe(true);
  });

  test("Match case, Whole word and Regex are toggles inside the Find field", () => {
    const { view, type, status, button } = editor("Cat cat category");
    type("search", "cat");
    expect(status()).toBe("1 of 3");
    button("Match case").click();
    expect(button("Match case").getAttribute("aria-pressed")).toBe("true");
    expect(getSearchQuery(view.state).caseSensitive).toBe(true);
    expect(status()).toBe("1 of 2");
    button("Whole word").click();
    expect(status()).toBe("1 of 1");
    button("Regex").click();
    type("search", "c.t");
    expect(getSearchQuery(view.state)).toMatchObject({ regexp: true, wholeWord: true, caseSensitive: true });
    expect(status()).toBe("1 of 1");
  });

  test("Next, Previous and Select all act on the matches", () => {
    const { view, type, button } = editor("a b a b a");
    type("search", "a");
    button("Next").click();
    expect(view.state.selection.main.from).toBe(4);
    button("Previous").click();
    expect(view.state.selection.main.from).toBe(0);
    button("Select all").click();
    expect(view.state.selection.ranges.map((r) => r.from)).toEqual([0, 4, 8]);
  });

  test("Replace folds away under the chevron, and opening it for replacing focuses it", () => {
    const { view, panel, button, field } = editor("x");
    const shown = () => panel.classList.contains("cm-find-replacing");
    button("Show replace").click();
    expect(shown()).toBe(true);
    button("Show replace").click();
    expect(shown()).toBe(false);
    expect(button("Show replace").getAttribute("aria-expanded")).toBe("false");
    openReplace(view);
    expect(shown()).toBe(true);
    expect(document.activeElement).toBe(field("replace"));
  });

  test("Replace and Replace all write the replacement", () => {
    const { view, type, textButton } = editor("pea pea pea");
    type("search", "pea");
    type("replace", "bean");
    textButton("Replace").click();
    expect(view.state.doc.toString()).toBe("bean pea pea");
    textButton("Replace all").click();
    expect(view.state.doc.toString()).toBe("bean bean bean");
  });

  test("a read-only editor has no Replace row", () => {
    const { panel } = editor("x", { readOnly: true });
    expect(panel.querySelector("input[name=replace]")).toBeNull();
    expect(panel.querySelector(".cm-find-expander")).toBeNull();
  });

  // 900 edits in a view: a few seconds on a loaded machine, past the default limit.
  test("after edits the count is what counting the note afresh gives", { timeout: 30_000 }, () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
    const fresh = (state: EditorState) => EditorState.create({ doc: state.doc.toString(), selection: state.selection });
    for (const search of ["a", "ab", "aa", "a b", "A", "b\\na"]) {
      const { view, type } = editor("ab aab\nba ab aaa b\n".repeat(20));
      type("search", search);
      for (let i = 0; i < 150; i++) {
        const edit = () => {
          const from = random(view.state.doc.length + 1);
          return { from, to: Math.min(view.state.doc.length, from + random(4)), insert: ["", "a", "b", " ", "\n", "ab", "aab"][random(7)] };
        };
        // Sometimes two edits at once, as with several cursors.
        const changes = i % 5 ? [edit()] : [edit(), edit()].sort((x, y) => x.from - y.from);
        if (changes.length === 2 && changes[1].from < changes[0].to) changes.pop();
        view.dispatch({ changes });
        const query = getSearchQuery(view.state);
        expect(countMatches(view.state, query)).toEqual(countMatches(fresh(view.state), query));
      }
    }
  });

  test("after edits around 999 matches the count is what counting afresh gives", () => {
    const { view, type, status } = editor("a".repeat(997));
    type("search", "a");
    view.dispatch({ selection: { anchor: 0 } });
    expect(status()).toBe("997 matches");
    for (const insert of ["a", "a", "a", "a"]) view.dispatch({ changes: { from: 10, insert } });
    expect(status()).toBe("999+ matches");
    view.dispatch({ changes: { from: 0, to: 3 } });
    expect(status()).toBe("998 matches");
  });

  test("the count stops at 999", () => {
    const state = EditorState.create({ doc: "a".repeat(1200) });
    expect(countMatches(state, new SearchQuery({ search: "a" }))).toMatchObject({ total: 999, more: true });
  });
});
