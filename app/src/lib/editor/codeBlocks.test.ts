import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import manimSources from "../fixtures/importsManim.json";
import { codeBlocks, drawnAs, fenceAt, importsManim, languageOf } from "./codeBlocks";
import { magicAt } from "../notebook/cellMagic";

test.each(Object.entries(manimSources))("importsManim agrees with the shell on %j", (source, manim) => {
  expect(importsManim(source)).toBe(manim);
});

test("a note's blocks are all listed though its parse stopped short of them", () => {
  // A new state parses only its first 3,000 characters, as an edit's parse
  // stops when its time runs out: Run all and ⇧↵ still see every cell.
  const doc = `\`\`\`python\na = 1\n\`\`\`\n\n${"Some prose here.\n\n".repeat(300)}\`\`\`python\nb = 2\n\`\`\`\n`;
  const state = EditorState.create({ doc, extensions: markdown() });
  expect(syntaxTree(state).length).toBeLessThan(doc.length);
  expect(codeBlocks(state).map((b) => b.code)).toEqual(["a = 1", "b = 2"]);
});

test("a block in a quote or list keeps all its lines and its indentation", () => {
  const quote = "> ```python\n> if x:\n>\n>     print(1)\n> ```\n";
  const list = "- item\n\n  ```python\n  if x:\n\n      print(1)\n  ```\n";
  for (const doc of [quote, list]) {
    const state = EditorState.create({ doc, extensions: markdown() });
    expect(codeBlocks(state).map((b) => b.code)).toEqual(["if x:\n\n    print(1)"]);
  }
});

test("languageOf extracts Quarto / R Markdown chunk languages", () => {
  const doc = "```{r}\nx <- 1\n```\n\n```{python, echo=FALSE}\ny = 2\n```\n";
  const state = EditorState.create({ doc, extensions: markdown() });
  const blocks = codeBlocks(state);
  expect(blocks.map((b) => b.language)).toEqual(["r", "python"]);
  expect(blocks.map((b) => languageOf(fenceAt(state, b.from + 1)!, (a, z) => state.sliceDoc(a, z)))).toEqual(["r", "python"]);
});

test("magic bodies containing scene definitions stay executable Python cells", () => {
  for (const header of ["%%error", "%%writefile demo.py"]) {
    const code = header + "\nfrom manim import *\nclass Demo(Scene):\n    pass";
    expect(drawnAs("python", () => code, "a.md")).toBe("python");
  }
});

test("magicAt handles headers ending at or spanning the 256-byte prefix boundary", () => {
  const pad = `# ${"a".repeat(245)}\n`; // 248 bytes
  const exact = `${pad}%%error\nlet x = 1;`; // '\n' at byte 255, body at 256
  expect(magicAt((a, b) => exact.slice(a, b), 0, exact.length, false)).toEqual({
    writesFile: false,
    from: 248,
    to: 255,
    body: 256,
    foreign: false,
  });

  const spanning = `${pad}%%writefile notes.txt\nbody`;
  expect(magicAt((a, b) => spanning.slice(a, b), 0, spanning.length, true)).toEqual({
    writesFile: true,
    from: 248,
    to: 259,
    body: 270,
    foreign: true,
    writeTarget: "notes.txt",
  });
});
