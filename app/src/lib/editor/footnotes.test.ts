import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState, Text } from "@codemirror/state";
import { GFM } from "@lezer/markdown";
import { describe, expect, test } from "vitest";
import { footnotesOf, footnotePreviewAt, footnoteTarget, plainText } from "./footnotes";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

const doc = (text: string) => Text.of(text.split("\n"));

describe("footnotes", () => {
  test("numbered by first reference; definitions keep their text as words", () => {
    const text = "One[^b] two[^a] again[^b].\n\n[^a]: First **bold** [[Note|alias]].\n[^b]: Second\ncontinues here.\n\n[^lone]: Unused.";
    const notes = footnotesOf(doc(text));
    expect([...notes.numbers]).toEqual([["b", 1], ["a", 2], ["lone", 3]]);
    expect(notes.defs.get("a")!.text).toBe("First bold alias.");
    expect(notes.defs.get("b")!.text).toBe("Second continues here.");
    expect(text.slice(notes.refs.get("b")!.from, notes.refs.get("b")!.to)).toBe("[^b]");
    expect(text.slice(notes.defs.get("a")!.from, notes.defs.get("a")!.from + 5)).toBe("First");
  });

  test("code doesn't count: a regex's [^a-z] is no footnote", () => {
    const text = "Use `[^x]` here[^1].\n\n```python\nre.compile('[^a-z]')\n```\n\n[^1]: Real.";
    const notes = footnotesOf(doc(text));
    expect([...notes.numbers.keys()]).toEqual(["1"]);
  });

  test("a click goes from a reference to its definition and back", () => {
    const d = doc("A[^1].\n\n[^1]: Note.");
    expect(footnoteTarget(d, "1", true)).toMatchObject({ from: 14 });
    expect(footnoteTarget(d, "1", false)).toEqual({ from: 1, to: 5 });
    expect(footnoteTarget(d, "missing", true)).toBeNull();
  });

  test("footnote preview keeps raw Markdown for LaTeX, bold, and italic", () => {
    const d = doc("See[^a] here.\n\n[^a]: We use **bold** and *italic* with $a := b$.");
    expect(footnotePreviewAt(d, 4, 1)).toEqual({
      from: 3,
      to: 7,
      raw: "We use **bold** and *italic* with $a := b$.",
    });
  });

  test("plain text drops Markdown", () => {
    expect(plainText("See [site](https://x.com), `code` and ==this==[^2]")).toBe("See site, code and this");
  });

  test("a definition that is only a link keeps the lines under it", () => {
    for (const text of ["[^1]: https://example.com\nSeen in May.", "[^1]: word\n    more"]) {
      const state = parsed(EditorState.create({ doc: text, extensions: [markdown({ extensions: [GFM, obsidian] })] }));
      const blocks: string[] = [];
      for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) blocks.push(`${node.name} ${node.from}-${node.to}`);
      expect(blocks).toEqual([`FootnoteDefinition 0-${text.length}`]);
    }
    expect(footnotesOf(doc("A[^1].\n\n[^1]: https://example.com\nSeen in May.")).defs.get("1")!.text).toBe("https://example.com Seen in May.");
  });

  test("the parser reads references and definitions, not links", () => {
    const state = parsed(EditorState.create({ doc: "A[^1] and [^note].\n\n[^1]: https://example.com", extensions: [markdown({ extensions: [GFM, obsidian] })] }));
    const names: string[] = [];
    syntaxTree(state).iterate({ enter: (n) => void names.push(n.name) });
    expect(names.filter((n) => n.startsWith("Footnote") || n === "Link" || n === "LinkReference")).toEqual([
      "FootnoteRef", "FootnoteMark", "FootnoteLabel", "FootnoteMark",
      "FootnoteRef", "FootnoteMark", "FootnoteLabel", "FootnoteMark",
      "FootnoteDefinition", "FootnoteMark", "FootnoteLabel", "FootnoteMark",
    ]);
  });
});
