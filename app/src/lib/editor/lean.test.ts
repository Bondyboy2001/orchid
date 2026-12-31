import { highlightTree, tags as t, tagHighlighter } from "@lezer/highlight";
import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import { lean } from "./lean";
import { leanNames } from "./leanCompletion";
import { parsed } from "./testing";

function styled(text: string): [string, string][] {
  const tree = syntaxTree(parsed(EditorState.create({ doc: text, extensions: [lean()] })));
  const highlighter = tagHighlighter([
    { tag: t.keyword, class: "kw" },
    { tag: t.definition(t.variableName), class: "def" },
    { tag: t.typeName, class: "type" },
    { tag: t.string, class: "str" },
    { tag: t.number, class: "num" },
    { tag: t.atom, class: "atom" },
    { tag: t.docComment, class: "doc" },
    { tag: t.comment, class: "comment" },
    { tag: t.meta, class: "meta" },
    { tag: t.operator, class: "op" },
  ]);
  const out: [string, string][] = [];
  highlightTree(tree, highlighter, (from, to, classes) => out.push([text.slice(from, to), classes]));
  return out;
}

const classOf = (text: string, piece: string) => styled(text).find(([s]) => s === piece)?.[1];

test("commands, the names they define, tactics, comments and #commands", () => {
  const text = [
    "/-- The answer. /- nested -/ still doc -/",
    "@[simp] theorem add_zero' (n : ℕ) : n + 0 = n := by",
    "  simp -- done",
    '#eval s!"{1}" ++ \'x\'.toString',
    "def Nat.double (n : Nat) : Prop := True",
  ].join("\n");
  expect(classOf(text, "/-- The answer. /- nested -/ still doc -/")).toBe("doc");
  expect(classOf(text, "@[simp]")).toBe("kw");
  expect(classOf(text, "theorem")).toBe("kw");
  expect(classOf(text, "add_zero'")).toBe("def");
  expect(classOf(text, "by")).toBe("kw");
  expect(classOf(text, "simp")).toBe("kw");
  expect(classOf(text, "-- done")).toBe("comment");
  expect(classOf(text, "#eval")).toBe("kw");
  expect(classOf(text, "'x'")).toBe("str");
  expect(classOf(text, "0")).toBe("num");
  expect(classOf(text, ":=")).toBe("op");
  expect(classOf(text, "Nat.double")).toBe("def");
  expect(classOf(text, "Nat")).toBe("type");
  expect(classOf(text, "True")).toBe("atom");
});

/** Types `keys` one by one into a Lean editor, as the keyboard does. */
function typed(keys: string): { text: string; caret: number } {
  const view = new EditorView({ state: EditorState.create({ extensions: [lean()] }) });
  for (const key of keys) {
    const { from, to } = view.state.selection.main;
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, key, () => view.state.update({ changes: { from, to, insert: key } })));
    if (!handled) view.dispatch({ changes: { from, to, insert: key }, selection: { anchor: from + 1 } });
  }
  const out = { text: view.state.doc.toString(), caret: view.state.selection.main.head };
  view.destroy();
  return out;
}

test("\\abbreviations turn into their symbols", () => {
  // Ended by a character that can't continue them, which is kept.
  expect(typed("\\to x").text).toBe("→ x");
  expect(typed("(\\a)").text).toBe("(α)");
  // In at once when nothing longer can follow.
  expect(typed("\\forall").text).toBe("∀");
  // `$CURSOR` places the caret.
  expect(typed("\\<>")).toEqual({ text: "⟨⟩", caret: 1 });
  // Not an abbreviation (including Object.prototype keys): left alone.
  expect(typed("\\zzz ").text).toBe("\\zzz ");
  expect(typed("\\constructor ").text).toBe("\\constructor ");
  expect(typed("\\valueOf ").text).toBe("\\valueOf ");
});

/** What is offered at the `|` in `text` with no Lean installed. */
function offered(text: string): string[] {
  const pos = text.indexOf("|");
  const state = parsed(EditorState.create({ doc: text.replace("|", ""), extensions: [lean()] }));
  const [source] = state.languageDataAt<CompletionSource>("autocomplete", pos);
  const result = source!(new CompletionContext(state, pos, false)) as { options: { label: string }[] } | null;
  return result?.options.map((o) => o.label) ?? [];
}

test("without Lean, a file's own names, tactics and keywords complete", () => {
  const file = "theorem add_twice (count : Nat) : Nat.succ_le count := by\n  -- hidden words\n  ";
  const names = offered(`${file}ad|`);
  expect(names[0]).toBe("add_twice");
  expect(names).toEqual(expect.arrayContaining(["count", "Nat.succ_le", "simp", "omega", "theorem"]));
  expect(names).not.toContain("hidden");
  expect(names).not.toContain("ad");
  expect(new Set(names).size).toBe(names.length);
  expect(offered(`${file}Nat.s|`)).toEqual(["Nat.succ_le"]);
  // Nothing in a comment, a string, a symbol's name, or a name being given.
  for (const none of ["-- ad|", '#eval "ad|"', "\\al|", "theorem ad|", "h.|"]) expect(offered(file + none), none).toEqual([]);
});

test("names are read quickly from a long file", () => {
  const text = Array.from({ length: 3000 }, (_, i) => `theorem fact_${i} (n : ℕ) : n = n := by rfl -- note ${i}`).join("\n");
  const start = performance.now();
  expect(leanNames(text).defined).toHaveLength(3000);
  expect(performance.now() - start).toBeLessThan(200);
});
