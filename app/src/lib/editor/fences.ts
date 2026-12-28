// Insert code block (⇧⌘C, a command): the selected lines become a fenced code block, or
// an empty one goes in (on a blank line, or under the cursor's line), its
// cursor on the code line. Typing ``` to open a block closes it too, the
// cursor on its code line; typing the closing ``` then steps over the one put
// in. Either way a new block takes the language of the code block before it
// that names one (or, with none before, the first after). Enter at the end of
// an empty block's opening fence (its language just typed) goes down to the
// code.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Extension, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { fenceFor } from "../notebook/notebook";
import { codeBlocks } from "./codeBlocks";
import { isNotebookState } from "./cellsShown";

/** A line's indentation (and any quote marks): the block keeps its container. */
const prefixOf = (text: string) => /^[ \t>]*/.exec(text)![0];

/** The language, as written, of the last code block before `pos` that names
 *  one, or with none before it, of the first after. */
function languageNear(state: EditorState, pos: number): string {
  const tree = syntaxTree(state);
  if (tree.length >= pos) {
    const known = codeBlocks(state, tree).filter((b) => b.language);
    const before = known.filter((b) => b.to <= pos);
    if (before.length) return before[before.length - 1].languageAsWritten;
    if (tree.length >= state.doc.length) return known.find((b) => b.from >= pos)?.languageAsWritten ?? "";
  }
  // The whole note, though only the part on screen may be parsed yet.
  const named = codeBlocks(state, ensureSyntaxTree(state, state.doc.length, 200) ?? undefined).filter((b) => b.language);
  const before = named.filter((b) => b.to <= pos);
  return (before.length ? before[before.length - 1] : named.find((b) => b.from >= pos))?.languageAsWritten ?? "";
}

export function insertCodeBlock(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  // A selection ending at a line's very start doesn't take that line.
  const end = !range.empty && state.doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to;
  const last = state.doc.lineAt(Math.max(range.from, end));
  const prefix = prefixOf(first.text);
  const language = languageNear(state, range.from);
  let ticks = "```";
  let insert: string;
  let from: number;
  let to: number;
  if (!range.empty) {
    [from, to] = [first.from, last.to];
    const body = state.sliceDoc(from, to);
    ticks = fenceFor(body);
    const fence = `${prefix}${ticks}`;
    insert = `${fence}${language}\n${body}\n${fence}`;
  } else if (!first.text.slice(prefix.length).trim()) {
    [from, to] = [first.from, first.to];
    const fence = `${prefix}${ticks}`;
    insert = `${fence}${language}\n${prefix}\n${fence}`;
  } else {
    [from, to] = [first.to, first.to];
    const fence = `${prefix}${ticks}`;
    insert = `\n${fence}${language}\n${prefix}\n${fence}`;
  }
  // On an empty block's code line; after the opening fence around selected lines.
  const afterFence = from + insert.indexOf(ticks) + ticks.length + language.length;
  const cursor = range.empty ? afterFence + 1 + prefix.length : afterFence;
  view.dispatch({ changes: { from, to, insert }, selection: EditorSelection.cursor(cursor), scrollIntoView: true, userEvent: "input" });
  return true;
}

/** At the end of an opening fence whose next line is the block's empty first
 *  line of code: Enter goes down to it rather than adding another. */
function enterFromFence(state: EditorState): number | null {
  const range = state.selection.main;
  if (!range.empty || state.selection.ranges.length > 1) return null;
  const line = state.doc.lineAt(range.head);
  const open = /^[ \t>]*(`{3,}|~{3,})[^`~]*$/.exec(line.text);
  if (range.head !== line.to || !open || line.number + 2 > state.doc.lines) return null;
  // Only an opening fence: next an empty line, then the fence closing it.
  const [next, after] = [state.doc.line(line.number + 1), state.doc.line(line.number + 2)];
  const ch = open[1][0];
  const closes = new RegExp(`^[ \\t>]*${ch}{${open[1].length},}\\s*$`).test(after.text);
  return /^[ \t>]*$/.test(next.text) && closes ? next.to : null;
}

/** The third backtick (or tilde) of a ``` or ~~~ on a line of its own (but
 *  its indentation). Opening a block (not in a notebook, whose text takes no
 *  fences), its language, empty code line and closing fence go in, the cursor
 *  on the code line. Closing one whose closing fence is already on the next
 *  line, it steps over that fence, taking the line it was typed on unless
 *  that's the block's only line. */
function typeFence(view: EditorView, from: number, to: number, text: string): boolean {
  const { state } = view;
  if ((text !== "`" && text !== "~") || from !== to || state.readOnly || view.composing || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(from);
  const open = text === "`"
    ? /^([ \t>]*)``$/.exec(state.sliceDoc(line.from, from))
    : /^([ \t>]*)~~$/.exec(state.sliceDoc(line.from, from));
  if (!open || from !== line.to) return false;
  let block: SyntaxNode | null = null;
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.from, 1); node; node = node.parent) {
    if (node.name === "FencedCode" && node.from < line.from) block = node;
  }
  const fence = text.repeat(3);
  if (!block) {
    if (isNotebookState(state)) return false;
    const prefix = open[1];
    const language = languageNear(state, line.from);
    view.dispatch({
      changes: { from, insert: `${text}${language}\n${prefix}\n${prefix}${fence}` },
      selection: EditorSelection.cursor(from + 1 + language.length + 1 + prefix.length),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  }
  const next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null;
  const closing = text === "`" ? /^[ \t>]*`{3,}\s*$/ : /^[ \t>]*~{3,}\s*$/;
  if (!next || next.to !== block.to || !closing.test(next.text)) return false;
  const only = state.doc.lineAt(block.from).number === line.number - 1;
  const changes = only ? { from: line.from + open[1].length, to: line.to } : { from: line.from - 1, to: line.to };
  view.dispatch({
    changes,
    selection: EditorSelection.cursor(next.to - (changes.to - changes.from)),
    scrollIntoView: true,
    userEvent: "input.type",
  });
  return true;
}

export const fences: Extension = [
  EditorView.inputHandler.of(typeFence),
  Prec.high(
    keymap.of([
      {
        key: "Enter",
        run: (view) => {
          const to = enterFromFence(view.state);
          if (to === null) return false;
          view.dispatch({ selection: EditorSelection.cursor(to), scrollIntoView: true });
          return true;
        },
      },
    ]),
  ),
];
