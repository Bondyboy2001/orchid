import { LanguageDescription } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { editorExtensions, loadLanguages } from "./setup";
import { parsed, stubLayout } from "./testing";

const views: EditorView[] = [];
beforeAll(async () => {
  stubLayout();
  const found = LanguageDescription.matchLanguageName(await loadLanguages(), "python");
  await found!.load();
});
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A note with the caret at `|`: where its matched and unmatched brackets are marked. */
function marks(doc: string) {
  const at = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    selection: EditorSelection.cursor(at),
    extensions: editorExtensions({ backend: new MockBackend({}), notes: () => [], path: () => "a.md", onFollow: () => {} }),
  });
  const view = new EditorView({ state: parsed(state), parent: document.body });
  views.push(view);
  const matched: number[] = [];
  const unmatched: number[] = [];
  for (const source of view.state.facet(EditorView.decorations)) {
    const set = typeof source === "function" ? source(view) : source;
    set.between(0, view.state.doc.length, (from, _to, deco) => {
      if (deco.spec.class === "cm-matchingBracket") matched.push(from);
      if (deco.spec.class === "cm-nonmatchingBracket") unmatched.push(from);
    });
  }
  return { matched, unmatched };
}

describe("matching brackets in code blocks", () => {
  for (const language of ["python", ""]) {
    const open = "```" + language + "\n";
    const n = open.length;

    test(`the bracket at the caret and its partner are marked (${language || "no language"})`, () => {
      expect(marks(`${open}f(a[0])|\n\`\`\``)).toEqual({ matched: [n + 1, n + 6], unmatched: [] });
      expect(marks(`${open}f(a|[0])\n\`\`\``)).toEqual({ matched: [n + 3, n + 5], unmatched: [] });
    });

    test(`a pair can span lines (${language || "no language"})`, () => {
      expect(marks(`${open}f|(\n  a,\n)\n\`\`\``)).toEqual({ matched: [n + 1, n + 8], unmatched: [] });
    });

    test(`an open bracket isn't matched in a later block (${language || "no language"})`, () => {
      expect(marks(`${open}f|(\n\`\`\`\n\n${open})\n\`\`\``)).toEqual({ matched: [], unmatched: [n + 1] });
    });
  }

  test("not in the note's text, nor a block's opening fence", () => {
    expect(marks("Some (text)| here")).toEqual({ matched: [], unmatched: [] });
    expect(marks("```{r}|\nx\n```")).toEqual({ matched: [], unmatched: [] });
  });
});
