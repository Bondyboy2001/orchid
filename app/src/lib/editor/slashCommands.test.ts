import { CompletionContext } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { slashCompletion } from "./slashCommands";

function completeAt(doc: string, pos = doc.length) {
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdown()] });
  return slashCompletion(new CompletionContext(state, pos, false));
}

function applyCommand(doc: string, label: string, pos = doc.length): { doc: string; anchor: number; head: number } {
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, pos, false));
  const option = result?.options.find((o) => o.label === label);
  expect(option, `missing option "${label}"`).toBeDefined();
  const view = new EditorView({ state });
  try {
    const apply = option!.apply as (v: EditorView, c: typeof option, from: number, to: number) => void;
    apply(view, option!, result!.from, pos);
    const sel = view.state.selection.main;
    return { doc: view.state.doc.toString(), anchor: sel.anchor, head: sel.head };
  } finally {
    view.destroy();
  }
}

describe("slashCompletion", () => {
  it("opens on / typed first on a line, never in its text or in URLs", () => {
    expect(completeAt("/")?.options.length).toBeGreaterThan(10);
    expect(completeAt("text\n  /h1")?.from).toBe(7);
    for (const doc of ["hello /", "- /", "> /", "/h 1"]) expect(completeAt(doc)).toBeNull();

    expect(completeAt("https://example.com/path")).toBeNull();
    expect(completeAt("foo/bar")).toBeNull();
    expect(completeAt("1/2")).toBeNull();
    expect(completeAt("and/or")).toBeNull();
  });

  it("does not trigger inside code blocks, inline code, or math", () => {
    expect(completeAt("```python\n/code\n```", 15)).toBeNull();
    expect(completeAt("`inline /code`", 13)).toBeNull();
    expect(completeAt("`unclosed /code")).toBeNull();
    expect(completeAt("$x + /y")).toBeNull();
  });

  it("filters by label prefix and keyword aliases", () => {
    const h2 = completeAt("/h2");
    expect(h2?.options[0]?.label).toBe("Heading 2");

    const todo = completeAt("/todo");
    expect(todo?.options[0]?.label).toBe("Checklist");

    const eq = completeAt("/eq");
    expect(eq?.options[0]?.label).toBe("Math block");

    const py = completeAt("/py");
    expect(py?.options[0]?.label).toBe("Python cell");

    const hr = completeAt("/hr");
    expect(hr?.options[0]?.label).toBe("Divider");

    expect(completeAt("/zzzzzz")).toBeNull();
  });

  it("inserts blocks and places the cursor in the right spot", () => {
    const h2 = applyCommand("/h2", "Heading 2");
    expect(h2.doc).toBe("## ");
    expect(h2.head).toBe(3);

    const math = applyCommand("/math", "Math block");
    expect(math.doc).toBe("$$\n\n$$");
    expect(math.head).toBe(3);

    const py = applyCommand("/py", "Python cell");
    expect(py.doc).toBe("```python\n\n```");
    expect(py.head).toBe(10);

    const callout = applyCommand("/cal", "Callout");
    expect(callout.doc).toBe("> [!note]\n> ");
    expect(callout.head).toBe(callout.doc.length);

    const table = applyCommand("/tab", "Table");
    expect(table.doc).toBe("| Column 1 | Column 2 |\n| --- | --- |\n|  |  |");
    expect(table.doc.slice(table.anchor, table.head)).toBe("Column 1");

    const date = applyCommand("/date", "Today's date");
    expect(date.doc).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("numbers footnotes sequentially past existing ones", () => {
    const first = applyCommand("/fn", "Footnote");
    expect(first.doc).toBe("[^1]\n\n[^1]: ");
    expect(first.head).toBe(first.doc.length);

    const second = applyCommand("First[^1]\n/fn\n\n[^1]: one", "Footnote", 13);
    expect(second.doc).toBe("First[^1]\n[^2]\n\n[^1]: one\n\n[^2]: ");
    expect(second.head).toBe(second.doc.length);
  });
});
