import { GFM, parser as base } from "@lezer/markdown";
import { describe, expect, test } from "vitest";
import { noteParser, obsidian } from "./syntax";

const parser = noteParser(base, obsidian);
const OURS = new Set([
  "WikiLink", "Embed", "WikiLinkMark", "WikiLinkTarget", "WikiLinkAlias", "Highlight",
  "HighlightMark", "Comment", "InlineMath", "BlockMath", "MathMark", "InlineCode", "FencedCode", "Frontmatter",
  "HorizontalRule", "SetextHeading2", "HTMLBlock", "CodeBlock",
]);

/** `[node, text]` for every node of ours, in document order. */
function nodes(text: string) {
  const out: [string, string][] = [];
  parser.parse(text).iterate({
    enter: (n) => {
      if (OURS.has(n.name)) out.push([n.name, text.slice(n.from, n.to)]);
    },
  });
  return out;
}

describe("obsidian markdown syntax", () => {
  test("TeX's own brackets and environments are maths; escaped brackets are text", () => {
    const maths = (text: string) => nodes(text).filter(([name]) => name.endsWith("lineMath") || name === "BlockMath");
    expect(maths("If \\(x^2\\) and \\( n \\) are, \\([0, 8)\\)")).toEqual([["InlineMath", "\\(x^2\\)"], ["InlineMath", "\\( n \\)"], ["InlineMath", "\\([0, 8)\\)"]]);
    expect(maths("Text:\n\\[\nx\n+ y\n\\].\n\\begin{align*}\na &= b \\\\\n+ c\n\\end{align*}")).toEqual([
      ["BlockMath", "\\[\nx\n+ y\n\\]"], ["BlockMath", "\\begin{align*}\na &= b \\\\\n+ c\n\\end{align*}"],
    ]);
    expect(maths("\\[\nAx = b,\n\\]")).toEqual([["BlockMath", "\\[\nAx = b,\n\\]"]]);
    for (const text of [
      "file\\(s\\), P\\(x\\), \\(2017\\), \\(i.e. this\\), \\(see that x^2\\)", "[a](b_\\(c^2\\))", "\\(x^2", "\\(g_1\\(z\\) is\\)",
      "\\[44\\] A. Author", "\\[T\\] Compute x^2", "\\[Hint: use x^2\\]", "\\[a, b\\]", "\\[[x^2](a.md)\\]", "\\[ x^2\n\n\\]", "\\begin{align}\nx",
    ]) expect(maths(text), text).toEqual([]);
  });

  test("wikilinks with alias and subpath", () => {
    expect(nodes("see [[Note#Head|shown]] ok")).toEqual([
      ["WikiLink", "[[Note#Head|shown]]"],
      ["WikiLinkMark", "[["],
      ["WikiLinkTarget", "Note#Head"],
      ["WikiLinkAlias", "shown"],
      ["WikiLinkMark", "]]"],
    ]);
  });

  test("an HTML element is one block up to its closing tag, blank lines inside and all", () => {
    const div = '<div class="a">\n  <div>x</div>\n\n    <svg><line /></svg>\n</div>';
    expect(nodes(`${div}\n\nafter`)).toEqual([["HTMLBlock", div]]);
    // Never closed: to the end of the note, as an unclosed $$ does.
    expect(nodes("<div>\n\n    code?")).toEqual([["HTMLBlock", "<div>\n\n    code?"]]);
    // Closed on its line, or a <details> (its body is Markdown): CommonMark's own blocks.
    expect(nodes("<p>Hi</p>\n\n    code")).toEqual([["HTMLBlock", "<p>Hi</p>"], ["CodeBlock", "code"]]);
    expect(nodes("<details>\n\n    code")).toEqual([["HTMLBlock", "<details>"], ["CodeBlock", "code"]]);
    expect(nodes("<img src=x>\n\n    code")).toEqual([["HTMLBlock", "<img src=x>"], ["CodeBlock", "code"]]);
    // Single-line <svg>…</svg> (not in CommonMark's block-tag list) is an HTMLBlock, unless prose follows it.
    const svg = '<svg viewBox="0 0 10 10"><rect width="10" height="10"></rect></svg>';
    expect(nodes(`${svg}\n\nafter`)).toEqual([["HTMLBlock", svg]]);
    expect(nodes("<svg />")).toEqual([["HTMLBlock", "<svg />"]]);
    expect(nodes(`- item\n${svg}`)).toEqual([["HTMLBlock", svg]]);
    expect(nodes(`${svg} in prose`)).toEqual([]);
  });

  test("embeds", () => {
    expect(nodes("![[pic.png]]")[0]).toEqual(["Embed", "![[pic.png]]"]);
  });

  test("unclosed or multi-line brackets are not links", () => {
    expect(nodes("[[open\nnext]]")).toEqual([]);
    expect(nodes("[[]]")).toEqual([]);
  });

  test("highlights and comments", () => {
    expect(nodes("a ==hot== b %%secret%% c")).toEqual([
      ["Highlight", "==hot=="],
      ["HighlightMark", "=="],
      ["HighlightMark", "=="],
      ["Comment", "%%secret%%"],
    ]);
  });

  test("inline math, not dollar amounts", () => {
    expect(nodes("cost $5 and $ 6, area $x^2$.")).toEqual([
      ["InlineMath", "$x^2$"],
      ["MathMark", "$"],
      ["MathMark", "$"],
    ]);
  });

  test("an escaped dollar inside inline math", () => {
    const maths = (text: string) => nodes(text).filter(([name]) => name === "InlineMath").map(([, tex]) => tex);
    expect(maths("up to $\\sim\\$1$ billion")).toEqual(["$\\sim\\$1$"]);
    expect(maths("$\\$5$ or $x\\\\$ or $y$")).toEqual(["$\\$5$", "$x\\\\$", "$y$"]);
    expect(maths("a leading $\\ h$ space")).toEqual(["$\\ h$"]);
    expect(maths("costs \\$5 or \\$6, and $5 or 6")).toEqual([]);
    // While a command is typed, before the closing dollar.
    expect(maths("$x \\$ then")).toEqual(["$x \\$"]);
  });

  test("$$display math$$ inside a line of text", () => {
    expect(nodes("Bayes: $$ \\Pr(A) = 1 $$ ok")).toEqual([
      ["InlineMath", "$$ \\Pr(A) = 1 $$"],
      ["MathMark", "$$"],
      ["MathMark", "$$"],
    ]);
    expect(nodes("empty $$ $$ here")).toEqual([]);
  });

  test("block math, closed and unclosed", () => {
    expect(nodes("$$\na+b\n$$\nafter")[0]).toEqual(["BlockMath", "$$\na+b\n$$"]);
    expect(nodes("$$x$$")[0]).toEqual(["BlockMath", "$$x$$"]);
    expect(nodes("$$\nnever closed")[0]).toEqual(["BlockMath", "$$\nnever closed"]);
    // The first `$$` closes it, whatever follows on the line: a `+` under it is a bullet, one inside is a sign.
    expect(nodes("$$\na\n+ b\n$$ (1)\n\n$$\nc\n$$, so")).toEqual([
      ["BlockMath", "$$\na\n+ b\n$$"], ["MathMark", "$$"], ["MathMark", "$$"], ["BlockMath", "$$\nc\n$$"], ["MathMark", "$$"], ["MathMark", "$$"],
    ]);
    expect(nodes("$$x$$ and\n\ny $5")[0]).toEqual(["InlineMath", "$$x$$"]);
    expect(nodes("$$\n5\\$$ x\n\\\\$$")[0]).toEqual(["BlockMath", "$$\n5\\$$ x\n\\\\$$"]);
    expect(nodes("text\n$$\nx\n$$")[0]).toEqual(["BlockMath", "$$\nx\n$$"]); // interrupts a paragraph
  });

  test("nothing inside code", () => {
    expect(nodes("`[[x]] #t`\n\n```\n[[y]] #u\n```")).toEqual([
      ["InlineCode", "`[[x]] #t`"],
      ["FencedCode", "```\n[[y]] #u\n```"],
    ]);
  });

  test("an escaped pipe separates the alias (as inside tables)", () => {
    expect(nodes("[[Paper.pdf#page=3\\|p. 3]]")).toEqual([
      ["WikiLink", "[[Paper.pdf#page=3\\|p. 3]]"],
      ["WikiLinkMark", "[["],
      ["WikiLinkTarget", "Paper.pdf#page=3"],
      ["WikiLinkAlias", "p. 3"],
      ["WikiLinkMark", "]]"],
    ]);
  });

  test("YAML frontmatter at the very start", () => {
    expect(nodes("---\ntitle: x\ntags:\n  - a\n---\nbody")).toEqual([["Frontmatter", "---\ntitle: x\ntags:\n  - a\n---"]]);
    expect(nodes("---\n---\nbody")).toEqual([["Frontmatter", "---\n---"]]);
    // Ends with a key line, which would otherwise be a setext heading.
    expect(nodes("---\na: 1\n---")).toEqual([["Frontmatter", "---\na: 1\n---"]]);
  });

  test("links in frontmatter, and no other Markdown", () => {
    const tree = noteParser(base, [GFM, obsidian]).parse("---\nlink: [a.pdf](.pdf/a.pdf)\nup: '[[Home]]'\nsite: https://e.com\nx: *a* `b`\n---\nbody");
    const inside: string[] = [];
    for (let n = tree.topNode.firstChild!.firstChild; n; n = n.nextSibling) inside.push(n.name);
    expect(inside).toEqual(["FrontmatterMark", "Link", "WikiLink", "URL", "FrontmatterMark"]);
  });

  test("frontmatter that starts with a comment, or a name with an accent", () => {
    for (const yaml of ["---\n# why\na: 1\n---", "---\n# one\n\n# two\ntags:\n- a\n  - b\n---", "---\níndice: 1\n---"]) expect(nodes(`${yaml}\nbody`)).toEqual([["Frontmatter", yaml]]);
  });

  test("a heading under a rule isn't a comment in frontmatter", () => {
    for (const text of ["---\n# Title\n\nWords.\n\n---\nmore", "---\n# Title\na: 1\n", "---\n# Title\n---\n"]) expect(nodes(text)[0]).toEqual(["HorizontalRule", "---"]);
  });

  test("a rule that isn't frontmatter stays a rule", () => {
    expect(nodes("text\n\n---\na: 1\n---")[0]).toEqual(["HorizontalRule", "---"]);
    expect(nodes("---\nJust a paragraph\n")[0]).toEqual(["HorizontalRule", "---"]);
  });

  test("Obsidian's in-progress [/] and cancelled [-] tasks, in a list only", () => {
    const tasks = (text: string) => {
      const out: string[] = [];
      base.configure([GFM, obsidian]).parse(text).iterate({ enter: (n) => void (n.name === "TaskMarker" && out.push(text.slice(n.from, n.to))) });
      return out;
    };
    expect(tasks("- [ ] a\n- [x] b\n- [/] c\n- [-] d")).toEqual(["[ ]", "[x]", "[/]", "[-]"]);
    expect(tasks("- [?] a\n- [/]b\n[/] c")).toEqual([]);
  });
});

describe("a list indented as far as code", () => {
  /** Each list item's text, by how many lists it is in. */
  const items = (text: string) => {
    const out: string[] = [];
    parser.parse(text).iterate({
      enter: (n) => {
        if (n.name !== "ListItem") return;
        let depth = 0;
        for (let p = n.node.parent; p; p = p.parent) if (p.name.endsWith("List")) depth++;
        out.push(`${depth} ${text.slice(n.from, n.to).trim().split("\n")[0]}`);
      },
    });
    return out;
  };

  test("is a list, under a paragraph or on its own", () => {
    expect(items("text:\n    -  one\n    - two\n      - under\n    - three")).toEqual(["1 -  one", "1 - two", "2 - under", "1 - three"]);
    expect(items("text:\n    1. one\n    2. two")).toEqual(["1 1. one", "1 2. two"]);
    expect(items("text\n\n\t- tabbed")).toEqual(["1 - tabbed"]);
    expect(items("- one\n        - deep")).toEqual(["1 - one", "2 - deep"]);
  });

  test("its items are one list, one with no text yet too", () => {
    const lists = (text: string) => {
      let count = 0;
      parser.parse(text).iterate({ enter: (n) => void (n.name.endsWith("List") && count++) });
      return count;
    };
    for (const text of ["text:\n    - one\n    - two\n    - three", "text:\n    1. one\n    2. ", "text:\n    - one\n    -"]) expect(lists(text)).toBe(1);
    expect(items("text:\n    - one\n    - ")).toEqual(["1 - one", "1 -"]);
    expect(lists("text:\n    - one\n    1. other")).toBe(2);
    expect(lists("text:\n    - one\n- two")).toBe(1);
  });

  test("but code and wrapped prose stay as they are", () => {
    expect(nodes("text\n\n    x = 1\n    - y")).toEqual([["CodeBlock", "x = 1\n    - y"]]);
    expect(nodes("```\n    - x\n```").map(([name]) => name)).toEqual(["FencedCode"]);
    for (const text of ["text\n    12. of May", "text\n    -5 degrees", "text\n    - "]) expect(items(text)).toEqual([]);
  });
});
