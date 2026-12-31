import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, test } from "vitest";
import * as format from "./format";
import { tidyBlankLines, titleHeadingChange, tidySource, tidyView } from "./format";
import { obsidian } from "./syntax";
import { random } from "./testing";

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
    // Above 1, straight under text, it is that text's, as Markdown reads it.
    for (const text of ["text\n3. three\n4. four\n\nafter", "16 bytes versus\n24. It is", "text\n1986. A year", "text\n3.5 litres"]) expect(tidyBlankLines(text)).toBe(text);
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
      expect(tidyBlankLines(`${image}After`)).toBe(`${image}\n\nAfter`);
    }
  });

  test("frontmatter starting with an accented key or a comment is left alone", () => {
    for (const front of ["---\népoque: a\nb: |\n  x( y )\n\n\n  z\n---", "---\n# note\na: 1\n\n\nb: 2\n---"]) {
      expect(lintNote(`${front}\ntext`)).toBe(`${front}\ntext`);
      expect(tidyBlankLines(`${front}\n\n\ntext`)).toBe(`${front}\ntext`);
    }
  });

  test("an escaped image is text", () => {
    for (const text of ["a \\![[p.png]]", "\\![a](p.png) b", "a\n\\![[p.png]]\nb"]) expect(tidyBlankLines(text)).toBe(text);
  });

  test("an empty item under another kind of list, or code against an address, is read as the editor does", () => {
    for (const text of ["1. x\n -", "1. x\n-  \n", "- a\n1.", "- a\n- ", "text\n*", "1. a\n2.", "- \n text", "1.\n text", "| a |\n| --- |\n| b |\n---\ntext", "3) -\n\ttext", "3) 1. \n text", "- x\n \n y", "- x\n\t\n y", "- # h\n y", "- x\n1: a\n\n y", "1.     x\n y", "- x [r]\n\n\n y", "[r]: https://e.com\n\ty", "[r]: https://e.com\n    y", "-     x\n y", "![[p.png]][^1]:\n- x"]) tidyBlankLines(text);
    for (const text of ["https://e.com/a`a b `code", "see www.e.com/a` b`"]) expect(lintNote(text)).toBe(text);
    expect(lintNote("| a | b |\n| --- | --- |\n| c | |` c` |")).toBe("| a | b |\n| --- | --- |\n| c | |` c` |");
    tidyBlankLines("1. a\n b | c\n--- | ---\nd | e");
    expect(lintNote("https://e.com/a ` b`")).toBe("https://e.com/a ` b`");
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
    expect(tidyBlankLines(text)).toBe("para\n\n- list\n\n> quote");
    for (const list of ["- one\n- two", "* [ ] task", "1. one\n2. two", "- a\n  - b\n  continued", "1) first\n   wrapped"]) {
      const expected = list + "\n\nAfter.";
      expect(tidyBlankLines(list + "\n\n\nAfter.")).toBe(expected);
      expect(tidyBlankLines(expected)).toBe(expected);
    }
  });

  test("no blank lines at the start or end of the note; a final newline stays", () => {
    expect(tidyBlankLines("\n  \n\npara\n\n\n- list\n\n\n")).toBe("para\n\n- list\n");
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

describe("formatting a notebook", () => {
  test.each([
    ["none above a cell", "```python\nx\n```\n", "\n```python\nx\n```\n"],
    ["several above a cell", "\n \n\n```python\nx\n```\n", "\n```python\nx\n```\n"],
    ["none above text", "# One\ntext", "\n# One\n\ntext"],
    ["under a heading that repeats the title", "# Plan\n\n```python\nx\n```\n", "\n```python\nx\n```\n"],
    ["under the hidden frontmatter", "---\nlanguage: python\n---\n```python\nx\n```\n", "---\nlanguage: python\n---\n\n```python\nx\n```\n"],
    ["above and under the frontmatter", "\n---\nlanguage: python\n---\n\n\n\ntext  here", "---\nlanguage: python\n---\n\ntext here"],
  ])("one blank line stays at the top to write on: %s", (_, doc, want) => {
    const view = new EditorView({ state: EditorState.create({ doc }) });
    try {
      expect(tidyView(view, "Plan", "notebook")).toBe(true);
      expect(view.state.doc.toString()).toBe(want);
      expect(tidyView(view, "Plan", "notebook"), "formatting again changes nothing").toBe(false);
    } finally {
      view.destroy();
    }
  });

  test("an empty one stays empty", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "" }) });
    expect(tidyView(view, "Plan", "notebook")).toBe(false);
  });
});

describe("tidying a source file", () => {
  test("only blank lines at its start and end go", () => {
    const tidySource = (text: string) => {
      const view = new EditorView({ state: EditorState.create({ doc: text }) });
      tidyView(view, undefined, "source");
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
    expect(tidyView(view, undefined, "source")).toBe(true);
    expect(view.state.doc.toString()).toBe("# Title\ntext\n```\n\nx\n```\n");
    expect(tidyView(view, undefined, "source")).toBe(false);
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
  }, 60_000);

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

  test("a list indented with Tab under text comes back to where every app reads one; any other stays", () => {
    for (const text of [
      "text:\n   - one\n   - two\n     - under\n\nafter",
      "text:\n\t- one\n\t\t- under\n\t- two",
      "- one\n    - under",
      "```\n    - x\n```",
      "text\n\n    code()\n    more()\n\nafter",
    ]) expect(lintNote(text)).toBe(text);
    expect(lintNote("text:\n    - one\n    - two\n      - under\n\nafter")).toBe("text:\n   - one\n   - two\n     - under\n\nafter");
    expect(lintNote("text:\n        - one\n        - two")).toBe("text:\n   - one\n   - two");
    expect(lintNote("text:\n\n    - one\n    - two")).toBe("text:\n   - one\n   - two");
    expect(lintNote("text:\n    -  one\n    • two\nafter\n# Next")).toBe("text:\n   - one\n   - two\nafter\n\n# Next");
    expect(lintNote("  1. one\n    - under\n  2. two")).toBe("  1. one\n    - under\n  2. two");
    expect(lintNote("text:\n    1. one\n    2. two\n# Next")).toBe("text:\n   1. one\n   2. two\n\n# Next");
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
      "# The `a` type\n\n- [ ] a `'static` bound\n\n| `a ` |\n| --- |\n| `b` c |",
    );
  });

  test("the indentation of code after a line break is the code's", () => {
    const cell = "| a |\n| --- |\n| `f<`<br>`    class T,`<br>`> g;` |";
    expect(lintNote(`${cell}\n`)).toBe(`${cell}\n`);
  });

  test("letters against inline code stay: they are mostly endings", () => {
    for (const kept of ["`Mul`tiplied", "two `Vec`s, `map`ped", "a non`Copy` type", "(`a`), `b`'s **`c`**, `d`-like", "用`foo`函数"]) expect(lintNote(kept)).toBe(kept);
  });

  test("a space moves out of code against a bracket, without a second one", () => {
    expect(lintNote("run `make query `(Linux)")).toBe("run `make query` (Linux)");
  });

  test("a space only on one side of code, with one outside too, is the code's", () => {
    for (const kept of ["starts with `npm run `.", "prints `error: ` first", "adds a ` +YJIT` marker", "`FOO=  x  ` gives", "插入 `@label `，然后"]) expect(lintNote(kept)).toBe(kept);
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

  test("maths in TeX's own brackets, or an environment alone, goes between dollars", () => {
    expect(lint("If \\(x^2\\), \\( n \\) of file\\(s\\):\n\\[ x\n+ y \\]\nb")).toBe("If $x^2$, $n$ of file\\(s\\):\n\n$$\nx\n+ y\n$$\n\nb");
    expect(lint("> \\begin{align*}\n> a\n> + b\n> \\end{align*}")).toBe("> $$\n> \\begin{align*}\n> a\n> + b\n> \\end{align*}\n> $$");
    expect(lint("1. a\n\n   \\[x = y\\]\n")).toBe("1. a\n\n   $$\n   x = y\n   $$\n");
    // Dollars there wouldn't read as the formula.
    expect(lint("\\(x^2\\)2, \\(\\text{$n$}\\)")).toBe("\\(x^2\\)2, \\(\\text{$n$}\\)");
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
    "$$x$$ where\n\nb",
    // Signs, whatever ends the block or starts it.
    ...["$$ (eq:a)", "$$.", "$$ where b\nis d", "$$ ^eq1", "$$ + d"].map((end) => `$$\na\n+ b\n* c\n${end}`),
    "Text $$\na\n+ b\n$$",
    "Text \\[\na\n+ b\n\\]",
    "a\\) \\(n\\), \\[1\\] and \\(see it\\)",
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

  test.each(["- a\n\n* b", "- a\n\n+ b", "* - -", "*a* b", "a * b", "```\n* a\n```", "$$\na\n* b\n$$"])("stays: %j", (text) => {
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

describe("spaces around brackets", () => {
  test.each([
    ["code(public)", "code (public)"],
    ["( public )", "(public)"],
    ["code( public )", "code (public)"],
    ["something else( but not `pub` !)", "something else (but not `pub`!)"],
    ["the error( Debug trait ).", "the error (Debug trait)."],
    ["see [here](u)(under the path)", "see [here](u) (under the path)"],
    ["## Scope(in modules)", "## Scope (in modules)"],
    ["- [ ] macros(`vec!`) and **bold**(an aside)", "- [ ] macros (`vec!`) and **bold** (an aside)"],
    ["> API(e.g. public)", "> API (e.g. public)"],
    ["| one( two three ) | ( d ) |\n| --- | --- |\n| x | y |", "| one (two three) | (d) |\n| --- | --- |\n| x | y |"],
    ["outer(one ( two ) three)", "outer (one (two) three)"],
    ["test(s), f(x), print(value)", "test (s), f (x), print (value)"],
    ["Vec::new(size), getName(), snake_(a)", "Vec::new (size), getName (), snake_ (a)"],
    ["3(part 2), format!(text)", "3 (part 2), format! (text)"],
    ["**a *b***(c) and ==d==(e) and ~~f~~(g)", "**a *b*** (c) and ==d== (e) and ~~f~~ (g)"],
    ["_u_*(public)*", "_u_ *(public)*"],
    ["(see https://e.com/a(b) )", "(see https://e.com/a(b))"],
    ["( *a* and $x$ )", "(*a* and $x$)"],
  ])("%j", (text, want) => {
    expect(lintNote(text)).toBe(want);
    expect(lintNote(want)).toBe(want);
    const view = new EditorView({ state: EditorState.create({ doc: text, extensions: markdown({ base: markdownLanguage, extensions: [obsidian] }) }) });
    tidyView(view);
    expect(view.state.doc.toString()).toBe(want);
    view.destroy();
  });

  test.each([
    "( )", "a **(b)** c", "a ==(b)== c", "a**(b)**", "a==(b)==",
    "`code(public) ( public )`", "$f(abc) ( x )$", "\\( x \\)", "[a( b )](c)", "[[a( b )]]", "[a]: https://e.com (some title)",
    "https://e.com/word(thing)", "![a(b)](c(d).png)", "[l](my file.md)", "at:https://e.com/Foo_(bar)", "ftp://e.com/a(b)", "www.e.com/a(b)", "1.(a) text", "(\nline\n)", "<b title=\"code( x )\">", "open(only", "```\ncode(public) ( public )\n```",
    "$$\ncode(public) ( public )\n$$",
  ])("stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });

  test("a clip keeps its page's brackets, but not the spaces inside them", () => {
    const clip = "---\nauthors: [A B]\nlink: https://e.com/a\n---\nSo P(E) of ARIMA(4,0,1) ( here ).\n";
    expect(lintNote(clip)).toBe(clip.replace("( here )", "(here)"));
    // Only a web address in its properties makes a note a clip.
    for (const top of ["---\nlink: \"[[a.pdf]]\"\n---\n", "---\ntags: a\n---\nlink: https://e.com\n\n", "---\n\nlink: https://e.com\n\n"]) {
      expect(lintNote(`${top}So P(E) is.\n`)).toContain("P (E)");
    }
  });

  test("a notebook's prose, not its cells", () => {
    const cell = "```python\ncode(public)\nfoo( public )\n```";
    expect(lintNote(`code( public )\n\n${cell}\n\nerror( Debug trait )`)).toBe(`code (public)\n\n${cell}\n\nerror (Debug trait)`);
  });
});

describe("formatting twice is formatting once", () => {
  test.each([
    ["- • * item", "- - item"],
    ["a ,` b`", "a, `b`"],
    ["![a](p.png)![b](q.png)Text", "![a](p.png)![b](q.png)\n\nText"],
    ["- x\n\n\n[r]: https://e.com\n[s]: https://f.com\n", "- x\n\n[r]: https://e.com\n[s]: https://f.com\n"],
    ["[r]: https://e.com\n\n\n[s]: https://f.com", "[r]: https://e.com\n\n[s]: https://f.com"],
    ["- x\n  $$ y\n\nz\n$$", "- x\n  $$\n  y\n\nz\n$$"],
    ["text\n3) a `b `", "text\n3) a `b `"],
  ])("%j", (text, want) => {
    expect(lintNote(text)).toBe(want);
    expect(lintNote(want)).toBe(want);
  });
});

describe("what goes on from one line to the next stays whole", () => {
  test.each([
    "- a `b\nc` d `e`", "- a **b\nc** d", "a `b\n![[p.png]] c` d", "a **b\n2) c** d", "a `b\n• c` d", "- a [b\nc](d)",
  ])("stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });
});

describe("spaces and punctuation", () => {
  test.each([
    ["For example :\n\nthis  is   it .", "For example:\n\nthis is it."],
    ["really ? yes ! (no `x` !) \"so .\" a ; b", "really? yes! (no `x`!) \"so.\" a; b"],
    ["what ?! no", "what?! no"],
    ["##  Wide  title", "## Wide title"],
    ["> ###  Quoted", "> ### Quoted"],
    ["- 🌟  one  two", "- 🌟 one two"],
    ["a\n\n\n\nb\n\n \n> q", "a\n\nb\n\n> q"],
  ])("%j", (text, want) => {
    expect(lintNote(text)).toBe(want);
    expect(lintNote(want)).toBe(want);
  });

  test.each([
    "line  \nbreak", "https://e.com/a ;", "a ** ?** b", "a $ ,b$", "> - a\n> + b", "\t- +", "    1. +", "## Result and ?", "wait ... what", "well :) ok ;)", "a .env file", "a . . . b", "a ratio of 3 : 4", "[a] : https://e.com", "a\\  b", "`a  b :` $a  :$",
    "| a   | b    |\n| --- | ---- |\n| c   | d :  |", "1.  one\n\n    two", "[a  b](c)", "```\na  b :\n\n\n\nc\n```", "    a  b :",
    "---\na:  b :\n---\ntext",
  ])("stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });
});

describe("nothing in a code block changes", () => {
  const code = [
    "* star , comma ",
    "+ plus",
    "wide  space :",
    "code(public) ( public )",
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

describe("a change that would make the note read otherwise is not made", () => {
  test.each([
    ["a new link", "[a] : https://e.com"], ["a rule", "* - -"], ["more of an address", "https://e.com/a ;"], ["one list of two", "- a\n\n+ b"],
  ])("%s", (_, text) => expect(lintNote(text)).toBe(text));

  test("while the rest of the note is tidied", () => {
    expect(lintNote("[a] : https://e.com\n\ncode(public) ,  yes")).toBe("[a] : https://e.com\n\ncode (public), yes");
    expect(lintNote("https://e.com/a ;\n\nhttps://e.com ;")).toBe("https://e.com/a ;\n\nhttps://e.com;");
  });
});

describe("found in real documents", () => {
  test("a space inside code's backticks moves out against bold and links too", () => {
    expect(lintNote("**bold**` y` z")).toBe("**bold** `y` z");
    expect(lintNote("`static `**`mount`**, `a `[b](c)")).toBe("`static` **`mount`**, `a` [b](c)");
    expect(lintNote("**` y`** and (` z `)")).toBe("**` y`** and (`z`)");
  });

  test("an image in the middle of a sentence stays there; beside a whole one it gets its own line", () => {
    for (const text of [
      "![a](p.png): a view",
      "![zeta](p.svg) is implemented as `Zeta`.",
      "It tends to ![T](p.svg)",
      "$=$ ![a](p.svg)",
      "![a](p.svg) (2.4)",
      "![a](p.svg) $=$ ![b](q.svg)",
    ]) expect(lintNote(text)).toBe(text);
    expect(lintNote("![[p.png]] , b")).toBe("![[p.png]], b");
    expect(lintNote("![[p.png]] Text")).toBe("![[p.png]]\n\nText");
    expect(lintNote("![[p.png]] **Text**")).toBe("![[p.png]]\n\n**Text**");
    expect(lintNote("(It ends.) ![[p.png]]")).toBe("(It ends.)\n\n![[p.png]]");
    expect(lintNote("終わり。![[p.png]]")).toBe("終わり。\n\n![[p.png]]");
  });

  test("a row of images stays a line, those that are links too", () => {
    const badges = "[![a](a.svg)](https://a.b) ![b](b.svg) [![c]][d]";
    for (const text of [badges, "![b](b.svg) [![a](a.svg)](https://a.b)", "[![a](a.svg)](https://a.b) ![b](b.svg)"]) expect(lintNote(text)).toBe(text);
    expect(lintNote("Text. ![b](b.svg)")).toBe("Text.\n\n![b](b.svg)");
  });

  test("a number with nothing after it makes no list of the text it is in", () => {
    for (const text of ["text\n1. \n      <div>", "text\n2. "]) expect(lintNote(text)).toBe(text);
  });

  test("one blank line of several in lists and quotes too", () => {
    expect(lintNote("- a\n\n\n\n- b\n\n\n  c")).toBe("- a\n\n- b\n\n  c");
    expect(lintNote("> a\n>\n> \n>\n> b")).toBe("> a\n>\n> b");
    expect(lintNote("> > a\n> >\n> >\n> > b")).toBe("> > a\n> >\n> > b");
    for (const text of ["- ```\n  a\n\n\n  b\n  ```", "> ```\n> a\n>\n>\n> b\n> ```", "- a\n\n      x\n\n\n      y", "> a\n>\n\n> b", "> a\n> >\n>\n> b"]) expect(lintNote(text)).toBe(text);
  });

  test("space before punctuation goes after any character", () => {
    expect(lintNote("5 % , 10 € . a → : b")).toBe("5 %, 10 €. a →: b");
    for (const text of ["> . a", "- , a"]) expect(lintNote(text)).toBe(text);
  });

  test("text straight under a list item is the item's, wrapped: it stays", () => {
    for (const text of [
      "- a pointer to some\nallocation", "1. one\ntwo\n2. three", "- one\n<br>\n*two* `x`", "- one\n1986. a year", "- one\ntwo\n===",
      "- one\ntwo\n\n[a]: https://a.b", "- a ` b\nc", "- one\n![[a.png]]",
    ]) {
      expect(lintNote(text)).toBe(text);
      expect(tidyBlankLines(text)).toBe(text);
    }
    expect(lintNote("- one\ntext\n---")).toBe("- one\ntext\n");
    expect(lintNote("- a\nb | c\n| d |\n| - |\n| e |")).toBe("- a\nb | c\n\n| d |\n| - |\n| e |");
  });

  test("a space just inside a backtick moves out next to a dash, slash or arrow too", () => {
    expect(lintNote("`maxSize `- note, `a `/ `b`, `1s `→ `2s`, —` c`")).toBe("`maxSize` - note, `a` / `b`, `1s` → `2s`, — `c`");
    expect(lintNote("(` a `), \"` b `\" and ` c `.")).toBe("(`a`), \"`b`\" and `c`.");
  });
});

describe("a list under the text introducing it", () => {
  test.each([
    ["Two are below:\n- a\n- b\n\nAfter.", "Two are below:\n   - a\n   - b\n\nAfter."],
    ["**Two:**\n  * a\n    - b\n\n    c", "**Two:**\n   - a\n     - b\n\n     c"],
    ["Two:\n\n- a\n\n- b\n\nAfter.", "Two:\n   - a\n\n   - b\n\nAfter."],
    ["Two:\n\n    - a", "Two:\n   - a"],
    ["Two:\n\n1. a\n2. b\n\nAfter.", "Two:\n   1. a\n   2. b\n\nAfter."],
    ["Two:\n1. a\n   - b", "Two:\n   1. a\n      - b"],
    ["Two:\n\n- a\n  ```\n  b\n  ```", "Two:\n- a\n  ```\n  b\n  ```"],
    ["Two:\n- [ ] a\n- [x] b", "Two:\n   - [ ] a\n   - [x] b"],
  ])("indented: %j", (text, want) => {
    expect(lintNote(text)).toBe(want);
    expect(lintNote(want)).toBe(want);
  });

  test.each(["Text\n- a", "Text.\n\n- a", "Two:\n   - a", "Text\n\n1. a", "- Two:\n  - a", "# Two:\n\n- a", "Two:\n- a\n  ```\n  b\n  ```"])("stays: %j", (text) =>
    expect(lintNote(text)).toBe(text));
});

test.each(["You can use it when you need it", "- You can do this\n- You can do that", "> It was solved in a year. Wrote the paper and defended it"])(
  "no punctuation is added: %j", (text) => expect(lintNote(text)).toBe(text));

test("random notes: nothing throws, no text is lost, and formatting twice is formatting once", () => {
  const PIECES = [
    "You can use it and it is quick", "a word", "Two are:", "(b)", " ", "  ", "\n", "\n\n", "\n    ", "\t", "- ", "* ", "• ", "1. ", "> ", "`", "```\n", "$", "$$", "$$\n",
    "**", "*", "_", "[", "](c)", "[[d]]", "![e](f.png)", "| a | b |\n|---|---|\n", "---\n", "# ", "\\", "<div>", "</div>", "<!--", "-->", "[^1]", "[^1]: ",
    " ,", " .", ":", "!", "é", "中文。", "1.😀", "\u00a0", "\r", "\u2028", "\u2029", "\\begin{aligned} a \\\\ b \\end{aligned}", "\\tag{1}",
  ];
  // What formatting may add, drop or swap: space, bullets, and divider lines with the `>` or `1.` they are alone after.
  const ink = (text: string) => text.replace(/1\.|[\s•*+>-]/g, "");
  for (let seed = 1; seed <= 600; seed++) {
    const pick = random(seed);
    const note = Array.from({ length: 4 + pick(20) }, () => PIECES[pick(PIECES.length)]).join("");
    const once = lintNote(note);
    expect(ink(once), JSON.stringify(note)).toBe(ink(note));
    expect(lintNote(once), JSON.stringify(note)).toBe(once);
  }
});

test("a number against an emoji gets its space", () => {
  expect(lintNote("1.🌟 One\n\n```\n1.🌟\n```\n\n2.🌟🌟\n")).toBe("1. 🌟 One\n\n```\n1.🌟\n```\n\n2. 🌟🌟\n");
  expect(lintNote("1.🌟 One\n2.🌟 Two")).toBe("1. 🌟 One\n2. 🌟 Two");
  for (const text of ["Up 1.🌟", "1.5 of it", "text\n1.🌟"]) expect(lintNote(text)).toBe(text);
});

test.each([
  "???+ note \"Code\"\n    ```cpp\n    int  main() {\n\n\n      return 0 ;\n    }\n    ```\n\n    More  text , here",
  "!!! warning\n    You can lose it\n    - one\n    * two",
  "=== \"Python\"\n\n    ```python\n    x  = 1\n    ```\n\n=== \"Rust\"\n\n    ```rust\n    let x  = 1;\n    ```",
])("a box that other tools draw keeps the text indented under it: %j", (text) => {
  expect(lintNote(text)).toBe(text);
  expect(lintNote(`${text}\n\nAfter  it.`)).toBe(`${text}\n\nAfter it.`);
});

describe("lines wrapped by hand", () => {
  const long = "`std::fmt` contains many `traits` which govern the display";

  test.each([
    ["a sentence cut off", `${long}\nof text. Two are below:\n   - \`Debug\``, `${long} of text. Two are below:\n   - \`Debug\``],
    ["a sentence a line", `${long} of text.\nIt has two forms.`, `${long} of text. It has two forms.`],
    ["before a link", "Implementing the `fmt::Display` trait automatically implements the\n[`ToString`] trait.", "Implementing the `fmt::Display` trait automatically implements the [`ToString`] trait."],
    ["before a name", `${long} of the\nRust book.`, `${long} of the Rust book.`],
    ["every line of the paragraph", `It ends.\n${long}\nof text.\nIt goes on.`, `It ends. ${long} of text. It goes on.`],
    ["a quote", `> ${long}\n> of text.`, `> ${long} of text.`],
    ["a list item", `- ${long}\n  of text.\n- b`, `- ${long} of text.\n- b`],
    ["a task", `- [ ] ${long}\n  of text.`, `- [ ] ${long} of text.`],
    ["bold across the lines", `${long} **of\ntext** too.`, `${long} **of text** too.`],
    ["a hyphen", `${long} of well-\nknown text, pre-\nand post-war.`, `${long} of well-known text, pre- and post-war.`],
    ["a word broken at a line's end", `${long} of func-\ntions.`, `${long} of functions.`],
    ["a word broken by a blank line", `Problems: the ${long} of prob-\n\nlems.`, `Problems: the ${long} of problems.`],
    ["a hyphen the note uses", `Non-linear, non-linear, nonlinear: ${long} of non-\nlinear text.`, `Non-linear, non-linear, nonlinear: ${long} of non-linear text.`],
    ["before a number", `${long} at\n100 lines of text.`, `${long} at 100 lines of text.`],
    ["a paragraph cut by a blank line", "For historical reasons, given a training set, this\n\nfunction $h$ is called a **hypothesis**.", "For historical reasons, given a training set, this function $h$ is called a **hypothesis**."],
    ["a paragraph cut twice", `The ${long}\n\nas ${long}\n\n\nof text.`, `The ${long} as ${long} of text.`],
    ["a paragraph cut after a comma", `The ${long},\n\nof text.`, `The ${long}, of text.`],
    ["a callout's text, not its title", `> [!note] ${long}\n> ${long}\n> of text.`, `> [!note] ${long}\n> ${long} of text.`],
  ])("joined: %s", (_, text, want) => {
    expect(lintNote(text)).toBe(want);
    expect(lintNote(want)).toBe(want);
  });

  test.each([
    ["paragraphs that end", `The ${long}.\n\nof text`],
    ["paragraphs typed without capitals", `${long}\n\nof text`],
    ["a short line, then a paragraph", "The display\n\nof text"],
    ["a new paragraph with a capital", `The ${long}\n\nOf text`],
    ["bold steps", `The ${long}\n\n**step 1** of text`],
    ["text after an image", `![](.attachments/A%20Long%20Folder%20Name%20of%20Notes/p20-fig1.png)\n\nof text`],
    ["text after a formula", `$$\nThe ${long}\n$$\n\nof text`],
    ["a cut that would pair two dollars", `The ${long} costs $5 or\n\nmore, up to 6$ of text.`],
    ["short lines", "roses are red\nviolets are blue"],
    ["short sentences", "It is so.\nIt has two forms."],
    ["a sentence at the margin under an item", `- ${long} of text.\nIt has two forms.`],
    ["bold labels", `**Verdict:** ${long}\n**Track:** data science`],
    ["plain labels", `Verdict: ${long}\nTrack: data science`],
    ["a line break", `${long}  \nof text`],
    ["a backslash line break", `${long}\\\nof text`],
    ["a <br>", `${long}<br>\nof text`],
    ["an address", `${long}\nhttps://a.b/c`],
    ["a step under a list", `- ${long}\n5. The fifth step is here`],
    ["lettered parts", `${long}\n(a) one\n(b) two`],
    ["a title and a name", "A Long Paper Title about Many Things in Computer Science\nAda Lovelace"],
    ["a dated log", `2026-12-01 ${long}\n2026-12-02 rested`],
    ["a postal address", `${long} at\n12 High Street\nLondon\nSW1 1AA`],
    ["code", `\`\`\`\n${long}\nof text\n\`\`\``],
    ["maths", `$$\n${long}\nof text\n$$`],
    ["a table", `| ${long} |\n| --- |\n| of text |`],
  ])("stays: %s", (_, text) => expect(lintNote(text)).toBe(text));

});

// Each took seconds, or never ended, when a pattern was tried from every place in it.
test("long runs of spaces, links and brackets take no time", () => {
  const row = `| a${" ".repeat(2000)}| b |\n`;
  for (const text of [`| a | b |\n|---|---|\n${row.repeat(100)}`, `It is all good now ${"[a](b)".repeat(3000)} b\n`, `It is all good now ${"(a) ".repeat(20000)}b\n`]) {
    const start = performance.now();
    lintNote(text);
    expect(performance.now() - start).toBeLessThan(1500);
  }
});

describe("divider lines", () => {
  test.each([
    ["a\n\n---\n\nb\n", "a\n\nb\n"],
    ["a\n***\nb", "a\n\nb"],
    ["a\n\n___\n\n* * *\n\n- - -\n\nb", "a\n\nb"],
    ["a\n\n---\n", "a\n"],
    ["---\n\na", "a"],
    ["---\n\n# Plan\n\ntext", "text"],
    ["---\nlink: x\n---\n---\n\na\n\n---\n\nb", "---\nlink: x\n---\na\n\nb"],
    ["- a\n---\nb", "- a\n\nb"],
    ["> a\n>\n> ---\n>\n> b", "> a\n>\n> b"],
    ["> a\n>\n> ---\n\nb", "> a\n\nb"],
    ["a\n\n> ---\n\nb", "a\n\nb"],
  ])("go: %j", (text, out) => {
    expect(lintNote(text, "Plan")).toBe(out);
    expect(lintNote(out, "Plan")).toBe(out);
  });

  test.each([
    "Heading\n---\n\ntext",
    "```yaml\na: 1\n---\nb: 2\n```",
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
    "---\n\nlink: https://e.com\n\n---\n\ntext",
    "- a\n\n---\n\n    code",
  ])("what only looks like one stays: %j", (text) => {
    expect(lintNote(text)).toBe(text);
  });
});
