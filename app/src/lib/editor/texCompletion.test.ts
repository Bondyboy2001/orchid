import { type Completion, CompletionContext, type CompletionResult, nextSnippetField } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test } from "vitest";
import { obsidian } from "./syntax";
import { texCompletion } from "./texCompletion";
import { parsed } from "./testing";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor showing `doc`, `|` marking the cursor. */
function editor(doc: string) {
  const cursor = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    selection: { anchor: cursor },
    extensions: [markdown({ base: markdownLanguage, extensions: obsidian })],
  });
  const view = new EditorView({ state: parsed(state), parent: document.body });
  views.push(view);
  return view;
}

function complete(view: EditorView, explicit = false) {
  return texCompletion(new CompletionContext(view.state, view.state.selection.main.head, explicit)) as CompletionResult | null;
}

const labels = (r: CompletionResult | null) => r?.options.map((o) => o.label) ?? null;

/** Choose option `label` as CodeMirror applies it. */
function choose(view: EditorView, r: CompletionResult, label: string) {
  const option: Completion = r.options.find((o) => o.label === label)!;
  const to = r.to ?? view.state.selection.main.head;
  if (typeof option.apply === "function") option.apply(view, option, r.from, to);
  else view.dispatch({ changes: { from: r.from, to, insert: option.apply ?? option.label }, selection: { anchor: r.from + (option.apply ?? option.label).length } });
}

function shown(view: EditorView) {
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return doc.slice(0, head) + "|" + doc.slice(head);
}

describe("TeX completion", () => {
  test("only in math", () => {
    expect(complete(editor("see \\al|"))).toBeNull();
    expect(complete(editor("```tex\n\\al|\n```"))).toBeNull();
    expect(labels(complete(editor("so $\\al|$")))).toContain("\\alpha");
    expect(labels(complete(editor("$$\n\\al|\n$$")))).toContain("\\alpha");
  });

  test("matches as typed, common commands first, never scattered letters", () => {
    const found = labels(complete(editor("$\\in|$")))!;
    expect(found.slice(0, 2)).toEqual(["\\int", "\\infty"]);
    expect(found).toContain("\\iint"); // contains `in`, after those starting with it
    expect(found.indexOf("\\iint")).toBeGreaterThan(found.indexOf("\\inf"));
    expect(labels(complete(editor("$\\vp|$")))).not.toContain("\\varphi");
    expect(labels(complete(editor("$\\gam|$")))!.slice(0, 2)).toEqual(["\\gamma", "\\Gamma"]);
  });

  test("a lone backslash waits for a letter; \\\\ is a line break", () => {
    expect(complete(editor("$x \\|$"))).toBeNull();
    expect(labels(complete(editor("$x \\|$"), true))).toContain("\\alpha");
    expect(complete(editor("$$\na \\\\al|\n$$"))).toBeNull();
  });

  test("a command typed in full with nothing longer closes the list", () => {
    expect(complete(editor("$\\alpha|$"))).toBeNull();
  });

  test("a command with arguments puts the caret in its first, Tab goes to the next", () => {
    const v = editor("$\\fr|$");
    choose(v, complete(v)!, "\\frac");
    expect(shown(v)).toBe("$\\frac{|}{}$");
    nextSnippetField(v);
    expect(shown(v)).toBe("$\\frac{}{|}$");
    nextSnippetField(v);
    expect(shown(v)).toBe("$\\frac{}{}|$");
  });

  test("\\begin{ offers environments and closes them", () => {
    const inline = editor("$\\begin{pm|}$");
    const r = complete(inline)!;
    expect(labels(r)![0]).toBe("pmatrix");
    choose(inline, r, "pmatrix");
    expect(shown(inline)).toBe("$\\begin{pmatrix}|\\end{pmatrix}$");

    const block = editor("$$\n\\begin{al|}\n$$");
    choose(block, complete(block)!, "aligned");
    expect(shown(block)).toBe("$$\n\\begin{aligned}\n  |\n\\end{aligned}\n$$");
  });

  test("\\eqref{ and \\ref{ offer the note's labels", () => {
    const doc = "$$\n\\begin{equation}E=mc^2\\label{eq:energy}\\end{equation}\n$$\n\n$$x\\label{eq:x}$$\n\nBy $\\eqref{en|}$";
    const v = editor(doc);
    const r = complete(v)!;
    expect(labels(r)).toEqual(["eq:energy"]);
    choose(v, r, "eq:energy");
    expect(shown(v).endsWith("By $\\eqref{eq:energy}|$")).toBe(true);
    expect(labels(complete(editor(doc.replace("\\eqref{en|}", "\\ref{|"))))).toEqual(["eq:energy", "eq:x"]);
  });

  test("choosing \\eqref opens its labels", () => {
    const v = editor("$$x\\label{a}$$ $\\eqr|$");
    choose(v, complete(v)!, "\\eqref");
    expect(shown(v)).toBe("$$x\\label{a}$$ $\\eqref{|}$");
  });
});
