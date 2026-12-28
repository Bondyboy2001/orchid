import { markdown } from "@codemirror/lang-markdown";
import { rust } from "@codemirror/lang-rust";
import { syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { describe, expect, test } from "vitest";
import { codeWindow, codeWindows, scrollWindow } from "./codeWindow";
import { SHOWN } from "./codeGeometry";
import { obsidian } from "./syntax";
import { windowedSyntaxHighlighting } from "./syntaxHighlighter";
import { allScrollable, parsed, stubLayout } from "./testing";
import { codeHighlight, orchidHighlight } from "./theme";

/** Snapshot visible text + highlight class for every highlighted span in `view`. */
function highlightSnapshot(view: EditorView): string[] {
  const out: string[] = [];
  for (const line of view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")) {
    const spans = [...line.querySelectorAll<HTMLElement>("span[class]")]
      .map((el) => `${el.className}:${el.textContent}`)
      .join("|");
    out.push(`${line.textContent}=>${spans}`);
  }
  return out;
}

function makeView(doc: string, incremental: boolean) {
  const state = allScrollable(parsed(
    EditorState.create({
      doc,
      extensions: [
        markdown({ extensions: [GFM, obsidian], codeLanguages: (info) => (info.startsWith("rust") ? rust().language : null) }),
        incremental
          ? windowedSyntaxHighlighting([orchidHighlight, codeHighlight])
          : [syntaxHighlighting(orchidHighlight), syntaxHighlighting(codeHighlight)],
        codeWindow,
      ],
    }),
  ));
  return new EditorView({ state, parent: document.body });
}

describe("windowedSyntaxHighlighting", () => {
  test("matches CodeMirror syntaxHighlighting across scrollWindow steps", () => {
    stubLayout();
    const lines = Array.from({ length: SHOWN + 45 }, (_, i) => `fn f${i + 1}(x: u32) -> u32 { x + ${i + 1} }`);
    const doc = `# Heading\n\nSome **bold** prose.\n\n\`\`\`rust\n${lines.join("\n")}\n\`\`\`\n\nAfter.\n`;
    const ref = makeView(doc, false);
    const inc = makeView(doc, true);
    try {
      const from = codeWindows(ref.state)[0].from;
      expect(highlightSnapshot(inc)).toEqual(highlightSnapshot(ref));

      for (const top of [1, 2, 10, 25, 45, 44, 20, 3, 0, 30, 0]) {
        ref.dispatch({ effects: scrollWindow.of({ from, top }) });
        inc.dispatch({ effects: scrollWindow.of({ from, top }) });
        expect(highlightSnapshot(inc)).toEqual(highlightSnapshot(ref));
      }
    } finally {
      ref.destroy();
      inc.destroy();
    }
  });

  test("preserves highlighting when multi-line block comments cross the window edge", () => {
    stubLayout();
    const body = Array.from({ length: SHOWN + 30 }, (_, i) => {
      if (i === 23) return "/* start of multiline comment";
      if (i === 24) return "   middle line 1";
      if (i === 25) return "   middle line 2";
      if (i === 26) return "   end of comment */";
      return `let v${i} = ${i};`;
    });
    const doc = `\`\`\`rust\n${body.join("\n")}\n\`\`\`\n`;
    const ref = makeView(doc, false);
    const inc = makeView(doc, true);
    try {
      const from = codeWindows(ref.state)[0].from;
      for (const top of [0, 1, 2, 3, 4, 2, 1, 0, 24, 25, 26, 25, 24, 0]) {
        ref.dispatch({ effects: scrollWindow.of({ from, top }) });
        inc.dispatch({ effects: scrollWindow.of({ from, top }) });
        expect(highlightSnapshot(inc)).toEqual(highlightSnapshot(ref));
      }
    } finally {
      ref.destroy();
      inc.destroy();
    }
  });

  test("keeps highlighting exact when selection moves with window scroll", () => {
    stubLayout();
    const lines = Array.from({ length: SHOWN + 20 }, (_, i) => `let n${i} = "${i}";`);
    const doc = `\`\`\`rust\n${lines.join("\n")}\n\`\`\`\n`;
    const ref = makeView(doc, false);
    const inc = makeView(doc, true);
    try {
      const target = ref.state.doc.line(SHOWN + 10).from;
      ref.dispatch({ selection: { anchor: target } });
      inc.dispatch({ selection: { anchor: target } });
      expect(highlightSnapshot(inc)).toEqual(highlightSnapshot(ref));

      const back = ref.state.doc.line(3).from;
      ref.dispatch({ selection: { anchor: back } });
      inc.dispatch({ selection: { anchor: back } });
      expect(highlightSnapshot(inc)).toEqual(highlightSnapshot(ref));
    } finally {
      ref.destroy();
      inc.destroy();
    }
  });
});
