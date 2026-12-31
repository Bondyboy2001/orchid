import { markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { type DecorationSet, EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { activeLines, blockDecorations, buildPreview, linksChanged, loadTables, pastHeadingMark, previewHooks, reading, rendering, settle, tableMenuAt, type PreviewHooks } from "./livePreview";
import { footnotePreviewAt } from "./footnotes";

beforeAll(async () => {
  await loadTables();
});
import { EmbedWidget, type EmbedSize, followClicks, openSource, renderInline } from "./widgets";
import { obsidian } from "./syntax";
import { holdPreviewKey, letGoPreviewKey, parsed } from "./testing";

// jsdom gives MathML elements no `style`, which Temml writes to.
vi.mock("../math/render", () => ({ renderMath: () => {} }));
// Mermaid can't parse an arrow to nothing.
vi.mock("../diagram/render", () => ({ renderDiagram: () => {}, diagramSize: () => null, diagramFails: (source: string) => /-->\s*$/.test(source), diagramError: (source: string) => (/-->\s*$/.test(source) ? "Line 2: ends too early" : null) }));

function stateFor(doc: string, cursorLine: number, extensions: Extension[] = []) {
  const s0 = parsed(
    EditorState.create({
      doc,
      extensions: [markdown({ extensions: [GFM, obsidian] }), ...extensions],
    }),
  );
  const line = s0.doc.line(cursorLine);
  return s0.update({ selection: EditorSelection.cursor(line.from) }).state;
}

/** Human-readable list of decorations: `hide [[`, `widget math x^2`, `line cm-h1`… */
function describe_(state: EditorState, set: DecorationSet) {
  const out: string[] = [];
  set.between(0, state.doc.length, (from, to, deco) => {
    const spec = deco.spec as {
      class?: string;
      widget?: { describe?: () => string };
      attributes?: Record<string, string>;
    };
    const text = JSON.stringify(state.sliceDoc(from, to));
    if (spec.widget) out.push(`widget ${spec.widget.describe?.() ?? "?"}`);
    else if (deco.spec.class && from === to) out.push(`line ${spec.class}`);
    else if (spec.class) out.push(`mark ${spec.class} ${text}`);
    else out.push(`hide ${text}`);
  });
  return out;
}

const preview = (doc: string, cursorLine = 1, hooks?: PreviewHooks) => {
  const state = stateFor(doc, cursorLine, hooks ? [previewHooks.of(hooks)] : []);
  return describe_(state, buildPreview(state, [{ from: 0, to: state.doc.length }]));
};

describe("live preview", () => {
  test("shared cell magics only mark the header", () => {
    const marks = (doc: string) => preview(doc).filter((d) => d.includes("cm-magic"));
    expect(marks("```rust\n// example\n%%error\npanic!();\n```")).toEqual(['mark cm-magic "%%error"']);
    expect(marks("```js\n%%writefile helpers.js\n%%error\n```")).toEqual(['mark cm-magic "%%writefile"']);
    expect(marks("```rust\n%%package p\n-- lib.rs --\nfn a() {}\n```")).toEqual(['mark cm-magic "%%package"', 'mark cm-magic "-- lib.rs --"']);
  });

  test("heading syntax hides outside the heading line and reveals when editing inside it", () => {
    const doc = "cursor here\n## Heading\n**bold** and `code` and ==hi==";
    expect(preview(doc)).toEqual([
      "line cm-h2",
      'hide "## "',
      'hide "**"',
      'hide "**"',
      'hide "`"',
      'mark cm-inline-code "code"',
      'hide "`"',
      'hide "=="',
      'mark cm-highlight "hi"',
      'hide "=="',
    ]);
    expect(preview(doc, 2)).toContain('hide "**"'); // other lines still preview
    expect(preview(doc, 2)).not.toContain('hide "## "'); // caret on the hashes
    const inside = stateFor(doc, 2).update({ selection: { anchor: doc.indexOf("ding") } }).state;
    expect(describe_(inside, buildPreview(inside, [{ from: 0, to: doc.length }]))).not.toContain('hide "## "');
  });

  test("emphasis reveals its markers when the cursor touches or enters it", () => {
    const doc = "see **two words** and *one* here";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const shown = (anchor: number) => {
        view.dispatch({ selection: { anchor }, userEvent: "select" });
        return view.contentDOM.textContent;
      };
      expect(shown(1)).toBe("see two words and one here");
      for (const away of [doc.indexOf("**") - 1, doc.indexOf("and"), doc.indexOf("*one") - 1, doc.indexOf("here")]) {
        expect(shown(away)).toBe("see two words and one here");
      }
      for (const pos of [doc.indexOf("**"), doc.indexOf("two"), doc.indexOf("words"), doc.indexOf(" and")]) {
        expect(shown(pos)).toBe("see **two words** and one here");
      }
      for (const pos of [doc.indexOf("*one"), doc.indexOf("one"), doc.indexOf("one") + 1, doc.indexOf(" here")]) {
        expect(shown(pos)).toBe("see two words and *one* here");
      }
      expect(shown(doc.length)).toBe("see two words and one here");
    } finally {
      view.destroy();
    }
  });

  test("a link shows its Markdown when the cursor touches or enters it", () => {
    const doc = "see [site](https://e.com) and [[Note|alias]] <https://f.com> end";
    const base = stateFor(doc, 1);
    const hidden = (pos: number) => {
      const state = base.update({ selection: EditorSelection.cursor(pos), userEvent: "select" }).state;
      return describe_(state, buildPreview(state, [{ from: 0, to: state.doc.length }])).filter((d) => d.startsWith("hide"));
    };
    const all = ['hide "["', 'hide "](https://e.com)"', 'hide "[["', 'hide "Note|"', 'hide "]]"', 'hide "<"', 'hide ">"'];
    expect(hidden(doc.length)).toEqual(all);
    expect(hidden(0)).toEqual(all);
    for (const pos of [doc.indexOf("[site") - 1, doc.indexOf("and")]) expect(hidden(pos)).toEqual(all);
    for (const pos of [doc.indexOf("[site"), doc.indexOf("e.com"), doc.indexOf(" and")]) expect(hidden(pos)).toEqual(all.slice(2));
    expect(hidden(doc.indexOf("alias"))).toEqual([...all.slice(0, 2), ...all.slice(5)]);
    expect(hidden(doc.indexOf("f.com"))).toEqual(all.slice(0, 5));
  });

  test("moving within a paragraph reveals any touched inline span", () => {
    const doc = "start `code` ==hi== ~~gone~~ [WFD<sup>+</sup>23] end\n\n# Bibliography\n[WFD+23] Paper";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const shown = (anchor: number) => {
        view.dispatch({ selection: { anchor }, userEvent: "select" });
        return view.contentDOM.querySelector(".cm-line")?.textContent;
      };
      const rendered = "start code hi gone [WFD+23] end";
      for (const [source, text] of [["`code`", "code"], ["==hi==", "hi"], ["~~gone~~", "gone"], ["<sup>+</sup>", "+"]]) {
        const start = doc.indexOf(source);
        expect(shown(start)).toBe(rendered.replace(text, source));
        expect(shown(start + 2)).toBe(rendered.replace(text, source));
        expect(shown(start + source.length)).toBe(rendered.replace(text, source));
      }
      expect(shown(doc.indexOf("WFD"))).toBe(rendered);
    } finally {
      view.destroy();
    }
  });

  test("typing prose moves nearby links and still reveals and creates markup", () => {
    const view = new EditorView({ state: stateFor("Hello\n\n[[Note|shown]]", 1, [rendering]), parent: document.body });
    try {
      view.dispatch({ selection: { anchor: 5 } });
      const type = (text: string) => {
        for (const insert of text) {
          const from = view.state.selection.main.head;
          view.dispatch({ changes: { from, insert }, selection: { anchor: from + 1 }, userEvent: "input.type" });
        }
      };
      type(" world");
      expect(view.contentDOM.querySelector(".cm-wikilink")?.textContent).toBe("shown");
      view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 2 } });
      expect(view.contentDOM.textContent).toContain("[[Note|shown]]");
      view.dispatch({ selection: { anchor: view.state.doc.line(1).to } });
      type(" [[Next]]");
      view.dispatch({ selection: { anchor: 1 } });
      expect([...view.contentDOM.querySelectorAll(".cm-wikilink")].map((el) => el.textContent)).toEqual(["Next", "shown"]);
    } finally {
      view.destroy();
    }
  });

  test("footnotes: references raised as numbers, definitions led by theirs", () => {
    const doc = "x\nSee[^b] and[^a] and[^gone].\n\n[^a]: First.\n[^b]: Second.";
    expect(preview(doc)).toEqual([
      "widget footnote 1",
      "widget footnote 2",
      "widget footnote 3 missing",
      "widget footnote number 2",
      "widget footnote number 1",
    ]);
    // With the cursor inside a reference, it shows as written; elsewhere on
    // its line the others stay drawn. A definition's marker, likewise.
    const at = (doc: string, pos: number) => {
      const s0 = stateFor(doc, 1);
      const state = s0.update({ selection: EditorSelection.cursor(pos) }).state;
      return describe_(state, buildPreview(state, [{ from: 0, to: state.doc.length }]));
    };
    expect(at(doc, doc.indexOf("[^a]") - 1)).toContain("widget footnote 2");
    expect(at(doc, doc.indexOf("[^a]"))).toEqual(["widget footnote 1", "widget footnote 3 missing", "widget footnote number 2", "widget footnote number 1"]);
    expect(at(doc, doc.indexOf("[^a]") + 1)).toEqual(["widget footnote 1", "widget footnote 3 missing", "widget footnote number 2", "widget footnote number 1"]);
    expect(at(doc, doc.indexOf("[^a]:"))).not.toContain("widget footnote number 2");
    expect(at(doc, doc.indexOf("First."))).toContain("widget footnote number 2");
  });

  test("embeds, inline math and tasks become widgets", () => {
    expect(preview("x\n![[pic.png]] $x^2$\n- [ ] todo\n- [x] done").filter((d) => !d.startsWith("line"))).toEqual([
      "widget embed pic.png",
      "widget math x^2",
      "widget list task",
      "widget checkbox off",
      "widget list task",
      "widget checkbox on",
      'mark task-struck "done"',
    ]);
  });

  test("Markdown images render: a web URL as it is, a vault file found by path", () => {
    const widgets = (doc: string) => preview(`x\n${doc}`).filter((d) => d.startsWith("widget"));
    expect(widgets("![Diagram](https://e.com/a.png)")).toEqual(["widget image https://e.com/a.png"]);
    expect(widgets("![Shot](img/shot.png)")).toEqual(["widget image img/shot.png"]);
    // A linked image (`[![alt](img)](page)`, as GitHub READMEs write) shows its picture.
    expect(widgets("[![GPU](https://e.com/gpu.png)](https://e.com/page)")).toEqual(["widget image https://e.com/gpu.png"]);
    expect(widgets("[![](img/a_%28b%29.png)](https://e.com/page)")).toEqual(["widget image img/a_%28b%29.png"]);
    // Putting the cursor on its line keeps the picture drawn; only its <> button (`openSource`) shows raw Markdown.
    expect(preview("x\n![Shot](img/shot.png)", 2)).toEqual(["widget image img/shot.png"]);
    const s0 = parsed(EditorState.create({ doc: "x\n![Shot](img/shot.png)\n", extensions: [markdown({ extensions: [GFM, obsidian] }), rendering] }));
    const onLine = s0.update({ selection: EditorSelection.cursor(s0.doc.line(2).from) }).state;
    expect(describe_(onLine, buildPreview(onLine, [{ from: 0, to: onLine.doc.length }]))).toEqual(["widget image img/shot.png"]);
    // Backspacing from the line after or pressing Enter before it keeps the image drawn.
    const backspaced = s0.update({ changes: { from: s0.doc.line(2).to, to: s0.doc.line(3).from }, selection: EditorSelection.cursor(s0.doc.line(2).to) }).state;
    expect(describe_(backspaced, buildPreview(backspaced, [{ from: 0, to: backspaced.doc.length }]))).toEqual(["widget image img/shot.png"]);
    const entered = onLine.update({ changes: { from: onLine.doc.line(2).from, insert: "\n" }, selection: EditorSelection.cursor(onLine.doc.line(2).from + 1) }).state;
    expect(describe_(entered, buildPreview(entered, [{ from: 0, to: entered.doc.length }]))).toEqual(["widget image img/shot.png"]);
    const opened = onLine.update({ selection: EditorSelection.cursor(onLine.doc.line(2).to), effects: openSource.of(null) }).state;
    expect(describe_(opened, buildPreview(opened, [{ from: 0, to: opened.doc.length }]))).toEqual(['mark cm-embed-src "![Shot](img/shot.png)"']);
    const left = opened.update({ selection: EditorSelection.cursor(0) }).state;
    expect(describe_(left, buildPreview(left, [{ from: 0, to: left.doc.length }]))).toEqual(["widget image img/shot.png"]);
    // Reference-style images, links to files that aren't pictures, and other
    // URL schemes stay as written.
    expect(preview("x\n![Shot][ref] and ![Note](Note.md)")).toEqual([]);
    expect(preview("x\n![Data](data:image/png;base64,AAAA) ![File](file:///tmp/a.png)")).toEqual([]);
  });

  test("done and cancelled tasks fade, struck through; in-progress and cancelled get their own boxes", () => {
    expect(preview("x\n- [x] done\n- [/] doing\n- [-] dropped\n- [ ] open").filter((d) => !d.startsWith("line") && d !== "widget list task")).toEqual([
      "widget checkbox on",
      'mark task-struck "done"',
      "widget checkbox partial",
      "widget checkbox cancelled",
      'mark task-struck "dropped"',
      "widget checkbox off",
    ]);
  });

  test("an embed's |width or |widthxheight sizes it; any other alias doesn't", () => {
    const widgets = (doc: string) => preview(`x\n${doc}`).filter((d) => d.startsWith("widget"));
    expect(widgets("![[pic.png|100]]")).toEqual(["widget embed pic.png 100"]);
    expect(widgets("![[pic.png| 300 x 200 ]]")).toEqual(["widget embed pic.png 300x200"]);
    expect(widgets("![[pic.png|a caption]]")).toEqual(["widget embed pic.png"]);
    expect(widgets("![Plot|560](pic.png)")).toEqual(["widget image pic.png 560"]);
    expect(widgets("![560](pic.png)")).toEqual(["widget image pic.png 560"]);
  });

  test("a sized image gets that width (and height), not the default cap", () => {
    const hooks: PreviewHooks = { embedUrl: async () => null };
    const img = (size: EmbedSize | null) => new EmbedWidget("pic.png", hooks, { size }).render() as HTMLImageElement;
    const sized = (s: CSSStyleDeclaration) => ({ width: s.width, maxHeight: s.maxHeight, height: s.height, objectFit: s.objectFit });
    expect(sized(img({ width: 100 }).style)).toEqual({ width: "100px", maxHeight: "none", height: "", objectFit: "" });
    expect(sized(img({ width: 100, height: 50 }).style)).toEqual({ width: "100px", maxHeight: "none", height: "50px", objectFit: "contain" });
    expect(sized(img(null).style)).toEqual({ width: "", maxHeight: "", height: "", objectFit: "" });
  });

  test("an image whose URL is known already shows at once; one that isn't once resolved", async () => {
    const hooks: PreviewHooks = {
      embedUrl: async () => "asset://later.png",
      knownEmbedUrl: (t) => (t === "known.png" ? "asset://known.png" : undefined),
    };
    expect((new EmbedWidget("known.png", hooks).render() as HTMLImageElement).getAttribute("src")).toBe("asset://known.png");
    const later = new EmbedWidget("later.png", hooks).render() as HTMLImageElement;
    expect(later.getAttribute("src")).toBeNull();
    await Promise.resolve();
    expect(later.getAttribute("src")).toBe("asset://later.png");
  });

  test("a note embed opens its note (at the heading) only on ⌘-click in a new tab; a missing one shows so", () => {
    const followed: [unknown, boolean][] = [];
    const hooks: PreviewHooks = {
      embedUrl: async () => null,
      follow: (link, newTab) => followed.push([link, newTab]),
      resolves: (t) => t !== "Gone",
    };
    const view = new EditorView({ state: EditorState.create({ doc: "x" }) });
    const note = new EmbedWidget("Target note#Second section", hooks).toDOM(view);
    note.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(followed).toEqual([]);
    note.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        metaKey: true,
      }),
    );
    expect(followed).toEqual([
      [{ kind: "embed", target: "Target note#Second section" }, true],
    ]);
    expect(note.classList.contains("cm-unresolved")).toBe(false);
    expect(new EmbedWidget("Gone", hooks).toDOM(view).classList.contains("cm-unresolved")).toBe(true);
    // In a table it is a link that table clicks follow.
    expect(new EmbedWidget("Target note", hooks).render().dataset.embed).toBe("Target note");
  });

  test("a Markdown image loads a web URL as it is, or a vault file's URL, with its alt text", async () => {
    const hooks: PreviewHooks = {
      embedUrl: async () => "asset://shot.png",
      knownEmbedUrl: (t) => (t === "known.png" ? "asset://known.png" : undefined),
    };
    const web = new EmbedWidget("https://e.com/a.png", hooks, { markdown: true, alt: "Diagram" }).render() as HTMLImageElement;
    expect(web.getAttribute("src")).toBe("https://e.com/a.png");
    expect(web.alt).toBe("Diagram");
    expect(web.getAttribute("referrerpolicy")).toBe("no-referrer");
    const local = new EmbedWidget("img/shot.png", hooks, { markdown: true }).render() as HTMLImageElement;
    expect(local.alt).toBe("img/shot.png"); // no alt text: its target reads as one
    expect(local.getAttribute("src")).toBeNull();
    await Promise.resolve();
    expect(local.getAttribute("src")).toBe("asset://shot.png");
    // A file that isn't there shows as missing, as an embed's does.
    const holder = document.createElement("div");
    holder.append(new EmbedWidget("img/gone.png", { embedUrl: async () => null }, { markdown: true, alt: "Gone" }).render());
    await Promise.resolve();
    expect(holder.querySelector(".cm-embed-missing")?.textContent).toBe("Missing: img/gone.png");
  });

  test("$$math$$ inside a line of text renders as display math", () => {
    expect(preview("x\nBayes: $$ a+b $$ done").filter((d) => d.startsWith("widget"))).toEqual(["widget math-block  a+b "]);
  });

  test("numbers stay as typed and a dash is drawn as a dot, but where the cursor touches it", () => {
    const doc = "x\n- one\n  - two\n1. first\n    2. under";
    const drawn = (pos: number) => {
      const state = stateFor(doc, 1).update({ selection: EditorSelection.cursor(pos) }).state;
      return describe_(state, buildPreview(state, [{ from: 0, to: doc.length }])).filter((d) => !d.startsWith("line"));
    };
    const [dot, dash] = ['mark cm-list-typed cm-list-dot "-"', 'mark cm-list-typed "-"'];
    const numbers = ['mark cm-list-typed "1."', 'mark cm-list-typed "2."'];
    expect(drawn(0)).toEqual([dot, dot, ...numbers]);
    expect(drawn(6)).toEqual([dot, dot, ...numbers]); // in "one"
    for (const at of [2, 3]) expect(drawn(at)).toEqual([dash, dot, ...numbers]);
  });

  test("nested list lines carry a guide under each marker they are in", () => {
    const guides = (doc: string, extensions: Extension[] = []) => {
      const state = stateFor(doc, 1, extensions);
      const out: Record<number, number> = {};
      buildPreview(state, [{ from: 0, to: doc.length }]).between(0, doc.length, (from, _to, deco) => {
        const spec = deco.spec as { class?: string; attributes?: { style: string } };
        if (spec.class === "cm-list-guides") out[state.doc.lineAt(from).number] = spec.attributes!.style.match(/linear-gradient/g)!.length;
      });
      return out;
    };
    // The blank line keeps the line unbroken; the top level has none.
    const doc = "- one\n  - two\n    - three\n\n    - four\n- five";
    expect(guides(doc)).toEqual({ 2: 1, 3: 2, 4: 2, 5: 2 });
    expect(guides(doc, [reading.of(true)])).toEqual({ 2: 1, 3: 2, 4: 2, 5: 2 });
    // Indented under text, a list has one at the text's edge.
    const under = "Two are:\n    - one\n    - two\n      - three";
    expect(guides(under)).toEqual({ 2: 1, 3: 1, 4: 2 });
    expect(guides(under, [reading.of(true)])).toEqual({ 2: 1, 3: 1, 4: 2 });
    expect(guides("Two are:\n- one")).toEqual({});
    // Never through text: a wrapped line back at the margin, a code block.
    expect(guides("- one\n  - two\nlazy")).toEqual({ 2: 1 });
    expect(guides("- one\n  - two\n    ```\n    x\n    ```")).toEqual({ 2: 1 });
  });

  test("a task's box stays drawn with the cursor in it", () => {
    const doc = "x\n\n  - two\n- [ ] task";
    const at = (pos: number) => {
      const state = stateFor(doc, 1).update({
        selection: EditorSelection.cursor(pos),
      }).state;
      return describe_(state, buildPreview(state, [{ from: 0, to: state.doc.length }]));
    };
    expect(at(19)).toEqual(expect.arrayContaining(["widget list task", "widget checkbox off"]));
    expect(at(17)).toContain("widget checkbox off"); // start of "task"
    expect(at(13)).toEqual(expect.arrayContaining(["widget list task", "widget checkbox off"])); // in the "[ ]"
  });

  test("#tags stay plain text; comments and markdown links", () => {
    expect(preview("x\n#idea %%note%% [site](https://e.com)")).toEqual([
      'mark cm-comment "%%note%%"',
      'hide "["',
      'mark cm-link "site"',
      'hide "](https://e.com)"',
    ]);
  });

  test("inline formatting renders inside markdown links", () => {
    const doc = "x\n[`matches!`](https://e.com) [**bold**](https://e.com)";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const links = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-link[data-href='https://e.com']")];
      expect(links).toHaveLength(2);
      expect(links[0].textContent).toBe("matches!");
      expect(links[0].querySelector(".cm-inline-code")?.textContent).toBe("matches!");
      expect(links[1].textContent).toBe("bold");
      expect(links[0].outerHTML).toContain("cm-inline-code");
      expect(view.contentDOM.textContent).toBe("xmatches! bold");

      // Cursor inside the inline code reveals the link syntax and backticks.
      view.dispatch({ selection: { anchor: doc.indexOf("matches") }, userEvent: "select" });
      expect(view.contentDOM.querySelector(".cm-inline-code")?.textContent).toBe("`matches!`");
      expect(view.contentDOM.textContent).toContain("[`matches!`](https://e.com)");

      // Cursor in the URL reveals the link syntax while keeping inline code rendered.
      view.dispatch({ selection: { anchor: doc.indexOf("e.com") }, userEvent: "select" });
      expect(view.contentDOM.querySelector(".cm-inline-code")?.textContent).toBe("matches!");
      expect(view.contentDOM.textContent).toContain("[matches!](https://e.com)");
    } finally {
      view.destroy();
    }
  });

  test("an HTML comment is muted, as %%comments%% are", () => {
    expect(preview("x\n<!-- next-actions:start -->\nText.")).toContain('mark cm-comment "<!-- next-actions:start -->"');
  });

  test("a note just opened shows its caret's line rendered until it's typed or moved in; a jump puts it back", () => {
    const doc = "# Tracker\n\nBody\n\n## Second";
    const view = new EditorView({
      state: parsed(EditorState.create({ doc, selection: { anchor: pastHeadingMark("# Tracker", 0) }, extensions: [markdown({ extensions: [GFM, obsidian] }), rendering] })),
    });
    // The caret starts in the title's text, past its hidden `# `.
    expect(view.state.selection.main.head).toBe(2);
    expect(activeLines(view.state).size).toBe(0);
    view.dispatch({ changes: { from: 2, insert: "My " }, selection: { anchor: 5 }, userEvent: "input.type" });
    expect([...activeLines(view.state)]).toEqual([1]);
    expect(view.state.doc.line(1).text).toBe("# My Tracker");
    // An outline jump: the heading jumped to shows rendered again.
    const second = view.state.doc.line(5);
    view.dispatch({ selection: { anchor: pastHeadingMark(second.text, second.from) }, effects: settle.of(null) });
    expect(view.state.selection.main.head).toBe(second.from + 3);
    expect(activeLines(view.state).size).toBe(0);
    // Text changed elsewhere (on disk) doesn't count as touching it.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nmore" } });
    expect(activeLines(view.state).size).toBe(0);
    view.dispatch({ selection: { anchor: 0 }, userEvent: "select" });
    expect([...activeLines(view.state)]).toEqual([1]);
    view.destroy();
  });

  test("only a heading's own marks are stepped past", () => {
    expect(pastHeadingMark("## Two", 10)).toBe(13);
    expect(pastHeadingMark("#tag", 10)).toBe(10);
    expect(pastHeadingMark("Plain", 10)).toBe(10);
    expect(pastHeadingMark("###### Six", 10)).toBe(17);
  });

  test("typing above tasks keeps their checkboxes; a click still toggles its own task", () => {
    const view = new EditorView({
      state: stateFor("intro\n- [ ] a\n- [x] b\n- [ ] c", 1, [rendering]),
      parent: document.body,
    });
    const boxes = () => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-task")];
    const before = boxes();
    expect(before).toHaveLength(3);
    for (const ch of "abc")
      view.dispatch({
        changes: { from: 0, insert: ch },
        userEvent: "input.type",
      });
    expect(boxes()).toEqual(before); // the same elements, not redrawn
    boxes()[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("cbaintro\n- [ ] a\n- [x] b\n- [x] c");
    boxes()[1].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("cbaintro\n- [ ] a\n- [ ] b\n- [x] c");
    view.destroy();
  });

  test("a task's box is a themed checkbox; clicking in-progress or cancelled ticks it", () => {
    const view = new EditorView({
      state: stateFor("intro\n- [/] a\n- [-] b\n- [x] c", 1, [rendering]),
      parent: document.body,
    });
    const boxes = () => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-task")];
    expect(boxes().map((b) => [b.getAttribute("role"), b.getAttribute("aria-checked")])).toEqual([
      ["checkbox", "mixed"],
      ["checkbox", "false"],
      ["checkbox", "true"],
    ]);
    expect(boxes().every((b) => b.classList.contains("task-box") && b.querySelector("svg"))).toBe(true);
    boxes()[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    boxes()[1].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("intro\n- [x] a\n- [x] b\n- [x] c");
    // The same boxes take the new state; only those just ticked draw the tick in.
    expect(boxes().map((b) => b.classList.contains("ticked"))).toEqual([true, true, false]);
    view.destroy();
  });

  test("the caret on an empty task sits past its box's gap, where its text will start", () => {
    const view = new EditorView({ state: stateFor("intro\n- [ ] ", 1, [rendering]), parent: document.body });
    const box = view.contentDOM.querySelector<HTMLElement>(".cm-task")!;
    // jsdom has no layout: a box 10px to 20px across, with a 5px gap after it.
    box.style.marginRight = "5px";
    box.getBoundingClientRect = () => ({ left: 10, right: 20, top: 0, bottom: 16, x: 10, y: 0, width: 10, height: 16, toJSON() {} });
    const end = view.state.doc.length;
    expect(view.coordsAtPos(end, -1)).toMatchObject({ left: 25, right: 25 });
    view.destroy();
  });

  test("brackets with no link address or definition stay plain text", () => {
    expect(preview("x\n⌘[ and ⌘] back")).toEqual(['mark cm-bare-link "[ and ⌘]"']);
    expect(preview("x\n[a] and [b][c]\n\n[a]: https://e.com")).toEqual([
      'hide "["',
      'mark cm-link "a"',
      'hide "]"',
      'hide "["',
      'mark cm-link "b"',
      'hide "][c]"',
    ]);
  });

  test("bracket links follow definitions as they're typed and deleted", () => {
    let state = stateFor("x\n[a] [b] [c]\n\n[a]: https://e.com\nb: no\n> [c]:", 1, [rendering]);
    let seed = 11;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    const chars = ["[", "]", ":", "\n", "b", " ", ">"];
    for (let i = 0; i < 400; i++) {
      const pos = random(state.doc.length + 1);
      const del = random(3) === 0 && pos < state.doc.length;
      // Parsed to the end, as the app's parser finishes it: else a loaded
      // machine leaves the edited tree short of the fresh one's.
      state = parsed(state.update({
        changes: {
          from: pos,
          to: del ? pos + 1 : pos,
          insert: del ? "" : chars[random(chars.length)],
        },
      }).state);
      const fresh = stateFor(state.doc.toString(), 1);
      const all = [{ from: 0, to: state.doc.length }];
      expect(describe_(state, buildPreview(state, all)), `edit ${i}`).toEqual(describe_(fresh, buildPreview(fresh, all)));
    }
  });

  test("a callout's > marks are unseen and its [!type] becomes its icon; lines carry its colour, first and last", () => {
    expect(preview("x\n> [!warning] Careful\n> body")).toEqual([
      "line cm-callout cm-callout-orange cm-callout-title",
      "line cm-quote-marked",
      'mark cm-quote-mark "> "',
      "widget callout icon",
      "line cm-callout cm-callout-orange cm-callout-last",
      "line cm-quote-marked",
      'mark cm-quote-mark "> "',
      'mark cm-bare-link "[!warning]"', // shown raw, it reads as text, not a link
    ]);
    // No title of its own: the type's name stands in, after the icon.
    expect(preview("x\n> [!note]\n> body").slice(0, 4)).toEqual(["line cm-callout cm-callout-blue cm-callout-title", "line cm-quote-marked", 'mark cm-quote-mark "> "', 'widget callout Note']);
    // A title alone closes the box itself.
    expect(preview("x\n> [!danger] Stop")[0]).toBe("line cm-callout cm-callout-red cm-callout-title cm-callout-last");
    // The cursor in the marks shows them raw; in the text, it doesn't.
    const raw = preview("x\n> [!note]\n> body", 2);
    expect(raw).toContain("widget callout Note");
    expect(raw.filter((d) => d === 'mark cm-quote-mark "> "')).toHaveLength(1); // only the next line's
  });

  test("a nested callout keeps its outer hue and renders its own inner hue and icon", () => {
    const nested = preview("x\n> [!theorem] Main\n> Statement.\n>\n> > [!proof]\n> > Step.");
    expect(nested).toEqual(expect.arrayContaining([
      "line cm-callout cm-callout-purple cm-callout-title",
      "line cm-callout-nested cm-callout-inner-grey cm-callout-nested-title",
      "widget callout Proof",
      "line cm-callout cm-callout-purple cm-callout-last",
      "line cm-callout-nested cm-callout-inner-grey cm-callout-nested-last",
    ]));
  });

  test("a quote's > marks are unseen; its first line carries the quote mark, a — line is its source", () => {
    expect(preview("x\n> A quote\n> two\n> — Someone")).toEqual([
      "line quote quote-first",
      "line cm-quote-marked",
      'mark cm-quote-mark "> "',
      "line quote",
      "line cm-quote-marked",
      'mark cm-quote-mark "> "',
      "line quote quote-cite",
      "line cm-quote-marked",
      'mark cm-quote-mark "> "',
      'mark quote-cite-text "— Someone"',
    ]);
    expect(preview("x\n> Said.\n> -- Someone").at(-1)).toBe('mark quote-cite-text "-- Someone"');
    // On the cursor's line the `>` shows, in place of the quote mark.
    expect(preview("x\n> A quote\n> two", 2)).toEqual([
      "line quote quote-first", "line cm-quote-marked quote-raw", 'mark cm-quote-mark cm-quote-mark-on "> "',
      "line quote", "line cm-quote-marked", 'mark cm-quote-mark "> "',
    ]);
  });

  test("a quote's > keeps its place, seen only with the cursor on its line", () => {
    const view = new EditorView({ state: stateFor("x\n> A quote\n> two", 1, [rendering]), parent: document.body });
    try {
      const line = () => view.contentDOM.querySelector(".cm-line:nth-child(2)")!;
      const shown = () => line().querySelector(".cm-quote-mark-on") !== null;
      expect([line().textContent, shown()]).toEqual(["> A quote", false]);
      for (const at of [0, 1, 2, 5]) {
        view.dispatch({ selection: { anchor: view.state.doc.line(2).from + at }, userEvent: "select" });
        expect([line().textContent, shown()]).toEqual(["> A quote", true]);
      }
      view.dispatch({ selection: { anchor: view.state.doc.length }, userEvent: "select" });
      expect([line().textContent, shown()]).toEqual(["> A quote", false]);
    } finally {
      view.destroy();
    }
  });

  test("inline math stays rendered on the cursor's line; touching or entering it shows its source", () => {
    const doc = "x\nInline $a$ and $b$ end";
    const at = (pos: number) => {
      const state = stateFor(doc, 1).update({
        selection: EditorSelection.cursor(pos),
      }).state;
      return describe_(state, buildPreview(state, [{ from: 0, to: state.doc.length }])).filter((d) => d.startsWith("widget math"));
    };
    expect(at(2)).toEqual(["widget math a", "widget math b"]); // the line's start
    expect(at(9)).toEqual(["widget math b"]); // touching opening $ of $a$
    expect(at(12)).toEqual(["widget math b"]); // touching closing $ of $a$
    expect(at(13)).toEqual(["widget math a", "widget math b"]); // past $a$
    expect(at(18)).toEqual(["widget math a"]); // inside $b$
  });

  test("clicking a formula edits it and leaving it on the same line closes it", () => {
    const doc = "before $a$ after";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const formula = () => view.contentDOM.querySelector(".cm-math");
      formula()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      expect(view.state.selection.main.head).toBe(doc.indexOf("$") + 1);
      expect(formula()).toBeNull();
      view.dispatch({ changes: { from: 8, insert: "b" }, selection: { anchor: 9 }, userEvent: "input.type" });
      view.dispatch({ selection: { anchor: 11 } }); // still touching closing $ of $ba$
      expect(formula()).toBeNull();
      view.dispatch({ selection: { anchor: 12 } }); // past $ba$
      expect(formula()).not.toBeNull();
    } finally {
      view.destroy();
    }
  });

  test("block math renders as a block widget off the cursor", () => {
    const state = stateFor("x\n$$\na+b\n$$\ny", 1);
    expect(describe_(state, blockDecorations(state))).toEqual(["widget math-block a+b"]);
    const editing = stateFor("x\n$$\na+b\n$$\ny", 3);
    expect(describe_(editing, blockDecorations(editing))).toEqual([]);

    const algo = "x\n> [!algorithm]\n> Repeat {\n>\n> $$a+b$$\n>\n> }\n";
    const view = new EditorView({ state: stateFor(algo, 1, [rendering]), parent: document.body });
    try {
      const math = view.contentDOM.querySelector(".cm-math-block");
      expect(math?.classList.contains("cm-callout")).toBe(true);
      expect(math?.classList.contains("cm-callout-last")).toBe(false);
    } finally {
      view.destroy();
    }
  });

  test("a callout ending in a formula has no empty line over it, and its <> button edits the TeX", () => {
    for (const source of ["$$a+b$$", "$$\n> a+b\n> $$"]) {
      const doc = `x\n> [!note] Title\n> Text\n> ${source}\n\ny`;
      const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
      try {
        const math = view.contentDOM.querySelector(".cm-math-block")!;
        expect(math.classList.contains("cm-callout-last")).toBe(true);
        expect(math.previousElementSibling?.textContent).toContain("Text");
        expect(view.contentDOM.querySelectorAll(".cm-callout-last")).toHaveLength(1);
        math.querySelector("button")!.click();
        expect(view.state.selection.main.head).toBe(doc.indexOf("$$") + (source.includes("\n") ? 3 : 2));
        expect(view.contentDOM.querySelector(".cm-math-block")).toBeNull();
      } finally {
        view.destroy();
      }
    }
  });

  test("a closed ```mermaid block renders as a diagram off the cursor; other blocks, and one Mermaid can't parse, stay code", () => {
    const doc = "x\n```Mermaid\nflowchart LR\nA-->B\n```\ny";
    const away = stateFor(doc, 1);
    expect(describe_(away, blockDecorations(away))).toEqual(["widget diagram flowchart LR\nA-->B"]);
    for (const line of [2, 3, 5]) {
      const editing = stateFor(doc, line);
      expect(describe_(editing, blockDecorations(editing)), `line ${line}`).toEqual([]);
    }
    for (const other of ["x\n```mermaid\nflowchart LR\n\ny", "x\n```python\nprint(1)\n```\ny"]) {
      const state = stateFor(other, 1);
      expect(describe_(state, blockDecorations(state)), other).toEqual([]);
    }
    // (cells.ts marks it Error.)
    const broken = stateFor("x\n```mermaid\nflowchart LR\nA-->\n```\ny", 1);
    expect(describe_(broken, blockDecorations(broken))).toEqual([]);
  });

  test("a closed ```manim block in a note renders as its scenes off the cursor; in a notebook, or once it fails, it stays code", async () => {
    const doc = "x\n```manim\nclass A(Scene):\n    pass\n```\ny";
    const hooks = (note: string, render = async () => [{ src: "asset://a.mp4", mime: "video/mp4" }]): PreviewHooks => ({
      embedUrl: async () => null,
      notePath: () => note,
      renderScene: render,
    });
    const blocks = (state: EditorState) => describe_(state, blockDecorations(state));
    const away = stateFor(doc, 1, [previewHooks.of(hooks("a.md"))]);
    expect(blocks(away)).toEqual(["widget scene class A(Scene):\n    pass"]);
    expect(blocks(stateFor(doc, 3, [previewHooks.of(hooks("a.md"))]))).toEqual([]);
    expect(blocks(stateFor(doc, 1, [previewHooks.of(hooks("a.notebook"))]))).toEqual([]);
    // Without a backend to render it (a reply's preview), it is code.
    expect(blocks(stateFor(doc, 1))).toEqual([]);
    // Drawing it renders it; it fails, so the rebuilt preview shows its code.
    const failing = hooks("b.md", () => Promise.reject(new Error("NameError")));
    const view = new EditorView({ state: stateFor(doc, 1, [previewHooks.of(failing), rendering]), parent: document.body });
    await vi.waitFor(() => expect(blocks(view.state)).toEqual([]));
    view.destroy();
  });

  test("a note's ```python block that imports manim renders as its scenes; plain Python, or a notebook's, stays code", () => {
    const hooks = (note: string): PreviewHooks => ({
      embedUrl: async () => null,
      notePath: () => note,
      renderScene: async () => [{ src: "asset://a.mp4", mime: "video/mp4" }],
    });
    const blocks = (state: EditorState) => describe_(state, blockDecorations(state));
    const scene = "x\n```python\nfrom manim import *\n\nclass A(Scene):\n    pass\n```\ny";
    expect(blocks(stateFor(scene, 1, [previewHooks.of(hooks("a.md"))]))).toEqual(["widget scene from manim import *\n\nclass A(Scene):\n    pass"]);
    expect(blocks(stateFor(scene, 1, [previewHooks.of(hooks("a.notebook"))]))).toEqual([]);
    const plain = "x\n```python\nimport manimal\nprint(1)\n```\ny";
    expect(blocks(stateFor(plain, 1, [previewHooks.of(hooks("a.md"))]))).toEqual([]);
  });

  test("a manim scene typed or pasted into a note's ```python block draws once the cursor leaves it", async () => {
    const doc = "x\n```python\nprint(1)\n```\ny";
    const hooks: PreviewHooks = { embedUrl: async () => null, notePath: () => "typed.md", renderScene: async () => [{ src: "asset://typed.png", mime: "image/png" }] };
    const view = new EditorView({ state: stateFor(doc, 1, [previewHooks.of(hooks), rendering]), parent: document.body });
    const at = doc.indexOf("print");
    view.dispatch({ selection: EditorSelection.cursor(at) });
    view.dispatch({ changes: { from: at, insert: "from manim import *\nclass A(Scene):\n    pass\n" } });
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-scene img")?.getAttribute("src")).toBe("asset://typed.png"));
    view.destroy();
  });

  test("a block of HTML that is an SVG with a mistake stays its source, marked Error", () => {
    const good = stateFor('x\n\n<svg width="20">\n<rect width="5" height="5"/>\n</svg>\n\ny', 1);
    expect(describe_(good, blockDecorations(good))).toEqual(["widget ?"]); // the HTML, rendered
    const oneline = stateFor('x\n\n<svg viewBox="0 0 20 20"><rect width="5" height="5"></rect></svg>\n\ny', 1);
    expect(describe_(oneline, blockDecorations(oneline))).toEqual(["widget ?"]);
    const bad = stateFor('x\n\n<svg width="20">\n<rect width="5">\n</svg>\n\ny', 1);
    expect(describe_(bad, blockDecorations(bad))).toEqual(["widget error Error"]);
    const badOneline = stateFor('x\n\n<svg width="20"><rect width="5"></svg>\n\ny', 1);
    expect(describe_(badOneline, blockDecorations(badOneline))).toEqual(["widget error Error"]);
  });

  test("inline HTML tags like <sub> and <sup> hide their tags and style their content off the cursor", () => {
    expect(preview("top\n\nlayer ℓ<sub>B</sub> and x<sup>2</sup>\n", 1)).toEqual([
      'hide "<sub>"',
      'mark cm-sub "B"',
      'hide "</sub>"',
      'hide "<sup>"',
      'mark cm-sup "2"',
      'hide "</sup>"',
    ]);
    expect(preview("top\n\nlayer ℓ<sub>B</sub>\n", 3)).toEqual(['hide "<sub>"', 'mark cm-sub "B"', 'hide "</sub>"']);
  });

  test("a closed ```html or ```svg block in a note renders as its HTML off the cursor; in a notebook, or an SVG with a mistake, it stays code", () => {
    const drawn = (state: EditorState) => {
      const out: string[] = [];
      blockDecorations(state).between(0, state.doc.length, (_from, _to, deco) => {
        const html = (deco.spec as { widget?: { html?: string } }).widget?.html;
        if (html !== undefined) out.push(html);
      });
      return out;
    };
    const note = [previewHooks.of({ embedUrl: async () => null, notePath: () => "a.md" })];
    const html = 'x\n```HTML\n<div>\n  <b>hi</b>\n\n    <i>there</i>\n</div>\n```\ny';
    expect(drawn(stateFor(html, 1, note))).toEqual(["<div>\n  <b>hi</b>\n\n    <i>there</i>\n</div>"]);
    expect(drawn(stateFor(html, 4, note))).toEqual([]);
    expect(drawn(stateFor(html, 1, [previewHooks.of({ embedUrl: async () => null, notePath: () => "a.notebook" })]))).toEqual([]);
    const svg = 'x\n```svg\n<svg width="20"><rect width="5" height="5"/></svg>\n```\ny';
    expect(drawn(stateFor(svg, 1, note))).toEqual(['<svg width="20"><rect width="5" height="5"/></svg>']);
    expect(drawn(stateFor('x\n```svg\n<svg width="20"><rect width="5"></svg>\n```\ny', 1, note))).toEqual([]);
    expect(drawn(stateFor("x\n```html\n<b>open", 1, note))).toEqual([]);
  });

  test("a drag keeps the inline preview as drawn, unless it ends in a table", () => {
    const doc = "---\ntitle: T\n---\none **bold**\n\ntwo *it*\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nthree [[x]]";
    const view = new EditorView({ state: stateFor(doc, 4, [rendering]), parent: document.body });
    const inline = () => view.state.facet(EditorView.decorations).filter((d) => typeof d === "function").map((d) => (d as (v: EditorView) => unknown)(view));
    const at = (line: number, ch = 0) => view.state.doc.line(line).from + ch;
    const drag = (head: number) => view.dispatch({ selection: { anchor: at(4, 2), head }, userEvent: "select.pointer" });
    view.dispatch({ selection: { anchor: at(4, 2) }, userEvent: "select.pointer" });
    view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    // Where the button went down (jsdom has no layout to find it from).
    drag(at(4, 2));
    const drawn = inline();
    const same = (sets: unknown[]) => inline().every((set, i) => set === sets[i]);
    drag(at(4, 5));
    drag(at(6, 3));
    drag(at(12, 2));
    expect(same(drawn)).toBe(true);
    drag(at(10, 3)); // ends in the table: its Markdown shows
    expect(same(drawn)).toBe(false);
    const inTable = inline();
    const blockSets = () => view.state.facet(EditorView.decorations).filter((d) => typeof d !== "function");
    const tableBlocks = blockSets();
    drag(at(10, 6)); // moving inside the already-raw table keeps both decoration sets
    expect(same(inTable)).toBe(true);
    expect(blockSets().every((set, i) => set === tableBlocks[i])).toBe(true);
    const again = inline();
    drag(at(2, 3)); // leaving the table restores its preview
    expect(same(again)).toBe(false);
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    view.destroy();
  });

  test("moving the cursor reveals tables, never hides metadata, and reveals block math only from its button; elsewhere the blocks are kept", () => {
    const doc = "---\ntitle: T\n---\nintro\n$$\na+b\n$$\nmiddle\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nend\nlast";
    const view = new EditorView({
      state: stateFor(doc, 4, [rendering]),
      parent: document.body,
    });
    const shown = () => ({
      frontmatter: view.contentDOM.textContent!.includes("title: T"),
      math: !!view.contentDOM.querySelector(".cm-math-block"),
      table: !!view.contentDOM.querySelector(".cm-table-wrap"),
    });
    const blockSets = () => view.state.facet(EditorView.decorations).filter((d) => typeof d !== "function");
    const at = (line: number) => view.dispatch({ selection: { anchor: view.state.doc.line(line).from } });
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    const kept = blockSets();
    at(14);
    at(15);
    expect(blockSets()).toEqual(kept);
    expect(blockSets().every((set, i) => set === kept[i])).toBe(true); // not rebuilt
    at(6); // on the math: it stays drawn, the cursor going on past it
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(4).to);
    at(8);
    // Its <> button shows its TeX until the cursor leaves.
    view.dispatch({ selection: { anchor: view.state.doc.line(6).from }, effects: openSource.of(null) });
    expect(shown()).toEqual({ frontmatter: true, math: false, table: true });
    view.dispatch({ selection: { anchor: view.state.doc.line(6).to } });
    expect(shown().math).toBe(false);
    at(8);
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    at(2); // on the frontmatter
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    at(15);
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    const match = doc.indexOf("2 |");
    view.dispatch({ selection: EditorSelection.range(match, match + 1) }); // a find match in the table
    expect(shown()).toEqual({ frontmatter: true, math: true, table: false });
    at(15);
    expect(shown()).toEqual({ frontmatter: true, math: true, table: true });
    view.destroy();
  });

  test("clicking <> on an HTML block before a math block opens its source", () => {
    const doc = "Intro\n\n<table><tr><td>Foreword</td><td>i</td></tr></table>\n\nMiddle\n\n$$\na + b\n$$\n\nEnd";
    const view = new EditorView({
      state: stateFor(doc, 1, [rendering]),
      parent: document.body,
    });
    try {
      // Touch the note elsewhere first (as happens in normal editing).
      view.dispatch({ selection: { anchor: view.state.doc.line(1).from } });
      expect(view.contentDOM.querySelector(".cm-html")).not.toBeNull();
      const btn = view.contentDOM.querySelector<HTMLButtonElement>(".cm-html .cm-embed-source");
      expect(btn).not.toBeNull();
      btn!.click();
      expect(view.contentDOM.querySelector(".cm-html")).toBeNull();
      expect(view.contentDOM.textContent).toContain("<table>");
      // Leaving the HTML block closes it again.
      view.dispatch({ selection: { anchor: view.state.doc.line(1).from } });
      expect(view.contentDOM.querySelector(".cm-html")).not.toBeNull();
    } finally {
      view.destroy();
    }
  });

  test("links to missing files are marked unresolved (URLs never are)", () => {
    const asked: string[] = [];
    const hooks: PreviewHooks = {
      embedUrl: async () => null,
      resolves: (target, kind) => {
        asked.push(`${kind} ${target}`);
        return !/missing|gone/i.test(target);
      },
    };
    expect(preview("x\n[[Missing|alias]] [[Here#H]] [a](gone.md) [b](here.md) [c](https://e.com)", 1, hooks)).toEqual([
      'hide "[["',
      'hide "Missing|"',
      'mark cm-wikilink cm-unresolved "alias"',
      'hide "]]"',
      'hide "[["',
      'mark cm-wikilink "Here#H"',
      'hide "]]"',
      'hide "["',
      'mark cm-link cm-unresolved "a"',
      'hide "](gone.md)"',
      'hide "["',
      'mark cm-link "b"',
      'hide "](here.md)"',
      'hide "["',
      'mark cm-link "c"',
      'hide "](https://e.com)"',
    ]);
    expect(asked).toEqual(["wiki Missing", "wiki Here#H", "markdown gone.md", "markdown here.md"]);
  });

  test("links in a table cell to missing files are marked unresolved too", () => {
    const hooks: PreviewHooks = { embedUrl: async () => null, resolves: (target) => !/missing|gone/i.test(target) };
    const cell = document.createElement("td");
    cell.append(renderInline("[[Missing]] [[Here]] [a](<Gone dir/Notes.md>) [b](here.md) [c](https://e.com) [d](#top)", hooks));
    const marked = [...cell.querySelectorAll(".cm-wikilink, .cm-link")].map((l) => `${l.className} ${l.textContent}`);
    expect(marked).toEqual([
      "cm-wikilink cm-unresolved Missing",
      "cm-wikilink Here",
      "cm-link cm-unresolved a",
      "cm-link b",
      "cm-link c",
      "cm-link d",
    ]);
  });

  test("a table cell's links follow the address in <>, and bare brackets are text", () => {
    const followed: unknown[] = [];
    const hooks: PreviewHooks = { embedUrl: async () => null, follow: (link) => void followed.push(link) };
    const cell = document.createElement("td");
    cell.append(renderInline("[a](<my file.md>) [text]", hooks));
    followClicks(cell, hooks, () => {});
    expect(cell.textContent).toBe("a [text]");
    const links = cell.querySelectorAll(".cm-link");
    expect(links).toHaveLength(1);
    links[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, metaKey: true, ctrlKey: true }));
    expect(followed).toMatchObject([{ target: "my file.md" }]);
  });

  test("inline HTML tags and entities render in table cells", () => {
    const cell = document.createElement("th");
    cell.append(renderInline("Living area (feet<sup>2</sup>) &lt; 400 and <b>x<sub>i</sub></b>", null));
    expect(cell.textContent).toBe("Living area (feet2) < 400 and xi");
    expect(cell.querySelector(".cm-sup")?.textContent).toBe("2");
    expect(cell.querySelector(".cm-strong .cm-sub")?.textContent).toBe("i");
  });

  test("a links-changed effect redraws link styles without a document change", () => {
    let exists = false;
    const view = new EditorView({
      state: stateFor("x\n[[Later]]", 1, [previewHooks.of({ embedUrl: async () => null, resolves: () => exists }), rendering]),
      parent: document.body,
    });
    expect(view.contentDOM.querySelector(".cm-unresolved")?.textContent).toBe("Later");
    exists = true;
    view.dispatch({ effects: linksChanged.of(null) });
    expect(view.contentDOM.querySelector(".cm-unresolved")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-wikilink")?.textContent).toBe("Later");
    view.destroy();
  });

  test("a links-changed effect redraws the link styles in tables too", () => {
    let exists = false;
    const view = new EditorView({
      state: stateFor("x\n\n| A |\n| --- |\n| [[Later]] |\n", 1, [previewHooks.of({ embedUrl: async () => null, resolves: () => exists }), rendering]),
      parent: document.body,
    });
    expect(view.contentDOM.querySelector(".cm-table .cm-unresolved")?.textContent).toBe("Later");
    const table = view.contentDOM.querySelector(".cm-table");
    exists = true;
    view.dispatch({ effects: linksChanged.of(null) });
    expect(view.contentDOM.querySelector(".cm-table .cm-unresolved")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-table .cm-wikilink")?.textContent).toBe("Later");
    // Restyled in place: the table (and pictures in its cells) isn't drawn again.
    expect(view.contentDOM.querySelector(".cm-table")).toBe(table);
    view.destroy();
  });

  test("edits a windowed row by its source position and restores rich rendering on blur", async () => {
    const doc = "x\n\n| ID | Label |\n|---|---|\n" + Array.from({ length: 600 }, (_, i) => `| ${i} | Text |`).join("\n");
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const { stickyTableHeads } = await loadTables();
      const table = view.contentDOM.querySelector("table")!;
      const body = table.tBodies[0];
      vi.spyOn(body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -16000, 600, 19200));
      vi.spyOn(body.rows[0], "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 32));
      vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 720));
      view.plugin(stickyTableHeads)!.place();
      const row = body.querySelector<HTMLTableRowElement>('tr[aria-rowindex="502"]')!;
      expect(row.cells[0].textContent).toBe("500");
      const cell = row.cells[1];
      cell.tabIndex = 0;
      cell.focus();
      cell.classList.add("cm-cell-editing");
      cell.textContent = "**changed**";
      cell.dispatchEvent(new Event("input", { bubbles: true }));
      expect(view.state.doc.line(505).text).toBe("| 500 | **changed** |");
      cell.blur();
      await Promise.resolve();
      expect(view.contentDOM.querySelectorAll(".cm-table td")).toHaveLength(1200);
      expect(view.contentDOM.querySelector("td strong")?.textContent).toBe("changed");
    } finally {
      view.destroy();
    }
  });

  test("windowed tables sort and filter all rows, then restore the window", () => {
    const doc = "x\n\n| ID | Label |\n|---|---|\n" + Array.from({ length: 600 }, (_, i) => `| ${i} | Group ${i % 2} |`).join("\n");
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    try {
      const cells = () => view.contentDOM.querySelectorAll(".cm-table td");
      expect(cells().length).toBeLessThan(200);
      expect(cells()[0].textContent).toBe("0");
      tableMenuAt(cells()[0])!.sort!.by("desc");
      expect(cells()).toHaveLength(1200);
      expect(cells()[0].textContent).toBe("599");
      tableMenuAt(cells()[1])!.filter!.set(true);
      expect(view.contentDOM.querySelectorAll(".cm-table tbody tr:not([hidden])")).toHaveLength(300);
      tableMenuAt(cells()[1])!.filter!.set(false);
      tableMenuAt(cells()[0])!.sort!.by(null);
      expect(cells().length).toBeLessThan(200);
      expect(cells()[0].textContent).toBe("0");
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  test("renders and edits a captioned table without losing its quote markers", () => {
    const doc = "See Table 2.1.\n\n> [!table]\n> **Table 2.1:** Results.\n>\n> | A | B |\n> | --- | --- |\n> | 1 | 2 |";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    const scroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      const cells = () => view.contentDOM.querySelectorAll(".cm-table-wrap.cm-callout-last td");
      expect([...cells()].map(cell => cell.textContent)).toEqual(["1", "2"]);
      expect(view.contentDOM.querySelectorAll(".cm-cross-reference")).toHaveLength(2);
      tableMenuAt(cells()[0])!.edit!.insertRowBelow();
      expect(cells()).toHaveLength(4);
      expect(view.state.doc.line(9).text).toMatch(/^> \|/);
      tableMenuAt(cells()[2])!.edit!.deleteRow();
      tableMenuAt(cells()[0])!.edit!.insertColumnRight!();
      expect(cells()).toHaveLength(3);
      expect(view.state.doc.line(7).text).toMatch(/^> \|/);
      tableMenuAt(cells()[1])!.edit!.deleteColumn();
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      HTMLElement.prototype.scrollIntoView = scroll;
      view.destroy();
    }
  });

  test("tables stay rendered with the cursor in them (cells are edited in place); raw only while a selection ends inside", () => {
    const doc = "x\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\ny";
    const state = stateFor(doc, 1);
    expect(describe_(state, blockDecorations(state))).toEqual(["widget table 2x2"]);
    const cursorIn = stateFor(doc, 5);
    expect(describe_(cursorIn, blockDecorations(cursorIn))).toEqual(["widget table 2x2"]);
    // A find match inside the table shows its Markdown, so the match can be seen.
    const match = doc.indexOf("3");
    const found = cursorIn.update({
      selection: EditorSelection.range(match, match + 1),
    }).state;
    expect(describe_(found, blockDecorations(found))).toEqual([]);
    expect(preview(doc, 5).filter((d) => d === "line cm-table-row")).toHaveLength(0);
  });

  test("each fence reveals only while editing its own marker or language", () => {
    const doc = "x\n\n```python\nprint(1)\n```\n\ny\n";
    const hidden = (line: number) => preview(doc, line).filter(d => d.includes("cm-fence-hidden"));
    const both = ['mark cm-fence-hidden "```python"', 'mark cm-fence-hidden "```"'];
    expect(hidden(7)).toEqual(both);
    expect(hidden(4)).toEqual(both);
    expect(hidden(3)).toEqual(both.slice(1));
    expect(hidden(5)).toEqual(both.slice(0, 1));
  });

  test("superscript references pair locally when numbers restart and skip code", () => {
    const doc = "Report.<sup>2</sup>\n\n```\n<sup>2</sup>Wrong\n```\n\n<sup>2</sup><https://example.org/report>\n\nNext.<sup>2</sup>\n\n<sup>2</sup>Other **note**\n\nx<sup>3</sup>";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering]), parent: document.body });
    const scroll = vi.spyOn(EditorView, "scrollIntoView");
    try {
      const notes = view.contentDOM.querySelectorAll<HTMLElement>(".cm-footnote-ref");
      expect(notes).toHaveLength(4);
      expect(footnotePreviewAt(view.state.doc, doc.indexOf("<sup>2</sup>") + 1, 1)?.raw).toBe("<https://example.org/report>");
      expect(footnotePreviewAt(view.state.doc, doc.indexOf("Next.") + 6, 1)?.raw).toBe("Other **note**");
      expect(view.contentDOM.querySelector(".cm-sup")?.textContent).toBe("3");
      notes[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      expect(scroll).not.toHaveBeenCalled();
      notes[2].dispatchEvent(new MouseEvent("mousedown", { metaKey: true, bubbles: true, cancelable: true }));
      expect(scroll).toHaveBeenLastCalledWith(doc.indexOf("<sup>2</sup>Other"), { y: "center" });
      notes[3].dispatchEvent(new MouseEvent("mousedown", { metaKey: true, bubbles: true, cancelable: true }));
      expect(scroll).toHaveBeenLastCalledWith(doc.indexOf("Next.") + 5, { y: "center" });
    } finally {
      scroll.mockRestore();
      view.destroy();
    }
  });

  test("a code block's lines of code are numbered from 1; its fences aren't", () => {
    const numbers = (doc: string) => {
      const state = stateFor(doc, 1);
      const out: string[] = [];
      buildPreview(state, [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, _to, deco) => {
        const n = (deco.spec as { attributes?: Record<string, string> }).attributes?.["data-ln"];
        if (n) out.push(`${n}:${state.doc.lineAt(from).text}`);
      });
      return out;
    };
    expect(numbers("x\n\n```py\na = 1\n\nb = 2\n```\n")).toEqual(["1:a = 1", "2:", "3:b = 2"]);
    // A block still being typed (no closing fence yet) numbers to its end.
    expect(numbers("x\n\n```py\na = 1\nb")).toEqual(["1:a = 1", "2:b"]);
  });

  test("HTML blocks render away from the cursor; a <details> takes in its Markdown body up to </details>", () => {
    const doc = "Q\n\n<details><summary>Answer</summary>\n\nIt is **four**.\n\n</details>\n\n<p>Hi</p>\n\nEnd";
    const blocks = (line: number) => {
      const state = stateFor(doc, line);
      const out: string[] = [];
      blockDecorations(state).between(0, state.doc.length, (from, to, deco) => {
        const w = (deco.spec as { widget?: { html?: string; markdown?: string | null } }).widget;
        if (w?.html !== undefined) out.push(`${JSON.stringify(state.sliceDoc(from, to))} html=${JSON.stringify(w.html)} md=${JSON.stringify(w.markdown)}`);
      });
      return out;
    };
    // The widget draws only the opening HTML; its body comes from the Markdown, not twice.
    expect(blocks(11)).toEqual([
      `${JSON.stringify("<details><summary>Answer</summary>\n\nIt is **four**.\n\n</details>")} html="<details><summary>Answer</summary>" md="It is **four**."`,
      `"<p>Hi</p>" html="<p>Hi</p>" md=null`,
    ]);
    // The cursor inside the <details> shows it all as written; the rest stays rendered.
    expect(blocks(5)).toEqual([`"<p>Hi</p>" html="<p>Hi</p>" md=null`]);
  });

  test("an HTML element with blank lines in it is one block up to its closing tag, with the <style> after it", () => {
    const html = '<div class="v">\n  <svg>\n    <line />\n\n    <!-- dot -->\n    <circle r="6" />\n  </svg>\n</div>\n\n<style>\n.v circle { fill: red; }\n</style>\n\n<script>\n// none\n</script>';
    const state = stateFor(`Intro\n\n${html}\n\nEnd`, 1);
    const out: string[] = [];
    blockDecorations(state).between(0, state.doc.length, (from, to, deco) => {
      if ((deco.spec as { widget?: { html?: string } }).widget?.html !== undefined) out.push(state.sliceDoc(from, to));
    });
    expect(out).toEqual([html]);
  });

  test("a drag from where a line's text starts takes in the bold marks hidden before it", () => {
    const doc = "Intro\n\n**No.** The advert asks for *this*\n\n## **Bold** heading";
    const start = stateFor(doc, 1, [rendering]);
    const drag = (from: number, to: number, state = start) =>
      state.update({ selection: EditorSelection.range(from, to), userEvent: "select.pointer" }).state.selection.main;
    const line = doc.indexOf("**No.**");
    const end = doc.indexOf("*this*") + "*this*".length;
    // From just after the hidden ** to just before the hidden closing *.
    expect(drag(line + 2, end - 1)).toMatchObject({ anchor: line, head: end });
    // Backwards too.
    expect(drag(end - 1, line + 2)).toMatchObject({ anchor: end, head: line });
    // After a heading's hidden #s as well.
    const heading = doc.indexOf("**Bold**");
    expect(drag(heading + 2, heading + 6)).toMatchObject({ anchor: heading, head: heading + 6 });
    // A click stays where it was; so does a drag on a line already showing its marks.
    expect(start.update({ selection: { anchor: line + 2 }, userEvent: "select.pointer" }).state.selection.main.anchor).toBe(line + 2);
    const onIt = stateFor(doc, 3, [rendering]);
    expect(drag(line + 2, line + 6, onIt)).toMatchObject({ anchor: line + 2, head: line + 6 });
    // Text selected by keys is left alone.
    expect(start.update({ selection: EditorSelection.range(line + 2, line + 6), userEvent: "select" }).state.selection.main.anchor).toBe(line + 2);
  });

  test("--- is a rule across the page, and only its dashes show with the cursor on it", () => {
    const doc = "Above\n\n---\n\nBelow";
    expect(preview(doc, 1)).toEqual(expect.arrayContaining(["line cm-hr-rule", 'hide "---"']));
    const editing = preview(doc, 3);
    expect(editing).toContain("line cm-hr");
    expect(editing.some((d) => d.includes("cm-hr-rule") || d === 'hide "---"')).toBe(false);
  });

  test("typing a bullet in a callout keeps the quote hidden and hangs the list text", () => {
    for (const body of ["Numeric was originally written", ""]) {
      const base = stateFor("> [!note] History\n> " + body, 2, [rendering]);
      const from = base.doc.line(2).from + 2;
      const state = base.update({ changes: { from, insert: "- " }, selection: { anchor: from + 2 }, userEvent: "input.type" }).state;
      const set = buildPreview(state, [{ from: 0, to: state.doc.length }]);
      expect(describe_(state, set)).toEqual(expect.arrayContaining([
        "line cm-callout cm-callout-blue cm-callout-last", "line cm-list-line", 'mark cm-list-typed cm-list-dot "-"',
      ]));
      const replacements: string[] = [];
      set.between(from - 2, state.doc.length, (a, b) => {
        if (a < b) replacements.push(state.sliceDoc(a, b));
      });
      expect(replacements).toEqual(["> ", "-"]);
    }
    expect(preview("x\n> [!note]\n> - one\n>   - two").filter((d) => d === 'mark cm-list-typed cm-list-dot "-"')).toHaveLength(2);
    expect(preview("x\n> [!note]\n> ---")).not.toContain('mark cm-list-typed "-"');
  });

  test.each(["> Quote", ">Quote", "- Bullet", "> - Nested"])("typing %s renders completed prefixes immediately", (text) => {
    const view = new EditorView({ state: stateFor("", 1, [rendering]), parent: document.body });
    try {
      for (const insert of text) {
        const from = view.state.doc.length;
        view.dispatch({ changes: { from, insert }, selection: { anchor: from + 1 }, userEvent: "input.type" });
      }
      expect(view.contentDOM.textContent).toBe(text);
      expect(view.state.doc.toString()).toBe(text);
    } finally {
      view.destroy();
    }
  });

  test("code in a quote or callout shows without its >s", () => {
    for (const head of ["> Said", "> [!note] Title"]) {
      const text = `x\n${head}\n> \`\`\`python\n> a = 1\n>\n> b = 2\n> \`\`\`\n`;
      const view = new EditorView({ state: stateFor(text, 1, [rendering]), parent: document.body });
      try {
        const lines = [...view.contentDOM.querySelectorAll(".cm-code-numbered")].map((l) => l.textContent);
        expect(lines).toEqual(["a = 1", "", "b = 2"]);
      } finally {
        view.destroy();
      }
    }
  });

  test("typing ## Title keeps the heading level visible until the caret leaves the heading", () => {
    const view = new EditorView({ state: stateFor("", 1, [rendering]), parent: document.body });
    try {
      for (const insert of "## Title") {
        const from = view.state.doc.length;
        view.dispatch({ changes: { from, insert }, selection: { anchor: from + 1 }, userEvent: "input.type" });
      }
      expect(view.contentDOM.textContent).toBe("## Title");
      view.dispatch({ changes: { from: view.state.doc.length, insert: "\nBody" }, selection: { anchor: view.state.doc.length + 5 }, userEvent: "input.type" });
      expect(view.contentDOM.querySelector(".cm-h2")?.textContent).toBe("Title");
    } finally {
      view.destroy();
    }
  });

  test("code, fenced or inline, is not spell-checked, corrected or completed", () => {
    const state = stateFor("Some `x` text\n\n```js\nlet a = 1\n```\n\nprose\n", 7);
    const off: string[] = [];
    buildPreview(state, [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, to, deco) => {
      const spec = deco.spec as {
        class?: string;
        attributes?: Record<string, string>;
      };
      if (spec.attributes?.spellcheck === "false" && spec.attributes.autocorrect === "off" && spec.attributes.writingsuggestions === "false")
        off.push(`${spec.class} ${JSON.stringify(state.sliceDoc(from, to))}`);
    });
    // The chip, and each of the block's three lines.
    expect(off).toEqual(['cm-inline-code "x"', 'cm-codeblock ""', 'cm-codeblock ""', 'cm-codeblock ""']);
  });

  test("frontmatter is a box: its dashes and colons hidden, its file by icon and name", () => {
    const doc = "---\nlink: [a.pdf](.pdf/a.pdf)\nsite: [b.pdf](https://x.org/b.pdf)\n---\nbody";
    const drawn = preview(doc, 5);
    expect(drawn.filter((d) => d === 'hide "---"')).toHaveLength(2);
    expect(drawn).toEqual(expect.arrayContaining(["line cm-frontmatter-start", "line cm-frontmatter-end", 'mark cm-prop-name "link:"', 'mark cm-prop-colon ":"', "widget icon pdf", 'hide ".pdf"']));
    // A web address keeps its text as written.
    expect(drawn.filter((d) => d === "widget icon pdf" || d === 'hide ".pdf"')).toHaveLength(2);
  });

  test("frontmatter with the cursor in it shows its text, on the same lines", () => {
    const doc = "---\nlink: [a.pdf](.pdf/a.pdf)\n---\nbody";
    const raw = preview(doc, 1);
    expect(raw).not.toContain('hide "---"');
    expect(raw).not.toContain('hide ".pdf"');
    expect(raw).not.toContain('mark cm-prop-colon ":"');
    expect(raw).toContain("line cm-frontmatter cm-frontmatter-raw");
    expect(describe_(stateFor(doc, 4), blockDecorations(stateFor(doc, 4)))).toEqual([]);
  });

  test("an unclosed delimiter leaves the text visible", () => {
    const doc = "---\ntitle: T\nbody";
    const state = stateFor(doc, 3);
    expect(describe_(state, blockDecorations(state))).toEqual([]);
  });

  test("block IDs on headings and paragraphs get the same small cm-block-id mark in editing view, and hide in reading view", () => {
    const doc = "## Heading ^sec-id\n\nParagraph text ^para-id";
    const editing = preview(doc, 1);
    expect(editing).toContain('mark cm-block-id "^sec-id"');
    expect(editing).toContain('mark cm-block-id "^para-id"');
    const readState = stateFor(doc, 1, [reading.of(true)]);
    const readDecos = describe_(readState, buildPreview(readState, [{ from: 0, to: readState.doc.length }]));
    expect(readDecos).toContain('hide " ^sec-id"');
    expect(readDecos).toContain('hide " ^para-id"');
  });
});

describe("bibliography citations", () => {
  test("a ~~~ line inside a ``` block doesn't end it, so an entry below it is still code", () => {
    expect(preview("See [Ben09].\n\n# Bibliography\n\n```\n~~~\n[Ben09] Bengio\n```\n").some((m) => m.includes("cm-citation"))).toBe(false);
    expect(preview("See [Ben09].\n\n# Bibliography\n\n```\n~~~\n```\n\n[Ben09] Bengio").some((m) => m.includes("cm-citation"))).toBe(true);
  });

  test("matches individual keys in groups, keeping HTML superscripts and ordinary links", () => {
    const doc = "See [Ben09, ARAA<sup>+</sup>16] and [Ben09](url) or `[Ben09]` and [missing].\n\n# Bibliography\n- [ARAA+16] Theano\n\n[Ben09] Bengio";
    const marks = preview(doc);
    expect(marks.filter(m => m.startsWith("mark cm-citation"))).toEqual([
      'mark cm-citation "Ben09"', 'mark cm-citation "ARAA<sup>+</sup>16"',
      'mark cm-citation "[ARAA+16]"', 'mark cm-citation "[Ben09]"',
    ]);
    expect(marks).toContain('mark cm-sup "+"');
    expect(marks).toContain('mark cm-link "Ben09"');
  });

  test("recognizes imported placeholder links only for known keys", () => {
    const doc = "Top\n\n[[AR00](#)], [$$KG21$$](#), [F1](#), [KW17]:\n\n# Bibliography\n[AR00] One\n[KG21] Two\n[KW17] Three";
    const marks = preview(doc);
    expect(marks.filter(m => m.startsWith("mark cm-citation"))).toHaveLength(6);
    expect(marks.filter(m => m.startsWith("mark cm-link"))).toEqual(['mark cm-link "F1"']);
  });

  test("ignores fenced examples and labels outside the references section", () => {
    const doc = "[Ben09]\n\n## References\n\n```\n[Ben09] Example\n```\n\n## Appendix\n[Ben09] Other";
    expect(preview(doc).some(m => m.includes("cm-citation"))).toBe(false);
  });

  test("previews the entry and returns to the clicked occurrence", () => {
    const doc = "First [Ben09]\n\nAgain [Ben09]\n\n# References\n\n[Ben09] Y. *Bengio*";
    const view = new EditorView({ state: stateFor(doc, 1, [rendering, reading.of(true)]), parent: document.body });
    const scroll = vi.spyOn(EditorView, "scrollIntoView");
    try {
      const links = view.dom.querySelectorAll<HTMLElement>("[data-citation]");
      const card = () => view.dom.querySelector(".cm-reference-preview")?.textContent;
      links[1].dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      expect(card()).toBeUndefined();
      holdPreviewKey();
      expect(card()).toBe("Y. Bengio");
      letGoPreviewKey();
      expect(card()).toBeUndefined();
      // Nothing on the entry itself.
      links[2].dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      holdPreviewKey();
      expect(card()).toBeUndefined();
      links[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      expect(scroll).not.toHaveBeenCalled();
      links[2].dispatchEvent(new MouseEvent("mousedown", { metaKey: true, bubbles: true, cancelable: true }));
      expect(scroll).toHaveBeenLastCalledWith(doc.indexOf("Ben09"), { y: "center" });
      links[1].dispatchEvent(new MouseEvent("mousedown", { metaKey: true, bubbles: true, cancelable: true }));
      expect(scroll).toHaveBeenLastCalledWith(doc.lastIndexOf("[Ben09]"), { y: "center" });
      links[2].dispatchEvent(new MouseEvent("mousedown", { metaKey: true, bubbles: true, cancelable: true }));
      expect(scroll).toHaveBeenLastCalledWith(doc.indexOf("[Ben09]", 10), { y: "center" });
    } finally {
      vi.useRealTimers();
      scroll.mockRestore();
      view.destroy();
    }
  });
});

describe("figure and equation references", () => {
  const links = (doc: string) => preview(doc).filter(m => m.startsWith("mark cm-cross-reference"));

  test("keeps a figure embed and its linked caption inside one callout", () => {
    const doc = "See Figure 2.1.\n\n> [!figure]\n> ![Panel](pic.png)\n>\n> **Figure 2.1:** Results.";
    expect(preview(doc)).toEqual(expect.arrayContaining([
      "widget callout Figure", "widget image pic.png", "line cm-callout cm-callout-blue cm-callout-last",
    ]));
    expect(links(doc)).toEqual(['mark cm-cross-reference "Figure 2.1"', 'mark cm-cross-reference "Figure 2.1"']);
  });

  test("resolves figure and table numbers placed directly in callout titles", () => {
    const doc = "See Figure F.1.1 and Table T.4.1.\n\n> [!figure] Figure F.1.1\n> ![Panel](pic.png)\n>\n> Training cost.\n\n> [!table] Table T.4.1\n> Shapes.\n>\n> | a | b |\n> | - | - |\n> | 1 | 2 |";
    expect(links(doc)).toEqual([
      'mark cm-cross-reference "Figure F.1.1"',
      'mark cm-cross-reference "Table T.4.1"',
      'mark cm-cross-reference "Figure F.1.1"',
      'mark cm-cross-reference "Table T.4.1"',
    ]);
  });

  test("normalizes panel suffixes, appendix captions and placeholder links", () => {
    const doc = "Figure [F.B.2c](#) and Figure F7.1, Figure E.7.1, Figure F.7.2.\n\n**Figure F.B.2:** Panels\n\n> **Figure F.7.1:** Patch";
    expect(links(doc)).toEqual([
      'mark cm-cross-reference "F.B.2c"', 'mark cm-cross-reference "Figure F7.1"',
      'mark cm-cross-reference "Figure E.7.1"', 'mark cm-cross-reference "Figure F.B.2"',
      'mark cm-cross-reference "Figure F.7.1"',
    ]);
  });

  test("recognizes equation tags and printed numbers, excluding code and external links", () => {
    const doc = "See (E.2.1)–(E.2.2), Eq. (3), (E.9.9). `(E.2.1)` [Figure F.1.1](https://example.org)\n\n" +
      "$$x \\quad (\\text{E.2.1})$$\n\n$$\ny \\tag{E.2.2}\n$$\n\n$$z \\tag{3}$$\n\n" +
      "```\n$$w \\tag{E.9.9}$$\n(E.2.1)\n```\n\n**Figure F.1.1:** Panel";
    expect(links(doc)).toEqual(['mark cm-cross-reference "(E.2.1)"', 'mark cm-cross-reference "(E.2.2)"', 'mark cm-cross-reference "Eq. (3)"']);
  });

  test("highlights bare (1.1) and (A.1) equation references when tagged", () => {
    const doc = "Rewrite update (1.1) and (A.1), ignore (9.9).\n\n> [!algorithm]\n> $$x = 1 \\tag{1.1}\\label{eq:ch1-1.1}$$\n\n$$y = 2 \\tag{A.1}$$";
    expect(links(doc)).toEqual([
      'mark cm-cross-reference "(1.1)"',
      'mark cm-cross-reference "(A.1)"',
    ]);
  });
});
