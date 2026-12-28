import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, test } from "vitest";
import * as format from "./format";
import { proseTidyChange, titleHeadingChange, tidySource, tidyView } from "./format";
import { preloadTextWasm } from "../wasm/textWasm";
import { markdownBlocks, obsidian } from "./syntax";

beforeAll(async () => {
  expect(await preloadTextWasm()).toBe(true);
});

/** Tidied by `text.wasm` and by the editor's own rules, which must agree. */
function tidyBlankLines(text: string): string {
  const tidied = format.tidyBlankLines(text);
  expect(format.tidyBlankLines(text, markdownBlocks.parse(text)), "the editor's rules agree with text.wasm").toBe(tidied);
  return tidied;
}

function lintNote(text: string, title?: string): string {
  const linted = format.lintNote(text, title);
  expect(tidyBlankLines(linted.replace(/\r\n/g, "\n")), "tidying again changes nothing").toBe(linted.replace(/\r\n/g, "\n"));
  return linted;
}

/** `text` without a heading that repeats `title` at its top. */
function withoutTitle(text: string, title: string): string {
  const c = titleHeadingChange(text, title);
  return c ? text.slice(0, c.from) + c.insert + text.slice(c.to) : text;
}

describe("tidying blank lines", () => {
  test("one blank line around headings", () => {
    expect(tidyBlankLines("# Title\ntext\n## Next\n\n\n\nmore")).toBe("# Title\n\ntext\n\n## Next\n\nmore");
    expect(tidyBlankLines("Title\n===\ntext")).toBe("Title\n===\n\ntext");
  });

  test("one blank line around code blocks and $$ math", () => {
    expect(tidyBlankLines("text\n```js\nx\n\n\ny\n```\nafter")).toBe("text\n\n```js\nx\n\n\ny\n```\n\nafter");
    expect(tidyBlankLines("text\n$$\na+b\n$$\nafter")).toBe("text\n\n$$\na+b\n$$\n\nafter");
    expect(tidyBlankLines("text\n$$a+b$$\n\n\nafter")).toBe("text\n\n$$a+b$$\n\nafter");
  });

  test("one blank line around a numbered list", () => {
    expect(tidyBlankLines("text\n1. one\n2. two\n\nafter")).toBe("text\n\n1. one\n2. two\n\nafter");
    expect(tidyBlankLines("text\n\n\n3. three\n\n\n\nafter")).toBe("text\n\n3. three\n\nafter");
    // At the start of the note there is nothing before it to space from.
    expect(tidyBlankLines("1. one\n2. two\n\ntext")).toBe("1. one\n2. two\n\ntext");
    // A numbered list inside a bullet list is not a top-level block.
    const nested = "- item\n  1. nested\n- next";
    expect(tidyBlankLines(nested)).toBe(nested);
    // Above 1 it cannot interrupt a paragraph, so it reads as text until spaced.
    expect(tidyBlankLines("text\n3. three\n4. four\n\nafter")).toBe("text\n\n3. three\n4. four\n\nafter");
    expect(tidyBlankLines("intro\n3. 🌟\n```rust\nx\n```")).toBe("intro\n\n3. 🌟\n\n```rust\nx\n```");
    // Prose that merely starts with a number is not a list.
    for (const text of ["text\n1986. A year", "text\n3.5 litres"]) expect(tidyBlankLines(text)).toBe(text);
    const spaced = "text\n3. three\n4. four\n\nafter";
    expect(tidyBlankLines(tidyBlankLines(spaced))).toBe(tidyBlankLines(spaced));
  });

  test("one blank line around a line of images, splitting the paragraph it's in", () => {
    expect(tidyBlankLines("before\n![[pic.png]]\nafter")).toBe("before\n\n![[pic.png]]\n\nafter");
    expect(tidyBlankLines("a\nb\n![x](p.png) ![[q.png]]\nc\nd")).toBe("a\nb\n\n![x](p.png) ![[q.png]]\n\nc\nd");
    // An image glued to the end or start of a paragraph line (e.g. after backspacing a newline) splits out too.
    expect(tidyBlankLines("pipeline steps.![[g71.svg]]\n\nA diagram")).toBe("pipeline steps.\n\n![[g71.svg]]\n\nA diagram");
    expect(tidyBlankLines("pipeline steps. ![[g71.svg]]\nnext")).toBe("pipeline steps.\n\n![[g71.svg]]\n\nnext");
    expect(tidyBlankLines("![[g71.svg]]A diagram")).toBe("![[g71.svg]]\n\nA diagram");
    expect(tidyBlankLines("before\n![[g71.svg]] ^fig-1\nafter")).toBe("before\n\n![[g71.svg]] ^fig-1\n\nafter");
  });

  test("brackets in an image's title or address don't split it", () => {
    for (const image of [
      '![a](https://e.com/a.png "Parsing (top right to bottom right).")',
      "![a](https://e.com/Foo_(bar).png)",
    ]) {
      expect(tidyBlankLines(`text\n\n${image}\n\nafter`)).toBe(`text\n\n${image}\n\nafter`);
      expect(tidyBlankLines(`${image}after`)).toBe(`${image}\n\nafter`);
    }
  });

  test("an image inside a sentence, or in a list, stays put", () => {
    const text = "see ![[pic.png]] here\nnext\n- item\n  ![[pic.png]]\n  more";
    expect(tidyBlankLines(text)).toBe(text);
  });

  test("an indented line stays in its paragraph: on its own it would be code", () => {
    for (const text of ["![[p.png]]\n\ttabbed", "![[p.png]]\n    four", "text\n    ![[p.png]]"]) expect(tidyBlankLines(text)).toBe(text);
    expect(tidyBlankLines("![[p.png]]\n    four\nnext")).toBe("![[p.png]]\n    four\n\nnext");
  });

  test("one blank line after a top-level list", () => {
    const text = "para\n\n\n- list\n\n\n\n> quote";
    expect(tidyBlankLines(text)).toBe("para\n\n\n- list\n\n> quote");
    for (const list of ["- one\n- two", "* [ ] task", "1. one\n2. two", "- a\n  - b\n  continued", "1) first\n   wrapped"]) {
      const expected = list + "\n\nAfter.";
      expect(tidyBlankLines(list + "\nAfter.")).toBe(expected);
      expect(tidyBlankLines(expected)).toBe(expected);
    }
  });

  test("no blank lines at the start or end of the note; a final newline stays", () => {
    expect(tidyBlankLines("\n  \n\npara\n\n\n- list\n\n\n")).toBe("para\n\n\n- list\n");
    expect(tidyBlankLines("# Title\n\n\n")).toBe("# Title\n");
    expect(tidyBlankLines("text\n  ")).toBe("text\n");
    expect(tidyBlankLines("text")).toBe("text");
    expect(tidyBlankLines("\n\n \n")).toBe("");
    expect(tidyBlankLines("")).toBe("");
  });

  test("no blank lines at the start or end of a code block; those inside stay", () => {
    expect(tidyBlankLines("```js\n\n\nx\n\ny\n  \n\n```")).toBe("```js\nx\n\ny\n```");
    // In a list, as indented; unclosed, its end is the note's end.
    expect(tidyBlankLines("- item\n  ```\n  \n  x\n\n  ```\n- next")).toBe("- item\n  ```\n  x\n  ```\n- next");
    expect(tidyBlankLines("```\n\nx\n\n")).toBe("```\nx\n");
    expect(tidyBlankLines("```\n\n\n")).toBe("```\n");
    // Its one final newline stays, and the note isn't touched otherwise.
    expect(tidyBlankLines("```\ncode\n")).toBe("```\ncode\n");
    expect(lintNote("text\n\n```python\nx = 1\n", "other")).toBe("text\n\n```python\nx = 1\n");
    const view = new EditorView({ state: EditorState.create({ doc: "text\n```\n\n\n" }) });
    expect(tidyView(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("text\n\n```\n");
  });

  test("a code block with no code keeps exactly one empty line", () => {
    expect(tidyBlankLines("```\n```\n")).toBe("```\n\n```\n");
    expect(tidyBlankLines("~~~\n\n~~~\n")).toBe("~~~\n\n~~~\n");
    expect(tidyBlankLines("```\n\n\n```\n")).toBe("```\n\n```\n");
    // The line is as indented or quoted as the closing fence.
    expect(tidyBlankLines("> ```\n> ```\n")).toBe("> ```\n> \n> ```\n");
    expect(tidyBlankLines("- item\n\n  ```\n  ```\n- next")).toBe("- item\n\n  ```\n  \n  ```\n- next");
  });

  test("already tidy text is unchanged; blank lines holding spaces are cleaned", () => {
    const text = "---\ntags: a\n---\n# Title\n\ntext\n\n```\ncode\n```\n";
    expect(tidyBlankLines(text)).toBe(text);
    expect(tidyBlankLines("# Title\n   \ntext")).toBe("# Title\n\ntext");
  });

  test("no blank line between frontmatter and the first body block", () => {
    expect(tidyBlankLines("---\ntags: a\n---\n\n# Title\n\ntext")).toBe("---\ntags: a\n---\n# Title\n\ntext");
    expect(tidyBlankLines("---\ntags: a\n---\n\n\n![](pic.png)\n\ntext")).toBe("---\ntags: a\n---\n![](pic.png)\n\ntext");
    expect(tidyBlankLines("---\ntags: a\n---\n\npara")).toBe("---\ntags: a\n---\npara");
    expect(lintNote("---\ntags: a\n---\n\n# Title\n\ntext", "Title")).toBe("---\ntags: a\n---\ntext");
  });
});

describe("tidying a source file", () => {
  test("only blank lines at its start and end go", () => {
    const tidySource = (text: string) => {
      const view = new EditorView({ state: EditorState.create({ doc: text }) });
      tidyView(view, undefined, true);
      return view.state.doc.toString();
    };
    expect(tidySource("\n\nimport os\n\n\n\ndef f():\n\n    pass\n\n\n")).toBe("import os\n\n\n\ndef f():\n\n    pass\n");
    expect(tidySource("# Not a heading\nx = 1")).toBe("# Not a heading\nx = 1");
  });

  test("a patch is left as it is: a blank line at its end is a line of the file it patches", () => {
    const patch = "\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n \n";
    for (const path of ["fix.patch", "notes/Change.DIFF"]) {
      const view = new EditorView({ state: EditorState.create({ doc: patch }) });
      expect(tidySource(view, path)).toBe(false);
      expect(view.state.doc.toString()).toBe(patch);
    }
    const view = new EditorView({ state: EditorState.create({ doc: "\nx = 1\n\n" }) });
    expect(tidySource(view, "a.py")).toBe(true);
    expect(view.state.doc.toString()).toBe("x = 1\n");
  });

  test("tidyView of a source file leaves headings and code fences as written", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "\n# Title\ntext\n```\n\nx\n```\n\n" }) });
    expect(tidyView(view, undefined, true)).toBe(true);
    expect(view.state.doc.toString()).toBe("# Title\ntext\n```\n\nx\n```\n");
    expect(tidyView(view, undefined, true)).toBe(false);
  });
});

describe("removing a heading that repeats the title", () => {
  test("the first heading, with the blank lines after it", () => {
    expect(withoutTitle("# Notebook cells\n\ntext", "Notebook cells")).toBe("text");
    expect(withoutTitle("# Notebook cells\ntext", "Notebook cells")).toBe("text");
    expect(withoutTitle("# Notebook cells", "Notebook cells")).toBe("");
    expect(withoutTitle("\n# Notebook cells\n\n\n## Part\n", "Notebook cells")).toBe("\n## Part\n");
  });

  test("any level, closing #s, setext, case and spacing", () => {
    expect(withoutTitle("## notebook  CELLS ##\ntext", "Notebook cells")).toBe("text");
    expect(withoutTitle("Notebook cells\n===\n\ntext", "Notebook cells")).toBe("text");
    // macOS file names are often decomposed (NFD); typed text isn't.
    expect(withoutTitle("# Café\ntext", "Cafe\u0301")).toBe("text");
    // As the outline reads it: emphasis marks and a block id don't count.
    expect(withoutTitle("# My *Note* ^intro\ntext", "My Note")).toBe("text");
  });

  test("after frontmatter", () => {
    expect(withoutTitle("---\ntags: a\n---\n\n# Title\n\ntext", "Title")).toBe("---\ntags: a\n---\n\ntext");
    // Blank lines inside the frontmatter or before the heading don't hide it.
    expect(withoutTitle("---\na: 1\n\nb: 2\n---\n\n\n# Title\n\ntext", "Title")).toBe("---\na: 1\n\nb: 2\n---\n\n\ntext");
  });

  test("other headings, and a matching one further down, stay", () => {
    for (const text of ["# Other\ntext", "intro\n\n# Title\ntext", "Title\n\n# Title", "- # Title", "# Title and more"]) {
      expect(withoutTitle(text, "Title")).toBe(text);
    }
  });

  test("the lint tidies the rest in the same undo step; without a title it only tidies", () => {
    const view = (doc: string) => new EditorView({ state: EditorState.create({ doc }) });
    const a = view("# Title\n\n\nintro\n## Part\nmore");
    expect(tidyView(a, "Title")).toBe(true);
    expect(a.state.doc.toString()).toBe("intro\n\n## Part\n\nmore");
    const b = view("# Title\n\ntext");
    expect(tidyView(b)).toBe(false);
    expect(tidyView(b, "Title")).toBe(true);
    expect(b.state.doc.toString()).toBe("text");
  });

  test("a long note is tidied to its end once parsed, before the editor's state has the whole tree", () => {
    const doc = "text\n".repeat(2000) + "# End\nlast";
    const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage, extensions: obsidian }) });
    ensureSyntaxTree(state, doc.length, 1e9);
    const view = new EditorView({ state });
    expect(tidyView(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("text\n".repeat(2000) + "\n# End\n\nlast");
  });

  test("a partial tree can supply the title while formatting still reaches the last heading", () => {
    const body = "Some **text**.\n\n".repeat(8000);
    for (const prefix of ["# Plan\n\n", "Plan\n====\n\n", "---\nkey: val\n---\n# Plan\n\n", "Other\n\n"]) {
      const doc = prefix + body + "## End\nlast";
      const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage, extensions: obsidian }) });
      const view = new EditorView({ state });
      try {
        expect(tidyView(view, "Plan")).toBe(true);
        expect(view.state.doc.toString()).toBe(lintNote(doc, "Plan"));
      } finally {
        view.destroy();
      }
    }
  });

  test("lintNote drops a heading repeating the title, then tidies blank lines", () => {
    expect(lintNote("# Plan\n\nGoals\n## Next\nmore", "Plan")).toBe("Goals\n\n## Next\n\nmore");
    expect(lintNote("# Other\ntext", "Plan")).toBe("# Other\n\ntext");
    expect(lintNote("Tidy.\n", "Plan")).toBe("Tidy.\n");
  });
});

describe("tidying what the fuzzing found", () => {
  const twice = (text: string) => tidyBlankLines(tidyBlankLines(text));

  test("an unclosed code block in a quote or list ends with it, not with the note", () => {
    // The quote after it stays a quote, not code.
    expect(tidyBlankLines("> ```\n\n> next")).toBe("> ```\n\n> next");
    expect(tidyBlankLines("- ```\n\ntext")).toBe("- ```\n\ntext");
    // And the blank line a heading takes isn't taken back the next time.
    for (const text of ["> ```\n## Next", "- ```\n$$\nx\n$$"]) {
      expect(tidyBlankLines(text)).toMatch(/```\n\n[#$]/);
      expect(twice(text)).toBe(tidyBlankLines(text));
    }
    // Its own blank lines still go.
    expect(tidyBlankLines("- ```\n\n  x\n\ntext")).toBe("- ```\n  x\n\ntext");
  });

  test("an image line isn't split off when the line after it would then mean something else", () => {
    for (const text of ["![[p.png]]\n1986. A year", "![[p.png]]\n[ref]: http://x", "text\n![[p.png]]\n2. two"]) expect(tidyBlankLines(text)).toBe(text);
    expect(tidyBlankLines("a\n![[p.png]]\nb")).toBe("a\n\n![[p.png]]\n\nb");
  });

  test("blank lines above the frontmatter go before the rest is read", () => {
    expect(tidyBlankLines("\n---\ntags: a\n---\ntext")).toBe("---\ntags: a\n---\ntext");
    expect(lintNote("\n\n---\ntags: a\n---\n# Plan\ntext", "Plan")).toBe("---\ntags: a\n---\ntext");
    const view = new EditorView({ state: EditorState.create({ doc: "\n---\ntags: a\n---\n# Plan\ntext\n## Next\nmore" }) });
    expect(tidyView(view, "Plan")).toBe(true);
    expect(view.state.doc.toString()).toBe("---\ntags: a\n---\ntext\n\n## Next\n\nmore");
    expect(tidyView(view, "Plan")).toBe(false);
  });

  test("a quoted code block loses the quoted blank lines at its start and end", () => {
    expect(tidyBlankLines("> ```js\n>\n> x\n>\n> y\n> \n> ```")).toBe("> ```js\n> x\n>\n> y\n> ```");
    expect(tidyBlankLines("> ```\n>\n> \n> ```")).toBe("> ```\n>\n> ```");
    // A `>` on a line of code is code.
    for (const text of ["```\n>\nx\n>\n```", "> ```\n> >\n> x\n> >\n> ```"]) expect(tidyBlankLines(text)).toBe(text);
  });

  test("a line of no-break space is text, not a blank line", () => {
    for (const text of ["\u00a0\ntext\n\u00a0", "# H\n\n\u00a0\n\n![[p.png]]", "```\n\u00a0\nx\n```"]) expect(tidyBlankLines(text)).toBe(text);
    expect(twice("$$x$$\n\u00a0")).toBe(tidyBlankLines("$$x$$\n\u00a0"));
  });

  test("a note with Windows line endings keeps them", () => {
    expect(lintNote("# Title\r\ntext\r\n\r\n\r\n## Two\r\nmore\r\n")).toBe("# Title\r\n\r\ntext\r\n\r\n## Two\r\n\r\nmore\r\n");
    expect(lintNote("# Plan\r\n\r\n```\r\n\r\nx\r\n```\r\n", "Plan")).toBe("```\r\nx\r\n```\r\n");
    // Tidy already, it isn't touched, even with both kinds of line ending.
    for (const text of ["# Title\r\n\r\ntext\r\n", "# Title\r\n\ntext\n"]) expect(lintNote(text)).toBe(text);
  });
});

describe("typed-out bullets", () => {
  test("a bullet character after a list marker goes", () => {
    expect(lintNote("- • Cargo\n- • Rust\n  - ◦ nested\n1. •\xa0one\n\n> - •quoted")).toBe("- Cargo\n- Rust\n  - nested\n\n1. one\n\n> - quoted");
  });

  test("a line starting with a bullet character becomes a list item", () => {
    expect(lintNote("• one\n  ◦ sub\n• two")).toBe("- one\n  - sub\n- two");
    expect(lintNote("# Plan\n• one\n## Next", "Plan")).toBe("- one\n\n## Next");
    expect(lintNote("- • one\r\n- • two\r\n")).toBe("- one\r\n- two\r\n");
  });

  test("one space follows a bullet, but where another line's nesting rests on more", () => {
    expect(lintNote("-  Chapter 7\n- Chapter 13\n")).toBe("- Chapter 7\n- Chapter 13\n");
    expect(lintNote("- a\n  -   b\n  - c\n")).toBe("- a\n  - b\n  - c\n");
    expect(lintNote("-   [ ] task\n")).toBe("- [ ] task\n");
    expect(lintNote(">-  quoted\n> on\n")).toBe(">- quoted\n> on\n");
    for (const kept of [
      "-   a\n    - nested\n", // its text places the list in it
      "-   a\n\n    more of a\n",
      "-   a\n  - b\n", // beside it, and inside it after `- a`
      "-   a\n\n  after\n",
      "-     code\n",
      "1.  one\n",
      "```\n-  code\n```\n",
    ]) expect(lintNote(kept)).toBe(kept);
  });

  test("a list indented with Tab stays where it is, spaced as any list", () => {
    for (const text of [
      "text:\n    - one\n    - two\n      - under\n\nafter",
      "text:\n\n    - one\n    - two",
      "text:\n\t- one\n\t\t- under\n\t- two",
      "text:\n        - one\n        - two",
      "text:\n\n    1. one\n    2. two\n\nafter",
      "- one\n    - under",
      "```\n    - x\n```",
      "text\n\n    code()\n    more()\n\nafter",
    ]) expect(lintNote(text)).toBe(text);
    expect(lintNote("text:\n    -  one\n    • two\nafter\n# Next")).toBe("text:\n    - one\n    - two\n\nafter\n\n# Next");
    expect(lintNote("  1. one\n    - under\n  2. two")).toBe("  1. one\n    - under\n  2. two");
    expect(lintNote("text:\n    1. one\n    2. two\n# Next")).toBe("text:\n\n    1. one\n    2. two\n\n# Next");
  });

  test("text straight under a list stays text, its image spaced at once", () => {
    // Set apart from the list, it would be a heading, or a list of its own.
    expect(lintNote("- one\ntext\n---")).toBe("- one\n\ntext\n\n---");
    expect(lintNote("- one\ntext\n===")).toBe("- one\ntext\n===");
    expect(lintNote("- one\ntext\n![[a.png]]\n![[b.png]]")).toBe("- one\n\ntext\n\n![[a.png]]\n\n![[b.png]]");
  });

  test("maths in a list item gets no blank lines", () => {
    for (const text of ["- one\n  $$\n  a\n  $$\n- two", "1. one\n   $$\n   a\n   $$\n2. two"]) expect(lintNote(text)).toBe(text);
    expect(lintNote("- one\n$$\na\n$$\n- two")).toBe("- one\n\n$$\na\n$$\n\n- two");
  });

  test("code, maths, frontmatter, mid-line and lone bullet characters stay", () => {
    for (const text of ["```\n- • x\n• y\n```", "$$\n• x\n$$", "---\na: |\n  • x\n---\ntext", "a • b • c", "text\n- •", "- ● ● ○ rating"]) {
      expect(lintNote(text)).toBe(text);
    }
  });

  test("the editor's format fixes them as lintNote does, in one step", () => {
    const doc = "\n# Plan\n- • one\n- • two\n## Next\n• three";
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: obsidian })] }) });
    expect(tidyView(view, "Plan")).toBe(true);
    expect(view.state.doc.toString()).toBe("- one\n- two\n\n## Next\n\n- three");
    expect(view.state.doc.toString()).toBe(lintNote(doc, "Plan"));
    expect(tidyView(view, "Plan")).toBe(false);
    view.destroy();
  });
});

describe("spaces around inline code", () => {
  test("a space just inside a backtick goes, outside if it belongs there", () => {
    expect(lintNote("to use `Vec::with_capacity `whenever")).toBe("to use `Vec::with_capacity` whenever");
    expect(lintNote("use` a` or, ` b `.")).toBe("use `a` or, `b`.");
    expect(lintNote("# The `a `type\n\n- [ ] a `'static `bound\n\n| `a ` |\n| --- |\n| `b `c |")).toBe(
      "# The `a` type\n\n- [ ] a `'static` bound\n\n| `a` |\n| --- |\n| `b` c |",
    );
  });

  test("a word against inline code gets a space, an ending doesn't", () => {
    expect(lintNote("the method `next`to use, if`T`implements it")).toBe("the method `next` to use, if `T` implements it");
    for (const kept of ["two `Vec`s, `map`ped", "a non`Copy` type", "(`a`), `b`'s **`c`**, `d`-like", "用`foo`函数"]) expect(lintNote(kept)).toBe(kept);
  });

  test("code that needs its spaces, and code blocks and maths, stay", () => {
    for (const kept of ["joined by `, ` here", "`` `a` `` here", "a ` ` space", "```\n`a `b\n```", "$$\n`a `b\n$$"]) expect(lintNote(kept)).toBe(kept);
  });

  test("a block with an unpaired backtick is left alone", () => {
    const text = "the \\`*` (not multiplication) by `Deref` in";
    expect(lintNote(text)).toBe(text);
    expect(lintNote(`${text}\n\n\`a \`b`)).toBe(`${text}\n\n\`a\` b`);
  });
});

describe("notebook prose tidying", () => {
  const applyProse = (text: string, from: number, to: number, front = 0) => {
    const doc = EditorState.create({ doc: text }).doc;
    const change = proseTidyChange(doc, from, to, front);
    return change ? text.slice(0, change.from) + change.insert + text.slice(change.to) : text;
  };

  test("matches lintNote for prose before, between, and after cells without touching cells", () => {
    const cell1 = "```python\nx=1\n```";
    const cell2 = "```python\ny=2\n```";
    const front = "---\nlanguage: python\n---\n";

    // Before first cell (no frontmatter).
    const startDoc = `# Title\ntext\n- • one\n${cell1}\n`;
    expect(applyProse(startDoc, 0, startDoc.indexOf(cell1) - 1, 0)).toBe(`# Title\n\ntext\n- one\n\n${cell1}\n`);
    expect(applyProse(startDoc, 0, startDoc.indexOf(cell1) - 1, 0)).toBe(lintNote(startDoc));

    // After frontmatter, before first cell.
    const frontDoc = `${front}\n# Title\ntext\n${cell1}\n`;
    expect(applyProse(frontDoc, front.length, frontDoc.indexOf(cell1) - 1, front.length)).toBe(`${front}# Title\n\ntext\n\n${cell1}\n`);

    // Between two cells.
    const midDoc = `${cell1}\n## Part\n• item\n${cell2}\n`;
    const midFrom = cell1.length + 1;
    const midTo = midDoc.indexOf(cell2) - 1;
    expect(applyProse(midDoc, midFrom, midTo, 0)).toBe(`${cell1}\n\n## Part\n\n- item\n\n${cell2}\n`);

    // After last cell at EOF (with and without trailing newline).
    const tailNoNl = `${cell1}\n## End\nmore`;
    expect(applyProse(tailNoNl, cell1.length + 1, tailNoNl.length, 0)).toBe(`${cell1}\n\n## End\n\nmore`);
    const tailNl = `${cell1}\n## End\nmore\n\n\n`;
    expect(applyProse(tailNl, cell1.length + 1, tailNl.length, 0)).toBe(`${cell1}\n\n## End\n\nmore\n`);
  });

  test("does not misread a horizontal rule after a cell as YAML frontmatter", () => {
    const cell = "```python\nx = 1\n```";
    const doc = `${cell}\n---\nkey: val\n---\nmore`;
    expect(applyProse(doc, cell.length + 1, doc.length, 0)).toBe(lintNote(doc));
    expect(applyProse(doc, cell.length + 1, doc.length, 0)).toBe(`${cell}\n\n---\n\nkey: val\n---\n\nmore`);
  });

  test("collapses empty prose spans at frontmatter, between cells, and at EOF", () => {
    const cell1 = "```python\nx = 1\n```";
    const cell2 = "```python\ny = 2\n```";
    const front = "---\nlanguage: python\n---\n";

    const afterFront = `${front}\n${cell1}\n`;
    expect(applyProse(afterFront, front.length, front.length, front.length)).toBe(`${front}${cell1}\n`);

    const between = `${cell1}\n\n\n\n${cell2}\n`;
    expect(applyProse(between, cell1.length + 1, between.indexOf(cell2) - 1, 0)).toBe(`${cell1}\n\n${cell2}\n`);

    const atEnd = `${cell1}\n\n\n`;
    expect(applyProse(atEnd, cell1.length + 1, atEnd.length, 0)).toBe(`${cell1}\n`);
  });
});

describe("math blocks", () => {
  /** Linted without a parse and with the note's own, which must agree. */
  function lint(text: string): string {
    const out = lintNote(text);
    expect(lintNote(out), "linting again changes nothing").toBe(out);
    const view = new EditorView({ state: EditorState.create({ doc: text, extensions: markdown({ extensions: [obsidian] }) }) });
    tidyView(view);
    expect(view.state.doc.toString(), "the editor agrees").toBe(out);
    view.destroy();
    return out;
  }

  test("$$ and the tag and label go on lines of their own", () => {
    expect(lint("a\n$$x = y. \\tag{2.15}\\label{eq:ch2-2.15}$$\nb")).toBe("a\n\n$$\nx = y.\n\\tag{2.15}\\label{eq:ch2-2.15}\n$$\n\nb");
    expect(lint("$$ x $$")).toBe("$$\nx\n$$");
    expect(lint("$$= x\n+ y \\tag*{A}$$")).toBe("$$\n= x\n+ y\n\\tag*{A}\n$$");
    expect(lint("$$\nx \\tag{1}\n\\label{a}\n$$")).toBe("$$\nx\n\\tag{1}\n\\label{a}\n$$");
  });

  test("in a quote or a list item it stays in it", () => {
    expect(lint("> $$x \\tag{1}$$")).toBe("> $$\n> x\n> \\tag{1}\n> $$");
    expect(lint("> $$x\n> y$$")).toBe("> $$\n> x\n> y\n> $$");
    expect(lint("- a\n  $$x$$\n- b")).toBe("- a\n  $$\n  x\n  $$\n- b");
    expect(lint("1. $$x$$\n2. b")).toBe("1. $$\n   x\n   $$\n2. b");
  });

  test.each([
    "$$\n  x\n\\tag{1}\\label{a}\n$$",
    "$$\n\\begin{align}\na \\tag{1} \\\\\nb \\tag{2}\n\\end{align}\n$$",
    "$$\nx % \\tag{1}\n$$",
    "$$\n$$",
    "$$x$$ where\n\n$$y$$",
    "$$x \\tag{1}",
    "a $$x$$ b",
    "```tex\n$$x \\tag{1}$$\n```",
  ])("stays: %j", (text) => {
    expect(lint(text)).toBe(text);
  });

  const wide = "\\begin{bmatrix} \\text{first} & \\alpha_1 \\\\ \\text{second} & \\alpha_2 \\\\[2pt] \\vdots \\end{bmatrix}";

  test("a wide matrix goes a row to a line", () => {
    const rows = (p: string) => `${p}  \\text{first} & \\alpha_1 \\\\\n${p}  \\text{second} & \\alpha_2 \\\\[2pt]\n${p}  \\vdots\n`;
    expect(lint(`$$X = ${wide}. \\tag{1}$$`)).toBe(`$$\nX = \\begin{bmatrix}\n${rows("")}\\end{bmatrix}.\n\\tag{1}\n$$`);
    expect(lint(`> $$X = ${wide}$$`)).toBe(`> $$\n> X = \\begin{bmatrix}\n${rows("> ")}> \\end{bmatrix}\n> $$`);
    expect(lint(`- $$X = ${wide}$$`)).toBe(`- $$\n  X = \\begin{bmatrix}\n${rows("  ")}  \\end{bmatrix}\n  $$`);
    expect(lint(`$$\\underbrace{${wide}}_{z} = ${wide}$$`)).toBe(
      `$$\n\\underbrace{\\begin{bmatrix}\n${rows("")}\\end{bmatrix}}_{z} = \\begin{bmatrix}\n${rows("")}\\end{bmatrix}\n$$`,
    );
  });

  test("aligned rows always do, a small matrix in one stays whole", () => {
    expect(lint("$$\\begin{aligned} A &= \\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\\\ B &= 3 \\end{aligned}$$")).toBe(
      "$$\n\\begin{aligned}\n  A &= \\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\\\\n  B &= 3\n\\end{aligned}\n$$",
    );
    expect(lint("$$\\begin{alignedat}{2} a &= b \\\\ c &= d \\end{alignedat}$$")).toBe(
      "$$\n\\begin{alignedat}{2}\n  a &= b \\\\\n  c &= d\n\\end{alignedat}\n$$",
    );
    expect(lint(`$$\n\\begin{aligned}\n  a &= ${wide} \\\\\n  b\n\\end{aligned}\n$$`)).toBe(
      "$$\n\\begin{aligned}\n  a &= \\begin{bmatrix}\n    \\text{first} & \\alpha_1 \\\\\n    \\text{second} & \\alpha_2 \\\\[2pt]\n    \\vdots\n  \\end{bmatrix} \\\\\n  b\n\\end{aligned}\n$$",
    );
  });

  test.each([
    "$$\n\\begin{pmatrix} A \\\\ B \\end{pmatrix} \\sim \\mathcal{N}(\\mu, \\Sigma) \\quad \\text{for every such } A \\text{ and } B\n$$",
    `$$\nX = ${wide} % rows\n$$`,
    `\`\`\`tex\nX = ${wide}\n\`\`\``,
    "$$\n\\text{a long line whose only row break is in a brace } \\begin{array}{c} \\substack{a \\\\ b} \\end{array}\n$$",
  ])("rows stay: %j", (text) => {
    expect(lint(text)).toBe(text);
  });
});

describe("space at the ends of lines", () => {
  test("goes", () => {
    expect(lintNote("3. 🌟 \n\na \nb\t\n\n> c \n\n# d ")).toBe("3. 🌟\n\na\nb\n\n> c\n\n# d");
    expect(lintNote("$$\nx \n$$")).toBe("$$\nx\n$$");
  });

  test.each([
    "a  \nb",
    "a\\ \nb",
    "- \n- b",
    "- [ ] \n- b",
    "> \n> b",
    "```\na \n```",
    "---\na: b \n---\nc",
    "$$\nx\\ \n$$",
  ])("stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });
});

describe("bullet marks", () => {
  test("every bullet is a `-`", () => {
    expect(lintNote("* a\n  + b\n* c\n\ntext\n\n- d\n\n> * e\n\n1. * f")).toBe("- a\n  - b\n- c\n\ntext\n\n- d\n\n> - e\n\n1. - f");
    expect(lintNote("* [ ] a\n* [x] b")).toBe("- [ ] a\n- [x] b");
  });

  test.each(["- a\n\n* b", "* a\n\n+ b", "* - -", "* * *", "*a* b", "a * b", "```\n* a\n```", "$$\na\n* b\n$$"])("stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });
});

describe("space before a comma", () => {
  test("goes", () => {
    expect(lintNote("like `i32` , the **b** , $x$ , (c) , d ,\ne")).toBe("like `i32`, the **b**, $x$, (c), d,\ne");
  });

  test.each(["`a , b`", "$a , b$", "$$\na , b\n$$", "```\na , b\n```", "| a | , |\n| --- | --- |\n| b | , |", "- , a", "- [ ] , a", "a ,b", "a, , b", "[a , b](c)"])(
    "stays: %j",
    (text) => {
      expect(lintNote(text)).toBe(text);
    },
  );
});

describe("nothing in a code block changes", () => {
  const code = [
    "* star , comma ",
    "+ plus",
    "$$x \\tag{1}\\label{a}$$",
    "$$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$",
    "end\t",
  ];
  const block = (lead: string, open: string, close = open) => [open, ...code, ...(close ? [close] : [])].map((l) => lead + l).join("\n");

  test.each([
    ["backticks", block("", "```")],
    ["a language", block("", "```python", "```")],
    ["markdown", block("", "```md", "```")],
    ["tildes", block("", "~~~tex", "~~~")],
    ["longer fence around another", block("", "````md\n```", "```\n````")],
    ["a quote", block("> ", "```")],
    ["a list item", "- a\n" + block("  ", "```")],
    ["a quoted list item", "> - a\n" + block(">   ", "```")],
    ["never closed", block("", "```", "")],
    ["indented", "text\n\n" + ["x = 1", ...code].map((l) => "    " + l).join("\n")],
  ])("%s", (_, text) => {
    expect(lintNote(text)).toBe(text);
    const view = new EditorView({ state: EditorState.create({ doc: text, extensions: markdown({ extensions: [obsidian] }) }) });
    tidyView(view);
    expect(view.state.doc.toString()).toBe(text);
    view.destroy();
  });

  test("inline code stays, the prose around it doesn't", () => {
    expect(lintNote("* `* a , b` , c")).toBe("- `* a , b`, c");
  });
});
