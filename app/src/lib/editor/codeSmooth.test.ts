import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { expect, test, vi } from "vitest";
import { SHOWN } from "./codeGeometry";
import { SmoothCodeScroll } from "./codeSmooth";
import { codeWindow, codeWindows } from "./codeWindow";
import { lean } from "./lean";
import { rendering } from "./livePreview";
import { windowedSyntaxHighlighting } from "./syntaxHighlighter";
import { allScrollable, parsed, stubLayout } from "./testing";
import { extraCodeHighlights, noteHighlights } from "./theme";

/** Each coloured character of `line` with the classes that colour it. */
function colours(line: Element): string[] {
  const out: string[] = [];
  const walk = (node: Node, classes: string[]) => {
    if (node.nodeType === Node.TEXT_NODE) {
      for (const ch of node.textContent!) if (ch.trim()) out.push(`${ch} ${[...classes].sort().join(" ")}`);
      return;
    }
    const own = node instanceof HTMLElement && node !== line ? [...node.classList].filter((c) => c.startsWith("ͼ") || /^cm-(?:builtin|type|self|keyword|number|magic)$/.test(c)) : [];
    node.childNodes.forEach((child) => walk(child, [...classes, ...own]));
  };
  walk(line, []);
  return out;
}

test.each([
  ["python", "%%time\nprint(range(3), 'a')  # note"],
  ["rust", "fn f() { Some(HashMap::new()); print!(\"a\", self.len()) }"],
  ["lean", "def double (n : Nat) : Nat := n + n -- twice"],
])("%s code keeps the settled block's colours while it scrolls", (language, sample) => {
  stubLayout();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const at = [...(this.parentElement?.children ?? [])].indexOf(this) * 20;
    return new DOMRect(0, at, 400, 20);
  });
  const code = [sample, ...Array.from({ length: SHOWN + 5 }, (_, i) => `x${i} = ${i}`)].join("\n");
  const state = allScrollable(parsed(EditorState.create({
    doc: `Before\n\n\`\`\`${language}\n${code}\n\`\`\`\n`,
    extensions: [
      markdown({ extensions: [GFM], codeLanguages: (info) => (info === "python" ? python().language : lean().language) }),
      rendering,
      windowedSyntaxHighlighting(noteHighlights),
      extraCodeHighlights().map((style) => syntaxHighlighting(style)),
      codeWindow,
    ],
  })));
  const view = new EditorView({ state, parent: document.body });
  const [win] = codeWindows(view.state);
  const lines = sample.split("\n").length;
  const settled = [...view.contentDOM.querySelectorAll(".cm-line.cm-codeblock")].slice(1, 1 + lines).map(colours);
  const smooth = new SmoothCodeScroll(view, () => {}, () => {});
  expect(smooth.start(win, 20)).toBe(true);
  const scrolling = [...view.scrollDOM.querySelectorAll(".cm-code-smooth-line")].slice(0, lines).map(colours);
  expect(settled.flat().some((c) => c.includes("ͼ"))).toBe(true);
  expect(scrolling).toEqual(settled);
  smooth.destroy();
  view.destroy();
  vi.restoreAllMocks();
});
