import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { expect, test } from "vitest";
import { stringBrackets } from "./stringBrackets";
import { parsed } from "./testing";

/** `doc` (cursor at `|`) after typing `bracket`, cursor shown as `|`. */
function typed(doc: string, bracket: string, language: Extension) {
  const at = doc.indexOf("|");
  const state = parsed(
    EditorState.create({ doc: doc.replace("|", ""), selection: EditorSelection.cursor(at), extensions: [language, closeBrackets(), stringBrackets] }),
  );
  const after = insertBracket(state, bracket)?.state;
  if (!after) return null;
  const head = after.selection.main.head;
  return after.doc.sliceString(0, head) + "|" + after.doc.sliceString(head);
}

const note = markdown({ codeLanguages: () => python().language });

test("( [ { close inside a string in a code block", () => {
  expect(typed('```python\nprint("|")\n```', "(", note)).toBe('```python\nprint("(|)")\n```');
  expect(typed("```python\nx = '|'\n```", "{", note)).toBe("```python\nx = '{|}'\n```");
  expect(typed('```python\nx = "a |"\n```', "[", note)).toBe('```python\nx = "a [|]"\n```');
});

test("they close inside a string in a source file", () => {
  expect(typed('print("|")', "(", python())).toBe('print("(|)")');
  expect(typed('print("\\n|")', "(", python())).toBe('print("\\n(|)")');
});

test("( typed just before a string doesn't close, so the string can be wrapped", () => {
  expect(typed('x = |"a"', "(", python())).toBeNull();
});

test("a quote closes in the subscript of an f-string's {…}, the same quote as the f-string's too", () => {
  expect(typed('x = f"{d[|]}"', '"', python())).toBe('x = f"{d["|"]}"');
  expect(typed("x = f'{d[|]}'", "'", python())).toBe("x = f'{d['|']}'");
  expect(typed('x = rf"{d[|]}"', '"', python())).toBe('x = rf"{d["|"]}"');
  expect(typed('x = f"a {b} {d[|]}"', '"', python())).toBe('x = f"a {b} {d["|"]}"');
  expect(typed('```python\nprint(f"{d[|]}")\n```', '"', note)).toBe('```python\nprint(f"{d["|"]}")\n```');
});

test("the quote closed in an f-string's subscript is typed over", () => {
  const doc = 'x = f"{d[]}"';
  const state = parsed(EditorState.create({ doc, selection: EditorSelection.cursor(doc.indexOf("]")), extensions: [python(), closeBrackets(), stringBrackets] }));
  const closed = insertBracket(state, '"')!.state;
  const over = insertBracket(closed, '"')!.state;
  expect(over.doc.toString()).toBe('x = f"{d[""]}"');
  expect(over.selection.main.head).toBe(doc.indexOf("]") + 2);
});

test("a quote after an f-string's {…} ends the string, it doesn't open one", () => {
  expect(typed('x = f"{a}| b"', '"', python())).toBeNull();
});
