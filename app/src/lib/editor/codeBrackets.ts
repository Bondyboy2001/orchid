// The bracket at the caret and its partner are marked in a code block, as in
// a source file. Not in the note's text.
import { bracketMatching, type MatchResult } from "@codemirror/language";
import { Decoration } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import { fenceAt } from "./codeBlocks";

const matching = Decoration.mark({ class: "cm-matchingBracket" });
const nonmatching = Decoration.mark({ class: "cm-nonmatchingBracket" });

function marksInCode({ start, end, matched }: MatchResult, state: EditorState) {
  const fence = fenceAt(state, start.from, 1);
  const code = fence?.getChild("CodeText");
  if (!fence || !code || start.from < code.from) return [];
  // The search runs on past the block's end: a partner there isn't one.
  const partner = end && end.from >= code.from && end.to <= fence.to ? end : null;
  const mark = matched && partner ? matching : nonmatching;
  return [start, ...(partner ? [partner] : [])].map((b) => mark.range(b.from, b.to));
}

export const codeBrackets = bracketMatching({ renderMatch: marksInCode });
