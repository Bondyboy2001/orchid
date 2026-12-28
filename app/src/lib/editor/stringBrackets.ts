// Brackets typed inside a code string close too: `"|"` + `(` gives `"(|)"`.
import type { CloseBracketConfig } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorState, Prec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** CodeMirror's default: a bracket closes only before these, a space or the line's end. */
export const closers = ")]}:;>";

let asking = false;

/** Whether `pos` is in an f-string's `{…}`, not just after its `}`. */
function inFormatReplacement(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === "FormatReplacement") return n.to > pos || n.lastChild?.name !== "}";
  }
  return false;
}

/** Inside a string the next character is often its closing quote, so quotes
 *  count as a place to close before too. Elsewhere `(` typed before a string
 *  (`f|"x"`) still doesn't close, so wrapping an existing string isn't broken. */
export const stringBrackets = Prec.highest(
  EditorState.languageData.of((state, pos, side) => {
    if (asking || !/string/i.test(syntaxTree(state).resolveInner(pos, 0).name)) return [];
    return [
      {
        // A getter, so the language's own config is only looked up when
        // closeBrackets asks, not for every other piece of language data.
        get closeBrackets() {
          asking = true;
          try {
            const own = state.languageDataAt<CloseBracketConfig>("closeBrackets", pos, side)[0] ?? {};
            const inString = { ...own, before: (own.before ?? closers) + "\"'`" };
            // `f"{d[|]}"`: the unfinished `{…}` ends at the caret, and
            // CodeMirror, climbing out of it to the `f"`, takes a quote typed
            // there for the f-string's closing one. It only knows that for
            // the prefixes it's told.
            return inFormatReplacement(state, pos) ? { ...inString, stringPrefixes: [] } : inString;
          } finally {
            asking = false;
          }
        },
      },
    ];
  }),
);
