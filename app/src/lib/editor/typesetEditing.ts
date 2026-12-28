// Typing in .tex and .typ files: maths delimiters close as brackets do, and
// Enter lays out what comes next.
//
// TeX: `$` gives `$|$`, and `$` in that empty pair display maths (as in
// notes); `\(`, `\[`, `\{` close with `\)`, `\]`, `\}`; `\left(` with
// `\right)`. Backspace in an empty pair takes both sides. Enter after a
// `\begin{env}` that has no `\end` adds it below, the caret indented
// between (on an `\item` in a list); Enter on an `\item` starts the next,
// and on an empty one ends the list.
//
// Typst: `$` in an empty `$|$` gives display maths `$ | $` (Backspace takes
// it back); a selection typed over with `*`, `_` or `` ` `` is wrapped; Enter
// on a `- ` or `+ ` item starts the next, and on an empty one ends the list.
import { indentUnit } from "@codemirror/language";
import { EditorSelection, type EditorState, type Extension, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { deleteDollarPair, dollarInput } from "./mathPairs";
import { inTexComment, inTypstMath, lineBefore, openEnvironments, type TypesetKind } from "./typesetScan";

/** The one caret, when there's a single empty selection. */
function caret(state: EditorState): number | null {
  const { ranges, main } = state.selection;
  return ranges.length === 1 && main.empty ? main.head : null;
}

function insertAt(view: EditorView, from: number, to: number, insert: string, caretAt: number, userEvent = "input.type"): true {
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + caretAt }, scrollIntoView: true, userEvent });
  return true;
}

// ---------------------------------------------------------------- TeX

/** Whether `pos` is in a `%` comment. */
const commentAt = (state: EditorState, pos: number) => inTexComment(lineBefore(state, pos));

/** An odd run of backslashes ends `text`: the next character is escaped. */
const escapes = (text: string) => (/\\*$/.exec(text)?.[0].length ?? 0) % 2 === 1;

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "|": "|", ".": "." };

function texInput(view: EditorView, _from: number, _to: number, text: string): boolean {
  if (view.state.readOnly || view.composing || !(text in CLOSERS)) return false;
  const pos = caret(view.state);
  if (pos === null || commentAt(view.state, pos)) return false;
  const before = lineBefore(view.state, pos);
  // `\left(` → `\left(|\right)`; `\left\{` → `\left\{|\right\}`.
  const left = /(?:^|[^\\])\\left(\\?)$/.exec(before);
  if (left && (left[1] ? text === "{" : text !== "{")) {
    const close = `\\right${left[1]}${CLOSERS[text]}`;
    return insertAt(view, pos, pos, `${text}${close}`, 1);
  }
  // `\(` → `\(|\)`, `\[` → `\[|\]`, `\{` → `\{|\}`.
  if ((text === "(" || text === "[" || text === "{") && escapes(before)) return insertAt(view, pos, pos, `${text}\\${CLOSERS[text]}`, 1);
  return false;
}

/** Pairs Backspace takes both sides of when empty, the opener last. */
const TEX_PAIRS: [RegExp, RegExp][] = [
  [/\\left\\?[([{|.]$/, /^\\right\\?[)\]}|.]/],
  [/(?:^|[^\\])\\[([{]$/, /^\\[)\]}]/],
];

function texBackspace(view: EditorView): boolean {
  const { state } = view;
  const pos = caret(state);
  if (pos === null) return false;
  const before = lineBefore(state, pos);
  const after = state.sliceDoc(pos, state.doc.lineAt(pos).to);
  for (const [open, close] of TEX_PAIRS) {
    const o = open.exec(before);
    const c = close.exec(after);
    if (!o || !c) continue;
    const opener = o[0].replace(/^[^\\]/, "");
    return insertAt(view, pos - opener.length, pos + c[0].length, "", 0, "delete.backward");
  }
  return false;
}

function texEnter(view: EditorView): boolean {
  const { state } = view;
  const pos = caret(state);
  if (pos === null) return false;
  const line = state.doc.lineAt(pos);
  const indent = /^\s*/.exec(line.text)![0];
  const unit = state.facet(indentUnit);
  const before = lineBefore(state, pos);
  const after = state.sliceDoc(pos, line.to);

  // `\[|\]` or `$$|$$` on one line: the maths on a line of its own.
  if ((/\\\[$/.test(before) && /^\\\]/.test(after)) || (/\$\$$/.test(before) && /^\$\$/.test(after))) {
    return insertAt(view, pos, pos, `\n${indent}${unit}\n${indent}`, indent.length + unit.length + 1, "input");
  }
  if (after.trim()) return false;

  // After `\begin{env}…`: its `\end` below, unless one is waiting already.
  const begin = /^\s*\\begin\{([^{}\s]+)\}/.exec(line.text);
  if (begin) {
    const env = begin[1];
    const open = openEnvironments(state.doc.toString());
    // Balanced to the end of the file with this `\begin` counted: an `\end` follows already.
    if (open.includes(env)) {
      const body = env === "itemize" || env === "enumerate" ? "\\item " : env === "description" ? "\\item[] " : "";
      const middle = `${indent}${unit}${body}`;
      return insertAt(view, pos, pos, `\n${middle}\n${indent}\\end{${env}}`, 1 + middle.length, "input");
    }
  }

  // On an `\item`: the next one, or, on an empty one, the list's end.
  const item = /^(\s*)\\item(?:\[[^\]]*\])?(\s*)(.*)$/.exec(line.text);
  if (item) {
    const start = Math.max(0, pos - 20_000);
    if (openEnvironments(state.sliceDoc(start, pos), pos - start).some((e) => /^(itemize|enumerate|description)$/.test(e))) {
      if (!item[3].trim()) return insertAt(view, line.from, line.to, item[1], item[1].length, "delete");
      const next = `${item[1]}\\item `;
      return insertAt(view, pos, pos, `\n${next}`, 1 + next.length, "input");
    }
  }
  return false;
}

const texEditing: Extension = [
  Prec.high(EditorView.inputHandler.of(texInput)),
  EditorView.inputHandler.of(dollarInput(commentAt)),
  Prec.high(keymap.of([
    { key: "Backspace", run: (view) => texBackspace(view) || deleteDollarPair(view) },
    { key: "Enter", run: texEnter },
  ])),
];

// ---------------------------------------------------------------- Typst

function typstInput(view: EditorView, from: number, _to: number, text: string): boolean {
  const { state } = view;
  if (state.readOnly || view.composing) return false;
  // A selection typed over with a markup mark: wrapped in it.
  if ((text === "*" || text === "_" || text === "`") && state.selection.ranges.every((r) => !r.empty) && !inTypstMath(state, from)) {
    view.dispatch(
      state.changeByRange((r) => ({
        changes: [{ from: r.from, insert: text }, { from: r.to, insert: text }],
        range: EditorSelection.range(r.anchor + 1, r.head + 1),
      })),
      { userEvent: "input.type", scrollIntoView: true },
    );
    return true;
  }
  const pos = caret(state);
  if (text !== "$" || pos === null || escapes(lineBefore(state, pos))) return false;
  const [prev, next] = [state.sliceDoc(pos - 1, pos), state.sliceDoc(pos, pos + 1)];
  // `$` in an empty `$|$`: display maths, `$ | $`.
  if (prev === "$" && next === "$") return insertAt(view, pos, pos, "  ", 1);
  // The closing dollar: stepped over.
  if (next === "$") return insertAt(view, pos, pos, "", 1);
  // Opening maths: its closing dollar too.
  if (!inTypstMath(state, pos)) return insertAt(view, pos, pos, "$$", 1);
  return false;
}

function typstBackspace(view: EditorView): boolean {
  const pos = caret(view.state);
  if (pos === null || view.state.sliceDoc(pos - 2, pos + 2) !== "$  $") return false;
  return insertAt(view, pos - 1, pos + 1, "", 0, "delete.backward");
}

function typstEnter(view: EditorView): boolean {
  const { state } = view;
  const pos = caret(state);
  if (pos === null) return false;
  const line = state.doc.lineAt(pos);
  if (state.sliceDoc(pos, line.to).trim()) return false;
  const item = /^(\s*)([-+])(?:(\s+)(.*))?$/.exec(line.text);
  if (!item || inTypstMath(state, line.from)) return false;
  if (!item[4]?.trim()) return insertAt(view, line.from, line.to, item[1], item[1].length, "delete");
  const next = `${item[1]}${item[2]}${item[3] || " "}`;
  return insertAt(view, pos, pos, `\n${next}`, 1 + next.length, "input");
}

const typstEditing: Extension = [
  Prec.high(EditorView.inputHandler.of(typstInput)),
  Prec.high(keymap.of([
    { key: "Backspace", run: typstBackspace },
    { key: "Enter", run: typstEnter },
  ])),
];

export const typesetEditing = (kind: TypesetKind | null): Extension => (kind === "tex" ? texEditing : kind === "typ" ? typstEditing : []);
