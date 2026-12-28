// When `/` opens the slash commands: typed first on a line, with a short name
// after it. Apart from the commands, so typing doesn't load them until then.
import type { CompletionContext } from "@codemirror/autocomplete";

/** The command being typed at the cursor, and where its `/` is. */
export function slashQuery(cx: CompletionContext): { from: number; query: string } | null {
  const line = cx.state.doc.lineAt(cx.pos);
  const m = /^[ \t]*\/([a-z0-9-]{0,24})$/i.exec(line.text.slice(0, cx.pos - line.from));
  return m && { from: cx.pos - m[1].length - 1, query: m[1].toLowerCase() };
}
