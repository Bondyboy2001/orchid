// Slash commands in Markdown notes: `/` typed first on a line inserts headings,
// callouts, tables, code cells, math, diagrams, links, dates, or footnotes.
import { startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { isNotebookState } from "./cellsShown";
import { footnotesOf } from "./footnotes";
import { NOT_PROSE, within } from "./notProse";
import { slashQuery } from "./slashTrigger";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function todayIso(now = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function timeNow(now = new Date()): string {
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

/** Next unused numeric footnote id (`1`, `2`, …) in `state`. */
function nextFootnoteNumber(state: EditorState): number {
  let max = 0;
  for (const label of footnotesOf(state.doc).numbers.keys()) {
    if (/^\d+$/.test(label)) {
      const n = Number(label);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

/** Replace `[from, to]` with `insert` and place the cursor (or selection) at
 *  `cursorOffset` (relative to `from`). */
function replaceWithCursor(view: EditorView, from: number, to: number, insert: string, cursorOffset = insert.length, anchorOffset = cursorOffset) {
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.range(from + anchorOffset, from + cursorOffset),
    scrollIntoView: true,
    userEvent: "input.complete",
  });
}

/** Leading whitespace/blockquote prefix of the line containing `pos`, so
 *  multi-line blocks keep their container indentation. */
function linePrefix(state: EditorState, pos: number): string {
  const line = state.doc.lineAt(pos);
  return /^[ \t>]*/.exec(line.text)?.[0] ?? "";
}

interface SlashItem {
  label: string;
  keywords: readonly string[];
  /** Hide in `.notebook` files (whose prose takes no lone fence). */
  noteOnly?: boolean;
  apply: (view: EditorView, from: number, to: number) => void;
}

function calloutItem(type: string, label: string, keywords: readonly string[]): SlashItem {
  return {
    label,
    keywords,
    apply(view, from, to) {
      const insert = `> [!${type}]\n> `;
      replaceWithCursor(view, from, to, insert, insert.length);
    },
  };
}

const SLASH_ITEMS: readonly SlashItem[] = [
  {
    label: "Heading 1",
    keywords: ["h1", "title", "heading"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "# "),
  },
  {
    label: "Heading 2",
    keywords: ["h2", "section", "heading"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "## "),
  },
  {
    label: "Heading 3",
    keywords: ["h3", "subsection", "heading"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "### "),
  },
  {
    label: "Checklist",
    keywords: ["todo", "task", "checkbox", "list"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "- [ ] "),
  },
  {
    label: "Code block",
    keywords: ["code", "fence", "snippet"],
    noteOnly: true,
    apply(view, from, to) {
      const prefix = linePrefix(view.state, from);
      const insert = `\`\`\`\n${prefix}\n${prefix}\`\`\``;
      replaceWithCursor(view, from, to, insert, 3);
    },
  },
  {
    label: "Python cell",
    keywords: ["py", "python", "cell", "run"],
    noteOnly: true,
    apply(view, from, to) {
      const prefix = linePrefix(view.state, from);
      const head = "```python\n";
      const insert = `${head}${prefix}\n${prefix}\`\`\``;
      replaceWithCursor(view, from, to, insert, head.length + prefix.length);
    },
  },
  {
    label: "Math block",
    keywords: ["math", "equation", "latex", "tex", "formula"],
    apply(view, from, to) {
      const prefix = linePrefix(view.state, from);
      const head = "$$\n";
      const insert = `${head}${prefix}\n${prefix}$$`;
      replaceWithCursor(view, from, to, insert, head.length + prefix.length);
    },
  },
  {
    label: "Table",
    keywords: ["table", "grid", "columns"],
    apply(view, from, to) {
      const insert = "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |";
      // Select "Column 1" so typing immediately renames the first header.
      replaceWithCursor(view, from, to, insert, 10, 2);
    },
  },
  calloutItem("note", "Callout", ["callout", "note", "admonition", "box"]),
  calloutItem("tip", "Tip callout", ["tip", "hint", "callout"]),
  calloutItem("warning", "Warning callout", ["warning", "caution", "alert", "callout"]),
  calloutItem("info", "Info callout", ["info", "callout"]),
  calloutItem("definition", "Definition callout", ["definition", "def", "math", "callout"]),
  calloutItem("theorem", "Theorem callout", ["theorem", "thm", "math", "callout"]),
  calloutItem("lemma", "Lemma callout", ["lemma", "lem", "math", "callout"]),
  calloutItem("corollary", "Corollary callout", ["corollary", "cor", "math", "callout"]),
  calloutItem("proposition", "Proposition callout", ["proposition", "prop", "math", "callout"]),
  calloutItem("axiom", "Axiom callout", ["axiom", "postulate", "assumption", "math", "callout"]),
  calloutItem("example", "Example callout", ["example", "ex", "math", "callout"]),
  calloutItem("proof", "Proof callout", ["proof", "qed", "math", "callout"]),
  calloutItem("remark", "Remark callout", ["remark", "observation", "math", "callout"]),
  calloutItem("exercise", "Exercise callout", ["exercise", "problem", "math", "callout"]),
  calloutItem("algorithm", "Algorithm callout", ["algorithm", "alg", "callout"]),
  {
    label: "Quote",
    keywords: ["blockquote", "quote", "cite"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "> "),
  },
  {
    label: "Divider",
    keywords: ["hr", "rule", "line", "separator", "divider"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, "---\n"),
  },
  {
    label: "Mermaid diagram",
    keywords: ["mermaid", "diagram", "flowchart", "graph"],
    noteOnly: true,
    apply(view, from, to) {
      const head = "```mermaid\nflowchart LR\n  ";
      const insert = `${head}A --> B\n\`\`\``;
      replaceWithCursor(view, from, to, insert, head.length + 7, head.length);
    },
  },
  {
    label: "Manim scene",
    keywords: ["manim", "animation", "scene"],
    noteOnly: true,
    apply(view, from, to) {
      const head = "```manim\nclass Demo(Scene):\n    def construct(self):\n        ";
      const insert = `${head}\n\`\`\``;
      replaceWithCursor(view, from, to, insert, head.length);
    },
  },
  {
    label: "Link note",
    keywords: ["link", "wikilink", "note"],
    apply(view, from, to) {
      replaceWithCursor(view, from, to, "[[");
      startCompletion(view);
    },
  },
  {
    label: "Embed file",
    keywords: ["embed", "image", "transclude", "pdf"],
    apply(view, from, to) {
      replaceWithCursor(view, from, to, "![[");
      startCompletion(view);
    },
  },
  {
    label: "Today's date",
    keywords: ["date", "today"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, todayIso()),
  },
  {
    label: "Current time",
    keywords: ["time", "now", "clock"],
    apply: (view, from, to) => replaceWithCursor(view, from, to, timeNow()),
  },
  {
    label: "Footnote",
    keywords: ["footnote", "fn", "reference"],
    apply(view, from, to) {
      const n = nextFootnoteNumber(view.state);
      const ref = `[^${n}]`;
      const end = view.state.doc.length;
      const tail = view.state.sliceDoc(Math.max(0, end - 2), end);
      const sep = tail.endsWith("\n\n") ? "" : tail.endsWith("\n") ? "\n" : "\n\n";
      const def = `${sep}${ref}: `;
      view.dispatch({
        changes: [
          { from, to, insert: ref },
          { from: end, to: end, insert: def },
        ],
        // Place cursor at the footnote definition so the user can type it immediately.
        selection: EditorSelection.cursor(end - (to - from) + ref.length + def.length),
        scrollIntoView: true,
        userEvent: "input.complete",
      });
    },
  },
];

function scoreItem(item: SlashItem, q: string): number {
  if (!q) return 1;
  const label = item.label.toLowerCase();
  if (label.startsWith(q)) return 4;
  if (item.keywords.some((k) => k.startsWith(q))) return 3;
  if (label.includes(q)) return 2;
  if (item.keywords.some((k) => k.includes(q))) return 1;
  return 0;
}

function toCompletion(item: SlashItem): Completion {
  return {
    label: item.label,
    apply(view, _completion, from, to) {
      item.apply(view, from, to);
    },
  };
}

export function slashCompletion(cx: CompletionContext): CompletionResult | null {
  const typed = slashQuery(cx);
  if (!typed || cx.state.readOnly || within(syntaxTree(cx.state), typed.from, -1, NOT_PROSE)) return null;
  const { from, query } = typed;
  const inNotebook = isNotebookState(cx.state);
  const scored: { item: SlashItem; score: number }[] = [];
  for (const item of SLASH_ITEMS) {
    if (inNotebook && item.noteOnly) continue;
    const score = scoreItem(item, query);
    if (score > 0) scored.push({ item, score });
  }
  if (!scored.length) return null;
  if (query) scored.sort((a, b) => b.score - a.score);
  return {
    from,
    options: scored.map((s) => toCompletion(s.item)),
    filter: false,
  };
}
