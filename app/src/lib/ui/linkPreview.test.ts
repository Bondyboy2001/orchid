import { describe, expect, it } from "vitest";
import { subpathLine } from "../state/navigation";
import { placePreview, slicePreview } from "./linkPreview";

describe("slicePreview at a line", () => {
  const note = "---\na: 1\n---\n\n# One\n\ntext\n\n> [!note] Box\n> in it\n\nafter\n\n## Two\n\nmore\n\n# Three\n";
  const at = (line: number) => slicePreview(note, "", undefined, line).content;
  it("is a heading's section, or a callout's box", () => {
    expect(at(4)).toBe("# One\n\ntext\n\n> [!note] Box\n> in it\n\nafter\n\n## Two\n\nmore");
    expect(at(13)).toBe("## Two\n\nmore");
    expect(at(8)).toBe("> [!note] Box\n> in it");
  });
});

describe("slicePreview", () => {
  it("strips YAML frontmatter when no subpath is given", () => {
    const md = "---\ntitle: Hello\ntags: [a]\n---\n\n# Intro\n\nBody text.";
    expect(slicePreview(md)).toEqual({ content: "# Intro\n\nBody text.", truncated: false });
  });

  it("extracts a heading section up to the next heading of same or higher level", () => {
    const md = [
      "# Top",
      "intro",
      "## Alpha",
      "alpha body",
      "### Nested",
      "nested body",
      "## Beta",
      "beta body",
    ].join("\n");
    expect(slicePreview(md, "Alpha")).toEqual({
      content: "## Alpha\nalpha body\n### Nested\nnested body",
      truncated: false,
    });
  });

  it("keeps a ~~~ line inside a ``` block as its code", () => {
    const md = "## Code\n```\n~~~\n## not a heading\n```\nafter\n## Next";
    expect(slicePreview(md, "Code").content).toBe("## Code\n```\n~~~\n## not a heading\n```\nafter");
  });

  it("extracts a single paragraph for a ^block-id subpath", () => {
    const md = "First para.\n\nTarget paragraph ^my-block\nsecond line\n\nAfter.";
    expect(slicePreview(md, "^my-block")).toEqual({
      content: "Target paragraph ^my-block\nsecond line",
      truncated: false,
    });
  });

  it("includes a preceding figure block above a ^block-id caption and strips trailing ^id", () => {
    const htmlFig = 'Intro\n\n```html\n<figure><svg></svg><script>1</script></figure>\n```\n\n**Figure 6.** Aligning all 12 LLMs. ^ss\n\nAfter';
    expect(slicePreview(htmlFig, "^ss")).toEqual({
      content: '```html\n<figure><svg></svg><script>1</script></figure>\n```\n\n**Figure 6.** Aligning all 12 LLMs.',
      truncated: false,
    });
    const svgFig = 'Intro\n\n<svg viewBox="0 0 10 10"><rect width="10" height="10"></rect></svg>\n\n**Figure 2.** Chart. ^fig2\n\nAfter';
    expect(slicePreview(svgFig, "^fig2")).toEqual({
      content: '<svg viewBox="0 0 10 10"><rect width="10" height="10"></rect></svg>\n\n**Figure 2.** Chart.',
      truncated: false,
    });
  });

  it("truncates long content cleanly with an ellipsis", () => {
    const md = `${"word ".repeat(40)}\n${"more ".repeat(40)}`;
    const out = slicePreview(md, "", 120);
    expect(out.truncated).toBe(true);
    expect(out.content.endsWith("…")).toBe(true);
    expect(out.content.length).toBeLessThanOrEqual(130);
  });
});

describe("placePreview", () => {
  it("places below the link when there is room", () => {
    const pos = placePreview({ left: 100, right: 200, top: 80, bottom: 100, width: 100 }, 380, 300, 1200, 800);
    expect(pos).toEqual({ left: 100, top: 108 });
  });

  it("flips above the link when there is no room below", () => {
    const pos = placePreview({ left: 100, right: 200, top: 650, bottom: 670, width: 100 }, 380, 300, 1200, 800);
    expect(pos).toEqual({ left: 100, top: 342 });
  });

  it("clamps horizontally inside the viewport", () => {
    const pos = placePreview({ left: 1100, right: 1180, top: 80, bottom: 100, width: 80 }, 380, 200, 1200, 800);
    expect(pos.left).toBe(1200 - 380 - 10);
  });
});

describe("where a followed link lands", () => {
  it("jumps to the preceding block for a standalone ^block-id line", () => {
    const md = [
      "Intro",
      "",
      "| A | B |",
      "| - | - |",
      "| 1 | 2 |",
      "^tbl-1",
    ].join("\n");
    expect(subpathLine(md, "^tbl-1", true)).toBe(2);
  });

  it("jumps to the top of a figure for a caption ^block-id (short and long notes)", () => {
    const md = [
      "Intro",
      "",
      "![diagram](diagram.png)",
      "",
      "**Figure 1:** Architecture overview. ^fig-1",
      "",
      "```svg",
      "<svg><rect/></svg>",
      "```",
      "Figure 2: Vector diagram. ^fig-2",
    ].join("\n");
    expect(subpathLine(md, "^fig-1", true)).toBe(2);
    expect(subpathLine(md, "^fig-2", true)).toBe(6);
    expect(subpathLine(md, "^fig-1", false)).toBe(4);

    // >8 KB note exercises the WASM + blockTargetStartInText path.
    const longMd = md + "\n" + "padding line\n".repeat(1000);
    expect(subpathLine(longMd, "^fig-1", true)).toBe(2);
    expect(subpathLine(longMd, "^fig-2", true)).toBe(6);
  });

  it("scrolls figure cross-references to the top of the figure or callout", async () => {
    const { Text } = await import("@codemirror/state");
    const { figureTopPos } = await import("../editor/crossReferences");

    const imgDoc = Text.of([
      "Intro",
      "",
      "![plot](plot.png)",
      "**Figure 1.1:** Plot caption.",
    ]);
    expect(figureTopPos(imgDoc, imgDoc.line(4).from)).toBe(imgDoc.line(3).from);

    const calloutDoc = Text.of([
      "Intro",
      "> [!figure]",
      "> ![[chart.png]]",
      "> **Figure 2.1:** Chart caption.",
    ]);
    expect(figureTopPos(calloutDoc, calloutDoc.line(4).from)).toBe(calloutDoc.line(2).from);

    const plainDoc = Text.of([
      "Intro paragraph.",
      "",
      "**Figure 3.1:** Standalone caption.",
    ]);
    expect(figureTopPos(plainDoc, plainDoc.line(3).from)).toBe(plainDoc.line(3).from);
  });
});
