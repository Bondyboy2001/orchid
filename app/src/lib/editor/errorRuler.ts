// Red error ticks along the editor's left edge, clickable to jump
// straight to each failing line (notebook cells and LSP diagnostics).
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Facet, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { scrollWindow } from "./codeWindow";
import { flashRange } from "./flash";

export interface ErrorMark {
  pos: number;
  message: string;
}

type ErrorSource = (state: EditorState) => readonly ErrorMark[];

export const errorRulerSource = Facet.define<ErrorSource>();

interface RulerMark {
  pos: number;
  ratio: number;
  label: string;
  count: number;
}

/** Lay out error marks onto normalized [0, 1] vertical positions along the
 *  document, sorting by position and coalescing adjacent marks within `merge`. */
export function layoutErrorMarks(
  marks: readonly ErrorMark[],
  doc: Text,
  contentHeight: number,
  topOf: (pos: number) => number,
  merge = 0.012,
): RulerMark[] {
  if (!marks.length) return [];
  const docLen = doc.length;
  const maxLines = Math.max(1, doc.lines - 1);
  const items = marks
    .map((m) => {
      const pos = Math.max(0, Math.min(m.pos, docLen));
      const ratio =
        contentHeight > 0
          ? Math.max(0, Math.min(1, topOf(pos) / contentHeight))
          : doc.lines > 1
            ? (doc.lineAt(pos).number - 1) / maxLines
            : 0;
      return { pos, ratio, label: `Line ${doc.lineAt(pos).number}: ${m.message}` };
    })
    .sort((a, b) => a.pos - b.pos || a.ratio - b.ratio);

  const grouped: { pos: number; ratio: number; baseLabel: string; count: number }[] = [];
  for (const item of items) {
    const prev = grouped.at(-1);
    if (prev && item.ratio - prev.ratio <= merge) {
      prev.count++;
    } else {
      grouped.push({ pos: item.pos, ratio: item.ratio, baseLabel: item.label, count: 1 });
    }
  }
  return grouped.map((g) => ({
    pos: g.pos,
    ratio: g.ratio,
    label: g.count > 1 ? `${g.baseLabel} (+${g.count - 1} more)` : g.baseLabel,
    count: g.count,
  }));
}

function jumpToError(view: EditorView, pos: number) {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  const line = view.state.doc.lineAt(clamped);
  const effects = [EditorView.scrollIntoView(clamped, { y: "center" })];
  if (line.to > line.from) {
    flashRange(view, line.from, line.to, effects, { anchor: clamped });
  } else {
    view.dispatch({ selection: { anchor: clamped }, effects });
  }
  view.focus();
}

function collectErrors(state: EditorState): ErrorMark[] {
  const out: ErrorMark[] = [];
  for (const source of state.facet(errorRulerSource)) {
    for (const mark of source(state)) out.push(mark);
  }
  return out;
}

/** What the ruler shows of `marks` in `doc`, to tell whether that changed. */
function errorSignature(marks: readonly ErrorMark[], doc: Text): string {
  return marks.map((m) => `${m.pos}:${doc.lineAt(Math.min(m.pos, doc.length)).number}:${m.message}`).join("\n");
}

const rulerPlugin = ViewPlugin.fromClass(
  class {
    readonly ruler: HTMLDivElement;
    readonly measureKey = {};
    marks: ErrorMark[] = [];
    lastErrors = "";
    lastHeight = -1;
    lastTop = -1;
    lastContentHeight = -1;
    lastRendered = "";
    live = true;

    constructor(readonly view: EditorView) {
      this.ruler = document.createElement("div");
      this.ruler.className = "cm-error-ruler";
      this.ruler.setAttribute("role", "region");
      this.ruler.setAttribute("aria-label", "Errors");
      this.ruler.style.display = "none";
      view.dom.append(this.ruler);
      this.marks = collectErrors(view.state);
      this.lastErrors = errorSignature(this.marks, view.state.doc);
      if (this.lastErrors) this.scheduleMeasure();
    }

    update(u: ViewUpdate) {
      const mayChangeErrors =
        u.docChanged ||
        syntaxTree(u.state) !== syntaxTree(u.startState) ||
        u.transactions.some((tr) => tr.reconfigured || tr.effects.some((e) => !e.is(scrollWindow)));
      let changed = false;
      if (mayChangeErrors) {
        const nextMarks = collectErrors(u.state);
        const nextErrors = errorSignature(nextMarks, u.state.doc);
        changed = nextErrors !== this.lastErrors;
        this.marks = nextMarks;
        this.lastErrors = nextErrors;
      }
      if (!changed && !this.lastErrors) return;
      const heightMoved = Math.abs(u.view.contentHeight - this.lastContentHeight) >= 4;
      const resized = u.geometryChanged && !u.heightChanged && !u.docChanged;
      if (changed || resized || (u.heightChanged && heightMoved)) {
        this.scheduleMeasure();
      }
    }

    scheduleMeasure() {
      this.view.requestMeasure({
        key: this.measureKey,
        read: (v) => {
          const marks = this.marks;
          if (!marks.length) {
            this.lastContentHeight = v.contentHeight;
            return { top: 0, height: 0, items: [] as RulerMark[] };
          }
          const top = v.scrollDOM.offsetTop;
          const height = v.scrollDOM.clientHeight;
          const contentHeight = v.contentHeight;
          this.lastContentHeight = contentHeight;
          const items = layoutErrorMarks(marks, v.state.doc, contentHeight, (p) => v.lineBlockAt(p).top);
          return { top, height, items };
        },
        write: ({ top, height, items }) => {
          if (!this.live) return;
          if (!items.length) {
            if (this.ruler.style.display !== "none") {
              this.ruler.style.display = "none";
              this.ruler.replaceChildren();
              this.lastRendered = "";
            }
            return;
          }
          if (top !== this.lastTop) {
            this.lastTop = top;
            this.ruler.style.top = `${top}px`;
          }
          if (height !== this.lastHeight) {
            this.lastHeight = height;
            this.ruler.style.height = `${height}px`;
          }
          this.ruler.style.display = "block";
          const rendered = items.map((m) => `${m.pos}:${m.ratio.toFixed(4)}:${m.label}`).join("\n");
          if (rendered === this.lastRendered) return;
          this.lastRendered = rendered;

          const buttons = items.map((item) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "cm-error-ruler-mark";
            btn.title = item.label;
            btn.setAttribute("aria-label", item.label);
            const pct = (item.ratio * 100).toFixed(3);
            btn.style.top = `clamp(0px, calc(${pct}% - 5px), calc(100% - 10px))`;
            btn.addEventListener("mousedown", (e) => e.preventDefault());
            btn.addEventListener("click", (e) => {
              e.stopPropagation();
              jumpToError(this.view, item.pos);
            });
            return btn;
          });
          this.ruler.replaceChildren(...buttons);
        },
      });
    }

    destroy() {
      this.live = false;
      this.ruler.remove();
    }
  },
);

const rulerTheme = EditorView.baseTheme({
  "&": { position: "relative" },
  ".cm-error-ruler": {
    position: "absolute",
    left: "0",
    top: "0",
    width: "14px",
    pointerEvents: "none",
    zIndex: "4",
    overflow: "hidden",
  },
  ".cm-error-ruler-mark": {
    position: "absolute",
    left: "0",
    width: "14px",
    height: "10px",
    padding: "0",
    border: "0",
    background: "none",
    pointerEvents: "auto",
    cursor: "pointer",
  },
  ".cm-error-ruler-mark::after": {
    content: '""',
    position: "absolute",
    left: "2px",
    top: "3.5px",
    width: "8px",
    height: "3px",
    borderRadius: "1.5px",
    backgroundColor: "var(--danger)",
    opacity: "0.88",
    transition: "width 0.1s, opacity 0.1s",
  },
  ".cm-error-ruler-mark:hover::after, .cm-error-ruler-mark:focus-visible::after": {
    width: "11px",
    opacity: "1",
  },
  ".cm-error-ruler-mark:focus-visible": {
    outline: "1.5px solid var(--accent)",
    outlineOffset: "-1px",
    borderRadius: "2px",
  },
});

export const errorRuler: Extension = [rulerPlugin, rulerTheme];
