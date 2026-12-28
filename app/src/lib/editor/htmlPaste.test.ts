import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { htmlToMarkdownWasm as htmlToMarkdown, richPasteWasm as richPaste } from "./pasteWasm";
import { editorExtensions } from "./setup";
import { parsed, stubLayout } from "./testing";

describe("HTML to Markdown", () => {
  test("headings, paragraphs and emphasis", () => {
    expect(htmlToMarkdown("<h1>Title</h1><p>Some <b>bold</b> and <em>italic</em> and <del>gone</del>.</p><h3>Sub</h3>")).toBe(
      "# Title\n\nSome **bold** and *italic* and ~~gone~~.\n\n### Sub",
    );
  });

  test("links keep their address; only ones that go somewhere", () => {
    expect(htmlToMarkdown('<p><a href="https://a.b/c d">text</a> <a href="/relative">here</a> <a href="javascript:x()">bad</a></p>')).toBe("[text](https://a.b/c%20d) here bad");
    expect(htmlToMarkdown('<p><a href="https://a.b/(x)">t</a></p>')).toBe("[t](https://a.b/%28x%29)");
  });

  test("a link showing its own address is just the address", () => {
    expect(htmlToMarkdown('<p>see <a href="https://a.b/c">https://a.b/c</a></p>')).toBe("see https://a.b/c");
  });

  test("marks don't hold spaces at their edges, and neighbouring runs join", () => {
    expect(htmlToMarkdown("<p>a<b> bold </b>c</p>")).toBe("a **bold** c");
    expect(htmlToMarkdown("<p><b>one</b><b> two</b></p>")).toBe("**one two**");
  });

  test("whitespace from the page's layout goes", () => {
    expect(htmlToMarkdown("<div>\n  one   two\n  <p>\n three\n</p>\n</div>")).toBe("one two\n\nthree");
  });

  test("a line break stays a line break", () => {
    expect(htmlToMarkdown("<p>one<br>two</p>")).toBe("one\ntwo");
  });

  test("Google Docs: its bold wrapper isn't bold; its spans' weights are", () => {
    expect(
      htmlToMarkdown('<b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:700">B</span><span style="font-weight:400"> plain</span><span style="font-style:italic"> it</span></p></b>'),
    ).toBe("**B** plain *it*");
  });

  test("a heading's own boldness isn't marked", () => {
    expect(htmlToMarkdown('<h2><span style="font-weight:700">Title</span> <b>more</b></h2>')).toBe("## Title more");
  });

  test("lists, nested and numbered from their start", () => {
    expect(htmlToMarkdown("<ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul>")).toBe("- one\n  - nested\n- two");
    expect(htmlToMarkdown('<ol start="3"><li>three</li><li>four</li></ol>')).toBe("3. three\n4. four");
  });

  test("a list directly inside a list belongs to the item before it (Google Docs)", () => {
    expect(htmlToMarkdown("<ul><li><p>one</p></li><ul><li><p>nested</p></li></ul><li><p>two</p></li></ul>")).toBe("- one\n  - nested\n- two");
  });

  test("checkboxes in lists", () => {
    expect(htmlToMarkdown('<ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> to do</li></ul>')).toBe("- [x] done\n- [ ] to do");
    expect(htmlToMarkdown('<ul><li role="checkbox" aria-checked="true">done</li></ul>')).toBe("- [x] done");
  });

  test("tables", () => {
    expect(htmlToMarkdown("<table><tr><th>A</th><th>B</th></tr><tr><td>1|2</td><td>x<br>y</td></tr></table>")).toBe("| A | B |\n| --- | --- |\n| 1\\|2 | x y |");
  });

  test("a table's spanned columns stay empty, and short rows are filled", () => {
    expect(htmlToMarkdown('<table><tr><td colspan="2">wide</td><td>c</td></tr><tr><td>1</td></tr></table>')).toBe("| wide |  | c |\n| --- | --- | --- |\n| 1 |  |  |");
  });

  test("a table used for page layout is read as its contents", () => {
    expect(htmlToMarkdown("<table><tr><td><h1>Title</h1><p>text</p></td></tr></table>")).toBe("# Title\n\ntext");
    expect(htmlToMarkdown("<table><tr><td><table><tr><td>a</td><td>b</td></tr></table></td><td>c</td></tr></table>")).toBe("| a | b |\n| --- | --- |\n\nc");
  });

  test("code blocks keep their text and language", () => {
    expect(htmlToMarkdown('<pre><code class="language-python">x = 1\n\n  y = 2\n</code></pre>')).toBe("```python\nx = 1\n\n  y = 2\n```");
    expect(htmlToMarkdown('<div class="highlight highlight-source-rust"><pre><span>fn</span> main</pre></div>')).toBe("```rust\nfn main\n```");
  });

  test("a code block holding fences gets a longer one", () => {
    expect(htmlToMarkdown("<pre>```\nx\n```</pre>")).toBe("````\n```\nx\n```\n````");
  });

  test("inline code isn't escaped, and can hold backticks", () => {
    expect(htmlToMarkdown("<p>run <code>a*b</code> and <code>x`y</code></p>")).toBe("run `a*b` and ``x`y``");
  });

  test("quotes", () => {
    expect(htmlToMarkdown("<blockquote><p>one</p><p>two</p></blockquote>")).toBe("> one\n>\n> two");
  });

  test("images from the web; nothing else", () => {
    expect(htmlToMarkdown('<p><img src="https://a.b/c.png" alt="A picture"></p>')).toBe("![A picture](https://a.b/c.png)");
    expect(htmlToMarkdown('<p>x<img src="data:image/png;base64,AAAA" alt="pic"><img src="file:///etc/x.png"></p>')).toBe("x");
  });

  test("maths comes back as its TeX", () => {
    expect(htmlToMarkdown('<p>Let <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">x2</span></span> be</p>')).toBe("Let $x^2$ be");
    expect(htmlToMarkdown('<span class="katex-display"><span class="katex"><span class="katex-mathml"><math><annotation encoding="application/x-tex">\\int x</annotation></math></span></span></span>')).toBe("$$\n\\int x\n$$");
  });

  test("Wikipedia's maths: its TeX, without the picture of it", () => {
    expect(htmlToMarkdown('<p>so <span class="mwe-math-element"><math alttext="{\\displaystyle x+1}"><mi>x</mi></math><img class="mwe-math-fallback-image-inline" src="https://w.org/x.svg" alt="{\\displaystyle x+1}"></span></p>')).toBe("so $x+1$");
  });

  test("what isn't content is dropped", () => {
    expect(htmlToMarkdown('<style>p{}</style><script>x()</script><p>keep</p><p style="display:none">hidden</p><p hidden>also</p><button>Copy</button><a href="https://a.b" aria-hidden="true"></a>')).toBe("keep");
  });

  test("text that would read as Markdown stays as written", () => {
    expect(htmlToMarkdown("<p><b>x</b> 2*3*4 and <i>y</i></p>")).toBe("**x** 2\\*3\\*4 and *y*");
    expect(htmlToMarkdown("<p><b>x</b> snake_case _start</p>")).toBe("**x** snake_case \\_start");
    expect(htmlToMarkdown("<p><b>x</b> costs $5 and $6</p>")).toBe("**x** costs \\$5 and \\$6");
    expect(htmlToMarkdown("<p><b>x</b> costs $5</p>")).toBe("**x** costs $5");
    expect(htmlToMarkdown("<p><b>x</b> Vec&lt;String&gt; [[y]] #tag a#b</p>")).toBe("**x** Vec\\<String> \\[[y]] \\#tag a#b");
    expect(htmlToMarkdown("<h2>t</h2><p># not a heading</p><p>- not a list</p><p>1. nor this</p><p>&gt; nor</p>")).toBe("## t\n\n\\# not a heading\n\n\\- not a list\n\n1\\. nor this\n\n\\> nor");
  });
});

describe("richPaste", () => {
  test("HTML that adds nothing to the text is left to paste as text", () => {
    expect(richPaste("<p>just words</p><p>more</p>")).toBeNull();
    expect(richPaste('<a href="https://a.b/c">https://a.b/c</a>')).toBeNull();
    expect(richPaste("<p>**already** markdown</p>")).toBeNull();
  });

  test("code copied from an editor is left as text", () => {
    const vscode = '<meta charset="utf-8"><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo, Monaco, \'Courier New\', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;"><div><span style="color: #569cd6;">const</span><span style="color: #9cdcfe;"> x</span> = <b>1</b>;</div><br><div>y;</div></div>';
    expect(richPaste(vscode)).toBeNull();
    expect(richPaste('<pre style="background-color:#2b2b2b;"><span style="color:#cc7832;">fn</span> main</pre>')).toBeNull();
  });

  test("a page with a code block in it is not an editor's code", () => {
    expect(richPaste("<p>Run:</p><pre>make</pre>")).toBe("Run:\n\n```\nmake\n```");
  });

  test("what WebKit really hands over: every element styled inline", () => {
    const common = "caret-color: rgb(0, 0, 0); color: rgb(0, 0, 0); font-style: normal; font-variant-caps: normal; letter-spacing: normal; orphans: 2; text-align: start; text-indent: 0px; text-transform: none; white-space: normal; widows: 2; word-spacing: 0px; -webkit-text-stroke-width: 0px; text-decoration: none;";
    expect(richPaste(`<head><meta charset="UTF-8"></head><h1 style="${common}">Title</h1><p style="${common} font-size: medium; font-weight: 400;">Some<span class="Apple-converted-space">\u00a0</span><b>bold</b></p>`)).toBe("# Title\n\nSome **bold**");
  });

  test("nothing usable: left to paste as text", () => {
    expect(richPaste("<style>x{}</style>")).toBeNull();
  });
});

describe("pasting into a note", () => {
  beforeAll(stubLayout);
  const views: EditorView[] = [];
  afterEach(() => views.splice(0).forEach((v) => v.destroy()));

  async function note(doc: string, at: number, path = "a.md") {
    const backend = new MockBackend({ [path]: doc });
    await backend.openVault("/mock/V");
    const extensions = editorExtensions({ backend, notes: () => [], path: () => path, onFollow: () => {} });
    const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions, selection: { anchor: at } })), parent: document.body });
    views.push(view);
    return view;
  }

  function send(view: EditorView, html: string, plain: string) {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const data = { getData: (t: string) => (t === "text/html" ? html : t === "text/plain" ? plain : ""), files: [], items: [] };
    Object.defineProperty(event, "clipboardData", { value: data });
    view.contentDOM.dispatchEvent(event);
    return event.defaultPrevented;
  }

  /** Paste, and the note once what was pasted is in. */
  async function paste(view: EditorView, html: string, plain: string) {
    const before = view.state.doc;
    if (send(view, html, plain)) await vi.waitFor(() => expect(view.state.doc.eq(before)).toBe(false));
    return view.state.doc.toString();
  }

  const rich = "<h2>Title</h2><p>Some <b>bold</b></p>";

  test("formatted text arrives as Markdown, undone in one go", async () => {
    const view = await note("", 0);
    expect(await paste(view, rich, "Title\nSome bold")).toBe("## Title\n\nSome **bold**");
    undo(view);
    expect(view.state.doc.toString()).toBe("");
  });

  test("a block pasted partway along a line starts its own", async () => {
    const view = await note("before after", 7);
    expect(await paste(view, rich, "x")).toBe("before \n\n## Title\n\nSome **bold**\n\nafter");
  });

  test("bold words pasted in a sentence stay in it", async () => {
    const view = await note("before  after", 7);
    expect(await paste(view, "<b>bold</b>", "bold")).toBe("before **bold** after");
  });

  test.each([
    ["a code block", "```python\nx\n```\n", 10],
    ["a maths block", "$$\nx\n$$\n", 3],
    ["inline code", "a `b` c", 4],
    ["a table", "| a |\n| --- |\n| b |\n", 3],
  ])("inside %s, only the text", async (_, doc, at) => {
    const view = await note(doc, at);
    const out = await paste(view, rich, "plain");
    expect(out).toBe(doc.slice(0, at) + "plain" + doc.slice(at));
  });

  test("paste leaves hidden metadata intact and edits the visible body", async () => {
    const header = "---\na: b\n---\n";
    const view = await note(header + "body", 5);
    send(view, rich, "plain");
    view.dispatch({ selection: { anchor: header.length + 4 } });
    await paste(view, "<b>bold</b>", "bold");
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(header + "body**bold**"));
  });

  test("several cursors paste only the text", async () => {
    const view = await note("a b", 0);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(3)]) });
    expect(await paste(view, rich, "p")).not.toContain("##");
  });
});
