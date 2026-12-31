import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { describe, expect, test } from "vitest";
import { splitGiven } from "../math/definitions";
import { equationNumbering, formulaOf, numberedTex } from "./equations";
import { syntaxTree } from "@codemirror/language";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

const extensions = [markdown({ base: markdownLanguage, extensions: obsidian }), equationNumbering];

/** Every formula's TeX as numbered, in note order. */
function shown(state: EditorState): string[] {
  const out: string[] = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name !== "InlineMath" && n.name !== "BlockMath") return;
      out.push(numberedTex(state, formulaOf(n.node, (a, b) => state.sliceDoc(a, b))));
      return false;
    },
  });
  return out;
}

/** The state after `edits` (each `[from, to, insert]`), one transaction each,
 *  and a fresh one parsed from the same text: the field must agree with it. */
function edited(doc: string, edits: [number, number, string][]) {
  let state = parsed(EditorState.create({ doc, extensions }));
  for (const [from, to, insert] of edits) state = parsed(state.update({ changes: { from, to, insert } }).state);
  const fresh = parsed(EditorState.create({ doc: state.doc.toString(), extensions }));
  return [shown(state), shown(fresh)];
}

const DOC = "# Notes\n\nIntro text here.\n\n$$a\\label{a}$$\n\nSee $\\eqref{b}$ and more.\n\n$$b\\label{b}$$\n";

describe("equation numbering as the note is edited", () => {
  test.each([
    ["prose typed before an equation", [[DOC.indexOf("Intro"), DOC.indexOf("Intro"), "Words "]]],
    ["prose typed at a paragraph's end", [[DOC.indexOf(" here.") + 6, DOC.indexOf(" here.") + 6, " More."]]],
    ["a labelled equation added before the others", [[DOC.indexOf("Intro"), DOC.indexOf("Intro"), "$z\\label{z}$ "]]],
    ["an equation deleted", [[DOC.indexOf("$$a"), DOC.indexOf("$$a") + 14, ""]]],
    ["a fence opened above, making the math code", [[DOC.indexOf("Intro"), DOC.indexOf("Intro"), "```\n"]]],
    ["a label typed in an equation", [[DOC.indexOf("b\\label") , DOC.indexOf("b\\label"), "c"]]],
    ["a digit typed against a closing dollar", [[DOC.indexOf("$ and") + 1, DOC.indexOf("$ and") + 1, "5"]]],
    ["a table made of a paragraph", [[DOC.indexOf("See"), DOC.indexOf("See"), "| x |\n| - |\n| "]]],
  ] as [string, [number, number, string][]][])("%s", (_, edits) => {
    const [mapped, fresh] = edited(DOC, edits);
    expect(mapped).toEqual(fresh);
  });

  const DEFINING = "Intro.\n\n$$\\newcommand{\\Spec}{S}$$\n\nSee $\\Spec A$ and $b$.\n";
  test.each([
    ["a definition changed", [[DEFINING.indexOf("{S}") + 1, DEFINING.indexOf("{S}") + 2, "T"]]],
    ["a definition deleted", [[DEFINING.indexOf("$$"), DEFINING.indexOf("$$\n\nSee") + 2, ""]]],
    ["a definition added", [[0, 0, "$\\def\\b{c}$ "]]],
    ["prose typed beside them", [[2, 2, "words"], [0, 0, "More "]]],
    ["a command typed in a formula", [[DEFINING.indexOf("$b") + 1, DEFINING.indexOf("$b") + 1, "\\Spec "]]],
  ] as [string, [number, number, string][]][])("the note's own commands: %s", (_, edits) => {
    const [mapped, fresh] = edited(DEFINING, edits);
    expect(mapped).toEqual(fresh);
  });

  test("a note's own commands go to the formulas that use them", () => {
    const [defining, using, other] = shown(parsed(EditorState.create({ doc: DEFINING, extensions })));
    expect(splitGiven(using)).toEqual({ macros: { "\\Spec": "S" }, tex: "\\Spec A" });
    expect(other).toBe("b");
    expect(defining).toContain("\\newcommand");
  });

  test("block math inside a blockquote strips quote prefixes", () => {
    const state = parsed(EditorState.create({ doc: "> $$\n> \\tau(x) \\neq x\n> $$\n", extensions }));
    expect(shown(state)).toEqual(["\\tau(x) \\neq x"]);
  });
});
