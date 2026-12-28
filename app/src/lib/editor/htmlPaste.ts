// Pasting from web pages and documents: the clipboard's HTML, as Markdown.
// Plain text wins wherever formatting would be wrong: inside code, maths or a
// table, for code copied from an editor, and for HTML that adds nothing.
// The conversion is Rust's (`orchid-sites` paste.rs), through `Backend.richPaste`.
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Backend } from "../ipc";
import { LITERAL, within } from "./notProse";
import { pastedCode } from "./paste";

/** Where formatting would be wrong: only the text goes in. */
const PLAIN_INSIDE = new Set([...LITERAL, "InlineCode", "InlineMath", "BlockMath", "Table", "URL", "WikiLink", "Embed"]);

const takesFormatting = (state: EditorState) => !within(syntaxTree(state), state.selection.main.from, 0, PLAIN_INSIDE);

/** `markdown` with the blank lines it needs where it's going. */
function placed(state: EditorState, markdown: string) {
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  const startsBlock = /^(#{1,6} |[-*+] |\d+\. |> |```|\| |\$\$)/.test(markdown);
  const before = startsBlock && state.sliceDoc(line.from, from).trim() ? "\n\n" : "";
  const after = markdown.includes("\n") && to < state.doc.lineAt(to).to ? "\n\n" : "";
  return before + markdown + after;
}

/** Paste `insert` at the selection, as a paste, if the editor is still there
 *  to take it. */
function finishPaste(view: EditorView, insert: string) {
  const { state } = view;
  if (!insert || !view.dom.isConnected || state.readOnly || state.selection.ranges.length > 1) return;
  view.dispatch(state.replaceSelection(insert), { userEvent: "input.paste", scrollIntoView: true });
}

/** Paste `html` as Markdown, or `plain` if it can't be, once the conversion is
 *  back (after the paste event, which was cancelled). */
async function pasteHtml(view: EditorView, html: string, plain: string, backend: Backend) {
  const markdown = await backend.richPaste(html).catch(() => null);
  // Plain text goes in as a paste would (a dispatch never sees the input filter).
  finishPaste(view, markdown !== null ? placed(view.state, markdown) : pastedCode(plain, view.state));
}

export const pastedHtml = (backend: Backend) =>
  EditorView.domEventHandlers({
    paste(e, view) {
      const { state } = view;
      const html = e.clipboardData?.getData("text/html");
      if (!html || state.readOnly || state.selection.ranges.length > 1 || !takesFormatting(state)) return false;
      // Rust can't answer before this event returns.
      e.preventDefault();
      void pasteHtml(view, html, e.clipboardData?.getData("text/plain") ?? "", backend);
      return true;
    },
  });
